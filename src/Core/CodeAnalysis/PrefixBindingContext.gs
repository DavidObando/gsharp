// <copyright file="PrefixBindingContext.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Threading
import SystemObject = System.Object

/// The kind of a failed lookup that a report states (ADR-0225).
internal enum PrefixLookupKind {
    /// A simple name: a variable, a function or a type.
    Name,
    /// A member of a receiver or of a type.
    Member
}

/// The callee of a call whose resolution the binder reports on in a prefix bind (ADR-0225 D6.5).
internal enum PrefixCallKind {
    /// A simple name: a later declaration can add a candidate or hide the callee.
    Name,
    /// A member of a receiver or of a type: a later member or receiver function can add a candidate.
    Member,
    /// A local or a parameter of a function type. No later text can change its signature.
    Fixed,
    /// A function literal or lambda body inside a call. The body states its own calls.
    Body
}

/// The facts of a prefix tree that the binder reads when it reports (ADR-0225).
/// The parser records them when it seals the cut. They are null for a tree of a complete program.
internal sealed class PrefixCut {
    internal init(
        text SourceText,
        cut int32,
        remainder PrefixRemainder,
        keptStart int32,
        laterDeclarationsPossible bool,
        openMemberStart int32,
        sealedTokens ImmutableArray[SyntaxToken]
    ) {
        Text = text
        Cut = cut
        Remainder = remainder
        KeptStart = keptStart
        LaterDeclarationsPossible = laterDeclarationsPossible
        OpenMemberStart = openMemberStart
        SealedTokens = sealedTokens
    }

    /// Gets the tokens that close the delimiters that are open at the cut, innermost first.
    internal prop SealedTokens ImmutableArray[SyntaxToken] {
        get;
    }

    /// Gets the text of the prefix tree.
    internal prop Text SourceText {
        get;
    }

    /// Gets the cut position.
    internal prop Cut int32 {
        get;
    }

    /// Gets what follows the cut.
    internal prop Remainder PrefixRemainder {
        get;
    }

    /// Gets the position of the first token after the cut that the prefix tree keeps.
    /// The text from (cref:Cut) to this position is not in the tree.
    internal prop KeptStart int32 {
        get;
    }

    /// Gets a value that tells whether a declaration after the cut can declare a name that any scope sees.
    /// This is true when nothing follows the cut, and when the cut is in the top-level statements.
    internal prop LaterDeclarationsPossible bool {
        get;
    }

    /// Gets the start of the member whose text after the cut the bind removed, or -1.
    internal prop OpenMemberStart int32 {
        get;
    }

    /// Returns a value that tells whether [`location`](paramref) is in the text that the bind removed.
    /// @param location A diagnostic location.
    /// @returns `true` for a location from the cut to the first kept token.
    internal func IsRemoved(location TextLocation) bool {
        if !object.ReferenceEquals(location.Text, Text) || location.Span.Start < Cut {
            return false
        }
        // When nothing follows the cut or nothing is kept, everything at or after the cut is removed,
        // also when the text ends there.
        return Remainder == PrefixRemainder.Nothing || !HasKeptText || location.Span.Start < KeptStart
    }

    /// Gets or sets the lexer diagnostics of tokens that the cut left unfinished (an unterminated string
    /// or comment). The lexer states them when it reaches the end of its input.
    internal prop UnfinishedTokenDiagnostics ImmutableArray[Diagnostic] {
        get {
            return if unfinishedTokenDiagnostics.IsDefault {
                ImmutableArray[Diagnostic].Empty
            } else {
                unfinishedTokenDiagnostics
            }
        }
        set {
            unfinishedTokenDiagnostics = value
        }
    }

    private var unfinishedTokenDiagnostics ImmutableArray[Diagnostic]

    /// Gets or sets a value that tells whether a declaration after the cut can add a candidate to a call that
    /// resolves before the cut: nothing follows the cut, or the bind could not keep the later declarations
    /// (#6179).
    internal prop LaterOverloadsPossible bool {
        get;
        set;
    }

    /// Gets or sets a value that tells whether the text removed between (cref:Cut) and (cref:KeptStart)
    /// contains only whitespace and the closing delimiters that (cref:SealedTokens) already synthesize (#6442).
    /// When true, the prefix tree and source tree have identical token streams on all kept text.
    internal prop RemovedIsSealOnly bool {
        get;
        set;
    }

    /// Gets or sets the conditional-compilation activity map of the prefix compilation (#6229).
    internal prop ActiveCode ConditionalCompilationMap? {
        get;
        set;
    }

    /// Gets or sets the canonical default package name for trees without a `package` declaration
    /// (matching `Binder.GetDefaultPackageName`, `"Default"` unless overridden by submission options) (#6247).
    internal prop DefaultPackageName string? {
        get;
        set;
    }

    // #6179: the spans of the expressions whose type a later declaration can change. Bodies can bind in
    // parallel, so the lock guards both collections.
    private let provisionalGate object = SystemObject()
    private let provisionalKeys HashSet[(Text SourceText, Span TextSpan)] = HashSet[(Text SourceText, Span TextSpan)]()
    private let provisionalSpans List[(Text SourceText, Span TextSpan)] = List[(Text SourceText, Span TextSpan)]()
    private let provisionalTrees Dictionary[SourceText, SyntaxTree] = Dictionary[SourceText, SyntaxTree](
        ReferenceEqualityComparer.Instance
    )

    /// Records that a later declaration can change the type of [`node`](paramref) (#6179).
    /// @param node An expression that binds before the cut.
    internal func AddProvisional(node SyntaxNode) {
        let tree = node.SyntaxTree
        lock provisionalGate {
            provisionalTrees[tree.Text] = tree
        }
        AddProvisional(node.Location)
    }

    private let fixedKeys HashSet[(Text SourceText, Span TextSpan)] = HashSet[(Text SourceText, Span TextSpan)]()

    /// Records that no later declaration can change the type of [`node`](paramref): a call, a member access
    /// or an index expression that the binder showed to be fixed (#6179).
    /// @param node The expression.
    internal func AddFixed(node SyntaxNode) {
        let key = (node.SyntaxTree.Text, node.Span)
        lock provisionalGate {
            fixedKeys.Add(key)
            provisionalTrees[node.SyntaxTree.Text] = node.SyntaxTree
        }
    }

    /// Returns a value that tells whether the binder showed [`node`](paramref) to be fixed (#6179).
    /// @param node The expression.
    /// @returns `true` for a node that (cref:AddFixed) recorded.
    internal func IsFixed(node SyntaxNode) bool {
        let key = (node.SyntaxTree.Text, node.Span)
        lock provisionalGate {
            return fixedKeys.Contains(key)
        }
    }

    private var laterTypeIndex LaterTypeIndex?
    private var laterTypeIndexActivity ConditionalCompilationMap?
    private var laterTypeIndexDefaultPackage string?

    /// Returns the compilation-level syntax index used by (cref:PrefixBindingContext.MayDependOnLaterType)
    /// (#6215, #6247). Reads only the final active syntax trees, so chained and scratch binds agree.
    /// @param activeCode The activity map of the prefix compilation.
    /// @returns The cached index.
    internal func GetLaterTypeIndex(activeCode ConditionalCompilationMap) LaterTypeIndex {
        let defaultPackage string = DefaultPackageName ?? "Default"
        lock provisionalGate {
            if object.ReferenceEquals(laterTypeIndexActivity, activeCode) &&
                laterTypeIndexDefaultPackage != nil &&
                string.Equals(laterTypeIndexDefaultPackage, defaultPackage, StringComparison.Ordinal) &&
                laterTypeIndex is {} known {
                return known
            }
        }
        let built = LaterTypeIndex.Build(ProvisionalTreeList(), activeCode, defaultPackage)
        lock provisionalGate {
            laterTypeIndex = built
            laterTypeIndexActivity = activeCode
            laterTypeIndexDefaultPackage = defaultPackage
            return built
        }
    }

    /// Returns the trees in which the bind recorded an expression or a name (#6179).
    /// @returns The trees.
    internal func ProvisionalTreeList() List[SyntaxTree] {
        lock provisionalGate {
            return List[SyntaxTree](provisionalTrees.Values)
        }
    }

    /// Records that the bind binds names in [`tree`](paramref), so that a report in it can follow a global
    /// of another tree (#6179).
    /// @param tree A tree of the compilation.
    internal func AddTree(tree SyntaxTree) {
        lock provisionalGate {
            provisionalTrees[tree.Text] = tree
        }
    }

    /// Returns the tree of [`text`](paramref) when the bind recorded an expression in it (#6179).
    /// @param text A source text.
    /// @returns The tree, or `null`.
    internal func ProvisionalTree(text SourceText?) SyntaxTree? {
        if text == nil {
            return nil
        }
        lock provisionalGate {
            return if provisionalTrees.TryGetValue(text, out var tree) {
                tree
            } else {
                default(SyntaxTree?)
            }
        }
    }

    /// Records that a later declaration can change the type of the expression at [`location`](paramref)
    /// (#6179).
    /// @param location The location of an expression that binds before the cut.
    internal func AddProvisional(location TextLocation) {
        if location.Text is not{} text {
            return
        }
        let key = (text, location.Span)
        lock provisionalGate {
            if provisionalKeys.Add(key) {
                provisionalSpans.Add(key)
            }
        }
    }

    /// Returns a value that tells whether [`node`](paramref) is an expression whose type a later
    /// declaration can change (#6179).
    /// @param node A syntax node.
    /// @returns `true` for a node at a location that (cref:AddProvisional) recorded.
    internal func IsProvisional(node SyntaxNode) bool {
        let key = (node.SyntaxTree.Text, node.Span)
        lock provisionalGate {
            return provisionalSpans.Count > 0 && provisionalKeys.Contains(key)
        }
    }

    /// Gets a value that tells whether the bind recorded an expression whose type can change (#6179).
    internal prop HasProvisional bool {
        get {
            lock provisionalGate {
                return provisionalSpans.Count > 0
            }
        }
    }

    private let fixedSignatureCallKeys HashSet[(Text SourceText, Span TextSpan)] = HashSet[
        (Text SourceText, Span TextSpan)
    ]()

    /// Records that [`node`](paramref) is a non-generic single-candidate call whose parameter types do not
    /// depend on sibling lambda bodies (#6229).
    /// @param node The call syntax node.
    internal func AddFixedSignatureCall(node SyntaxNode) {
        let key = (node.SyntaxTree.Text, node.Span)
        lock provisionalGate {
            fixedSignatureCallKeys.Add(key)
            provisionalTrees[node.SyntaxTree.Text] = node.SyntaxTree
        }
    }

    /// Returns a value that tells whether [`location`](paramref) was recorded by (cref:AddFixedSignatureCall).
    /// @param location The call syntax location.
    /// @returns `true` when sibling lambda bodies cannot change the call's signature.
    internal func IsFixedSignatureCallAt(location TextLocation) bool {
        if location.Text is not{} text {
            return false
        }
        let key = (text, location.Span)
        lock provisionalGate {
            return fixedSignatureCallKeys.Count > 0 && fixedSignatureCallKeys.Contains(key)
        }
    }

    /// Returns a value that tells whether [`node`](paramref) was recorded by (cref:AddFixedSignatureCall).
    /// @param node The call syntax node.
    /// @returns `true` when sibling lambda bodies cannot change the call's signature.
    internal func IsFixedSignatureCall(node SyntaxNode?) bool -> node != nil && IsFixedSignatureCallAt(node.Location)

    /// Returns `true` when this cut recorded any provisional, fixed, or fixed-signature facts.
    internal prop HasAnyRecordedFacts bool {
        get {
            lock provisionalGate {
                return provisionalSpans.Count > 0 || fixedKeys.Count > 0 || fixedSignatureCallKeys.Count > 0
            }
        }
    }

    /// Copies declaration- and top-level-statement provisional/fixed records from [`source`](paramref)
    /// into this cut when a chained prefix bind reuses the previous global scope (#6178).
    internal func CopyNonBodyRecordsFrom(
        source PrefixCut,
        oldTree SyntaxTree,
        newTree SyntaxTree,
        oldBodies List[TextSpan],
        newBodies List[TextSpan]
    ) {
        if object.ReferenceEquals(source, this) {
            return
        }
        var copiedProvisional List[(Text SourceText, Span TextSpan)]
        var copiedFixed List[(Text SourceText, Span TextSpan)]
        var copiedFixedSig List[(Text SourceText, Span TextSpan)]
        var copiedTrees List[(Text SourceText, Tree SyntaxTree)]
        lock source.provisionalGate {
            if source.provisionalSpans.Count == 0 &&
                source.fixedKeys.Count == 0 &&
                source.fixedSignatureCallKeys.Count == 0 {
                return
            }
            copiedProvisional = List[(SourceText, TextSpan)](source.provisionalSpans)
            copiedFixed = List[(SourceText, TextSpan)](source.fixedKeys)
            copiedFixedSig = List[(SourceText, TextSpan)](source.fixedSignatureCallKeys)
            copiedTrees = List[(SourceText, SyntaxTree)](source.provisionalTrees.Count)
            for pair in source.provisionalTrees {
                copiedTrees.Add((pair.Key, pair.Value))
            }
        }

        let oldText = oldTree.Text
        let newText = newTree.Text
        let tryMapOldSpan = func (span TextSpan, out mapped TextSpan) bool {
            var delta = 0
            for var i = 0; i < oldBodies.Count && i < newBodies.Count; i++ {
                let oldBody = oldBodies[i]
                let newBody = newBodies[i]
                if span.End <= oldBody.Start {
                    break
                }
                if span.Start >= oldBody.End {
                    delta += newBody.Length - oldBody.Length
                    continue
                }
                mapped = default(TextSpan)
                return false
            }
            mapped = TextSpan(span.Start + delta, span.Length)
            return true
        }

        lock provisionalGate {
            for (text, tree) in copiedTrees {
                if !object.ReferenceEquals(text, oldText) {
                    provisionalTrees[text] = tree
                }
            }
            var copiedFromEditedTree = false
            for (text, span) in copiedProvisional {
                if object.ReferenceEquals(text, oldText) {
                    if tryMapOldSpan(span, out var mapped) {
                        let key = (newText, mapped)
                        if provisionalKeys.Add(key) {
                            provisionalSpans.Add(key)
                        }
                        copiedFromEditedTree = true
                    }
                } else {
                    let key = (text, span)
                    if provisionalKeys.Add(key) {
                        provisionalSpans.Add(key)
                    }
                }
            }
            for (text, span) in copiedFixed {
                if object.ReferenceEquals(text, oldText) {
                    if tryMapOldSpan(span, out var mapped) {
                        fixedKeys.Add((newText, mapped))
                        copiedFromEditedTree = true
                    }
                } else {
                    fixedKeys.Add((text, span))
                }
            }
            for (text, span) in copiedFixedSig {
                if object.ReferenceEquals(text, oldText) {
                    if tryMapOldSpan(span, out var mapped) {
                        fixedSignatureCallKeys.Add((newText, mapped))
                        copiedFromEditedTree = true
                    }
                } else {
                    fixedSignatureCallKeys.Add((text, span))
                }
            }
            if copiedFromEditedTree {
                provisionalTrees[newText] = newTree
            }
        }
    }

    /// Returns a value that tells whether [`location`](paramref) contains an expression whose type a
    /// later declaration can change (#6179).
    /// @param location A diagnostic location.
    /// @param skipSpan Optional span whose provisional entries should be ignored (e.g. a lambda body).
    /// @param excludeCallLambdas When `true`, also ignores sibling lambda bodies that cannot affect
    /// [`location`](paramref)'s call signature (#6229).
    /// @param fixedCallSpan Optional span of the fixed-signature call whose direct lambda arguments
    /// should be ignored (#6229).
    /// @returns `true` when a recorded expression is in the location.
    internal func ContainsProvisional(
        location TextLocation,
        skipSpan TextSpan? = nil,
        excludeCallLambdas bool = false,
        fixedCallSpan TextSpan? = nil
    ) bool {
        let span = location.Span
        lock provisionalGate {
            if provisionalSpans.Count == 0 {
                return false
            }
            var tree SyntaxTree? = nil
            if location.Text is {} text {
                provisionalTrees.TryGetValue(text, out tree)
            }
            for entry in provisionalSpans {
                if skipSpan is {} excluded && excluded.Start <= entry.Span.Start && entry.Span.End <= excluded.End {
                    continue
                }
                if object.ReferenceEquals(entry.Text, location.Text) &&
                    span.Start <= entry.Span.Start &&
                    entry.Span.End <= span.End &&
                    !IsShieldedFromOuterSpan(tree, span, entry.Span, excludeCallLambdas, fixedCallSpan) {
                    return true
                }
            }
        }
        return false
    }

    private func IsShieldedFromOuterSpan(
        tree SyntaxTree?,
        outer TextSpan,
        inner TextSpan,
        excludeCallLambdas bool = false,
        fixedCallSpan TextSpan? = nil
    ) bool {
        if tree == nil {
            return false
        }
        var node SyntaxNode = tree.Root
        var inSiblingLambdaBlock = false
        var inSiblingReturn = false
        while true {
            var next SyntaxNode? = nil
            for child in node.GetChildren() {
                if child is not SyntaxToken &&
                    child.Span.Start <= inner.Start &&
                    inner.End <= child.Span.End &&
                    child.Span.Length > 0 {
                    next = child
                    break
                }
            }
            if next == nil {
                return inSiblingLambdaBlock && !inSiblingReturn
            }
            if (next is InterpolatedStringExpressionSyntax || next is NameOfExpressionSyntax) &&
                outer.Start <= next.Span.Start &&
                next.Span.End <= outer.End {
                return true
            }
            if excludeCallLambdas && outer.Start < next.Span.Start && next.Span.End <= outer.End {
                if next is ExpressionSyntax nextExpr && PrefixBindingContext.IsFixedSignatureArgument(
                    this,
                    nextExpr,
                    fixedCallSpan
                ) {
                    return true
                }
                if next is FunctionLiteralExpressionSyntax {
                    return true
                }
                if next is LambdaExpressionSyntax { } else if node is LambdaExpressionSyntax &&
                    (next is BlockExpressionSyntax || next is BlockStatementSyntax) {
                    if inSiblingLambdaBlock && !inSiblingReturn {
                        return true
                    }
                    inSiblingLambdaBlock = true
                    inSiblingReturn = next is BlockExpressionSyntax block &&
                        block.Expression is {} tail &&
                        tail.Span.Start <= inner.Start &&
                        inner.End <= tail.Span.End
                } else if inSiblingLambdaBlock && !inSiblingReturn && next is ReturnStatementSyntax {
                    inSiblingReturn = true
                }
            }
            node = next
        }
        return false
    }

    /// Gets or sets the span of the last source token before the cut, or an empty span at 0.
    internal prop LastToken TextSpan {
        get;
        set;
    }

    /// Gets or sets the span of the source token immediately before (cref:LastToken), or an empty span at 0.
    internal prop PreviousToken TextSpan {
        get;
        set;
    }

    /// Gets or sets a value that tells whether the last source token before the cut is a word (a name,
    /// a keyword or a number) that more text after the cut can extend.
    internal prop LastTokenIsWord bool {
        get;
        set;
    }

    /// Gets or sets a value that tells whether the prefix tree keeps text after the cut.
    internal prop HasKeptText bool {
        get;
        set;
    }

    /// Gets the prefix tree. The parser sets it after the parse.
    internal prop Tree SyntaxTree? {
        get;
        set;
    }

    /// Returns a value that tells whether [`location`](paramref) is in a function literal or a lambda of
    /// the open member before the cut. Such a body can use a local that a later statement declares. When
    /// nothing follows the cut, a literal of any member before the cut counts.
    /// @param location A diagnostic location.
    /// @returns `true` when a later statement of the open member can declare a name that the location sees.
    internal func IsInDeferredBodyOfOpenMember(location TextLocation) bool {
        // When nothing follows the cut, any member before the cut can be the open one.
        let memberStart = if Remainder == PrefixRemainder.Nothing {
            0
        } else {
            OpenMemberStart
        }
        return IsInDeferredBodyAfter(memberStart, location)
    }

    /// Returns a value that tells whether [`location`](paramref) is in a function literal or a lambda that
    /// starts at or after [`memberStart`](paramref) and before the cut.
    /// @param memberStart The first position to examine, or -1 for none.
    /// @param location A diagnostic location.
    /// @returns `true` when a later statement can declare a local that the location sees.
    internal func IsInDeferredBodyAfter(memberStart int32, location TextLocation) bool {
        if memberStart < 0 || !object.ReferenceEquals(location.Text, Text) || Tree is not{} tree {
            return false
        }
        let position = location.Span.Start
        if position < memberStart || position >= Cut {
            return false
        }
        var node SyntaxNode = tree.Root
        while true {
            var next SyntaxNode? = nil
            for child in node.GetChildren() {
                if child is not SyntaxToken && child.Span.Start <= position && position < child.Span.End {
                    next = child
                    break
                }
            }
            if next == nil {
                return false
            }
            if next.Span.Start >= memberStart && next is FunctionLiteralExpressionSyntax {
                return true
            }
            node = next
        }
        return false
    }
}

/// A premise that the binder states when it reports a diagnostic in a prefix bind (ADR-0225).
internal sealed class PrefixPremise {
    internal init(finality DiagnosticFinality, reason string) {
        Finality = finality
        Reason = reason
    }

    /// Gets the finality of the diagnostics that the premise covers.
    internal prop Finality DiagnosticFinality {
        get;
    }

    /// Gets the reason, or an empty string for a final diagnostic.
    internal prop Reason string {
        get;
    }

    shared {
        /// Gets the premise of a failed simple-name lookup: a later declaration can declare the name.
        internal let LaterDeclaration PrefixPremise = PrefixPremise(
            DiagnosticFinality.FutureDependent,
            "later-declaration"
        )

        /// Gets the premise of a failed member lookup: a later declaration can declare the member.
        internal let LaterMember PrefixPremise = PrefixPremise(DiagnosticFinality.FutureDependent, "later-member")

        /// Gets the premise of an expression whose type a later declaration can change: a call that a later
        /// overload, member or receiver function can retarget, or a local whose type such a call infers (#6179).
        internal let LaterOverload PrefixPremise = PrefixPremise(DiagnosticFinality.FutureDependent, "later-overload")

        /// Gets the premise of a report that a later source type can change by hiding an imported type (#6215).
        /// It holds only when nothing follows the cut.
        internal let LaterType PrefixPremise = PrefixPremise(DiagnosticFinality.FutureDependent, "later-type")

        /// Gets the premise of a check at the end of an open body.
        internal let RestOfBody PrefixPremise = PrefixPremise(DiagnosticFinality.FutureDependent, "rest-of-body")

        /// Gets the premise of a check of an open type.
        internal let RestOfType PrefixPremise = PrefixPremise(DiagnosticFinality.FutureDependent, "rest-of-type")

        /// Gets the premise of a check of a statement that is open at the cut.
        internal let RestOfStatement PrefixPremise = PrefixPremise(
            DiagnosticFinality.FutureDependent,
            "rest-of-statement"
        )
    }
}

