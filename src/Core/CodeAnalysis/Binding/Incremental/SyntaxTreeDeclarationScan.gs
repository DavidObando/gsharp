// <copyright file="SyntaxTreeDeclarationScan.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Linq
import System.Runtime.CompilerServices

/// Cached single-pass structural scan of a (cref:SyntaxTree) shared by incremental fork planning,
/// global-scope reuse, and prefix-bind dirty filtering (#6426).
internal sealed class SyntaxTreeDeclarationScan {
    internal let Imports List[ImportSyntax] = List[ImportSyntax]()
    internal let Functions List[FunctionDeclarationSyntax] = List[FunctionDeclarationSyntax]()
    internal let Structs List[StructDeclarationSyntax] = List[StructDeclarationSyntax]()
    internal let Interfaces List[InterfaceDeclarationSyntax] = List[InterfaceDeclarationSyntax]()
    internal let Constructors List[ConstructorDeclarationSyntax] = List[ConstructorDeclarationSyntax]()
    internal let Deinits List[DeinitDeclarationSyntax] = List[DeinitDeclarationSyntax]()
    internal let Fields List[FieldDeclarationSyntax] = List[FieldDeclarationSyntax]()
    internal let Properties List[PropertyDeclarationSyntax] = List[PropertyDeclarationSyntax]()
    internal let Events List[EventDeclarationSyntax] = List[EventDeclarationSyntax]()
    internal let Enums List[EnumDeclarationSyntax] = List[EnumDeclarationSyntax]()
    internal let Delegates List[DelegateDeclarationSyntax] = List[DelegateDeclarationSyntax]()
    internal let TypeAliases List[TypeAliasDeclarationSyntax] = List[TypeAliasDeclarationSyntax]()
    internal let StaticInitializers List[StaticInitializerBlockSyntax] = List[StaticInitializerBlockSyntax]()
    internal let BodySpans List[TextSpan] = List[TextSpan]()
    internal let OuterBodySpans List[TextSpan] = List[TextSpan]()

    internal var HasTopLevelStatements bool
    internal var HasPartialTypes bool
    internal var HasConditionalInclusion bool
    internal var HasConditionalCompilationAnnotation bool
    internal var HasRichAnonymous bool
    internal var HasSuspensionSyntax bool
    internal var HasAsyncSequenceYieldFunction bool
    internal var HasYieldStatement bool
    internal var HasInferredAnonymousReturn bool
    internal var OpenMemberBodyStart int32 = -1
    internal var MaxTopLevelStatementEnd int32 = -1

    internal prop HasBodyFacts bool -> System.Threading.Volatile.Read(&bodyFactsScanned)

    private var bodyFactsScanned bool
    private let bodyFactsGate System.Object = System.Object()
    private let tree SyntaxTree

    private init(tree SyntaxTree) {
        this.tree = tree
    }

    internal func EnsureBodyFacts() {
        if System.Threading.Volatile.Read(&bodyFactsScanned) {
            return
        }
        lock bodyFactsGate {
            if System.Threading.Volatile.Read(&bodyFactsScanned) {
                return
            }
            ScanBodyFacts()
            System.Threading.Volatile.Write(&bodyFactsScanned, true)
        }
    }

