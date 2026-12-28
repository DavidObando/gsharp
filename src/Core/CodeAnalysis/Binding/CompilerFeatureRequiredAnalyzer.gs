// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection

/// Checks bound bodies and initializers for imported CLR members requiring unsupported compiler features (#6331).
internal class CompilerFeatureRequiredAnalyzer : BoundSemanticTreeWalker {
    private let diagnostics DiagnosticBag
    private let reportedLocations HashSet[TextLocation]
    private let reportedRequiredMembers HashSet[(TextLocation, string)]
    private let reportedDiagnostics List[(Location TextLocation, Message string)]
    private let references ReferenceResolver?
    private var currentAnchor SyntaxNode?

    private init(
        diagnostics DiagnosticBag,
        reportedLocations HashSet[TextLocation],
        reportedRequiredMembers HashSet[(TextLocation, string)],
        reportedDiagnostics List[(Location TextLocation, Message string)],
        references ReferenceResolver? = nil
    ) {
        this.diagnostics = diagnostics
        this.reportedLocations = reportedLocations
        this.reportedRequiredMembers = reportedRequiredMembers
        this.reportedDiagnostics = reportedDiagnostics
        this.references = references
    }

    shared {
        /// Analyzes a single unlowered statement (function body or static initializer block) before lowering (#6331).
        internal func AnalyzeStatement(
            statement BoundStatement,
            anchor SyntaxNode?,
            diagnostics DiagnosticBag,
            references ReferenceResolver? = nil
        ) {
            let reportedLocations = HashSet[TextLocation]()
            let reportedRequiredMembers = HashSet[(TextLocation, string)]()
            let reportedDiagnostics = List[(Location TextLocation, Message string)]()
            SeedExistingDiagnostics(diagnostics, reportedLocations, reportedRequiredMembers, reportedDiagnostics)
            let analyzer = CompilerFeatureRequiredAnalyzer(
                diagnostics,
                reportedLocations,
                reportedRequiredMembers,
                reportedDiagnostics,
                references
            )
            analyzer.AnalyzeStatementRoot(anchor ?? statement.Syntax, statement)
        }

        /// Analyzes a single unlowered statement, seeding deduplication from an existing diagnostic builder (#6331).
        internal func AnalyzeStatement(
            statement BoundStatement,
            anchor SyntaxNode?,
            existingDiagnostics ImmutableArray[Diagnostic].Builder,
            diagnostics DiagnosticBag,
            references ReferenceResolver? = nil
        ) {
            let reportedLocations = HashSet[TextLocation]()
            let reportedRequiredMembers = HashSet[(TextLocation, string)]()
            let reportedDiagnostics = List[(Location TextLocation, Message string)]()
            SeedExistingDiagnostics(
                existingDiagnostics,
                reportedLocations,
                reportedRequiredMembers,
                reportedDiagnostics
            )
            let analyzer = CompilerFeatureRequiredAnalyzer(
                diagnostics,
                reportedLocations,
                reportedRequiredMembers,
                reportedDiagnostics,
                references
            )
            analyzer.AnalyzeStatementRoot(anchor ?? statement.Syntax, statement)
        }

        /// Analyzes a standalone bound expression (such as a const initializer, attribute argument, or default value) (#6331).
        internal func AnalyzeExpression(
            expression BoundExpression?,
            anchor SyntaxNode?,
            diagnostics DiagnosticBag,
            references ReferenceResolver? = nil
        ) {
            if expression == nil {
                return
            }
            let reportedLocations = HashSet[TextLocation]()
            let reportedRequiredMembers = HashSet[(TextLocation, string)]()
            let reportedDiagnostics = List[(Location TextLocation, Message string)]()
            SeedExistingDiagnostics(diagnostics, reportedLocations, reportedRequiredMembers, reportedDiagnostics)
            let analyzer = CompilerFeatureRequiredAnalyzer(
                diagnostics,
                reportedLocations,
                reportedRequiredMembers,
                reportedDiagnostics,
                references
            )
            analyzer.AnalyzeExpressionRoot(anchor ?? expression.Syntax, expression)
        }

        /// Analyzes declaration initializers (base constructor arguments and field initializers) across types and interfaces (#6331).
        internal func AnalyzeDeclarationInitializers(
            types ImmutableArray[StructSymbol],
            interfaces ImmutableArray[InterfaceSymbol],
            existingDiagnostics ImmutableArray[Diagnostic].Builder,
            diagnostics DiagnosticBag
        ) {
            let reportedLocations = HashSet[TextLocation]()
            let reportedRequiredMembers = HashSet[(TextLocation, string)]()
            let reportedDiagnostics = List[(Location TextLocation, Message string)]()
            SeedExistingDiagnostics(
                existingDiagnostics,
                reportedLocations,
                reportedRequiredMembers,
                reportedDiagnostics
            )
            let analyzer = CompilerFeatureRequiredAnalyzer(
                diagnostics,
                reportedLocations,
                reportedRequiredMembers,
                reportedDiagnostics
            )
            for type in types {
                analyzer.AnalyzeBaseInitializer(type.Declaration, type.BaseConstructorInitializer)
                for constructor in type.ExplicitConstructors {
                    analyzer.AnalyzeBaseInitializer(
                        constructor.Declaration ?? type.Declaration,
                        constructor.BaseInitializer
                    )
                }
                for field in type.Fields {
                    if type.InstanceFieldInitializers.TryGetValue(field, out var initializer) {
                        analyzer.AnalyzeExpressionRoot(field.Declaration ?? type.Declaration, initializer)
                    }
                }
                for field in type.StaticFields {
                    if type.StaticFieldInitializers.TryGetValue(field, out var initializer) {
                        analyzer.AnalyzeExpressionRoot(field.Declaration ?? type.Declaration, initializer)
                    }
                }
            }
            for iface in interfaces {
                for field in iface.StaticFields {
                    if iface.StaticFieldInitializers.TryGetValue(field, out var initializer) {
                        analyzer.AnalyzeExpressionRoot(field.Declaration ?? iface.Declaration, initializer)
                    }
                }
            }
        }

        private func SeedExistingDiagnostics(
            existingDiagnostics IEnumerable[Diagnostic],
            reportedLocations HashSet[TextLocation],
            reportedRequiredMembers HashSet[(TextLocation, string)],
            reportedDiagnostics List[(Location TextLocation, Message string)]
        ) {
            // Pre-seed locations already diagnosed during declaration or type-clause binding to avoid duplicates.
            for existing in existingDiagnostics {
                if existing.Id == DiagnosticDescriptors.UnsupportedCompilerFeatureRequired.Id {
                    reportedLocations.Add(existing.Location)
                    reportedDiagnostics.Add((existing.Location, existing.Message))
                } else if existing.Id == DiagnosticDescriptors.RequiredMemberNotInitialized.Id &&
                    existing.Properties.TryGetValue(
                        RequiredMembersMetadata.DiagnosticIdentityProperty,
                        out var identity
                    ) &&
                    identity != nil {
                    reportedRequiredMembers.Add((existing.Location, identity))
                }
            }
        }

        // Body diagnostics are recorded independently for incremental binding; merge their duplicate
        // initializer reports only when producing the program's public diagnostic list.
        internal func DeduplicateRequiredDiagnostics(input ImmutableArray[Diagnostic]) ImmutableArray[Diagnostic] {
            if input.IsDefaultOrEmpty ||
                !input.Any((d Diagnostic) -> d.Id == DiagnosticDescriptors.RequiredMemberNotInitialized.Id) {
                return input
            }
            let seen = HashSet[(TextLocation, string)]()
            let result = ImmutableArray.CreateBuilder[Diagnostic]()
            for diagnostic in input {
                if diagnostic.Id == DiagnosticDescriptors.RequiredMemberNotInitialized.Id &&
                    diagnostic.Properties.TryGetValue(
                        RequiredMembersMetadata.DiagnosticIdentityProperty,
                        out var identity
                    ) &&
                    identity != nil &&
                    !seen.Add((diagnostic.Location, identity)) {
                    continue
                }
                result.Add(diagnostic)
            }
            return if result.Count == input.Length { input } else { result.ToImmutable() }
        }
    }

