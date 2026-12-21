// <copyright file="NullabilityImportAdapterAnalyzer.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.InternalAnalyzers

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Reflection

/// GSA0009 (ADR-0193 Phase 5): enforces that `Cs2Gs.Translator` routes every
/// Roslyn `NullableAnnotation` read/comparison/mutation and every
/// `ClrNullabilityState` reference through `[NullabilityImportAdapterMember]`
/// members of `Cs2Gs.Translator.NullabilityImportAdapter`, regardless of the
/// enclosing member's return type.
@GSharpDiagnosticAnalyzer
class NullabilityImportAdapterAnalyzer : GSharpDiagnosticAnalyzer {
    private var _supportedDiagnostics ImmutableArray[DiagnosticDescriptor] = ImmutableArray.Create(
        DiagnosticDescriptors.TranslatorNullabilityImportBypass
    )

    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> _supportedDiagnostics

    override func Initialize(context AnalysisContext) {
        context.ConfigureGeneratedCodeAnalysis(GeneratedCodeAnalysisFlags.None)
        context.EnableConcurrentExecution()
        context.RegisterBoundBodyAction(AnalyzeBlock)
        context.RegisterSymbolAction(
            AnalyzeSymbol,
            SymbolKind.Type,
            SymbolKind.Function,
            SymbolKind.Property,
            SymbolKind.Field,
            SymbolKind.Event,
            SymbolKind.GlobalVariable
        )
    }