    private func ScanBodyFacts() {
        let pending = Stack[SyntaxNode]()
        pending.Push(tree.Root)
        while pending.Count > 0 {
            let node = pending.Pop()
            let ownerAnnotations = if node is CompilationUnitSyntax unit {
                unit.FileAttributes
            } else {
                GSharp.Core.CodeAnalysis.Analyzers.DiagnosticSuppressionMap.GetAnnotations(node)
            }
            if !ownerAnnotations.IsDefaultOrEmpty {
                for annotation in ownerAnnotations {
                    if ConditionalCompilationMap.IsIf(annotation) {
                        HasConditionalInclusion = true
                        HasConditionalCompilationAnnotation = true
                    } else if ConditionalCompilationMap.IsIntrinsic(annotation) ||
                        annotation.Target?.KindIdentifier.ValueText == "file" {
                        HasConditionalCompilationAnnotation = true
                    }
                }
                if !HasConditionalCompilationAnnotation &&
                    (
                        node is TupleDeconstructionStatementSyntax or
                            NamedDeconstructionStatementSyntax or
                            MultiAssignmentStatementSyntax or
                            PropertyAccessorSyntax or
                            EventAccessorSyntax
                    ) {
                    HasConditionalCompilationAnnotation = true
                }
            }
            if node is AnnotationSyntax annotation {
                if ConditionalCompilationMap.IsIf(annotation) {
                    HasConditionalInclusion = true
                    HasConditionalCompilationAnnotation = true
                } else if ConditionalCompilationMap.IsIntrinsic(annotation) ||
                    annotation.Target?.KindIdentifier.ValueText == "file" {
                    HasConditionalCompilationAnnotation = true
                }
            }
            if node is AnonymousClassExpressionSyntax anonymous {
                if anonymous.HasBaseType {
                    HasRichAnonymous = true
                } else {
                    for member in anonymous.Members {
                        if member is FunctionDeclarationSyntax || member is EventDeclarationSyntax {
                            HasRichAnonymous = true
                            break
                        }
                    }
                }
            }
            if node.Kind == SyntaxKind.YieldStatement {
                HasYieldStatement = true
            }
            if node.Kind == SyntaxKind.GoStatement ||
                node.Kind == SyntaxKind.ChannelReceiveExpression ||
                node.Kind == SyntaxKind.ChannelSendStatement ||
                node.Kind == SyntaxKind.SelectStatement ||
                node.Kind == SyntaxKind.SuspendKeyword {
                HasSuspensionSyntax = true
            }
            if !HasAsyncSequenceYieldFunction &&
                node is FunctionDeclarationSyntax{Type: {IsAsyncSequence: true}, Body: {} body} &&
                ContainsYield(body) {
                HasAsyncSequenceYieldFunction = true
            }
            if !HasInferredAnonymousReturn &&
                node is FunctionDeclarationSyntax{Type: nil, Body: {} inferredBody} &&
                ContainsAnonymousClass(inferredBody) {
                HasInferredAnonymousReturn = true
            }
            let count = node.ChildCount
            for var i = count - 1; i >= 0; i-- {
                let child = node.GetChild(i)
                if child is SyntaxToken tok {
                    if tok.Kind == SyntaxKind.LeftArrowToken {
                        HasSuspensionSyntax = true
                    }
                } else {
                    pending.Push(child)
                }
            }
        }
    }