/// The prefix cut that a compilation binds under (ADR-0225). Binding reads it from an ambient value, as
/// it reads (cref:Symbols.NullabilityOptions), because a failed lookup in any tree can depend on a
/// declaration after the cut.
internal shared class PrefixBindingContext {
    private let current AsyncLocal[PrefixCut?] = AsyncLocal[PrefixCut?]()

    /// Restores the previous prefix cut.
    internal struct Scope : IDisposable {
        private let previous PrefixCut?

        internal init(previous PrefixCut?) {
            this.previous = previous
        }

        /// Restores the previous prefix cut.
        func Dispose() {
            PrefixBindingContext.current.Value = this.previous
        }
    }

    /// Gets the prefix cut of the bind in progress, or `null`.
    internal prop Current PrefixCut? -> current.Value

    /// Sets the prefix cut of the bind in progress until the scope ends.
    /// @param cut The prefix cut, or `null` for a complete program.
    /// @returns The scope that restores the previous value.
    internal func Enter(cut PrefixCut?) PrefixBindingContext.Scope {
        let previous = current.Value
        current.Value = cut
        return PrefixBindingContext.Scope(previous)
    }

    /// Returns the premise of a failed lookup at [`location`](paramref), or `null` when the failure is final.
    /// @param location The location of the failed lookup.
    /// @param kind The kind of the failed lookup.
    /// @returns The finality and its reason, or `null`.
    internal func ClassifyFailedLookup(location TextLocation, kind PrefixLookupKind) PrefixPremise? {
        if current.Value is not{} cut {
            return nil
        }
        // A simple-name lookup ends in the file scope. A member lookup can find a member of an open or
        // partial type, or a receiver function (`func (v T) Name()`), that a later declaration adds.
        if kind == PrefixLookupKind.Member {
            // The kept declarations hold every member and receiver function after the cut.
            return if cut.Remainder == PrefixRemainder.Nothing {
                PrefixPremise.LaterMember
            } else {
                nil
            }
        }
        if cut.LaterDeclarationsPossible {
            return PrefixPremise.LaterDeclaration
        }
        // A function literal can use a local that a later statement declares.
        if kind == PrefixLookupKind.Name && cut.IsInDeferredBodyOfOpenMember(location) {
            return PrefixPremise.LaterDeclaration
        }
        return nil
    }

    /// Gets a value that tells whether a top-level statement can follow the cut of the bind in progress:
    /// nothing follows the cut, or the cut is in the top-level statements.
    internal prop TopLevelStatementsCanFollow bool -> current.Value is {} cut && cut.LaterDeclarationsPossible

    /// Returns a value that tells whether a later declaration can add a conversion between
    /// [`fromType`](paramref) and [`toType`](paramref) (ADR-0120): nothing follows the cut, and one of
    /// the types is a type of this compilation, or an imported type that a later source type of the same
    /// name can hide (D6.3). A built-in type is neither.
    /// @param fromType The source type of the conversion.
    /// @param toType The target type of the conversion.
    /// @returns `true` when a later `func operator implicit` can remove a missing-conversion report.
    internal func LaterConversionCanFollow(fromType TypeSymbol, toType TypeSymbol) bool {
        if current.Value is not{} cut || cut.Remainder != PrefixRemainder.Nothing {
            return false
        }
        return IsSourceType(fromType) || IsSourceType(toType)
    }

    private func IsSourceType(type TypeSymbol) bool {
        // The nullability carriers wrap the type that a conversion is declared for.
        var underlying = type
        for var depth = 0; depth < 8; depth++ {
            if underlying is NullableTypeSymbol nullable {
                underlying = nullable.UnderlyingType
            } else if underlying is PlatformTypeSymbol platform {
                underlying = platform.UnderlyingType
            } else if underlying is NullabilityAnnotatedTypeSymbol annotated {
                underlying = annotated.BaseType
            } else {
                break
            }
        }
        return (underlying is StructSymbol structSymbol && structSymbol.Declaration != nil) ||
            underlying is ImportedTypeSymbol
    }

    /// Returns the premise of a failed overload resolution or argument check at [`location`](paramref)
    /// (ADR-0225 D6.5), or `null` when the failure is final. A later declaration can add a candidate.
    /// @param location The location of the report.
    /// @param kind The callee of the call.
    /// @returns The finality and its reason, or `null`.
    internal func ClassifyCallResolution(location TextLocation, kind PrefixCallKind) PrefixPremise? {
        // A function literal of the open member can call a local that a later statement declares.
        return if kind == PrefixCallKind.Fixed {
            if LaterLocalCanHide(location) {
                PrefixPremise.LaterDeclaration
            } else {
                default(PrefixPremise?)
            }
        } else if kind == PrefixCallKind.Member {
            ClassifyFailedLookup(location, PrefixLookupKind.Member)
        } else {
            ClassifyFailedLookup(location, PrefixLookupKind.Name)
        }
    }

    /// Returns a value that tells whether a later local can hide a simple name at [`location`](paramref):
    /// the location is in a function literal before the cut, and a later statement of the open member, or
    /// of the top-level statements, can declare a local that the literal sees (#6179).
    /// @param location The location of the name.
    /// @returns `true` when a later local can hide what the name resolved to.
    internal func LaterLocalCanHide(location TextLocation) bool {
        if current.Value is not{} cut {
            return false
        }
        return cut.IsInDeferredBodyOfOpenMember(location) ||
            (cut.LaterDeclarationsPossible && cut.OpenMemberStart < 0 && cut.IsInDeferredBodyAfter(0, location))
    }

    /// Returns a value that tells whether a later top-level statement can declare a global that hides a
    /// simple-name lookup inside [`syntax`](paramref) (#6229). Only bodies bound after top-level
    /// statements (functions, methods, constructors, accessors, and static initializers) see later globals;
    /// earlier top-level statements and field initializers do not.
    /// @param syntax The lookup syntax node.
    /// @returns `true` when [`syntax`](paramref) sits inside a member or function body.
    internal func IsInMemberOrFunctionBody(syntax SyntaxNode) bool {
        let tree = syntax.SyntaxTree
        var node SyntaxNode? = syntax
        while node != nil {
            if node is GlobalStatementSyntax || node is FieldDeclarationSyntax {
                return false
            }
            if node is FunctionDeclarationSyntax ||
                node is ConstructorDeclarationSyntax ||
                node is PropertyAccessorSyntax ||
                node is PropertyDeclarationSyntax ||
                node is EventAccessorSyntax ||
                node is EventDeclarationSyntax ||
                node is StaticInitializerBlockSyntax {
                return true
            }
            node = tree.GetParent(node)
        }
        return false
    }

    /// Returns a value that tells whether a later top-level statement can declare a global that hides a
    /// simple-name lookup inside [`syntax`](paramref) (#6229). Only bodies bound after top-level
    /// statements (functions, methods, constructors, accessors, and static initializers) see later globals;
    /// earlier top-level statements and field initializers do not.
    /// @param syntax The lookup syntax node.
    /// @returns `true` when a later top-level global can shadow the lookup.
    internal func LaterGlobalCanHide(syntax SyntaxNode) bool {
        if current.Value is not{} cut || !cut.LaterDeclarationsPossible {
            return false
        }
        return IsInMemberOrFunctionBody(syntax)
    }

    /// Returns a value that tells whether any type of [`type`](paramref)'s hierarchy before
    /// [`stop`](paramref) can still receive members after the cut (#6179, #6229).
    /// @param type The receiver or target type.
    /// @param stop Optional ancestor type at which to stop walking.
    /// @returns `true` when a later partial declaration or open type can add a member.
    internal func CanHierarchyGrow(type TypeSymbol?, stop TypeSymbol? = nil) bool {
        var currentType = type
        while currentType is NullableTypeSymbol nullable {
            currentType = nullable.UnderlyingType
        }
        if currentType is PlatformTypeSymbol platform {
            currentType = platform.UnderlyingType
        }
        // Member lookup on a type parameter follows its constraints.
        if currentType is TypeParameterSymbol parameter {
            return CanHierarchyGrow(parameter.EffectiveClassConstraint, stop) ||
                CanHierarchyGrow(parameter.InterfaceConstraint, stop) ||
                CanHierarchyGrow(parameter.ClrInterfaceConstraint, stop)
        }
        if currentType is StructSymbol aggregate {
            for level in aggregate.GetHierarchy() {
                if stop != nil && object.ReferenceEquals(level, stop) {
                    return false
                }
                if level is StructSymbol levelStruct &&
                    levelStruct.Declaration is {} declaration &&
                    IsIncompleteType(declaration) {
                    return true
                }
                if level is InterfaceSymbol {
                    return true
                }
            }
            return false
        }
        return stop == nil && currentType is InterfaceSymbol
    }

    /// Returns a value that tells whether a top-level function declaration of [`name`](paramref) exists in
    /// any tree of [`cut`](paramref)'s compilation, preventing a later top-level global of the same name
    /// (#6229).
    /// @param cut The prefix cut.
    /// @param name The function name.
    /// @returns `true` when a package-level function owns the name.
    internal func HasTopLevelFunction(cut PrefixCut, name string) bool {
        let activeCode = cut.ActiveCode
        for tree in cut.ProvisionalTreeList() {
            for member in tree.Root.Members {
                if member is FunctionDeclarationSyntax fn &&
                    (activeCode == nil || activeCode.IsActive(fn)) &&
                    string.Equals(fn.Identifier.ValueText, name, StringComparison.Ordinal) {
                    return true
                }
            }
        }
        return false
    }

    /// Records that a later declaration can change the type of [`node`](paramref) (#6179).
    /// @param node An expression that binds before the cut.
    internal func AddProvisional(node SyntaxNode?) {
        if node != nil && current.Value is {} cut {
            cut.AddProvisional(node)
        }
    }

    /// Records that the binder showed [`node`](paramref) to be fixed (#6179).
    /// @param node A call, a member access or an index expression.
    internal func AddFixed(node SyntaxNode?) {
        if node != nil && current.Value is {} cut {
            cut.AddFixed(node)
        }
    }

    /// Records that the bind binds names in [`tree`](paramref) (#6179).
    /// @param tree A tree of the compilation.
    internal func AddTree(tree SyntaxTree) {
        if current.Value is {} cut {
            cut.AddTree(tree)
        }
    }

    /// Records that a later declaration can change the type of the expression at [`location`](paramref)
    /// (#6179).
    /// @param location The location of an expression that binds before the cut.
    internal func AddProvisional(location TextLocation) {
        if current.Value is {} cut {
            cut.AddProvisional(location)
        }
    }

    /// Returns a value that tells whether a fallback simple-name lookup on [`syntax`](paramref) can be
    /// shadowed by a later local or top-level global (#6229).
    /// @param syntax The name expression.
    /// @returns `true` when a later local or top-level global can hide the fallback lookup.
    internal func CanSimpleNameBeShadowed(syntax NameExpressionSyntax) bool {
        if current.Value is not{} cut {
            return false
        }
        if LaterLocalCanHide(syntax.Location) {
            return true
        }
        let name = syntax.IdentifierToken.ValueText
        if cut.LaterOverloadsPossible {
            return cut.LaterDeclarationsPossible && !HasTopLevelFunction(cut, name)
        }
        return LaterGlobalCanHide(syntax) && !HasTopLevelFunction(cut, name)
    }

    /// Returns a value that tells whether any hole inside [`syntax`](paramref) uses a provisional
    /// expression or name, for handler-targeted interpolations whose hole types determine validity (#6229).
    /// @param syntax The interpolated string syntax node, or `null`.
    /// @returns `true` when any interpolation hole depends on a provisional expression.
    internal func InterpolationHolesAreProvisional(syntax SyntaxNode?) bool {
        if current.Value is not{} cut ||
            (!cut.HasProvisional && !cut.LaterOverloadsPossible) ||
            syntax is not InterpolatedStringExpressionSyntax {
            return false
        }
        for child in syntax.GetChildren() {
            if child is not SyntaxToken &&
                (
                cut.ContainsProvisional(child.Location) ||
                    StatementUsesProvisionalCore(cut, syntax.SyntaxTree, child.Span, skipSubtree: nil)
            ) {
                return true
            }
        }
        return false
    }

    /// Records that [`node`](paramref) is a non-generic single-candidate call whose parameter types do not
    /// depend on sibling lambda bodies (#6229).
    /// @param node The call syntax node.
    internal func AddFixedSignatureCall(node SyntaxNode?) {
        if node != nil && current.Value is {} cut && !cut.LaterOverloadsPossible {
            cut.AddFixedSignatureCall(node)
        }
    }

    /// Returns the premise of a report at [`location`](paramref) that contains an expression whose type
    /// a later declaration can change, or `null` (#6179).
    /// @param location The location of the report.
    /// @param skipSubtree Optional argument subtree whose provisional expressions should be ignored.
    /// @param excludeCallLambdas When `true`, also ignores sibling lambda bodies of the call at [`location`](paramref).
    /// @returns (cref:PrefixPremise.LaterOverload) or `null`.
    internal func ProvisionalPremise(
        location TextLocation,
        skipSubtree SyntaxNode? = nil,
        excludeCallLambdas bool = false
    ) PrefixPremise? {
        if current.Value is not{} cut || (!cut.HasProvisional && !cut.LaterOverloadsPossible) {
            return nil
        }
        let fixedCallSpan TextSpan? = if excludeCallLambdas && cut.IsFixedSignatureCallAt(location) {
            location.Span
        } else {
            default(TextSpan?)
        }
        return if cut.ContainsProvisional(location, skipSubtree?.Span, excludeCallLambdas, fixedCallSpan) ||
            StatementUsesProvisional(cut, location, skipSubtree, excludeCallLambdas, fixedCallSpan) {
            PrefixPremise.LaterOverload
        } else {
            default(PrefixPremise?)
        }
    }

    // A report can be located on a part of a statement that does not contain the expression it checks: the
    // pattern of an `is`, the `!!` of an assertion, an index argument converted to the indexer's parameter,
    // or a statement inside a lambda/function literal whose signature comes from an enclosing call (#6179,
    // #6229).
    private func StatementUsesProvisional(
        cut PrefixCut,
        location TextLocation,
        skipSubtree SyntaxNode? = nil,
        excludeCallLambdas bool = false,
        fixedCallSpan TextSpan? = nil
    ) bool {
        if cut.ProvisionalTree(location.Text) is not{} tree {
            return false
        }
        return StatementUsesProvisionalCore(
            cut,
            tree,
            location.Span,
            skipSubtree: skipSubtree,
            excludeCallLambdas: excludeCallLambdas,
            fixedCallSpan: fixedCallSpan
        )
    }

    private func StatementUsesProvisionalCore(
        cut PrefixCut,
        tree SyntaxTree,
        span TextSpan,
        skipSubtree SyntaxNode?,
        excludeCallLambdas bool = false,
        fixedCallSpan TextSpan? = nil
    ) bool {
        var statement SyntaxNode? = nil
        let enclosingLambdas = List[SyntaxNode]()
        var node SyntaxNode = tree.Root
        while true {
            var next SyntaxNode? = nil
            for child in node.GetChildren() {
                if child is not SyntaxToken &&
                    child.Span.Start <= span.Start &&
                    span.End <= child.Span.End &&
                    child.Span.Length > 0 {
                    next = child
                    break
                }
            }
            if next == nil {
                break
            }
            if next is LambdaExpressionSyntax || next is FunctionLiteralExpressionSyntax {
                enclosingLambdas.Add(next)
            }
            // A field or a property initializer has no statement; its declaration is the context.
            if next is StatementSyntax || next is FieldDeclarationSyntax || next is PropertyDeclarationSyntax {
                statement = next
            } else if next is BlockExpressionSyntax block &&
                block.Expression is {} tail &&
                tail.Span.Start <= span.Start &&
                span.End <= tail.Span.End {
                statement = tail
            } else if next is LambdaExpressionSyntax lambdaExpr &&
                !(lambdaExpr.Body is BlockStatementSyntax || lambdaExpr.Body is BlockExpressionSyntax) &&
                lambdaExpr.Body.Span.Start <= span.Start &&
                span.End <= lambdaExpr.Body.Span.End {
                statement = lambdaExpr.Body
            }
            node = next
        }
        if statement is {} foundStatement {
            var currentStatement = foundStatement
            while currentStatement is LabeledStatementSyntax labeled {
                currentStatement = labeled.Statement
            }
            let inExpression = currentStatement is ExpressionSyntax
            if HeaderContainsProvisional(
                cut,
                currentStatement,
                currentStatement,
                inExpression,
                false,
                span,
                skipSubtree,
                excludeCallLambdas,
                fixedCallSpan
            ) ||
                (
                cut.LaterOverloadsPossible &&
                    HeaderContainsUnproven(cut, currentStatement, currentStatement, inExpression, span, skipSubtree)
            ) ||
                HeaderUsesProvisionalName(
                cut,
                tree,
                currentStatement,
                4,
                HashSet[object](ReferenceEqualityComparer.Instance),
                skipSubtree,
                span,
                excludeCallLambdas,
                fixedCallSpan
            ) {
                return true
            }
        }
        // A report inside a lambda can depend on an enclosing call or contextual assignment target whose
        // signature or receiver uses a provisional expression (#6229). A function literal always declares its
        // parameter types and returns either its explicit type or void, so an independent body diagnostic does
        // not inherit an outer lambda's context; whole-literal conversions and captured outer-lambda variables
        // still follow the outer context.
        for var i = enclosingLambdas.Count - 1; i >= 0; i-- {
            let lambda = enclosingLambdas[i]
            if skipSubtree != nil && object.ReferenceEquals(lambda, skipSubtree) {
                continue
            }
            if lambda is FunctionLiteralExpressionSyntax funcLit {
                if funcLit.Span.Start == span.Start && funcLit.Span.End == span.End {
                    continue
                }
                if statement is {} stmt &&
                    StatementCapturesOuterLambdaName(tree, stmt, funcLit, enclosingLambdas, i, skipSubtree, span, cut) {
                    continue
                }
                break
            }
            if lambda is not LambdaExpressionSyntax {
                continue
            }
            if EnclosingCallOfArgument(tree, lambda) is {} enclosingCall {
                let enclosingFixedSpan TextSpan? = if cut.IsFixedSignatureCall(enclosingCall) {
                    enclosingCall.Span
                } else {
                    default(TextSpan?)
                }
                return cut.ContainsProvisional(
                    enclosingCall.Location,
                    lambda.Span,
                    excludeCallLambdas: true,
                    fixedCallSpan: enclosingFixedSpan
                ) ||
                    StatementUsesProvisionalCore(
                    cut,
                    tree,
                    enclosingCall.Span,
                    skipSubtree: lambda,
                    excludeCallLambdas: true,
                    fixedCallSpan: enclosingFixedSpan
                )
            }
            if EnclosingAssignmentWithTarget(tree, lambda) is {} assignment {
                return StatementUsesProvisionalCore(
                    cut,
                    tree,
                    assignment.Span,
                    skipSubtree: lambda,
                    excludeCallLambdas: false
                )
            }
        }
        return false
    }

    private func StatementCapturesOuterLambdaName(
        tree SyntaxTree,
        statement SyntaxNode,
        funcLit FunctionLiteralExpressionSyntax,
        enclosingLambdas List[SyntaxNode],
        funcLitIndex int32,
        skipSubtree SyntaxNode?,
        report TextSpan,
        cut PrefixCut
    ) bool {
        let outerLambdaNames = HashSet[string](StringComparer.Ordinal)
        for var j = 0; j < funcLitIndex; j++ {
            if enclosingLambdas[j] is LambdaExpressionSyntax outerLambda {
                for param in outerLambda.Parameters {
                    if param.Identifier is {} id && !id.IsMissing {
                        outerLambdaNames.Add(id.ValueText)
                    }
                }
                var cursor SyntaxNode = funcLit
                while tree.GetParent(cursor) is {} parent {
                    if parent is StatementSyntax && parent is not BlockStatementSyntax {
                        CollectHeaderNames(
                            parent,
                            parent,
                            false,
                            outerLambdaNames,
                            declared: true,
                            activeCode: cut.ActiveCode
                        )
                    }
                    for sibling in parent.GetChildren() {
                        if sibling.Span.End <= funcLit.Span.Start && sibling is StatementSyntax {
                            CollectHeaderNames(
                                sibling,
                                sibling,
                                false,
                                outerLambdaNames,
                                declared: true,
                                activeCode: cut.ActiveCode
                            )
                        }
                    }
                    if object.ReferenceEquals(parent, outerLambda) {
                        break
                    }
                    cursor = parent
                }
            }
        }
        if outerLambdaNames.Count == 0 {
            return false
        }
        let ownParams = HashSet[string](StringComparer.Ordinal)
        for param in funcLit.Parameters {
            if param.Identifier is {} id && !id.IsMissing {
                ownParams.Add(id.ValueText)
            }
        }
        return StatementReadsOuterLambdaName(
            tree,
            statement,
            funcLit,
            outerLambdaNames,
            ownParams,
            4,
            HashSet[object](ReferenceEqualityComparer.Instance),
            skipSubtree,
            report,
            cut
        )
    }

    private func StatementReadsOuterLambdaName(
        tree SyntaxTree,
        statement SyntaxNode,
        funcLit FunctionLiteralExpressionSyntax,
        outerLambdaNames HashSet[string],
        ownParams HashSet[string],
        depth int32,
        visited HashSet[object],
        skipSubtree SyntaxNode?,
        report TextSpan?,
        cut PrefixCut
    ) bool {
        if depth < 0 {
            return true
        }
        if !visited.Add(statement) {
            return false
        }
        let reads = HashSet[string](StringComparer.Ordinal)
        CollectHeaderNames(
            statement,
            statement,
            statement is ExpressionSyntax,
            reads,
            declared: false,
            skipSubtree: skipSubtree,
            report: report,
            activeCode: cut.ActiveCode
        )
        if reads.Count == 0 {
            return false
        }
        let earlier = List[SyntaxNode]()
        var cursor SyntaxNode = statement
        while tree.GetParent(cursor) is {} parent {
            if object.ReferenceEquals(parent, funcLit) {
                break
            }
            if parent is StatementSyntax && parent is not BlockStatementSyntax {
                earlier.Add(parent)
            }
            for sibling in parent.GetChildren() {
                if sibling.Span.End <= statement.Span.Start && sibling is StatementSyntax {
                    earlier.Add(sibling)
                }
            }
            cursor = parent
        }
        let localDecls = Dictionary[string, List[SyntaxNode]](StringComparer.Ordinal)
        for entry in earlier {
            var candidate = entry
            while candidate is LabeledStatementSyntax labeled {
                candidate = labeled.Statement
            }
            let declared = HashSet[string](StringComparer.Ordinal)
            CollectHeaderNames(candidate, candidate, false, declared, declared: true, activeCode: cut.ActiveCode)
            for name in declared {
                if !localDecls.TryGetValue(name, out var list) {
                    list = List[SyntaxNode]()
                    localDecls[name] = list
                }
                list.Add(candidate)
            }
        }
        for name in reads {
            if ownParams.Contains(name) {
                continue
            }
            if localDecls.TryGetValue(name, out var decls) {
                for decl in decls {
                    if StatementReadsOuterLambdaName(
                        tree,
                        decl,
                        funcLit,
                        outerLambdaNames,
                        ownParams,
                        depth - 1,
                        visited,
                        nil,
                        nil,
                        cut
                    ) {
                        return true
                    }
                }
                continue
            }
            if outerLambdaNames.Contains(name) {
                return true
            }
        }
        return false
    }

    /// Finds the outermost lambda or function literal along the contextual-result path from
    /// [`root`](paramref) to [`span`](paramref) (#6229).
    /// @param root The argument expression.
    /// @param span The diagnostic span.
    /// @returns The containing lambda or function literal, or `null`.
    internal func FindContainingContextualLambda(root ExpressionSyntax, span TextSpan) SyntaxNode? {
        var current SyntaxNode = root
        while true {
            if current is LambdaExpressionSyntax || current is FunctionLiteralExpressionSyntax {
                return current
            }
            if TryStepContextualResultChild(current, span) is {} next {
                current = next
                continue
            }
            return nil
        }
        return nil
    }

    private func TryStepContextualResultChild(current SyntaxNode, span TextSpan) SyntaxNode? {
        if current is ParenthesizedExpressionSyntax paren && SpanContains(paren.Expression.Span, span) {
            return paren.Expression
        }
        if current is CheckedExpressionSyntax checkedExpr && SpanContains(checkedExpr.Expression.Span, span) {
            return checkedExpr.Expression
        }
        if current is BlockExpressionSyntax block && block.Expression is {} tail && SpanContains(tail.Span, span) {
            return tail
        }
        if current is ConditionalExpressionSyntax cond {
            if SpanContains(cond.WhenTrue.Span, span) {
                return cond.WhenTrue
            }
            if SpanContains(cond.WhenFalse.Span, span) {
                return cond.WhenFalse
            }
        }
        if current is IfExpressionSyntax ifExpr {
            if SpanContains(ifExpr.ThenBlock.Span, span) {
                return ifExpr.ThenBlock
            }
            if ifExpr.ElseExpression is {} elseExpr && SpanContains(elseExpr.Span, span) {
                return elseExpr
            }
        }
        if current is IfLetExpressionSyntax ifLet {
            if SpanContains(ifLet.ThenBlock.Span, span) {
                return ifLet.ThenBlock
            }
            if ifLet.ElseExpression is {} elseExpr && SpanContains(elseExpr.Span, span) {
                return elseExpr
            }
        }
        if current is SwitchExpressionSyntax sw {
            for arm in sw.Arms {
                if SpanContains(arm.Result.Span, span) {
                    return arm.Result
                }
            }
        }
        if current is BinaryExpressionSyntax binary && binary.OperatorToken.Kind == SyntaxKind.QuestionQuestionToken {
            if SpanContains(binary.Left.Span, span) {
                return binary.Left
            }
            if SpanContains(binary.Right.Span, span) {
                return binary.Right
            }
        }
        return nil
    }

    private func SpanContains(outer TextSpan, inner TextSpan) bool -> outer.Start <= inner.Start &&
        inner.End <= outer.End

    private func TryStepContextualResultParent(
        tree SyntaxTree,
        current SyntaxNode,
        includeNamedArguments bool
    ) SyntaxNode? {
        if tree.GetParent(current) is not{} parent {
            return nil
        }
        if parent is ParenthesizedExpressionSyntax paren && object.ReferenceEquals(paren.Expression, current) {
            return parent
        }
        if parent is CheckedExpressionSyntax checkedExpr && object.ReferenceEquals(checkedExpr.Expression, current) {
            return parent
        }
        if includeNamedArguments && parent is NamedArgumentExpressionSyntax named && object.ReferenceEquals(
            named.Expression,
            current
        ) {
            return parent
        }
        if parent is BlockExpressionSyntax block && object.ReferenceEquals(block.Expression, current) {
            return parent
        }
        if parent is ConditionalExpressionSyntax cond &&
            (object.ReferenceEquals(cond.WhenTrue, current) || object.ReferenceEquals(cond.WhenFalse, current)) {
            return parent
        }
        if parent is IfExpressionSyntax ifExpr &&
            (
            object.ReferenceEquals(ifExpr.ThenBlock, current) || object.ReferenceEquals(ifExpr.ElseExpression, current)
        ) {
            return parent
        }
        if parent is IfLetExpressionSyntax ifLet &&
            (
            object.ReferenceEquals(ifLet.ThenBlock, current) || object.ReferenceEquals(ifLet.ElseExpression, current)
        ) {
            return parent
        }
        if parent is SwitchExpressionArmSyntax arm && object.ReferenceEquals(arm.Result, current) {
            return parent
        }
        if parent is SwitchExpressionSyntax && current is SwitchExpressionArmSyntax {
            return parent
        }
        if parent is BinaryExpressionSyntax binary &&
            binary.OperatorToken.Kind == SyntaxKind.QuestionQuestionToken &&
            (object.ReferenceEquals(binary.Left, current) || object.ReferenceEquals(binary.Right, current)) {
            return parent
        }
        return nil
    }

    private func EnclosingAssignmentWithTarget(tree SyntaxTree, expression SyntaxNode) SyntaxNode? {
        var current SyntaxNode = expression
        while true {
            if TryStepContextualResultParent(tree, current, includeNamedArguments: false) is {} nextParent {
                current = nextParent
                continue
            }
            if tree.GetParent(current) is not{} parent {
                return nil
            }
            if (parent is IndexAssignmentExpressionSyntax idx && object.ReferenceEquals(idx.Value, current)) ||
                (
                parent is MemberIndexAssignmentExpressionSyntax memIdx && object.ReferenceEquals(memIdx.Value, current)
            ) ||
                (parent is FieldAssignmentExpressionSyntax fld && object.ReferenceEquals(fld.Value, current)) ||
                (
                parent is MemberFieldAssignmentExpressionSyntax memFld && object.ReferenceEquals(memFld.Value, current)
            ) ||
                (parent is AssignmentExpressionSyntax assign && object.ReferenceEquals(assign.Expression, current)) ||
                (
                parent is NullCoalescingAssignmentExpressionSyntax nullAssign && object.ReferenceEquals(
                    nullAssign.Value,
                    current
                )
            ) ||
                (
                parent is EventSubscriptionExpressionSyntax eventSub && object.ReferenceEquals(eventSub.Value, current)
            ) {
                return parent
            }
            if parent is PropertyInitializerSyntax propInit && object.ReferenceEquals(propInit.Value, current) &&
                tree.GetParent(propInit) is ObjectCreationExpressionSyntax objCreation {
                return objCreation
            }
            if parent is FieldInitializerSyntax fieldInit && object.ReferenceEquals(fieldInit.Value, current) &&
                tree.GetParent(fieldInit) is WithExpressionSyntax withExpr {
                return withExpr
            }
            return nil
        }
        return nil
    }

    internal func IsFixedSignatureArgument(cut PrefixCut?, expression ExpressionSyntax, fixedCallSpan TextSpan?) bool {
        if EnclosingCallOfArgument(expression.SyntaxTree, expression) is not{} enclosingCall {
            return false
        }
        if fixedCallSpan is {} callSpan &&
            enclosingCall.Span.Start == callSpan.Start &&
            enclosingCall.Span.End == callSpan.End {
            return true
        }
        return cut != nil && cut.IsFixedSignatureCall(enclosingCall)
    }

    internal func EnclosingCallOfArgumentExact(tree SyntaxTree, expression SyntaxNode, callSpan TextSpan) bool {
        return EnclosingCallOfArgument(tree, expression) is {} call &&
            call.Span.Start == callSpan.Start &&
            call.Span.End == callSpan.End
    }

    internal func EnclosingCallOfArgument(tree SyntaxTree, expression SyntaxNode) SyntaxNode? {
        var current SyntaxNode = expression
        while true {
            if TryStepContextualResultParent(tree, current, includeNamedArguments: true) is {} nextParent {
                current = nextParent
                continue
            }
            if tree.GetParent(current) is not{} parent {
                return nil
            }
            if parent is CallExpressionSyntax call {
                return if object.ReferenceEquals(call.Callee, current) {
                    default(SyntaxNode?)
                } else {
                    call
                }
            }
            if parent is BaseInterfaceCallExpressionSyntax {
                return parent
            }
            return nil
        }
        return nil
    }

    // A statement can read a variable whose type an earlier statement inferred from a provisional
    // expression, through any form of read (an assignment target, the `await` of an `async let`, a narrowed
    // read, the call of a function value). The check is by name, so it errs toward a provisional report: a
    // name of the header that an earlier statement in scope, or an enclosing statement's header, also
    // contains, where that statement uses a provisional expression, directly or by another such name.
    private func HeaderUsesProvisionalName(
        cut PrefixCut,
        tree SyntaxTree,
        statement SyntaxNode,
        depth int32,
        visited HashSet[object],
        skipSubtree SyntaxNode? = nil,
        report TextSpan? = nil,
        excludeCallLambdas bool = false,
        fixedCallSpan TextSpan? = nil
    ) bool {
        // The search errs toward a provisional report when it runs out of depth.
        if depth < 0 {
            return true
        }
        if !visited.Add(statement) {
            return false
        }
        let names = HashSet[string](StringComparer.Ordinal)
        CollectHeaderNames(
            statement,
            statement,
            statement is ExpressionSyntax,
            names,
            declared: false,
            skipSubtree: skipSubtree,
            report: report,
            declaredSpans: nil,
            excludeCallLambdas: excludeCallLambdas,
            fixedCallSpan: fixedCallSpan,
            cut: cut
        )
        if names.Count == 0 {
            return false
        }
        let earlier = List[SyntaxNode]()
        var current SyntaxNode = statement
        while tree.GetParent(current) is {} parent {
            if parent is StatementSyntax && parent is not BlockStatementSyntax {
                earlier.Add(parent)
            }
            for sibling in parent.GetChildren() {
                if sibling.Span.End <= statement.Span.Start &&
                    (sibling is StatementSyntax || sibling is GlobalStatementSyntax) {
                    earlier.Add(sibling)
                }
            }
            current = parent
        }
        // A global is visible in every member, wherever its statement is, also in another tree.
        for member in tree.Root.Members {
            if member is GlobalStatementSyntax global && !(global.Span.End <= statement.Span.Start) {
                earlier.Add(global)
            }
        }
        for other in cut.ProvisionalTreeList() {
            if !object.ReferenceEquals(other, tree) {
                for member in other.Root.Members {
                    if member is GlobalStatementSyntax global {
                        earlier.Add(global)
                    }
                }
            }
        }
        for entry in earlier {
            var candidate SyntaxNode = if entry is GlobalStatementSyntax global {
                global.Statement
            } else {
                entry
            }
            while candidate is LabeledStatementSyntax labeled {
                candidate = labeled.Statement
            }
            let declared = HashSet[string](StringComparer.Ordinal)
            let declaredSpans = Dictionary[string, TextSpan](StringComparer.Ordinal)
            CollectHeaderNames(
                candidate,
                candidate,
                false,
                declared,
                declared: true,
                skipSubtree: nil,
                report: nil,
                declaredSpans: declaredSpans
            )
            if !declared.Overlaps(names) {
                continue
            }
            var candidateUsesProvisional = false
            for matchedName in names {
                if declaredSpans.TryGetValue(matchedName, out var declSpan) &&
                    HeaderContainsProvisional(cut, candidate, candidate, false, false, declSpan, nil) {
                    candidateUsesProvisional = true
                    break
                }
            }
            if candidateUsesProvisional || HeaderUsesProvisionalName(cut, tree, candidate, depth - 1, visited) {
                return true
            }
        }
        return false
    }

    // With nothing after the cut, a call, a member access or an index expression of a statement's header
    // counts as provisional unless the binder showed it to be fixed, so a binding path without a record
    // errs toward a provisional report (#6179).
    // A node that contains the report is still binding when the binder reports inside it; the premises of
    // its call frame cover such a report.
    private func HeaderContainsUnproven(
        cut PrefixCut,
        statement SyntaxNode,
        node SyntaxNode,
        inExpression bool,
        report TextSpan,
        skipSubtree SyntaxNode? = nil
    ) bool {
        if skipSubtree != nil && object.ReferenceEquals(node, skipSubtree) {
            return false
        }
        if node is NameOfExpressionSyntax {
            return false
        }
        if node is InterpolatedStringExpressionSyntax {
            for child in node.GetChildren() {
                if child is not SyntaxToken && child.Span.Start <= report.Start && report.End <= child.Span.End {
                    if HeaderContainsUnproven(cut, statement, child, true, report, skipSubtree) {
                        return true
                    }
                }
            }
            return false
        }
        let containsReport = node.Span.Start <= report.Start && report.End <= node.Span.End
        if (node is CallExpressionSyntax || node is IndexExpressionSyntax || IsOutermostAccessor(node)) &&
            !containsReport &&
            !cut.IsFixed(node) {
            return true
        }
        for child in node.GetChildren() {
            if child is SyntaxToken {
                continue
            }
            if !inExpression && child is StatementSyntax && !object.ReferenceEquals(child, statement) {
                continue
            }
            if child is FunctionLiteralExpressionSyntax || child is LambdaExpressionSyntax {
                continue
            }
            if HeaderContainsUnproven(
                cut,
                statement,
                child,
                inExpression || child is ExpressionSyntax,
                report,
                skipSubtree
            ) {
                return true
            }
        }
        return false
    }

    private func IsOutermostAccessor(node SyntaxNode) bool -> node is AccessorExpressionSyntax &&
        !(node.Parent is AccessorExpressionSyntax parent && object.ReferenceEquals(parent.RightPart, node))

    // The identifiers of a statement's header, not those of its nested statements or of a function
    // literal's body. With [`declared`](paramref), the names that it declares or writes (an identifier that
    // is not a read in an expression, or the target of an assignment); otherwise the simple names that it
    // reads (not the member name of an access).
    private func CollectHeaderNames(
        statement SyntaxNode,
        node SyntaxNode,
        inExpression bool,
        names HashSet[string],
        declared bool,
        skipSubtree SyntaxNode? = nil,
        report TextSpan? = nil,
        declaredSpans Dictionary[string, TextSpan]? = nil,
        excludeCallLambdas bool = false,
        fixedCallSpan TextSpan? = nil,
        cut PrefixCut? = nil,
        activeCode ConditionalCompilationMap? = nil,
        publicationEnds Dictionary[string, int32]? = nil
    ) {
        if skipSubtree != nil && object.ReferenceEquals(node, skipSubtree) {
            return
        }
        if !declared && node is NameOfExpressionSyntax {
            return
        }
        if !declared && node is InterpolatedStringExpressionSyntax {
            if report is {} reportSpan {
                for child in node.GetChildren() {
                    if activeCode != nil && !activeCode.IsActive(child) {
                        continue
                    }
                    if child is not SyntaxToken &&
                        child.Span.Start <= reportSpan.Start &&
                        reportSpan.End <= child.Span.End {
                        CollectHeaderNames(
                            statement,
                            child,
                            true,
                            names,
                            declared,
                            skipSubtree,
                            report,
                            declaredSpans,
                            excludeCallLambdas,
                            fixedCallSpan,
                            cut,
                            activeCode,
                            publicationEnds
                        )
                    }
                }
            }
            return
        }
        for child in node.GetChildren() {
            if activeCode != nil && !activeCode.IsActive(child) {
                continue
            }
            if child is SyntaxToken token {
                if token.Kind == SyntaxKind.IdentifierToken && !token.IsMissing && IsNameOfKind(node, token, declared) {
                    names.Add(token.ValueText)
                    if declared && declaredSpans != nil {
                        declaredSpans[token.ValueText] = token.Span
                    }
                    if declared && publicationEnds != nil {
                        let pubEnd = GetDeclarationPublicationEnd(node)
                        if !publicationEnds.TryGetValue(token.ValueText, out var existingPubEnd) ||
                            pubEnd < existingPubEnd {
                            publicationEnds[token.ValueText] = pubEnd
                        }
                    }
                }
                continue
            }
            if skipSubtree != nil && object.ReferenceEquals(child, skipSubtree) {
                continue
            }
            if !inExpression && child is StatementSyntax && !object.ReferenceEquals(child, statement) &&
                !IsHeaderSubStatement(node, child) {
                continue
            }
            if child is FunctionLiteralExpressionSyntax {
                continue
            }
            if excludeCallLambdas &&
                child is ExpressionSyntax exprChild &&
                IsFixedSignatureArgument(cut, exprChild, fixedCallSpan) {
                continue
            }
            if child is LambdaExpressionSyntax l {
                if declared {
                    continue
                }
                if excludeCallLambdas {
                    if l.Body is BlockExpressionSyntax || l.Body is BlockStatementSyntax {
                        if l.Body is BlockExpressionSyntax block {
                            if block.Expression is {} tail {
                                CollectHeaderNames(
                                    statement,
                                    tail,
                                    true,
                                    names,
                                    declared,
                                    skipSubtree,
                                    report,
                                    declaredSpans,
                                    excludeCallLambdas,
                                    fixedCallSpan,
                                    cut,
                                    activeCode,
                                    publicationEnds
                                )
                            }
                            let blockReturns = List[ReturnStatementSyntax]()
                            for stmt in block.Statements {
                                if stmt is ReturnStatementSyntax ret {
                                    blockReturns.Add(ret)
                                } else {
                                    CollectBlockReturnStatements(stmt, blockReturns)
                                }
                            }
                            for ret in blockReturns {
                                CollectHeaderNames(
                                    statement,
                                    ret,
                                    false,
                                    names,
                                    declared,
                                    skipSubtree,
                                    report,
                                    declaredSpans,
                                    excludeCallLambdas,
                                    fixedCallSpan,
                                    cut,
                                    activeCode,
                                    publicationEnds
                                )
                            }
                        }
                        continue
                    }
                }
            }
            CollectHeaderNames(
                statement,
                child,
                inExpression || child is ExpressionSyntax,
                names,
                declared,
                skipSubtree,
                report,
                declaredSpans,
                excludeCallLambdas,
                fixedCallSpan,
                cut,
                activeCode,
                publicationEnds
            )
        }
    }

    // Returns the source position at which a header declaration inside [`node`](paramref) becomes
    // visible in scope: after its initializer/range expression rather than at its identifier token
    // (mirroring StatementBinder.Narrowing, where ordinary initializers bind before publishing the
    // local) (#6247).
    private func GetDeclarationPublicationEnd(node SyntaxNode) int32 {
        if node is ForRangeStatementSyntax forRange {
            return forRange.Collection.Span.End
        }
        if node is AwaitForRangeStatementSyntax awaitForRange {
            return awaitForRange.Stream.Span.End
        }
        if node is ForEllipsisStatementSyntax forEllipsis {
            return forEllipsis.UpperBound.Span.End
        }
        if node is MultiAssignmentDeclarationExpressionSyntax || node is NameExpressionSyntax {
            var cur SyntaxNode? = node
            while cur != nil {
                if cur is MultiAssignmentStatementSyntax multi {
                    return multi.Span.End
                }
                cur = cur.Parent
            }
        }
        return node.Span.End
    }

    // Whether an identifier whose parent is [`parent`](paramref) declares a name (with
    // [`declared`](paramref)) or reads a simple name.
    private func IsNameOfKind(parent SyntaxNode, token SyntaxToken, declared bool) bool {
        if parent is AssignmentExpressionSyntax {
            return true
        }
        if parent is MultiAssignmentDeclarationExpressionSyntax multiDecl {
            return declared && object.ReferenceEquals(token, multiDecl.Identifier)
        }
        if parent is RefArgumentExpressionSyntax refArg {
            return declared && refArg.DeclarationIdentifier != nil && object.ReferenceEquals(
                token,
                refArg.DeclarationIdentifier
            )
        }
        if parent is NamedDeconstructionFieldSyntax namedField {
            return declared && object.ReferenceEquals(token, namedField.LocalIdentifier)
        }
        if parent is IndexAssignmentExpressionSyntax indexAssign {
            return !declared && object.ReferenceEquals(token, indexAssign.TargetIdentifier)
        }
        if parent is FieldAssignmentExpressionSyntax fieldAssign {
            return !declared && object.ReferenceEquals(token, fieldAssign.Receiver)
        }
        if declared && parent is NameExpressionSyntax && parent.Parent is MultiAssignmentStatementSyntax multi {
            for target in multi.Targets {
                if object.ReferenceEquals(target, parent) {
                    return true
                }
            }
            return false
        }
        let read = (
            parent is NameExpressionSyntax || parent is CallExpressionSyntax || parent is GenericNameExpressionSyntax
        ) &&
            !IsMemberName(parent)
        return if declared {
            parent is not ExpressionSyntax
        } else {
            read
        }
    }

    // Whether [`child`](paramref) is a statement that belongs to [`parent`](paramref)'s header rather than
    // its nested body (`if init; cond`, `for init; cond; post`, `using let`, `await using let`, `label:`).
    private func IsHeaderSubStatement(parent SyntaxNode, child SyntaxNode) bool {
        if parent is IfStatementSyntax ifStmt {
            return object.ReferenceEquals(ifStmt.Initializer, child)
        }
        if parent is IfExpressionSyntax ifExpr {
            return object.ReferenceEquals(ifExpr.Initializer, child)
        }
        if parent is ForClauseStatementSyntax forClause {
            return object.ReferenceEquals(forClause.Initializer, child) || object.ReferenceEquals(forClause.Post, child)
        }
        if parent is UsingStatementSyntax usingStmt {
            return object.ReferenceEquals(usingStmt.Declaration, child)
        }
        if parent is AwaitUsingStatementSyntax awaitUsingStmt {
            return object.ReferenceEquals(awaitUsingStmt.Declaration, child)
        }
        if parent is LabeledStatementSyntax labeled {
            return object.ReferenceEquals(labeled.Statement, child)
        }
        return false
    }

    private func IsMemberName(node SyntaxNode) bool -> node.Parent is AccessorExpressionSyntax accessor &&
        object.ReferenceEquals(accessor.RightPart, node)

    /// Returns a value that tells whether a later source type can change the report at
    /// [`location`](paramref) by hiding an imported type, when nothing follows the cut (#6215, #6247).
    /// @remarks The test is opt-in and reads only the final active syntax trees, so chained and scratch
    /// binds agree. A report stays final only when its statement and every variable, type parameter,
    /// source receiver, nested narrowing, or qualified imported type it depends on can be proved
    /// immune to hiding by any later source declaration.
    /// @param cut The prefix cut.
    /// @param location The location of the report.
    /// @param activeCode The activity map of the prefix compilation.
    /// @returns `true` when the report is not final.
    internal func MayDependOnLaterType(
        cut PrefixCut,
        location TextLocation,
        activeCode ConditionalCompilationMap
    ) bool {
        if !cut.LaterOverloadsPossible {
            return false
        }
        if cut.ProvisionalTree(location.Text) is not{} tree {
            return true
        }
        let span = location.Span
        var statement StatementSyntax? = nil
        var function FunctionDeclarationSyntax? = nil
        var enclosingType SyntaxNode? = nil
        var enclosingStruct StructDeclarationSyntax? = nil
        var inSharedBlock = false
        var supported = false
        var node SyntaxNode = tree.Root
        while true {
            var next SyntaxNode? = nil
            for child in node.GetChildren() {
                if child.Span.Start <= span.Start && span.End <= child.Span.End && child.Span.Length > 0 {
                    next = child
                    break
                }
            }
            if next == nil {
                break
            }
            if next is StructDeclarationSyntax structDecl {
                enclosingType = structDecl
                enclosingStruct = structDecl
                inSharedBlock = false
                function = nil
                statement = nil
                supported = false
            } else if next is InterfaceDeclarationSyntax ifaceDecl {
                enclosingType = ifaceDecl
                enclosingStruct = nil
                inSharedBlock = false
                function = nil
                statement = nil
                supported = false
            } else if next is SharedBlockSyntax {
                inSharedBlock = true
            } else if next is FunctionDeclarationSyntax declaration {
                function = declaration
                statement = nil
                supported = false
            } else if function != nil && object.ReferenceEquals(next, function.Body) {
                supported = true
            } else if next is GlobalStatementSyntax && function == nil && enclosingType == nil {
                supported = true
            } else if next is FunctionLiteralExpressionSyntax ||
                next is LambdaExpressionSyntax ||
                next is AnonymousClassExpressionSyntax ||
                next is PropertyDeclarationSyntax ||
                next is FieldDeclarationSyntax ||
                next is ConstructorDeclarationSyntax ||
                next is TypeClauseSyntax {
                // Excluded lexical boundaries are monotone: an inner method or body (such as a method
                // inside an anonymous object) cannot re-enable eligibility under an outer receiver (#6247).
                return true
            } else if supported && next is StatementSyntax inner {
                statement = inner
            }
            node = next
        }
        if !supported || statement == nil {
            return true
        }
        let index = cut.GetLaterTypeIndex(activeCode)
        let typeParameters = CollectInScopeTypeParameters(tree, function ?? cast[SyntaxNode](statement), index)
        let packageName = index.GetPackageName(tree.Root)
        var enclosingThisType StructDeclarationSyntax? = nil
        if function != nil &&
            enclosingStruct != nil &&
            !inSharedBlock &&
            !enclosingStruct.IsShared &&
            !function.IsExtension &&
            !function.HasStaticModifier {
            enclosingThisType = enclosingStruct
        }
        let bodyRoot SyntaxNode = if function != nil && function.Body is {} fnBody {
            fnBody
        } else {
            tree.Root
        }
        let context = LaterTypeContext(
            cut,
            tree,
            bodyRoot,
            function,
            enclosingType,
            enclosingThisType,
            packageName,
            typeParameters,
            index,
            activeCode
        )
        return !IsIndependentOfLaterTypes(statement, context, 4, HashSet[object](ReferenceEqualityComparer.Instance))
    }

    // Collects every type parameter in scope from [`start`](paramref) outward (including implicit generic
    // owner type parameters brought into open-self operator and conversion-operator scope per
    // `DeclarationBinder.GetGenericOperatorOwnerTypeParameters`); innermost wins (#6247).
    private func CollectInScopeTypeParameters(
        tree SyntaxTree,
        start SyntaxNode,
        index LaterTypeIndex? = nil
    ) Dictionary[string, TypeParameterSyntax] {
        let result = Dictionary[string, TypeParameterSyntax](StringComparer.Ordinal)
        for var ancestor SyntaxNode? = start; ancestor != nil; ancestor = tree.GetParent(ancestor!!) {
            let list TypeParameterListSyntax? = switch ancestor {
                case f is FunctionDeclarationSyntax: f.TypeParameterList
                case s is StructDeclarationSyntax: s.TypeParameterList
                case i is InterfaceDeclarationSyntax: i.TypeParameterList
                default: default(TypeParameterListSyntax?)
            }
            if list != nil {
                for tp in list.Parameters {
                    let tpName = tp.Identifier.ValueText
                    if !string.IsNullOrEmpty(tpName) && !result.ContainsKey(tpName) {
                        result[tpName] = tp
                    }
                }
            }
            if ancestor is FunctionDeclarationSyntax fn && index != nil {
                CollectImplicitOperatorOwnerTypeParameters(fn, index, result)
            }
        }
        return result
    }

    // Matches `DeclarationBinder.GetGenericOperatorOwnerTypeParameters` / `TryGetOpenSelfTypeParameters`:
    // an extension operator (`func (b Box[T]) operator + (...)`) or conversion operator
    // (`func operator implicit (b Box[T]) ...`) brings its same-package generic owner's type parameters
    // into scope before built-in keyword types (#6247).
    private func CollectImplicitOperatorOwnerTypeParameters(
        function FunctionDeclarationSyntax,
        index LaterTypeIndex,
        result Dictionary[string, TypeParameterSyntax]
    ) {
        let packageName = index.GetPackageName(function.SyntaxTree.Root)
        if function.IsExtension && function.Identifier.ValueText.StartsWith("op_", StringComparison.Ordinal) {
            if function.Receiver is {Type: {} receiverType} {
                TryAddOpenSelfOwnerTypeParameters(receiverType, packageName, index, result)
            }
            return
        }
        if function.IsConversionOperator {
            if function.Parameters.Count > 0 &&
                TryAddOpenSelfOwnerTypeParameters(function.Parameters[0].Type, packageName, index, result) {
                return
            }
            let _ = TryAddOpenSelfOwnerTypeParameters(function.Type, packageName, index, result)
        }
    }

    private func TryAddOpenSelfOwnerTypeParameters(
        clause TypeClauseSyntax?,
        packageName string,
        index LaterTypeIndex,
        result Dictionary[string, TypeParameterSyntax]
    ) bool {
        if clause == nil ||
            clause.HasQualifier ||
            !clause.HasTypeArguments ||
            clause.IsArray ||
            clause.IsParenthesizedNullable ||
            clause.Identifier is not{} ownerId ||
            clause.TypeArguments is not{} typeArgs ||
            typeArgs.Count == 0 {
            return false
        }
        if index.TryLookupSamePackageType(
            packageName,
            ownerId.ValueText,
            typeArgs.Count
        ) is not StructDeclarationSyntax ownerStruct ||
            ownerStruct.TypeParameterList is not{} ownerTpList ||
            ownerTpList.Parameters.Count != typeArgs.Count {
            return false
        }
        for var i = 0; i < typeArgs.Count; i++ {
            let arg = typeArgs[i]
            if arg.Identifier is not{} argId ||
                arg.HasQualifier ||
                arg.HasTypeArguments ||
                arg.IsArray ||
                arg.IsNullable ||
                arg.IsParenthesizedNullable ||
                arg.IsTuple ||
                arg.IsFunction ||
                arg.IsMap ||
                arg.IsChannel ||
                arg.IsPointer ||
                arg.IsSequence ||
                argId.ValueText != ownerTpList.Parameters[i].Identifier.ValueText {
                return false
            }
        }
        for var cursor SyntaxNode? = ownerStruct; cursor != nil; cursor = ownerStruct.SyntaxTree.GetParent(cursor!!) {
            let list TypeParameterListSyntax? = switch cursor {
                case s is StructDeclarationSyntax: s.TypeParameterList
                case i is InterfaceDeclarationSyntax: i.TypeParameterList
                default: default(TypeParameterListSyntax?)
            }
            if list != nil {
                for tp in list.Parameters {
                    let tpName = tp.Identifier.ValueText
                    if !string.IsNullOrEmpty(tpName) && !result.ContainsKey(tpName) {
                        result[tpName] = tp
                    }
                }
            }
        }
        return true
    }

    private func HasOutParameter(function FunctionDeclarationSyntax) bool {
        for parameter in function.Parameters {
            if parameter.RefKindModifier?.Text == "out" {
                return true
            }
        }
        return false
    }

    // Whether the header of [`statement`](paramref) and what it reads can be shown not to depend on a type
    // that a later declaration can hide (#6215, #6247).
    private func IsIndependentOfLaterTypes(
        statement StatementSyntax,
        context LaterTypeContext,
        depth int32,
        visited HashSet[object]
    ) bool {
        if depth < 0 {
            return false
        }
        if !visited.Add(statement) {
            return true
        }
        if statement is ReturnStatementSyntax {
            if context.Function is {} fn {
                if fn.Type is {} returnType {
                    if ResolveTypeClause(
                        returnType,
                        context.TypeParameters,
                        nil,
                        context.EnclosingType,
                        context.PackageName,
                        context.Index,
                        depth
                    ).Kind == LaterTypeKind.Dependent {
                        return false
                    }
                } else if HasInferredAnonymousReturn(fn.Body) {
                    return false
                }
                // An `out` parameter's definite-assignment check on `return` depends on reachability and
                // assignments in earlier and enclosing statements (#6241, #6247).
                if HasOutParameter(fn) && !EarlierAndEnclosingAreIndependent(statement, context, depth - 1, visited) {
                    return false
                }
            }
        }
        // A yielded value converts to the element type of the result, which the test does not follow.
        if statement is YieldStatementSyntax {
            return false
        }
        // Annotations on a variable declaration (e.g. `@Obsolete let v = 1`) resolve via type lookup
        // and can drive use-site diagnostics (`GS0204`) (#6247).
        if statement is VariableDeclarationSyntax varDeclStmt &&
            !AnnotationsAreIndependent(
            varDeclStmt.Annotations,
            context.TypeParameters,
            nil,
            context.EnclosingType,
            context.PackageName,
            context.Index,
            depth - 1
        ) {
            return false
        }
        // Implicit disposal lookup (`Dispose` / `DisposeAsync`) walks the resource type's declared
        // methods and inherited base hierarchy, which a later hiding base type can alter (#6247).
        if statement is UsingStatementSyntax usingStmt {
            if !AnnotationsAreIndependent(
                usingStmt.Declaration.Annotations,
                context.TypeParameters,
                nil,
                context.EnclosingType,
                context.PackageName,
                context.Index,
                depth - 1
            ) {
                return false
            }
            if !IsDisposalTargetIndependent(usingStmt, usingStmt.Declaration, "Dispose", context, depth - 1, visited) {
                return false
            }
        } else if statement is AwaitUsingStatementSyntax awaitUsingStmt {
            if !AnnotationsAreIndependent(
                awaitUsingStmt.Declaration.Annotations,
                context.TypeParameters,
                nil,
                context.EnclosingType,
                context.PackageName,
                context.Index,
                depth - 1
            ) {
                return false
            }
            if !IsDisposalTargetIndependent(
                awaitUsingStmt,
                awaitUsingStmt.Declaration,
                "DisposeAsync",
                context,
                depth - 1,
                visited
            ) {
                return false
            }
        } else if statement is VariableDeclarationSyntax {
            let parent = context.Tree.GetParent(statement)
            if parent is UsingStatementSyntax parentUsing && object.ReferenceEquals(
                parentUsing.Declaration,
                statement
            ) {
                if !IsDisposalTargetIndependent(
                    parentUsing,
                    parentUsing.Declaration,
                    "Dispose",
                    context,
                    depth - 1,
                    visited
                ) {
                    return false
                }
            } else if parent is AwaitUsingStatementSyntax parentAwaitUsing && object.ReferenceEquals(
                parentAwaitUsing.Declaration,
                statement
            ) {
                if !IsDisposalTargetIndependent(
                    parentAwaitUsing,
                    parentAwaitUsing.Declaration,
                    "DisposeAsync",
                    context,
                    depth - 1,
                    visited
                ) {
                    return false
                }
            }
        }
        if statement is SwitchStatementSyntax swStmt {
            if ResolveExpressionShape(swStmt.Expression, statement, context, depth, visited).Kind !=
            LaterTypeKind.Keyword {
                return false
            }
        }
        if statement is GuardLetStatementSyntax guardLet &&
            !SubtreeIsIndependent(guardLet.ElseStatement, context, depth - 1, visited, requireKeywordTargets: false) {
            return false
        }
        return HeaderNodeIsIndependent(statement, statement, false, context, depth, visited)
    }

    // Verifies that the implicit `Dispose` / `DisposeAsync` lookup for a `using` / `await using`
    // resource cannot change under a later hiding type (#6247).
    private func IsDisposalTargetIndependent(
        usingNode StatementSyntax,
        declaration VariableDeclarationSyntax,
        disposeMethodName string,
        context LaterTypeContext,
        depth int32,
        visited HashSet[object]
    ) bool {
        if depth < 0 {
            return false
        }
        let resourceShape = if declaration.TypeClause is {} typeClause {
            ResolveTypeClause(
                typeClause,
                context.TypeParameters,
                nil,
                context.EnclosingType,
                context.PackageName,
                context.Index,
                depth
            )
        } else if declaration.Initializer is {} initializer {
            ResolveExpressionShape(initializer, usingNode, context, depth, visited)
        } else {
            LaterTypeShape.Dependent
        }
        if resourceShape.Kind == LaterTypeKind.Keyword {
            return true
        }
        if resourceShape.Kind != LaterTypeKind.SourceStruct || resourceShape.StructDecl is not{} structDecl {
            return false
        }
        return IsDisposalTypeHierarchyIndependent(
            structDecl,
            resourceShape.TypeArgMap,
            disposeMethodName,
            context,
            depth
        )
    }

    // Verifies that [`decl`](paramref)'s own disposal methods and transitive base hierarchy are
    // complete at the cut (neither open nor partial) and immune to hiding by a later source type (#6247).
    private func IsDisposalTypeHierarchyIndependent(
        decl StructDeclarationSyntax,
        typeArgMap Dictionary[string, LaterTypeShape]?,
        disposeMethodName string,
        context LaterTypeContext,
        depth int32
    ) bool {
        if depth < 0 {
            return false
        }
        if context.Index.GetStructParts(decl) is not{} parts {
            return false
        }
        let declPkg = context.Index.GetPackageName(decl.SyntaxTree.Root)
        for part in parts {
            if IsIncompleteType(part, context.Cut) {
                return false
            }
            let partTypeParams = CollectInScopeTypeParameters(part.SyntaxTree, part)
            let outerScope = part.SyntaxTree.GetParent(part)
            if !AnnotationsAreIndependent(
                part.Annotations,
                partTypeParams,
                typeArgMap,
                outerScope,
                declPkg,
                context.Index,
                depth - 1
            ) {
                return false
            }
            for baseClause in part.BaseTypeClauses {
                let baseShape = ResolveTypeClause(
                    baseClause,
                    partTypeParams,
                    typeArgMap,
                    outerScope,
                    declPkg,
                    context.Index,
                    depth - 1
                )
                if baseShape.Kind == LaterTypeKind.Keyword {
                    continue
                }
                if baseShape.Kind == LaterTypeKind.SourceStruct && baseShape.StructDecl is {} baseDecl {
                    if !IsDisposalTypeHierarchyIndependent(
                        baseDecl,
                        baseShape.TypeArgMap,
                        disposeMethodName,
                        context,
                        depth - 1
                    ) {
                        return false
                    }
                    continue
                }
                return false
            }
            if !part.IsShared {
                for method in part.Methods {
                    if !context.ActiveCode.IsActive(method) ||
                        method.HasStaticModifier ||
                        method.IsExtension ||
                        method.HasExplicitInterfaceClause ||
                        method.Identifier.ValueText != disposeMethodName ||
                        method.Parameters.Count != 0 {
                        continue
                    }
                    if !AnnotationsAreIndependent(
                        method.Annotations,
                        partTypeParams,
                        typeArgMap,
                        part,
                        declPkg,
                        context.Index,
                        depth - 1
                    ) {
                        return false
                    }
                    if method.Type is {} retType {
                        if ResolveTypeClause(
                            retType,
                            partTypeParams,
                            typeArgMap,
                            part,
                            declPkg,
                            context.Index,
                            depth - 1
                        ).Kind == LaterTypeKind.Dependent {
                            return false
                        }
                    } else if HasInferredAnonymousReturn(method.Body) {
                        return false
                    }
                }
            }
        }
        return true
    }

    // Matches `DeclarationBinder.InferAnonymousClassLiteralReturnType` (#6247): an omitted return-type
    // clause whose desugared body is a single `return <anonymous-class-literal>` infers a non-void
    // return type (synthesized anonymous class or declared supertype) rather than defaulting to `void`.
    internal func HasInferredAnonymousReturn(body BlockStatementSyntax?) bool -> body != nil &&
        body.Statements.Length == 1 &&
        body.Statements[0] is ReturnStatementSyntax{Expression: AnonymousClassExpressionSyntax}

    // Verifies every enclosing and earlier statement in the body up to [`statement`](paramref).
    private func EarlierAndEnclosingAreIndependent(
        statement StatementSyntax,
        context LaterTypeContext,
        depth int32,
        visited HashSet[object]
    ) bool {
        if depth < 0 {
            return false
        }
        let earlier = CollectEarlierStatements(statement, context)
        for candidate in earlier {
            let encloses = candidate.Span.Start <= statement.Span.Start && statement.Span.End <= candidate.Span.End
            if encloses {
                if !IsIndependentOfLaterTypes(candidate, context, depth, visited) {
                    return false
                }
            } else if !SubtreeIsIndependent(candidate, context, depth, visited, requireKeywordTargets: false) {
                return false
            }
        }
        return true
    }

    // Walks the header of [`statement`](paramref), including header sub-statements (`if init; cond`,
    // `for init; cond; post`, `using let`), checking expressions and type clauses.
    private func HeaderNodeIsIndependent(
        statement StatementSyntax,
        node SyntaxNode,
        inExpression bool,
        context LaterTypeContext,
        depth int32,
        visited HashSet[object]
    ) bool {
        if node is ExpressionSyntax expr {
            return ResolveExpressionShape(expr, statement, context, depth, visited).Kind != LaterTypeKind.Dependent
        }
        if node is TypeClauseSyntax clause {
            return ResolveTypeClause(
                clause,
                context.TypeParameters,
                nil,
                context.EnclosingType,
                context.PackageName,
                context.Index,
                depth
            ).Kind != LaterTypeKind.Dependent
        }
        if node is PatternSyntax pattern {
            return PatternIsIndependent(
                pattern,
                statement,
                context,
                depth,
                visited,
                requireKeywordTypes: true,
                preferTypeNames: false
            )
        }
        for child in node.GetChildren() {
            if !context.ActiveCode.IsActive(child) {
                continue
            }
            if child is SyntaxToken token {
                if token.Kind != SyntaxKind.IdentifierToken || token.IsMissing {
                    continue
                }
                if !IsAllowedHeaderDeclarationToken(node, token) {
                    return false
                }
                continue
            }
            if !inExpression && child is StatementSyntax && !object.ReferenceEquals(child, statement) &&
                !IsHeaderSubStatement(node, child) {
                continue
            }
            if !HeaderNodeIsIndependent(
                statement,
                child,
                inExpression || child is ExpressionSyntax,
                context,
                depth,
                visited
            ) {
                return false
            }
        }
        return true
    }

    private func IsAllowedHeaderDeclarationToken(node SyntaxNode, token SyntaxToken) bool {
        if node is VariableDeclarationSyntax ||
            node is IfLetBindingClauseSyntax ||
            node is ForRangeStatementSyntax ||
            node is AwaitForRangeStatementSyntax ||
            node is ForEllipsisStatementSyntax ||
            node is LabeledStatementSyntax ||
            node is VarPatternSyntax ||
            node is TupleDeconstructionPatternSyntax {
            return true
        }
        if node is TypePatternSyntax typePattern && object.ReferenceEquals(token, typePattern.Identifier) {
            return true
        }
        if node is RefArgumentExpressionSyntax refArg && refArg.DeclarationIdentifier != nil && object.ReferenceEquals(
            token,
            refArg.DeclarationIdentifier
        ) {
            return true
        }
        return false
    }

    // Resolves the proven independence shape of [`expr`](paramref) inside [`statement`](paramref).
    private func ResolveExpressionShape(
        expr ExpressionSyntax,
        statement StatementSyntax,
        context LaterTypeContext,
        depth int32,
        visited HashSet[object]
    ) LaterTypeShape {
        if depth < 0 {
            return LaterTypeShape.Dependent
        }
        if expr is DefinedExpressionSyntax || expr is NameOfExpressionSyntax || expr is LiteralExpressionSyntax {
            return LaterTypeShape.Keyword
        }
        if expr is ParenthesizedExpressionSyntax paren {
            return ResolveExpressionShape(paren.Expression, statement, context, depth, visited)
        }
        if expr is CheckedExpressionSyntax checkedExpr {
            return ResolveExpressionShape(checkedExpr.Expression, statement, context, depth, visited)
        }
        if expr is FunctionLiteralExpressionSyntax literal {
            return if HasIndependentSignature(literal, context, depth) {
                LaterTypeShape.Keyword
            } else {
                LaterTypeShape.Dependent
            }
        }
        if expr is LambdaExpressionSyntax ||
            expr is AnonymousClassExpressionSyntax ||
            expr is GenericNameExpressionSyntax {
            return LaterTypeShape.Dependent
        }
        if expr is InterpolatedStringExpressionSyntax {
            for child in expr.GetChildren() {
                if !context.ActiveCode.IsActive(child) || child is SyntaxToken {
                    continue
                }
                if child is ExpressionSyntax holeExpr {
                    if ResolveExpressionShape(holeExpr, statement, context, depth, visited).Kind ==
                    LaterTypeKind.Dependent {
                        return LaterTypeShape.Dependent
                    }
                } else {
                    return LaterTypeShape.Dependent
                }
            }
            return LaterTypeShape.Keyword
        }
        if expr is ArrayCreationExpressionSyntax arrayCreation {
            var elemShape = LaterTypeShape.Dependent
            if arrayCreation.ElementTypeClause is {} elemClause {
                elemShape = ResolveTypeClause(
                    elemClause,
                    context.TypeParameters,
                    nil,
                    context.EnclosingType,
                    context.PackageName,
                    context.Index,
                    depth
                )
            } else if arrayCreation.ElementTypeIdentifier is {} elemToken && !elemToken.IsMissing {
                elemShape = ResolveSimpleTypeName(
                    elemToken.ValueText,
                    0,
                    nil,
                    context.TypeParameters,
                    nil,
                    context.EnclosingType,
                    context.PackageName,
                    context.Index,
                    depth
                )
            }
            if elemShape.Kind != LaterTypeKind.Keyword {
                return LaterTypeShape.Dependent
            }
            if arrayCreation.Dimensions is {} dims {
                for dim in dims {
                    if ResolveExpressionShape(dim, statement, context, depth, visited).Kind == LaterTypeKind.Dependent {
                        return LaterTypeShape.Dependent
                    }
                }
            }
            if arrayCreation.Elements is {} elems {
                for elem in elems {
                    if ResolveExpressionShape(
                        elem,
                        statement,
                        context,
                        depth,
                        visited
                    ).Kind == LaterTypeKind.Dependent {
                        return LaterTypeShape.Dependent
                    }
                }
            }
            return LaterTypeShape.Keyword
        }
        if expr is NameExpressionSyntax nameExpr {
            let name = nameExpr.IdentifierToken.ValueText
            if name == "this" {
                if FlowNarrowsSubjectToNonKeyword("this", statement, nameExpr.Span.Start, context, depth, visited) {
                    return LaterTypeShape.Dependent
                }
                return context.GetEnclosingThisShape(depth)
            }
            return ResolveNameShape(name, statement, nameExpr.Span.Start, context, depth, visited)
        }
        if expr is AccessorExpressionSyntax accessor {
            let leftShape = ResolveExpressionShape(accessor.LeftPart, statement, context, depth, visited)
            if leftShape.Kind == LaterTypeKind.Dependent {
                return LaterTypeShape.Dependent
            }
            let resultShape = ResolveMemberChain(leftShape, accessor.RightPart, statement, context, depth, visited)
            return if accessor.IsNullConditional {
                ApplyNullableWrapper(resultShape)
            } else {
                resultShape
            }
        }
        if expr is CallExpressionSyntax call {
            if call.Identifier.ValueText == "cast" &&
                call.TypeArgumentList is {} castArgs &&
                castArgs.Arguments.Count == 1 &&
                call.Arguments.Count == 1 {
                // Source-shaped cast operands or targets carry unverified base/conversion hierarchies
                // that a later hiding base type can alter (#6247).
                if ResolveExpressionShape(call.Arguments[0], statement, context, depth, visited).Kind !=
                LaterTypeKind.Keyword {
                    return LaterTypeShape.Dependent
                }
                let castTargetShape = ResolveTypeClause(
                    castArgs.Arguments[0],
                    context.TypeParameters,
                    nil,
                    context.EnclosingType,
                    context.PackageName,
                    context.Index,
                    depth
                )
                return if castTargetShape.Kind == LaterTypeKind.Keyword {
                    LaterTypeShape.Keyword
                } else {
                    LaterTypeShape.Dependent
                }
            }
            if call.TypeArgumentList != nil {
                return LaterTypeShape.Dependent
            }
            // Bare call: must be a local/parameter of keyword function type (not a package function or type).
            let calleeName = call.Identifier.ValueText
            let calleeShape = ResolveNameShape(
                calleeName,
                statement,
                call.Identifier.Span.Start,
                context,
                depth,
                visited
            )
            if calleeShape.Kind != LaterTypeKind.Keyword {
                return LaterTypeShape.Dependent
            }
            for arg in call.Arguments {
                if ResolveExpressionShape(arg, statement, context, depth, visited).Kind != LaterTypeKind.Keyword {
                    return LaterTypeShape.Dependent
                }
            }
            return LaterTypeShape.Keyword
        }
        if expr is IndexExpressionSyntax indexExpr {
            let targetShape = ResolveExpressionShape(indexExpr.Target, statement, context, depth, visited)
            if targetShape.Kind != LaterTypeKind.Keyword {
                return LaterTypeShape.Dependent
            }
            for arg in indexExpr.Indices {
                // Source-shaped index arguments can switch overloaded indexers when a later source type
                // alters a base or conversion contract (#6247).
                if ResolveExpressionShape(arg, statement, context, depth, visited).Kind != LaterTypeKind.Keyword {
                    return LaterTypeShape.Dependent
                }
            }
            return LaterTypeShape.Keyword
        }
        if expr is BinaryExpressionSyntax binary {
            let opName = OperatorNames.TryGetBinaryName(binary.OperatorToken.Kind)
            if opName != nil && context.Index.UnsafeOperatorNames.Contains(opName) {
                return LaterTypeShape.Dependent
            }
            let leftShape = ResolveExpressionShape(binary.Left, statement, context, depth, visited)
            if leftShape.Kind == LaterTypeKind.Dependent {
                return LaterTypeShape.Dependent
            }
            let rightShape = ResolveExpressionShape(binary.Right, statement, context, depth, visited)
            if rightShape.Kind == LaterTypeKind.Dependent {
                return LaterTypeShape.Dependent
            }
            if (leftShape.Kind == LaterTypeKind.SourceStruct || rightShape.Kind == LaterTypeKind.SourceStruct) &&
                opName != nil &&
                context.Index.AllOperatorNames.Contains(opName) {
                return LaterTypeShape.Dependent
            }
            if binary.OperatorToken.Kind == SyntaxKind.QuestionQuestionToken {
                if leftShape.Kind == LaterTypeKind.Keyword && rightShape.Kind == LaterTypeKind.Keyword {
                    return LaterTypeShape.Keyword
                }
                if leftShape.Kind == LaterTypeKind.SourceStruct &&
                    rightShape.Kind == LaterTypeKind.SourceStruct &&
                    context.Index.SameShape(leftShape, rightShape) {
                    return leftShape
                }
                return LaterTypeShape.Dependent
            }
            if binary.OperatorToken.Kind == SyntaxKind.EqualsEqualsToken ||
                binary.OperatorToken.Kind == SyntaxKind.BangEqualsToken {
                return LaterTypeShape.Keyword
            }
            return if leftShape.Kind == LaterTypeKind.Keyword && rightShape.Kind == LaterTypeKind.Keyword {
                LaterTypeShape.Keyword
            } else {
                LaterTypeShape.Dependent
            }
        }
        if expr is UnaryExpressionSyntax unary {
            let opKind = unary.OperatorToken.Kind
            let opName = OperatorNames.TryGetUnaryName(opKind)
            if opName != nil && context.Index.UnsafeOperatorNames.Contains(opName) {
                return LaterTypeShape.Dependent
            }
            let operandShape = ResolveExpressionShape(unary.Operand, statement, context, depth, visited)
            if operandShape.Kind == LaterTypeKind.Dependent {
                return LaterTypeShape.Dependent
            }
            if operandShape.Kind == LaterTypeKind.SourceStruct &&
                opName != nil &&
                context.Index.AllOperatorNames.Contains(opName) {
                return LaterTypeShape.Dependent
            }
            if opKind == SyntaxKind.BangBangToken {
                // Postfix `!!` unwraps `T?` or `T!` to `T` without dispatching to user operators;
                // nullable value structs (`S?`) already resolve to `Dependent` via `ApplyNullableWrapper`.
                return operandShape
            }
            return if operandShape.Kind == LaterTypeKind.Keyword {
                LaterTypeShape.Keyword
            } else {
                LaterTypeShape.Dependent
            }
        }
        if expr is AssignmentExpressionSyntax assign {
            let lhsShape = ResolveNameShape(
                assign.IdentifierToken.ValueText,
                statement,
                assign.IdentifierToken.Span.Start,
                context,
                depth,
                visited
            )
            if lhsShape.Kind == LaterTypeKind.Dependent {
                return LaterTypeShape.Dependent
            }
            let rhsShape = ResolveExpressionShape(assign.Expression, statement, context, depth, visited)
            if rhsShape.Kind == LaterTypeKind.Dependent {
                return LaterTypeShape.Dependent
            }
            return lhsShape
        }
        if expr is FieldAssignmentExpressionSyntax fieldAssign {
            let recvName = fieldAssign.Receiver.ValueText
            let recvShape = if recvName == "this" {
                if FlowNarrowsSubjectToNonKeyword(
                    "this",
                    statement,
                    fieldAssign.Receiver.Span.Start,
                    context,
                    depth - 1,
                    visited
                ) {
                    LaterTypeShape.Dependent
                } else {
                    context.GetEnclosingThisShape(depth)
                }
            } else {
                ResolveNameShape(recvName, statement, fieldAssign.Receiver.Span.Start, context, depth, visited)
            }
            if recvShape.Kind == LaterTypeKind.Dependent {
                return LaterTypeShape.Dependent
            }
            let fieldName = fieldAssign.FieldIdentifier.ValueText
            if FlowNarrowsSubjectToNonKeyword(
                fieldName,
                statement,
                fieldAssign.FieldIdentifier.Span.Start,
                context,
                depth - 1,
                visited
            ) {
                return LaterTypeShape.Dependent
            }
            let memberShape = ResolveSingleMember(recvShape, fieldName, isCall: false, context, depth)
            if memberShape.Kind == LaterTypeKind.Dependent {
                return LaterTypeShape.Dependent
            }
            let valShape = ResolveExpressionShape(fieldAssign.Value, statement, context, depth, visited)
            if valShape.Kind == LaterTypeKind.Dependent {
                return LaterTypeShape.Dependent
            }
            return memberShape
        }
        if expr is EventSubscriptionExpressionSyntax eventSub {
            let lhsShape = ResolveExpressionShape(eventSub.LeftHandSide, statement, context, depth, visited)
            if lhsShape.Kind == LaterTypeKind.Dependent {
                return LaterTypeShape.Dependent
            }
            if IsCompoundOperatorUnsafe(
                eventSub.OperatorToken.Kind,
                lhsShape.Kind == LaterTypeKind.SourceStruct,
                context.Index
            ) {
                return LaterTypeShape.Dependent
            }
            let rhsShape = ResolveExpressionShape(eventSub.Value, statement, context, depth, visited)
            if rhsShape.Kind == LaterTypeKind.Dependent {
                return LaterTypeShape.Dependent
            }
            return lhsShape
        }
        if expr is CompoundIndexAssignmentExpressionSyntax compIdx {
            let targetShape = ResolveExpressionShape(compIdx.Target, statement, context, depth, visited)
            if targetShape.Kind != LaterTypeKind.Keyword ||
                IsCompoundOperatorUnsafe(compIdx.OperatorToken.Kind, false, context.Index) ||
                ResolveExpressionShape(compIdx.Value, statement, context, depth, visited).Kind ==
            LaterTypeKind.Dependent {
                return LaterTypeShape.Dependent
            }
            return LaterTypeShape.Keyword
        }
        if expr is IndirectCompoundAssignmentExpressionSyntax indComp {
            let targetShape = ResolveExpressionShape(indComp.Target, statement, context, depth, visited)
            if targetShape.Kind != LaterTypeKind.Keyword ||
                IsCompoundOperatorUnsafe(indComp.OperatorToken.Kind, false, context.Index) ||
                ResolveExpressionShape(indComp.Value, statement, context, depth, visited).Kind ==
            LaterTypeKind.Dependent {
                return LaterTypeShape.Dependent
            }
            return LaterTypeShape.Keyword
        }
        if expr is RefArgumentExpressionSyntax refArg {
            if refArg.IsInlineDeclaration {
                if refArg.DeclaredType is {} declaredType {
                    let shape = ResolveTypeClause(
                        declaredType,
                        context.TypeParameters,
                        nil,
                        context.EnclosingType,
                        context.PackageName,
                        context.Index,
                        depth
                    )
                    return if shape.Kind == LaterTypeKind.Keyword {
                        LaterTypeShape.Keyword
                    } else {
                        LaterTypeShape.Dependent
                    }
                }
                return LaterTypeShape.Keyword
            }
            return if refArg.Expression is {} innerExpr {
                ResolveExpressionShape(innerExpr, statement, context, depth, visited)
            } else {
                LaterTypeShape.Dependent
            }
        }
        if expr is ConditionalExpressionSyntax cond {
            if ResolveExpressionShape(cond.Condition, statement, context, depth, visited).Kind ==
            LaterTypeKind.Dependent {
                return LaterTypeShape.Dependent
            }
            let trueShape = ResolveExpressionShape(cond.WhenTrue, statement, context, depth, visited)
            let falseShape = ResolveExpressionShape(cond.WhenFalse, statement, context, depth, visited)
            if trueShape.Kind == LaterTypeKind.Keyword && falseShape.Kind == LaterTypeKind.Keyword {
                return LaterTypeShape.Keyword
            }
            if trueShape.Kind == LaterTypeKind.SourceStruct &&
                falseShape.Kind == LaterTypeKind.SourceStruct &&
                context.Index.SameShape(trueShape, falseShape) {
                return trueShape
            }
            return LaterTypeShape.Dependent
        }
        if expr is SwitchExpressionSyntax swExpr {
            // Source-shaped discriminants carry unverified base hierarchies and conversion/operator
            // contracts for pattern matching (#6247).
            if ResolveExpressionShape(swExpr.Expression, statement, context, depth, visited).Kind !=
            LaterTypeKind.Keyword {
                return LaterTypeShape.Dependent
            }
            for arm in swExpr.Arms {
                if !context.ActiveCode.IsActive(arm) {
                    continue
                }
                if !PatternIsIndependent(
                    arm.Value,
                    statement,
                    context,
                    depth,
                    visited,
                    requireKeywordTypes: true,
                    preferTypeNames: false
                ) {
                    return LaterTypeShape.Dependent
                }
                if arm.Guard is {} armGuard && ResolveExpressionShape(
                    armGuard,
                    statement,
                    context,
                    depth,
                    visited
                ).Kind ==
                LaterTypeKind.Dependent {
                    return LaterTypeShape.Dependent
                }
                if ResolveExpressionShape(arm.Result, statement, context, depth, visited).Kind !=
                LaterTypeKind.Keyword {
                    return LaterTypeShape.Dependent
                }
            }
            return LaterTypeShape.Keyword
        }
        if expr is IsExpressionSyntax isExpr {
            if ResolveExpressionShape(isExpr.Expression, statement, context, depth, visited).Kind !=
            LaterTypeKind.Keyword {
                return LaterTypeShape.Dependent
            }
            if !PatternIsIndependent(
                isExpr.Pattern,
                statement,
                context,
                depth,
                visited,
                requireKeywordTypes: true,
                preferTypeNames: true
            ) {
                return LaterTypeShape.Dependent
            }
            return LaterTypeShape.Keyword
        }
        if expr is AsExpressionSyntax asExpr {
            // Source-shaped `as` operands or targets carry unverified base hierarchies that a later
            // hiding base type can make valid (#6247).
            if ResolveExpressionShape(asExpr.Expression, statement, context, depth, visited).Kind !=
            LaterTypeKind.Keyword {
                return LaterTypeShape.Dependent
            }
            let targetShape = ResolveTypeClause(
                asExpr.TypeClause,
                context.TypeParameters,
                nil,
                context.EnclosingType,
                context.PackageName,
                context.Index,
                depth
            )
            return if targetShape.Kind == LaterTypeKind.Keyword {
                LaterTypeShape.Keyword
            } else {
                LaterTypeShape.Dependent
            }
        }
        if expr is DefaultExpressionSyntax defaultExpr {
            return if defaultExpr.TypeClause is {} typeClause {
                ResolveTypeClause(
                    typeClause,
                    context.TypeParameters,
                    nil,
                    context.EnclosingType,
                    context.PackageName,
                    context.Index,
                    depth
                )
            } else {
                LaterTypeShape.Keyword
            }
        }
        if expr is TypeOfExpressionSyntax typeOfExpr {
            return if ResolveTypeClause(
                typeOfExpr.TypeClause,
                context.TypeParameters,
                nil,
                context.EnclosingType,
                context.PackageName,
                context.Index,
                depth
            ).Kind != LaterTypeKind.Dependent {
                LaterTypeShape.Keyword
            } else {
                LaterTypeShape.Dependent
            }
        }
        if expr is SizeOfExpressionSyntax sizeOfExpr {
            return if ResolveTypeClause(
                sizeOfExpr.TypeClause,
                context.TypeParameters,
                nil,
                context.EnclosingType,
                context.PackageName,
                context.Index,
                depth
            ).Kind != LaterTypeKind.Dependent {
                LaterTypeShape.Keyword
            } else {
                LaterTypeShape.Dependent
            }
        }
        // Fallback for remaining expression shapes: require every child expression and type clause to be
        // keyword-independent, with no unknown identifier tokens.
        for child in expr.GetChildren() {
            if !context.ActiveCode.IsActive(child) {
                continue
            }
            if child is SyntaxToken token {
                if token.Kind == SyntaxKind.IdentifierToken && !token.IsMissing {
                    return LaterTypeShape.Dependent
                }
                continue
            }
            if child is StatementSyntax {
                if !IsHeaderSubStatement(expr, child) {
                    return LaterTypeShape.Dependent
                }
                if child is StatementSyntax subStmt &&
                    !HeaderNodeIsIndependent(subStmt, subStmt, false, context, depth, visited) {
                    return LaterTypeShape.Dependent
                }
                continue
            }
            if child is ExpressionSyntax childExpr {
                if ResolveExpressionShape(childExpr, statement, context, depth, visited).Kind != LaterTypeKind.Keyword {
                    return LaterTypeShape.Dependent
                }
            } else if child is TypeClauseSyntax clause {
                if ResolveTypeClause(
                    clause,
                    context.TypeParameters,
                    nil,
                    context.EnclosingType,
                    context.PackageName,
                    context.Index,
                    depth
                ).Kind != LaterTypeKind.Keyword {
                    return LaterTypeShape.Dependent
                }
            } else if child is PatternSyntax pattern {
                if !PatternIsIndependent(
                    pattern,
                    statement,
                    context,
                    depth,
                    visited,
                    requireKeywordTypes: true,
                    preferTypeNames: false
                ) {
                    return LaterTypeShape.Dependent
                }
            } else {
                return LaterTypeShape.Dependent
            }
        }
        return LaterTypeShape.Keyword
    }

    private func PatternIsIndependent(
        pattern SyntaxNode?,
        statement StatementSyntax,
        context LaterTypeContext,
        depth int32,
        visited HashSet[object],
        requireKeywordTypes bool,
        preferTypeNames bool
    ) bool {
        if pattern == nil {
            return true
        }
        if pattern is DiscardPatternSyntax || pattern is VarPatternSyntax {
            return true
        }
        if pattern is NotPatternSyntax notPattern {
            return PatternIsIndependent(
                notPattern.Pattern,
                statement,
                context,
                depth,
                visited,
                requireKeywordTypes,
                preferTypeNames
            )
        }
        if pattern is BinaryPatternSyntax binPattern {
            return PatternIsIndependent(
                binPattern.Left,
                statement,
                context,
                depth,
                visited,
                requireKeywordTypes,
                preferTypeNames
            ) &&
                PatternIsIndependent(
                binPattern.Right,
                statement,
                context,
                depth,
                visited,
                requireKeywordTypes,
                preferTypeNames
            )
        }
        if pattern is ParenthesizedPatternSyntax parenPattern {
            return PatternIsIndependent(
                parenPattern.Pattern,
                statement,
                context,
                depth,
                visited,
                requireKeywordTypes,
                preferTypeNames
            )
        }
        if pattern is TypeOrConstantPatternSyntax toc {
            if toc.PropertyPattern != nil {
                return false
            }
            // Match `PatternBinder.BindTypeOrConstantPattern`: `is` resolves types before values
            // (`preferTypeNames == true`), whereas switch patterns resolve values before types (#6247).
            if preferTypeNames {
                let typeShape = ResolveTypeClause(
                    toc.CandidateType,
                    context.TypeParameters,
                    nil,
                    context.EnclosingType,
                    context.PackageName,
                    context.Index,
                    depth
                )
                // Never fall back to `toc.Expression` when type independence fails under `Nothing`:
                // either `toc.CandidateType` already resolved to a dependent type (such as `@Obsolete class Old`),
                // or type lookup was absent and a later `class Foo {}` after the cut will hijack `is Foo`
                // away from any local constant `const Foo` (#6247).
                return if requireKeywordTypes {
                    typeShape.Kind == LaterTypeKind.Keyword
                } else {
                    typeShape.Kind != LaterTypeKind.Dependent
                }
            }
            if ResolveExpressionShape(
                toc.Expression,
                statement,
                context,
                depth,
                visited
            ).Kind == LaterTypeKind.Keyword {
                return true
            }
            if PatternExpressionMayResolveAsValue(toc.Expression, statement, context) {
                return false
            }
            let fallbackTypeShape = ResolveTypeClause(
                toc.CandidateType,
                context.TypeParameters,
                nil,
                context.EnclosingType,
                context.PackageName,
                context.Index,
                depth
            )
            return if requireKeywordTypes {
                fallbackTypeShape.Kind == LaterTypeKind.Keyword
            } else {
                fallbackTypeShape.Kind != LaterTypeKind.Dependent
            }
        }
        if pattern is TypeClauseSyntax clause {
            let shape = ResolveTypeClause(
                clause,
                context.TypeParameters,
                nil,
                context.EnclosingType,
                context.PackageName,
                context.Index,
                depth
            )
            return if requireKeywordTypes {
                shape.Kind == LaterTypeKind.Keyword
            } else {
                shape.Kind != LaterTypeKind.Dependent
            }
        }
        if pattern is ExpressionSyntax expr {
            return ResolveExpressionShape(expr, statement, context, depth, visited).Kind == LaterTypeKind.Keyword
        }
        for child in pattern.GetChildren() {
            if !context.ActiveCode.IsActive(child) {
                continue
            }
            if child is SyntaxToken token {
                if token.Kind == SyntaxKind.IdentifierToken &&
                    !token.IsMissing &&
                    !IsAllowedHeaderDeclarationToken(pattern, token) {
                    return false
                }
                continue
            }
            if !PatternIsIndependent(child, statement, context, depth, visited, requireKeywordTypes, preferTypeNames) {
                return false
            }
        }
        return true
    }

    // Whether [`expr`](paramref) can resolve as an in-scope value binding (local/const/parameter,
    // top-level global, or enclosing-type member) when a switch pattern checks values before types (#6247).
    private func PatternExpressionMayResolveAsValue(
        expr ExpressionSyntax,
        statement StatementSyntax,
        context LaterTypeContext
    ) bool {
        if expr is not NameExpressionSyntax nameExpr {
            return true
        }
        let name = nameExpr.IdentifierToken.ValueText
        if string.IsNullOrEmpty(name) {
            return true
        }
        let readPosition = nameExpr.Span.Start
        let selfDeclared = HashSet[string](StringComparer.Ordinal)
        let selfPubEnds = Dictionary[string, int32](StringComparer.Ordinal)
        CollectHeaderNames(
            statement,
            statement,
            false,
            selfDeclared,
            declared: true,
            activeCode: context.ActiveCode,
            publicationEnds: selfPubEnds
        )
        if selfPubEnds.TryGetValue(name, out var selfPubEnd) &&
            selfPubEnd <= readPosition &&
            !IsPlainAssignmentStatement(statement, name) {
            return true
        }
        for candidate in CollectEarlierStatements(statement, context) {
            let encloses = candidate.Span.Start <= statement.Span.Start && statement.Span.End <= candidate.Span.End
            let declared = HashSet[string](StringComparer.Ordinal)
            let candPubEnds = Dictionary[string, int32](StringComparer.Ordinal)
            CollectHeaderNames(
                candidate,
                candidate,
                false,
                declared,
                declared: true,
                activeCode: context.ActiveCode,
                publicationEnds: candPubEnds
            )
            let declaresAtRead = declared.Contains(name) &&
                (!encloses || (candPubEnds.TryGetValue(name, out var candPubEnd) && candPubEnd <= readPosition))
            if !declaresAtRead || IsPlainAssignmentStatement(candidate, name) {
                continue
            }
            if encloses || DeclarationPersistsAfterStatement(candidate, name, context.ActiveCode, out _) {
                return true
            }
        }
        if context.Function is {} function {
            for parameter in function.Parameters {
                if parameter.Identifier?.ValueText == name {
                    return true
                }
            }
            if function.Receiver is {} receiver && receiver.Identifier?.ValueText == name {
                return true
            }
        }
        if context.Index.AnyTreeDeclaresGlobal(name) {
            return true
        }
        for var cursor SyntaxNode? = context.EnclosingType; cursor != nil; cursor = context.Tree.GetParent(cursor!!) {
            if cursor is InterfaceDeclarationSyntax {
                return true
            }
            if cursor is StructDeclarationSyntax structDecl {
                if context.Index.GetStructParts(structDecl) is not{} parts {
                    return true
                }
                for part in parts {
                    if IsIncompleteType(part, context.Cut) || part.HasBaseType {
                        return true
                    }
                    if PartDeclaresActiveValueMember(part, name, context.ActiveCode) {
                        return true
                    }
                }
            }
        }
        return false
    }

    // Shared active instance + `shared`-block value-member check for a single `StructDeclarationSyntax` part (#6247).
    private func PartDeclaresActiveValueMember(
        part StructDeclarationSyntax,
        name string,
        activeCode ConditionalCompilationMap
    ) bool {
        for field in part.Fields {
            if activeCode.IsActive(field) && field.Identifier.ValueText == name {
                return true
            }
        }
        if part.PrimaryConstructorParameters is {} ctorParams {
            for param in ctorParams {
                if activeCode.IsActive(param) && param.Identifier?.ValueText == name {
                    return true
                }
            }
        }
        for propDecl in part.Properties {
            if activeCode.IsActive(propDecl) &&
                !propDecl.IsIndexer &&
                !propDecl.HasExplicitInterfaceClause &&
                propDecl.Identifier.ValueText == name {
                return true
            }
        }
        for evt in part.Events {
            if activeCode.IsActive(evt) && !evt.HasExplicitInterfaceClause && evt.Identifier.ValueText == name {
                return true
            }
        }
        if part.SharedBlock is {} sharedBlock && activeCode.IsActive(sharedBlock) {
            for field in sharedBlock.Fields {
                if activeCode.IsActive(field) && field.Identifier.ValueText == name {
                    return true
                }
            }
            for propDecl in sharedBlock.Properties {
                if activeCode.IsActive(propDecl) &&
                    !propDecl.HasExplicitInterfaceClause &&
                    propDecl.Identifier.ValueText == name {
                    return true
                }
            }
            for evt in sharedBlock.Events {
                if activeCode.IsActive(evt) && !evt.HasExplicitInterfaceClause && evt.Identifier.ValueText == name {
                    return true
                }
            }
        }
        return false
    }

    // Whether [`part`](paramref) declares any active non-shared member (instance field, primary-ctor param,
    // property, event, method, or nested type) named [`name`](paramref), reserving that lexical name and
    // hiding outer enclosing types' shared members (`Binder.FindLexicalMemberOwner`, #6247).
    private func PartDeclaresNonSharedMember(
        part StructDeclarationSyntax,
        name string,
        activeCode ConditionalCompilationMap
    ) bool {
        for field in part.Fields {
            if activeCode.IsActive(field) && !field.IsConst && field.Identifier.ValueText == name {
                return true
            }
        }
        if part.PrimaryConstructorParameters is {} ctorParams {
            for param in ctorParams {
                if activeCode.IsActive(param) && param.Identifier?.ValueText == name {
                    return true
                }
            }
        }
        for propDecl in part.Properties {
            if activeCode.IsActive(propDecl) &&
                !propDecl.IsIndexer &&
                !propDecl.HasExplicitInterfaceClause &&
                propDecl.Identifier.ValueText == name {
                return true
            }
        }
        for evt in part.Events {
            if activeCode.IsActive(evt) && !evt.HasExplicitInterfaceClause && evt.Identifier.ValueText == name {
                return true
            }
        }
        for method in part.Methods {
            if activeCode.IsActive(method) &&
                !method.HasExplicitInterfaceClause &&
                method.Identifier.ValueText == name {
                return true
            }
        }
        for nested in part.NestedTypes {
            if activeCode.IsActive(nested) && LaterTypeIndex.TryGetTypeNameAndArity(
                nested,
                out var nestedName,
                out _
            ) &&
                nestedName == name {
                return true
            }
        }
        return false
    }

    private func ResolveFieldOrPropertyShape(
        annotations ImmutableArray[AnnotationSyntax],
        typeClause TypeClauseSyntax?,
        initializer ExpressionSyntax?,
        allowPureConstInitializer bool,
        partTypeParams Dictionary[string, TypeParameterSyntax],
        part StructDeclarationSyntax,
        declPkg string,
        index LaterTypeIndex,
        depth int32
    ) LaterTypeShape {
        if !AnnotationsAreIndependent(annotations, partTypeParams, nil, part, declPkg, index, depth) {
            return LaterTypeShape.Dependent
        }
        if typeClause is {} explicitType {
            return ResolveTypeClause(explicitType, partTypeParams, nil, part, declPkg, index, depth)
        }
        if allowPureConstInitializer &&
            initializer is {} initExpr &&
            IsPureConstantExpression(initExpr, index.ActiveCode) {
            return LaterTypeShape.Keyword
        }
        return LaterTypeShape.Dependent
    }

    // Resolves an unqualified active `shared`/const constant, field, or property on an enclosing closed
    // non-partial type when its annotations and declared type or pure constant initializer are independent.
    // Stops immediately (returning `Dependent`) whenever a nearer enclosing type declares ANY member of
    // [`name`](paramref) or cannot be proven absent, preserving nearest-lexical-owner precedence (#6247).
    private func ResolveEnclosingSharedValueMemberShape(
        name string,
        context LaterTypeContext,
        depth int32
    ) LaterTypeShape {
        if depth < 0 {
            return LaterTypeShape.Dependent
        }
        for var cursor SyntaxNode? = context.EnclosingType; cursor != nil; cursor = context.Tree.GetParent(cursor!!) {
            if cursor is InterfaceDeclarationSyntax {
                return LaterTypeShape.Dependent
            }
            if cursor is not StructDeclarationSyntax structDecl {
                continue
            }
            if context.Index.GetStructParts(structDecl) is not{} parts {
                return LaterTypeShape.Dependent
            }
            let declPkg = context.Index.GetPackageName(structDecl.SyntaxTree.Root)
            for part in parts {
                if IsIncompleteType(part, context.Cut) || part.IsPartial || IsOpen(part) || part.HasBaseType {
                    return LaterTypeShape.Dependent
                }
                let partTypeParams = CollectInScopeTypeParameters(part.SyntaxTree, part, context.Index)
                let partOuterScope = part.SyntaxTree.GetParent(part)
                if !AnnotationsAreIndependent(
                    part.Annotations,
                    partTypeParams,
                    nil,
                    partOuterScope,
                    declPkg,
                    context.Index,
                    depth - 1
                ) {
                    return LaterTypeShape.Dependent
                }
                for field in part.Fields {
                    if context.ActiveCode.IsActive(field) && field.IsConst && field.Identifier.ValueText == name {
                        return ResolveFieldOrPropertyShape(
                            field.Annotations,
                            field.Type,
                            field.Initializer,
                            allowPureConstInitializer: true,
                            partTypeParams,
                            part,
                            declPkg,
                            context.Index,
                            depth - 1
                        )
                    }
                }
                if part.SharedBlock is {} sharedBlock && context.ActiveCode.IsActive(sharedBlock) {
                    for field in sharedBlock.Fields {
                        if context.ActiveCode.IsActive(field) && field.Identifier.ValueText == name {
                            return ResolveFieldOrPropertyShape(
                                field.Annotations,
                                field.Type,
                                field.Initializer,
                                allowPureConstInitializer: true,
                                partTypeParams,
                                part,
                                declPkg,
                                context.Index,
                                depth - 1
                            )
                        }
                    }
                    for propDecl in sharedBlock.Properties {
                        if context.ActiveCode.IsActive(propDecl) &&
                            !propDecl.HasExplicitInterfaceClause &&
                            propDecl.Identifier.ValueText == name {
                            return ResolveFieldOrPropertyShape(
                                propDecl.Annotations,
                                propDecl.Type,
                                nil,
                                allowPureConstInitializer: false,
                                partTypeParams,
                                part,
                                declPkg,
                                context.Index,
                                depth - 1
                            )
                        }
                    }
                    for evt in sharedBlock.Events {
                        if context.ActiveCode.IsActive(evt) &&
                            !evt.HasExplicitInterfaceClause &&
                            evt.Identifier.ValueText == name {
                            return LaterTypeShape.Dependent
                        }
                    }
                    for method in sharedBlock.Methods {
                        if context.ActiveCode.IsActive(method) &&
                            !method.HasExplicitInterfaceClause &&
                            method.Identifier.ValueText == name {
                            return LaterTypeShape.Dependent
                        }
                    }
                }
                if part.IsShared {
                    for field in part.Fields {
                        if context.ActiveCode.IsActive(field) && !field.IsConst && field.Identifier.ValueText == name {
                            return ResolveFieldOrPropertyShape(
                                field.Annotations,
                                field.Type,
                                field.Initializer,
                                allowPureConstInitializer: true,
                                partTypeParams,
                                part,
                                declPkg,
                                context.Index,
                                depth - 1
                            )
                        }
                    }
                    for propDecl in part.Properties {
                        if context.ActiveCode.IsActive(propDecl) &&
                            !propDecl.IsIndexer &&
                            !propDecl.HasExplicitInterfaceClause &&
                            propDecl.Identifier.ValueText == name {
                            return ResolveFieldOrPropertyShape(
                                propDecl.Annotations,
                                propDecl.Type,
                                nil,
                                allowPureConstInitializer: false,
                                partTypeParams,
                                part,
                                declPkg,
                                context.Index,
                                depth - 1
                            )
                        }
                    }
                    for evt in part.Events {
                        if context.ActiveCode.IsActive(evt) &&
                            !evt.HasExplicitInterfaceClause &&
                            evt.Identifier.ValueText == name {
                            return LaterTypeShape.Dependent
                        }
                    }
                    for method in part.Methods {
                        if context.ActiveCode.IsActive(method) &&
                            !method.HasExplicitInterfaceClause &&
                            method.Identifier.ValueText == name {
                            return LaterTypeShape.Dependent
                        }
                    }
                } else if PartDeclaresNonSharedMember(part, name, context.ActiveCode) {
                    return LaterTypeShape.Dependent
                }
            }
        }
        return LaterTypeShape.Dependent
    }

    // Walks a right-associative accessor chain `left.right` on [`receiverShape`](paramref).
    private func ResolveMemberChain(
        receiverShape LaterTypeShape,
        rightPart ExpressionSyntax,
        statement StatementSyntax,
        context LaterTypeContext,
        depth int32,
        visited HashSet[object]
    ) LaterTypeShape {
        if rightPart is AccessorExpressionSyntax nested {
            let midShape = ResolveMemberChain(receiverShape, nested.LeftPart, statement, context, depth, visited)
            if midShape.Kind == LaterTypeKind.Dependent {
                return LaterTypeShape.Dependent
            }
            let resultShape = ResolveMemberChain(midShape, nested.RightPart, statement, context, depth, visited)
            return if nested.IsNullConditional {
                ApplyNullableWrapper(resultShape)
            } else {
                resultShape
            }
        }
        if rightPart is NameExpressionSyntax memberName {
            if receiverShape.Kind == LaterTypeKind.SourceStruct &&
                FlowNarrowsSubjectToNonKeyword(
                memberName.IdentifierToken.ValueText,
                statement,
                memberName.Span.Start,
                context,
                depth,
                visited
            ) {
                return LaterTypeShape.Dependent
            }
            return ResolveSingleMember(
                receiverShape,
                memberName.IdentifierToken.ValueText,
                isCall: false,
                context,
                depth
            )
        }
        if rightPart is CallExpressionSyntax call {
            if call.TypeArgumentList is {} callTypeArgs {
                if receiverShape.Kind != LaterTypeKind.Keyword {
                    return LaterTypeShape.Dependent
                }
                for typeArg in callTypeArgs.Arguments {
                    if ResolveTypeClause(
                        typeArg,
                        context.TypeParameters,
                        nil,
                        context.EnclosingType,
                        context.PackageName,
                        context.Index,
                        depth
                    ).Kind != LaterTypeKind.Keyword {
                        return LaterTypeShape.Dependent
                    }
                }
            }
            for arg in call.Arguments {
                // Source-shaped arguments carry unverified base types and implicit conversions that can
                // switch overloads when a later source type hides a base or target type (#6247).
                if ResolveExpressionShape(arg, statement, context, depth, visited).Kind != LaterTypeKind.Keyword {
                    return LaterTypeShape.Dependent
                }
            }
            return ResolveSingleMember(receiverShape, call.Identifier.ValueText, isCall: true, context, depth)
        }
        if rightPart is IndexExpressionSyntax indexExpr {
            let targetShape = ResolveMemberChain(receiverShape, indexExpr.Target, statement, context, depth, visited)
            if targetShape.Kind != LaterTypeKind.Keyword {
                return LaterTypeShape.Dependent
            }
            for arg in indexExpr.Indices {
                // Source-shaped index arguments can switch overloaded indexers when a later source type
                // alters a base or conversion contract (#6247).
                if ResolveExpressionShape(arg, statement, context, depth, visited).Kind != LaterTypeKind.Keyword {
                    return LaterTypeShape.Dependent
                }
            }
            return LaterTypeShape.Keyword
        }
        return LaterTypeShape.Dependent
    }

    private enum MemberLookupOutcome {
        Absent,
        Found,
        Indeterminate,
    }

    // Resolves one member access on [`receiverShape`](paramref) (#6215, #6247).
    private func ResolveSingleMember(
        receiverShape LaterTypeShape,
        memberName string,
        isCall bool,
        context LaterTypeContext,
        depth int32
    ) LaterTypeShape {
        if depth < 0 || string.IsNullOrEmpty(memberName) {
            return LaterTypeShape.Dependent
        }
        // A source receiver function of the same name can match and name a hideable type.
        if context.Index.ReceiverFunctionNames.Contains(memberName) {
            return LaterTypeShape.Dependent
        }
        if receiverShape.Kind == LaterTypeKind.Keyword {
            return LaterTypeShape.Keyword
        }
        if receiverShape.Kind != LaterTypeKind.SourceStruct || receiverShape.StructDecl is not{} decl {
            return LaterTypeShape.Dependent
        }
        ResolveMemberOnSourceStructWithOutcome(
            decl,
            receiverShape.TypeArgMap,
            memberName,
            isCall,
            context,
            depth,
            out var shape
        )
        return shape
    }

    // Resolves an instance field, primary-constructor parameter, property, event, or method on a same-package
    // source struct/class [`decl`](paramref), separating lookup availability (`Absent` vs `Found` vs
    // `Indeterminate`) from shape independence so nearer unproved members never fall through to outer scopes (#6247).
    private func ResolveMemberOnSourceStructWithOutcome(
        decl StructDeclarationSyntax,
        typeArgMap Dictionary[string, LaterTypeShape]?,
        memberName string,
        isCall bool,
        context LaterTypeContext,
        depth int32,
        out shape LaterTypeShape
    ) MemberLookupOutcome {
        shape = LaterTypeShape.Dependent
        if depth < 0 {
            return MemberLookupOutcome.Indeterminate
        }
        if context.Index.GetStructParts(decl) is not{} parts {
            return MemberLookupOutcome.Indeterminate
        }
        let declPkg = context.Index.GetPackageName(decl.SyntaxTree.Root)
        var anyPartial = false
        var anyOpen = false
        var anyBase = false
        var anyIncomplete = false
        let methods = List[(Method FunctionDeclarationSyntax, Owner StructDeclarationSyntax)]()
        for part in parts {
            if part.IsPartial {
                anyPartial = true
            }
            if IsOpen(part) {
                anyOpen = true
            }
            if part.HasBaseType {
                anyBase = true
            }
            if IsIncompleteType(part, context.Cut) {
                anyIncomplete = true
            }
            let partTypeParams = CollectInScopeTypeParameters(part.SyntaxTree, part, context.Index)
            let partOuterScope = part.SyntaxTree.GetParent(part)
            if !AnnotationsAreIndependent(
                part.Annotations,
                partTypeParams,
                typeArgMap,
                partOuterScope,
                declPkg,
                context.Index,
                depth - 1
            ) {
                return MemberLookupOutcome.Indeterminate
            }
            if part.IsShared {
                continue
            }
            if !isCall {
                for field in part.Fields {
                    if context.ActiveCode.IsActive(field) &&
                        !field.IsConst &&
                        field.Identifier.ValueText == memberName {
                        if !AnnotationsAreIndependent(
                            field.Annotations,
                            partTypeParams,
                            typeArgMap,
                            part,
                            declPkg,
                            context.Index,
                            depth - 1
                        ) {
                            return MemberLookupOutcome.Found
                        }
                        if field.Type is {} fieldType {
                            shape = ResolveTypeClause(
                                fieldType,
                                partTypeParams,
                                typeArgMap,
                                part,
                                declPkg,
                                context.Index,
                                depth - 1
                            )
                        } else if field.Initializer is LiteralExpressionSyntax {
                            shape = LaterTypeShape.Keyword
                        }
                        return MemberLookupOutcome.Found
                    }
                }
                if part.PrimaryConstructorParameters is {} ctorParams {
                    for param in ctorParams {
                        if context.ActiveCode.IsActive(param) && param.Identifier?.ValueText == memberName {
                            if !AnnotationsAreIndependent(
                                param.Annotations,
                                partTypeParams,
                                typeArgMap,
                                part,
                                declPkg,
                                context.Index,
                                depth - 1
                            ) {
                                return MemberLookupOutcome.Found
                            }
                            if param.Type is {} paramType {
                                shape = ResolveTypeClause(
                                    paramType,
                                    partTypeParams,
                                    typeArgMap,
                                    part,
                                    declPkg,
                                    context.Index,
                                    depth - 1
                                )
                            }
                            return MemberLookupOutcome.Found
                        }
                    }
                }
                for propDecl in part.Properties {
                    if context.ActiveCode.IsActive(propDecl) &&
                        !propDecl.IsIndexer &&
                        !propDecl.HasExplicitInterfaceClause &&
                        propDecl.Identifier.ValueText == memberName {
                        if !AnnotationsAreIndependent(
                            propDecl.Annotations,
                            partTypeParams,
                            typeArgMap,
                            part,
                            declPkg,
                            context.Index,
                            depth - 1
                        ) {
                            return MemberLookupOutcome.Found
                        }
                        for accessor in propDecl.Accessors {
                            if context.ActiveCode.IsActive(accessor) &&
                                !AnnotationsAreIndependent(
                                accessor.Annotations,
                                partTypeParams,
                                typeArgMap,
                                part,
                                declPkg,
                                context.Index,
                                depth - 1
                            ) {
                                return MemberLookupOutcome.Found
                            }
                        }
                        if propDecl.Type is {} propType {
                            shape = ResolveTypeClause(
                                propType,
                                partTypeParams,
                                typeArgMap,
                                part,
                                declPkg,
                                context.Index,
                                depth - 1
                            )
                        }
                        return MemberLookupOutcome.Found
                    }
                }
                for evt in part.Events {
                    if context.ActiveCode.IsActive(evt) &&
                        !evt.HasExplicitInterfaceClause &&
                        evt.Identifier.ValueText == memberName {
                        return MemberLookupOutcome.Found
                    }
                }
            }
            for method in part.Methods {
                if context.ActiveCode.IsActive(method) &&
                    !method.HasStaticModifier &&
                    !method.IsExtension &&
                    !method.HasExplicitInterfaceClause &&
                    method.Identifier.ValueText == memberName {
                    // Do not skip matching generic candidates in the overload set (#6247).
                    if method.IsGeneric {
                        return MemberLookupOutcome.Found
                    }
                    methods.Add((method, part))
                }
            }
        }
        if methods.Count > 0 {
            // If the type has an unverified base or can still receive members, overloads can merge.
            if anyBase || anyPartial || anyOpen || anyIncomplete {
                return MemberLookupOutcome.Found
            }
            var agreedShape LaterTypeShape? = nil
            for entry in methods {
                let method = entry.Method
                let owner = entry.Owner
                let ownerTypeParams = CollectInScopeTypeParameters(owner.SyntaxTree, owner, context.Index)
                if !AnnotationsAreIndependent(
                    method.Annotations,
                    ownerTypeParams,
                    typeArgMap,
                    owner,
                    declPkg,
                    context.Index,
                    depth - 1
                ) {
                    return MemberLookupOutcome.Found
                }
                for param in method.Parameters {
                    if !AnnotationsAreIndependent(
                        param.Annotations,
                        ownerTypeParams,
                        typeArgMap,
                        owner,
                        declPkg,
                        context.Index,
                        depth - 1
                    ) {
                        return MemberLookupOutcome.Found
                    }
                    if param.Type is not{} paramType {
                        return MemberLookupOutcome.Found
                    }
                    let paramShape = ResolveTypeClause(
                        paramType,
                        ownerTypeParams,
                        typeArgMap,
                        owner,
                        declPkg,
                        context.Index,
                        depth - 1
                    )
                    // Source-shaped parameters can carry user-defined implicit conversions or base
                    // contracts whose applicability changes under a later hiding type (#6247).
                    if paramShape.Kind != LaterTypeKind.Keyword {
                        return MemberLookupOutcome.Found
                    }
                    // An optional parameter's default expression determines whether the default is
                    // available during overload resolution (`HasExplicitDefaultValue`); non-literal
                    // defaults (such as `Math.PI`) can flip validity under a later hiding type (#6247).
                    if param.DefaultValue is {} defaultValue &&
                        !IsPureConstantExpression(defaultValue, context.ActiveCode) {
                        return MemberLookupOutcome.Found
                    }
                }
                let retShape = if method.Type is {} retType {
                    ResolveTypeClause(retType, ownerTypeParams, typeArgMap, owner, declPkg, context.Index, depth - 1)
                } else if HasInferredAnonymousReturn(method.Body) {
                    LaterTypeShape.Dependent
                } else {
                    LaterTypeShape.Keyword
                }
                if retShape.Kind == LaterTypeKind.Dependent {
                    return MemberLookupOutcome.Found
                }
                // `async`/`suspend` methods wrap their declared return type in `Task[T]`/`ValueTask[T]`;
                // do not expose an unwrapped `SourceStruct` as the direct call result (#6247).
                if (method.IsAsync || method.IsSuspend) && retShape.Kind != LaterTypeKind.Keyword {
                    return MemberLookupOutcome.Found
                }
                // A non-invoked method group (`isCall == false`) converts via delegate/function variance
                // rather than producing a value of its return type; require a keyword return type so
                // nominal reference variance on a source return type cannot flip under a later base (#6247).
                if !isCall && retShape.Kind != LaterTypeKind.Keyword {
                    return MemberLookupOutcome.Found
                }
                if agreedShape == nil {
                    agreedShape = retShape
                } else if !context.Index.SameShape(agreedShape, retShape) {
                    return MemberLookupOutcome.Found
                }
            }
            shape = agreedShape ?? LaterTypeShape.Dependent
            return MemberLookupOutcome.Found
        }
        // Only walk a base class or declare absence when this type is closed, non-partial, and complete
        // (an open, partial, or incomplete type can still declare a member that hides an inherited or outer one).
        if anyPartial || anyOpen || anyIncomplete {
            return MemberLookupOutcome.Indeterminate
        }
        if decl.HasBaseType {
            let declTypeParams = CollectInScopeTypeParameters(decl.SyntaxTree, decl, context.Index)
            let outerScope = decl.SyntaxTree.GetParent(decl)
            for baseClause in decl.BaseTypeClauses {
                let baseShape = ResolveTypeClause(
                    baseClause,
                    declTypeParams,
                    typeArgMap,
                    outerScope,
                    declPkg,
                    context.Index,
                    depth - 1
                )
                if baseShape.Kind != LaterTypeKind.SourceStruct || baseShape.StructDecl is not{} baseDecl {
                    return MemberLookupOutcome.Indeterminate
                }
                let baseOutcome = ResolveMemberOnSourceStructWithOutcome(
                    baseDecl,
                    baseShape.TypeArgMap,
                    memberName,
                    isCall,
                    context,
                    depth - 1,
                    out var inheritedShape
                )
                if baseOutcome == MemberLookupOutcome.Found {
                    shape = inheritedShape
                    return MemberLookupOutcome.Found
                }
                if baseOutcome == MemberLookupOutcome.Indeterminate {
                    return MemberLookupOutcome.Indeterminate
                }
            }
        }
        return MemberLookupOutcome.Absent
    }

    // Collects enclosing and earlier statements strictly from closest/innermost to farthest/outermost.
    // Header sub-statements (`if init; cond`, `for init; cond; post`) are covered by their owning
    // enclosing statement so declaration and narrowing checks stay composed on that statement (#6247).
    private func CollectEarlierStatements(statement StatementSyntax, context LaterTypeContext) List[StatementSyntax] {
        let tree = context.Tree
        let earlier = List[StatementSyntax]()
        var current SyntaxNode = statement
        while !object.ReferenceEquals(current, context.BodyRoot) && tree.GetParent(current) is {} parent {
            let siblings = List[StatementSyntax]()
            for sibling in parent.GetChildren() {
                if sibling.Span.End <= statement.Span.Start && context.ActiveCode.IsActive(sibling) &&
                    !IsHeaderSubStatement(parent, sibling) {
                    if sibling is StatementSyntax before {
                        siblings.Add(before)
                    } else if context.Function == nil && sibling is GlobalStatementSyntax globalBefore {
                        siblings.Add(globalBefore.Statement)
                    }
                }
            }
            for var i = siblings.Count - 1; i >= 0; i-- {
                earlier.Add(siblings[i])
            }
            if parent is StatementSyntax enclosing && parent is not BlockStatementSyntax {
                earlier.Add(enclosing)
            }
            current = parent
        }
        return earlier
    }

    // Checks both the compound-assignment operator name and the underlying binary fallback operator
    // name that `ExpressionBinder.Assignments` tries when no compound operator matches (#6247).
    private func IsCompoundOperatorUnsafe(opKind SyntaxKind, targetIsSourceStruct bool, index LaterTypeIndex) bool {
        let compoundName = OperatorNames.TryGetCompoundAssignmentName(opKind)
        if compoundName != nil &&
            (
            index.UnsafeOperatorNames.Contains(compoundName) ||
                (targetIsSourceStruct && index.AllOperatorNames.Contains(compoundName))
        ) {
            return true
        }
        let binaryKind = TryGetCompoundFallbackBinaryKind(opKind)
        if binaryKind != SyntaxKind.BadToken {
            let binaryName = OperatorNames.TryGetBinaryName(binaryKind)
            if binaryName != nil &&
                (
                index.UnsafeOperatorNames.Contains(binaryName) ||
                    (targetIsSourceStruct && index.AllOperatorNames.Contains(binaryName))
            ) {
                return true
            }
        }
        return false
    }

    private func TryGetCompoundFallbackBinaryKind(opKind SyntaxKind) SyntaxKind -> switch opKind {
        case SyntaxKind.PlusEqualsToken: SyntaxKind.PlusToken
        case SyntaxKind.MinusEqualsToken: SyntaxKind.MinusToken
        case SyntaxKind.StarEqualsToken: SyntaxKind.StarToken
        case SyntaxKind.SlashEqualsToken: SyntaxKind.SlashToken
        case SyntaxKind.PercentEqualsToken: SyntaxKind.PercentToken
        case SyntaxKind.AmpersandEqualsToken: SyntaxKind.AmpersandToken
        case SyntaxKind.PipeEqualsToken: SyntaxKind.PipeToken
        case SyntaxKind.HatEqualsToken: SyntaxKind.HatToken
        case SyntaxKind.ShiftLeftEqualsToken: SyntaxKind.ShiftLeftToken
        case SyntaxKind.ShiftRightEqualsToken: SyntaxKind.ShiftRightToken
        case SyntaxKind.UnsignedShiftRightEqualsToken: SyntaxKind.UnsignedShiftRightToken
        default: SyntaxKind.BadToken
    }

    // Whether [`statement`](paramref)'s own header or any earlier/enclosing statement narrows a read
    // subject (`this`, a bare name, or a member path segment) using a non-keyword type before
    // [`readPosition`](paramref) (#6247).
    private func FlowNarrowsSubjectToNonKeyword(
        name string,
        statement StatementSyntax,
        readPosition int32,
        context LaterTypeContext,
        depth int32,
        visited HashSet[object]
    ) bool {
        if depth < 0 {
            return true
        }
        // An instance method on `this` (declared or inherited) carrying an unproved annotation
        // (such as `@MemberNotNull` / `@MemberNotNullWhen`) can narrow member nullability across an
        // unqualified or qualified call (#6247).
        if name == "this" &&
            context.EnclosingThisType is {} thisType &&
            TypeHasUnprovedMethodAnnotations(
            thisType,
            nil,
            context,
            depth - 1,
            HashSet[object](ReferenceEqualityComparer.Instance)
        ) {
            return true
        }
        if CurrentHeaderNarrowsBeforePosition(statement, name, readPosition, context, depth - 1) {
            return true
        }
        let earlier = CollectEarlierStatements(statement, context)
        for candidate in earlier {
            let encloses = candidate.Span.Start <= statement.Span.Start && statement.Span.End <= candidate.Span.End
            if !encloses && NestedStatementMayAffectName(candidate, candidate, name, context.ActiveCode) {
                if !SubtreeIsIndependent(candidate, context, depth - 1, visited, requireKeywordTargets: true) {
                    return true
                }
            }
            if StatementNarrowsToNonKeyword(candidate, name, context, depth - 1) {
                return true
            }
            if MentionsNameInHeader(candidate, candidate, false, name, context.ActiveCode) &&
                !IsIndependentOfLaterTypes(candidate, context, depth - 1, visited) {
                return true
            }
        }
        return false
    }

    private func MentionsNameInHeader(
        statement StatementSyntax,
        node SyntaxNode,
        inExpression bool,
        name string,
        activeCode ConditionalCompilationMap
    ) bool {
        for child in node.GetChildren() {
            if !activeCode.IsActive(child) {
                continue
            }
            if child is SyntaxToken token {
                if token.Kind == SyntaxKind.IdentifierToken && token.ValueText == name {
                    return true
                }
                continue
            }
            if !inExpression && child is StatementSyntax && !object.ReferenceEquals(child, statement) &&
                !IsHeaderSubStatement(node, child) {
                continue
            }
            if child is FunctionLiteralExpressionSyntax || child is LambdaExpressionSyntax {
                continue
            }
            if MentionsNameInHeader(statement, child, inExpression || child is ExpressionSyntax, name, activeCode) {
                return true
            }
        }
        return false
    }

    // Whether [`statement`](paramref)'s condition, guard, or switch patterns narrow [`name`](paramref)
    // using a non-keyword type (#6247). Inspects only narrowing clauses (not initializer type clauses).
    private func StatementNarrowsToNonKeyword(
        statement StatementSyntax,
        name string,
        context LaterTypeContext,
        depth int32
    ) bool {
        var target StatementSyntax = statement
        while target is LabeledStatementSyntax labeled {
            target = labeled.Statement
        }
        if target is IfStatementSyntax ifStmt {
            return NodeNarrowsToNonKeyword(target, ifStmt.Condition, name, context, depth)
        }
        if target is WhileStatementSyntax whileStmt {
            return NodeNarrowsToNonKeyword(target, whileStmt.Condition, name, context, depth)
        }
        if target is DoWhileStatementSyntax doWhileStmt {
            return NodeNarrowsToNonKeyword(target, doWhileStmt.Condition, name, context, depth)
        }
        if target is ForConditionStatementSyntax forCond {
            return NodeNarrowsToNonKeyword(target, forCond.Condition, name, context, depth)
        }
        if target is ForClauseStatementSyntax forClause && forClause.Condition is {} cond {
            return NodeNarrowsToNonKeyword(target, cond, name, context, depth)
        }
        if target is IfLetStatementSyntax ifLet && ifLet.Guard is {} guardExpr {
            return NodeNarrowsToNonKeyword(target, guardExpr, name, context, depth)
        }
        if target is GuardLetStatementSyntax guardLet && guardLet.Guard is {} guardExpr {
            return NodeNarrowsToNonKeyword(target, guardExpr, name, context, depth)
        }
        if target is WhileLetStatementSyntax whileLet && whileLet.Guard is {} guardExpr {
            return NodeNarrowsToNonKeyword(target, guardExpr, name, context, depth)
        }
        if target is SwitchStatementSyntax swStmt && MentionsName(swStmt.Expression, name, context.ActiveCode) {
            for arm in swStmt.Cases {
                if context.ActiveCode.IsActive(arm) &&
                    HeaderContainsNonKeywordType(target, arm, false, context, depth) {
                    return true
                }
            }
        }
        return false
    }

    private func NodeNarrowsToNonKeyword(
        owner StatementSyntax,
        narrowingNode SyntaxNode,
        name string,
        context LaterTypeContext,
        depth int32
    ) bool -> MentionsName(narrowingNode, name, context.ActiveCode) &&
        HeaderContainsNonKeywordType(owner, narrowingNode, true, context, depth)

    // Whether [`statement`](paramref)'s own header (for ANY statement container: `let`, `var`,
    // `return`, assignment, `if`, `while`, `do`/`while`, `for`, `guard let`, `if let`, `switch`)
    // contains a non-keyword `is` test mentioning [`name`](paramref) strictly before
    // [`readPosition`](paramref) (#6247).
    private func CurrentHeaderNarrowsBeforePosition(
        statement StatementSyntax,
        name string,
        readPosition int32,
        context LaterTypeContext,
        depth int32
    ) bool {
        var target StatementSyntax = statement
        while target is LabeledStatementSyntax labeled {
            target = labeled.Statement
        }
        return HasNonKeywordIsTestBeforePosition(target, target, false, name, readPosition, context, depth)
    }

    private func HasNonKeywordIsTestBeforePosition(
        owner StatementSyntax,
        node SyntaxNode,
        inExpression bool,
        name string,
        readPosition int32,
        context LaterTypeContext,
        depth int32
    ) bool {
        if !context.ActiveCode.IsActive(node) || node.Span.Start >= readPosition {
            return false
        }
        if node is IsExpressionSyntax isExpr &&
            isExpr.Span.End <= readPosition &&
            MentionsName(isExpr.Expression, name, context.ActiveCode) &&
            HeaderContainsNonKeywordType(owner, isExpr.Pattern, true, context, depth) {
            return true
        }
        for child in node.GetChildren() {
            if child is SyntaxToken || child is FunctionLiteralExpressionSyntax || child is LambdaExpressionSyntax {
                continue
            }
            if !inExpression && child is StatementSyntax && !object.ReferenceEquals(child, owner) &&
                !IsHeaderSubStatement(node, child) {
                continue
            }
            if HasNonKeywordIsTestBeforePosition(
                owner,
                child,
                inExpression || child is ExpressionSyntax,
                name,
                readPosition,
                context,
                depth
            ) {
                return true
            }
        }
        return false
    }

    private func IsPlainAssignmentStatement(statement StatementSyntax, name string) bool {
        var target StatementSyntax = statement
        while target is LabeledStatementSyntax labeled {
            target = labeled.Statement
        }
        return target is ExpressionStatementSyntax exprStmt &&
            exprStmt.Expression is AssignmentExpressionSyntax assign &&
            assign.IdentifierToken.ValueText == name
    }

    // Canonical binding-name enumerator for statements that declare variables in their enclosing scope
    // (`let`/`var`/`const`, `using`/`await using`, tuple/named deconstruction, multi-assignment declarations,
    // `guard let`, and header-level inline `out var` / pattern bindings). Used by both the compilation-level
    // global-name inventory (`LaterTypeIndex.Build`) and scope-persistence checks (#6247).
    internal func CollectStatementDeclaredBindingNames(
        stmt StatementSyntax,
        names HashSet[string],
        activeCode ConditionalCompilationMap
    ) {
        if !activeCode.IsActive(stmt) {
            return
        }
        var target StatementSyntax = stmt
        while target is LabeledStatementSyntax labeled {
            target = labeled.Statement
            if !activeCode.IsActive(target) {
                return
            }
        }
        switch target {
            case varDecl is VariableDeclarationSyntax {
                AddDeclaredBindingToken(varDecl.Identifier, names)
            }
            case usingStmt is UsingStatementSyntax {
                CollectStatementDeclaredBindingNames(usingStmt.Declaration, names, activeCode)
            }
            case awaitUsingStmt is AwaitUsingStatementSyntax {
                CollectStatementDeclaredBindingNames(awaitUsingStmt.Declaration, names, activeCode)
            }
            case tupleDecon is TupleDeconstructionStatementSyntax {
                for id in tupleDecon.Identifiers {
                    AddDeclaredBindingToken(id, names)
                }
            }
            case namedDecon is NamedDeconstructionStatementSyntax {
                for field in namedDecon.Fields {
                    AddDeclaredBindingToken(field.LocalIdentifier, names)
                }
            }
            case guardLet is GuardLetStatementSyntax {
                for binding in guardLet.Bindings {
                    AddDeclaredBindingToken(binding.Identifier, names)
                }
            }
            case multi is MultiAssignmentStatementSyntax {
                let isShortDecl = multi.OperatorToken.Kind == SyntaxKind.ColonEqualsToken
                for rawTarget in multi.Targets {
                    var expr ExpressionSyntax = rawTarget
                    while expr is ParenthesizedExpressionSyntax paren {
                        expr = paren.Expression
                    }
                    if expr is MultiAssignmentDeclarationExpressionSyntax declExpr {
                        AddDeclaredBindingToken(declExpr.Identifier, names)
                    } else if isShortDecl && expr is NameExpressionSyntax nameExpr {
                        AddDeclaredBindingToken(nameExpr.IdentifierToken, names)
                    }
                }
            }
        }
        CollectHeaderInlineBindingNames(target, target, false, names, activeCode)
    }

    private func AddDeclaredBindingToken(token SyntaxToken?, names HashSet[string]) {
        if token is {} tok && !tok.IsMissing {
            let text = tok.ValueText
            if !string.IsNullOrEmpty(text) && text != "_" {
                names.Add(text)
            }
        }
    }

    private func CollectHeaderInlineBindingNames(
        statement StatementSyntax,
        node SyntaxNode,
        inExpression bool,
        names HashSet[string],
        activeCode ConditionalCompilationMap
    ) {
        if node is RefArgumentExpressionSyntax refArg {
            AddDeclaredBindingToken(refArg.DeclarationIdentifier, names)
        } else if node is PatternSyntax pat {
            AddDeclaredBindingToken(pat.BindingIdentifier, names)
            if pat is SlicePatternSyntax slicePat {
                AddDeclaredBindingToken(slicePat.CaptureIdentifier, names)
            }
        }
        for child in node.GetChildren() {
            if child is SyntaxToken || !activeCode.IsActive(child) {
                continue
            }
            if !inExpression && child is StatementSyntax && !object.ReferenceEquals(child, statement) &&
                !IsHeaderSubStatement(node, child) {
                continue
            }
            if child is FunctionLiteralExpressionSyntax || child is LambdaExpressionSyntax {
                continue
            }
            CollectHeaderInlineBindingNames(
                statement,
                child,
                inExpression || child is ExpressionSyntax,
                names,
                activeCode
            )
        }
    }

    // Whether a header declaration of [`name`](paramref) in a completed preceding statement
    // (`encloses == false`) remains in scope after [`candidate`](paramref) finishes (#6247).
    // Statement-scoped initializers (`if var x = ...; cond {}`, `for var x = ...`, `if let`, `while let`,
    // `for x in`, `switch`, `try`/`catch`) expire when the statement ends; `guard let`, `let`/`var`,
    // `using let`, and deconstructions persist in the enclosing block.
    private func DeclarationPersistsAfterStatement(
        candidate StatementSyntax,
        name string,
        activeCode ConditionalCompilationMap,
        out leaksInlineOutVar bool
    ) bool {
        leaksInlineOutVar = false
        var target StatementSyntax = candidate
        while target is LabeledStatementSyntax labeled {
            target = labeled.Statement
        }
        if target is VariableDeclarationSyntax ||
            target is UsingStatementSyntax ||
            target is AwaitUsingStatementSyntax ||
            target is GuardLetStatementSyntax ||
            target is TupleDeconstructionStatementSyntax ||
            target is NamedDeconstructionStatementSyntax ||
            target is MultiAssignmentStatementSyntax {
            return true
        }
        // Inline `out var x` inside a preceding `if`/`while`/`for` header can escape into the enclosing
        // block; flag it so the caller treats it conservatively as Dependent.
        if HeaderDeclaresInlineOutVar(target, target, false, name, activeCode) {
            leaksInlineOutVar = true
            return true
        }
        return false
    }

    private func HeaderDeclaresInlineOutVar(
        statement StatementSyntax,
        node SyntaxNode,
        inExpression bool,
        name string,
        activeCode ConditionalCompilationMap
    ) bool {
        if node is RefArgumentExpressionSyntax refArg && refArg.DeclarationIdentifier?.ValueText == name {
            return true
        }
        if node is PatternSyntax pat && pat.BindingIdentifier?.ValueText == name {
            return true
        }
        if node is SlicePatternSyntax slicePat && slicePat.CaptureIdentifier?.ValueText == name {
            return true
        }
        for child in node.GetChildren() {
            if child is SyntaxToken || !activeCode.IsActive(child) {
                continue
            }
            if !inExpression && child is StatementSyntax && !object.ReferenceEquals(child, statement) &&
                !IsHeaderSubStatement(node, child) {
                continue
            }
            if child is FunctionLiteralExpressionSyntax || child is LambdaExpressionSyntax {
                continue
            }
            if HeaderDeclaresInlineOutVar(
                statement,
                child,
                inExpression || child is ExpressionSyntax,
                name,
                activeCode
            ) {
                return true
            }
        }
        return false
    }

    // Resolves the independence shape of a bare name [`name`](paramref) read at
    // [`readPosition`](paramref) inside [`statement`](paramref). Declaration selection and
    // narrowing checks compose independently across the current header, preceding guards, and
    // enclosing statements, stopping at the innermost declaration of [`name`](paramref) (#6247).
    private func ResolveNameShape(
        name string,
        statement StatementSyntax,
        readPosition int32,
        context LaterTypeContext,
        depth int32,
        visited HashSet[object]
    ) LaterTypeShape {
        if depth < 0 {
            return LaterTypeShape.Dependent
        }
        // Any non-keyword narrowing earlier in the current statement's own header applies regardless of
        // whether `name` was declared in this header or an outer scope (#6247).
        if CurrentHeaderNarrowsBeforePosition(statement, name, readPosition, context, depth - 1) {
            return LaterTypeShape.Dependent
        }
        // A declaration in the current statement's own header (such as `if var x = m.Get(); x.Sb.Length`)
        // is visible only after its declaration publication boundary (after its initializer/range
        // expression), never inside its own initializer where outer homonyms remain visible (#6247).
        let selfDeclared = HashSet[string](StringComparer.Ordinal)
        let selfPubEnds = Dictionary[string, int32](StringComparer.Ordinal)
        CollectHeaderNames(
            statement,
            statement,
            false,
            selfDeclared,
            declared: true,
            activeCode: context.ActiveCode,
            publicationEnds: selfPubEnds
        )
        if selfPubEnds.TryGetValue(name, out var selfPubEnd) &&
            selfPubEnd <= readPosition &&
            !IsPlainAssignmentStatement(statement, name) {
            return InferDeclaredNameShape(statement, name, context, depth - 1, visited, out _)
        }
        let earlier = CollectEarlierStatements(statement, context)
        var found = false
        var resolvedShape = LaterTypeShape.Keyword
        var uninitializedDeclaration = false
        for candidate in earlier {
            let encloses = candidate.Span.Start <= statement.Span.Start && statement.Span.End <= candidate.Span.End
            if !encloses && NestedStatementMayAffectName(candidate, candidate, name, context.ActiveCode) {
                if !SubtreeIsIndependent(candidate, context, depth - 1, visited, requireKeywordTargets: true) {
                    return LaterTypeShape.Dependent
                }
            }
            let declared = HashSet[string](StringComparer.Ordinal)
            let candPubEnds = Dictionary[string, int32](StringComparer.Ordinal)
            CollectHeaderNames(
                candidate,
                candidate,
                false,
                declared,
                declared: true,
                activeCode: context.ActiveCode,
                publicationEnds: candPubEnds
            )
            let read = HashSet[string](StringComparer.Ordinal)
            CollectHeaderNames(candidate, candidate, false, read, declared: false, activeCode: context.ActiveCode)
            let declaresAtRead = declared.Contains(name) &&
                (!encloses || (candPubEnds.TryGetValue(name, out var candPubEnd) && candPubEnd <= readPosition))
            if !declaresAtRead && !read.Contains(name) {
                continue
            }
            if !IsIndependentOfLaterTypes(candidate, context, depth - 1, visited) {
                return LaterTypeShape.Dependent
            }
            // Check narrowing independently of declaration handling so a statement that both declares
            // and narrows `name` (such as `if let b = v && b is Derived` or `if var b = v; b is Derived`)
            // never bypasses the non-keyword narrowing guard (#6247).
            if StatementNarrowsToNonKeyword(candidate, name, context, depth - 1) {
                return LaterTypeShape.Dependent
            }
            if declaresAtRead && !IsPlainAssignmentStatement(candidate, name) {
                if !encloses {
                    if !DeclarationPersistsAfterStatement(
                        candidate,
                        name,
                        context.ActiveCode,
                        out var leaksInlineOutVar
                    ) {
                        // Body-scoped header declaration (`if var x = ""; true {}`, `for`, `if let`)
                        // expired when `candidate` ended; keep walking to the actual visible declaration.
                        continue
                    }
                    if leaksInlineOutVar {
                        return LaterTypeShape.Dependent
                    }
                }
                found = true
                resolvedShape = InferDeclaredNameShape(
                    candidate,
                    name,
                    context,
                    depth - 1,
                    visited,
                    out uninitializedDeclaration
                )
                if resolvedShape.Kind == LaterTypeKind.Dependent {
                    return LaterTypeShape.Dependent
                }
                // Stop at the innermost declaration so outer shadowed homonyms cannot pollute this symbol.
                break
            }
        }
        if found {
            if uninitializedDeclaration && !EarlierAndEnclosingAreIndependent(statement, context, depth - 1, visited) {
                return LaterTypeShape.Dependent
            }
            // For top-level statements, ensure no other tree in the compilation declares the same global.
            if context.Function == nil && context.Index.OtherTreeDeclaresGlobal(context.Tree, name) {
                return LaterTypeShape.Dependent
            }
            return resolvedShape
        }
        if context.Function is {} function {
            for parameter in function.Parameters {
                if parameter.Identifier?.ValueText == name {
                    if !AnnotationsAreIndependent(
                        parameter.Annotations,
                        context.TypeParameters,
                        nil,
                        context.EnclosingType,
                        context.PackageName,
                        context.Index,
                        depth - 1
                    ) {
                        return LaterTypeShape.Dependent
                    }
                    if parameter.Type is not{} paramType {
                        return LaterTypeShape.Dependent
                    }
                    return ResolveTypeClause(
                        paramType,
                        context.TypeParameters,
                        nil,
                        context.EnclosingType,
                        context.PackageName,
                        context.Index,
                        depth
                    )
                }
            }
            if function.Receiver is {} receiver && receiver.Identifier?.ValueText == name {
                if !AnnotationsAreIndependent(
                    receiver.Annotations,
                    context.TypeParameters,
                    nil,
                    context.EnclosingType,
                    context.PackageName,
                    context.Index,
                    depth - 1
                ) {
                    return LaterTypeShape.Dependent
                }
                if receiver.Type is not{} recvType {
                    return LaterTypeShape.Dependent
                }
                return ResolveTypeClause(
                    recvType,
                    context.TypeParameters,
                    nil,
                    context.EnclosingType,
                    context.PackageName,
                    context.Index,
                    depth
                )
            }
        }
        // Unqualified field or property on the enclosing `this` type (#6247).
        // Separate member presence from shape independence: only continue to enclosing `shared`
        // members when `this` is proven absent of [`name`](paramref).
        if context.EnclosingThisType != nil {
            if FlowNarrowsSubjectToNonKeyword("this", statement, readPosition, context, depth - 1, visited) ||
                FlowNarrowsSubjectToNonKeyword(name, statement, readPosition, context, depth - 1, visited) {
                return LaterTypeShape.Dependent
            }
            if context.Index.ReceiverFunctionNames.Contains(name) {
                return LaterTypeShape.Dependent
            }
            let thisShape = context.GetEnclosingThisShape(depth)
            if thisShape.Kind != LaterTypeKind.SourceStruct || thisShape.StructDecl is not{} thisDecl {
                return LaterTypeShape.Dependent
            }
            let memberOutcome = ResolveMemberOnSourceStructWithOutcome(
                thisDecl,
                thisShape.TypeArgMap,
                name,
                isCall: false,
                context,
                depth,
                out var memberShape
            )
            if memberOutcome == MemberLookupOutcome.Found {
                return memberShape
            }
            if memberOutcome == MemberLookupOutcome.Indeterminate {
                return LaterTypeShape.Dependent
            }
        }
        if context.EnclosingType != nil {
            let sharedShape = ResolveEnclosingSharedValueMemberShape(name, context, depth - 1)
            if sharedShape.Kind != LaterTypeKind.Dependent {
                return sharedShape
            }
        }
        return LaterTypeShape.Dependent
    }

    // Infers the shape of [`name`](paramref) from the header of [`candidate`](paramref) that declares it.
    private func InferDeclaredNameShape(
        candidate StatementSyntax,
        name string,
        context LaterTypeContext,
        depth int32,
        visited HashSet[object],
        out isUninitialized bool
    ) LaterTypeShape {
        isUninitialized = false
        var target StatementSyntax = candidate
        while target is LabeledStatementSyntax labeled {
            target = labeled.Statement
        }
        if target is UsingStatementSyntax usingStmt {
            target = usingStmt.Declaration
        } else if target is AwaitUsingStatementSyntax awaitUsingStmt {
            target = awaitUsingStmt.Declaration
        }
        if target is VariableDeclarationSyntax varDecl && varDecl.Identifier.ValueText == name {
            if !AnnotationsAreIndependent(
                varDecl.Annotations,
                context.TypeParameters,
                nil,
                context.EnclosingType,
                context.PackageName,
                context.Index,
                depth - 1
            ) {
                return LaterTypeShape.Dependent
            }
            isUninitialized = varDecl.Initializer == nil
            if varDecl.TypeClause is {} typeClause {
                return ResolveTypeClause(
                    typeClause,
                    context.TypeParameters,
                    nil,
                    context.EnclosingType,
                    context.PackageName,
                    context.Index,
                    depth
                )
            }
            if varDecl.Initializer is {} initializer {
                return ResolveExpressionShape(initializer, varDecl, context, depth, visited)
            }
            return LaterTypeShape.Dependent
        }
        if target is IfStatementSyntax ifStmt && ifStmt.Initializer is {} initStmt {
            let fromInit = InferDeclaredNameShape(initStmt, name, context, depth, visited, out isUninitialized)
            if fromInit.Kind != LaterTypeKind.Dependent {
                return fromInit
            }
        }
        if target is ForClauseStatementSyntax forClause && forClause.Initializer is {} initStmt {
            let fromInit = InferDeclaredNameShape(initStmt, name, context, depth, visited, out isUninitialized)
            if fromInit.Kind != LaterTypeKind.Dependent {
                return fromInit
            }
        }
        if target is GuardLetStatementSyntax guardLet {
            for binding in guardLet.Bindings {
                if binding.Identifier.ValueText == name {
                    return InferIfLetBindingShape(binding, guardLet, context, depth, visited)
                }
            }
        }
        if target is IfLetStatementSyntax ifLet {
            for binding in ifLet.Bindings {
                if binding.Identifier.ValueText == name {
                    return InferIfLetBindingShape(binding, ifLet, context, depth, visited)
                }
            }
        }
        if target is WhileLetStatementSyntax whileLet {
            for binding in whileLet.Bindings {
                if binding.Identifier.ValueText == name {
                    return InferIfLetBindingShape(binding, whileLet, context, depth, visited)
                }
            }
        }
        if target is ForRangeStatementSyntax forRange {
            if forRange.TypeClause is {} clause && forRange.FirstIdentifier.ValueText == name {
                return ResolveTypeClause(
                    clause,
                    context.TypeParameters,
                    nil,
                    context.EnclosingType,
                    context.PackageName,
                    context.Index,
                    depth
                )
            }
            return if ResolveExpressionShape(forRange.Collection, forRange, context, depth, visited).Kind ==
            LaterTypeKind.Keyword {
                LaterTypeShape.Keyword
            } else {
                LaterTypeShape.Dependent
            }
        }
        // Never default unproved header declarations (inferred `out var`, deconstructions, pattern
        // bindings) to `Keyword`; only an explicit type clause on a matching pattern or `out var` proves
        // its shape (#6247).
        if FindExplicitHeaderDeclarationType(target, target, false, name, context.ActiveCode) is {} explicitType {
            return ResolveTypeClause(
                explicitType,
                context.TypeParameters,
                nil,
                context.EnclosingType,
                context.PackageName,
                context.Index,
                depth
            )
        }
        return LaterTypeShape.Dependent
    }

    private func FindExplicitHeaderDeclarationType(
        statement StatementSyntax,
        node SyntaxNode,
        inExpression bool,
        name string,
        activeCode ConditionalCompilationMap
    ) TypeClauseSyntax? {
        if node is TypePatternSyntax typePat && typePat.Identifier?.ValueText == name {
            return typePat.Type
        }
        if node is RefArgumentExpressionSyntax refArg && refArg.DeclarationIdentifier?.ValueText == name {
            return refArg.DeclaredType
        }
        for child in node.GetChildren() {
            if child is SyntaxToken || !activeCode.IsActive(child) {
                continue
            }
            if !inExpression && child is StatementSyntax && !object.ReferenceEquals(child, statement) &&
                !IsHeaderSubStatement(node, child) {
                continue
            }
            if child is FunctionLiteralExpressionSyntax || child is LambdaExpressionSyntax {
                continue
            }
            if FindExplicitHeaderDeclarationType(
                statement,
                child,
                inExpression || child is ExpressionSyntax,
                name,
                activeCode
            ) is {} found {
                return found
            }
        }
        return nil
    }

    private func InferIfLetBindingShape(
        binding IfLetBindingClauseSyntax,
        owner StatementSyntax,
        context LaterTypeContext,
        depth int32,
        visited HashSet[object]
    ) LaterTypeShape {
        if binding.TypeClause is {} clause {
            return ResolveTypeClause(
                clause,
                context.TypeParameters,
                nil,
                context.EnclosingType,
                context.PackageName,
                context.Index,
                depth
            )
        }
        return ResolveExpressionShape(binding.Initializer, owner, context, depth, visited)
    }

    private func HeaderContainsNonKeywordType(
        statement StatementSyntax,
        node SyntaxNode,
        inExpression bool,
        context LaterTypeContext,
        depth int32
    ) bool {
        if node is TypeOrConstantPatternSyntax toc {
            return ResolveTypeClause(
                toc.CandidateType,
                context.TypeParameters,
                nil,
                context.EnclosingType,
                context.PackageName,
                context.Index,
                depth
            ).Kind != LaterTypeKind.Keyword
        }
        if node is TypeClauseSyntax clause {
            return ResolveTypeClause(
                clause,
                context.TypeParameters,
                nil,
                context.EnclosingType,
                context.PackageName,
                context.Index,
                depth
            ).Kind != LaterTypeKind.Keyword
        }
        for child in node.GetChildren() {
            if !context.ActiveCode.IsActive(child) || child is SyntaxToken {
                continue
            }
            if !inExpression && child is StatementSyntax && !object.ReferenceEquals(child, statement) &&
                !IsHeaderSubStatement(node, child) {
                continue
            }
            if child is FunctionLiteralExpressionSyntax || child is LambdaExpressionSyntax {
                continue
            }
            if HeaderContainsNonKeywordType(
                statement,
                child,
                inExpression || child is ExpressionSyntax,
                context,
                depth
            ) {
                return true
            }
        }
        return false
    }

    // Whether any nested statement or closure inside [`statement`](paramref) can narrow, write, declare,
    // or pass [`name`](paramref) to a call (#6247). Pure reads such as `let a = x.Length` return `false`.
    private func NestedStatementMayAffectName(
        statement StatementSyntax,
        node SyntaxNode,
        name string,
        activeCode ConditionalCompilationMap
    ) bool {
        for child in node.GetChildren() {
            if child is SyntaxToken || !activeCode.IsActive(child) {
                continue
            }
            if child is FunctionLiteralExpressionSyntax || child is LambdaExpressionSyntax {
                if NodeMayAffectName(child, name, activeCode, inCondition: false, inCall: false) {
                    return true
                }
                continue
            }
            if child is StatementSyntax && !object.ReferenceEquals(child, statement) &&
                !IsHeaderSubStatement(node, child) {
                if NodeMayAffectName(child, name, activeCode, inCondition: false, inCall: false) {
                    return true
                }
                continue
            }
            if NestedStatementMayAffectName(statement, child, name, activeCode) {
                return true
            }
        }
        return false
    }

    private func NodeMayAffectName(
        node SyntaxNode,
        name string,
        activeCode ConditionalCompilationMap,
        inCondition bool,
        inCall bool
    ) bool {
        if !activeCode.IsActive(node) {
            return false
        }
        // Any write, declaration, type/null test, switch discriminant, `!!`, condition, or call mentioning
        // `name` can narrow or mutate `name`.
        if node is AssignmentExpressionSyntax assign && assign.IdentifierToken.ValueText == name {
            return true
        }
        if node is NullCoalescingAssignmentExpressionSyntax nullAssign &&
            MentionsName(nullAssign.Target, name, activeCode) {
            return true
        }
        if node is EventSubscriptionExpressionSyntax eventSub && MentionsName(eventSub.LeftHandSide, name, activeCode) {
            return true
        }
        if node is FieldAssignmentExpressionSyntax fieldAssign && fieldAssign.Receiver.ValueText == name {
            return true
        }
        if node is MemberFieldAssignmentExpressionSyntax memFieldAssign &&
            MentionsName(memFieldAssign.Receiver, name, activeCode) {
            return true
        }
        if node is IndexAssignmentExpressionSyntax idxAssign && idxAssign.TargetIdentifier.ValueText == name {
            return true
        }
        if node is MemberIndexAssignmentExpressionSyntax memIdxAssign &&
            MentionsName(memIdxAssign.Target, name, activeCode) {
            return true
        }
        if node is CompoundIndexAssignmentExpressionSyntax compIdxAssign &&
            MentionsName(compIdxAssign.Target, name, activeCode) {
            return true
        }
        if node is IndirectAssignmentExpressionSyntax indAssign && MentionsName(indAssign.Target, name, activeCode) {
            return true
        }
        if node is IndirectCompoundAssignmentExpressionSyntax indComp &&
            MentionsName(indComp.Target, name, activeCode) {
            return true
        }
        if node is MultiAssignmentStatementSyntax multi {
            for target in multi.Targets {
                if MentionsName(target, name, activeCode) {
                    return true
                }
            }
        }
        if node is RefArgumentExpressionSyntax && MentionsName(node, name, activeCode) {
            return true
        }
        if node is IsExpressionSyntax && MentionsName(node, name, activeCode) {
            return true
        }
        if node is BinaryExpressionSyntax binary &&
            (
            binary.OperatorToken.Kind == SyntaxKind.EqualsEqualsToken ||
                binary.OperatorToken.Kind == SyntaxKind.BangEqualsToken
        ) &&
            MentionsName(binary, name, activeCode) {
            return true
        }
        if node is UnaryExpressionSyntax unary &&
            (
            unary.OperatorToken.Kind == SyntaxKind.BangToken ||
                unary.OperatorToken.Kind == SyntaxKind.BangBangToken ||
                unary.OperatorToken.Kind == SyntaxKind.AmpersandToken
        ) &&
            MentionsName(unary, name, activeCode) {
            return true
        }
        if node is SwitchStatementSyntax swStmt && MentionsName(swStmt.Expression, name, activeCode) {
            return true
        }
        if node is SwitchExpressionSyntax swExpr && MentionsName(swExpr.Expression, name, activeCode) {
            return true
        }
        if node is IfLetStatementSyntax ||
            node is GuardLetStatementSyntax ||
            node is WhileLetStatementSyntax ||
            node is IfLetExpressionSyntax {
            if MentionsName(node, name, activeCode) {
                return true
            }
        }
        if node is VariableDeclarationSyntax varDecl && varDecl.Identifier.ValueText == name {
            return true
        }
        if node is ForRangeStatementSyntax forRange &&
            (forRange.FirstIdentifier.ValueText == name || forRange.SecondIdentifier?.ValueText == name) {
            return true
        }
        let nextInCall = inCall || node is CallExpressionSyntax
        if (inCondition || nextInCall) &&
            node is NameExpressionSyntax nameExpr &&
            !IsMemberOfQualifier(nameExpr) &&
            nameExpr.IdentifierToken.ValueText == name {
            return true
        }
        for child in node.GetChildren() {
            if child is SyntaxToken || !activeCode.IsActive(child) {
                continue
            }
            let childInCondition = inCondition ||
                (node is IfStatementSyntax ifStmt && object.ReferenceEquals(ifStmt.Condition, child)) ||
                (node is WhileStatementSyntax whileStmt && object.ReferenceEquals(whileStmt.Condition, child)) ||
                (node is DoWhileStatementSyntax doWhileStmt && object.ReferenceEquals(doWhileStmt.Condition, child)) ||
                (node is ForConditionStatementSyntax forCond && object.ReferenceEquals(forCond.Condition, child)) ||
                (node is ForClauseStatementSyntax forClause && object.ReferenceEquals(forClause.Condition, child)) ||
                (node is IfExpressionSyntax ifExpr && object.ReferenceEquals(ifExpr.Condition, child)) ||
                (node is ConditionalExpressionSyntax condExpr && object.ReferenceEquals(condExpr.Condition, child))
            if NodeMayAffectName(child, name, activeCode, childInCondition, nextInCall) {
                return true
            }
        }
        return false
    }

    // Verifies that [`statement`](paramref) and all of its nested statements are independent of later
    // types (#6247). With [`requireKeywordTargets`](paramref), also rejects any non-keyword type clause
    // so narrowing inside a nested statement cannot silently turn a `Keyword` variable into a `SourceStruct`.
    private func SubtreeIsIndependent(
        statement StatementSyntax,
        context LaterTypeContext,
        depth int32,
        visited HashSet[object],
        requireKeywordTargets bool
    ) bool {
        var budget = 64
        return SubtreeIsIndependentCore(statement, context, depth, visited, requireKeywordTargets, &budget)
    }

    private func SubtreeIsIndependentCore(
        statement StatementSyntax,
        context LaterTypeContext,
        depth int32,
        visited HashSet[object],
        requireKeywordTargets bool,
        ref budget int32
    ) bool {
        if depth < 0 || budget <= 0 {
            return false
        }
        budget--
        if !IsIndependentOfLaterTypes(statement, context, depth, visited) {
            return false
        }
        if requireKeywordTargets && HeaderContainsNonKeywordType(statement, statement, false, context, depth) {
            return false
        }
        return SubtreeChildrenAreIndependent(
            statement,
            statement,
            context,
            depth,
            visited,
            requireKeywordTargets,
            &budget
        )
    }

    private func SubtreeChildrenAreIndependent(
        statement StatementSyntax,
        node SyntaxNode,
        context LaterTypeContext,
        depth int32,
        visited HashSet[object],
        requireKeywordTargets bool,
        ref budget int32
    ) bool {
        for child in node.GetChildren() {
            if child is SyntaxToken || !context.ActiveCode.IsActive(child) {
                continue
            }
            if child is FunctionLiteralExpressionSyntax || child is LambdaExpressionSyntax {
                return false
            }
            if child is StatementSyntax nested && !object.ReferenceEquals(nested, statement) &&
                !IsHeaderSubStatement(node, nested) {
                if !SubtreeIsIndependentCore(nested, context, depth, visited, requireKeywordTargets, &budget) {
                    return false
                }
                continue
            }
            if !SubtreeChildrenAreIndependent(
                statement,
                child,
                context,
                depth,
                visited,
                requireKeywordTargets,
                &budget
            ) {
                return false
            }
        }
        return true
    }

    private func MentionsName(node SyntaxNode, name string, activeCode ConditionalCompilationMap) bool {
        for child in node.GetChildren() {
            if !activeCode.IsActive(child) {
                continue
            }
            if child is SyntaxToken token {
                if token.Kind == SyntaxKind.IdentifierToken && token.ValueText == name {
                    return true
                }
            } else if MentionsName(child, name, activeCode) {
                return true
            }
        }
        return false
    }

    private func HasIndependentSignature(
        literal FunctionLiteralExpressionSyntax,
        context LaterTypeContext,
        depth int32
    ) bool {
        if literal.ReturnTypeClause is {} returnType {
            if ResolveTypeClause(
                returnType,
                context.TypeParameters,
                nil,
                context.EnclosingType,
                context.PackageName,
                context.Index,
                depth
            ).Kind != LaterTypeKind.Keyword {
                return false
            }
        } else if HasInferredAnonymousReturn(literal.Body) {
            return false
        }
        for parameter in literal.Parameters {
            if !AnnotationsAreIndependent(
                parameter.Annotations,
                context.TypeParameters,
                nil,
                context.EnclosingType,
                context.PackageName,
                context.Index,
                depth - 1
            ) {
                return false
            }
            if parameter.Type is not{} type || ResolveTypeClause(
                type,
                context.TypeParameters,
                nil,
                context.EnclosingType,
                context.PackageName,
                context.Index,
                depth
            ).Kind != LaterTypeKind.Keyword {
                return false
            }
            if parameter.DefaultValue is {} defaultValue &&
                !IsPureConstantExpression(defaultValue, context.ActiveCode) {
                return false
            }
        }
        return true
    }

    // Resolves a type clause to `Keyword`, `SourceStruct`, or `Dependent` (#6215, #6247).
    // Honors G#'s exact lookup priority: type parameters before keyword types before source types before
    // imported types.
    internal func ResolveTypeClause(
        clause TypeClauseSyntax,
        typeParams Dictionary[string, TypeParameterSyntax],
        typeArgMap Dictionary[string, LaterTypeShape]?,
        enclosingType SyntaxNode?,
        packageName string,
        index LaterTypeIndex,
        depth int32
    ) LaterTypeShape {
        if depth < 0 {
            return LaterTypeShape.Dependent
        }
        if clause.IsFunctionPointer {
            return LaterTypeShape.Dependent
        }
        if clause.IsFunction {
            if clause.FunctionParameterTypes is {} paramTypes {
                for paramType in paramTypes {
                    if ResolveTypeClause(
                        paramType,
                        typeParams,
                        typeArgMap,
                        enclosingType,
                        packageName,
                        index,
                        depth - 1
                    ).Kind != LaterTypeKind.Keyword {
                        return LaterTypeShape.Dependent
                    }
                }
            }
            if clause.ReturnTypeClause is {} retType && ResolveTypeClause(
                retType,
                typeParams,
                typeArgMap,
                enclosingType,
                packageName,
                index,
                depth - 1
            ).Kind !=
            LaterTypeKind.Keyword {
                return LaterTypeShape.Dependent
            }
            return LaterTypeShape.Keyword
        }
        if clause.IsTuple {
            if clause.TupleElements is not{} elements {
                return LaterTypeShape.Dependent
            }
            for elem in elements {
                if ResolveTypeClause(elem, typeParams, typeArgMap, enclosingType, packageName, index, depth - 1).Kind !=
                LaterTypeKind.Keyword {
                    return LaterTypeShape.Dependent
                }
            }
            return LaterTypeShape.Keyword
        }
        if clause.IsMap {
            if clause.MapKeyType is not{} keyType || clause.MapValueType is not{} valType {
                return LaterTypeShape.Dependent
            }
            return if ResolveTypeClause(
                keyType,
                typeParams,
                typeArgMap,
                enclosingType,
                packageName,
                index,
                depth - 1
            ).Kind == LaterTypeKind.Keyword &&
                ResolveTypeClause(valType, typeParams, typeArgMap, enclosingType, packageName, index, depth - 1).Kind ==
            LaterTypeKind.Keyword {
                LaterTypeShape.Keyword
            } else {
                LaterTypeShape.Dependent
            }
        }
        if clause.IsSequence {
            return if clause.SequenceElementType is {} seqElem && ResolveTypeClause(
                seqElem,
                typeParams,
                typeArgMap,
                enclosingType,
                packageName,
                index,
                depth - 1
            ).Kind ==
            LaterTypeKind.Keyword {
                LaterTypeShape.Keyword
            } else {
                LaterTypeShape.Dependent
            }
        }
        if clause.IsChannel {
            return if clause.ChanElementType is {} chanElem && ResolveTypeClause(
                chanElem,
                typeParams,
                typeArgMap,
                enclosingType,
                packageName,
                index,
                depth - 1
            ).Kind ==
            LaterTypeKind.Keyword {
                LaterTypeShape.Keyword
            } else {
                LaterTypeShape.Dependent
            }
        }
        if clause.IsPointer {
            return if clause.PointerPointeeType is {} pointee && ResolveTypeClause(
                pointee,
                typeParams,
                typeArgMap,
                enclosingType,
                packageName,
                index,
                depth - 1
            ).Kind ==
            LaterTypeKind.Keyword {
                LaterTypeShape.Keyword
            } else {
                LaterTypeShape.Dependent
            }
        }
        if clause.HasNestedArrayElement {
            return if clause.ArrayElementType is {} arrElem && ResolveTypeClause(
                arrElem,
                typeParams,
                typeArgMap,
                enclosingType,
                packageName,
                index,
                depth - 1
            ).Kind ==
            LaterTypeKind.Keyword {
                LaterTypeShape.Keyword
            } else {
                LaterTypeShape.Dependent
            }
        }
        if clause.HasOuterSegmentTypeArguments {
            return LaterTypeShape.Dependent
        }
        if clause.HasQualifier {
            return ResolveQualifiedTypeClause(clause, typeParams, typeArgMap, enclosingType, packageName, index, depth)
        }
        let id = clause.Identifier?.ValueText
        if string.IsNullOrEmpty(id) {
            return LaterTypeShape.Dependent
        }
        let arity = clause.TypeArguments?.Count ?? 0
        let simple = ResolveSimpleTypeName(
            id,
            arity,
            clause.TypeArguments,
            typeParams,
            typeArgMap,
            enclosingType,
            packageName,
            index,
            depth
        )
        return ApplyTypeClauseWrappers(clause, simple)
    }

    // Canonical effective nullability check covering both `T?` (`IsNullable`) and grouped `(T)?`
    // (`IsParenthesizedNullable`), matching `Binder.BindTypeClause` (#6247).
    private func IsEffectivelyNullable(clause TypeClauseSyntax) bool -> clause.IsNullable ||
        clause.IsParenthesizedNullable

    private func ApplyTypeClauseWrappers(clause TypeClauseSyntax, inner LaterTypeShape) LaterTypeShape {
        if clause.IsArray {
            // An array/slice of a Keyword type is Keyword; keep arrays of SourceStruct conservative so
            // element accesses cannot bypass source-member checks.
            return if inner.Kind == LaterTypeKind.Keyword {
                LaterTypeShape.Keyword
            } else {
                LaterTypeShape.Dependent
            }
        }
        if IsEffectivelyNullable(clause) {
            return ApplyNullableWrapper(inner)
        }
        return inner
    }

    // Preserves nullability wrapper semantics across both explicit `T?` type clauses and null-conditional
    // lifted results (`a?.b`, `a?.b.c`): a nullable value struct `S?` wraps `S` in `System.Nullable[S]`
    // (exposing `.Value` -> `S` and `.HasValue` -> `bool`) rather than `S`'s own members (#6247).
    private func ApplyNullableWrapper(shape LaterTypeShape) LaterTypeShape {
        if shape.Kind == LaterTypeKind.SourceStruct &&
            shape.StructDecl is {} nullableStruct &&
            !nullableStruct.IsClass {
            return LaterTypeShape.Dependent
        }
        return shape
    }

    // Resolves a dotted type clause (`System.Text.StringBuilder` or `Outer.Inner`) (#6247).
    // A dotted imported type clause cannot be hidden by any later source declaration in the compilation
    // when: (1) all type arguments are Keyword, (2) no active source type across the compilation matches
    // the full dotted name, (3) the prefix tree's package is not a namespace prefix of the dotted name,
    // and (4) the outermost segment is blocked from gaining nested types (by an in-scope type parameter
    // or a closed, non-partial same-package class/struct/interface/enum).
    private func ResolveQualifiedTypeClause(
        clause TypeClauseSyntax,
        typeParams Dictionary[string, TypeParameterSyntax],
        typeArgMap Dictionary[string, LaterTypeShape]?,
        enclosingType SyntaxNode?,
        packageName string,
        index LaterTypeIndex,
        depth int32
    ) LaterTypeShape {
        if clause.Identifier is not{} headToken {
            return LaterTypeShape.Dependent
        }
        if clause.TypeArguments is {} typeArgs {
            for arg in typeArgs {
                if ResolveTypeClause(arg, typeParams, typeArgMap, enclosingType, packageName, index, depth - 1).Kind !=
                LaterTypeKind.Keyword {
                    return LaterTypeShape.Dependent
                }
            }
        }
        let headName = headToken.ValueText
        let fullName = clause.DottedName
        let tailBuilder = ImmutableArray.CreateBuilder[string](clause.QualifierIdentifierTokens.Length)
        for seg in clause.QualifierIdentifierTokens {
            tailBuilder.Add(seg.ValueText)
        }
        if IsQualifiedDottedNameUnhideable(
            clause.SyntaxTree,
            headName,
            tailBuilder.MoveToImmutable(),
            fullName,
            typeParams,
            enclosingType,
            packageName,
            index,
            depth
        ) {
            return LaterTypeShape.Keyword
        }
        return LaterTypeShape.Dependent
    }

    // Shared proof that a dotted name (`Head.Seg1...SegN`) cannot be hidden or redirected by a later
    // source type in the compilation: no import alias on `headName`, no matching active source type or
    // package-namespace prefix (including import-prefixed expansions), and `headName` is blocked by an
    // independent in-scope type parameter or a single closed, non-partial, non-base same-package type
    // without a matching nested chain (#6247).
    private func IsQualifiedDottedNameUnhideable(
        tree SyntaxTree,
        headName string,
        tailSegments ImmutableArray[string],
        fullName string,
        typeParams Dictionary[string, TypeParameterSyntax],
        enclosingType SyntaxNode?,
        packageName string,
        index LaterTypeIndex,
        depth int32
    ) bool {
        if depth < 0 || string.IsNullOrEmpty(headName) {
            return false
        }
        if index.HasImportAlias(tree, headName) {
            return false
        }
        if index.DottedNameCanResolveInPackageOrSource(tree, packageName, headName, tailSegments) {
            return false
        }
        if typeParams.TryGetValue(headName, out var headTp) && IsTypeParameterIndependent(headTp, index, depth - 1) {
            return true
        }
        if EnclosingTypeMayDeclareOrShadowHead(enclosingType, headName, index) {
            return false
        }
        return index.IsQualifiedHeadBlockedInPackage(packageName, headName, tailSegments)
    }

    // Verifies that every active annotation on a declaration has a fixed resolved attribute identity
    // (honoring `DeclarationBinder.ResolveAttributeType`'s exact + `Attribute`-suffix lookup) and pure
    // constant arguments, so a later source attribute class cannot change use-site diagnostics such as
    // `GS0204`, `@NotNullWhen`, `@MemberNotNull`, `@AllowNull`, or `@UnscopedRef` (#6247).
    private func AnnotationsAreIndependent(
        annotations ImmutableArray[AnnotationSyntax],
        typeParams Dictionary[string, TypeParameterSyntax],
        typeArgMap Dictionary[string, LaterTypeShape]?,
        enclosingScope SyntaxNode?,
        packageName string,
        index LaterTypeIndex,
        depth int32
    ) bool {
        if annotations.IsDefaultOrEmpty {
            return true
        }
        if depth < 0 {
            return false
        }
        for ann in annotations {
            if !index.ActiveCode.IsActive(ann) {
                continue
            }
            if !AnnotationIsIndependent(ann, typeParams, typeArgMap, enclosingScope, packageName, index, depth) {
                return false
            }
        }
        return true
    }

    private func AnnotationIsIndependent(
        annotation AnnotationSyntax,
        typeParams Dictionary[string, TypeParameterSyntax],
        typeArgMap Dictionary[string, LaterTypeShape]?,
        enclosingScope SyntaxNode?,
        packageName string,
        index LaterTypeIndex,
        depth int32
    ) bool {
        if depth < 0 || annotation.NameSegments.IsDefaultOrEmpty || annotation.NameSegments.Length < 2 {
            // Single-segment attribute names (`@Obsolete`, `@NotNullWhen`) resolve through ordinary
            // type lookup (`Name` then `NameAttribute`), where a later same-package source attribute
            // class hides the imported attribute (#6247).
            return false
        }
        if annotation.TypeArguments is {} typeArgs {
            for arg in typeArgs {
                if ResolveTypeClause(
                    arg,
                    typeParams,
                    typeArgMap,
                    enclosingScope,
                    packageName,
                    index,
                    depth - 1
                ).Kind != LaterTypeKind.Keyword {
                    return false
                }
            }
        }
        for arg in annotation.Arguments {
            if !IsPureConstantExpression(arg, index.ActiveCode) {
                return false
            }
        }
        let headName = annotation.NameSegments[0].ValueText
        let tailCount = annotation.NameSegments.Length - 1
        let directTail = ImmutableArray.CreateBuilder[string](tailCount)
        var directFull = headName
        for var i = 1; i < annotation.NameSegments.Length; i++ {
            let seg = annotation.NameSegments[i].ValueText
            directTail.Add(seg)
            directFull = directFull + "." + seg
        }
        if !IsQualifiedDottedNameUnhideable(
            annotation.SyntaxTree,
            headName,
            directTail.MoveToImmutable(),
            directFull,
            typeParams,
            enclosingScope,
            packageName,
            index,
            depth - 1
        ) {
            return false
        }
        let lastSeg = annotation.NameSegments[annotation.NameSegments.Length - 1].ValueText
        if !lastSeg.EndsWith("Attribute", StringComparison.Ordinal) {
            let suffixedTail = ImmutableArray.CreateBuilder[string](tailCount)
            for var i = 1; i < annotation.NameSegments.Length - 1; i++ {
                suffixedTail.Add(annotation.NameSegments[i].ValueText)
            }
            suffixedTail.Add(lastSeg + "Attribute")
            if !IsQualifiedDottedNameUnhideable(
                annotation.SyntaxTree,
                headName,
                suffixedTail.MoveToImmutable(),
                directFull + "Attribute",
                typeParams,
                enclosingScope,
                packageName,
                index,
                depth - 1
            ) {
                return false
            }
        }
        return true
    }

    internal func IsPureConstantExpression(expr ExpressionSyntax, activeCode ConditionalCompilationMap) bool {
        if !activeCode.IsActive(expr) {
            return true
        }
        if expr is LiteralExpressionSyntax {
            return true
        }
        if expr is ParenthesizedExpressionSyntax paren {
            return IsPureConstantExpression(paren.Expression, activeCode)
        }
        if expr is NamedArgumentExpressionSyntax named {
            return IsPureConstantExpression(named.Expression, activeCode)
        }
        if expr is UnaryExpressionSyntax unary {
            let kind = unary.OperatorToken.Kind
            if kind == SyntaxKind.PlusToken ||
                kind == SyntaxKind.MinusToken ||
                kind == SyntaxKind.BangToken ||
                kind == SyntaxKind.TildeToken {
                return IsPureConstantExpression(unary.Operand, activeCode)
            }
        }
        return false
    }

    private func TypeHasUnprovedMethodAnnotations(
        decl StructDeclarationSyntax,
        typeArgMap Dictionary[string, LaterTypeShape]?,
        context LaterTypeContext,
        depth int32,
        visited HashSet[object]
    ) bool {
        if depth < 0 {
            return true
        }
        if !visited.Add(decl) {
            return false
        }
        if context.Index.GetStructParts(decl) is not{} parts {
            return true
        }
        let declPkg = context.Index.GetPackageName(decl.SyntaxTree.Root)
        for part in parts {
            let partTypeParams = CollectInScopeTypeParameters(part.SyntaxTree, part)
            if !part.IsShared {
                for method in part.Methods {
                    if !context.ActiveCode.IsActive(method) || method.HasStaticModifier || method.IsExtension {
                        continue
                    }
                    if !AnnotationsAreIndependent(
                        method.Annotations,
                        partTypeParams,
                        typeArgMap,
                        part,
                        declPkg,
                        context.Index,
                        depth - 1
                    ) {
                        return true
                    }
                    for param in method.Parameters {
                        if !AnnotationsAreIndependent(
                            param.Annotations,
                            partTypeParams,
                            typeArgMap,
                            part,
                            declPkg,
                            context.Index,
                            depth - 1
                        ) {
                            return true
                        }
                    }
                }
            }
            let outerScope = part.SyntaxTree.GetParent(part)
            for baseClause in part.BaseTypeClauses {
                let baseShape = ResolveTypeClause(
                    baseClause,
                    partTypeParams,
                    typeArgMap,
                    outerScope,
                    declPkg,
                    context.Index,
                    depth - 1
                )
                if baseShape.Kind == LaterTypeKind.Keyword {
                    continue
                }
                if baseShape.Kind == LaterTypeKind.SourceStruct && baseShape.StructDecl is {} baseDecl {
                    if context.Index.GetStructParts(baseDecl) is {} baseParts {
                        for basePart in baseParts {
                            if IsIncompleteType(basePart, context.Cut) {
                                return true
                            }
                        }
                    }
                    if TypeHasUnprovedMethodAnnotations(baseDecl, baseShape.TypeArgMap, context, depth - 1, visited) {
                        return true
                    }
                    continue
                }
                return true
            }
        }
        return false
    }

    private func ResolveSimpleTypeName(
        id string,
        arity int32,
        typeArguments SeparatedSyntaxList[TypeClauseSyntax]?,
        typeParams Dictionary[string, TypeParameterSyntax],
        typeArgMap Dictionary[string, LaterTypeShape]?,
        enclosingType SyntaxNode?,
        packageName string,
        index LaterTypeIndex,
        depth int32
    ) LaterTypeShape {
        if depth < 0 {
            return LaterTypeShape.Dependent
        }
        // 1 & 2. Type parameters in scope resolve before keyword and source types (`Binder.LookupType`).
        // Owner-scoped substitution entries in `typeArgMap` override the formal when resolving a member
        // of a constructed generic type (including enclosing generic owners of a nested type, #6247).
        if typeParams.TryGetValue(id, out var tp) {
            if arity > 0 {
                return LaterTypeShape.Dependent
            }
            if typeArgMap != nil && LaterTypeIndex.TryGetTypeParameterKey(tp, out var tpKey) && typeArgMap.TryGetValue(
                tpKey,
                out var mapped
            ) {
                return mapped
            }
            return if IsTypeParameterIndependent(tp, index, depth - 1) {
                LaterTypeShape.Keyword
            } else {
                LaterTypeShape.Dependent
            }
        }
        // 3. Built-in keyword types cannot be hidden by any source declaration.
        if arity == 0 && IsKeywordTypeName(id) {
            return LaterTypeShape.Keyword
        }
        // 4. Same-package (or lexically enclosing/nested) source types cannot be hidden by a later type in
        // the same package. Verify declaration-level annotation effects before any shape shortcut (#6247).
        if TryLookupLexicalOrSamePackageType(enclosingType, packageName, id, arity, index) is {} sourceDecl {
            if sourceDecl is EnumDeclarationSyntax enumDecl {
                if !NominalDeclarationAnnotationsAreIndependent(enumDecl, typeArgMap, index, depth) {
                    return LaterTypeShape.Dependent
                }
                for member in enumDecl.Members {
                    if index.ActiveCode.IsActive(member) && member.HasPayload {
                        return LaterTypeShape.Dependent
                    }
                }
                return LaterTypeShape.Keyword
            }
            if sourceDecl is StructDeclarationSyntax structDecl {
                let argMap = BuildScopedTypeArgMap(
                    structDecl,
                    arity,
                    typeArguments,
                    typeParams,
                    typeArgMap,
                    enclosingType,
                    packageName,
                    index,
                    depth
                )
                if argMap == nil && (arity > 0 || HasEnclosingTypeParameters(structDecl)) {
                    return LaterTypeShape.Dependent
                }
                if !NominalDeclarationAnnotationsAreIndependent(structDecl, argMap, index, depth) {
                    return LaterTypeShape.Dependent
                }
                return LaterTypeShape.ForStruct(structDecl, argMap)
            }
        }
        return LaterTypeShape.Dependent
    }

    // Verifies declaration-scope annotations (e.g. `@Obsolete`) on a nominal source type declaration
    // (all active parts for structs/classes, or the single declaration for enums/interfaces/delegates)
    // before accepting any shape classification (#6247).
    private func NominalDeclarationAnnotationsAreIndependent(
        decl MemberSyntax,
        typeArgMap Dictionary[string, LaterTypeShape]?,
        index LaterTypeIndex,
        depth int32
    ) bool {
        if depth <= 0 {
            return false
        }
        if decl is StructDeclarationSyntax structDecl {
            if index.GetStructParts(structDecl) is not{} parts {
                return false
            }
            let declPkg = index.GetPackageName(structDecl.SyntaxTree.Root)
            for part in parts {
                let partTypeParams = CollectInScopeTypeParameters(part.SyntaxTree, part, index)
                let partOuterScope = part.SyntaxTree.GetParent(part)
                if !AnnotationsAreIndependent(
                    part.Annotations,
                    partTypeParams,
                    typeArgMap,
                    partOuterScope,
                    declPkg,
                    index,
                    depth - 1
                ) {
                    return false
                }
            }
            return true
        }
        let declPkg = index.GetPackageName(decl.SyntaxTree.Root)
        let declTypeParams = CollectInScopeTypeParameters(decl.SyntaxTree, decl, index)
        let declOuterScope = decl.SyntaxTree.GetParent(decl)
        return AnnotationsAreIndependent(
            decl.Annotations,
            declTypeParams,
            typeArgMap,
            declOuterScope,
            declPkg,
            index,
            depth - 1
        )
    }

    private func HasEnclosingTypeParameters(decl StructDeclarationSyntax) bool {
        let tree = decl.SyntaxTree
        var ancestor = tree.GetParent(decl)
        while ancestor is {} current {
            if current is StructDeclarationSyntax{TypeParameterList: {Parameters: {Count: > 0}}} ||
                current is InterfaceDeclarationSyntax{TypeParameterList: {Parameters: {Count: > 0}}} {
                return true
            }
            ancestor = tree.GetParent(current)
        }
        return false
    }

    // Builds an owner-scoped substitution map carrying both enclosing generic actuals (from
    // `typeArgMap` or the enclosing scope) and `structDecl`'s own explicit type arguments (#6247).
    private func BuildScopedTypeArgMap(
        structDecl StructDeclarationSyntax,
        arity int32,
        typeArguments SeparatedSyntaxList[TypeClauseSyntax]?,
        typeParams Dictionary[string, TypeParameterSyntax],
        typeArgMap Dictionary[string, LaterTypeShape]?,
        enclosingType SyntaxNode?,
        packageName string,
        index LaterTypeIndex,
        depth int32
    ) Dictionary[string, LaterTypeShape]? {
        var scopedMap Dictionary[string, LaterTypeShape]? = nil
        let declTree = structDecl.SyntaxTree
        var ancestor = declTree.GetParent(structDecl)
        while ancestor is {} current {
            let ancList TypeParameterListSyntax? = switch current {
                case s is StructDeclarationSyntax: s.TypeParameterList
                case i is InterfaceDeclarationSyntax: i.TypeParameterList
                default: default(TypeParameterListSyntax?)
            }
            if ancList != nil && ancList.Parameters.Count > 0 {
                if current is not MemberSyntax ancMember {
                    return nil
                }
                let ancPath = LaterTypeIndex.BuildNominalPath(ancMember)
                scopedMap ??= Dictionary[string, LaterTypeShape](StringComparer.Ordinal)
                for ancTp in ancList.Parameters {
                    let ancTpName = ancTp.Identifier.ValueText
                    if string.IsNullOrEmpty(ancTpName) {
                        return nil
                    }
                    let key = LaterTypeIndex.FormatTypeParameterKey(ancPath, ancTpName)
                    if typeArgMap != nil && typeArgMap.TryGetValue(key, out var existing) {
                        scopedMap[key] = existing
                    } else if IsSameOrEnclosingType(enclosingType, ancMember, index) {
                        scopedMap[key] = if IsTypeParameterIndependent(ancTp, index, depth - 1) {
                            LaterTypeShape.Keyword
                        } else {
                            LaterTypeShape.Dependent
                        }
                    } else {
                        // Enclosing generic container has no supplied actual substitution.
                        return nil
                    }
                }
            }
            ancestor = declTree.GetParent(current)
        }
        if arity > 0 {
            if typeArguments is not{} args ||
                structDecl.TypeParameterList is not{} tpList ||
                tpList.Parameters.Count != arity {
                return nil
            }
            let ownPath = LaterTypeIndex.BuildNominalPath(structDecl)
            scopedMap ??= Dictionary[string, LaterTypeShape](StringComparer.Ordinal)
            for var i = 0; i < arity; i++ {
                let tpName = tpList.Parameters[i].Identifier.ValueText
                let key = LaterTypeIndex.FormatTypeParameterKey(ownPath, tpName)
                scopedMap[key] = ResolveTypeClause(
                    args[i],
                    typeParams,
                    typeArgMap,
                    enclosingType,
                    packageName,
                    index,
                    depth - 1
                )
            }
        }
        return scopedMap
    }

    private func IsSameOrEnclosingType(enclosingType SyntaxNode?, target MemberSyntax, index LaterTypeIndex) bool {
        if enclosingType == nil {
            return false
        }
        let targetKey = index.GetNominalKey(target)
        let tree = enclosingType.SyntaxTree
        for var cursor SyntaxNode? = enclosingType; cursor != nil; cursor = tree.GetParent(cursor!!) {
            if cursor is MemberSyntax member && LaterTypeIndex.TryGetTypeNameAndArity(member, out _, out _) {
                let curKey = index.GetNominalKey(member)
                if string.Equals(curKey.Package, targetKey.Package, StringComparison.Ordinal) && string.Equals(
                    curKey.NominalPath,
                    targetKey.NominalPath,
                    StringComparison.Ordinal
                ) {
                    return true
                }
            }
        }
        return false
    }

    private func TryLookupLexicalOrSamePackageType(
        enclosingType SyntaxNode?,
        packageName string,
        name string,
        arity int32,
        index LaterTypeIndex
    ) MemberSyntax? {
        if enclosingType != nil {
            let tree = enclosingType.SyntaxTree
            for var ancestor SyntaxNode? = enclosingType; ancestor != nil; ancestor = tree.GetParent(ancestor!!) {
                if ancestor is InterfaceDeclarationSyntax ifaceAncestor {
                    if ifaceAncestor.IsPartial || IsOpen(ifaceAncestor) {
                        return nil
                    }
                    continue
                }
                if ancestor is not StructDeclarationSyntax enclosingStruct {
                    continue
                }
                if enclosingStruct.Identifier.ValueText == name &&
                    (enclosingStruct.TypeParameterList?.Parameters.Count ?? 0) == arity {
                    return enclosingStruct
                }
                if index.GetStructParts(enclosingStruct) is not{} parts {
                    return nil
                }
                var canShadow = false
                for part in parts {
                    if part.IsPartial || IsOpen(part) || part.HasBaseType {
                        canShadow = true
                    }
                    for nested in part.NestedTypes {
                        if !index.ActiveCode.IsActive(nested) {
                            continue
                        }
                        if LaterTypeIndex.TryGetTypeNameAndArity(nested, out var nestedName, out var nestedArity) &&
                            nestedName == name &&
                            nestedArity == arity {
                            return if nested is StructDeclarationSyntax || nested is EnumDeclarationSyntax {
                                nested
                            } else {
                                // A nested interface, delegate, or type alias hides outer/package homonyms.
                                default(MemberSyntax?)
                            }
                        }
                    }
                }
                // Do not fall through past an enclosing type that can add or inherit a nested homonym.
                if canShadow {
                    return nil
                }
            }
        }
        return index.TryLookupSamePackageType(packageName, name, arity)
    }

    private func EnclosingTypeMayDeclareOrShadowHead(
        enclosingType SyntaxNode?,
        headName string,
        index LaterTypeIndex
    ) bool {
        if enclosingType == nil {
            return false
        }
        let tree = enclosingType.SyntaxTree
        for var ancestor SyntaxNode? = enclosingType; ancestor != nil; ancestor = tree.GetParent(ancestor!!) {
            if ancestor is InterfaceDeclarationSyntax i {
                if i.IsPartial || IsOpen(i) {
                    return true
                }
                continue
            }
            if ancestor is not StructDeclarationSyntax s {
                continue
            }
            if s.Identifier.ValueText == headName {
                return true
            }
            if index.GetStructParts(s) is not{} parts {
                return true
            }
            for part in parts {
                if part.IsPartial || IsOpen(part) || part.HasBaseType {
                    return true
                }
                for nested in part.NestedTypes {
                    if index.ActiveCode.IsActive(nested) && LaterTypeIndex.TryGetTypeNameAndArity(
                        nested,
                        out var nestedName,
                        out _
                    ) &&
                        nestedName == headName {
                        return true
                    }
                }
            }
        }
        return false
    }

    // Resolves [`tp`](paramref)'s constraint in [`tp`](paramref)'s own declaration scope, never the
    // report's innermost scope (#6247).
    internal func IsTypeParameterIndependent(
        tp TypeParameterSyntax,
        index LaterTypeIndex,
        depth int32,
        visited HashSet[object]? = nil
    ) bool {
        if depth < 0 {
            return false
        }
        let seen = visited ?? HashSet[object](ReferenceEqualityComparer.Instance)
        if !seen.Add(tp) {
            return false
        }
        let tree = tp.SyntaxTree
        let owner = if tree.GetParent(tp) is {} tpList {
            tree.GetParent(tpList)
        } else {
            default(SyntaxNode?)
        }
        if owner == nil {
            return false
        }
        let declTypeParams = CollectInScopeTypeParameters(tree, owner)
        let declPkg = index.GetPackageName(tree.Root)
        let declEnclosing = if owner is StructDeclarationSyntax || owner is InterfaceDeclarationSyntax {
            owner
        } else {
            tree.GetParent(owner)
        }
        if tp.ConstraintType is {} constraintClause {
            return ResolveTypeClause(
                constraintClause,
                declTypeParams,
                nil,
                declEnclosing,
                declPkg,
                index,
                depth - 1
            ).Kind == LaterTypeKind.Keyword
        }
        if tp.Constraint == nil {
            return true
        }
        let constraintText = tp.Constraint.Text
        if (constraintText == "any" || constraintText == "comparable") && tp.ConstraintTypeArguments == nil {
            return true
        }
        if tp.ConstraintTypeArguments == nil && declTypeParams.TryGetValue(constraintText, out var otherTp) {
            return IsTypeParameterIndependent(otherTp, index, depth - 1, seen)
        }
        return false
    }

    internal func IsKeywordTypeName(name string) bool {
        switch name {
            case "bool",
            "uint8",
            "byte",
            "int8",
            "sbyte",
            "int16",
            "short",
            "uint16",
            "ushort",
            "int32",
            "int",
            "uint32",
            "uint",
            "int64",
            "long",
            "uint64",
            "ulong",
            "nint",
            "nuint",
            "float32",
            "float",
            "float64",
            "double",
            "decimal",
            "char",
            "string",
            "object",
            "void" {
                return true
            }
        }
        return false
    }

    internal func IsPlainKeywordTypeClause(clause TypeClauseSyntax) bool {
        if clause.TypeArguments != nil || clause.HasQualifier || clause.HasOuterSegmentTypeArguments {
            return false
        }
        for child in clause.GetChildren() {
            if child is SyntaxToken token {
                if token.Kind == SyntaxKind.IdentifierToken && !object.ReferenceEquals(
                    token,
                    clause.TupleElementNameToken
                ) &&
                    !IsKeywordTypeName(token.ValueText) {
                    return false
                }
            } else if child is TypeClauseSyntax nested {
                if !IsPlainKeywordTypeClause(nested) {
                    return false
                }
            } else {
                return false
            }
        }
        return true
    }

    private func IsMemberOfQualifier(node SyntaxNode) bool {
        if node.Parent is not AccessorExpressionSyntax accessor {
            return false
        }
        if object.ReferenceEquals(accessor.RightPart, node) {
            return true
        }
        return accessor.Parent is AccessorExpressionSyntax outer && object.ReferenceEquals(outer.RightPart, accessor)
    }

    /// Returns a value that tells whether a later declaration can change the type of
    /// [`variable`](paramref): the type is inferred from an expression whose type can change (#6179).
    /// @param variable A local or a global that a name refers to.
    /// @returns `true` when a reference to the variable has a type that can change.
    internal func IsProvisionalVariable(variable VariableSymbol) bool {
        if current.Value is not{} cut || variable is ParameterSymbol || variable.DeclaringSyntax is not{} declaration {
            return false
        }
        if declaration is VariableDeclarationSyntax typed && typed.TypeClause != nil {
            return false
        }
        let anyCall = variable is GlobalVariableSymbol && cut.LaterOverloadsPossible
        if !anyCall && !cut.HasProvisional {
            return false
        }
        let tree = declaration.SyntaxTree
        var statement SyntaxNode = declaration
        while statement is not StatementSyntax && tree.GetParent(statement) is {} parent {
            statement = parent
        }
        // A global can be read in another body, which can bind first or come from the body cache. Any call
        // in its declaration then counts (anyCall).
        return HeaderContainsProvisional(cut, statement, statement, false, anyCall, declaration.Span, nil)
    }

    // The declaration part of [`statement`](paramref): the nested statements of a compound statement (the
    // body of a `for` or an `if`) do not type its variables, but every part of an expression can, except
    // the body of a function literal.
    private func HeaderContainsProvisional(
        cut PrefixCut,
        statement SyntaxNode,
        node SyntaxNode,
        inExpression bool,
        anyCall bool,
        report TextSpan?,
        skipSubtree SyntaxNode?,
        excludeCallLambdas bool = false,
        fixedCallSpan TextSpan? = nil
    ) bool {
        if skipSubtree != nil && object.ReferenceEquals(node, skipSubtree) {
            return false
        }
        if node is NameOfExpressionSyntax {
            return false
        }
        if node is InterpolatedStringExpressionSyntax {
            if report is {} reportSpan {
                for child in node.GetChildren() {
                    if child is not SyntaxToken &&
                        child.Span.Start <= reportSpan.Start &&
                        reportSpan.End <= child.Span.End {
                        if HeaderContainsProvisional(
                            cut,
                            statement,
                            child,
                            true,
                            anyCall,
                            report,
                            skipSubtree,
                            excludeCallLambdas,
                            fixedCallSpan
                        ) {
                            return true
                        }
                    }
                }
            }
            return false
        }
        if cut.IsProvisional(node) || (anyCall && node is CallExpressionSyntax) {
            return true
        }
        for child in node.GetChildren() {
            if child is SyntaxToken {
                continue
            }
            if skipSubtree != nil && object.ReferenceEquals(child, skipSubtree) {
                continue
            }
            if !inExpression && child is StatementSyntax && !object.ReferenceEquals(child, statement) {
                continue
            }
            // A function literal declares its return type, so its body does not change its type.
            if child is FunctionLiteralExpressionSyntax {
                continue
            }
            if excludeCallLambdas &&
                child is ExpressionSyntax exprChild &&
                IsFixedSignatureArgument(cut, exprChild, fixedCallSpan) {
                continue
            }
            if excludeCallLambdas && child is LambdaExpressionSyntax lambdaChild {
                if lambdaChild.Body is BlockExpressionSyntax block {
                    if block.Expression is {} tail &&
                        HeaderContainsProvisional(
                        cut,
                        statement,
                        tail,
                        true,
                        anyCall,
                        report,
                        skipSubtree,
                        excludeCallLambdas,
                        fixedCallSpan
                    ) {
                        return true
                    }
                    let blockReturns = List[ReturnStatementSyntax]()
                    for stmt in block.Statements {
                        if stmt is ReturnStatementSyntax ret {
                            blockReturns.Add(ret)
                        } else {
                            CollectBlockReturnStatements(stmt, blockReturns)
                        }
                    }
                    for ret in blockReturns {
                        if HeaderContainsProvisional(
                            cut,
                            statement,
                            ret,
                            false,
                            anyCall,
                            report,
                            skipSubtree,
                            excludeCallLambdas,
                            fixedCallSpan
                        ) {
                            return true
                        }
                    }
                    continue
                }
                if lambdaChild.Body is BlockStatementSyntax {
                    continue
                }
            }
            if HeaderContainsProvisional(
                cut,
                statement,
                child,
                inExpression || child is ExpressionSyntax,
                anyCall,
                report,
                skipSubtree,
                excludeCallLambdas,
                fixedCallSpan
            ) {
                return true
            }
        }
        return false
    }

    private func CollectBlockReturnStatements(node SyntaxNode, returns List[ReturnStatementSyntax]) {
        for child in node.GetChildren() {
            if child is SyntaxToken ||
                child is LambdaExpressionSyntax ||
                child is FunctionLiteralExpressionSyntax ||
                child is NameOfExpressionSyntax {
                continue
            }
            if child is ReturnStatementSyntax ret {
                returns.Add(ret)
                continue
            }
            CollectBlockReturnStatements(child, returns)
        }
    }

    internal func IsBodyTypedByCandidate(value ExpressionSyntax) bool {
        var current = value
        while current is ParenthesizedExpressionSyntax || current is CheckedExpressionSyntax {
            if current is ParenthesizedExpressionSyntax parenthesized {
                current = parenthesized.Expression
            } else if current is CheckedExpressionSyntax checkedExpr {
                current = checkedExpr.Expression
            } else {
                break
            }
        }
        // A function literal always declares its parameter types and returns either its explicit type or void.
        if current is FunctionLiteralExpressionSyntax {
            return false
        }
        return IsTypedByCandidate(current)
    }

    /// Returns a value that tells whether the type of [`value`](paramref) comes from the parameter that
    /// it fills, so that a diagnostic inside it can depend on the candidate (ADR-0225 D6.5).
    /// @param value An argument expression.
    /// @returns `false` for an expression that has a type of its own.
    internal func IsTypedByCandidate(value ExpressionSyntax) bool {
        var current = value
        while current is ParenthesizedExpressionSyntax || current is CheckedExpressionSyntax {
            if current is ParenthesizedExpressionSyntax parenthesized {
                current = parenthesized.Expression
            } else if current is CheckedExpressionSyntax checkedExpr {
                current = checkedExpr.Expression
            } else {
                break
            }
        }
        if current is BinaryExpressionSyntax binary {
            return binary.OperatorToken.Kind == SyntaxKind.QuestionQuestionToken
        }
        if current is LiteralExpressionSyntax literal {
            return literal.LiteralToken.Kind == SyntaxKind.NilKeyword
        }
        return !(
            current is NameExpressionSyntax ||
                current is GenericNameExpressionSyntax ||
                current is AccessorExpressionSyntax ||
                current is CallExpressionSyntax ||
                current is UnaryExpressionSyntax ||
                current is InterpolatedStringExpressionSyntax ||
                current is TypeOfExpressionSyntax ||
                current is SizeOfExpressionSyntax ||
                current is NameOfExpressionSyntax ||
                current is IsExpressionSyntax ||
                current is AsExpressionSyntax ||
                current is ObjectCreationExpressionSyntax ||
                current is ArrayCreationExpressionSyntax ||
                current is AwaitExpressionSyntax ||
                current is IndexExpressionSyntax ||
                current is RefArgumentExpressionSyntax
        )
    }

    /// Returns a value that tells whether [`node`](paramref) is open at the cut: its last token is a
    /// closing token that the parser added at the cut.
    /// @param node A syntax node, or `null`.
    /// @returns `true` for an open node of a prefix tree. It is `false` for every node of a complete program.
    internal func IsOpen(node SyntaxNode?) bool {
        if node == nil || node.SyntaxTree.Prefix is not{} cut || node.Span.End != cut.Cut {
            return false
        }
        var current SyntaxNode = node
        while current is not SyntaxToken {
            let count = current.ChildCount
            if count == 0 {
                return false
            }
            current = current.GetChild(count - 1)
        }
        return cast[SyntaxToken](current).IsSealedAtCut
    }

    /// Returns a value that tells whether a type can still get members after the cut: it is open at the
    /// cut, one of its partial parts is open, or it is partial and nothing follows the cut.
    /// @param syntax A type declaration. For a partial type it is the node that merges the parts.
    /// @returns `true` when a later declaration can add a member to the type.
    internal func IsIncompleteType(syntax StructDeclarationSyntax) bool -> IsIncompleteType(syntax, current.Value)

    /// Returns a value that tells whether a type can still get members after [`cut`](paramref): it is
    /// open at the cut, one of its partial parts is open, or it is partial and nothing follows the cut.
    internal func IsIncompleteType(syntax StructDeclarationSyntax, cut PrefixCut?) bool {
        if IsOpen(syntax) {
            return true
        }
        if !syntax.IsPartial || cut == nil {
            return false
        }
        if cut.Remainder == PrefixRemainder.Nothing {
            return true
        }
        if cut.Tree is not{} tree {
            return false
        }
        for part in syntax.PartialPartLocations {
            if object.ReferenceEquals(part.Text, cut.Text) && IsOpen(TypeDeclarationAt(tree, part.Span.Start)) {
                return true
            }
        }
        return false
    }

    // The innermost type declaration of [`tree`](paramref) that contains [`position`](paramref).
    private func TypeDeclarationAt(tree SyntaxTree, position int32) StructDeclarationSyntax? {
        var found StructDeclarationSyntax? = nil
        var node SyntaxNode = tree.Root
        while true {
            if node is StructDeclarationSyntax declaration {
                found = declaration
            }
            var next SyntaxNode? = nil
            for child in node.GetChildren() {
                if child.Span.Start <= position && position < child.Span.End {
                    next = child
                    break
                }
            }
            if next == nil {
                return found
            }
            node = next
        }
        return found
    }

    /// Returns a value that tells whether [`node`](paramref) is the last construct before the cut: it
    /// ends at or before the cut and no later token of its parent starts before the cut. A clause of the
    /// construct (a `catch` after a `try` block) can still follow.
    /// @param node A syntax node, or `null`.
    /// @returns `true` for the last construct before the cut of a prefix tree.
    internal func IsLastBeforeCut(node SyntaxNode?) bool {
        if node == nil || node.SyntaxTree.Prefix is not{} cut || node.Span.End > cut.Cut {
            return false
        }
        var current SyntaxNode = node
        while node.SyntaxTree.GetParent(current) is {} parent {
            var after = false
            for sibling in parent.GetChildren() {
                if object.ReferenceEquals(sibling, current) {
                    after = true
                } else if after &&
                    sibling.Span.Start < cut.Cut &&
                    !(sibling is SyntaxToken token && token.IsSealedAtCut) {
                    return false
                }
            }
            if parent.Span.End > cut.Cut || IsOpen(parent) {
                return true
            }
            current = parent
        }
        return true
    }

    /// Returns a value that tells whether [`node`](paramref) ends at the last source token before the
    /// cut, with no later non-trivia token before the cut (#6452).
    /// @param node A syntax node, or `null`.
    /// @returns `true` when a continuation token such as `.` can follow [`node`](paramref) at the cut.
    internal func IsLastTokenBeforeCut(node SyntaxNode?) bool {
        if node == nil || node.SyntaxTree.Prefix is not{} cut {
            return false
        }
        return cut.LastToken.Length > 0 &&
            node.Span.Length > 0 &&
            node.Span.End == cut.LastToken.End &&
            IsLastBeforeCut(node)
    }

    /// Returns a value that tells whether [`node`](paramref) ends immediately before the last source
    /// token before the cut, that token ends directly at the cut (no trailing whitespace), and its text
    /// is a non-empty proper prefix of [`keyword`](paramref) (#6424).
    /// @param node A syntax node, or `null`.
    /// @param keyword The expected following keyword, for example `"else"`.
    /// @returns `true` when completing the split word at the cut supplies [`keyword`](paramref).
    internal func IsFollowedByPartialKeywordAtCut(node SyntaxNode?, keyword string) bool {
        if node == nil || node.SyntaxTree.Prefix is not{} cut {
            return false
        }
        let last = cut.LastToken
        if !cut.LastTokenIsWord ||
            last.End != cut.Cut ||
            last.Length == 0 ||
            last.Length >= keyword.Length ||
            cut.PreviousToken.Length == 0 ||
            cut.PreviousToken.End != node.Span.End {
            return false
        }
        return keyword.StartsWith(cut.Text.ToString(last), StringComparison.Ordinal)
    }

    /// Returns a value that tells whether [`node`](paramref) or one of its ancestors of kind
    /// [`kind`](paramref) is open at the cut.
    /// @param node A syntax node, or `null`.
    /// @param kind The kind of the ancestor.
    /// @returns `true` when the nearest node of that kind is open.
    internal func IsInOpen(node SyntaxNode?, kind SyntaxKind) bool {
        if node == nil || node.SyntaxTree.Prefix == nil {
            return false
        }
        var current SyntaxNode? = node
        while current != nil {
            if current.Kind == kind {
                return IsOpen(current)
            }
            current = node.SyntaxTree.GetParent(current)
        }
        return false
    }

    /// Returns a value that tells whether [`token`](paramref) closes a construct that is open at the cut.
    /// @param token A closing token, or `null`.
    /// @returns `true` for a token that the parser added at the cut.
    internal func IsSealed(token SyntaxToken?) bool -> token != nil && token.IsSealedAtCut
}