    shared {
        private const AdapterAttributeName string = "NullabilityImportAdapterMemberAttribute"
        private const AdapterTypeName string = "NullabilityImportAdapter"
        private const TranslatorNamespacePrefix string = "Cs2Gs.Translator"
        private const RoslynNamespace string = "Microsoft.CodeAnalysis"
        private const CoreSymbolsNamespace string = "GSharp.Core.CodeAnalysis.Symbols"
        private const NullableAnnotationTypeName string = "NullableAnnotation"
        private const ClrNullabilityStateTypeName string = "ClrNullabilityState"

        // Read internal properties on BoundBaseInterfaceCallExpression and InterfaceSymbol
        // via cached reflection so the analyzer compiles against the pinned N-1 GSharp.Core.dll.
        private let BaseInterfaceCallMethodTypeArgumentsProperty PropertyInfo? =
        typeof(BoundBaseInterfaceCallExpression).GetProperty(
            "MethodTypeArguments",
            BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic
        )
        private let InterfaceEnclosingTypeArgumentsProperty PropertyInfo? = typeof(InterfaceSymbol).GetProperty(
            "EnclosingTypeArguments",
            BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic
        )
        private let TypeSymbolGetWrappedTypesMethod MethodInfo? = typeof(TypeSymbol).GetMethod(
            "GetWrappedTypes",
            BindingFlags.Static | BindingFlags.NonPublic
        )

        private func AnalyzeBlock(context BoundBodyAnalysisContext) {
            let owner = context.OwningSymbol
            if !IsInTranslator(owner) || IsExemptAdapterMember(owner) {
                return
            }
            for block in context.Bodies {
                let reportedNodes = HashSet[BoundNode](ReferenceEqualityComparer.Instance)
                let deferredVarDecls = List[BoundVariableDeclaration]()
                for node in block.DescendantsAndSelf() {
                    if node is BoundPropertyReferenceOperationExpression propRef {
                        CheckExpressionType(context, propRef, propRef.Type, "property read", reportedNodes)
                        if !reportedNodes.Contains(propRef) {
                            if propRef is BoundPropertyAccessExpression propAccess && propAccess.Receiver == nil {
                                CheckStaticQualifierTypes(
                                    context,
                                    propRef,
                                    propAccess.StructType,
                                    propAccess.InterfaceType,
                                    reportedNodes
                                )
                            } else if propRef is BoundClrPropertyAccessExpression clrPropAccess &&
                                clrPropAccess.Receiver == nil {
                                CheckClrStaticQualifier(
                                    context,
                                    propRef,
                                    clrPropAccess.StaticContainerType,
                                    clrPropAccess.Member.DeclaringType,
                                    reportedNodes
                                )
                            }
                        }
                    } else if node is BoundPropertyAssignmentExpression propAssign {
                        CheckExpressionType(context, propAssign, propAssign.Type, "property assignment", reportedNodes)
                        if !reportedNodes.Contains(propAssign) && propAssign.Receiver == nil {
                            CheckStaticQualifierTypes(
                                context,
                                propAssign,
                                propAssign.StructType,
                                propAssign.InterfaceType,
                                reportedNodes
                            )
                        }
                    } else if node is BoundClrPropertyAssignmentExpression clrPropAssign {
                        CheckExpressionType(
                            context,
                            clrPropAssign,
                            clrPropAssign.Type,
                            "property assignment",
                            reportedNodes
                        )
                        if !reportedNodes.Contains(clrPropAssign) && clrPropAssign.Receiver == nil {
                            CheckClrStaticQualifier(
                                context,
                                clrPropAssign,
                                clrPropAssign.StaticContainerType,
                                clrPropAssign.Member.DeclaringType,
                                reportedNodes
                            )
                        }
                    } else if node is BoundFieldAccessExpression fieldRef {
                        CheckExpressionType(context, fieldRef, fieldRef.Type, "field read", reportedNodes)
                        if !reportedNodes.Contains(fieldRef) && fieldRef.Receiver == nil {
                            CheckStaticQualifierTypes(
                                context,
                                fieldRef,
                                fieldRef.StructType,
                                fieldRef.InterfaceType,
                                reportedNodes
                            )
                        }
                    } else if node is BoundFieldAssignmentExpression fieldAssign {
                        CheckExpressionType(context, fieldAssign, fieldAssign.Type, "field assignment", reportedNodes)
                        if !reportedNodes.Contains(fieldAssign) &&
                            fieldAssign.Receiver == nil &&
                            fieldAssign.ReceiverExpression == nil {
                            CheckStaticQualifierTypes(
                                context,
                                fieldAssign,
                                fieldAssign.StructType,
                                fieldAssign.InterfaceType,
                                reportedNodes
                            )
                        }
                    } else if node is BoundEventSubscriptionExpression eventSub {
                        CheckExpressionType(context, eventSub, eventSub.EventType, "event subscription", reportedNodes)
                        if !reportedNodes.Contains(eventSub) && eventSub.Receiver == nil {
                            CheckExpressionType(
                                context,
                                eventSub,
                                eventSub.StructType,
                                "static qualifier",
                                reportedNodes
                            )
                        }
                    } else if node is BoundClrEventSubscriptionExpression clrEventSub {
                        if clrEventSub.Receiver == nil {
                            CheckClrStaticQualifier(
                                context,
                                clrEventSub,
                                clrEventSub.EventContainingType,
                                clrEventSub.Event.DeclaringType,
                                reportedNodes
                            )
                        }
                    } else if node is BoundPropertyPatternField patternField {
                        CheckExpressionType(context, patternField, patternField.Type, "property pattern", reportedNodes)
                    } else if node is BoundLiteralExpression literal {
                        CheckExpressionType(context, literal, literal.Type, "enum reference", reportedNodes)
                    } else if node is BoundDefaultExpression defaultExpr &&
                        defaultExpr.Syntax is DefaultExpressionSyntax {
                        CheckExpressionType(context, defaultExpr, defaultExpr.Type, "default expression", reportedNodes)
                    } else if node is BoundIsExpression isExpr {
                        if isExpr.TypeOperand is {} operand {
                            CheckExpressionType(context, isExpr, operand, "is", reportedNodes)
                        }
                    } else if node is BoundAsExpression asExpr {
                        CheckExpressionType(context, asExpr, asExpr.TargetType, "as", reportedNodes)
                    } else if node is BoundTypePattern typePattern {
                        CheckExpressionType(context, typePattern, typePattern.TargetType, "pattern", reportedNodes)
                    } else if node is BoundConversionExpression conversion && IsExplicitCast(conversion) {
                        CheckExpressionType(context, conversion, conversion.Type, "cast", reportedNodes)
                    } else if node is BoundTypeOfExpression typeOfExpr {
                        CheckExpressionType(context, typeOfExpr, typeOfExpr.OperandType, "typeof", reportedNodes)
                    } else if node is BoundConstructorCallExpression ctorCall {
                        CheckExpressionType(context, ctorCall, ctorCall.Type, "constructor call", reportedNodes)
                    } else if node is BoundClrConstructorCallExpression clrCtorCall {
                        CheckExpressionType(context, clrCtorCall, clrCtorCall.Type, "constructor call", reportedNodes)
                    } else if node is BoundStructLiteralExpression structLiteral {
                        CheckExpressionType(
                            context,
                            structLiteral,
                            structLiteral.Type,
                            "object creation",
                            reportedNodes
                        )
                    } else if node is BoundArrayCreationExpression arrayCreation {
                        CheckExpressionType(
                            context,
                            arrayCreation,
                            arrayCreation.ElementType,
                            "array creation",
                            reportedNodes
                        )
                    } else if node is BoundMapLiteralExpression mapLiteral {
                        CheckExpressionType(context, mapLiteral, mapLiteral.MapType, "map creation", reportedNodes)
                    } else if node is BoundBaseClassCallExpression baseCall {
                        CheckExpressionType(context, baseCall, baseCall.BaseClass, "base call", reportedNodes)
                        if !baseCall.MethodTypeArguments.IsDefaultOrEmpty {
                            for arg in baseCall.MethodTypeArguments {
                                CheckExpressionType(context, baseCall, arg, "type argument", reportedNodes)
                            }
                        }
                    } else if node is BoundMethodGroupExpression methodGroup {
                        if methodGroup.StaticOwnerType is {} staticOwner {
                            CheckExpressionType(context, methodGroup, staticOwner, "method group", reportedNodes)
                        }
                        if !methodGroup.MethodTypeArguments.IsDefaultOrEmpty {
                            for arg in methodGroup.MethodTypeArguments {
                                CheckExpressionType(context, methodGroup, arg, "type argument", reportedNodes)
                            }
                        }
                    } else if node is BoundClrMethodGroupExpression clrMethodGroup {
                        if clrMethodGroup.Receiver == nil {
                            CheckClrStaticQualifier(
                                context,
                                clrMethodGroup,
                                nil,
                                clrMethodGroup.DeclaringType ?? clrMethodGroup.ResolvedMethod?.DeclaringType,
                                reportedNodes
                            )
                        }
                    } else if node is BoundCallOperationExpression call {
                        if IsWithNullableAnnotationCall(call) {
                            ReportBody(
                                context,
                                call,
                                NullableAnnotationTypeName,
                                "WithNullableAnnotation call",
                                reportedNodes
                            )
                        } else {
                            CheckTypeArguments(context, call, reportedNodes)
                        }
                    } else if node is BoundVariableDeclaration varDecl {
                        if varDecl.Initializer == nil {
                            CheckExpressionType(
                                context,
                                varDecl,
                                varDecl.Variable.Type,
                                "local declaration",
                                reportedNodes
                            )
                        } else {
                            deferredVarDecls.Add(varDecl)
                        }
                    }
                }
                for varDecl in deferredVarDecls {
                    if !HasReportedDescendant(varDecl.Initializer!!, reportedNodes) {
                        CheckExpressionType(context, varDecl, varDecl.Variable.Type, "local declaration", reportedNodes)
                    }
                }
            }
        }

        private func HasReportedDescendant(root BoundNode, reportedNodes HashSet[BoundNode]) bool {
            if reportedNodes.Count == 0 {
                return false
            }
            for descendant in root.DescendantsAndSelf() {
                if reportedNodes.Contains(descendant) {
                    return true
                }
            }
            return false
        }

        private func AnalyzeSymbol(context SymbolAnalysisContext) {
            let symbol = context.Symbol
            if !IsInTranslator(symbol) || IsExemptAdapterMember(symbol) {
                return
            }
            switch symbol {
                case structSym is StructSymbol {
                    let location = structSym.Declaration?.Location ?? default(TextLocation)
                    CheckTypeParameters(context, location, structSym.TypeParameters)
                    CheckSymbolType(context, location, structSym.BaseType, "base type")
                    if !structSym.Interfaces.IsDefaultOrEmpty {
                        for iface in structSym.Interfaces {
                            CheckSymbolType(context, location, iface, "implemented interface")
                        }
                    }
                    if !structSym.ImplementedClrInterfaces.IsDefaultOrEmpty {
                        for clrIface in structSym.ImplementedClrInterfaces {
                            CheckSymbolType(context, location, clrIface, "implemented interface")
                        }
                    }
                }
                case delegateSym is DelegateTypeSymbol {
                    let location = delegateSym.Declaration?.Location ?? default(TextLocation)
                    CheckTypeParameters(context, location, delegateSym.TypeParameters)
                    CheckSymbolType(context, location, delegateSym.ReturnType, "delegate return type")
                    for param in delegateSym.Parameters {
                        CheckSymbolType(context, location, param.Type, "delegate parameter")
                    }
                }
                case ifaceSym is InterfaceSymbol {
                    let ifaceLocation = ifaceSym.Declaration.Location
                    CheckTypeParameters(context, ifaceLocation, ifaceSym.TypeParameters)
                    if !ifaceSym.BaseInterfaces.IsDefaultOrEmpty {
                        for baseIface in ifaceSym.BaseInterfaces {
                            CheckSymbolType(context, ifaceLocation, baseIface, "base interface")
                        }
                    }
                    if !ifaceSym.BaseClrInterfaces.IsDefaultOrEmpty {
                        for baseClrIface in ifaceSym.BaseClrInterfaces {
                            CheckSymbolType(context, ifaceLocation, baseClrIface, "base interface")
                        }
                    }
                    for method in ifaceSym.Methods {
                        if method.Declaration?.Body == nil {
                            let location = method.Declaration?.Location ?? ifaceLocation
                            CheckTypeParameters(context, location, method.TypeParameters)
                            CheckSymbolType(context, location, method.Type, "interface method return type")
                            for param in method.Parameters {
                                CheckSymbolType(context, location, param.Type, "interface method parameter")
                            }
                        }
                    }
                    for method in ifaceSym.StaticMethods {
                        if method.Declaration?.Body == nil {
                            let location = method.Declaration?.Location ?? ifaceLocation
                            CheckTypeParameters(context, location, method.TypeParameters)
                            CheckSymbolType(context, location, method.Type, "interface method return type")
                            for param in method.Parameters {
                                CheckSymbolType(context, location, param.Type, "interface method parameter")
                            }
                        }
                    }
                    for propSym in ifaceSym.Properties {
                        let location = propSym.Declaration?.Location ?? ifaceLocation
                        CheckSymbolType(context, location, propSym.Type, "interface property type")
                        for param in propSym.Parameters {
                            CheckSymbolType(context, location, param.Type, "interface indexer parameter")
                        }
                    }
                    for eventSym in ifaceSym.Events {
                        let location = eventSym.Declaration?.Location ?? ifaceLocation
                        CheckSymbolType(context, location, eventSym.Type, "interface event type")
                    }
                }
                case funcSym is FunctionSymbol {
                    if funcSym.AssociatedSymbol is PropertySymbol {
                        return
                    }
                    let location = funcSym.Declaration?.Location ?? default(TextLocation)
                    CheckTypeParameters(context, location, funcSym.TypeParameters)
                    CheckSymbolType(context, location, funcSym.Type, "return type")
                    for param in funcSym.Parameters {
                        CheckSymbolType(context, location, param.Type, "parameter")
                    }
                }
                case propSym is PropertySymbol {
                    let location = propSym.Declaration?.Location ?? default(TextLocation)
                    CheckSymbolType(context, location, propSym.Type, "property type")
                    for param in propSym.Parameters {
                        CheckSymbolType(context, location, param.Type, "indexer parameter")
                    }
                }
                case fieldSym is FieldSymbol {
                    let location = fieldSym.Declaration?.Location ?? default(TextLocation)
                    CheckSymbolType(context, location, fieldSym.Type, "field type")
                }
                case eventSym is EventSymbol {
                    let location = eventSym.Declaration?.Location ?? default(TextLocation)
                    CheckSymbolType(context, location, eventSym.Type, "event type")
                }
                case globalSym is GlobalVariableSymbol {
                    let location = if !globalSym.DeclaringSyntaxNodes.IsDefaultOrEmpty {
                        globalSym.DeclaringSyntaxNodes[0].Location
                    } else {
                        default(TextLocation)
                    }
                    CheckSymbolType(context, location, globalSym.Type, "global variable type")
                }
            }
        }

        private func CheckTypeParameters(
            context SymbolAnalysisContext,
            location TextLocation,
            typeParameters ImmutableArray[TypeParameterSymbol]
        ) {
            if typeParameters.IsDefaultOrEmpty {
                return
            }
            for tp in typeParameters {
                CheckSymbolType(context, location, tp.ClassConstraint, "generic constraint")
                CheckSymbolType(context, location, tp.InterfaceConstraint, "generic constraint")
                CheckSymbolType(context, location, tp.ClrInterfaceConstraint, "generic constraint")
            }
        }

        private func CheckTypeArguments(
            context BoundBodyAnalysisContext,
            call BoundCallOperationExpression,
            reportedNodes HashSet[BoundNode]
        ) {
            if call is BoundCallExpression userCall {
                CheckStaticQualifierTypes(
                    context,
                    call,
                    userCall.StaticGenericOwnerType,
                    userCall.StaticGenericInterfaceOwnerType,
                    reportedNodes
                )
                if !reportedNodes.Contains(call) && !userCall.MethodTypeArguments.IsDefaultOrEmpty {
                    for arg in userCall.MethodTypeArguments {
                        CheckExpressionType(context, call, arg, "type argument", reportedNodes)
                    }
                }
            } else if call is BoundUserInstanceCallExpression instCall {
                if !instCall.MethodTypeArguments.IsDefaultOrEmpty {
                    for arg in instCall.MethodTypeArguments {
                        CheckExpressionType(context, call, arg, "type argument", reportedNodes)
                    }
                }
            } else if call is BoundBaseInterfaceCallExpression baseIfaceCall {
                CheckExpressionType(context, call, baseIfaceCall.Interface, "base interface call", reportedNodes)
                let baseIfaceArgs = GetBaseInterfaceCallMethodTypeArguments(baseIfaceCall)
                if !reportedNodes.Contains(call) && !baseIfaceArgs.IsDefaultOrEmpty {
                    for arg in baseIfaceArgs {
                        CheckExpressionType(context, call, arg, "type argument", reportedNodes)
                    }
                }
            } else if call is BoundImportedCallExpression importedCall {
                CheckClrStaticQualifier(
                    context,
                    call,
                    importedCall.StaticContainerType,
                    importedCall.Function.Method.DeclaringType,
                    reportedNodes
                )
                if !reportedNodes.Contains(call) && !importedCall.TypeArgumentSymbols.IsDefaultOrEmpty {
                    for arg in importedCall.TypeArgumentSymbols {
                        if arg != nil {
                            CheckExpressionType(context, call, arg, "type argument", reportedNodes)
                        }
                    }
                }
            } else if call is BoundClrStaticCallExpression clrStaticCall {
                CheckClrStaticQualifier(context, call, nil, clrStaticCall.Method.DeclaringType, reportedNodes)
            } else if call is BoundImportedInstanceCallExpression importedInstCall {
                if !importedInstCall.TypeArgumentSymbols.IsDefaultOrEmpty {
                    for arg in importedInstCall.TypeArgumentSymbols {
                        if arg != nil {
                            CheckExpressionType(context, call, arg, "type argument", reportedNodes)
                        }
                    }
                }
            } else if call is BoundConstrainedStaticCallExpression constrainedCall {
                if !constrainedCall.TypeArgumentSymbols.IsDefaultOrEmpty {
                    for arg in constrainedCall.TypeArgumentSymbols {
                        if arg != nil {
                            CheckExpressionType(context, call, arg, "type argument", reportedNodes)
                        }
                    }
                }
            }
        }

        private func CheckStaticQualifierTypes(
            context BoundBodyAnalysisContext,
            node BoundNode,
            structType TypeSymbol?,
            interfaceType TypeSymbol?,
            reportedNodes HashSet[BoundNode]
        ) {
            if structType != nil {
                CheckExpressionType(context, node, structType, "static qualifier", reportedNodes)
            }
            if !reportedNodes.Contains(node) && interfaceType != nil {
                CheckExpressionType(context, node, interfaceType, "static qualifier", reportedNodes)
            }
        }

        private func CheckClrStaticQualifier(
            context BoundBodyAnalysisContext,
            node BoundNode,
            containerType TypeSymbol?,
            declaringClrType Type?,
            reportedNodes HashSet[BoundNode]
        ) {
            if containerType != nil {
                CheckExpressionType(context, node, containerType, "static qualifier", reportedNodes)
            }
            if !reportedNodes.Contains(node) &&
                declaringClrType is {} clr &&
                TryGetForbiddenClrTypeName(clr) is {} forbiddenName {
                ReportBody(context, node, forbiddenName, "static qualifier", reportedNodes)
            }
        }

        private func GetBaseInterfaceCallMethodTypeArguments(call BoundBaseInterfaceCallExpression) ImmutableArray[
            TypeSymbol
        ] {
            if BaseInterfaceCallMethodTypeArgumentsProperty?.GetValue(call) is ImmutableArray[TypeSymbol]args {
                return args
            }
            return ImmutableArray[TypeSymbol].Empty
        }

        private func GetInterfaceEnclosingTypeArguments(iface InterfaceSymbol) ImmutableArray[TypeSymbol] {
            if InterfaceEnclosingTypeArgumentsProperty?.GetValue(iface) is ImmutableArray[TypeSymbol]args {
                return args
            }
            return ImmutableArray[TypeSymbol].Empty
        }

        private func IsWithNullableAnnotationCall(call BoundCallOperationExpression) bool {
            let target = call.CalledFunction
            if target.Name != "WithNullableAnnotation" {
                return false
            }
            let owner = target.ContainingType
            if owner == nil {
                return false
            }
            let ns string? = owner.ContainingNamespace
            return ns == RoslynNamespace
        }

        private func CheckExpressionType(
            context BoundBodyAnalysisContext,
            node BoundNode,
            type TypeSymbol?,
            form string,
            reportedNodes HashSet[BoundNode]
        ) {
            if TryGetForbiddenTypeName(type) is {} forbiddenName {
                ReportBody(context, node, forbiddenName, form, reportedNodes)
            }
        }

        private func ReportBody(
            context BoundBodyAnalysisContext,
            node BoundNode,
            forbiddenName string,
            form string,
            reportedNodes HashSet[BoundNode]
        ) {
            reportedNodes.Add(node)
            let location = node.Syntax?.Location ?? default(TextLocation)
            context.ReportDiagnostic(
                Diagnostic.Create(
                    DiagnosticDescriptors.TranslatorNullabilityImportBypass,
                    location,
                    BuildMessage(forbiddenName, form)
                )
            )
        }

        private func CheckSymbolType(
            context SymbolAnalysisContext,
            location TextLocation,
            type TypeSymbol?,
            form string
        ) {
            if TryGetForbiddenTypeName(type) is {} forbiddenName {
                context.ReportDiagnostic(
                    Diagnostic.Create(
                        DiagnosticDescriptors.TranslatorNullabilityImportBypass,
                        location,
                        BuildMessage(forbiddenName, form)
                    )
                )
            }
        }

        private func BuildMessage(forbiddenName string, form string) string ->
        "Do not use '$forbiddenName' directly via $form in Cs2Gs.Translator; route nullability spelling and queries through NullabilityImportAdapter"

        private func IsExplicitCast(conversion BoundConversionExpression) bool {
            if conversion.Syntax is CallExpressionSyntax call {
                return call.ConversionTypeClause != nil ||
                    (call.Identifier.ValueText == "cast" && call.TypeArgumentList != nil)
            }
            return false
        }

        private func TryGetForbiddenTypeName(type TypeSymbol?) string? -> TryGetForbiddenTypeNameCore(
            type,
            visited: nil
        )

        private func TryGetForbiddenTypeNameCore(type TypeSymbol?, visited HashSet[TypeSymbol]?) string? {
            if type == nil {
                return nil
            }
            var current TypeSymbol? = type
            while true {
                if current is NullableTypeSymbol nullable {
                    current = nullable.UnderlyingType
                    continue
                }
                if current is PlatformTypeSymbol platform {
                    current = platform.UnderlyingType
                    continue
                }
                if current is NullabilityAnnotatedTypeSymbol annotated {
                    current = annotated.BaseType
                    continue
                }
                if current is ByRefTypeSymbol byRef {
                    current = byRef.PointeeType
                    continue
                }
                if current is PointerTypeSymbol pointer {
                    current = pointer.PointeeType
                    continue
                }
                if current is PinnedTypeSymbol pinned {
                    current = pinned.UnderlyingType
                    continue
                }
                if current is ArrayTypeSymbol array {
                    current = array.ElementType
                    continue
                }
                if current is SliceTypeSymbol slice {
                    current = slice.ElementType
                    continue
                }
                if current is RectangularArrayTypeSymbol rectangular {
                    current = rectangular.ElementType
                    continue
                }
                if current is SequenceTypeSymbol seq {
                    current = seq.ElementType
                    continue
                }
                if current is AsyncSequenceTypeSymbol asyncSeq {
                    current = asyncSeq.ElementType
                    continue
                }
                if current is ChannelTypeSymbol ch {
                    current = ch.ElementType
                    continue
                }
                break
            }
            if current == nil {
                return nil
            }
            let name = current.Name
            let ns string? = current.ContainingNamespace
            let shortName = GetShortElementTypeName(name, ns)
            if (shortName == NullableAnnotationTypeName && ns == RoslynNamespace) ||
                name == RoslynNamespace +
                "." +
                NullableAnnotationTypeName {
                return NullableAnnotationTypeName
            }
            if (shortName == ClrNullabilityStateTypeName && ns == CoreSymbolsNamespace) ||
                name == CoreSymbolsNamespace +
                "." +
                ClrNullabilityStateTypeName {
                return ClrNullabilityStateTypeName
            }
            var seen = visited
            if seen != nil && !seen.Add(current) {
                return nil
            }
            if current is MapTypeSymbol mapType {
                seen ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance){current}
                return TryGetForbiddenTypeNameCore(mapType.KeyType, seen) ??
                    TryGetForbiddenTypeNameCore(mapType.ValueType, seen)
            }
            if current is TupleTypeSymbol tuple {
                seen ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance){current}
                for elem in tuple.ElementTypes {
                    if TryGetForbiddenTypeNameCore(elem, seen) is {} found {
                        return found
                    }
                }
                return nil
            }
            if current is FunctionTypeSymbol fnType {
                seen ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance){current}
                if TryGetForbiddenTypeNameCore(fnType.ReturnType, seen) is {} found {
                    return found
                }
                for paramType in fnType.ParameterTypes {
                    if TryGetForbiddenTypeNameCore(paramType, seen) is {} found {
                        return found
                    }
                }
                return nil
            }
            if current is FunctionPointerTypeSymbol fnPtr {
                seen ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance){current}
                if TryGetForbiddenTypeNameCore(fnPtr.ReturnType, seen) is {} found {
                    return found
                }
                for paramType in fnPtr.ParameterTypes {
                    if TryGetForbiddenTypeNameCore(paramType, seen) is {} found {
                        return found
                    }
                }
                return nil
            }
            if current is StructSymbol s {
                if !s.EnclosingTypeArguments.IsDefaultOrEmpty || !s.TypeArguments.IsDefaultOrEmpty {
                    seen ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance){current}
                    if !s.EnclosingTypeArguments.IsDefaultOrEmpty {
                        for arg in s.EnclosingTypeArguments {
                            if TryGetForbiddenTypeNameCore(arg, seen) is {} found {
                                return found
                            }
                        }
                    }
                    if !s.TypeArguments.IsDefaultOrEmpty {
                        for arg in s.TypeArguments {
                            if TryGetForbiddenTypeNameCore(arg, seen) is {} found {
                                return found
                            }
                        }
                    }
                }
            } else if current is InterfaceSymbol i {
                let enclosingArgs = GetInterfaceEnclosingTypeArguments(i)
                if !enclosingArgs.IsDefaultOrEmpty || !i.TypeArguments.IsDefaultOrEmpty {
                    seen ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance){current}
                    if !enclosingArgs.IsDefaultOrEmpty {
                        for arg in enclosingArgs {
                            if TryGetForbiddenTypeNameCore(arg, seen) is {} found {
                                return found
                            }
                        }
                    }
                    if !i.TypeArguments.IsDefaultOrEmpty {
                        for arg in i.TypeArguments {
                            if TryGetForbiddenTypeNameCore(arg, seen) is {} found {
                                return found
                            }
                        }
                    }
                }
            } else if current is DelegateTypeSymbol d {
                if !d.TypeArguments.IsDefaultOrEmpty {
                    seen ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance){current}
                    for arg in d.TypeArguments {
                        if TryGetForbiddenTypeNameCore(arg, seen) is {} found {
                            return found
                        }
                    }
                }
            } else {
                let typeArgs = current.ConstructedTypeArguments
                if !typeArgs.IsDefaultOrEmpty {
                    seen ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance){current}
                    for arg in typeArgs {
                        if TryGetForbiddenTypeNameCore(arg, seen) is {} found {
                            return found
                        }
                    }
                } else if GetWrappedTypes(current) is {} wrappedTypes {
                    var initialized = false
                    for wrapped in wrappedTypes {
                        if !initialized {
                            seen ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance){current}
                            initialized = true
                        }
                        if TryGetForbiddenTypeNameCore(wrapped, seen) is {} found {
                            return found
                        }
                    }
                    if !initialized &&
                        current is ImportedTypeSymbol imported &&
                        TryGetForbiddenClrTypeName(imported.Type) is {} found {
                        return found
                    }
                } else if current is ImportedTypeSymbol imported &&
                    TryGetForbiddenClrTypeName(imported.Type) is {} found {
                    return found
                }
            }
            return nil
        }

        private func GetWrappedTypes(type TypeSymbol) IEnumerable[
            TypeSymbol
        ]? -> TypeSymbolGetWrappedTypesMethod?.Invoke(nil, []object? {type}) as IEnumerable[TypeSymbol]

        private func GetShortElementTypeName(name string, ns string?) string {
            var trimmed = name
            while trimmed.Length > 0 {
                if trimmed.EndsWith("[]", StringComparison.Ordinal) {
                    trimmed = trimmed.Substring(0, trimmed.Length - 2)
                    continue
                }
                if trimmed.EndsWith("[*]", StringComparison.Ordinal) {
                    trimmed = trimmed.Substring(0, trimmed.Length - 3)
                    continue
                }
                if trimmed.EndsWith("]", StringComparison.Ordinal) {
                    let openBracket = trimmed.LastIndexOf('[')
                    if openBracket > 0 && IsArrayRankSuffix(trimmed, openBracket) {
                        trimmed = trimmed.Substring(0, openBracket)
                        continue
                    }
                }
                let last = trimmed[trimmed.Length - 1]
                if last == '*' || last == '&' {
                    trimmed = trimmed.Substring(0, trimmed.Length - 1)
                    continue
                }
                break
            }
            if ns != nil && trimmed.Length > ns.Length + 1 && trimmed.StartsWith(ns, StringComparison.Ordinal) &&
                trimmed[ns.Length] == '.' {
                trimmed = trimmed.Substring(ns.Length + 1)
            }
            let nestedSep = trimmed.LastIndexOf('+')
            if nestedSep >= 0 && nestedSep + 1 < trimmed.Length {
                trimmed = trimmed.Substring(nestedSep + 1)
            }
            return trimmed
        }

        private func IsArrayRankSuffix(text string, openBracket int32) bool {
            for var i = openBracket + 1; i < text.Length - 1; i++ {
                if text[i] != ',' {
                    return false
                }
            }
            return true
        }

        private func TryGetForbiddenClrTypeName(clr Type) string? {
            if clr.Name == NullableAnnotationTypeName && clr.Namespace == RoslynNamespace {
                return NullableAnnotationTypeName
            }
            if clr.Name == ClrNullabilityStateTypeName && clr.Namespace == CoreSymbolsNamespace {
                return ClrNullabilityStateTypeName
            }
            if clr.HasElementType && clr.GetElementType() is {} elem {
                if TryGetForbiddenClrTypeName(elem) is {} found {
                    return found
                }
            }
            if clr.IsGenericType {
                for arg in clr.GetGenericArguments() {
                    if TryGetForbiddenClrTypeName(arg) is {} found {
                        return found
                    }
                }
            }
            return nil
        }

        private func IsInTranslator(symbol Symbol?) bool {
            let ns string? = if symbol is DelegateTypeSymbol delegateSym && !string.IsNullOrEmpty(
                delegateSym.PackageName
            ) {
                delegateSym.PackageName
            } else {
                symbol?.ContainingNamespace
            }
            return ns != nil &&
                (
                    ns == TranslatorNamespacePrefix || ns.StartsWith(
                        TranslatorNamespacePrefix + ".",
                        StringComparison.Ordinal
                    )
                )
        }

        private func IsExemptAdapterMember(member Symbol) bool {
            if !IsDirectAdapterMember(member) {
                return false
            }
            if HasAdapterMemberAttribute(member) {
                return true
            }
            return member is FunctionSymbol accessor &&
                accessor.AssociatedSymbol != nil &&
                HasAdapterMemberAttribute(accessor.AssociatedSymbol!!)
        }

        private func IsDirectAdapterMember(member Symbol) bool {
            let owner = member.ContainingType
            return owner is StructSymbol s &&
                s.ContainingNamespace == TranslatorNamespacePrefix &&
                s.Name == AdapterTypeName
        }

        private func HasAdapterMemberAttribute(symbol Symbol) bool {
            for attribute in symbol.GetAttributes() {
                if attribute.AttributeClass?.Name == AdapterAttributeName {
                    return true
                }
            }
            return false
        }
    }
}