    private func AnalyzeStatementRoot(anchor SyntaxNode?, statement BoundStatement) {
        let saved = currentAnchor
        currentAnchor = anchor
        try {
            VisitStatement(statement)
        } finally {
            currentAnchor = saved
        }
    }

    private func AnalyzeExpressionRoot(anchor SyntaxNode?, expression BoundExpression) {
        let saved = currentAnchor
        currentAnchor = anchor
        try {
            VisitExpression(expression)
        } finally {
            currentAnchor = saved
        }
    }

    private func AnalyzeBaseInitializer(anchor SyntaxNode?, initializer BaseConstructorInitializer?) {
        if initializer == nil || initializer.Arguments.IsDefaultOrEmpty {
            return
        }
        for argument in initializer.Arguments {
            AnalyzeExpressionRoot(argument.Syntax ?? anchor, argument)
        }
    }

    override func VisitExpression(node BoundExpression?) {
        if node == nil {
            return
        }
        let savedAnchor = currentAnchor
        currentAnchor = node.Syntax ?? savedAnchor
        try {
            CheckExpression(node)
            if node is BoundFunctionLiteralExpression literal {
                if literal.ClosedFirstArgument != nil {
                    VisitExpression(literal.ClosedFirstArgument)
                }
                VisitStatement(literal.Body)
                return
            }
            base.VisitExpression(node)
        } finally {
            currentAnchor = savedAnchor
        }
    }