/// The proven independence shape of a type clause or expression under `later-type` (#6247).
internal enum LaterTypeKind {
    /// May depend on a type that a later source declaration can hide.
    Dependent,
    /// Built-in keyword type, unconstrained/independent type parameter, or unhideable imported type.
    Keyword,
    /// Same-package source struct or class whose members are verified on demand.
    SourceStruct
}

/// Carries a proven (cref:LaterTypeKind) together with a source struct declaration and type-argument
/// map when (cref:Kind) is (cref:LaterTypeKind.SourceStruct) (#6247).
internal sealed class LaterTypeShape {
    internal init(
        kind LaterTypeKind,
        structDecl StructDeclarationSyntax?,
        typeArgMap Dictionary[string, LaterTypeShape]?
    ) {
        Kind = kind
        StructDecl = structDecl
        TypeArgMap = typeArgMap
    }

    internal prop Kind LaterTypeKind {
        get;
    }

    internal prop StructDecl StructDeclarationSyntax? {
        get;
    }

    internal prop TypeArgMap Dictionary[string, LaterTypeShape]? {
        get;
    }

    shared {
        internal let Dependent LaterTypeShape = LaterTypeShape(LaterTypeKind.Dependent, nil, nil)
        internal let Keyword LaterTypeShape = LaterTypeShape(LaterTypeKind.Keyword, nil, nil)

        internal func ForStruct(
            decl StructDeclarationSyntax,
            typeArgMap Dictionary[string, LaterTypeShape]? = nil
        ) LaterTypeShape -> LaterTypeShape(LaterTypeKind.SourceStruct, decl, typeArgMap)
    }
}

