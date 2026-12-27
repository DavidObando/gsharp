// <copyright file="LambdaEnclosingTypeParameterCollector.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Collections.Immutable

/// Walks a lambda body and gathers every
/// (cref:TypeParameterSymbol) it references (through expression types,
/// declared-local types, type arguments, `is`/pattern target types,
/// `typeof`/`sizeof` operands, and an implicit static-owner-type
/// reference). Issue #2118 uses the result to promote non-capturing lambdas
/// to generic static methods; issue #2894 uses it to reify capturing display
/// classes. Nested ordinary lambda bodies are included because the outer
/// lambda materializes their constructed display classes. Mirrors the node
/// coverage of `LambdaBinder.EnclosingTypeParameterReferenceWalker` but
/// accumulates all references instead of stopping at the first.
internal class LambdaEnclosingTypeParameterCollector : BoundTreeWalker {
    private let sink List[TypeParameterSymbol]
    private let getPromotedExtras((FunctionSymbol) -> ImmutableArray[TypeParameterSymbol])?

    private init(
        sink List[TypeParameterSymbol],
        getPromotedExtras((FunctionSymbol) -> ImmutableArray[TypeParameterSymbol])?
    ) {
        this.sink = sink
        this.getPromotedExtras = getPromotedExtras
    }

    override func VisitExpression(node BoundExpression?) {
        if node == nil {
            return
        }
        // Issue #4223: a nested GENERIC local function/lambda's own `.Type`
        // (its delegate/function-literal shape) mentions its OWN declared type
        // parameters, not just any enclosing ones it references. Collecting
        // those unfiltered would falsely promote the OUTER literal as if it
        // referenced them too. Filter them out here; the nested literal's own
        // references to a TRULY enclosing parameter are still visited below —
        // only a non-generic nested literal's body is walked directly, but a
        // generic one's own type parameters can never be enclosing ones by
        // construction, so no legitimate reference is lost.
        if node is BoundFunctionLiteralExpression{Function: {IsGeneric: true}} ownTPLiteral {
            let filtered = List[TypeParameterSymbol]()
            CollectReferencedTypeParameters(node.Type, filtered)
            for tp in filtered {
                if !ownTPLiteral.Function.TypeParameters.Contains(tp) {
                    this.sink.Add(tp)
                }
            }
        } else {
            CollectReferencedTypeParameters(node.Type, this.sink)
        }
        switch node {
            case BoundLiteralExpression{Value: BoundConstructorCallExpression constructor} {
                CollectReferencedTypeParameters(constructor.StructType, this.sink)
            }
            case BoundLiteralExpression{Value: BoundClrConstructorCallExpression constructor} {
                CollectReferencedTypeParameters(constructor.Type, this.sink)
            }
            case BoundLiteralExpression{Value: BoundFieldAccessExpression member} {
                this.VisitExpression(member)
            }
            case BoundLiteralExpression{Value: BoundClrPropertyAccessExpression member} {
                this.VisitExpression(member)
            }
            case BoundLiteralExpression{Value: BoundClrConversionCallExpression conversion} {
                this.VisitExpression(conversion)
            }
            case BoundLiteralExpression{Value: BoundCallOperationExpression call} {
                this.VisitExpression(call)
            }
            case literal is BoundFunctionLiteralExpression {
                if this.getPromotedExtras != nil && literal.Function != nil {
                    for extra in this.getPromotedExtras(literal.Function) {
                        this.sink.Add(extra)
                    }
                }
                if !literal.CanonicalAdapterMethodTypeArguments.IsDefaultOrEmpty {
                    for tp in literal.CanonicalAdapterMethodTypeArguments {
                        this.sink.Add(tp)
                    }
                }
                if literal.RuntimeInternStaticOwner is {} internStaticOwner {
                    CollectReferencedTypeParameters(internStaticOwner, this.sink)
                }
                this.CheckNullableTypeArguments(literal.RuntimeInternStaticMethodTypeArguments)
                if literal.Function?.IsGeneric != true {
                    this.VisitStatement(literal.Body)
                }
            }
            case clrMethodGroup is BoundClrMethodGroupExpression {
                CollectReferencedTypeParameters(clrMethodGroup.DeclaringTypeSymbol, this.sink)
                this.CheckNullableTypeArguments(clrMethodGroup.SymbolicMethodTypeArguments)
            }
            case call is BoundCallExpression {
                // Issue #4223: an implicit-receiver call to a `shared` member
                // of the ENCLOSING generic type (`Public()` inside a method of
                // `Holder[Outer]`, resolving to `Holder[Outer].Public()`)
                // references `Outer` only through the call's static owner
                // type — never through a parameter, return, or method
                // type-argument position. Missing this left `Outer` out of
                // the reified set entirely: confirmed by direct repro, the
                // resulting TypeSpec fell back to encoding `Outer` as a
                // dangling `VAR` slot on the promoted (non-generic-owner)
                // top-level host, `System.BadImageFormatException` at load.
                // Mirrors `LambdaBinder.EnclosingTypeParameterReferenceWalker`'s
                // identical `checkOwners` check.
                if !call.IsConditionalElided {
                    CollectReferencedTypeParameters(
                        cast[TypeSymbol?](call.StaticGenericOwnerType) ??
                            call.StaticGenericInterfaceOwnerType ??
                            call.Function.StaticOwnerType,
                        this.sink
                    )
                }
                this.CheckTypeArguments(call.MethodTypeArguments)
                // Issue #4223 (transitive case): a direct call to another
                // zero-capture local function that WAS ITSELF promoted to
                // carry extra enclosing type parameters (this walk runs to a
                // fixed point, so an earlier pass may already have promoted
                // the callee) requires THIS function to carry the same
                // parameters too, purely so its own call site has them to
                // pass — the requirement can be entirely invisible in the
                // call's own argument/return types when the callee only uses
                // the parameter in a body-only position. See
                // UserTokenResolver.GetPromotedExtras.
                if this.getPromotedExtras != nil {
                    for extra in this.getPromotedExtras(call.Function) {
                        this.sink.Add(extra)
                    }
                }
            }
            case userInstanceCall is BoundUserInstanceCallExpression {
                this.CheckTypeArguments(userInstanceCall.MethodTypeArguments)
            }
            case BoundMethodGroupExpression{Function: {} methodGroupFunction} methodGroup {
                CollectReferencedTypeParameters(
                    methodGroup.StaticOwnerType ?? methodGroupFunction.StaticOwnerType,
                    this.sink
                )
                this.CheckTypeArguments(methodGroup.MethodTypeArguments)
                if this.getPromotedExtras != nil {
                    for extra in this.getPromotedExtras(methodGroupFunction) {
                        this.sink.Add(extra)
                    }
                }
            }
            case functionPointer is BoundFunctionPointerFromMethodExpression {
                CollectReferencedTypeParameters(functionPointer.Method.StaticOwnerType, this.sink)
                if this.getPromotedExtras != nil {
                    for extra in this.getPromotedExtras(functionPointer.Method) {
                        this.sink.Add(extra)
                    }
                }
            }
            case fieldAccess is BoundFieldAccessExpression {
                CollectReferencedTypeParameters(
                    cast[TypeSymbol?](fieldAccess.StructType) ?? fieldAccess.InterfaceType,
                    this.sink
                )
            }
            case fieldAssignment is BoundFieldAssignmentExpression {
                CollectReferencedTypeParameters(
                    cast[TypeSymbol?](fieldAssignment.StructType) ?? fieldAssignment.InterfaceType,
                    this.sink
                )
            }
            case propertyAccess is BoundPropertyAccessExpression {
                CollectReferencedTypeParameters(
                    cast[TypeSymbol?](propertyAccess.StructType) ?? propertyAccess.InterfaceType,
                    this.sink
                )
            }
            case propertyAssignment is BoundPropertyAssignmentExpression {
                CollectReferencedTypeParameters(
                    cast[TypeSymbol?](propertyAssignment.StructType) ?? propertyAssignment.InterfaceType,
                    this.sink
                )
            }
            case member is BoundClrPropertyAccessExpression {
                CollectReferencedTypeParameters(member.StaticContainerType, this.sink)
                CollectReferencedTypeParameters(member.ConstrainedInterfaceType, this.sink)
                CollectReferencedTypeParameters(member.ConstrainedReceiverTypeParameter, this.sink)
            }
            case importedCall is BoundImportedCallExpression {
                this.CheckNullableTypeArguments(importedCall.TypeArgumentSymbols)
                if importedCall.StaticContainerType is {} staticContainerType {
                    CollectReferencedTypeParameters(staticContainerType, this.sink)
                }
            }
            case importedInstanceCall is BoundImportedInstanceCallExpression {
                this.CheckNullableTypeArguments(importedInstanceCall.TypeArgumentSymbols)
                if importedInstanceCall.ConstrainedReceiverTypeParameter is {} receiverTypeParameter {
                    CollectReferencedTypeParameters(receiverTypeParameter, this.sink)
                }
                if importedInstanceCall.ConstrainedInterfaceType is {} interfaceType {
                    CollectReferencedTypeParameters(interfaceType, this.sink)
                }
            }
            case typeOfExpression is BoundTypeOfExpression {
                CollectReferencedTypeParameters(typeOfExpression.OperandType, this.sink)
            }
            case sizeOfExpression is BoundSizeOfExpression {
                CollectReferencedTypeParameters(sizeOfExpression.MeasuredType, this.sink)
            }
            case constrainedStaticCall is BoundConstrainedStaticCallExpression {
                CollectReferencedTypeParameters(constrainedStaticCall.TypeParameter, this.sink)
                this.CheckNullableTypeArguments(constrainedStaticCall.TypeArgumentSymbols)
            }
        }
        base.VisitExpression(node)
    }

