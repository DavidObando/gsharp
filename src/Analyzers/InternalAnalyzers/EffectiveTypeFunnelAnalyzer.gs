// <copyright file="EffectiveTypeFunnelAnalyzer.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.InternalAnalyzers

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Analyzers
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable

/// GSA0010 (ADR-0233 Phase 3): enforces that `Cs2Gs.Translator` routes Roslyn
/// expression/operation/declaration type reads and internal projection-table
/// accesses through `EffectiveTypeResolver` or audited
/// `TranslationContext.GetRawCSharp*Type` escape hatches outside members marked
/// `[EffectiveTypeFunnel]`.
///
/// Exemption is per member, never per type.
@GSharpDiagnosticAnalyzer
class EffectiveTypeFunnelAnalyzer : GSharpDiagnosticAnalyzer {
    private var _supportedDiagnostics ImmutableArray[DiagnosticDescriptor] = ImmutableArray.Create(
        DiagnosticDescriptors.TranslatorEffectiveTypeFunnelBypass
    )

    override prop SupportedDiagnostics ImmutableArray[DiagnosticDescriptor] -> _supportedDiagnostics

    override func Initialize(context AnalysisContext) {
        context.ConfigureGeneratedCodeAnalysis(GeneratedCodeAnalysisFlags.None)
        context.EnableConcurrentExecution()
        context.ConfigureScope(AnalyzerScope.MemberBody)
        context.RegisterBoundBodyAction(AnalyzeBlock)
    }