/// Per-report context passed through the `later-type` independence walk (#6247).
internal sealed class LaterTypeContext {
    private var enclosingThisShape LaterTypeShape?

    internal init(
        cut PrefixCut,
        tree SyntaxTree,
        bodyRoot SyntaxNode,
        function FunctionDeclarationSyntax?,
        enclosingType SyntaxNode?,
        enclosingThisType StructDeclarationSyntax?,
        packageName string,
        typeParameters Dictionary[string, TypeParameterSyntax],
        index LaterTypeIndex,
        activeCode ConditionalCompilationMap
    ) {
        Cut = cut
        Tree = tree
        BodyRoot = bodyRoot
        Function = function
        EnclosingType = enclosingType
        EnclosingThisType = enclosingThisType
        PackageName = packageName
        TypeParameters = typeParameters
        Index = index
        ActiveCode = activeCode
    }

    internal prop Cut PrefixCut {
        get;
    }

    internal prop Tree SyntaxTree {
        get;
    }

    internal prop BodyRoot SyntaxNode {
        get;
    }

    internal prop Function FunctionDeclarationSyntax? {
        get;
    }

    internal prop EnclosingType SyntaxNode? {
        get;
    }

    internal prop EnclosingThisType StructDeclarationSyntax? {
        get;
    }