    protected override func VisitForRangeStatement(node BoundForRangeStatement) {
        let savedAnchor = currentAnchor
        currentAnchor = node.Syntax ?? savedAnchor
        try {
            CheckForRangeCollection(node)
            base.VisitForRangeStatement(node)
        } finally {
            currentAnchor = savedAnchor
        }
    }

    protected override func VisitAwaitForRangeStatement(node BoundAwaitForRangeStatement) {
        let savedAnchor = currentAnchor
        currentAnchor = node.Syntax ?? savedAnchor
        try {
            CheckAwaitForRangeStream(node)
            base.VisitAwaitForRangeStatement(node)
        } finally {
            currentAnchor = savedAnchor
        }
    }

    protected override func VisitTypePattern(node BoundTypePattern) {
        CheckUnionUnwrap(node.Syntax?.Location ?? currentAnchor?.Location ?? default(TextLocation), node.UnionUnwrap)
        base.VisitTypePattern(node)
    }

    protected override func VisitConstantPattern(node BoundConstantPattern) {
        CheckUnionUnwrap(node.Syntax?.Location ?? currentAnchor?.Location ?? default(TextLocation), node.UnionUnwrap)
        base.VisitConstantPattern(node)
    }

    protected override func VisitRelationalPattern(node BoundRelationalPattern) {
        CheckUnionUnwrap(node.Syntax?.Location ?? currentAnchor?.Location ?? default(TextLocation), node.UnionUnwrap)
        base.VisitRelationalPattern(node)
    }

    private func CheckUnionUnwrap(location TextLocation, unwrap UnionPatternUnwrapPlan?) {
        if unwrap == nil {
            return
        }
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeSymbolFeature(
            unwrap.DeclaringContainerType,
            out var containerUnsupported
        ) {
            ReportOnce(location, containerUnsupported)
        }
        if unwrap.DeclaringInterfaceType is {} ifaceType &&
            !object.ReferenceEquals(ifaceType, unwrap.DeclaringContainerType) &&
            CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeSymbolFeature(ifaceType, out var ifaceUnsupported) {
            ReportOnce(location, ifaceUnsupported)
        }
        if unwrap.AccessProperty is {} accessProperty &&
            CompilerFeatureRequiredMetadata.TryGetUnsupportedPropertyFeature(
                accessProperty,
                checkGetter: true,
                checkSetter: false,
                out var propUnsupported
            ) {
            ReportOnce(location, propUnsupported)
        }
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(
            unwrap.AccessMethod,
            out var methodUnsupported
        ) {
            ReportOnce(location, methodUnsupported)
        }
    }