    shared {
        private const FunnelAttributeName string = "EffectiveTypeFunnelAttribute"
        private const TranslatorNamespacePrefix string = "Cs2Gs.Translator"
        private const RoslynNamespace string = "Microsoft.CodeAnalysis"
        private const RoslynCSharpNamespace string = "Microsoft.CodeAnalysis.CSharp"

        private func AnalyzeBlock(context BoundBodyAnalysisContext) {
            let owner = context.OwningSymbol
            if !IsInTranslator(owner) || IsFunnelMember(owner) {
                return
            }
            for block in context.Bodies {
                for node in block.DescendantsAndSelf() {
                    if node is BoundCallOperationExpression call {
                        AnalyzeCallOrMethodGroup(context, call.CalledFunction, call)
                    } else if node is BoundMethodReferenceOperationExpression methodRef {
                        if methodRef.Method is {} target {
                            AnalyzeCallOrMethodGroup(context, target, methodRef)
                        }
                    } else if node is BoundPropertyReferenceOperationExpression propRef {
                        AnalyzePropertyRead(context, propRef)
                    } else if node is BoundPropertyAssignmentExpression propAssign {
                        AnalyzeUserPropertyAccess(
                            context,
                            propAssign,
                            propAssign.Property.ContainingType,
                            propAssign.StructType,
                            propAssign.InterfaceType,
                            propAssign.Receiver?.Type,
                            propAssign.Property.Name,
                            isWrite: true
                        )
                    } else if node is BoundClrPropertyAssignmentExpression clrPropAssign {
                        AnalyzeClrMemberAccess(
                            context,
                            clrPropAssign,
                            clrPropAssign.Member.DeclaringType,
                            clrPropAssign.Receiver?.Type,
                            clrPropAssign.Member.Name,
                            isWrite: true
                        )
                    } else if node is BoundFieldAccessExpression fieldAccess {
                        AnalyzeBackingFieldAccess(
                            context,
                            fieldAccess,
                            fieldAccess.StructType,
                            fieldAccess.InterfaceType,
                            fieldAccess.Receiver?.Type,
                            fieldAccess.Field,
                            isWrite: false
                        )
                    } else if node is BoundFieldAssignmentExpression fieldAssign {
                        AnalyzeBackingFieldAccess(
                            context,
                            fieldAssign,
                            fieldAssign.StructType,
                            fieldAssign.InterfaceType,
                            fieldAssign.ReceiverExpression?.Type ?? fieldAssign.Receiver?.Type,
                            fieldAssign.Field,
                            isWrite: true
                        )
                    } else if node is BoundPropertyPattern propPattern {
                        for patternField in propPattern.Fields {
                            AnalyzePropertyPatternField(context, propPattern.Type, patternField)
                        }
                    }
                }
            }
        }

        private func AnalyzeCallOrMethodGroup(context BoundBodyAnalysisContext, target Symbol, node BoundNode) {
            if !IsForbiddenGetTypeInfoMethod(target, out var ownerName) {
                return
            }
            Report(
                context,
                node,
                "Do not call '$ownerName.GetTypeInfo' directly in Cs2Gs.Translator; query EffectiveTypeResolver or call TranslationContext.GetRawCSharp*Type with a RawRoslynTypeReason"
            )
        }

        private func AnalyzePropertyRead(
            context BoundBodyAnalysisContext,
            propRef BoundPropertyReferenceOperationExpression
        ) {
            if propRef is BoundClrPropertyAccessExpression clrProp {
                AnalyzeClrMemberAccess(
                    context,
                    clrProp,
                    clrProp.Member.DeclaringType,
                    clrProp.Receiver?.Type,
                    clrProp.Member.Name,
                    isWrite: false
                )
            } else if propRef is BoundPropertyAccessExpression userProp {
                AnalyzeUserPropertyAccess(
                    context,
                    userProp,
                    userProp.Property.ContainingType,
                    userProp.StructType,
                    userProp.InterfaceType,
                    userProp.Receiver?.Type,
                    userProp.Property.Name,
                    isWrite: false
                )
            }
        }

        private func AnalyzeBackingFieldAccess(
            context BoundBodyAnalysisContext,
            node BoundNode,
            structType StructSymbol?,
            interfaceType InterfaceSymbol?,
            receiverType TypeSymbol?,
            field FieldSymbol,
            isWrite bool
        ) {
            if ResolveBackingFieldProperty(structType, field, out var propSym) is not{} propName {
                return
            }
            let effectiveOwner = field.ContainingType ??
                (structType as TypeSymbol) ??
                (interfaceType as TypeSymbol) ??
                receiverType
            if context.OwningSymbol is FunctionSymbol accessor &&
                accessor.AssociatedSymbol is PropertySymbol associatedProp &&
                associatedProp.Name == propName &&
                object.ReferenceEquals(Unwrap(associatedProp.ContainingType), Unwrap(effectiveOwner)) {
                return
            }
            if isWrite &&
                propSym != nil &&
                !propSym.HasSetter &&
                context.OwningSymbol is FunctionSymbol ctorFn &&
                ctorFn.Name == ".ctor" &&
                object.ReferenceEquals(Unwrap(ctorFn.ContainingType), Unwrap(effectiveOwner)) {
                return
            }
            AnalyzeUserPropertyAccess(
                context,
                node,
                field.ContainingType,
                structType,
                interfaceType,
                receiverType,
                propName,
                isWrite
            )
        }

        private func ResolveBackingFieldProperty(
            structType StructSymbol?,
            field FieldSymbol,
            out propertySymbol PropertySymbol?
        ) string? {
            propertySymbol = nil
            if structType != nil {
                if !structType.Properties.IsDefaultOrEmpty {
                    for propSym in structType.Properties {
                        if propSym.BackingField != nil && object.ReferenceEquals(propSym.BackingField, field) {
                            propertySymbol = propSym
                            return propSym.Name
                        }
                    }
                }
                if field.IsStatic && !structType.StaticProperties.IsDefaultOrEmpty {
                    for propSym in structType.StaticProperties {
                        if propSym.BackingField != nil && object.ReferenceEquals(propSym.BackingField, field) {
                            propertySymbol = propSym
                            return propSym.Name
                        }
                    }
                }
            }
            let name = field.Name
            const BackingSuffix = ">k__BackingField"
            if name.Length > BackingSuffix.Length + 1 && name[0] == '<' && name.EndsWith(
                BackingSuffix,
                StringComparison.Ordinal
            ) {
                return name.Substring(1, name.Length - BackingSuffix.Length - 1)
            }
            return nil
        }

        private func AnalyzePropertyPatternField(
            context BoundBodyAnalysisContext,
            discriminantType TypeSymbol?,
            patternField BoundPropertyPatternField
        ) {
            if patternField.ClrMember is {} clrMember {
                AnalyzeClrMemberAccess(
                    context,
                    patternField,
                    clrMember.DeclaringType,
                    discriminantType,
                    clrMember.Name,
                    isWrite: false
                )
            } else if patternField.Property is {} propSym {
                let effectiveDiscriminant = patternField.DeclaringType ?? discriminantType
                AnalyzeUserPropertyAccess(
                    context,
                    patternField,
                    propSym.ContainingType,
                    effectiveDiscriminant as StructSymbol,
                    effectiveDiscriminant as InterfaceSymbol,
                    effectiveDiscriminant,
                    propSym.Name,
                    isWrite: false
                )
            }
        }

        private func AnalyzeClrMemberAccess(
            context BoundBodyAnalysisContext,
            node BoundNode,
            declaringClrType Type?,
            receiverType TypeSymbol?,
            memberName string,
            isWrite bool
        ) {
            if !isWrite {
                if TryDescribeForbiddenRoslynClrProperty(declaringClrType, receiverType, memberName) is {} label {
                    Report(
                        context,
                        node,
                        "Do not read '$label' directly in Cs2Gs.Translator; query EffectiveTypeResolver or call TranslationContext.GetRawCSharp*Type with a RawRoslynTypeReason"
                    )
                    return
                }
            }
            if declaringClrType != nil &&
                IsForbiddenProjectionTableProperty(declaringClrType.Namespace, declaringClrType.Name, memberName) {
                ReportProjectionTable(context, node, declaringClrType.Name, memberName, isWrite)
            }
        }

        private func AnalyzeUserPropertyAccess(
            context BoundBodyAnalysisContext,
            node BoundNode,
            containingType TypeSymbol?,
            structType StructSymbol?,
            interfaceType InterfaceSymbol?,
            receiverType TypeSymbol?,
            memberName string,
            isWrite bool
        ) {
            let effectiveOwner = containingType ??
                (structType as TypeSymbol) ??
                (interfaceType as TypeSymbol) ??
                receiverType
            if !isWrite {
                if TryDescribeForbiddenRoslynSymbolProperty(effectiveOwner, receiverType, memberName) is {} label {
                    Report(
                        context,
                        node,
                        "Do not read '$label' directly in Cs2Gs.Translator; query EffectiveTypeResolver or call TranslationContext.GetRawCSharp*Type with a RawRoslynTypeReason"
                    )
                    return
                }
            }
            let ownerUnwrapped = Unwrap(effectiveOwner)
            if ownerUnwrapped != nil &&
                IsForbiddenProjectionTableProperty(
                    ownerUnwrapped.ContainingNamespace,
                    ownerUnwrapped.Name,
                    memberName
                ) {
                ReportProjectionTable(context, node, ownerUnwrapped.Name, memberName, isWrite)
            }
        }

        private func ReportProjectionTable(
            context BoundBodyAnalysisContext,
            node BoundNode,
            ownerName string,
            memberName string,
            isWrite bool
        ) {
            let verb = if isWrite {
                "write"
            } else {
                "read"
            }
            Report(
                context,
                node,
                "Do not $verb projection table '$ownerName.$memberName' directly in Cs2Gs.Translator; route projection state through EffectiveTypeResolver"
            )
        }

        private func Report(context BoundBodyAnalysisContext, node BoundNode, message string) {
            let location = node.Syntax?.Location ?? GetOwnerLocation(context.OwningSymbol)
            context.ReportDiagnostic(
                Diagnostic.Create(DiagnosticDescriptors.TranslatorEffectiveTypeFunnelBypass, location, message)
            )
        }

        private func GetOwnerLocation(symbol Symbol) TextLocation {
            if !symbol.DeclaringSyntaxNodes.IsDefaultOrEmpty {
                return symbol.DeclaringSyntaxNodes[0].Location
            }
            if symbol is FunctionSymbol fn && fn.Declaration is {} fnDecl {
                return fnDecl.Location
            }
            if symbol is PropertySymbol p && p.Declaration is {} propDecl {
                return propDecl.Location
            }
            return default(TextLocation)
        }

        private func IsForbiddenGetTypeInfoMethod(target Symbol, out ownerName string) bool {
            ownerName = "?"
            if target.Name != "GetTypeInfo" {
                return false
            }
            if target is ImportedFunctionSymbol importedFn {
                let clr = importedFn.Method.DeclaringType ?? importedFn.ImportedClass.ClassType
                if IsForbiddenGetTypeInfoOwner(clr.Namespace, clr.Name) {
                    ownerName = clr.Name
                    return true
                }
                return false
            }
            let owner = target.ContainingType
            if owner == nil {
                return false
            }
            if IsForbiddenGetTypeInfoOwner(owner.ContainingNamespace, owner.Name) {
                ownerName = owner.Name
                return true
            }
            return false
        }

        private func IsForbiddenGetTypeInfoOwner(ns string?, name string) bool -> (
            ns == RoslynNamespace && (name == "ModelExtensions" || name == "SemanticModel")
        ) ||
            (ns == RoslynCSharpNamespace && name == "CSharpExtensions") ||
            (ns == TranslatorNamespacePrefix && name == "TranslationContext")

        private func TryDescribeForbiddenRoslynClrProperty(
            declaringClrType Type?,
            receiverType TypeSymbol?,
            memberName string
        ) string? {
            if memberName == "Type" {
                if IsClrType(declaringClrType, RoslynNamespace, "TypeInfo") ||
                    IsSymbolOrDerivesFrom(receiverType, RoslynNamespace, "TypeInfo") {
                    return "TypeInfo.Type"
                }
                if IsClrTypeOrSubtype(declaringClrType, RoslynNamespace, "IOperation") ||
                    IsSymbolOrDerivesFrom(receiverType, RoslynNamespace, "IOperation") {
                    return "IOperation.Type"
                }
                if IsClrTypeOrSubtype(declaringClrType, RoslynNamespace, "ILocalSymbol") ||
                    IsSymbolOrDerivesFrom(receiverType, RoslynNamespace, "ILocalSymbol") {
                    return "ILocalSymbol.Type"
                }
                if IsClrTypeOrSubtype(declaringClrType, RoslynNamespace, "IParameterSymbol") ||
                    IsSymbolOrDerivesFrom(receiverType, RoslynNamespace, "IParameterSymbol") {
                    return "IParameterSymbol.Type"
                }
                if IsClrTypeOrSubtype(declaringClrType, RoslynNamespace, "IFieldSymbol") ||
                    IsSymbolOrDerivesFrom(receiverType, RoslynNamespace, "IFieldSymbol") {
                    return "IFieldSymbol.Type"
                }
                if IsClrTypeOrSubtype(declaringClrType, RoslynNamespace, "IPropertySymbol") ||
                    IsSymbolOrDerivesFrom(receiverType, RoslynNamespace, "IPropertySymbol") {
                    return "IPropertySymbol.Type"
                }
                if IsClrTypeOrSubtype(declaringClrType, RoslynNamespace, "IEventSymbol") ||
                    IsSymbolOrDerivesFrom(receiverType, RoslynNamespace, "IEventSymbol") {
                    return "IEventSymbol.Type"
                }
                return nil
            }
            if memberName == "ConvertedType" {
                if IsClrType(declaringClrType, RoslynNamespace, "TypeInfo") ||
                    IsSymbolOrDerivesFrom(receiverType, RoslynNamespace, "TypeInfo") {
                    return "TypeInfo.ConvertedType"
                }
                return nil
            }
            if memberName == "ReturnType" {
                if IsClrTypeOrSubtype(declaringClrType, RoslynNamespace, "IMethodSymbol") ||
                    IsSymbolOrDerivesFrom(receiverType, RoslynNamespace, "IMethodSymbol") {
                    return "IMethodSymbol.ReturnType"
                }
                return nil
            }
            return nil
        }

        private func TryDescribeForbiddenRoslynSymbolProperty(
            ownerType TypeSymbol?,
            receiverType TypeSymbol?,
            memberName string
        ) string? {
            if memberName == "Type" {
                if IsSymbolOrDerivesFrom(ownerType, RoslynNamespace, "TypeInfo") ||
                    IsSymbolOrDerivesFrom(receiverType, RoslynNamespace, "TypeInfo") {
                    return "TypeInfo.Type"
                }
                if IsSymbolOrDerivesFrom(ownerType, RoslynNamespace, "IOperation") ||
                    IsSymbolOrDerivesFrom(receiverType, RoslynNamespace, "IOperation") {
                    return "IOperation.Type"
                }
                if IsSymbolOrDerivesFrom(ownerType, RoslynNamespace, "ILocalSymbol") ||
                    IsSymbolOrDerivesFrom(receiverType, RoslynNamespace, "ILocalSymbol") {
                    return "ILocalSymbol.Type"
                }
                if IsSymbolOrDerivesFrom(ownerType, RoslynNamespace, "IParameterSymbol") ||
                    IsSymbolOrDerivesFrom(receiverType, RoslynNamespace, "IParameterSymbol") {
                    return "IParameterSymbol.Type"
                }
                if IsSymbolOrDerivesFrom(ownerType, RoslynNamespace, "IFieldSymbol") ||
                    IsSymbolOrDerivesFrom(receiverType, RoslynNamespace, "IFieldSymbol") {
                    return "IFieldSymbol.Type"
                }
                if IsSymbolOrDerivesFrom(ownerType, RoslynNamespace, "IPropertySymbol") ||
                    IsSymbolOrDerivesFrom(receiverType, RoslynNamespace, "IPropertySymbol") {
                    return "IPropertySymbol.Type"
                }
                if IsSymbolOrDerivesFrom(ownerType, RoslynNamespace, "IEventSymbol") ||
                    IsSymbolOrDerivesFrom(receiverType, RoslynNamespace, "IEventSymbol") {
                    return "IEventSymbol.Type"
                }
                return nil
            }
            if memberName == "ConvertedType" {
                if IsSymbolOrDerivesFrom(ownerType, RoslynNamespace, "TypeInfo") ||
                    IsSymbolOrDerivesFrom(receiverType, RoslynNamespace, "TypeInfo") {
                    return "TypeInfo.ConvertedType"
                }
                return nil
            }
            if memberName == "ReturnType" {
                if IsSymbolOrDerivesFrom(ownerType, RoslynNamespace, "IMethodSymbol") ||
                    IsSymbolOrDerivesFrom(receiverType, RoslynNamespace, "IMethodSymbol") {
                    return "IMethodSymbol.ReturnType"
                }
                return nil
            }
            return nil
        }

        private func IsForbiddenProjectionTableProperty(ns string?, ownerName string, memberName string) bool {
            if ns != TranslatorNamespacePrefix {
                return false
            }
            if ownerName == "ManagedReferenceArrayNullableState" {
                return memberName == "ManagedReferenceArrayProjectedCompositeType" ||
                    memberName == "MappedArrayElementByElementType" ||
                    memberName == "ManagedReferenceArrayProjectedMethodByCall" ||
                    memberName == "MethodProjectionEligibility" ||
                    memberName == "ManagedReferenceArrayProjectedLocalType" ||
                    memberName == "ProjectedBaseTypesInProgress" ||
                    memberName == "ProjectedBaseIndex"
            }
            if ownerName == "DocumentTranslationState" {
                return memberName == "ProjectedCallableParameterType" ||
                    memberName == "ProjectedQueryBindingType" ||
                    memberName == "EmittedParameterTypes" ||
                    memberName == "EmittedLocalStorageAcceptsNil" ||
                    memberName == "EmittedLocalGSharpNullability" ||
                    memberName == "FreshLocalArrayPromotedToNullableElement" ||
                    memberName == "EnumerateOnlyNullableElementArrayLocal" ||
                    memberName == "NilableOnlyInEmittedGSharpLocals" ||
                    memberName == "NilableOnlyInEmittedGSharpNodes"
            }
            if ownerName == "ObliviousContainerFlow" {
                return memberName == "Destinations" ||
                    memberName == "LambdaParameters" ||
                    memberName == "Inferred" ||
                    memberName == "AnonymousShapePositions" ||
                    memberName == "FrozenParams"
            }
            return false
        }

        private func IsClrType(clr Type?, ns string, name string) bool -> clr != nil &&
            clr.Namespace == ns &&
            clr.Name == name

        private func IsClrTypeOrSubtype(clr Type?, ns string, name string) bool {
            if clr == nil {
                return false
            }
            var current Type? = clr
            while current != nil {
                if current.Namespace == ns && current.Name == name {
                    return true
                }
                current = current.BaseType
            }
            for iface in clr.GetInterfaces() {
                if iface.Namespace == ns && iface.Name == name {
                    return true
                }
            }
            return false
        }

        private func IsSymbolOrDerivesFrom(type TypeSymbol?, ns string, name string) bool ->
        IsSymbolOrDerivesFromCore(type, ns, name, visited: nil)

        private func IsSymbolOrDerivesFromCore(
            type TypeSymbol?,
            ns string,
            name string,
            visited HashSet[TypeSymbol]?
        ) bool {
            let current = Unwrap(type)
            if current == nil {
                return false
            }
            if current.ContainingNamespace == ns && current.Name == name {
                return true
            }
            if current is ImportedTypeSymbol imported {
                return IsClrTypeOrSubtype(imported.Type, ns, name)
            }
            var seen = visited
            if seen != nil && !seen.Add(current) {
                return false
            }
            if current is StructSymbol s {
                seen ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance){current}
                if s.BaseType != nil && IsSymbolOrDerivesFromCore(s.BaseType, ns, name, seen) {
                    return true
                }
                if !s.Interfaces.IsDefaultOrEmpty {
                    for iface in s.Interfaces {
                        if IsSymbolOrDerivesFromCore(iface, ns, name, seen) {
                            return true
                        }
                    }
                }
                if !s.ImplementedClrInterfaces.IsDefaultOrEmpty {
                    for clrIface in s.ImplementedClrInterfaces {
                        if IsSymbolOrDerivesFromCore(clrIface, ns, name, seen) {
                            return true
                        }
                    }
                }
            } else if current is InterfaceSymbol i {
                seen ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance){current}
                if !i.BaseInterfaces.IsDefaultOrEmpty {
                    for baseIface in i.BaseInterfaces {
                        if IsSymbolOrDerivesFromCore(baseIface, ns, name, seen) {
                            return true
                        }
                    }
                }
                if !i.BaseClrInterfaces.IsDefaultOrEmpty {
                    for baseClrIface in i.BaseClrInterfaces {
                        if IsSymbolOrDerivesFromCore(baseClrIface, ns, name, seen) {
                            return true
                        }
                    }
                }
            } else if current is TypeParameterSymbol tp {
                seen ??= HashSet[TypeSymbol](ReferenceEqualityComparer.Instance){current}
                if tp.ClassConstraint != nil && IsSymbolOrDerivesFromCore(tp.ClassConstraint, ns, name, seen) {
                    return true
                }
                if tp.InterfaceConstraint != nil && IsSymbolOrDerivesFromCore(tp.InterfaceConstraint, ns, name, seen) {
                    return true
                }
                if tp.ClrInterfaceConstraint != nil &&
                    IsSymbolOrDerivesFromCore(tp.ClrInterfaceConstraint, ns, name, seen) {
                    return true
                }
            }
            return false
        }

        private func Unwrap(type TypeSymbol?) TypeSymbol? {
            var current = type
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
                return current
            }
        }

        private func IsInTranslator(symbol Symbol?) bool {
            let ns string? = symbol?.ContainingNamespace
            return ns != nil &&
                (
                    ns == TranslatorNamespacePrefix || ns.StartsWith(
                        TranslatorNamespacePrefix + ".",
                        StringComparison.Ordinal
                    )
                )
        }

        private func IsFunnelMember(member Symbol) bool {
            if HasFunnelAttribute(member) {
                return true
            }
            return member is FunctionSymbol accessor &&
                accessor.AssociatedSymbol != nil &&
                HasFunnelAttribute(accessor.AssociatedSymbol!!)
        }

        private func HasFunnelAttribute(symbol Symbol) bool {
            for attribute in symbol.GetAttributes() {
                if attribute.AttributeClass is {} attrClass &&
                    attrClass.Name == FunnelAttributeName &&
                    attrClass.ContainingNamespace == TranslatorNamespacePrefix {
                    return true
                }
            }
            return false
        }
    }
}