    internal prop PackageName string {
        get;
    }

    internal prop TypeParameters Dictionary[string, TypeParameterSyntax] {
        get;
    }

    internal prop Index LaterTypeIndex {
        get;
    }

    internal prop ActiveCode ConditionalCompilationMap {
        get;
    }

    internal func GetEnclosingThisShape(depth int32) LaterTypeShape {
        if EnclosingThisType is not{} thisDecl {
            return LaterTypeShape.Dependent
        }
        if enclosingThisShape is {} cached {
            return cached
        }
        var argMap Dictionary[string, LaterTypeShape]? = nil
        let declTree = thisDecl.SyntaxTree
        for var cursor SyntaxNode? = thisDecl; cursor != nil; cursor = declTree.GetParent(cursor!!) {
            let tpList TypeParameterListSyntax? = switch cursor {
                case s is StructDeclarationSyntax: s.TypeParameterList
                case i is InterfaceDeclarationSyntax: i.TypeParameterList
                default: default(TypeParameterListSyntax?)
            }
            if tpList != nil && tpList.Parameters.Count > 0 && cursor is MemberSyntax ownerMember {
                let ownerPath = LaterTypeIndex.BuildNominalPath(ownerMember)
                argMap ??= Dictionary[string, LaterTypeShape](StringComparer.Ordinal)
                for tp in tpList.Parameters {
                    let tpName = tp.Identifier.ValueText
                    if !string.IsNullOrEmpty(tpName) {
                        let key = LaterTypeIndex.FormatTypeParameterKey(ownerPath, tpName)
                        argMap[key] = if PrefixBindingContext.IsTypeParameterIndependent(tp, Index, depth) {
                            LaterTypeShape.Keyword
                        } else {
                            LaterTypeShape.Dependent
                        }
                    }
                }
            }
        }
        let shape = LaterTypeShape.ForStruct(thisDecl, argMap)
        enclosingThisShape = shape
        return shape
    }
}