    protected override func VisitPropertyPattern(node BoundPropertyPattern) {
        for field in node.Fields {
            let location = field.Syntax?.Location ?? currentAnchor?.Location ?? default(TextLocation)
            if field.ClrMember is PropertyInfo property {
                if CompilerFeatureRequiredMetadata.TryGetUnsupportedPropertyFeature(
                    property,
                    checkGetter: true,
                    checkSetter: false,
                    out var unsupported
                ) {
                    ReportOnce(location, unsupported)
                }
            } else if field.ClrMember is FieldInfo clrField {
                if CompilerFeatureRequiredMetadata.TryGetUnsupportedFieldFeature(clrField, out var unsupported) {
                    ReportOnce(location, unsupported)
                }
            }
        }
        base.VisitPropertyPattern(node)
    }

    protected override func VisitListPattern(node BoundListPattern) {
        let location = node.Syntax?.Location ?? currentAnchor?.Location ?? default(TextLocation)
        if node.LengthProperty is {} lengthProperty &&
            CompilerFeatureRequiredMetadata.TryGetUnsupportedPropertyFeature(
                lengthProperty,
                checkGetter: true,
                checkSetter: false,
                out var lengthUnsupported
            ) {
            ReportOnce(location, lengthUnsupported)
        }
        if node.IndexerProperty is {} indexerProperty &&
            node.Elements.Any(
                (element BoundPattern) -> element is not BoundSlicePattern && element.InputReadCount > 0
            ) &&
            CompilerFeatureRequiredMetadata.TryGetUnsupportedPropertyFeature(
                indexerProperty,
                checkGetter: true,
                checkSetter: false,
                out var indexerUnsupported
            ) {
            ReportOnce(location, indexerUnsupported)
        }
        base.VisitListPattern(node)
    }

    private func CheckRequiredMembers(
        location TextLocation,
        type Type,
        constructor ConstructorInfo?,
        assignments ImmutableArray[MemberInfo]
    ) bool {
        if !RequiredMembersMetadata.TryGetMissing(
            type,
            constructor,
            assignments,
            out var missing,
            out var hasContract
        ) {
            ReportOnce(location, UnsupportedCompilerFeature(type.FullName ?? type.Name, "RequiredMembers"))
            return false
        }
        for member in missing {
            if !RequiredMembersMetadata.TryGetDiagnosticIdentity(member, out var identity) {
                ReportOnce(location, UnsupportedCompilerFeature(type.FullName ?? type.Name, "RequiredMembers"))
                return false
            }
            if reportedRequiredMembers.Add((location, identity)) {
                diagnostics.ReportRequiredMemberNotInitialized(
                    location,
                    (member.DeclaringType?.FullName ?? type.Name) + "." + member.Name,
                    identity
                )
            }
        }
        return hasContract
    }