    override func VisitPattern(node BoundPattern?) {
        if node == nil {
            return
        }
        CollectReferencedTypeParameters(node.Type, this.sink)
        if node is BoundTypePattern typePattern {
            CollectReferencedTypeParameters(typePattern.TargetType, this.sink)
        }
        base.VisitPattern(node)
    }

    protected override func VisitVariableDeclaration(node BoundVariableDeclaration) {
        CollectReferencedTypeParameters(node.Variable.Type, this.sink)
        base.VisitVariableDeclaration(node)
    }

    private func CheckNullableTypeArguments(typeArguments ImmutableArray[TypeSymbol?]) {
        if typeArguments.IsDefaultOrEmpty {
            return
        }
        for typeArgument in typeArguments {
            CollectReferencedTypeParameters(typeArgument, this.sink)
        }
    }

    private func CheckTypeArguments(typeArguments ImmutableArray[TypeSymbol]) {
        if typeArguments.IsDefaultOrEmpty {
            return
        }
        for typeArgument in typeArguments {
            CollectReferencedTypeParameters(typeArgument, this.sink)
        }
    }

    shared {
        /// Collects referenced (cref:TypeParameterSymbol)s from [`type`](paramref) in a single
        /// metadata-aware traversal, covering handle-backed metadata types
        /// (`ConstructedMetadataTypeSymbol`, `MetadataArrayTypeSymbol`,
        /// `MetadataFunctionPointerTypeSymbol`, `MetadataModifiedTypeSymbol`) alongside all
        /// source/legacy shapes while preserving delegate formal substitution, signature order,
        /// and linear-time scaling (issue #4757).
        internal func CollectReferencedTypeParameters(
            type TypeSymbol?,
            sink List[TypeParameterSymbol],
            onDelegateVisit((DelegateTypeSymbol) -> void)? = nil
        ) {
            if type == nil {
                return
            }
            var visited HashSet[TypeSymbol]? = nil
            var visitCount = 0
            CollectTypeParametersCore(
                type,
                sink,
                visitParameter: nil,
                signaturePath: nil,
                onDelegateVisit: onDelegateVisit,
                ref visited,
                ref visitCount
            )
        }

        /// Expands [`referenced`](paramref) with any type parameters reached through
        /// handle-backed metadata constraint bounds.
        internal func ExpandMetadataConstraintDependencies(referenced List[TypeParameterSymbol]) {
            for var i = 0; i < referenced.Count; i++ {
                let parameter = referenced[i]
                CollectReferencedTypeParameters(parameter.TypeParameterBound, referenced)
                CollectReferencedTypeParameters(parameter.ClassConstraint, referenced)
                CollectReferencedTypeParameters(parameter.InterfaceConstraint, referenced)
                CollectReferencedTypeParameters(parameter.ClrInterfaceConstraint, referenced)
            }
        }

        private func AddUniqueTypeParameter(sink List[TypeParameterSymbol], parameter TypeParameterSymbol) {
            if !sink.Contains(parameter) {
                sink.Add(parameter)
            }
        }

        private func MarkCompositeVisited(
            node TypeSymbol,
            visitParameter((TypeParameterSymbol) -> void)?,
            ref visited HashSet[TypeSymbol]?,
            ref visitCount int32
        ) bool {
            // Inside a delegate signature substitution scope, the same formal type node may be
            // visited under different actual-argument mappings; cycle safety is enforced by
            // `signaturePath` on the delegate definition.
            if visitParameter != nil {
                return true
            }
            visitCount++
            if visitCount < 8 && visited == nil {
                return true
            }
            let seen = visited ?? HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
            visited = seen
            return seen.Add(node)
        }

        private func CollectTypeParametersCore(
            type TypeSymbol?,
            sink List[TypeParameterSymbol],
            visitParameter((TypeParameterSymbol) -> void)?,
            signaturePath ImmutableHashSet[(Definition DelegateTypeSymbol, BoundParameters int32)]?,
            onDelegateVisit((DelegateTypeSymbol) -> void)?,
            ref visited HashSet[TypeSymbol]?,
            ref visitCount int32
        ) {
            var current = type
            while current != nil {
                if current is TypeParameterSymbol tp {
                    if visitParameter is {} visit {
                        visit(tp)
                    } else {
                        AddUniqueTypeParameter(sink, tp)
                    }
                    return
                }
                if current is MetadataModifiedTypeSymbol modified {
                    current = modified.Unmodified
                    continue
                }
                if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                    current = annotatedBase
                    continue
                }
                if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                    current = nullableUnderlying
                    continue
                }
                if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                    current = platformUnderlying
                    continue
                }
                if current is MetadataArrayTypeSymbol mdArray {
                    current = mdArray.ElementType
                    continue
                }
                if current is SliceTypeSymbol slice {
                    current = slice.ElementType
                    continue
                }
                if current is ArrayTypeSymbol array {
                    current = array.ElementType
                    continue
                }
                if current is RectangularArrayTypeSymbol rect {
                    current = rect.ElementType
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
                if current is ByRefTypeSymbol byRef {
                    current = byRef.PointeeType
                    continue
                }
                if current is PointerTypeSymbol ptr {
                    current = ptr.PointeeType
                    continue
                }
                switch current {
                    case constructed is ConstructedMetadataTypeSymbol {
                        if constructed.TypeArguments.IsDefaultOrEmpty ||
                            !MarkCompositeVisited(current, visitParameter, ref visited, ref visitCount) {
                            return
                        }
                        for arg in constructed.TypeArguments {
                            CollectTypeParametersCore(
                                arg,
                                sink,
                                visitParameter,
                                signaturePath,
                                onDelegateVisit,
                                ref visited,
                                ref visitCount
                            )
                        }
                    }
                    case mdFnPtr is MetadataFunctionPointerTypeSymbol {
                        if !MarkCompositeVisited(current, visitParameter, ref visited, ref visitCount) {
                            return
                        }
                        if !mdFnPtr.ParameterTypes.IsDefaultOrEmpty {
                            for param in mdFnPtr.ParameterTypes {
                                CollectTypeParametersCore(
                                    param,
                                    sink,
                                    visitParameter,
                                    signaturePath,
                                    onDelegateVisit,
                                    ref visited,
                                    ref visitCount
                                )
                            }
                        }
                        CollectTypeParametersCore(
                            mdFnPtr.ReturnType,
                            sink,
                            visitParameter,
                            signaturePath,
                            onDelegateVisit,
                            ref visited,
                            ref visitCount
                        )
                    }
                    case mapSym is MapTypeSymbol {
                        if !MarkCompositeVisited(current, visitParameter, ref visited, ref visitCount) {
                            return
                        }
                        CollectTypeParametersCore(
                            mapSym.KeyType,
                            sink,
                            visitParameter,
                            signaturePath,
                            onDelegateVisit,
                            ref visited,
                            ref visitCount
                        )
                        CollectTypeParametersCore(
                            mapSym.ValueType,
                            sink,
                            visitParameter,
                            signaturePath,
                            onDelegateVisit,
                            ref visited,
                            ref visitCount
                        )
                    }
                    case tupleSym is TupleTypeSymbol {
                        if tupleSym.ElementTypes.IsDefaultOrEmpty ||
                            !MarkCompositeVisited(current, visitParameter, ref visited, ref visitCount) {
                            return
                        }
                        for elem in tupleSym.ElementTypes {
                            CollectTypeParametersCore(
                                elem,
                                sink,
                                visitParameter,
                                signaturePath,
                                onDelegateVisit,
                                ref visited,
                                ref visitCount
                            )
                        }
                    }
                    case fnSym is FunctionTypeSymbol {
                        if !MarkCompositeVisited(current, visitParameter, ref visited, ref visitCount) {
                            return
                        }
                        if !fnSym.ParameterTypes.IsDefaultOrEmpty {
                            for param in fnSym.ParameterTypes {
                                CollectTypeParametersCore(
                                    param,
                                    sink,
                                    visitParameter,
                                    signaturePath,
                                    onDelegateVisit,
                                    ref visited,
                                    ref visitCount
                                )
                            }
                        }
                        CollectTypeParametersCore(
                            fnSym.ReturnType,
                            sink,
                            visitParameter,
                            signaturePath,
                            onDelegateVisit,
                            ref visited,
                            ref visitCount
                        )
                    }
                    case fpSym is FunctionPointerTypeSymbol {
                        if !MarkCompositeVisited(current, visitParameter, ref visited, ref visitCount) {
                            return
                        }
                        if !fpSym.ParameterTypes.IsDefaultOrEmpty {
                            for param in fpSym.ParameterTypes {
                                CollectTypeParametersCore(
                                    param,
                                    sink,
                                    visitParameter,
                                    signaturePath,
                                    onDelegateVisit,
                                    ref visited,
                                    ref visitCount
                                )
                            }
                        }
                        CollectTypeParametersCore(
                            fpSym.ReturnType,
                            sink,
                            visitParameter,
                            signaturePath,
                            onDelegateVisit,
                            ref visited,
                            ref visitCount
                        )
                    }
                    case imported is ImportedTypeSymbol {
                        if imported.TypeArguments.IsDefaultOrEmpty ||
                            !MarkCompositeVisited(current, visitParameter, ref visited, ref visitCount) {
                            return
                        }
                        for arg in imported.TypeArguments {
                            CollectTypeParametersCore(
                                arg,
                                sink,
                                visitParameter,
                                signaturePath,
                                onDelegateVisit,
                                ref visited,
                                ref visitCount
                            )
                        }
                    }
                    case enumSym is EnumSymbol {
                        if !enumSym.EnclosingTypeArguments.IsDefaultOrEmpty {
                            if !MarkCompositeVisited(current, visitParameter, ref visited, ref visitCount) {
                                return
                            }
                            for arg in enumSym.EnclosingTypeArguments {
                                CollectTypeParametersCore(
                                    arg,
                                    sink,
                                    visitParameter,
                                    signaturePath,
                                    onDelegateVisit,
                                    ref visited,
                                    ref visitCount
                                )
                            }
                        } else if enumSym.ContainingType != nil {
                            let enclosingTPs = StructSymbol.CollectEnclosingTypeParameters(enumSym)
                            if !enclosingTPs.IsDefaultOrEmpty {
                                for tp in enclosingTPs {
                                    CollectTypeParametersCore(
                                        tp,
                                        sink,
                                        visitParameter,
                                        signaturePath,
                                        onDelegateVisit,
                                        ref visited,
                                        ref visitCount
                                    )
                                }
                            }
                        }
                    }
                    case structSym is StructSymbol {
                        let hasEnclosingArgs = !structSym.EnclosingTypeArguments.IsDefaultOrEmpty
                        let hasTypeArgs = !structSym.TypeArguments.IsDefaultOrEmpty
                        let structTypeParams = if hasTypeArgs {
                            ImmutableArray[TypeParameterSymbol].Empty
                        } else {
                            ReflectionMetadataEmitter.GetEffectiveStructTypeParameters(structSym)
                        }
                        let hasTypeParams = !structTypeParams.IsDefaultOrEmpty
                        let enclosingTPs = if !hasEnclosingArgs && structSym.ContainingType != nil {
                            StructSymbol.CollectEnclosingTypeParameters(structSym)
                        } else {
                            ImmutableArray[TypeParameterSymbol].Empty
                        }
                        if !hasEnclosingArgs && !hasTypeArgs && !hasTypeParams && enclosingTPs.IsDefaultOrEmpty {
                            return
                        }
                        if !MarkCompositeVisited(current, visitParameter, ref visited, ref visitCount) {
                            return
                        }
                        if hasEnclosingArgs {
                            for arg in structSym.EnclosingTypeArguments {
                                CollectTypeParametersCore(
                                    arg,
                                    sink,
                                    visitParameter,
                                    signaturePath,
                                    onDelegateVisit,
                                    ref visited,
                                    ref visitCount
                                )
                            }
                        } else {
                            for tp in enclosingTPs {
                                CollectTypeParametersCore(
                                    tp,
                                    sink,
                                    visitParameter,
                                    signaturePath,
                                    onDelegateVisit,
                                    ref visited,
                                    ref visitCount
                                )
                            }
                        }
                        if hasTypeArgs {
                            for arg in structSym.TypeArguments {
                                CollectTypeParametersCore(
                                    arg,
                                    sink,
                                    visitParameter,
                                    signaturePath,
                                    onDelegateVisit,
                                    ref visited,
                                    ref visitCount
                                )
                            }
                        } else if hasTypeParams {
                            for tp in structTypeParams {
                                CollectTypeParametersCore(
                                    tp,
                                    sink,
                                    visitParameter,
                                    signaturePath,
                                    onDelegateVisit,
                                    ref visited,
                                    ref visitCount
                                )
                            }
                        }
                    }
                    case ifaceSym is InterfaceSymbol {
                        let hasEnclosingArgs = !ifaceSym.EnclosingTypeArguments.IsDefaultOrEmpty
                        let hasTypeArgs = !ifaceSym.TypeArguments.IsDefaultOrEmpty
                        let ifaceTypeParams = if hasTypeArgs {
                            ImmutableArray[TypeParameterSymbol].Empty
                        } else {
                            ReflectionMetadataEmitter.GetEffectiveInterfaceTypeParameters(ifaceSym)
                        }
                        let hasTypeParams = !ifaceTypeParams.IsDefaultOrEmpty
                        let enclosingTPs = if !hasEnclosingArgs && ifaceSym.ContainingType != nil {
                            StructSymbol.CollectEnclosingTypeParameters(ifaceSym)
                        } else {
                            ImmutableArray[TypeParameterSymbol].Empty
                        }
                        if !hasEnclosingArgs && !hasTypeArgs && !hasTypeParams && enclosingTPs.IsDefaultOrEmpty {
                            return
                        }
                        if !MarkCompositeVisited(current, visitParameter, ref visited, ref visitCount) {
                            return
                        }
                        if hasEnclosingArgs {
                            for arg in ifaceSym.EnclosingTypeArguments {
                                CollectTypeParametersCore(
                                    arg,
                                    sink,
                                    visitParameter,
                                    signaturePath,
                                    onDelegateVisit,
                                    ref visited,
                                    ref visitCount
                                )
                            }
                        } else {
                            for tp in enclosingTPs {
                                CollectTypeParametersCore(
                                    tp,
                                    sink,
                                    visitParameter,
                                    signaturePath,
                                    onDelegateVisit,
                                    ref visited,
                                    ref visitCount
                                )
                            }
                        }
                        if hasTypeArgs {
                            for arg in ifaceSym.TypeArguments {
                                CollectTypeParametersCore(
                                    arg,
                                    sink,
                                    visitParameter,
                                    signaturePath,
                                    onDelegateVisit,
                                    ref visited,
                                    ref visitCount
                                )
                            }
                        } else if hasTypeParams {
                            for tp in ifaceTypeParams {
                                CollectTypeParametersCore(
                                    tp,
                                    sink,
                                    visitParameter,
                                    signaturePath,
                                    onDelegateVisit,
                                    ref visited,
                                    ref visitCount
                                )
                            }
                        }
                    }
                    case delSym is DelegateTypeSymbol {
                        onDelegateVisit?(delSym)
                        let definition = delSym.Definition ?? delSym
                        let boundParameters = Math.Min(definition.TypeParameters.Length, delSym.TypeArguments.Length)
                        let activePath = signaturePath ??
                            ImmutableHashSet[(Definition DelegateTypeSymbol, BoundParameters int32)].Empty
                        let signatureKey = (definition, boundParameters)
                        let visitedArguments = [delSym.TypeArguments.Length]bool
                        var localVisited = visited
                        var localVisitCount = visitCount
                        let VisitArgumentSlot = func(index int32) {
                            if visitedArguments[index] {
                                return
                            }
                            visitedArguments[index] = true
                            CollectTypeParametersCore(
                                delSym.TypeArguments[index],
                                sink,
                                visitParameter,
                                activePath,
                                onDelegateVisit,
                                ref localVisited,
                                ref localVisitCount
                            )
                        }
                        if !activePath.Contains(signatureKey) {
                            let declarationPath = activePath.Add(signatureKey)
                            let VisitSignatureParameter = func(parameter TypeParameterSymbol) {
                                let index = definition.TypeParameters.IndexOf(parameter)
                                if index >= 0 && index < boundParameters {
                                    VisitArgumentSlot(index)
                                } else {
                                    AddUniqueTypeParameter(sink, parameter)
                                }
                            }
                            for param in definition.Parameters {
                                CollectTypeParametersCore(
                                    param.Type,
                                    sink,
                                    VisitSignatureParameter,
                                    declarationPath,
                                    onDelegateVisit,
                                    ref localVisited,
                                    ref localVisitCount
                                )
                            }
                            CollectTypeParametersCore(
                                definition.ReturnType,
                                sink,
                                VisitSignatureParameter,
                                declarationPath,
                                onDelegateVisit,
                                ref localVisited,
                                ref localVisitCount
                            )
                        }
                        for var index = 0; index < delSym.TypeArguments.Length; index++ {
                            VisitArgumentSlot(index)
                        }
                        visited = localVisited
                        visitCount = localVisitCount
                    }
                    default {
                        // Terminal leaves (built-ins, MetadataTypeSymbol, etc.) return with zero allocations.
                        return
                    }
                }
                return
            }
        }

        /// Collects every type parameter referenced anywhere in [`body`](paramref)
        /// into [`sink`](paramref) (order/duplicates are the caller's concern;
        /// (cref:SynthesizedClosureReifier.CollectOrdered) deduplicates and
        /// canonicalizes).
        /// @param body The bound lambda body to walk.
        /// @param sink The accumulator list.
        /// @param getPromotedExtras Issue #4223: optional lookup of a called function's OWN promoted-extra
        /// enclosing type parameters (`UserTokenResolver.GetPromotedExtras`).
        /// A direct call to a callee that was itself promoted to carry enclosing
        /// type parameters requires the CALLER to supply them at the call site —
        /// a requirement invisible in the call's own argument/return types
        /// whenever the callee uses that parameter only in a body-only position
        /// (e.g. an implicit static-owner-type reference, `typeof`, or a
        /// constraint). Passing this lookup lets the caller discover and promote
        /// itself for the same parameters in turn; omitting it (the default)
        /// preserves the pre-#4223 behavior for a caller that does not need it
        /// (a capturing display class's reification, which runs before any
        /// zero-capture promotion in the same pass and so has nothing to look up
        /// yet).
        func Collect(
            body BoundStatement?,
            sink List[TypeParameterSymbol],
            getPromotedExtras((FunctionSymbol) -> ImmutableArray[TypeParameterSymbol])? = nil
        ) {
            if body == nil {
                return
            }
            LambdaEnclosingTypeParameterCollector(sink, getPromotedExtras).VisitStatement(body)
        }
    }
}
