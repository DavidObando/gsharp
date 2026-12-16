// <copyright file="SyntaxTree.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Syntax

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Threading

/// Represents the language's syntax tree.
open class SyntaxTree {
    private var documentationTable Dictionary[SyntaxNode, string]?
    private var parents Dictionary[SyntaxNode, SyntaxNode]?
    private var root CompilationUnitSyntax?
    private var mayContainAnonymousClasses bool
    private var mayContainCheckedExpressions bool
    private var mayContainNullCoalescingAssignments bool
    private var mayContainScopedDeclarations bool

    private init(text SourceText) {
        Text = text
        Diagnostics = ImmutableArray[Diagnostic].Empty
        DocumentationTokens = ImmutableArray[SyntaxToken].Empty
    }

    /// Gets the source text.
    prop Text SourceText {
        get;
    }

    /// Gets the diagnostics.
    prop Diagnostics ImmutableArray[Diagnostic] {
        get;
        private set;
    }

    /// Gets the compilation unit root.
    prop Root CompilationUnitSyntax -> Invariant.Required(
        root,
        "a syntax tree publishes its root before returning to callers",
        expression: "root"
    )

    /// Gets the facts of the cut for a prefix tree, or `null` for every other tree (ADR-0225).
    internal prop Prefix PrefixCut? {
        get;
        private set;
    }

    /// Gets the documentation comment tokens collected during lexing (ADR-0057 §7).
    internal prop DocumentationTokens ImmutableArray[SyntaxToken] {
        get;
        private set;
    }

    // Speculative parsing can retain a positive summary for a discarded node.
    // Every anonymous-expression constructor records against its tree, including interpolation subparsers (issue #5055).
    internal prop MayContainAnonymousClasses bool -> mayContainAnonymousClasses

    internal func RecordAnonymousClassExpression() -> mayContainAnonymousClasses = true

    internal prop MayContainCheckedExpressions bool -> mayContainCheckedExpressions

    internal func RecordCheckedExpression() -> mayContainCheckedExpressions = true

    internal prop MayContainNullCoalescingAssignments bool -> mayContainNullCoalescingAssignments

    internal func RecordNullCoalescingAssignment() -> mayContainNullCoalescingAssignments = true

    internal prop MayContainScopedDeclarations bool -> mayContainScopedDeclarations

    internal func RecordScopedDeclaration() -> mayContainScopedDeclarations = true

    /// Returns the parent of [`node`](paramref) within this tree, or
    /// `null` for the root (ADR-0169: backs
    /// (cref:SyntaxNode.Parent)). The parent index is built lazily on
    /// first use with one (cref:SyntaxNode.GetChildren) walk and cached
    /// for the tree's lifetime; trees are immutable, so it never invalidates.
    /// @param node A node belonging to this tree.
    /// @returns The parent node, or null for the root.
    private var parentLookupCount int32

    func GetParent(node SyntaxNode) SyntaxNode? {
        var index = Volatile.Read(&parents)
        if index != nil {
            return if index.TryGetValue(node, out var parent) {
                parent
            } else {
                default(SyntaxNode?)
            }
        }
        if object.ReferenceEquals(node, Root) {
            return nil
        }
        // Avoid allocating a full parent dictionary for trees queried only a handful of times
        // (e.g. prefix-bind GetOpenConstruct on a large file, #6426).
        if Interlocked.Increment(&parentLookupCount) <= 16 {
            if FindParentBySpan(Root, node, node.Span) is {} found {
                return found
            }
        }
        let built = BuildParentIndex()
        index = Interlocked.CompareExchange(&parents, built, nil) ?? built
        return if index.TryGetValue(node, out var parent) {
            parent
        } else {
            default(SyntaxNode?)
        }
    }

    private const MaxFindParentRecursionDepth = 64

    private func FindParentBySpan(root SyntaxNode, target SyntaxNode, targetSpan TextSpan) SyntaxNode? ->
    FindParentBySpanRecursive(root, target, targetSpan, 0)

    private func FindParentBySpanRecursive(
        current SyntaxNode,
        target SyntaxNode,
        targetSpan TextSpan,
        depth int32
    ) SyntaxNode? {
        if depth >= MaxFindParentRecursionDepth {
            return FindParentBySpanIterative(current, target, targetSpan)
        }
        let count = current.ChildCount
        for var i = 0; i < count; i++ {
            let child = current.GetChild(i)
            if object.ReferenceEquals(child, target) {
                return current
            }
            if child is SyntaxToken {
                continue
            }
            let childSpan = child.Span
            if childSpan.Start <= targetSpan.Start && targetSpan.End <= childSpan.End {
                if FindParentBySpanRecursive(child, target, targetSpan, depth + 1) is {} found {
                    return found
                }
            }
        }
        return nil
    }