    shared {
        private let Cache ConditionalWeakTable[SyntaxTree, SyntaxTreeDeclarationScan] = ConditionalWeakTable[
            SyntaxTree,
            SyntaxTreeDeclarationScan
        ]()

        internal func Get(tree SyntaxTree) SyntaxTreeDeclarationScan -> Cache.GetValue(tree, Build)

        internal func TryBuildMap[TNode SyntaxNode](
            previous List[TNode],
            updated List[TNode],
            out $map Dictionary[TNode, TNode]
        ) bool {
            if previous.Count != updated.Count {
                $map = Dictionary[TNode, TNode]()
                return false
            }
            $map = Dictionary[TNode, TNode](previous.Count, ReferenceEqualityComparer.Instance)
            for var i = 0; i < previous.Count; i++ {
                $map[previous[i]] = updated[i]
            }
            return true
        }

        private func Build(tree SyntaxTree) SyntaxTreeDeclarationScan {
            let scan = SyntaxTreeDeclarationScan(tree)
            let rawOuter = List[TextSpan]()
            let pending = Stack[SyntaxNode]()
            pending.Push(tree.Root)
            while pending.Count > 0 {
                let node = pending.Pop()
                var skipBody SyntaxNode? = nil
                switch node {
                    case imp is ImportSyntax {
                        scan.Imports.Add(imp)
                    }
                    case fn is FunctionDeclarationSyntax {
                        scan.Functions.Add(fn)
                        if fn.Body is {} body {
                            scan.BodySpans.Add(body.Span)
                            rawOuter.Add(body.Span)
                            RecordOpenMemberBody(tree, body, scan)
                            skipBody = body
                        }
                    }
                    case st is StructDeclarationSyntax {
                        scan.Structs.Add(st)
                        if st.IsPartial {
                            scan.HasPartialTypes = true
                        }
                    }
                    case iface is InterfaceDeclarationSyntax {
                        scan.Interfaces.Add(iface)
                        if iface.IsPartial {
                            scan.HasPartialTypes = true
                        }
                    }
                    case ctor is ConstructorDeclarationSyntax {
                        scan.Constructors.Add(ctor)
                        if ctor.Body is {} body {
                            scan.BodySpans.Add(body.Span)
                            rawOuter.Add(body.Span)
                            RecordOpenMemberBody(tree, body, scan)
                            skipBody = body
                        }
                    }
                    case deinit is DeinitDeclarationSyntax {
                        scan.Deinits.Add(deinit)
                        if deinit.Body is {} body {
                            scan.BodySpans.Add(body.Span)
                            rawOuter.Add(body.Span)
                            RecordOpenMemberBody(tree, body, scan)
                            skipBody = body
                        }
                    }
                    case field is FieldDeclarationSyntax {
                        scan.Fields.Add(field)
                    }
                    case prop is PropertyDeclarationSyntax {
                        scan.Properties.Add(prop)
                    }
                    case propAccessor is PropertyAccessorSyntax {
                        if propAccessor.Body is {} body {
                            scan.BodySpans.Add(body.Span)
                            rawOuter.Add(body.Span)
                            RecordOpenMemberBody(tree, body, scan)
                            skipBody = body
                        }
                    }
                    case ev is EventDeclarationSyntax {
                        scan.Events.Add(ev)
                    }
                    case evAccessor is EventAccessorSyntax {
                        if evAccessor.Body is {} body {
                            scan.BodySpans.Add(body.Span)
                            rawOuter.Add(body.Span)
                            RecordOpenMemberBody(tree, body, scan)
                            skipBody = body
                        }
                    }
                    case en is EnumDeclarationSyntax {
                        scan.Enums.Add(en)
                    }
                    case del is DelegateDeclarationSyntax {
                        scan.Delegates.Add(del)
                    }
                    case alias is TypeAliasDeclarationSyntax {
                        scan.TypeAliases.Add(alias)
                    }
                    case staticInit is StaticInitializerBlockSyntax {
                        scan.StaticInitializers.Add(staticInit)
                        if staticInit.Body is {} body {
                            rawOuter.Add(body.Span)
                            skipBody = body
                        }
                    }
                    case global is GlobalStatementSyntax {
                        scan.HasTopLevelStatements = true
                        if global.Span.End > scan.MaxTopLevelStatementEnd {
                            scan.MaxTopLevelStatementEnd = global.Span.End
                        }
                    }
                    case annotation is AnnotationSyntax when ConditionalCompilationMap.IsIf(annotation) {
                        scan.HasConditionalInclusion = true
                    }
                }
                let count = node.ChildCount
                for var i = count - 1; i >= 0; i-- {
                    let child = node.GetChild(i)
                    if child is SyntaxToken || (skipBody != nil && object.ReferenceEquals(child, skipBody)) {
                        continue
                    }
                    pending.Push(child)
                }
            }
            ExtendPrefixBodySpans(tree, scan.BodySpans)
            ExtendPrefixBodySpans(tree, rawOuter)
            scan.BodySpans.Sort((a TextSpan, b TextSpan) -> a.Start.CompareTo(b.Start))
            rawOuter.Sort((a TextSpan, b TextSpan) -> a.Start.CompareTo(b.Start))
            var lastEnd = -1
            for span in rawOuter {
                if span.Start < lastEnd {
                    continue
                }
                scan.OuterBodySpans.Add(span)
                lastEnd = span.End
            }
            return scan
        }

        private func ExtendPrefixBodySpans(tree SyntaxTree, spans List[TextSpan]) {
            if tree.Prefix is not{} prefixCut {
                return
            }
            let removedEnd = if prefixCut.Remainder == PrefixRemainder.Nothing || !prefixCut.HasKeptText {
                tree.Text.Length
            } else {
                prefixCut.KeptStart
            }
            for var i = 0; i < spans.Count; i++ {
                if spans[i].End == prefixCut.Cut && removedEnd > prefixCut.Cut {
                    spans[i] = TextSpan.FromBounds(spans[i].Start, removedEnd)
                }
            }
        }

        private func RecordOpenMemberBody(tree SyntaxTree, body BlockStatementSyntax, scan SyntaxTreeDeclarationScan) {
            if tree.Prefix is {} prefixCut &&
                body.Span.End == prefixCut.Cut &&
                PrefixBindingContext.IsOpen(body) &&
                (scan.OpenMemberBodyStart < 0 || body.Span.Start < scan.OpenMemberBodyStart) {
                scan.OpenMemberBodyStart = body.Span.Start
            }
        }

        private func ContainsAnonymousClass(body SyntaxNode) bool {
            let pending = Stack[SyntaxNode]()
            pending.Push(body)
            while pending.Count > 0 {
                let node = pending.Pop()
                if node is AnonymousClassExpressionSyntax {
                    return true
                }
                let count = node.ChildCount
                for var i = count - 1; i >= 0; i-- {
                    let child = node.GetChild(i)
                    if !(child is SyntaxToken) {
                        pending.Push(child)
                    }
                }
            }
            return false
        }

        private func ContainsYield(body SyntaxNode) bool {
            let pending = Stack[SyntaxNode]()
            pending.Push(body)
            while pending.Count > 0 {
                let node = pending.Pop()
                if node.Kind == SyntaxKind.YieldStatement {
                    return true
                }
                let count = node.ChildCount
                for var i = count - 1; i >= 0; i-- {
                    let child = node.GetChild(i)
                    if !(child is SyntaxToken) {
                        pending.Push(child)
                    }
                }
            }
            return false
        }
    }
}