    private func CheckExpression(node BoundExpression) {
        let location = node.Syntax?.Location ?? currentAnchor?.Location ?? default(TextLocation)
        switch node {
            case literal is BoundLiteralExpression {
                if literal.ImportedConstantField is {} constField &&
                    CompilerFeatureRequiredMetadata.TryGetUnsupportedFieldFeature(constField, out var unsupported) {
                    ReportOnce(location, unsupported)
                }
            }
            case ctor is BoundClrConstructorCallExpression {
                let validated = CheckRequiredMembers(
                    location,
                    if MetadataTypeSymbolQueries.TryGetReflectionType(
                        ctor.Type,
                        references,
                        out var constructedType,
                        allowSymbolicErasure: true
                    ) {
                        constructedType
                    } else {
                        Invariant.Required(ctor.Constructor.DeclaringType, "a CLR constructor has a declaring type")
                    },
                    ctor.Constructor,
                    ctor.RequiredMemberAssignments
                )
                if CompilerFeatureRequiredMetadata.TryGetUnsupportedConstructorFeature(
                    ctor.Constructor,
                    out var unsupported,
                    requiredMembersValidated: validated
                ) {
                    ReportOnce(location, unsupported)
                } else if CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeSymbolFeature(
                    ctor.Type,
                    out var typeUnsupported
                ) {
                    ReportOnce(location, typeUnsupported)
                }
            }
            case importedCall is BoundImportedCallExpression {
                if CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(
                    importedCall.Function.Method,
                    out var unsupported
                ) {
                    ReportOnce(location, unsupported)
                } else {
                    CheckTypeSymbol(location, importedCall.StaticContainerType)
                    CheckTypeArguments(location, importedCall.TypeArgumentSymbols)
                }
            }
            case instanceCall is BoundImportedInstanceCallExpression {
                if instanceCall.AssociatedProperty is {} associatedProp &&
                    CompilerFeatureRequiredMetadata.TryGetUnsupportedPropertyFeature(
                        associatedProp,
                        checkGetter: true,
                        checkSetter: false,
                        out var propUnsupported
                    ) {
                    ReportOnce(location, propUnsupported)
                } else if CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(
                    instanceCall.Method,
                    out var unsupported
                ) {
                    ReportOnce(location, unsupported)
                } else {
                    CheckTypeSymbol(location, instanceCall.ConstrainedInterfaceType)
                    CheckTypeSymbol(location, instanceCall.NonVirtualBaseTargetType)
                    CheckTypeArguments(location, instanceCall.TypeArgumentSymbols)
                }
            }
            case staticCall is BoundClrStaticCallExpression {
                if CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(
                    staticCall.Method,
                    out var unsupported
                ) {
                    ReportOnce(location, unsupported)
                }
            }
            case constrained is BoundConstrainedStaticCallExpression {
                if constrained.ClrMethod is {} clrMethod &&
                    CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(clrMethod, out var unsupported) {
                    ReportOnce(location, unsupported)
                } else {
                    CheckTypeSymbol(location, constrained.ConstrainedInterfaceType)
                    CheckTypeArguments(location, constrained.TypeArgumentSymbols)
                }
            }
            case propAccess is BoundClrPropertyAccessExpression {
                if propAccess.Member is PropertyInfo property {
                    if CompilerFeatureRequiredMetadata.TryGetUnsupportedPropertyFeature(
                        property,
                        checkGetter: true,
                        checkSetter: false,
                        out var unsupported
                    ) {
                        ReportOnce(location, unsupported)
                    }
                } else if propAccess.Member is FieldInfo field {
                    if CompilerFeatureRequiredMetadata.TryGetUnsupportedFieldFeature(field, out var unsupported) {
                        ReportOnce(location, unsupported)
                    }
                }
                CheckTypeSymbol(location, propAccess.StaticContainerType)
                CheckTypeSymbol(location, propAccess.ConstrainedInterfaceType)
            }
            case propAssign is BoundClrPropertyAssignmentExpression {
                if propAssign.Member is PropertyInfo property {
                    if CompilerFeatureRequiredMetadata.TryGetUnsupportedPropertyFeature(
                        property,
                        checkGetter: false,
                        checkSetter: true,
                        out var unsupported
                    ) {
                        ReportOnce(location, unsupported)
                    }
                } else if propAssign.Member is FieldInfo field {
                    if CompilerFeatureRequiredMetadata.TryGetUnsupportedFieldFeature(field, out var unsupported) {
                        ReportOnce(location, unsupported)
                    }
                }
                CheckTypeSymbol(location, propAssign.StaticContainerType)
                CheckTypeSymbol(location, propAssign.ConstrainedInterfaceType)
            }
            case indexRead is BoundClrIndexExpression {
                if CompilerFeatureRequiredMetadata.TryGetUnsupportedPropertyFeature(
                    indexRead.Indexer,
                    checkGetter: true,
                    checkSetter: false,
                    out var unsupported
                ) {
                    ReportOnce(location, unsupported)
                }
                CheckTypeSymbol(location, indexRead.ConstrainedInterfaceType)
            }
            case indexWrite is BoundClrIndexAssignmentExpression {
                if CompilerFeatureRequiredMetadata.TryGetUnsupportedPropertyFeature(
                    indexWrite.Indexer,
                    checkGetter: false,
                    checkSetter: true,
                    out var unsupported
                ) {
                    ReportOnce(location, unsupported)
                }
                CheckTypeSymbol(location, indexWrite.ConstrainedInterfaceType)
            }
            case evSub is BoundClrEventSubscriptionExpression {
                if CompilerFeatureRequiredMetadata.TryGetUnsupportedEventFeature(
                    evSub.Event,
                    checkAdd: evSub.IsAdd,
                    checkRemove: !evSub.IsAdd,
                    out var unsupported
                ) {
                    ReportOnce(location, unsupported)
                }
                CheckTypeSymbol(location, evSub.EventContainingType)
                CheckTypeSymbol(location, evSub.ConstrainedInterfaceType)
            }
            case binOp is BoundClrBinaryOperatorExpression {
                if binOp.Method is {} opMethod &&
                    CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(opMethod, out var unsupported) {
                    ReportOnce(location, unsupported)
                }
            }
            case unaryOp is BoundClrUnaryOperatorExpression {
                if CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(unaryOp.Method, out var unsupported) {
                    ReportOnce(location, unsupported)
                }
            }
            case convOp is BoundClrConversionCallExpression {
                if convOp.Method is {} convMethod &&
                    CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(convMethod, out var unsupported) {
                    ReportOnce(location, unsupported)
                }
            }
            case methodGroup is BoundClrMethodGroupExpression {
                if methodGroup.ResolvedMethod is {} resolved &&
                    CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(resolved, out var unsupported) {
                    ReportOnce(location, unsupported)
                }
            }
            case defaultExpr is BoundDefaultExpression {
                if defaultExpr.RequiredMemberConstructionType is {} clrType {
                    let _ = CheckRequiredMembers(location, clrType, nil, defaultExpr.RequiredMemberAssignments)
                }
                if defaultExpr.Syntax is CallExpressionSyntax || defaultExpr.Syntax is StructLiteralExpressionSyntax {
                    CheckTypeSymbol(location, defaultExpr.Type)
                }
            }
            case structLit is BoundStructLiteralExpression {
                if MetadataTypeSymbolQueries.IsImportedAggregate(structLit.StructType) {
                    if !structLit.IsZeroInitialization &&
                        structLit.CopySource == nil &&
                        MetadataTypeSymbolQueries.TryGetLegacyClrType(structLit.StructType, out var clrType) {
                        let constructor = structLit.GetSelectedConstructor() as ConstructorInfo
                        let validated = CheckRequiredMembers(
                            location,
                            clrType,
                            constructor,
                            RequiredMembersMetadata.LiteralAssignments(structLit, constructor)
                        )
                        if constructor != nil &&
                            CompilerFeatureRequiredMetadata.TryGetUnsupportedConstructorFeature(
                                constructor,
                                out var unsupported,
                                requiredMembersValidated: validated
                            ) {
                            ReportOnce(location, unsupported)
                        }
                    }
                    CheckTypeSymbol(location, structLit.StructType)
                }
            }
            case awaitExpr is BoundAwaitExpression {
                CheckAwaitExpression(location, awaitExpr)
            }
            case interp is BoundInterpolatedStringExpression {
                CheckInterpolatedStringExpression(location, interp)
            }
            default { }
        }
    }