    private func FindParentBySpanIterative(root SyntaxNode, target SyntaxNode, targetSpan TextSpan) SyntaxNode? {
        let pending = Stack[SyntaxNode]()
        pending.Push(root)
        while pending.Count > 0 {
            let current = pending.Pop()
            let count = current.ChildCount
            for var i = count - 1; i >= 0; i-- {
                let child = current.GetChild(i)
                if object.ReferenceEquals(child, target) {
                    return current
                }
                if child is SyntaxToken {
                    continue
                }
                let childSpan = child.Span
                if childSpan.Start <= targetSpan.Start && targetSpan.End <= childSpan.End {
                    pending.Push(child)
                }
            }
        }
        return nil
    }

    /// Gets the attached documentation text for a declaration node, or `null`
    /// when no documentation block is associated (ADR-0057 §7).
    /// @param node The declaration syntax node.
    /// @returns The joined documentation block text, or `null`.
    internal func GetDocumentation(node SyntaxNode) string? {
        var table = Volatile.Read(&documentationTable)
        if table == nil {
            let built = DocumentationAttacher.Attach(this)
            table = Interlocked.CompareExchange(&documentationTable, built, nil) ?? built
        }
        return if table.TryGetValue(node, out var doc) {
            doc
        } else {
            default(string?)
        }
    }

    private func SetParseResult(
        root CompilationUnitSyntax,
        diagnostics ImmutableArray[Diagnostic],
        documentationTokens ImmutableArray[SyntaxToken]
    ) {
        this.root = root
        // #6177: the lexer and the parser report these.
        Diagnostic.StampPhase(diagnostics, DiagnosticPhase.Parse)
        Diagnostics = diagnostics
        DocumentationTokens = documentationTokens
    }

    private func BuildParentIndex() Dictionary[SyntaxNode, SyntaxNode] {
        CompilationMeasurements.Count("syntax.parent-index-builds")
        let estimatedCapacity = Math.Clamp(Text.Length / 24, 16, 16384)
        let index = Dictionary[SyntaxNode, SyntaxNode](estimatedCapacity, ReferenceEqualityComparer.Instance)
        let pending = Stack[SyntaxNode]()
        pending.Push(Root)
        while pending.Count > 0 {
            let current = pending.Pop()
            let count = current.ChildCount
            for var i = 0; i < count; i++ {
                let child = current.GetChild(i)
                index[child] = current
                if !(child is SyntaxToken) {
                    pending.Push(child)
                }
            }
        }
        return index
    }