/// Compilation-level syntax index built solely from the active trees of a prefix bind (#6247).
internal sealed class LaterTypeIndex {
    private let typesByNominalKey Dictionary[(Package string, NominalPath string), List[MemberSyntax]]
    private let globalsByTree Dictionary[SyntaxTree, HashSet[string]]
    private let importAliasesByTree Dictionary[SyntaxTree, HashSet[string]]
    private let importTargetsByTree Dictionary[SyntaxTree, List[string]]

    private init(
        receiverFunctionNames HashSet[string],
        unsafeOperatorNames HashSet[string],
        allOperatorNames HashSet[string],
        typesByNominalKey Dictionary[(Package string, NominalPath string), List[MemberSyntax]],
        qualifiedSourceTypeNames HashSet[string],
        globalsByTree Dictionary[SyntaxTree, HashSet[string]],
        importAliasesByTree Dictionary[SyntaxTree, HashSet[string]],
        importTargetsByTree Dictionary[SyntaxTree, List[string]],
        activeCode ConditionalCompilationMap,
        defaultPackageName string
    ) {
        ReceiverFunctionNames = receiverFunctionNames
        UnsafeOperatorNames = unsafeOperatorNames
        AllOperatorNames = allOperatorNames
        this.typesByNominalKey = typesByNominalKey
        QualifiedSourceTypeNames = qualifiedSourceTypeNames
        this.globalsByTree = globalsByTree
        this.importAliasesByTree = importAliasesByTree
        this.importTargetsByTree = importTargetsByTree
        ActiveCode = activeCode
        DefaultPackageName = defaultPackageName
    }

