// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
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
    private let reportedDiagnostics List[(Location TextLocation, Message string)]
    private var currentAnchor SyntaxNode?

    private init(
        diagnostics DiagnosticBag,
        reportedLocations HashSet[TextLocation],
        reportedDiagnostics List[(Location TextLocation, Message string)]
    ) {
        this.diagnostics = diagnostics
        this.reportedLocations = reportedLocations
        this.reportedDiagnostics = reportedDiagnostics
    }

    shared {
        internal func ReportAwaitForRangeStreamFeature(
            streamClr Type?,
            location TextLocation,
            diagnostics DiagnosticBag
        ) {
            if TryGetUnsupportedAwaitForRangeFeature(streamClr, out var unsupported) {
                diagnostics.ReportUnsupportedCompilerFeatureRequired(
                    location,
                    unsupported.SymbolName,
                    unsupported.FeatureName
                )
            }
        }

        private func TryGetUnsupportedAwaitForRangeFeature(
            streamClr Type?,
            out unsupported UnsupportedCompilerFeature
        ) bool {
            unsupported = default(UnsupportedCompilerFeature)
            if streamClr == nil {
                return false
            }
            const InstancePublic = BindingFlags.Public | BindingFlags.Instance
            let getAsyncEnumerator = streamClr.GetMethods(InstancePublic).FirstOrDefault(
                (m MethodInfo) -> m.Name == "GetAsyncEnumerator" && m.GetParameters().Length <= 1
            )
            if getAsyncEnumerator == nil {
                return false
            }
            if CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(getAsyncEnumerator, out unsupported) {
                return true
            }
            let enumeratorType = getAsyncEnumerator.ReturnType
            if CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeFeature(enumeratorType, out unsupported) {
                return true
            }
            if enumeratorType.GetMethod("MoveNextAsync", InstancePublic, nil, Type.EmptyTypes, nil) is {} moveNext &&
                CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(moveNext, out unsupported) {
                return true
            }
            if enumeratorType.GetProperty("Current", InstancePublic) is {} currentProp &&
                CompilerFeatureRequiredMetadata.TryGetUnsupportedPropertyFeature(
                currentProp,
                checkGetter: true,
                checkSetter: false,
                out unsupported
            ) {
                return true
            }
            if enumeratorType.GetMethod("DisposeAsync", InstancePublic, nil, Type.EmptyTypes, nil) is {} disposeAsync &&
                CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(disposeAsync, out unsupported) {
                return true
            }
            return false
        }

        internal func Analyze(
            orderedFunctions ImmutableArray[KeyValuePair[FunctionSymbol, BoundBlockStatement]],
            topLevelStatement BoundBlockStatement,
            types ImmutableArray[StructSymbol],
            existingDiagnostics ImmutableArray[Diagnostic].Builder,
            diagnostics DiagnosticBag
        ) {
            // Pre-seed locations already diagnosed during declaration or type-clause binding to avoid duplicates.
            let reportedLocations = HashSet[TextLocation]()
            let reportedDiagnostics = List[(Location TextLocation, Message string)]()
            for existing in existingDiagnostics {
                if existing.Id == DiagnosticDescriptors.UnsupportedCompilerFeatureRequired.Id {
                    reportedLocations.Add(existing.Location)
                    reportedDiagnostics.Add((existing.Location, existing.Message))
                }
            }
            let analyzer = CompilerFeatureRequiredAnalyzer(diagnostics, reportedLocations, reportedDiagnostics)
            var visitedTopLevel = false
            for pair in orderedFunctions {
                if object.ReferenceEquals(pair.Value, topLevelStatement) {
                    visitedTopLevel = true
                }
                analyzer.AnalyzeBody(pair.Key.Declaration, pair.Value)
            }
            if !visitedTopLevel {
                analyzer.AnalyzeBody(topLevelStatement.Syntax, topLevelStatement)
            }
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
                if !type.StaticInitializerStatements.IsDefaultOrEmpty {
                    for stmt in type.StaticInitializerStatements {
                        analyzer.AnalyzeStatementRoot(stmt.Syntax ?? type.Declaration, stmt)
                    }
                }
            }
        }
    }

    private func AnalyzeBody(anchor SyntaxNode?, body BoundBlockStatement) {
        let saved = currentAnchor
        currentAnchor = anchor
        try {
            VisitStatement(body)
        } finally {
            currentAnchor = saved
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
                if CompilerFeatureRequiredMetadata.TryGetUnsupportedConstructorFeature(
                    ctor.Constructor,
                    out var unsupported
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
                if binOp.Method is {} opMethod && CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(
                    opMethod,
                    out var unsupported
                ) {
                    ReportOnce(location, unsupported)
                }
            }
            case unaryOp is BoundClrUnaryOperatorExpression {
                if CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(unaryOp.Method, out var unsupported) {
                    ReportOnce(location, unsupported)
                }
            }
            case convOp is BoundClrConversionCallExpression {
                if convOp.Method is {} convMethod && CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(
                    convMethod,
                    out var unsupported
                ) {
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
                if defaultExpr.Syntax is CallExpressionSyntax || defaultExpr.Syntax is StructLiteralExpressionSyntax {
                    CheckTypeSymbol(location, defaultExpr.Type)
                }
            }
            case structLit is BoundStructLiteralExpression {
                if structLit.StructType.ClrType != nil {
                    CheckTypeSymbol(location, structLit.StructType)
                }
            }
            case awaitExpr is BoundAwaitExpression {
                CheckAwaitExpression(location, awaitExpr)
            }
            default { }
        }
    }

    private func CheckForRangeCollection(node BoundForRangeStatement) {
        if node.IterationKind != ForRangeKind.PatternEnumerator && node.IterationKind != ForRangeKind.Enumerable {
            return
        }
        let collectionClr = node.Collection.Type.ClrType
        if collectionClr == nil {
            return
        }
        let location = node.Collection.Syntax?.Location ?? node.Syntax?.Location ?? default(TextLocation)
        let getEnumerator = MemberLookup.ResolveGetEnumerator(collectionClr, out _)
        if getEnumerator == nil {
            return
        }
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(getEnumerator, out var unsupported) {
            ReportOnce(location, unsupported)
            return
        }
        let enumeratorType = getEnumerator.ReturnType
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeFeature(enumeratorType, out var enumUnsupported) {
            ReportOnce(location, enumUnsupported)
            return
        }
        const InstancePublic = BindingFlags.Public | BindingFlags.Instance
        if enumeratorType.GetMethod("MoveNext", InstancePublic, nil, Type.EmptyTypes, nil) is {} moveNext &&
            CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(moveNext, out var moveNextUnsupported) {
            ReportOnce(location, moveNextUnsupported)
            return
        }
        if enumeratorType.GetProperty("Current", InstancePublic) is {} currentProp &&
            CompilerFeatureRequiredMetadata.TryGetUnsupportedPropertyFeature(
            currentProp,
            checkGetter: true,
            checkSetter: false,
            out var currentUnsupported
        ) {
            ReportOnce(location, currentUnsupported)
            return
        }
        if enumeratorType.GetMethod("Dispose", InstancePublic, nil, Type.EmptyTypes, nil) is {} dispose &&
            CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(dispose, out var disposeUnsupported) {
            ReportOnce(location, disposeUnsupported)
        }
    }

    private func CheckAwaitForRangeStream(node BoundAwaitForRangeStatement) {
        if TryGetUnsupportedAwaitForRangeFeature(node.Stream.Type.ClrType, out var unsupported) {
            let location = node.Stream.Syntax?.Location ?? node.Syntax?.Location ?? default(TextLocation)
            ReportOnce(location, unsupported)
        }
    }

    private func CheckAwaitExpression(location TextLocation, node BoundAwaitExpression) {
        let awaitableClr = node.Expression.Type.ClrType
        if awaitableClr == nil {
            return
        }
        const InstancePublic = BindingFlags.Public | BindingFlags.Instance
        let getAwaiter = awaitableClr.GetMethod("GetAwaiter", InstancePublic, nil, Type.EmptyTypes, nil)
        if getAwaiter == nil {
            return
        }
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(getAwaiter, out var unsupported) {
            ReportOnce(location, unsupported)
            return
        }
        let awaiterType = getAwaiter.ReturnType
        if CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeFeature(awaiterType, out var awaiterUnsupported) {
            ReportOnce(location, awaiterUnsupported)
            return
        }
        if awaiterType.GetProperty("IsCompleted", InstancePublic) is {} isCompleted &&
            CompilerFeatureRequiredMetadata.TryGetUnsupportedPropertyFeature(
            isCompleted,
            checkGetter: true,
            checkSetter: false,
            out var isCompletedUnsupported
        ) {
            ReportOnce(location, isCompletedUnsupported)
            return
        }
        if awaiterType.GetMethod("GetResult", InstancePublic, nil, Type.EmptyTypes, nil) is {} getResult &&
            CompilerFeatureRequiredMetadata.TryGetUnsupportedMethodFeature(getResult, out var getResultUnsupported) {
            ReportOnce(location, getResultUnsupported)
        }
    }

    private func CheckTypeSymbol(location TextLocation, type TypeSymbol?) {
        if type != nil && CompilerFeatureRequiredMetadata.TryGetUnsupportedTypeSymbolFeature(
            type,
            out var unsupported
        ) {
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
            if existing.Message == message && object.ReferenceEquals(existing.Location.Text, location.Text) &&
                existing.Location.Span.Start >= location.Span.Start &&
                existing.Location.Span.End <= location.Span.End {
                return
            }
        }
        reportedDiagnostics.Add((location, message))
        diagnostics.ReportUnsupportedCompilerFeatureRequired(location, unsupported.SymbolName, unsupported.FeatureName)
    }
}