    shared {
        /// Parses the source text from the provided file path into a syntax tree.
        /// @param filePath The source file path.
        /// @returns A parsed syntax tree.
        func Load(filePath string) SyntaxTree {
            return Parse(SourceText.Load(filePath))
        }

        /// Parses the source text into a syntax tree.
        /// @param text The source text.
        /// @returns A parsed syntax tree.
        func Parse(text string) SyntaxTree {
            let sourceText = SourceText.From(text)
            return Parse(sourceText)
        }

        /// Parses the source text into a syntax tree.
        /// @param text The source text.
        /// @returns A parsed syntax tree.
        func Parse(text SourceText) SyntaxTree {
            let syntaxTree = SyntaxTree(text)
            let parser = Parser(syntaxTree)
            syntaxTree.SetParseResult(
                parser.ParseCompilationUnit(),
                parser.Diagnostics.ToImmutableArray(),
                parser.DocumentationTokens
            )
            return syntaxTree
        }

        /// Parses [`text`](paramref) as one statement on its own (#6079). The statement's tree holds
        /// the parse diagnostics, and positions are offsets into [`text`](paramref).
        /// @param text The text of the statement, without a `package` declaration.
        /// @returns The statement, or `null` when the text is not exactly one statement (a declaration,
        /// several statements, or no statement).
        func ParseStatement(text string) StatementSyntax? {
            ArgumentNullException.ThrowIfNull(text, paramName: "text")
            let tree = Parse(SourceText.From(text))
            let members = tree.Root.Members
            return if members.Length == 1 &&
                tree.Root.FileAttributes.IsDefaultOrEmpty &&
                members[0] is GlobalStatementSyntax global {
                global.Statement
            } else {
                default(StatementSyntax?)
            }
        }

        /// Parses [`text`](paramref) as one expression on its own (#6079, #6271). The expression's tree holds
        /// the parse diagnostics, and positions are offsets into [`text`](paramref).
        /// @param text The text of the expression.
        /// @returns The expression, or `null` when the text is not exactly one expression.
        func ParseExpression(text string) ExpressionSyntax? {
            return ParseExpression(text, out _)
        }

        /// Parses [`text`](paramref) as one expression on its own (#6271). The expression's tree holds
        /// the parse diagnostics, and positions are offsets into [`text`](paramref).
        /// @param text The source text of the expression.
        /// @returns The expression, or `null` when the text is not exactly one expression.
        func ParseExpression(text SourceText) ExpressionSyntax? {
            return ParseExpression(text, out _)
        }

        /// Parses [`text`](paramref) as one expression on its own and returns its parse diagnostics (#6271).
        /// Positions are offsets into [`text`](paramref).
        /// @param text The text of the expression.
        /// @param diagnostics The diagnostics produced while lexing and parsing [`text`](paramref).
        /// @returns The expression, or `null` when the text is not exactly one expression.
        func ParseExpression(text string, out diagnostics ImmutableArray[Diagnostic]) ExpressionSyntax? {
            ArgumentNullException.ThrowIfNull(text, paramName: "text")
            return ParseExpression(SourceText.From(text), out diagnostics)
        }

        /// Parses [`text`](paramref) as one expression on its own and returns its parse diagnostics (#6271).
        /// Positions are offsets into [`text`](paramref).
        /// @param text The source text of the expression.
        /// @param diagnostics The diagnostics produced while lexing and parsing [`text`](paramref).
        /// @returns The expression, or `null` when the text is not exactly one expression.
        func ParseExpression(text SourceText, out diagnostics ImmutableArray[Diagnostic]) ExpressionSyntax? {
            ArgumentNullException.ThrowIfNull(text, paramName: "text")
            let syntaxTree = SyntaxTree(text)
            let parser = Parser(syntaxTree)
            let root = parser.ParseExpressionFragment(out var isSingleExpression)
            syntaxTree.SetParseResult(root, parser.Diagnostics.ToImmutableArray(), parser.DocumentationTokens)
            diagnostics = syntaxTree.Diagnostics
            return if isSingleExpression &&
                root.Members.Length == 1 &&
                root.Members[0] is GlobalStatementSyntax{Statement: ExpressionStatementSyntax statement} {
                statement.Expression
            } else {
                default(ExpressionSyntax?)
            }
        }

        /// Parses [`source`](paramref)'s text as if it ended at [`cut`](paramref) (ADR-0225). The parser
        /// closes each delimiter that is open at the cut with a zero-width token that is sealed at the cut.
        /// @param source The tree that the host gave. Its root supplies the declarations after the cut.
        /// @param cut The cut position.
        /// @param remainder What follows the cut.
        /// @returns The prefix tree. Its text is [`source`](paramref)'s text.
        internal func ParsePrefix(source SyntaxTree, cut int32, remainder PrefixRemainder) SyntaxTree {
            let syntaxTree = SyntaxTree(source.Text)
            let stream = PrefixTokenStream.Build(syntaxTree, source, cut, remainder)
            let parser = Parser(syntaxTree, stream.Tokens, stream.DocumentationTokens, stream.LexerDiagnostics)
            syntaxTree.SetParseResult(
                parser.ParseCompilationUnit(),
                parser.Diagnostics.ToImmutableArray(),
                parser.DocumentationTokens
            )
            stream.Cut.Tree = syntaxTree
            syntaxTree.Prefix = stream.Cut
            return syntaxTree
        }

        /// Parses the tokens in the provided source text.
        /// @param text The source text.
        /// @returns The tokens in the source text.
        func ParseTokens(text string) ImmutableArray[SyntaxToken] {
            let sourceText = SourceText.From(text)
            return ParseTokens(sourceText)
        }

        /// Parses the tokens in the provided source text.
        /// @param text The source text.
        /// @returns The tokens in the source text.
        func ParseTokens(text SourceText) ImmutableArray[SyntaxToken] {
            return ParseTokens(text, out _)
        }

        /// Parses the tokens in the provided source text and provides error diagnostics information.
        /// @param text The source text.
        /// @param diagnostics The diagnostics obtained by parsing the source text.
        /// @returns The tokens in the source text.
        func ParseTokens(text string, out diagnostics ImmutableArray[Diagnostic]) ImmutableArray[SyntaxToken] {
            let sourceText = SourceText.From(text)
            return ParseTokens(sourceText, out diagnostics)
        }

        /// Parses the tokens in the provided source text and provides error diagnostics information.
        /// @param text The source text.
        /// @param diagnostics The diagnostics obtained by parsing the source text.
        /// @returns The tokens in the source text.
        func ParseTokens(text SourceText, out diagnostics ImmutableArray[Diagnostic]) ImmutableArray[SyntaxToken] {
            let tokens = List[SyntaxToken]()
            let syntaxTree = SyntaxTree(text)
            let lexer = Lexer(syntaxTree)
            while true {
                let token = lexer.Lex()
                if token.Kind == SyntaxKind.EndOfFileToken {
                    let root = CompilationUnitSyntax(syntaxTree, ImmutableArray[MemberSyntax].Empty, token)
                    syntaxTree.SetParseResult(
                        root,
                        lexer.Diagnostics.ToImmutableArray(),
                        ImmutableArray[SyntaxToken].Empty
                    )
                    break
                }
                tokens.Add(token)
            }
            diagnostics = syntaxTree.Diagnostics
            return tokens.ToImmutableArray()
        }
    }
}