    internal func HasImportAlias(tree SyntaxTree, name string) bool -> importAliasesByTree.TryGetValue(
        tree,
        out var aliases
    ) &&
        aliases.Contains(name)

    // Whether the written dotted name, any sub-package prefix under `packageName`, or any import-prefixed
    // expansion matches an active source type prefix or falls under the prefix tree's package namespace (#6247).
    internal func DottedNameCanResolveInPackageOrSource(
        tree SyntaxTree,
        packageName string,
        headName string,
        tailSegments ImmutableArray[string]
    ) bool {
        if MatchesAnySourceTypePrefix(headName, tailSegments, includeFirstPrefix: true) {
            return true
        }
        if !string.IsNullOrEmpty(packageName) &&
            MatchesAnySourceTypePrefix(packageName + "." + headName, tailSegments, includeFirstPrefix: false) {
            return true
        }
        if PackageMatchesDottedNamespace(packageName, headName, tailSegments) {
            return true
        }
        if importTargetsByTree.TryGetValue(tree, out var targets) {
            for target in targets {
                let expandedHead = target + "." + headName
                if MatchesAnySourceTypePrefix(expandedHead, tailSegments, includeFirstPrefix: true) {
                    return true
                }
                if PackageMatchesDottedNamespace(packageName, expandedHead, tailSegments) {
                    return true
                }
            }
        }
        return false
    }