    private func CheckForRangeCollection(node BoundForRangeStatement) {
        if node.IterationKind != ForRangeKind.PatternEnumerator &&
            node.IterationKind != ForRangeKind.Enumerable &&
            node.IterationKind != ForRangeKind.Dictionary {
            return
        }
        let location = node.Collection.Syntax?.Location ?? node.Syntax?.Location ?? default(TextLocation)
        if node.Collection.Type is SequenceTypeSymbol seqSym {
            CheckTypeSymbol(location, seqSym.ElementType)
            return
        }
        if node.Collection.Type is MapTypeSymbol mapSym {
            CheckTypeSymbol(location, mapSym.KeyType)
            CheckTypeSymbol(location, mapSym.ValueType)
            return
        }
        let collectionClr = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            node.Collection.Type,
            this.references,
            allowSymbolicErasure: true
        )
        if !MemberLookup.TryResolveClrSyncEnumerableProtocol(collectionClr, out var protocol) {
            return
        }
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(protocol.GetEnumerator, out var unsupported) {
            ReportOnce(location, unsupported)
            return
        }
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeFeature(
            protocol.GetEnumerator.ReturnType,
            out var enumUnsupported
        ) {
            ReportOnce(location, enumUnsupported)
            return
        }
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(
            protocol.MoveNext,
            out var moveNextUnsupported
        ) {
            ReportOnce(location, moveNextUnsupported)
            return
        }
        if protocol.CurrentMember is PropertyInfo currentProp {
            if CompilerFeatureRequiredMetadata.TryGetUnsupportedPropertyFeature(
                currentProp,
                checkGetter: true,
                checkSetter: false,
                out var currentUnsupported
            ) {
                ReportOnce(location, currentUnsupported)
                return
            }
        } else if protocol.CurrentMember is FieldInfo currentField {
            if CompilerFeatureRequiredMetadata.TryGetUnsupportedFieldFeature(currentField, out var currentUnsupported) {
                ReportOnce(location, currentUnsupported)
                return
            }
        }
        if protocol.Dispose is {} dispose &&
            CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(dispose, out var disposeUnsupported) {
            ReportOnce(location, disposeUnsupported)
        }
    }

    private func CheckAwaitForRangeStream(node BoundAwaitForRangeStatement) {
        let location = node.Stream.Syntax?.Location ?? node.Syntax?.Location ?? default(TextLocation)
        if node.Stream.Type is AsyncSequenceTypeSymbol asyncSeq {
            CheckTypeSymbol(location, asyncSeq.ElementType)
            return
        }
        if !MemberLookup.TryResolveClrAsyncEnumerableProtocol(node.Stream.Type, out var protocol, this.references) {
            return
        }
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(
            protocol.GetAsyncEnumerator,
            out var unsupported
        ) {
            ReportOnce(location, unsupported)
            return
        }
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeFeature(
            protocol.GetAsyncEnumerator.ReturnType,
            out var enumUnsupported
        ) {
            ReportOnce(location, enumUnsupported)
            return
        }
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(
            protocol.MoveNextAsync,
            out var moveNextUnsupported
        ) {
            ReportOnce(location, moveNextUnsupported)
            return
        }
        if CheckAwaitableType(location, protocol.MoveNextAsync.ReturnType) {
            return
        }
        if protocol.CurrentMember is PropertyInfo currentProp {
            if CompilerFeatureRequiredMetadata.TryGetUnsupportedPropertyFeature(
                currentProp,
                checkGetter: true,
                checkSetter: false,
                out var currentUnsupported
            ) {
                ReportOnce(location, currentUnsupported)
                return
            }
        } else if protocol.CurrentMember is FieldInfo currentField {
            if CompilerFeatureRequiredMetadata.TryGetUnsupportedFieldFeature(currentField, out var currentUnsupported) {
                ReportOnce(location, currentUnsupported)
                return
            }
        }
        if protocol.DisposeAsync is {} disposeAsync {
            if CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(
                disposeAsync,
                out var disposeUnsupported
            ) {
                ReportOnce(location, disposeUnsupported)
                return
            }
            CheckAwaitableType(location, disposeAsync.ReturnType)
        }
    }

    private func CheckInterpolatedStringExpression(location TextLocation, node BoundInterpolatedStringExpression) {
        if node.Handler is not{} info {
            for part in node.Parts {
                if part.IsLiteral || part.Value is not{} value || !TypeSymbol.IsByRefLike(value.Type) {
                    continue
                }
                if BindingAuxHandleQueries.TryCheckMetadataByRefToStringFeature(
                    value.Type,
                    out var metaToStringUnsupported
                ) {
                    ReportOnce(part.HoleSyntax?.Location ?? value.Syntax?.Location ?? location, metaToStringUnsupported)
                } else if MetadataTypeSymbolQueries.TryGetLegacyClrType(value.Type, out var byRefClr) &&
                    byRefClr.GetMethod(
                        "ToString",
                        BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly,
                        nil,
                        Type.EmptyTypes,
                        nil
                    ) is {} toString &&
                    CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(
                        toString,
                        out var toStringUnsupported
                    ) {
                    ReportOnce(part.HoleSyntax?.Location ?? value.Syntax?.Location ?? location, toStringUnsupported)
                }
            }
            return
        }
        CheckTypeSymbol(location, info.HandlerType)
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedConstructorFeature(
            info.Constructor,
            out var ctorUnsupported
        ) {
            ReportOnce(location, ctorUnsupported)
            return
        }
        var hasNonEmptyLiteral = false
        for part in node.Parts {
            if part.IsLiteral && part.Literal is {Length: > 0} {
                hasNonEmptyLiteral = true
                break
            }
        }
        if hasNonEmptyLiteral &&
            InterpolatedStringHandlerInfo.TryResolveAppendLiteral(info.HandlerClrType, out var appendLiteral) &&
            CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(appendLiteral, out var literalUnsupported) {
            ReportOnce(location, literalUnsupported)
            return
        }
        for part in node.Parts {
            if part.IsLiteral || part.Value is not{} holeValue {
                continue
            }
            let partLocation = part.HoleSyntax?.Location ?? holeValue.Syntax?.Location ?? location
            if InterpolatedStringHandlerInfo.TryResolveAppendFormatted(
                info.HandlerClrType,
                part,
                holeValue.Type,
                out var appendFormatted,
                out var typeArgs
            ) {
                if CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(
                    appendFormatted,
                    out var formattedUnsupported
                ) {
                    ReportOnce(partLocation, formattedUnsupported)
                } else if !typeArgs.IsDefaultOrEmpty {
                    for arg in typeArgs {
                        CheckTypeSymbol(partLocation, arg)
                    }
                }
            }
        }
    }

    private func CheckAwaitExpression(location TextLocation, node BoundAwaitExpression) {
        if node.PreboundAwaiter is {} shape {
            let _ = CheckAwaiterType(location, shape)
            return
        }
        let awaitableType = node.Expression.Type
        if StatementBinderHandleQueries.IsHandleBacked(awaitableType) {
            if BindingAuxHandleQueries.TryCheckMetadataAwaitableFeatures(awaitableType, out var metaUnsupported) {
                ReportOnce(location, metaUnsupported)
            }
            return
        }
        var awaitableClr Type? = if MetadataTypeSymbolQueries.TryGetLegacyClrType(awaitableType, out var legacyClr) {
            legacyClr
        } else {
            nil
        }
        if awaitableClr != nil &&
            ClrTypeUtilities.IsTypeBuilderInstantiation(awaitableClr) &&
            awaitableType is ImportedTypeSymbol imported &&
            imported.OpenDefinition is {} openDef {
            awaitableClr = openDef
        }
        CheckAwaitableType(location, awaitableClr)
    }

    private func CheckAwaitableType(location TextLocation, awaitableClr Type?) bool {
        let shape = AwaitableShape.Resolve(awaitableClr)
        if shape == nil {
            return false
        }
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(shape.GetAwaiterMethod, out var unsupported) {
            ReportOnce(location, unsupported)
            return true
        }
        return CheckAwaiterType(location, shape)
    }

    private func CheckAwaiterType(location TextLocation, shape AwaitableShape) bool {
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeFeature(shape.AwaiterType, out var awaiterUnsupported) {
            ReportOnce(location, awaiterUnsupported)
            return true
        }
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedPropertyFeature(
            shape.IsCompletedProperty,
            checkGetter: true,
            checkSetter: false,
            out var isCompletedUnsupported
        ) {
            ReportOnce(location, isCompletedUnsupported)
            return true
        }
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(
            shape.GetResultMethod,
            out var getResultUnsupported
        ) {
            ReportOnce(location, getResultUnsupported)
            return true
        }
        return false
    }

    private func CheckTypeSymbol(location TextLocation, type TypeSymbol?) {
        if type != nil &&
            CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeSymbolFeature(type, out var unsupported) {
            ReportOnce(location, unsupported)
        }
    }

    private func CheckTypeArguments(location TextLocation, typeArguments ImmutableArray[TypeSymbol?]) {
        if typeArguments.IsDefaultOrEmpty {
            return
        }
        for arg in typeArguments {
            CheckTypeSymbol(location, arg)
        }
    }

    private func ReportOnce(location TextLocation, unsupported UnsupportedCompilerFeature) {
        if !reportedLocations.Add(location) {
            return
        }
        let message = string.Format(
            DiagnosticDescriptors.UnsupportedCompilerFeatureRequired.MessageFormat,
            unsupported.SymbolName,
            unsupported.FeatureName
        )
        for existing in reportedDiagnostics {
            if existing.Message == message &&
                object.ReferenceEquals(existing.Location.Text, location.Text) &&
                existing.Location.Span.Start >= location.Span.Start &&
                existing.Location.Span.End <= location.Span.End {
                return
            }
        }
        reportedDiagnostics.Add((location, message))
        diagnostics.ReportUnsupportedCompilerFeatureRequired(location, unsupported.SymbolName, unsupported.FeatureName)
    }
}