    private func MatchesAnySourceTypePrefix(
        firstPrefix string,
        tailSegments ImmutableArray[string],
        includeFirstPrefix bool
    ) bool {
        var prefix = firstPrefix
        if includeFirstPrefix && QualifiedSourceTypeNames.Contains(prefix) {
            return true
        }
        for seg in tailSegments {
            prefix = prefix + "." + seg
            if QualifiedSourceTypeNames.Contains(prefix) {
                return true
            }
        }
        return false
    }

    private func PackageMatchesDottedNamespace(
        packageName string,
        firstPrefix string,
        tailSegments ImmutableArray[string]
    ) bool {
        if string.IsNullOrEmpty(packageName) {
            return false
        }
        var prefix = firstPrefix
        if string.Equals(packageName, prefix, StringComparison.Ordinal) {
            return true
        }
        for var i = 0; i < tailSegments.Length - 1; i++ {
            prefix = prefix + "." + tailSegments[i]
            if string.Equals(packageName, prefix, StringComparison.Ordinal) {
                return true
            }
        }
        return false
    }

    internal prop ActiveCode ConditionalCompilationMap {
        get;
    }

    internal prop DefaultPackageName string {
        get;
    }

    internal func GetPackageName(root CompilationUnitSyntax) string -> GetPackageName(
        root,
        ActiveCode,
        DefaultPackageName
    )

    internal prop ReceiverFunctionNames HashSet[string] {
        get;
    }

    internal prop UnsafeOperatorNames HashSet[string] {
        get;
    }

    internal prop AllOperatorNames HashSet[string] {
        get;
    }

    internal prop QualifiedSourceTypeNames HashSet[string] {
        get;
    }

    internal func GetNominalKey(decl MemberSyntax)(Package string, NominalPath string) {
        let pkg = GetPackageName(decl.SyntaxTree.Root)
        return (pkg, BuildNominalPath(decl))
    }

    internal func SameNominalStruct(left StructDeclarationSyntax?, right StructDeclarationSyntax?) bool {
        if left == nil || right == nil {
            return false
        }
        if object.ReferenceEquals(left, right) {
            return true
        }
        let leftKey = GetNominalKey(left)
        let rightKey = GetNominalKey(right)
        return string.Equals(leftKey.Package, rightKey.Package, StringComparison.Ordinal) && string.Equals(
            leftKey.NominalPath,
            rightKey.NominalPath,
            StringComparison.Ordinal
        )
    }

    /// Canonical shape equality including nominal container identity and every generic type-argument
    /// shape (#6247). Never treats `Dependent` or differing type-argument maps as equivalent.
    internal func SameShape(left LaterTypeShape, right LaterTypeShape, depth int32 = 4) bool {
        if depth < 0 || left.Kind == LaterTypeKind.Dependent || left.Kind != right.Kind {
            return false
        }
        if left.Kind == LaterTypeKind.Keyword {
            return true
        }
        if !SameNominalStruct(left.StructDecl, right.StructDecl) {
            return false
        }
        let leftCount = left.TypeArgMap?.Count ?? 0
        let rightCount = right.TypeArgMap?.Count ?? 0
        if leftCount != rightCount {
            return false
        }
        if leftCount == 0 {
            return true
        }
        if left.TypeArgMap is not{} leftMap || right.TypeArgMap is not{} rightMap {
            return false
        }
        for entry in leftMap {
            if !rightMap.TryGetValue(entry.Key, out var rightArg) || !SameShape(entry.Value, rightArg, depth - 1) {
                return false
            }
        }
        return true
    }

    internal func TryLookupSamePackageType(packageName string, name string, arity int32) MemberSyntax? {
        let key = (packageName, FormatSegment(name, arity))
        if !typesByNominalKey.TryGetValue(key, out var decls) || decls.Count == 0 {
            return nil
        }
        if decls.Count > 1 && !AllPartsArePartial(decls) {
            return nil
        }
        return decls[0]
    }

    /// Returns all active parts matching the full nominal container identity of [`decl`](paramref), or
    /// `null` when non-partial duplicates exist for that exact nominal identity (#6247).
    internal func GetStructParts(decl StructDeclarationSyntax) List[StructDeclarationSyntax]? {
        let key = GetNominalKey(decl)
        let result = List[StructDeclarationSyntax]()
        if typesByNominalKey.TryGetValue(key, out var decls) {
            for entry in decls {
                if entry is StructDeclarationSyntax part {
                    result.Add(part)
                } else {
                    // Nominal collision with a non-struct declaration at the same container and arity.
                    return nil
                }
            }
        }
        if result.Count == 0 {
            result.Add(decl)
            return result
        }
        if result.Count > 1 {
            for part in result {
                if !part.IsPartial {
                    return nil
                }
            }
        }
        return result
    }

    private func AllPartsArePartial(decls List[MemberSyntax]) bool {
        for decl in decls {
            let isPartial = switch decl {
                case s is StructDeclarationSyntax: s.IsPartial
                case i is InterfaceDeclarationSyntax: i.IsPartial
                default: false
            }
            if !isPartial {
                return false
            }
        }
        return true
    }

    internal func OtherTreeDeclaresGlobal(tree SyntaxTree, name string) bool {
        for entry in globalsByTree {
            if !object.ReferenceEquals(entry.Key, tree) && entry.Value.Contains(name) {
                return true
            }
        }
        return false
    }

    internal func AnyTreeDeclaresGlobal(name string) bool {
        for entry in globalsByTree {
            if entry.Value.Contains(name) {
                return true
            }
        }
        return false
    }

    // Whether [`headName`](paramref) in [`packageName`](paramref) is already declared as a single,
    // closed, non-partial top-level class, struct, interface, or enum whose nested types do not match
    // [`tailSegments`](paramref), so a later `class Head { ... }` is rejected as duplicate GS0102 (#6247).
    internal func IsQualifiedHeadBlockedInPackage(
        packageName string,
        headName string,
        tailSegments ImmutableArray[string]
    ) bool {
        if !typesByNominalKey.TryGetValue((packageName, FormatSegment(headName, 0)), out var decls) ||
            decls.Count != 1 {
            return false
        }
        let decl = decls[0]
        if decl is EnumDeclarationSyntax {
            return true
        }
        if decl is InterfaceDeclarationSyntax ifaceDecl {
            return !ifaceDecl.IsPartial && !PrefixBindingContext.IsOpen(ifaceDecl) &&
                ifaceDecl.BaseTypeClauses.Count == 0
        }
        if decl is StructDeclarationSyntax structDecl {
            if structDecl.IsPartial || PrefixBindingContext.IsOpen(structDecl) || structDecl.HasBaseType {
                return false
            }
            return !MatchesNestedTypeChain(structDecl, tailSegments, 0)
        }
        return false
    }

    private func MatchesNestedTypeChain(
        container StructDeclarationSyntax,
        tailSegments ImmutableArray[string],
        index int32
    ) bool {
        if index >= tailSegments.Length {
            return true
        }
        // Any base type on a chain segment can supply inherited nested types (#6247).
        if container.HasBaseType {
            return true
        }
        let segment = tailSegments[index]
        for nested in container.NestedTypes {
            if !ActiveCode.IsActive(nested) {
                continue
            }
            if nested is StructDeclarationSyntax nestedStruct && nestedStruct.Identifier.ValueText == segment {
                if index == tailSegments.Length - 1 {
                    return true
                }
                if nestedStruct.IsPartial || PrefixBindingContext.IsOpen(nestedStruct) || nestedStruct.HasBaseType {
                    return true
                }
                if MatchesNestedTypeChain(nestedStruct, tailSegments, index + 1) {
                    return true
                }
            } else if index == tailSegments.Length - 1 {
                if (nested is EnumDeclarationSyntax e && e.Identifier.ValueText == segment) ||
                    (nested is InterfaceDeclarationSyntax i && i.Identifier.ValueText == segment) ||
                    (nested is DelegateDeclarationSyntax d && d.Identifier.ValueText == segment) ||
                    (nested is TypeAliasDeclarationSyntax a && a.Identifier.ValueText == segment) {
                    return true
                }
            }
        }
        return false
    }

    shared {
        internal func FormatSegment(name string, arity int32) string -> name + "`" + arity.ToString()

        internal func FormatTypeParameterKey(ownerNominalPath string, tpName string) string -> ownerNominalPath +
            "::" +
            tpName

        internal func TryGetTypeParameterKey(tp TypeParameterSyntax, out key string) bool {
            key = string.Empty
            let tpName = tp.Identifier.ValueText
            if string.IsNullOrEmpty(tpName) {
                return false
            }
            let tree = tp.SyntaxTree
            if tree.GetParent(tp) is {} tpList && tree.GetParent(tpList) is MemberSyntax owner &&
                TryGetTypeNameAndArity(owner, out _, out _) {
                key = FormatTypeParameterKey(BuildNominalPath(owner), tpName)
                return true
            }
            return false
        }

        internal func TryGetTypeNameAndArity(member MemberSyntax, out name string, out arity int32) bool {
            name = string.Empty
            arity = 0
            switch member {
                case s is StructDeclarationSyntax {
                    name = s.Identifier.ValueText
                    arity = s.TypeParameterList?.Parameters.Count ?? 0
                }
                case i is InterfaceDeclarationSyntax {
                    name = i.Identifier.ValueText
                    arity = i.TypeParameterList?.Parameters.Count ?? 0
                }
                case e is EnumDeclarationSyntax {
                    name = e.Identifier.ValueText
                }
                case d is DelegateDeclarationSyntax {
                    name = d.Identifier.ValueText
                    arity = d.TypeParameterList?.Parameters.Count ?? 0
                }
                case a is TypeAliasDeclarationSyntax {
                    name = a.Identifier.ValueText
                }
                default {
                    return false
                }
            }
            return !string.IsNullOrEmpty(name)
        }

        internal func BuildNominalPath(decl MemberSyntax) string {
            let segments = List[string]()
            let tree = decl.SyntaxTree
            for var cursor SyntaxNode? = decl; cursor != nil; cursor = tree.GetParent(cursor!!) {
                if cursor is MemberSyntax member && TryGetTypeNameAndArity(member, out var name, out var arity) {
                    segments.Add(FormatSegment(name, arity))
                }
            }
            segments.Reverse()
            return string.Join("+", segments)
        }

        internal func GetPackageName(
            root CompilationUnitSyntax,
            activeCode ConditionalCompilationMap,
            defaultPackageName string
        ) string {
            for member in root.Members {
                if member is PackageSyntax pkg && activeCode.IsActive(pkg) {
                    if pkg.Identifiers.Length == 0 {
                        return defaultPackageName
                    }
                    let parts = [pkg.Identifiers.Length]string
                    for var i = 0; i < pkg.Identifiers.Length; i++ {
                        parts[i] = pkg.Identifiers[i].ValueText
                    }
                    return string.Join(".", parts)
                }
            }
            return defaultPackageName
        }

        internal func Build(
            trees List[SyntaxTree],
            activeCode ConditionalCompilationMap,
            defaultPackageName string? = nil
        ) LaterTypeIndex {
            let effectiveDefaultPackage = defaultPackageName ?? "Default"
            let receiverNames = HashSet[string](StringComparer.Ordinal)
            let unsafeOperators = HashSet[string](StringComparer.Ordinal)
            let allOperators = HashSet[string](StringComparer.Ordinal)
            let typesByNominalKey = Dictionary[(Package string, NominalPath string), List[MemberSyntax]]()
            let qualifiedNames = HashSet[string](StringComparer.Ordinal)
            let globalsByTree = Dictionary[SyntaxTree, HashSet[string]](ReferenceEqualityComparer.Instance)
            let importAliasesByTree = Dictionary[SyntaxTree, HashSet[string]](ReferenceEqualityComparer.Instance)
            let importTargetsByTree = Dictionary[SyntaxTree, List[string]](ReferenceEqualityComparer.Instance)

            for tree in trees {
                let pkg = GetPackageName(tree.Root, activeCode, effectiveDefaultPackage)
                let treeGlobals = HashSet[string](StringComparer.Ordinal)
                let treeAliases = HashSet[string](StringComparer.Ordinal)
                let treeTargets = List[string]()
                globalsByTree[tree] = treeGlobals
                importAliasesByTree[tree] = treeAliases
                importTargetsByTree[tree] = treeTargets
                for member in tree.Root.Members {
                    if !activeCode.IsActive(member) {
                        continue
                    }
                    if member is ImportSyntax importDecl {
                        if importDecl.AliasIdentifier is {} alias && !alias.IsMissing {
                            treeAliases.Add(alias.ValueText)
                        } else if importDecl.Identifiers.Length > 0 {
                            let segs = [importDecl.Identifiers.Length]string
                            for var i = 0; i < importDecl.Identifiers.Length; i++ {
                                segs[i] = importDecl.Identifiers[i].ValueText
                            }
                            treeTargets.Add(string.Join(".", segs))
                        }
                    } else if member is GlobalStatementSyntax globalStmt {
                        PrefixBindingContext.CollectStatementDeclaredBindingNames(
                            globalStmt.Statement,
                            treeGlobals,
                            activeCode
                        )
                    }
                    RecordTypeHierarchy(
                        member,
                        pkg,
                        nominalPrefix: string.Empty,
                        qualifiedPrefix: pkg,
                        typesByNominalKey,
                        qualifiedNames,
                        activeCode
                    )
                }
                CollectFunctionsAndOperators(tree.Root, receiverNames, unsafeOperators, allOperators, activeCode)
            }
            return LaterTypeIndex(
                receiverNames,
                unsafeOperators,
                allOperators,
                typesByNominalKey,
                qualifiedNames,
                globalsByTree,
                importAliasesByTree,
                importTargetsByTree,
                activeCode,
                effectiveDefaultPackage
            )
        }

        private func RecordTypeHierarchy(
            member MemberSyntax,
            packageName string,
            nominalPrefix string,
            qualifiedPrefix string,
            typesByNominalKey Dictionary[(Package string, NominalPath string), List[MemberSyntax]],
            qualifiedNames HashSet[string],
            activeCode ConditionalCompilationMap
        ) {
            if !TryGetTypeNameAndArity(member, out var name, out var arity) {
                return
            }
            let segment = FormatSegment(name, arity)
            let nominalPath = if string.IsNullOrEmpty(nominalPrefix) {
                segment
            } else {
                nominalPrefix + "+" + segment
            }
            let key = (packageName, nominalPath)
            if !typesByNominalKey.TryGetValue(key, out var list) {
                list = List[MemberSyntax]()
                typesByNominalKey[key] = list
            }
            list.Add(member)
            let fullName = if string.IsNullOrEmpty(qualifiedPrefix) {
                name
            } else {
                qualifiedPrefix + "." + name
            }
            qualifiedNames.Add(fullName)
            if member is StructDeclarationSyntax structDecl {
                for nested in structDecl.NestedTypes {
                    if !activeCode.IsActive(nested) {
                        continue
                    }
                    RecordTypeHierarchy(
                        nested,
                        packageName,
                        nominalPath,
                        fullName,
                        typesByNominalKey,
                        qualifiedNames,
                        activeCode
                    )
                }
            }
        }

        private func CollectFunctionsAndOperators(
            node SyntaxNode,
            receiverNames HashSet[string],
            unsafeOperators HashSet[string],
            allOperators HashSet[string],
            activeCode ConditionalCompilationMap
        ) {
            if !activeCode.IsActive(node) {
                return
            }
            if node is FunctionDeclarationSyntax function {
                let id = function.Identifier.ValueText
                if function.IsExtension {
                    receiverNames.Add(id)
                }
                if id.StartsWith("op_", StringComparison.Ordinal) {
                    allOperators.Add(id)
                    if !OperatorSignatureIsPlainKeywords(function, activeCode) {
                        unsafeOperators.Add(id)
                    }
                }
            }
            for child in node.GetChildren() {
                if child is not SyntaxToken {
                    CollectFunctionsAndOperators(child, receiverNames, unsafeOperators, allOperators, activeCode)
                }
            }
        }

        private func OperatorSignatureIsPlainKeywords(
            function FunctionDeclarationSyntax,
            activeCode ConditionalCompilationMap
        ) bool {
            if function.IsGeneric {
                return false
            }
            if HasActiveAnnotation(function.Annotations, activeCode) {
                return false
            }
            if function.Receiver is {} recv {
                if HasActiveAnnotation(recv.Annotations, activeCode) ||
                    recv.Type is not{} recvType ||
                    !PrefixBindingContext.IsPlainKeywordTypeClause(recvType) {
                    return false
                }
            }
            if function.Type is {} retType {
                if !PrefixBindingContext.IsPlainKeywordTypeClause(retType) {
                    return false
                }
            } else if PrefixBindingContext.HasInferredAnonymousReturn(function.Body) {
                return false
            }
            for param in function.Parameters {
                if HasActiveAnnotation(param.Annotations, activeCode) ||
                    param.Type is not{} paramType ||
                    !PrefixBindingContext.IsPlainKeywordTypeClause(paramType) ||
                    (
                    param.DefaultValue is {} defaultValue && !PrefixBindingContext.IsPureConstantExpression(
                        defaultValue,
                        activeCode
                    )
                ) {
                    return false
                }
            }
            return true
        }

        private func HasActiveAnnotation(
            annotations ImmutableArray[AnnotationSyntax],
            activeCode ConditionalCompilationMap
        ) bool {
            if annotations.IsDefaultOrEmpty {
                return false
            }
            for ann in annotations {
                if activeCode.IsActive(ann) {
                    return true
                }
            }
            return false
        }
    }
}
