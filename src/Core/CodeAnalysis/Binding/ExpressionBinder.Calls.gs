// <copyright file="ExpressionBinder.Calls.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection
import System.Text
import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import GSharp.Core.CodeAnalysis.Lowering
import GSharp.Core.CodeAnalysis.Lowering.Async
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import SystemObject = System.Object
import GSharp.Core.CodeAnalysis
import System.Globalization
import System.Runtime.CompilerServices
import System.Threading

internal partial class ExpressionBinder {
    private func ApplyConditionalCallElision(expression BoundExpression) BoundExpression {
        var target = expression
        while target is BoundBlockExpression block {
            target = block.Expression
        }
        if target is BoundCallOperationExpression call {
            if !call.ConditionalElisionChecked {
                call.IsElidedConditionalCall = call.IsElidedConditionalCall ||
                    KnownAttributes.IsConditionallyElided(
                        call.CalledFunction,
                        $scope.ConditionalCompilation,
                        call.Syntax
                    )
                call.ConditionalElisionChecked = true
            }
            if !call.IsElidedConditionalCall {
                return expression
            }
            if expression is BoundBlockExpression {
                let sourceStatements = ImmutableArray.CreateBuilder[BoundStatement]()
                var current BoundExpression = expression
                while current is BoundBlockExpression prefix {
                    sourceStatements.AddRange(prefix.Statements)
                    current = prefix.Expression
                }
                if !call.ElidedSourceStatements.IsDefaultOrEmpty {
                    sourceStatements.AddRange(call.ElidedSourceStatements)
                }
                call.ElidedSourceStatements = sourceStatements.ToImmutable()
            }
            return call
        }
        return expression
    }

    private func BindAuthoredArgumentConversion(
        syntax CallExpressionSyntax,
        argument BoundExpression,
        targetType TypeSymbol
    ) BoundExpression {
        let converted = conversions.BindConversion(
            syntax.Arguments[0].Location,
            argument,
            targetType,
            allowExplicit: true
        )
        return if object.ReferenceEquals(converted, argument) {
            converted
        } else {
            ConversionClassifier.MarkAuthored(converted)
        }
    }

    private func BindWithExpression(syntax WithExpressionSyntax) BoundExpression {
        let receiver = BindExpression(syntax.Receiver)
        return LowerCopyOrWith(receiver, syntax.Initializers, syntax.WithToken.Location, syntax)
    }

    private func LowerCopyOrWith(
        receiver BoundExpression,
        overrides GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[FieldInitializerSyntax],
        diagnosticLocation TextLocation,
        copySyntax SyntaxNode
    ) BoundExpression {
        var receiver = receiver
        if receiver.Type == TypeSymbol.Error {
            let _ = ReportUnresolvedTargetlessValues(receiver)
            return BoundErrorExpression(nil)
        }
        // ADR-0186 §4: copying reads every member of the receiver, so a
        // platform receiver is a coercion to non-null (checked and unwrapped).
        receiver = binderCtx.InsertPlatformCheck(receiver, diagnosticLocation, "a copy/with receiver")
        // Native copies preserve the whole value or dispatch through the
        // record clone; reconstructing visible members loses private state
        // and incorrectly reruns construction initializers.
        let structType = GetDataCopyType(receiver.Type)
        if structType == nil {
            Diagnostics.ReportCopyOrWithNotDataStruct(diagnosticLocation, receiver.Type)
            return BoundErrorExpression(nil)
        }
        // The aggregate supplies the copy contract, not the receiver's type arguments.
        // Keep the receiver type so CLR erasure cannot remove nested nullability.
        let receiverType = receiver.Type
        let tempName = "$$copy" +
            Interlocked.Increment(&binderCtx.SyntheticLocalCounter).ToString(CultureInfo.InvariantCulture)
        let tempVar = LocalVariableSymbol(tempName, isReadOnly: true, receiverType)
        $scope.TryDeclareVariable(tempVar)
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        statements.Add(BoundVariableDeclaration(nil, tempVar, receiver))
        let captured = BoundVariableExpression(nil, tempVar)
        var copy BoundExpression
        if structType.IsClass && MemberLookupHandleQueries.TryGetLegacyClrType(structType, out var importedType) {
            let cloneMethods = ClrTypeUtilities
                .SafeGetMethods(importedType, BindingFlags.Public | BindingFlags.Instance)
                .Where(
                    (method MethodInfo) -> method.Name == "<Clone>$$" &&
                        !method.IsGenericMethod &&
                        method.GetParameters().Length == 0 &&
                        ClrTypeUtilities.AreSame(method.ReturnType, importedType)
                )
                .Take(2)
                .ToArray()
            if cloneMethods.Length != 1 {
                Diagnostics.ReportUnableToFindMember(
                    diagnosticLocation,
                    "<Clone>$$",
                    DiagnosticPayloads.ForMissingMember(
                        "<Clone>$$",
                        DiagnosticPayloads.ResolveReceiverSpan(nil, receiver.Syntax, nil, diagnosticLocation.Text),
                        receiverType
                    )
                )
                return BoundErrorExpression(nil)
            }
            binderCtx.UseSiteSelections(diagnosticLocation).Member(cloneMethods[0])
            copy = BoundImportedInstanceCallExpression(
                copySyntax,
                captured,
                cloneMethods[0],
                receiverType,
                ImmutableArray[BoundExpression].Empty
            )
        } else {
            if structType.IsClass {
                binderCtx.UseSiteSelections(diagnosticLocation).Member(structType.DataClassCloneMethod)
            }
            copy = BoundStructLiteralExpression(
                copySyntax,
                structType,
                ImmutableArray[BoundFieldInitializer].Empty,
                captured
            )
        }
        let copiedValue = LocalVariableSymbol(tempName + "result", isReadOnly: true, receiverType)
        $scope.TryDeclareVariable(copiedValue)
        statements.Add(BoundVariableDeclaration(nil, copiedValue, copy))
        ApplySubExpressionNarrowingEffects(copySyntax, receiver)
        ApplySubExpressionNarrowingEffects(copySyntax, copy)
        let seen = HashSet[string]()
        for initSyntax in overrides {
            let memberName = initSyntax.FieldIdentifier.ValueText
            if !seen.Add(memberName) {
                Diagnostics.ReportSymbolAlreadyDeclared(initSyntax.FieldIdentifier.Location, memberName)
                continue
            }
            if MetadataTypeSymbolQueries.IsImportedAggregate(structType) {
                let assignment = BindInitializerMemberAssignment(
                    copiedValue,
                    receiverType,
                    initSyntax.FieldIdentifier,
                    initSyntax.ColonToken,
                    initSyntax.Value,
                    initSyntax
                )
                if assignment != nil {
                    ApplySubExpressionNarrowingEffects(initSyntax, assignment)
                    statements.Add(BoundExpressionStatement(initSyntax, assignment))
                }
                continue
            }
            let hasUpdateProperty = TypeMemberModel.TryGetProperty(
                structType,
                memberName,
                out var updateProperty,
                out var updatePropertyDeclaringType
            )
            if TypeMemberModel.TryGetFieldIncludingInherited(
                structType,
                memberName,
                MemberQuery.Instance(MemberKinds.Field),
                out var field,
                out var fieldDeclaringType
            ) &&
                (
                    !hasUpdateProperty ||
                        IsFieldAtLeastAsNearAsProperty(
                            structType,
                            fieldDeclaringType,
                            Invariant.Required(
                                updateProperty,
                                "a resolved property has a symbol",
                                expression: "updateProperty"
                            ),
                            Invariant.Required(
                                updatePropertyDeclaringType,
                                "a resolved property has a declaring type",
                                expression: "updatePropertyDeclaringType"
                            )
                        )
                ) {
                // Issue #2059: a `with` update is a write to the named field —
                // enforce the same `protected`/`private` accessibility rule as a
                // plain assignment / composite literal member init (issue #950 /
                // #2044 / #2059).
                if !AccessibilityChecker.IsAccessible(field.Accessibility, fieldDeclaringType, this.function) {
                    Diagnostics.ReportMemberInaccessible(
                        initSyntax.FieldIdentifier.Location,
                        field.Name,
                        fieldDeclaringType.Name,
                        field.Accessibility
                    )
                }
                let fieldValueExpr = BindExpression(initSyntax.Value, field.Type)
                let fieldAssignment = BoundFieldAssignmentExpression(
                    initSyntax,
                    copiedValue,
                    fieldDeclaringType,
                    field,
                    fieldValueExpr
                )
                ApplySubExpressionNarrowingEffects(initSyntax, fieldAssignment)
                statements.Add(BoundExpressionStatement(initSyntax, fieldAssignment))
                continue
            }
            // Issue #2291: an imported C# record surfaces its positional
            // members as auto-properties (compiler-mangled backing fields),
            // not plain public fields like a gsc-native data class — fall
            // back to a settable property with the same name so `with`
            // updates a record's positional member through its setter/init
            // accessor instead of failing to find a field at all.
            if (
                TypeMemberModel.TryGetProperty(
                    structType,
                    memberName,
                    out var property,
                    out var propertyDeclaringType
                ) ||
                    TypeMemberModel.TryGetInheritedDataPositionalProperty(
                        structType,
                        memberName,
                        out property,
                        out propertyDeclaringType
                    )
            ) &&
                property.HasSetter {
                propertyDeclaringType = Invariant.Required(
                    propertyDeclaringType,
                    "a user-defined struct property has a declaring type",
                    expression: "propertyDeclaringType"
                )
                if !AccessibilityChecker.IsAccessible(
                    property.SetterAccessibility,
                    propertyDeclaringType,
                    this.function
                ) {
                    Diagnostics.ReportMemberInaccessible(
                        initSyntax.FieldIdentifier.Location,
                        property.Name,
                        propertyDeclaringType.Name,
                        property.SetterAccessibility
                    )
                }
                let propertyValueExpr = BindExpression(initSyntax.Value, property.Type)
                let propertyAssignment = BoundPropertyAssignmentExpression(
                    initSyntax,
                    BoundVariableExpression(nil, copiedValue),
                    propertyDeclaringType,
                    property,
                    propertyValueExpr
                )
                ApplySubExpressionNarrowingEffects(initSyntax, propertyAssignment)
                statements.Add(BoundExpressionStatement(initSyntax, propertyAssignment))
                continue
            }
            Diagnostics.ReportUnableToFindMember(
                initSyntax.FieldIdentifier.Location,
                memberName,
                DiagnosticPayloads.ForMissingMember(
                    memberName,
                    DiagnosticPayloads.ResolveReceiverSpan(
                        nil,
                        receiver.Syntax,
                        nil,
                        initSyntax.FieldIdentifier.Location.Text
                    ),
                    receiverType
                )
            )
        }
        return BoundBlockExpression(nil, statements.ToImmutable(), BoundVariableExpression(nil, copiedValue))
    }

    private func GetDataCopyType(type TypeSymbol) StructSymbol? {
        let receiverType = type.StripTopLevelPlatform()
        if receiverType.ReferenceNullability == ReferenceNullabilityKind.Nullable ||
            receiverType.StripReferenceNullability(deep: false).IsValueTypeNullable {
            return nil
        }
        let receiverClr = MemberLookupHandleQueries.GetReflectionTypeOrNull(
            receiverType,
            $scope.References,
            allowSymbolicErasure: true
        )
        let normalized = $scope.NormalizeSemanticAggregate(receiverType, receiverClr)
        var aggregate StructSymbol? = normalized.StripNullabilityAnnotation() as StructSymbol
        // Admission needs a data shape; lowering retains the exact receiver type.
        if aggregate == nil &&
            receiverClr is {} clrType &&
            $scope.TryCreateSemanticAggregate(clrType, out var importedAggregate) {
            aggregate = importedAggregate
        }
        return if aggregate?.IsData == true { aggregate } else { default(StructSymbol?) }
    }

    private func BindObjectCreationExpression(syntax ObjectCreationExpressionSyntax) BoundExpression {
        let target = BindExpression(
            Invariant.Required(syntax.Target, "an object creation has a target expression", expression: "syntax.Target")
        )
        return BindObjectInitializerSuffix(syntax, target)
    }

    /// Issue #569: applies the object-initializer suffix to an already-bound
    /// constructor call. Shared by (cref:BindObjectCreationExpression)
    /// (general path) and the accessor-step path for nested-type constructors
    /// with initializer suffixes (`Outer.Inner() { Prop = val }`).
    private func BindObjectInitializerSuffix(
        syntax ObjectCreationExpressionSyntax,
        target BoundExpression
    ) BoundExpression {
        if target.Type == TypeSymbol.Error || target.Type == nil {
            let _ = ReportUnresolvedTargetlessValues(target)
            let values = ImmutableArray.CreateBuilder[BoundExpression](syntax.Initializers.Count)
            for init in syntax.Initializers {
                values.Add(BindExpression(init.Value))
            }
            // The failed constructor call keeps its records, and the member values theirs, for the
            // semantic model (#6150).
            let error = BoundErrorExpression.WithFailedOperands(target)
            error.FailedArguments = values.ToImmutable()
            return error
        }
        let resultType = target.Type
        let tempName = "$$objinit" +
            Interlocked.Increment(&binderCtx.SyntheticLocalCounter).ToString(CultureInfo.InvariantCulture)
        let tempVar = LocalVariableSymbol(tempName, isReadOnly: ReceiverTypeIsReference(resultType), resultType)
        $scope.TryDeclareVariable(tempVar)
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        statements.Add(BoundVariableDeclaration(syntax, tempVar, target))
        ApplySubExpressionNarrowingEffects(syntax.Target ?? syntax, target)
        let seen = HashSet[string]()
        let requiredAssignments = ImmutableArray.CreateBuilder[MemberInfo]()
        for initSyntax in syntax.Initializers {
            let propertyName = initSyntax.PropertyIdentifier.ValueText
            if !seen.Add(propertyName) {
                Diagnostics.ReportSymbolAlreadyDeclared(initSyntax.PropertyIdentifier.Location, propertyName)
                continue
            }
            // Issue #1858: a braced member value `Prop = { a, b }` populates a
            // (typically get-only) collection member via `.Add(...)` calls —
            // the same target-less collection-initializer form already
            // supported by the struct/imported-class composite literals
            // (issue #1567). Handling it here lets a collection member
            // combine with constructor arguments in the initializer-suffix
            // form (gsc issue #522), which neither of those literals covers.
            if initSyntax.Value is CollectionInitializerExpressionSyntax{Target: nil} bracedInit {
                let bracedReceiver = BoundVariableExpression(initSyntax, tempVar)
                if TryEmitMemberCollectionInitializer(
                    bracedReceiver,
                    propertyName,
                    initSyntax.PropertyIdentifier,
                    bracedInit,
                    statements
                ) {
                    continue
                }
                // Not a collection member (or not found) — fall through to the
                // normal assignment path below, whose own lookup reports the
                // appropriate diagnostic (unfound member, unassignable, or the
                // defensive not-collection-initializable report when
                // BindExpression is reached on the braced value).
            }
            let assignment BoundExpression? = BindObjectInitializerAssignment(tempVar, resultType, initSyntax)
            if assignment == nil {
                continue
            }
            ApplySubExpressionNarrowingEffects(initSyntax, assignment)
            if RequiredMembersMetadata.AssignedMember(assignment) is {} assignedMember {
                requiredAssignments.Add(assignedMember)
            }
            statements.Add(BoundExpressionStatement(initSyntax, assignment))
        }
        RequiredMembersMetadata.RecordAssignments(target, requiredAssignments.ToImmutable())
        let resultExpr = BoundVariableExpression(syntax, tempVar)
        return BoundBlockExpression(syntax, statements.ToImmutable(), resultExpr)
    }

    /// Issue #479 / ADR-0117: binds a collection initializer
    /// (`List[int32]{1, 2, 3}`, `Dictionary[K, V]{"a": 1}`,
    /// `Dictionary[K, V](cmp){ ["k"] = v }`). The target constructor call
    /// is bound into a synthetic local; each element lowers to an
    /// `Add(...)` call (bare / `key: value` entries) or an indexer set
    /// (`[key] = value` entries); the block yields the local. The lowering
    /// uses only existing bound nodes, so emit and the interpreter both work
    /// without a new bound-node kind.
    private func BindCollectionInitializerExpression(syntax CollectionInitializerExpressionSyntax) BoundExpression {
        if syntax.BufferType != nil {
            return BindNativeBufferLiteral(syntax)
        }
        // Issue #1567: a target-less collection initializer only appears as a
        // composite/object-initializer member value (`T{ Prop: { a, b } }`) and
        // is consumed directly by the composite-literal binder — it never
        // reaches general expression binding. Guard defensively.
        if syntax.Target == nil {
            Diagnostics.ReportTypeNotCollectionInitializable(syntax.OpenBraceToken.Location, TypeSymbol.Error)
            // The elements keep their records for the semantic model (#6150).
            let error = BoundErrorExpression(nil)
            error.FailedArguments = BindCollectionElementValues(syntax)
            return error
        }
        return BindCollectionInitializerSuffix(syntax, BindExpression(syntax.Target))
    }

    private func BindCollectionInitializerSuffix(
        syntax CollectionInitializerExpressionSyntax,
        target BoundExpression
    ) BoundExpression {
        var target = target
        if target.Type == TypeSymbol.Error || target.Type == nil {
            let _ = ReportUnresolvedTargetlessValues(target)
            let elements = BindCollectionElementValues(syntax)
            // The failed constructor call keeps its records, and the elements theirs, for the
            // semantic model (#6150).
            let error = BoundErrorExpression.WithFailedOperands(target)
            error.FailedArguments = elements
            return error
        }
        if target is BoundStructLiteralExpression{StructType: {IsClass: false}} literal &&
            !literal.CallsDataConstructor &&
            !(literal.StructType.Definition ?? literal.StructType).NeedsSynthesizedValueStructDefaultCtor {
            let initializers = literal.Initializers.ToBuilder()
            let initializedMembers = literal
                .Initializers
                .Select((initializer BoundFieldInitializer) -> initializer.MemberName)
                .ToHashSet(StringComparer.Ordinal)
            for field in literal.StructType.Fields {
                if !initializedMembers.Contains(field.Name) &&
                    GetStructFieldZeroValue(syntax, literal.StructType, field) is {} zeroValue {
                    initializers.Add(BoundFieldInitializer(field, zeroValue))
                }
            }
            target = literal.Rebuild(
                literal.Syntax,
                literal.StructType,
                initializers.ToImmutable(),
                literal.CopySource,
                literal.IsZeroInitialization,
                literal.ResultType
            )
        }
        let resultType = target.Type
        var hasNonIndexedElement = false
        var hasSpreadElement = false
        for element in syntax.Elements {
            hasNonIndexedElement |= !(element is IndexedCollectionElementSyntax) &&
                !(element is MemberCollectionElementSyntax)
            let expressionElement = element as ExpressionCollectionElementSyntax
            hasSpreadElement |= expressionElement?.Expression is SpreadElementExpressionSyntax
        }
        // A collection initializer requires an accessible instance `Add` for the
        // bare / key:value element forms. Indexed `[k] = v` entries go through
        // the indexer-set path, which reports its own GS0226/indexability errors.
        if (hasNonIndexedElement && !HasCollectionAdd(resultType)) ||
            (hasSpreadElement && !HasUnaryCollectionAdd(resultType)) {
            let diagnosticLocal = LocalVariableSymbol("$$collinitdiagnostic", isReadOnly: false, resultType)
            for member in syntax.Elements.OfType[MemberCollectionElementSyntax]() {
                let _ = BindInitializerMemberAssignment(
                    diagnosticLocal,
                    resultType,
                    member.Initializer.FieldIdentifier,
                    member.Initializer.ColonToken,
                    member.Initializer.Value,
                    member
                )
            }
            Diagnostics.ReportTypeNotCollectionInitializable(syntax.OpenBraceToken.Location, resultType)
            BindCollectionElementsForDiagnostics(syntax, skipMemberElements: true)
            return BoundErrorExpression(nil)
        }
        let tempName = "$$collinit" +
            Interlocked.Increment(&binderCtx.SyntheticLocalCounter).ToString(CultureInfo.InvariantCulture)
        let tempVar = LocalVariableSymbol(tempName, isReadOnly: false, resultType)
        $scope.TryDeclareVariable(tempVar)
        let statements = ImmutableArray.CreateBuilder[BoundStatement]()
        statements.Add(BoundVariableDeclaration(syntax, tempVar, target))
        ApplySubExpressionNarrowingEffects(syntax.Target ?? syntax, target)
        if target is BoundDefaultExpression &&
            MemberLookupHandleQueries.TryGetReflectionType(
                resultType,
                $scope.References,
                out var clrType,
                allowSymbolicErasure: true
            ) &&
            clrType.IsValueType {
            AppendImportedStructZeroInitializers(syntax, clrType, tempVar, excludedMembers: nil, statements)
        }
        let requiredAssignments = ImmutableArray.CreateBuilder[MemberInfo]()
        EmitCollectionElementAddStatements(tempVar, syntax.Elements, statements, requiredAssignments)
        RequiredMembersMetadata.RecordAssignments(target, requiredAssignments.ToImmutable())
        let resultExpr = BoundVariableExpression(syntax, tempVar)
        return BoundBlockExpression(syntax, statements.ToImmutable(), resultExpr)
    }

    /// Issue #479 / ADR-0117 (and #1567): lowers each collection element into an
    /// `Add(...)` call (bare / `key: value` entries) or an indexer set
    /// (`[key] = value` entries) against the collection held by
    /// [`collectionLocal`](paramref), appending the required statements
    /// for each element.
    /// Shared by the standalone collection initializer and the member
    /// collection initializer that populates a get-only collection property.
    private func EmitCollectionElementAddStatements(
        collectionLocal LocalVariableSymbol,
        elements GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[CollectionElementSyntax],
        statements ImmutableArray[BoundStatement].Builder,
        requiredAssignments ImmutableArray[MemberInfo].Builder? = nil
    ) {
        let seenMembers = HashSet[string](StringComparer.Ordinal)
        for element in elements {
            var bound BoundExpression
            switch element {
                case member is MemberCollectionElementSyntax {
                    let initializer = member.Initializer
                    let memberName = initializer.FieldIdentifier.ValueText
                    if !seenMembers.Add(memberName) {
                        Diagnostics.ReportSymbolAlreadyDeclared(initializer.FieldIdentifier.Location, memberName)
                        continue
                    }
                    if initializer.Value is CollectionInitializerExpressionSyntax{Target: nil} braced &&
                        TryEmitMemberCollectionInitializer(
                            BoundVariableExpression(member, collectionLocal),
                            memberName,
                            initializer.FieldIdentifier,
                            braced,
                            statements
                        ) {
                        continue
                    }
                    let assignment BoundExpression? = BindInitializerMemberAssignment(
                        collectionLocal,
                        collectionLocal.Type,
                        initializer.FieldIdentifier,
                        initializer.ColonToken,
                        initializer.Value,
                        initializer
                    )
                    if assignment != nil {
                        ApplySubExpressionNarrowingEffects(member, assignment)
                        if RequiredMembersMetadata.AssignedMember(assignment) is {} assignedMember {
                            requiredAssignments?.Add(assignedMember)
                        }
                        statements.Add(BoundExpressionStatement(member, assignment))
                    }
                    continue
                }
                case ExpressionCollectionElementSyntax{Expression: SpreadElementExpressionSyntax spread} {
                    let spreadStatements = BindCollectionSpreadStatements(collectionLocal, spread)
                    ApplySubExpressionNarrowingEffects(
                        spread,
                        BoundBlockExpression(
                            spread,
                            spreadStatements,
                            BoundLiteralExpression(spread, value: 0, TypeSymbol.Void)
                        )
                    )
                    statements.AddRange(spreadStatements)
                    continue
                }
                case bare is ExpressionCollectionElementSyntax {
                    bound = BindCollectionAddCall(collectionLocal, element, ImmutableArray.Create(bare.Expression))
                }
                case keyed is KeyedCollectionElementSyntax {
                    bound = BindCollectionAddCall(
                        collectionLocal,
                        element,
                        ImmutableArray.Create(keyed.Key, keyed.Value)
                    )
                }
                case indexed is IndexedCollectionElementSyntax {
                    bound = BindIndexedAssignmentToVariable(
                        collectionLocal,
                        indexed.Key,
                        indexed.Value,
                        indexed.EqualsToken.Location
                    )
                }
                default {
                    bound = BoundErrorExpression(nil)
                }
            }
            ApplySubExpressionNarrowingEffects(element, bound)
            statements.Add(BoundExpressionStatement(element, bound))
        }
    }

    /// Issue #3096: lowers `...source` to a compiler-synthesized lambda
    /// that receives the collection and source as parameters, uses native
    /// for-range plus the target's ordinary `Add` overload, and returns
    /// the updated collection. Keeping the loop in a non-capturing lambda makes
    /// the outer initializer straight-line and verifiable even when another
    /// operand or assignment receiver is already on the IL evaluation stack.
    private func BindCollectionSpreadStatements(
        collectionLocal LocalVariableSymbol,
        spread SpreadElementExpressionSyntax
    ) ImmutableArray[BoundStatement] {
        let tree = spread.SyntaxTree
        let position = spread.Span.Start
        let sourceName = "$$spreadsource" +
            Interlocked.Increment(&binderCtx.SyntheticLocalCounter).ToString(CultureInfo.InvariantCulture)
        let sourceToken = SyntaxToken(tree, SyntaxKind.IdentifierToken, position, sourceName, nil)
        var source = BindExpression(spread.Expression)
        if TypeSymbol.IsByRefLike(source.Type) {
            // A ref-like source cannot be captured by the synthesized lambda.
            // Materialize its ordinary ToArray() value first; the call still
            // evaluates the source exactly once and preserves element order.
            source = BindAccessorCall(
                source,
                classSymbol: nil,
                SynthesizeInstanceCall(spread, "ToArray", ImmutableArray[ExpressionSyntax].Empty)
            )
        }
        let sourceLocal = LocalVariableSymbol(sourceName, isReadOnly: true, source.Type)
        $scope.TryDeclareVariable(sourceLocal)
        let _ = TryGetCollectionSpreadElementType(collectionLocal.Type, out var targetElementType)
        if collectionLocal.RefKind != RefKind.None ||
            (function?.IsStaticInitializer == true && function!!.StaticOwnerType is InterfaceSymbol) {
            // Keep writes through a ref alias in the same body as its declaration.
            return BindInlineCollectionSpreadStatements(
                collectionLocal,
                spread,
                sourceLocal,
                sourceToken,
                source,
                targetElementType
            )
        }
        let targetName = "$$spreadtarget" +
            Interlocked.Increment(&binderCtx.SyntheticLocalCounter).ToString(CultureInfo.InvariantCulture)
        let targetToken = SyntaxToken(tree, SyntaxKind.IdentifierToken, position, targetName, nil)
        let sourceParameterName = "$$spreaditems" +
            Interlocked.Increment(&binderCtx.SyntheticLocalCounter).ToString(CultureInfo.InvariantCulture)
        let sourceParameterToken = SyntaxToken(tree, SyntaxKind.IdentifierToken, position, sourceParameterName, nil)
        let itemName = "$$spreaditem" +
            Interlocked.Increment(&binderCtx.SyntheticLocalCounter).ToString(CultureInfo.InvariantCulture)
        let itemToken = SyntaxToken(tree, SyntaxKind.IdentifierToken, position, itemName, nil)
        let itemExpression = NameExpressionSyntax(tree, itemToken)
        let addCall = SynthesizeInstanceCall(spread, "Add", ImmutableArray.Create[ExpressionSyntax](itemExpression))
        let body = ExpressionStatementSyntax(
            tree,
            AccessorExpressionSyntax(
                tree,
                NameExpressionSyntax(tree, targetToken),
                SyntaxToken(tree, SyntaxKind.DotToken, position, ".", nil),
                addCall
            )
        )
        let loop = ForRangeStatementSyntax(
            tree,
            SyntaxToken(tree, SyntaxKind.ForKeyword, position, "for", nil),
            itemToken,
            typeClause: nil,
            commaToken: nil,
            secondIdentifier: nil,
            colonEqualsToken: nil,
            rangeKeyword: nil,
            inToken: SyntaxToken(tree, SyntaxKind.IdentifierToken, position, "in", nil),
            collection: NameExpressionSyntax(tree, sourceParameterToken),
            body: body
        )
        let parameterNodes = ImmutableArray.CreateBuilder[SyntaxNode]()
        parameterNodes.Add(ParameterSyntax(tree, targetToken, type: nil))
        parameterNodes.Add(SyntaxToken(tree, SyntaxKind.CommaToken, position, ",", nil))
        parameterNodes.Add(ParameterSyntax(tree, sourceParameterToken, type: nil))
        let lambdaBody = BlockExpressionSyntax(
            tree,
            SyntaxToken(tree, SyntaxKind.OpenBraceToken, position, "{", nil),
            ImmutableArray.Create[StatementSyntax](loop),
            expression: NameExpressionSyntax(tree, targetToken),
            SyntaxToken(tree, SyntaxKind.CloseBraceToken, position, "}", nil)
        )
        let lambda = LambdaExpressionSyntax(
            tree,
            SyntaxToken(tree, SyntaxKind.OpenParenthesisToken, position, "(", nil),
            GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ParameterSyntax](parameterNodes.ToImmutable()),
            SyntaxToken(tree, SyntaxKind.CloseParenthesisToken, position, ")", nil),
            SyntaxToken(tree, SyntaxKind.RightArrowToken, position, "->", nil),
            lambdaBody
        )
        let functionType = FunctionTypeSymbol.Get(
            ImmutableArray.Create(collectionLocal.Type, source.Type),
            collectionLocal.Type
        )
        var boundLambda = lambdas.BindLambdaExpression(lambda, functionType)
        if targetElementType != nil && boundLambda is BoundFunctionLiteralExpression literal {
            boundLambda = RewriteCollectionSpreadLambda(literal, targetElementType, spread)
        }
        let invocation = BoundIndirectCallExpression(
            spread,
            boundLambda,
            functionType,
            ImmutableArray.Create[BoundExpression](
                BoundVariableExpression(spread, collectionLocal),
                BoundVariableExpression(spread, sourceLocal)
            )
        )
        let assignment = BoundAssignmentExpression(spread, collectionLocal, invocation)
        return ImmutableArray.Create[BoundStatement](
            BoundVariableDeclaration(spread, sourceLocal, source),
            BoundExpressionStatement(spread, assignment)
        )
    }

    private func BindInlineCollectionSpreadStatements(
        collectionLocal LocalVariableSymbol,
        spread SpreadElementExpressionSyntax,
        sourceLocal LocalVariableSymbol,
        sourceToken SyntaxToken,
        source BoundExpression,
        targetElementType TypeSymbol?
    ) ImmutableArray[BoundStatement] {
        let tree = spread.SyntaxTree
        let position = spread.Span.Start
        let itemName = "$$spreaditem" +
            Interlocked.Increment(&binderCtx.SyntheticLocalCounter).ToString(CultureInfo.InvariantCulture)
        let itemToken = SyntaxToken(tree, SyntaxKind.IdentifierToken, position, itemName, nil)
        let addCall = SynthesizeInstanceCall(
            spread,
            "Add",
            ImmutableArray.Create[ExpressionSyntax](NameExpressionSyntax(tree, itemToken))
        )
        let loop = ForRangeStatementSyntax(
            tree,
            SyntaxToken(tree, SyntaxKind.ForKeyword, position, "for", nil),
            itemToken,
            typeClause: nil,
            commaToken: nil,
            secondIdentifier: nil,
            colonEqualsToken: nil,
            rangeKeyword: nil,
            inToken: SyntaxToken(tree, SyntaxKind.IdentifierToken, position, "in", nil),
            collection: NameExpressionSyntax(tree, sourceToken),
            body: ExpressionStatementSyntax(
                tree,
                AccessorExpressionSyntax(
                    tree,
                    NameExpressionSyntax(
                        tree,
                        SyntaxToken(tree, SyntaxKind.IdentifierToken, position, collectionLocal.Name, nil)
                    ),
                    SyntaxToken(tree, SyntaxKind.DotToken, position, ".", nil),
                    addCall
                )
            )
        )
        var bound = bindStatementList(ImmutableArray.Create[StatementSyntax](loop), nil, nil, nil).Single()
        if targetElementType != nil {
            bound = CollectionSpreadLoopRewriter(this, collectionLocal, targetElementType, spread).Rewrite(bound)
        }
        return ImmutableArray.Create[BoundStatement](
            BoundVariableDeclaration(spread, sourceLocal, source),
            Lowerer.Lower(bound, $scope.References)
        )
    }

    private func RewriteCollectionSpreadLambda(
        literal BoundFunctionLiteralExpression,
        targetElementType TypeSymbol,
        spread SpreadElementExpressionSyntax
    ) BoundFunctionLiteralExpression {
        let body = cast[BoundBlockStatement](
            CollectionSpreadLoopRewriter(this, literal.Function.Parameters[0], targetElementType, spread).Rewrite(
                literal.Body
            )
        )
        return BoundFunctionLiteralExpression(
            literal.Syntax,
            literal.Function,
            literal.FunctionType,
            body,
            literal.CapturedVariables
        )
    }

    private func BindConvertedCollectionAddCall(
        receiverVariable VariableSymbol,
        itemVariable VariableSymbol,
        targetElementType TypeSymbol,
        spread SpreadElementExpressionSyntax
    ) BoundExpression {
        let placeholderName = "$$spreadconverted" +
            Interlocked.Increment(&binderCtx.SyntheticLocalCounter).ToString(CultureInfo.InvariantCulture)
        let placeholderToken = SyntaxToken(
            spread.SyntaxTree,
            SyntaxKind.IdentifierToken,
            spread.Span.Start,
            placeholderName,
            nil
        )
        let placeholder = LocalVariableSymbol(placeholderName, isReadOnly: true, targetElementType)
        var add BoundExpression
        let previousScope = $scope
        $scope = BoundScope($scope)
        try {
            $scope.TryDeclareVariable(receiverVariable)
            $scope.TryDeclareVariable(placeholder)
            add = BindCollectionAddCall(
                receiverVariable,
                spread,
                ImmutableArray.Create[ExpressionSyntax](NameExpressionSyntax(spread.SyntaxTree, placeholderToken))
            )
        } finally {
            $scope = previousScope
        }
        let convertedItem = conversions.BindConversion(
            spread.Location,
            BoundVariableExpression(spread, itemVariable),
            targetElementType
        )
        return CollectionSpreadItemSubstitutionRewriter(placeholder, convertedItem).Rewrite(add)
    }

    private class CollectionSpreadLoopRewriter : BoundTreeRewriter {
        private let binder ExpressionBinder
        private let receiver VariableSymbol
        private let targetElementType TypeSymbol
        private let spread SpreadElementExpressionSyntax

        init(
            binder ExpressionBinder,
            receiver VariableSymbol,
            targetElementType TypeSymbol,
            spread SpreadElementExpressionSyntax
        ) {
            this.binder = binder
            this.receiver = receiver
            this.targetElementType = targetElementType
            this.spread = spread
        }

        func Rewrite(statement BoundStatement) BoundStatement -> RewriteStatement(statement)

        protected override func RewriteForRangeStatement(node BoundForRangeStatement) BoundStatement {
            let add = binder.BindConvertedCollectionAddCall(receiver, node.ValueVariable, targetElementType, spread)
            return BoundForRangeStatement(
                node.Syntax,
                node.KeyVariable,
                node.ValueVariable,
                node.Collection,
                node.IterationKind,
                BoundExpressionStatement(spread, add),
                node.BreakLabel,
                node.ContinueLabel,
                node.Enumeration
            )
        }
    }

    private class CollectionSpreadItemSubstitutionRewriter : BoundTreeRewriter {
        private let placeholder VariableSymbol
        private let replacement BoundExpression

        init(placeholder VariableSymbol, replacement BoundExpression) {
            this.placeholder = placeholder
            this.replacement = replacement
        }

        func Rewrite(expression BoundExpression) BoundExpression -> RewriteExpression(expression)

        protected override func RewriteVariableExpression(
            node BoundVariableExpression
        ) BoundExpression -> if object.ReferenceEquals(node.Variable, placeholder) {
            replacement
        } else {
            cast[BoundExpression](node)
        }
    }

    /// Issue #1567: lowers a <em>member</em> collection initializer
    /// (`Member: { a, b }` / `Member = { a, b }`) that populates a
    /// get-only (or settable) collection property of a just-constructed
    /// [`receiver`](paramref). Reads `receiver.Member` — a get-only
    /// property is readable even though it cannot be assigned — once. For a
    /// reference type, the local holds the object. For a value type, the local
    /// aliases writable storage. Both use the same element binding.
    /// Returns `false` when the member is not a collection (its
    /// type exposes no accessible `Add` for non-indexed elements), so the
    /// caller falls back to its normal assignment / GS0127 handling.
    private func TryEmitMemberCollectionInitializer(
        receiver BoundExpression,
        memberName string,
        anchor SyntaxNode,
        braced CollectionInitializerExpressionSyntax,
        statements ImmutableArray[BoundStatement].Builder
    ) bool {
        let tree = anchor.SyntaxTree
        let position = anchor.Span.Start
        let nameToken = SyntaxToken(tree, SyntaxKind.IdentifierToken, position, memberName, nil)
        let nameSyntax = NameExpressionSyntax(tree, nameToken)
        let propRead = BindAccessorStep(receiver, classSymbol: nil, nameSyntax)
        if propRead is BoundMethodGroupExpression or BoundClrMethodGroupExpression {
            let _ = MethodGroupDiagnostics.ReportRequiresTarget(Diagnostics, propRead, anchor.Location)
            return true
        }
        if propRead is BoundErrorExpression || propRead.Type == nil || propRead.Type == TypeSymbol.Error {
            return false
        }
        ApplySubExpressionNarrowingEffects(nameSyntax, propRead)
        // Reference nullability is metadata-only here. Keep the runtime value
        // unchecked so assignment/Add arguments run before callvirt observes a
        // null receiver, matching C# evaluation order.
        let memberLocalType = if propRead.Type.TryGetStatedNullableUnderlying(out var nullableMemberUnderlying) &&
            Conversion.IsReferenceLikeTarget(nullableMemberUnderlying) {
            nullableMemberUnderlying
        } else {
            propRead.Type
        }
        let nestedObjectAssignments = ImmutableArray.CreateBuilder[AssignmentExpressionSyntax?](braced.Elements.Count)
        var hasNonIndexedElement = false
        var hasSpreadElement = false
        var allElementsAreAssignments = braced.Elements.Count > 0
        for element in braced.Elements {
            let expressionElement = element as ExpressionCollectionElementSyntax
            let assignment AssignmentExpressionSyntax? = expressionElement?.Expression as AssignmentExpressionSyntax
            nestedObjectAssignments.Add(assignment)
            allElementsAreAssignments &= assignment != nil
            hasNonIndexedElement |= !(element is IndexedCollectionElementSyntax) &&
                !(element is MemberCollectionElementSyntax)
            hasSpreadElement |= expressionElement?.Expression is SpreadElementExpressionSyntax
        }
        let isNestedObjectInitializer = allElementsAreAssignments
        if !isNestedObjectInitializer &&
            (
                (hasNonIndexedElement && !HasCollectionAdd(memberLocalType)) ||
                    (hasSpreadElement && !HasUnaryCollectionAdd(memberLocalType))
            ) {
            return false
        }
        let needsAddress = braced.Elements.Count != 0 && !ReceiverTypeIsReference(memberLocalType)
        let lacksStorage = needsAddress && !IsWritableStructFieldReceiver(propRead)
        let diagnosticStart = Diagnostics.Count
        // Bind entries before reporting a storage error. Invalid entries keep their own diagnostics.
        let body = if lacksStorage { ImmutableArray.CreateBuilder[BoundStatement]() } else { statements }
        let tempName = "$$collinit" +
            Interlocked.Increment(&binderCtx.SyntheticLocalCounter).ToString(CultureInfo.InvariantCulture)
        let memberLocal = LocalVariableSymbol(tempName, isReadOnly: false, memberLocalType)
        var capture = propRead
        if needsAddress && !lacksStorage {
            memberLocal.RefKind = RefKind.Ref
            while capture is BoundBlockExpression block {
                body.AddRange(block.Statements)
                capture = block.Expression
            }
            memberLocal.ManagedReferenceOrigin = capture
            capture = BoundAddressOfExpression(braced, capture)
        }
        $scope.TryDeclareVariable(memberLocal)
        body.Add(BoundVariableDeclaration(braced, memberLocal, capture))
        if isNestedObjectInitializer {
            for assignment in nestedObjectAssignments {
                let nonNullAssignment = Invariant.Required(
                    assignment,
                    "a nested collection initializer contains only assignment elements",
                    expression: "assignment"
                )
                let initializer = PropertyInitializerSyntax(
                    nonNullAssignment.SyntaxTree,
                    nonNullAssignment.IdentifierToken,
                    nonNullAssignment.EqualsToken,
                    nonNullAssignment.Expression
                )
                let boundAssignment BoundExpression? = BindObjectInitializerAssignment(
                    memberLocal,
                    memberLocalType,
                    initializer
                )
                if boundAssignment != nil {
                    ApplySubExpressionNarrowingEffects(initializer, boundAssignment)
                    body.Add(BoundExpressionStatement(initializer, boundAssignment))
                }
            }
        } else {
            EmitCollectionElementAddStatements(memberLocal, braced.Elements, body)
        }
        if lacksStorage && !Diagnostics.HasErrorSince(diagnosticStart) {
            Diagnostics.ReportFieldAssignmentThroughStructTemporary(anchor.Location, memberName, memberLocalType)
        }
        return true
    }

    /// Issue #479 / ADR-0117: lowers one bare / key:value collection element to
    /// an `Add(...)` call on the synthetic collection local. A synthetic
    /// (cref:CallExpressionSyntax) named `Add` is bound through the
    /// shared accessor-call path so overload resolution, generic-argument
    /// inference, and parameter conversions all match a hand-written
    /// `coll.Add(...)`.
    private func BindCollectionAddCall(
        receiverLocal VariableSymbol,
        anchor SyntaxNode,
        arguments ImmutableArray[ExpressionSyntax]
    ) BoundExpression {
        let receiver = BoundVariableExpression(anchor, receiverLocal)
        let addCall = SynthesizeInstanceCall(anchor, "Add", arguments)
        let result = BindAccessorCall(receiver, classSymbol: nil, addCall)
        binderCtx.CompleteUseSiteExpression?(addCall, result)
        return result
    }

    /// Issue #479 / ADR-0117: builds a synthetic instance-call syntax node
    /// (`Add(arg0, arg1, …)`) anchored at [`anchor`](paramref) so the
    /// shared call binder can resolve the method and bind the argument syntaxes.
    private func SynthesizeInstanceCall(
        anchor SyntaxNode,
        methodName string,
        arguments ImmutableArray[ExpressionSyntax]
    ) CallExpressionSyntax {
        let tree = anchor.SyntaxTree
        let position = anchor.Span.Start
        let identifier = SyntaxToken(tree, SyntaxKind.IdentifierToken, position, methodName, nil)
        let openParen = SyntaxToken(tree, SyntaxKind.OpenParenthesisToken, position, "(", nil)
        let closeParen = SyntaxToken(tree, SyntaxKind.CloseParenthesisToken, position, ")", nil)
        let nodesAndSeparators = ImmutableArray.CreateBuilder[SyntaxNode]()
        for var i = 0; i < arguments.Length; i++ {
            nodesAndSeparators.Add(arguments[i])
            if i < arguments.Length - 1 {
                nodesAndSeparators.Add(SyntaxToken(tree, SyntaxKind.CommaToken, position, ",", nil))
            }
        }
        let argumentList = GSharp
            .Core
            .CodeAnalysis
            .Syntax
            .SeparatedSyntaxList[ExpressionSyntax](nodesAndSeparators.ToImmutable())
        let call = CallExpressionSyntax(tree, identifier, openParen, argumentList, closeParen)
        // Issue #4013: mark a synthesized collection-initializer `Add` so the
        // instance-call candidate lookup keeps offering an explicitly
        // implemented interface `Add` for THIS node only. An ordinary
        // author-written `xs.Add(…)` no longer reaches such a member — that is
        // the fix — but ADR-0117's collection literals and the #3096 spread
        // form legitimately fill a `Dictionary[K, V]` through the explicit
        // `ICollection<KeyValuePair<K, V>>.Add`, lowering the call through the
        // interface. Every synthesized `Add` in this binder is a collection
        // initializer's; the mark is per-node, so the arguments bound inside it
        // are unaffected.
        if string.Equals(methodName, "Add", StringComparison.Ordinal) {
            SynthesizedCollectionAddCalls.Add(call, MarkerValue)
        }
        return call
    }

    private func BindCollectionElementsForDiagnostics(
        syntax CollectionInitializerExpressionSyntax,
        skipMemberElements bool = false
    ) {
        let _ = BindCollectionElementValues(syntax, skipMemberElements)
    }

    /// Binds the element values of a collection initializer that cannot be applied, for their
    /// diagnostics, and returns them so an error can keep them for the semantic model (#6150).
    private func BindCollectionElementValues(
        syntax CollectionInitializerExpressionSyntax,
        skipMemberElements bool = false
    ) ImmutableArray[BoundExpression] {
        let values = ImmutableArray.CreateBuilder[BoundExpression]()
        for element in syntax.Elements {
            switch element {
                case member is MemberCollectionElementSyntax {
                    if !skipMemberElements {
                        values.Add(BindExpression(member.Initializer.Value))
                    }
                }
                case ExpressionCollectionElementSyntax{Expression: SpreadElementExpressionSyntax spread} {
                    values.Add(BindExpression(spread.Expression))
                }
                case bare is ExpressionCollectionElementSyntax {
                    values.Add(BindExpression(bare.Expression))
                }
                case keyed is KeyedCollectionElementSyntax {
                    values.Add(BindExpression(keyed.Key))
                    values.Add(BindExpression(keyed.Value))
                }
                case indexed is IndexedCollectionElementSyntax {
                    values.Add(BindExpression(indexed.Key))
                    values.Add(BindExpression(indexed.Value))
                }
            }
        }
        return values.ToImmutable()
    }

    internal func TryBindIntrinsicCall(
        syntax CallExpressionSyntax,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        let name = syntax.Identifier.ValueText
        switch name {
            case "adapt" when syntax.Identifier.Text == "adapt" {
                {
                    result = bindStructuralAdaptation(syntax)
                    return true
                }
            }
            case "cast" {
                {
                    if syntax.TypeArgumentList == nil || syntax.TypeArgumentList.Arguments.Count != 1 {
                        Diagnostics.ReportWrongTypeArgumentCount(
                            syntax.TypeArgumentList?.Location ?? syntax.Identifier.Location,
                            name,
                            expectedCount: 1,
                            actualCount: syntax.TypeArgumentList?.Arguments.Count ?? 0
                        )
                        result = BoundErrorExpression(syntax)
                        return true
                    }
                    if syntax.Arguments.Count != 1 {
                        Diagnostics.ReportWrongArgumentCount(
                            syntax.Identifier.Location,
                            name,
                            expectedCount: 1,
                            actualCount: syntax.Arguments.Count
                        )
                        result = BoundErrorExpression(syntax)
                        return true
                    }
                    var targetType TypeSymbol? = bindTypeClause(syntax.TypeArgumentList!!.Arguments[0])
                    if targetType == nil {
                        result = BoundErrorExpression(syntax)
                        return true
                    }
                    // ADR-0186 §9: `cast[T]`'s argument is a cast target, not a
                    // slot — its top level is left alone in an oblivious scope
                    // (nested positions keep their platform reading), so
                    // `cast[string](o)` still produces a non-null `string`.
                    targetType = PlatformTypeSymbol.StripTopLevel(targetType)
                    reportObsoleteUseIfApplicable(
                        syntax.TypeArgumentList!!.Arguments[0].Location,
                        targetType,
                        targetType.Name
                    )
                    result = BindExplicitCastOperand(syntax.Arguments[0], targetType)
                    return true
                }
            }
            case "len", "cap", "append", "delete", "close" {
                {
                    // ADR-0174 D12/D13 / GS0566: the Go-style built-ins are retired
                    // in favour of the members every receiver already has. A
                    // user-defined function or variable of the same name is an ordinary call
                    // (the ADR keeps these names free for users), so only the bare,
                    // otherwise-undefined spelling reports. The arguments are still
                    // bound so their own diagnostics surface, and the first
                    // argument's type picks the replacement the message names for
                    // THIS site.
                    if $scope.TryLookupSymbol(name) is VariableSymbol || !$scope.TryLookupFunctions(name).IsEmpty {
                        return false
                    }
                    let arguments = ImmutableArray.CreateBuilder[BoundExpression](syntax.Arguments.Count)
                    for argument in syntax.Arguments {
                        arguments.Add(BindExpression(argument))
                    }
                    let argumentTexts = syntax
                        .Arguments
                        .Select((argument ExpressionSyntax) -> syntax.SyntaxTree.Text.ToString(argument.Span))
                        .ToImmutableArray()
                    Diagnostics.ReportRetiredBuiltin(
                        syntax.Location,
                        syntax.SyntaxTree.Text.ToString(syntax.Span),
                        RetiredBuiltins.GetReplacementGuidance(
                            name,
                            if arguments.Count > 0 { arguments[0].Type } else { default(TypeSymbol?) },
                            argumentTexts
                        )
                    )
                    result = BoundErrorExpression(syntax)
                    return true
                }
            }
            default {
                return false
            }
        }
    }

    internal func TryBindClrConstructorCall(
        syntax CallExpressionSyntax,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        let name = syntax.Identifier.ValueText
        var clrType Type? = nil
        var openGenericDefinition Type? = nil
        var symbolicTypeArgs = default(ImmutableArray[TypeSymbol])
        if syntax.TypeArgumentList is {} typeArgumentList {
            // `List[int]()`, `Dictionary[string, int]()`, etc. Resolve the open
            // generic via imports (mangled `Name`N`) and construct the closed
            // type via Type.MakeGenericType.
            if !$scope.TryLookupImportedGenericClass(
                name,
                typeArgumentList.Arguments.Count,
                out var openType,
                out var openAmbiguity
            ) {
                if TryFindImportedClassExpectedArity(name, typeArgumentList.Arguments.Count, out var expectedArity) {
                    for arg in typeArgumentList.Arguments {
                        let _ = bindTypeClause(arg)
                    }
                    BindCallArgumentsForErrorRecovery(syntax.Arguments)
                    // A source generic type can have the name of a non-generic imported class
                    // (`class Range[T]` and `System.Range`). The name then denotes a generic type, so
                    // report its arity, not GS0643 (#6203).
                    let reportedArity = if expectedArity == 0 {
                        $scope.GetGenericArityOfName(
                            name,
                            typeArgumentList.Arguments.Count,
                            (arity int32) -> LookupSourceTypeByArity(name, arity)
                        )
                    } else {
                        expectedArity
                    }
                    Diagnostics.ReportWrongTypeArgumentCount(
                        typeArgumentList.Location,
                        name,
                        reportedArity,
                        typeArgumentList.Arguments.Count
                    )
                    result = BoundErrorExpression(syntax)
                    return true
                }
                return false
            }
            // Issue #3734: constructing a bare homonym is the same coin flip as
            // naming one in a type clause.
            if openAmbiguity != nil {
                Diagnostics.ReportAmbiguousImportedTypeReference(syntax.Identifier.Location, name, openAmbiguity)
            }
            if !TryResolveClrConstructionTypeArgs(
                typeArgumentList,
                out var clrArgs,
                out symbolicTypeArgs,
                out var hasSymbolicArg
            ) {
                BindCallArgumentsForErrorRecovery(syntax.Arguments)
                result = BoundErrorExpression(syntax)
                return true
            }
            // Issue #4032 (review finding 1): the constraint check added for
            // type CLAUSES did not cover the direct-construction expression
            // `Handler[string]()`, so under MetadataLoadContext — where
            // MakeGenericType validates nothing — that spelling still emitted an
            // instantiation the CLR refuses and threw TypeLoadException at run
            // time. Same defect, same remedy, one syntax over.
            if Binder.ReportUnsatisfiedGenericTypeConstraint(
                Diagnostics,
                openType,
                clrArgs,
                symbolicTypeArgs,
                syntax.Identifier.Location,
                bindingScope: $scope,
                typeArgumentLocation: (i int32) -> typeArgumentList.Arguments[i].Location
            ) {
                // Issue #4051: `false` here means "not a CLR constructor call",
                // and overload resolution answered the question it was then
                // left holding with `GS0130 Function 'Handler' doesn't exist` —
                // beside the accurate GS0152, about a type that plainly does
                // exist. It IS a CLR constructor call; it is just a refused
                // one, and the refusal has already been explained. Claim it
                // with an error node so nothing downstream invents a second
                // reason.
                result = BoundErrorExpression(syntax)
                return true
            }
            try {
                clrType = openType.MakeGenericType(clrArgs)
            } catch (ArgumentException) {
                return false
            }
            // Issue #671: when one or more type arguments is a G# user-defined
            // type (its ClrType is null because the TypeDef is only produced
            // during emit), the closed CLR shape was type-erased to
            // `Open<object,...>`. Keep the openGenericDefinition + the real
            // symbolic args so the emitter can later re-emit the parent
            // TypeSpec using the user-defined TypeDef tokens.
            if !hasSymbolicArg {
                symbolicTypeArgs = default(ImmutableArray[TypeSymbol])
            } else {
                openGenericDefinition = openType
            }
        } else {
            if $scope.TryLookupTypeAlias(name, preferredArity: 0, out var typeAlias) &&
                CallBindingHandleQueries.TryExtractImportedConstructorTarget(
                    typeAlias,
                    $scope.References,
                    out var aliasClr,
                    out var aliasOpenDef,
                    out var aliasSymArgs
                ) {
                clrType = aliasClr
                if aliasOpenDef != nil && !aliasSymArgs.IsDefaultOrEmpty {
                    openGenericDefinition = aliasOpenDef
                    symbolicTypeArgs = aliasSymArgs
                }
            } else if $scope.TryLookupImport(name, out var aliasImport) &&
                aliasImport.IsAlias &&
                $scope.TryResolveType(aliasImport.Target, out var aliasedType) {
                clrType = aliasedType
            } else if $scope.TryLookupImportedClass(name, declaration: nil, out var importedClass, out var ambiguity) {
                // Issue #3734: `Thing()` with two imports each exporting a
                // `Thing` constructs whichever import came first.
                if ambiguity != nil {
                    Diagnostics.ReportAmbiguousImportedTypeReference(syntax.Identifier.Location, name, ambiguity)
                }
                clrType = importedClass.ClassType
            } else {
                let resolved = lookupTypeToken(syntax.Identifier)
                if resolved == TypeSymbol.Error {
                    result = BoundErrorExpression(syntax)
                    return true
                }
                if CallBindingHandleQueries.TryExtractImportedConstructorTarget(
                    resolved,
                    $scope.References,
                    out var resolvedClr,
                    out var resolvedOpenDef,
                    out var resolvedSymArgs
                ) {
                    clrType = resolvedClr
                    if resolvedOpenDef != nil && !resolvedSymArgs.IsDefaultOrEmpty {
                        openGenericDefinition = resolvedOpenDef
                        symbolicTypeArgs = resolvedSymArgs
                    }
                } else {
                    return false
                }
            }
        }
        if clrType is not Type resolvedClrType {
            return false
        }
        if syntax.TypeArgumentList == nil && resolvedClrType.IsGenericTypeDefinition {
            // User wrote `List(...)` without `[T]`; can't construct an open generic.
            return false
        }
        // Issue #3421 / #6286 / #6288: nullable targets and single-argument calls on
        // CLR delegates, abstract classes, and interfaces bind directly as conversions.
        if TryBindClrNonConstructorCall(resolvedClrType, syntax, openGenericDefinition, symbolicTypeArgs, out result) {
            return true
        }
        // Issue #2263: for an imported `data class` the CLR type carries a real
        // primary `.ctor`, so TryBindClrConstructorFromType below would succeed
        // and yield a plain ImportedTypeSymbol result — a DUAL identity, since
        // the type-clause / member-access / return paths already resolve the
        // same type to its semantic-aggregate StructSymbol. That inconsistency
        // is exactly what makes `with`/copy on a locally-constructed data class
        // fail non-deterministically. Bind construction through the semantic
        // aggregate FIRST (it lowers to the same struct-literal node as `with`)
        // so a data class resolves to the SAME StructSymbol everywhere.
        // Issue #2291: a `data struct` (including an imported C# `record
        // struct`) has the identical dual-identity problem — its CLR type
        // also carries a real primary `.ctor`, so without this same
        // aggregate-first check for value types, TryBindClrConstructorFromType
        // below binds `Point(1, 2)` to a plain (non-aggregate) ImportedTypeSymbol,
        // and the resulting receiver never satisfies `structType.IsData` for
        // `with`/copy. Generalize the check to both kinds (drop the
        // `IsClass`-only restriction) so a data class AND a data struct both
        // resolve construction through the one semantic aggregate.
        if syntax.Arguments.Count == 0 &&
            $scope.TryCreateSemanticAggregate(resolvedClrType, out var zeroAggregate) &&
            zeroAggregate is {IsData: true, IsClass: false, HasDataConstructionPrimary: false} zeroData &&
            !BoundStructLiteralExpression.ValidateDataConstructor(
                zeroData,
                Diagnostics,
                syntax,
                this.function,
                binderCtx.CanAccessInternalMembers(resolvedClrType.Assembly)
            ) {
            result = BoundErrorExpression(syntax)
            return true
        }
        if openGenericDefinition == nil &&
            $scope.TryCreateSemanticAggregate(resolvedClrType, out var dataClassAggregate) &&
            dataClassAggregate.IsData &&
            dataClassAggregate.HasPrimaryConstructor {
            // Issue #2550: gsc data classes also expose a parameterless CLR
            // constructor as an implementation detail. Bind their source-level
            // construction through the imported primary-constructor metadata
            // so `Settings()` supplies declared defaults instead of selecting
            // that zero-initializing constructor. C# records have no gsc marker
            // and keep using CLR overload resolution (#2291/#2458).
            if dataClassAggregate.IsClass && ImportedAssemblySemantics.TryGetTypeSemantics(resolvedClrType, out _) {
                let primaryParameterCount = dataClassAggregate.PrimaryConstructorParameters.Length
                var primaryAcceptsArity = syntax.Arguments.Count <= primaryParameterCount
                if primaryAcceptsArity {
                    for var i = syntax.Arguments.Count; i < primaryParameterCount; i++ {
                        primaryAcceptsArity &= dataClassAggregate
                            .PrimaryConstructorParameters[i]
                            .HasExplicitDefaultValue
                    }
                }
                var hasMatchingSecondaryConstructor = false
                if !primaryAcceptsArity {
                    for constructor in ClrTypeUtilities.SafeGetConstructors(
                        resolvedClrType,
                        BindingFlags.Public | BindingFlags.Instance
                    ) {
                        if constructor.GetParameters().Length == syntax.Arguments.Count {
                            hasMatchingSecondaryConstructor = true
                            break
                        }
                    }
                }
                if !primaryAcceptsArity && hasMatchingSecondaryConstructor {
                    let boundSecondary = TryBindClrConstructorFromType(
                        resolvedClrType,
                        syntax,
                        out result,
                        out var noApplicableSecondary,
                        out var secondaryArguments,
                        resultTypeOverride: dataClassAggregate
                    )
                    if boundSecondary {
                        result = Invariant.Required(
                            result,
                            "a successful secondary constructor binding produces a result",
                            expression: "result"
                        )
                        return true
                    }
                    return FinishClrConstructorBindingFailure(
                        syntax,
                        name,
                        noApplicableSecondary,
                        secondaryArguments,
                        &result,
                        dataClassAggregate
                    )
                }
                result = overloads.BindConstructorCallExpression(syntax, dataClassAggregate)
                return true
            }
            let bound = TryBindClrConstructorFromType(
                resolvedClrType,
                syntax,
                out result,
                out var noApplicableOverload,
                out var aggregateArguments,
                resultTypeOverride: dataClassAggregate
            )
            if bound {
                result = Invariant.Required(
                    result,
                    "a successful aggregate constructor binding produces a result",
                    expression: "result"
                )
                return true
            }
            return FinishClrConstructorBindingFailure(
                syntax,
                name,
                noApplicableOverload,
                aggregateArguments,
                &result,
                dataClassAggregate
            )
        }
        if TryBindClrConstructorFromType(
            resolvedClrType,
            syntax,
            out result,
            out var clrNoApplicableOverload,
            out var clrArguments,
            openGenericDefinition,
            symbolicTypeArgs
        ) {
            return true
        }
        if openGenericDefinition == nil &&
            $scope.TryCreateSemanticAggregate(resolvedClrType, out var aggregate) &&
            aggregate.HasPrimaryConstructor {
            result = overloads.BindConstructorCallExpression(syntax, aggregate)
            return true
        }
        return FinishClrConstructorBindingFailure(
            syntax,
            name,
            clrNoApplicableOverload,
            clrArguments,
            &result,
            if openGenericDefinition != nil && !symbolicTypeArgs.IsDefaultOrEmpty {
                ImportedTypeSymbol.GetConstructed(resolvedClrType, openGenericDefinition, symbolicTypeArgs)
            } else {
                TypeSymbol.FromClrTypeWithoutNullability(resolvedClrType, NullabilityFreeReason.TypeStructure)
            }
        )
    }

    /// Issue #5189: the closed CLR constructor type erases a same-compilation
    /// enum type argument to `object`, so its array parameter is `object[]`.
    /// An enum array argument rides through overload resolution as `int32[]`,
    /// which is not applicable to `object[]`. Use `object[]` for that argument
    /// so `Span[E](array)` selects the array constructor.
    /// @param argumentType The symbolic type of the bound argument.
    /// @param clrType The CLR type that overload resolution uses for the argument.
    /// @param symbolicTypeArgs The symbolic type arguments of the constructed type.
    /// @returns The CLR type to use for overload resolution.
    private func EraseEnumElementArrayForClosedConstruction(
        constructedClrType Type,
        argumentType TypeSymbol,
        clrType Type,
        symbolicTypeArgs ImmutableArray[TypeSymbol]
    ) Type {
        if symbolicTypeArgs.IsDefaultOrEmpty || !clrType.IsSZArray {
            return clrType
        }
        let element TypeSymbol? = switch argumentType {
            case slice is SliceTypeSymbol: slice.ElementType
            case array is ArrayTypeSymbol: array.ElementType
            default: nil
        }
        if element is EnumSymbol {
            let index = symbolicTypeArgs.IndexOf(element)
            if index >= 0 &&
                constructedClrType.IsGenericType &&
                index < constructedClrType.GetGenericArguments().Length &&
                ClrTypeUtilities.AreSame(constructedClrType.GetGenericArguments()[index], typeof(object)) {
                return typeof(object).MakeArrayType()
            }
        }
        return clrType
    }

    /// Binds a call that no constructor of an imported type accepts as a conversion, or reports it.
    /// @param memberMayFollow Whether the caller goes on with another member when this method returns false. A
    /// `default` without a type fits every type, so it does not convert to the imported one then.
    private func FinishClrConstructorBindingFailure(
        syntax CallExpressionSyntax,
        typeName string,
        noApplicableOverload bool,
        boundArguments ImmutableArray[BoundExpression],
        @NotNullWhen(true) ref result BoundExpression?,
        conversionTarget TypeSymbol? = nil,
        memberMayFollow bool = false
    ) bool {
        let constructedType = conversionTarget
        var conversionTarget = conversionTarget
        if noApplicableOverload &&
            MemberLookupHandleQueries.TryGetReflectionType(
                conversionTarget,
                $scope.References,
                out var failedCtorClr,
                allowSymbolicErasure: true
            ) &&
            TryReportMissingAssemblyReferenceForMember(
                syntax.Identifier.Location,
                failedCtorClr,
                ".ctor",
                isStatic: false,
                callArgCount: syntax.Arguments.Count
            ) {
            result = BoundErrorExpression(syntax)
            return true
        }
        if noApplicableOverload &&
            syntax.Arguments.Count == 1 &&
            boundArguments.Length == 1 &&
            conversionTarget != nil {
            if syntax.NullableQuestionToken is {} nullableTargetQuestion {
                conversionTarget = binderCtx.BindSourceNullable(conversionTarget, nullableTargetQuestion.Location)
            }
            let argument = boundArguments[0]
            // Issue #3684 (family F8): the same fallback must cover the
            // value-typed target. `ImmutableArray[ParameterSymbol](method.Invoke(…))`
            // is a G# conversion call over an IMPORTED GENERIC value type — a
            // plain C# `(ImmutableArray<ParameterSymbol>)` cast — but the type
            // name binds as a constructor call, no `.ctor` takes a single
            // `object?`, and the reference-cast fallback below rejects a value
            // type outright, so the whole shape reported GS0267. An unboxing
            // cast from `object`/`ValueType`/`Enum`/a implemented interface is
            // exactly as checked (and as runtime-throwing) as the reference
            // case, so it belongs on the same fallback.
            if Conversion.HasCheckedReferenceConversion(argument.Type, conversionTarget) ||
                Conversion.HasCheckedUnboxingConversion(argument.Type, conversionTarget) {
                result = BindAuthoredArgumentConversion(syntax, argument, conversionTarget)
                return true
            }
            // Issue #3684 (family F8), third shape: a DELEGATE target —
            // `Func[TypeSymbol, TypeSymbol]((e TypeSymbol) -> …)`, the G# form
            // of a C# `(Func<TypeSymbol, TypeSymbol>)(e => …)` cast. The CLR
            // delegate `.ctor` takes `(object, IntPtr)`, so a one-argument call
            // never resolves and the whole conversion reported GS0267. Bind it
            // as the conversion it is, but only when one genuinely exists —
            // an argument that cannot convert still falls through to GS0267.
            if MemberLookupHandleQueries.IsImportedDelegateType(conversionTarget) &&
                argument.Type is {} argumentType &&
                Conversion.Classify(argumentType, conversionTarget).Exists {
                result = BindAuthoredArgumentConversion(syntax, argument, conversionTarget)
                return true
            }
            // Issue #3749, fourth shape: an ENUM (or any other) target reached
            // through the dotted spelling. The three arms above enumerate
            // particular conversion kinds; the simple-name conversion-call path
            // in `OverloadResolver.BindCallExpression` instead applies the
            // ADR-0047 §6 rule generally — a one-argument `T(x)` over a
            // non-constructible `T` IS the explicit conversion. Mirror that
            // here so `DebuggableAttribute.DebuggingModes(2)` reads the same as
            // the unnested `SomeEnum(2)`. Gated on an existing conversion, so a
            // genuinely unconvertible argument still falls through to the
            // not-found/overload diagnostics rather than a new one.
            if ClassifyConversionOfWaitingArgument(boundArguments, conversionTarget) !=
            ClrOverloadResolution.ImplicitConversionKind.None ||
                !memberMayFollow &&
                ConvertsBareDefault(argument, conversionTarget) ||
                argument.Type is {} sourceType &&
                sourceType != TypeSymbol.Error &&
                Conversion.Classify(sourceType, conversionTarget).Exists {
                // The conversion uses the type, as in `OverloadResolver.BindCallExpression`.
                reportObsoleteUseIfApplicable(syntax.Identifier.Location, conversionTarget, conversionTarget.Name)
                result = BindAuthoredArgumentConversion(syntax, argument, conversionTarget)
                return true
            }
        }
        if syntax.TypeArgumentList == nil {
            result = nil
            return false
        }
        if result != nil {
            return true
        }
        if !noApplicableOverload {
            return false
        }
        ReportNoApplicableClrConstructor(syntax, typeName, constructedType, boundArguments)
        result = BoundErrorExpression(syntax)
        return true
    }

    /// Returns whether `T(x)` converts a `default` without a type to the imported type `T`. Such a `default`
    /// converts to every type, so `T` decides: a constructor that takes an argument means that the call has too few of
    /// them, also one whose signature names a type of an assembly that was not supplied. A G# struct can have a primary
    /// constructor that is not in its metadata. `System.Void` has no constructor and no values either.
    /// O(n) time in the number of constructors.
    private func ConvertsBareDefault(argument BoundExpression, target TypeSymbol) bool {
        return argument is BoundDefaultExpression &&
            argument.Type == TypeSymbol.Error &&
            target != TypeSymbol.Void &&
            MemberLookupHandleQueries.TryGetReflectionType(
                target,
                $scope.References,
                out var clrType,
                allowSymbolicErasure: true
            ) &&
            AccessibleClrConstructors(clrType).All(
                (constructor ConstructorInfo) -> constructor.GetParameters().Length == 0
            ) &&
            !MissingAssemblyReferenceInspector.TryFindMissingMemberReference(
                clrType,
                ".ctor",
                isStatic: false,
                $scope.References,
                out _,
                canAccessInternalsOf: CanAccessInternalsOf,
                checkHierarchy: false
            ) &&
            !($scope.TryCreateSemanticAggregate(clrType, out var aggregate) && aggregate.HasPrimaryConstructor)
    }

    /// Issue #6933: reports that no constructor of an imported type accepts the arguments. The error is that of
    /// a waiting argument when there is one to report, as in a method call, and otherwise GS0267.
    /// @param candidates The constructors that the call can mean, or nil for all accessible ones.
    private func ReportNoApplicableClrConstructor(
        syntax CallExpressionSyntax,
        typeName string,
        constructedType TypeSymbol?,
        arguments ImmutableArray[BoundExpression],
        candidates []?ConstructorInfo = nil
    ) {
        overloads.TryAnalyzeCallArgumentLayout(syntax.Arguments, out _, out var argumentNames)
        if arguments.Any(IsDeferredBranchyClrArgumentPlaceholder) &&
            constructedType is {} type &&
            MemberLookupHandleQueries.TryGetReflectionType(
                type,
                $scope.References,
                out var clrType,
                allowSymbolicErasure: true
            ) {
            // A constructor that another argument rules out does not say what a waiting argument has to be.
            let fitting = ConstructorsForOrdinaryArguments(
                syntax,
                type,
                candidates ?? AccessibleClrConstructors(clrType),
                arguments,
                argumentNames
            )
            if TryReportDeferredBranchyClrCallFailure(
                fitting,
                arguments,
                syntax,
                argumentNames,
                type,
                default(ImmutableArray[TypeSymbol])
            ) ||
                TryReportErrorsInsideWaitingArguments(arguments) {
                return
            }
        }
        Diagnostics.ReportNoApplicableOverload(syntax.Identifier.Location, typeName)
    }

    /// Issue #6933: returns the constructors that take every argument with a type of its own. A `default` without a
    /// type fits every parameter, so it stands for the waiting arguments, and for lambdas, which get their type from
    /// the parameter as well. O(n) resolutions of one constructor.
    private func ConstructorsForOrdinaryArguments(
        syntax CallExpressionSyntax,
        constructedType TypeSymbol,
        constructors []ConstructorInfo,
        arguments ImmutableArray[BoundExpression],
        argumentNames ImmutableArray[string]
    ) []ConstructorInfo {
        let ordinary = arguments
            .Select(
                (argument BoundExpression) -> if IsDeferredBranchyClrArgumentPlaceholder(argument) ||
                    argument is BoundFunctionLiteralExpression {
                    BoundDefaultExpression(argument.Syntax, TypeSymbol.Error)
                } else {
                    argument
                }
            )
            .ToImmutableArray()
        let types = [ordinary.Length]Type?
        for var i = 0; i < types.Length; i++ {
            types[i] = if TryGetInlineOutVarArgument(syntax, i, out _) {
                ClrOverloadResolution.InlineOutVarArgumentType
            } else if ordinary[i].Type == TypeSymbol.Error {
                ClrOverloadResolution.DefaultLiteralArgumentType
            } else {
                GetEffectiveArgumentClrTypeForOverloadResolution(ordinary[i].Type)
            }
        }
        return constructors
            .Where(
                (constructor ConstructorInfo) -> ClrOverloadResolution
                    .Resolve[ConstructorInfo](
                        []ConstructorInfo{constructor},
                        types,
                        interpolatedStringArgs: ComputeInterpolatedStringArgFlags(syntax.Arguments, types.Length),
                        argumentNames: if argumentNames.IsDefault {
                            default(IReadOnlyList[string?]?)
                        } else {
                            cast[IReadOnlyList[string?]](argumentNames)
                        },
                        supplementaryInterfaceCheck: (source Type, target Type) ->
                        IsUserClassAssignableToInterfaceFromArgs(ordinary, types, source, target),
                        constantNarrowingArgumentCheck: MakeConstantNarrowingArgumentCheck(ordinary),
                        structuralProjectionArgumentCheck: MakeStructuralProjectionArgumentCheck(
                            ordinary,
                            nativeConversions: conversions
                        ),
                        erasedArgumentMismatchCheck: MakeErasedArgumentMismatchCheck(ordinary),
                        delegateArgumentCheck: MakeDelegateArgumentCheck(ordinary),
                        symbolicArgumentConversionClassifier: MakeSymbolicArgumentConversionClassifier(
                            ordinary,
                            nativeConversions: conversions,
                            receiverType: constructedType
                        ),
                        symbolicParameterType: (
                            method MethodBase,
                            index int32,
                            isExpanded bool
                        ) -> MemberLookup.GetClrMethodParameterTypeSymbol(constructedType, method, index),
                        anonymousFunctionArgumentCheck: MakeAnonymousFunctionArgumentCheck(ordinary),
                        boundArguments: ordinary
                    )
                    .Outcome == ClrOverloadResolution
                    .ResolutionOutcome
                    .Resolved
            )
            .ToArray()
    }

    /// Issue #6933: classifies the conversion that `T(x)` makes from a waiting argument to `T`, or None when a
    /// branch of `x` does not convert.
    private func ClassifyConversionOfWaitingArgument(
        arguments IReadOnlyList[BoundExpression],
        target TypeSymbol
    ) ClrOverloadResolution
        .ImplicitConversionKind {
        return if arguments.Count == 1 {
            ClassifyDeferredBranches(arguments[0], target, conversions)
        } else {
            ClrOverloadResolution.ImplicitConversionKind.None
        }
    }

    /// Issue #6933: returns whether a best constructor would round an integer that the type also takes exactly:
    /// `Decimal(c ? i : u)` finds `float32`, the best parameter that takes both int32 and uint64, and loses digits,
    /// although `Decimal(i)` and `Decimal(u)` keep them. `BigInteger` finds `float32` and `decimal`, which is ambiguous.
    /// @param best The best constructors, more than one when the call is ambiguous.
    /// @param name The name of the only argument, or nil. Only constructors with such a parameter count.
    private func RoundsWaitingInteger(
        best ImmutableArray[ConstructorInfo],
        constructors []ConstructorInfo,
        name string?
    ) bool {
        let ParameterType = func(constructor ConstructorInfo) TypeSymbol {
            let parameters = constructor.GetParameters()
            let index = if name == nil { 0 } else { FindClrParameterIndex(parameters, name) }
            return if index >= 0 && index < parameters.Length {
                ClrNullability.GetParameterTypeSymbol(parameters[index])
            } else {
                TypeSymbol.Error
            }
        }
        return best.Any(
            (constructor ConstructorInfo) -> ParameterType(constructor) == TypeSymbol.Float32 ||
                ParameterType(constructor) == TypeSymbol.Float64
        ) &&
            constructors.Any(
                (constructor ConstructorInfo) -> constructor.GetParameters().Length == 1 &&
                    IsIntegerType(ParameterType(constructor))
            )
    }

    /// Returns the constructors of an imported type that this compilation can call.
    private func AccessibleClrConstructors(clrType Type) []ConstructorInfo {
        let canAccessInternal = $scope.CanAccessInternalMembers(clrType.Assembly)
        var flags = BindingFlags.Public | BindingFlags.Instance
        if canAccessInternal {
            flags |= BindingFlags.NonPublic
        }
        return ClrTypeUtilities
            .SafeGetConstructors(clrType, flags)
            .Where(
                (constructor ConstructorInfo) -> constructor.IsPublic ||
                    (canAccessInternal && (constructor.IsAssembly || constructor.IsFamilyOrAssembly))
            )
            .ToArray()
    }

    /// Issue #671: resolves the type arguments on a CLR generic construction
    /// call (`List[MyGs]()`, `Dictionary[string, MyGs]()`) into
    /// MakeGenericType-ready CLR types alongside their original symbolic
    /// TypeSymbol forms. A G# user-defined type argument has no
    /// reference-context CLR type (its TypeDef is produced at emit), so it is
    /// closed with a (cref:object) placeholder; the symbolic argument
    /// is preserved so the emitter can re-emit it as its own TypeDef token in
    /// the parent TypeSpec of the resulting MemberRef. Mirrors the
    /// construction-side handling in (cref:Binder.ConstructIfGeneric)
    /// and the generic-method side in
    /// (cref:TryResolveExplicitMethodTypeArgs).
    /// @param typeArgumentList The call's `[T1, T2]` list.
    /// @param clrArgs On success, the resolved (mapped) CLR type arguments ready for MakeGenericType.
    /// @param symbolicArgs On success, the symbolic type arguments in source order.
    /// @param hasSymbolicArg On success, whether any argument carries symbolic or tuple-conversion
    /// information to retain.
    /// @returns Whether all type arguments resolved.
    private func TryResolveClrConstructionTypeArgs(
        typeArgumentList TypeArgumentListSyntax,
        out clrArgs []Type,
        out symbolicArgs ImmutableArray[TypeSymbol],
        out hasSymbolicArg bool
    ) bool {
        clrArgs = [typeArgumentList.Arguments.Count]Type
        let symbolic = ImmutableArray.CreateBuilder[TypeSymbol](typeArgumentList.Arguments.Count)
        hasSymbolicArg = false
        var allResolved = true
        for var i = 0; i < typeArgumentList.Arguments.Count; i++ {
            let ta TypeSymbol? = bindTypeClause(typeArgumentList.Arguments[i])
            if ta == nil {
                allResolved = false
                continue
            }
            symbolic.Add(ta)
            if !CallBindingHandleQueries.TryResolveGenericArgReflectionType(
                ta,
                resolveClrTypeForGenericArg,
                $scope.References,
                out var projectedArgClr
            ) {
                // Issue #3087: retain the erased shape of symbolic tuple
                // arguments. Flattening the whole argument to object made
                // List[(...)].Add and LINQ receiver inference see List<object>
                // instead of List<ValueTuple<...>>.
                hasSymbolicArg = true
                if (
                    ta is TupleTypeSymbol ||
                        (ta.TryGetStatedNullableUnderlying(out var taUnderlying) && taUnderlying is TupleTypeSymbol)
                ) &&
                    MemberLookup.TryProjectErasedClrType(ta, $scope.References, out var projected) {
                    clrArgs[i] = $scope.References!!.MapClrTypeToReferences(projected)!!
                } else {
                    clrArgs[i] = $scope.References!!.GetCoreType("System.Object")
                }
                continue
            }
            if TypeSymbol.RequiresSymbolicProjection(ta) ||
                ta is TupleTypeSymbol ||
                TypeSymbol.ContainsNamedTupleElements(ta) ||
                TypeSymbol.ContainsSourceArrayShape(ta) {
                hasSymbolicArg = true
            }
            clrArgs[i] = projectedArgClr
        }
        if !allResolved {
            symbolicArgs = default(ImmutableArray[TypeSymbol])
            return false
        }
        symbolicArgs = symbolic.MoveToImmutable()
        return true
    }

    private func IsClrNonConstructorCallShape(resolvedClrType Type, syntax CallExpressionSyntax) bool {
        let isSingleArgConversionShape = syntax.Arguments.Count == 1 &&
            OverloadResolver.UnwrapNamedArgumentValue(syntax.Arguments[0]) is not RefArgumentExpressionSyntax{
                IsInlineDeclaration: true
            }
        let isNullableTargetConversion = syntax.NullableQuestionToken != nil && syntax.Arguments.Count == 1
        let isNonConstructibleOrDelegate = resolvedClrType.IsAbstract ||
            resolvedClrType.IsInterface ||
            ClrTypeUtilities.IsDelegateType(resolvedClrType)
        return isNullableTargetConversion ||
            (isNonConstructibleOrDelegate && isSingleArgConversionShape) ||
            (syntax.TypeArgumentList != nil && (resolvedClrType.IsAbstract || resolvedClrType.IsInterface))
    }

    /// Binds a call on an already-resolved CLR type when it is a nullable target conversion,
    /// a single-argument conversion to a delegate, abstract class, or interface (#6286, #6288),
    /// or an invalid instantiation attempt on a generic abstract or interface type.
    private func TryBindClrNonConstructorCall(
        resolvedClrType Type,
        syntax CallExpressionSyntax,
        openGenericDefinition Type?,
        symbolicTypeArgs ImmutableArray[TypeSymbol],
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        let isSingleArgConversionShape = syntax.Arguments.Count == 1 &&
            OverloadResolver.UnwrapNamedArgumentValue(syntax.Arguments[0]) is not RefArgumentExpressionSyntax{
                IsInlineDeclaration: true
            }
        let isNullableTargetConversion = syntax.NullableQuestionToken != nil && syntax.Arguments.Count == 1
        let isNonConstructibleOrDelegate = resolvedClrType.IsAbstract ||
            resolvedClrType.IsInterface ||
            ClrTypeUtilities.IsDelegateType(resolvedClrType)
        if !isNullableTargetConversion && !(isNonConstructibleOrDelegate && isSingleArgConversionShape) {
            if syntax.TypeArgumentList != nil && (resolvedClrType.IsAbstract || resolvedClrType.IsInterface) {
                let abstractTarget = BuildClrCallTargetType(resolvedClrType, openGenericDefinition, symbolicTypeArgs)
                BindCallArgumentsForErrorRecovery(syntax.Arguments)
                Diagnostics.ReportCannotInstantiateAbstractType(syntax.Identifier.Location, abstractTarget.Name)
                result = BoundErrorExpression(syntax)
                return true
            }
            return false
        }
        var targetType = BuildClrCallTargetType(resolvedClrType, openGenericDefinition, symbolicTypeArgs)
        if syntax.NullableQuestionToken is {} nullableTargetQuestion {
            targetType = binderCtx.BindSourceNullable(targetType, nullableTargetQuestion.Location)
        }
        reportObsoleteUseIfApplicable(syntax.Identifier.Location, targetType, targetType.Name)
        result = BindExplicitCastOperand(syntax.Arguments[0], targetType)
        return true
    }

    private func BuildClrCallTargetType(
        resolvedClrType Type,
        openGenericDefinition Type?,
        symbolicTypeArgs ImmutableArray[TypeSymbol]
    ) TypeSymbol {
        var targetType = if openGenericDefinition != nil && !symbolicTypeArgs.IsDefaultOrEmpty {
            cast[TypeSymbol](
                ImportedTypeSymbol.GetConstructed(resolvedClrType, openGenericDefinition, symbolicTypeArgs)
            )
        } else {
            TypeSymbol.FromClrTypeWithoutNullability(resolvedClrType, NullabilityFreeReason.TypeStructure)
        }
        if openGenericDefinition == nil && $scope.TryCreateSemanticAggregate(resolvedClrType, out var aggregate) {
            targetType = aggregate
        }
        return targetType
    }

    private func TryFindImportedClassExpectedArity(name string, excludedArity int32, out expectedArity int32) bool {
        // A generic class of the same name gives its arity before the non-generic class gives 0
        // (#6203), so GS0148 names the generic class, as C# CS0305 does.
        for arity in $scope.GetImportedGenericClassArities(name) {
            if arity != excludedArity && $scope.TryLookupImportedGenericClass(name, arity, out _, out _) {
                expectedArity = arity
                return true
            }
        }
        expectedArity = 0
        return $scope.TryLookupImportedClass(name, declaration: nil, out _, out _)
    }

    private func BindCallArgumentsForErrorRecovery(
        arguments GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax]
    ) {
        binderCtx.ExpectCallArguments(arguments)
        for argument in arguments {
            let inner = OverloadResolver.UnwrapNamedArgumentValue(argument)
            if inner is RefArgumentExpressionSyntax refArgument {
                let _ = BindRefArgumentExpression(refArgument, parameter: nil)
            } else {
                let _ = BindExpression(inner)
            }
        }
    }

    /// Binds a constructor invocation against an already-resolved CLR
    /// [`clrType`](paramref). Shared by the simple-name constructor path
    /// ((cref:TryBindClrConstructorCall)) and the fully-qualified path
    /// ((cref:TryBindQualifiedClrConstructorCall)) so that imported-type
    /// construction resolves identically regardless of how the type name was
    /// written (issue #293).
    /// @param clrType The closed CLR type to construct.
    /// @param syntax The call syntax carrying the arguments and location.
    /// @param result The bound constructor call on success.
    /// @param noApplicableOverload Whether the type and its constructors resolved but none accepted the
    /// supplied arguments. The caller reports this only after semantic-
    /// aggregate constructor fallback has also failed.
    /// @param boundArgumentsOnFailure Arguments already bound while testing constructor applicability.
    /// Populated when [`noApplicableOverload`](paramref) is true so
    /// checked-reference fallback can reuse them without mutating binder state
    /// a second time.
    /// @param openGenericDefinition Issue #671: when [`clrType`](paramref) was closed with a
    /// (cref:object) placeholder for one or more G# user-defined type
    /// arguments, the open generic definition (e.g. `List<>`) used to
    /// build the closed shape. Combined with [`symbolicTypeArgs`](paramref)
    /// it lets the emitter re-emit the parent TypeSpec using the user-defined
    /// TypeDef tokens. `null` when no symbolic substitution is
    /// in effect.
    /// @param symbolicTypeArgs Issue #671: the original symbolic type arguments in source order, used
    /// alongside [`openGenericDefinition`](paramref). Default when no
    /// symbolic substitution is in effect.
    /// @param resultTypeOverride Semantic result type to expose instead of a plain imported CLR type.
    /// Used for imported data aggregates so constructor binding still flows
    /// through shared CLR overload resolution without reintroducing dual type
    /// identity.
    /// @returns Whether a constructor was resolved and bound.
    private func TryBindClrConstructorFromType(
        clrType Type,
        syntax CallExpressionSyntax,
        @NotNullWhen(true) out result BoundExpression?,
        out noApplicableOverload bool,
        out boundArgumentsOnFailure ImmutableArray[BoundExpression],
        openGenericDefinition Type? = nil,
        symbolicTypeArgs ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
        resultTypeOverride TypeSymbol? = nil
    ) bool {
        let pending = literalTargetDiagnostics.Count
        let mark = Diagnostics.Count
        let bound = TryBindClrConstructorFromTypeCore(
            clrType,
            syntax,
            out result,
            out noApplicableOverload,
            out boundArgumentsOnFailure,
            openGenericDefinition,
            symbolicTypeArgs,
            resultTypeOverride
        )
        ReportDiscardedLiteralTargetDiagnostics(pending, noApplicableOverload || HasErrorDiagnosticSince(mark))
        return bound
    }

    private func TryBindClrConstructorFromTypeCore(
        clrType Type,
        syntax CallExpressionSyntax,
        @NotNullWhen(true) out result BoundExpression?,
        out noApplicableOverload bool,
        out boundArgumentsOnFailure ImmutableArray[BoundExpression],
        openGenericDefinition Type? = nil,
        symbolicTypeArgs ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
        resultTypeOverride TypeSymbol? = nil
    ) bool {
        result = nil
        noApplicableOverload = false
        boundArgumentsOnFailure = default(ImmutableArray[BoundExpression])
        if binderCtx.ReportIncompatibleCoreUse?(syntax.Identifier.Location, clrType) == true {
            result = BoundErrorExpression(syntax)
            return true
        }
        if clrType.IsAbstract || clrType.IsInterface {
            return false
        }
        let inlineOutArguments = GetInlineOutArgumentIndices(syntax)
        // Issue #343: pre-validate named-argument layout for CLR constructor calls.
        if !overloads.TryAnalyzeCallArgumentLayout(syntax.Arguments, out _, out var argumentNames) {
            DeclareInvalidClrConstructorInlineOutLocals(syntax, inlineOutArguments, bindExplicitTyped: true)
            overloads.BindCallArgumentsForLayoutRecovery(syntax.Arguments, preserveInlineOutDeclarations: true)
            result = BoundErrorExpression(syntax)
            return true
        }
        // Issue #891: a constructor's delegate-typed parameter (e.g.
        // `Func<HttpClient> httpClientFactory`) target-types an arrow/func
        // literal argument before it is bound. Without this, an arrow lambda
        // whose body only throws (`() -> { throw ... }`) infers `() -> void`
        // and fails to match the `Func<...>` parameter; the call then misroutes
        // to the single-arg conversion path and reports the misleading GS0162
        // "named arguments are only supported for data-struct .copy(...)".
        var ctors = AccessibleClrConstructors(clrType)
        if ctors.Length > 0 && CallCandidateRecorder.IsEnabled {
            let constructedType = resultTypeOverride ??
                (
                    if openGenericDefinition != nil && !symbolicTypeArgs.IsDefaultOrEmpty {
                        cast[TypeSymbol](
                            ImportedTypeSymbol.GetConstructed(clrType, openGenericDefinition, symbolicTypeArgs)
                        )
                    } else {
                        TypeSymbol.FromClrTypeWithoutNullability(clrType, NullabilityFreeReason.TypeStructure)
                    }
                )
            CallCandidateRecorder.RecordConstructors(ctors, constructedType)
        }
        if inlineOutArguments.Count > 0 {
            let invalidInlineOutArguments = inlineOutArguments
                .Where(
                    (index int32) -> !ctors.Any(
                        (constructor ConstructorInfo) -> ConstructorSupportsInlineOutArgument(
                            constructor,
                            argumentNames,
                            index
                        )
                    )
                )
                .ToArray()
            if invalidInlineOutArguments.Length > 0 {
                for index in invalidInlineOutArguments {
                    Diagnostics.ReportOutDeclarationOutsideOutArgument(
                        OverloadResolver.UnwrapNamedArgumentValue(syntax.Arguments[index]).Location
                    )
                }
                DeclareInvalidClrConstructorInlineOutLocals(syntax, inlineOutArguments, bindExplicitTyped: true)
                result = BoundErrorExpression(syntax)
                return true
            }
            ctors = ctors
                .Where(
                    (constructor ConstructorInfo) -> ConstructorSupportsInlineOutArguments(
                        constructor,
                        argumentNames,
                        inlineOutArguments
                    )
                )
                .ToArray()
        }
        let ctorParameterLists = List[[]ParameterInfo](ctors.Length)
        for constructor in ctors {
            ctorParameterLists.Add(constructor.GetParameters())
        }
        let boundArguments = ImmutableArray.CreateBuilder[BoundExpression](syntax.Arguments.Count)
        let symbolicCtorDelegateTargets = Dictionary[int32, TypeSymbol]()
        for var i = 0; i < syntax.Arguments.Count; i++ {
            let argName = if argumentNames.IsDefault { default(string?) } else { argumentNames[i] }
            // Issue #1502: when the constructed type carries a same-compilation
            // user-defined type argument (e.g. `Lazy[Foo]`), the closed CLR ctor
            // parameter shape is type-erased (`Func<object>`), so target-typing a
            // lambda against it would infer `() -> object` and emit a synthesized
            // method returning `object` boxed — yielding an unverifiable
            // `Func<object>` where the reified `Lazy<Foo>::.ctor` expects
            // `Func<Foo>`. Recover the symbolic delegate shape (`() -> Foo`) from
            // the OPEN ctor's parameter type substituted with the real symbolic
            // type arguments so the lambda method returns `Foo` and the delegate
            // materialises as `Func<Foo>`.
            let inner = OverloadResolver.UnwrapNamedArgumentValue(syntax.Arguments[i])
            if OverloadResolver.GetLambdaArgumentSyntax(inner) is {} ctorLambdaSyntax &&
                openGenericDefinition != nil &&
                TryResolveSymbolicDelegateTargetForCtor(
                    openGenericDefinition,
                    symbolicTypeArgs,
                    ctorLambdaSyntax.Parameters.Count,
                    sourceArgIndex: i,
                    argName: argName,
                    out var symbolicTarget
                ) &&
                symbolicTarget is {} resolvedSymbolicTarget {
                // Issue #5569: the same speculative bind as every other candidate target.
                let slotIndex = i
                let argumentSyntax = syntax.Arguments[i]
                boundArguments.Add(
                    BindLambdaWithCandidateTarget(
                        ctorLambdaSyntax,
                        ctorParameterLists,
                        (parameters []ParameterInfo) -> FindCandidateSlot(parameters, 0, slotIndex, argName),
                        resolvedSymbolicTarget.FunctionType,
                        false,
                        (literal BoundExpression) -> ConvertLiteralToNominalDelegate(
                            argumentSyntax,
                            literal,
                            resolvedSymbolicTarget.DelegateType
                        ),
                        out var keepsNaturalType
                    )
                )
                // The symbolic delegate shape applies only to a literal that keeps the delegate target.
                if !keepsNaturalType {
                    symbolicCtorDelegateTargets[i] = resolvedSymbolicTarget.DelegateType
                }
                continue
            }
            if inner is RefArgumentExpressionSyntax refArgument {
                recordDeferredArgumentSnapshot?(inner)
                let boundRef = BindRefArgumentExpression(refArgument, parameter: nil)
                ApplySubExpressionNarrowingEffects(inner, boundRef)
                boundArguments.Add(boundRef)
            } else {
                let boundArg = BindCallArgumentWithDelegateTargetTyping(
                    syntax.Arguments[i],
                    ctorParameterLists,
                    sourceArgumentCount: syntax.Arguments.Count,
                    sourceArgIndex: i,
                    argName: argName,
                    paramOffset: 0
                )
                ApplySubExpressionNarrowingEffects(inner, boundArg)
                boundArguments.Add(boundArg)
            }
        }
        let initialArguments = boundArguments.ToImmutable()
        let overloadDiagMark = Diagnostics.Count
        var bound = TryBindClrConstructorAfterArguments(
            clrType,
            syntax,
            inlineOutArguments,
            argumentNames,
            ctors,
            symbolicCtorDelegateTargets,
            boundArguments,
            out result,
            out noApplicableOverload,
            out boundArgumentsOnFailure,
            openGenericDefinition,
            symbolicTypeArgs,
            resultTypeOverride
        )
        if conversions.TryRefreshReboundArguments(initialArguments, out var refreshedArguments) {
            Diagnostics.TruncateNonReboundSince(overloadDiagMark)
            bound = TryBindClrConstructorAfterArguments(
                clrType,
                syntax,
                inlineOutArguments,
                argumentNames,
                ctors,
                symbolicCtorDelegateTargets,
                refreshedArguments.ToBuilder(),
                out result,
                out noApplicableOverload,
                out boundArgumentsOnFailure,
                openGenericDefinition,
                symbolicTypeArgs,
                resultTypeOverride
            )
        }
        return bound
    }

    private func TryBindClrConstructorAfterArguments(
        clrType Type,
        syntax CallExpressionSyntax,
        inlineOutArguments List[int32],
        argumentNames ImmutableArray[string],
        ctors []ConstructorInfo,
        symbolicCtorDelegateTargets Dictionary[int32, TypeSymbol],
        boundArguments ImmutableArray[BoundExpression].Builder,
        @NotNullWhen(true) out result BoundExpression?,
        out noApplicableOverload bool,
        out boundArgumentsOnFailure ImmutableArray[BoundExpression],
        openGenericDefinition Type? = nil,
        symbolicTypeArgs ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol]),
        resultTypeOverride TypeSymbol? = nil
    ) bool {
        result = nil
        noApplicableOverload = false
        boundArgumentsOnFailure = default(ImmutableArray[BoundExpression])
        // Phase A (overload resolution): pick a constructor via the shared
        // "better function member" resolver. Ambiguity surfaces a hard
        // binder diagnostic and the call falls back to the surrounding
        // pipeline (which will diagnose a missing match).
        let constructedType = () -> resultTypeOverride ??
            BuildClrCallTargetType(clrType, openGenericDefinition, symbolicTypeArgs)
        let argTypes = [boundArguments.Count]Type?
        var argsAllTyped = true
        var hasUserClassArg = false
        for var i = 0; i < boundArguments.Count; i++ {
            if TryGetInlineOutVarArgument(syntax, i, out _) {
                argTypes[i] = ClrOverloadResolution.InlineOutVarArgumentType
                continue
            }
            if boundArguments[i] is BoundDefaultExpression{Type: var defType} && defType == TypeSymbol.Error {
                argTypes[i] = ClrOverloadResolution.DefaultLiteralArgumentType
                continue
            }
            // Issue #6933: a branchy argument without a common type waits for the
            // type of the parameter, as in imported method calls (#6480).
            if IsDeferredBranchyClrArgumentPlaceholder(boundArguments[i]) {
                argTypes[i] = ClrOverloadResolution.DeferredBranchyArgumentType
                continue
            }
            // Issue #530: use GetEffectiveArgumentClrType (see instance method path).
            // Issue #533: allow null (nil literal) to flow through; overload
            // resolution now handles null source as compatible with reference
            // types and Nullable<T>.
            // Issue #658: use the overload-resolution variant that provides a
            // surrogate CLR type for user-defined G# classes (whose ClrType is
            // null at bind time) so overload resolution can proceed.
            // Issue #1502 follow-up: only for a lambda that target-typed a
            // constructed-generic ctor's delegate parameter, erase an inner
            // same-compilation enum to `object` (covariant ride-through) so the
            // lambda's `Func<…>` matches the erased `Lazy<object>` ctor's
            // `Func<object>` parameter. Other delegate args (and generic-method
            // inference elsewhere) keep the default enum→int ride-through.
            var t Type?
            let priorErase = eraseDelegateInnerEnumToObject
            eraseDelegateInnerEnumToObject = symbolicCtorDelegateTargets.ContainsKey(i)
            try {
                t = GetEffectiveArgumentClrTypeForOverloadResolution(boundArguments[i].Type)
            } finally {
                eraseDelegateInnerEnumToObject = priorErase
            }
            if t == nil && boundArguments[i].Type != TypeSymbol.Null {
                // Issue #2347: an unresolved method group (e.g. a bare BCL
                // static method passed where a delegate-typed constructor
                // parameter is expected) carries no CLR type yet — its shape
                // depends on the constructor overload eventually chosen.
                // Defer it exactly like an untyped lambda (leave the argTypes
                // slot null so generic inference/applicability fall back to
                // the other arguments) instead of aborting resolution
                // outright; it is resolved against the winning constructor's
                // parameter type afterwards by BindClrParameterConversions.
                if !ClrOverloadResolution.IsUnresolvedMethodGroupArgument(boundArguments[i]) {
                    argsAllTyped = false
                    break
                }
            }
            if (boundArguments[i].Type is StructSymbol and {IsClass: true}) {
                hasUserClassArg = true
            }
            argTypes[i] = if t != nil && openGenericDefinition != nil {
                EraseEnumElementArrayForClosedConstruction(clrType, boundArguments[i].Type, t, symbolicTypeArgs)
            } else {
                t
            }
        }
        var bestCtor ConstructorInfo? = nil
        var ctorMapping = default(ImmutableArray[int32])
        var ctorIsExpanded = false
        if argsAllTyped {
            let CheckUserClassInterface = func(source Type, target Type) bool {
                return IsUserClassAssignableToInterface(boundArguments, argTypes, source, target)
            }
            // Issue #658 / #1634: when any argument is a user-defined G# class,
            // pass a supplementary interface check into Resolve so
            // ClassifyImplicit recognises the user-class → CLR-interface
            // implicit reference conversion. Threaded as a call-local
            // parameter (not a shared static) so concurrent/nested binds never
            // observe another call's closure.
            var supplementaryInterfaceCheck((Type, Type) -> bool)? = nil
            if hasUserClassArg {
                supplementaryInterfaceCheck = CheckUserClassInterface
            }
            let ResolveConstructor = (checkSymbolicArguments bool) -> ClrOverloadResolution.Resolve(
                ctors,
                argTypes,
                interpolatedStringArgs: ComputeInterpolatedStringArgFlags(syntax.Arguments, boundArguments.Count),
                argumentNames: if argumentNames.IsDefault {
                    default(IReadOnlyList[string?]?)
                } else {
                    cast[IReadOnlyList[string?]](argumentNames)
                },
                supplementaryInterfaceCheck: supplementaryInterfaceCheck,
                constantNarrowingArgumentCheck: MakeConstantNarrowingArgumentCheck(boundArguments),
                structuralProjectionArgumentCheck: MakeStructuralProjectionArgumentCheck(
                    boundArguments,
                    nativeConversions: conversions
                ),
                erasedArgumentMismatchCheck: MakeErasedArgumentMismatchCheck(boundArguments),
                delegateArgumentCheck: MakeDelegateArgumentCheck(boundArguments),
                symbolicArgTypes: if checkSymbolicArguments {
                    boundArguments.Select((argument BoundExpression) -> argument.Type).ToArray()
                } else {
                    nil
                },
                symbolicArgumentConversionClassifier: if checkSymbolicArguments {
                    MakeSymbolicArgumentConversionClassifier(
                        boundArguments,
                        nativeConversions: conversions,
                        openGenericDefinition: openGenericDefinition,
                        symbolicTypeArguments: symbolicTypeArgs
                    )
                } else {
                    nil
                },
                symbolicParameterType: (method MethodBase, index int32, isExpanded bool) -> MemberLookup
                    .GetClrMethodParameterTypeSymbol(
                        BuildClrCallTargetType(clrType, openGenericDefinition, symbolicTypeArgs),
                        method,
                        index
                    ),
                anonymousFunctionArgumentCheck: MakeAnonymousFunctionArgumentCheck(boundArguments),
                boundArguments: boundArguments
            )
            let resolution = ResolveConstructor(true)
            // Issue #6933: a constructor goes before a conversion, as with an ordinary argument, unless it would
            // round. Then no constructor is chosen, and the failure path converts the argument.
            let best = if resolution.Best is {} only { ImmutableArray.Create(only) } else { resolution.Ambiguous }
            let converts = !best.IsDefaultOrEmpty &&
                boundArguments.Count == 1 &&
                IsDeferredBranchyClrArgumentPlaceholder(boundArguments[0]) &&
                RoundsWaitingInteger(best, ctors, if argumentNames.IsDefault { nil } else { argumentNames[0] }) &&
                ClassifyConversionOfWaitingArgument(boundArguments, constructedType()) !=
            ClrOverloadResolution.ImplicitConversionKind.None
            switch if converts { ClrOverloadResolution.ResolutionOutcome.NoneApplicable } else { resolution.Outcome } {
                case ClrOverloadResolution.ResolutionOutcome.Resolved {
                    bestCtor = Invariant.Required(
                        resolution.Best,
                        "a resolved constructor overload has a best constructor",
                        expression: "resolution.Best"
                    )
                    ctorMapping = resolution.ParameterMapping
                    ctorIsExpanded = resolution.IsExpanded
                }
                case ClrOverloadResolution.ResolutionOutcome.Ambiguous {
                    Diagnostics.ReportAmbiguousOverload(
                        syntax.Location,
                        clrType.Name,
                        resolution.Ambiguous.Length,
                        resolution.Ambiguous.Select(ClrOverloadResolution.FormatMethodSignature)
                    )
                    DeclareInvalidClrConstructorInlineOutLocals(syntax, inlineOutArguments)
                    result = BoundErrorExpression(syntax)
                    return true
                }
                default {
                    if resolution.MissingAssemblyReference is {} missingCtorRef {
                        Diagnostics.ReportMissingAssemblyReference(
                            syntax.Identifier.Location,
                            missingCtorRef.TypeName,
                            missingCtorRef.AssemblyName
                        )
                        DeclareInvalidClrConstructorInlineOutLocals(syntax, inlineOutArguments)
                        result = BoundErrorExpression(syntax)
                        return true
                    }
                    if resolution.MissingConstraintMethod != nil &&
                        MissingAssemblyReferenceInspector.TryFindMissingGenericConstraintReference(
                            resolution.MissingConstraintMethod,
                            $scope.References,
                            out var missingCtorConstraint
                        ) {
                        Diagnostics.ReportMissingAssemblyReference(
                            syntax.Identifier.Location,
                            missingCtorConstraint.TypeName,
                            missingCtorConstraint.AssemblyName
                        )
                        DeclareInvalidClrConstructorInlineOutLocals(syntax, inlineOutArguments)
                        result = BoundErrorExpression(syntax)
                        return true
                    }
                    if resolution.MissingArgumentHierarchyType != nil &&
                        MissingAssemblyReferenceInspector.TryFindMissingHierarchyReference(
                            resolution.MissingArgumentHierarchyType,
                            $scope.References,
                            out var missingCtorArgHierarchy
                        ) {
                        Diagnostics.ReportMissingAssemblyReference(
                            syntax.Identifier.Location,
                            missingCtorArgHierarchy.TypeName,
                            missingCtorArgHierarchy.AssemblyName
                        )
                        DeclareInvalidClrConstructorInlineOutLocals(syntax, inlineOutArguments)
                        result = BoundErrorExpression(syntax)
                        return true
                    }
                }
            }
            if bestCtor == nil &&
                !converts &&
                boundArguments.Count == 1 &&
                syntax.NullableQuestionToken == nil &&
                (
                    Conversion.HasCheckedReferenceConversion(boundArguments[0].Type, constructedType()) ||
                        Conversion.HasCheckedUnboxingConversion(boundArguments[0].Type, constructedType()) ||
                        Conversion.Classify(boundArguments[0].Type, constructedType()).Exists
                ) {
                let rejectedConstructors = if ResolveConstructor(false).Best is {} erased {
                    []ConstructorInfo{erased}
                } else {
                    FindIncompatibleSymbolicConstructors(
                        constructedType(),
                        ctors,
                        boundArguments[0].Type,
                        argumentNames
                    )
                }
                if rejectedConstructors.Length > 0 {
                    // A matching constructor shape owns the call even when its substituted argument does not fit.
                    if !TryReportClrConstructorArgumentTypeMismatch(
                        syntax,
                        rejectedConstructors,
                        argumentNames,
                        boundArguments,
                        openGenericDefinition,
                        symbolicTypeArgs
                    ) {
                        ReportNoApplicableClrConstructor(
                            syntax,
                            clrType.Name,
                            constructedType(),
                            boundArguments.ToImmutable(),
                            rejectedConstructors
                        )
                    }
                    result = BoundErrorExpression(syntax)
                    return true
                }
            }
        }
        if bestCtor == nil {
            let hasInvalidExplicitTypedInlineOut = inlineOutArguments.Any(
                (index int32) -> (
                    OverloadResolver.UnwrapNamedArgumentValue(
                        syntax.Arguments[index]
                    ) is RefArgumentExpressionSyntax and
                        {DeclaredType: not nil}
                ) &&
                    boundArguments[index] is BoundAddressOfExpression{Operand: {Type: var operandType}} &&
                    operandType == TypeSymbol.Error
            )
            // Issue #6933: a waiting argument and a `default` without a type have the error type too, but nothing
            // was reported for them, so they must not silence the failure of this call.
            let hasErrorArgument = boundArguments.Any(
                (argument BoundExpression) -> argument.Type == TypeSymbol.Error &&
                    !IsDeferredBranchyClrArgumentPlaceholder(argument) &&
                    !(argument is BoundDefaultExpression)
            )
            if TryReportClrConstructorInlineOutTypeMismatch(
                syntax,
                inlineOutArguments,
                ctors,
                argumentNames,
                boundArguments,
                openGenericDefinition,
                symbolicTypeArgs
            ) ||
                (
                    !hasInvalidExplicitTypedInlineOut &&
                        !hasErrorArgument &&
                        (
                            inlineOutArguments.Count > 0 &&
                                TryReportClrConstructorArgumentTypeMismatch(
                                    syntax,
                                    ctors,
                                    argumentNames,
                                    boundArguments,
                                    openGenericDefinition,
                                    symbolicTypeArgs
                                ) ||
                                TryReportClrConstructorByRefArgumentStorageMismatch(
                                    syntax,
                                    ctors,
                                    argumentNames,
                                    boundArguments,
                                    openGenericDefinition,
                                    symbolicTypeArgs
                                )
                        )
                ) {
                DeclareClrConstructorInlineOutLocals(
                    syntax,
                    inlineOutArguments,
                    ctors,
                    argumentNames,
                    openGenericDefinition,
                    symbolicTypeArgs
                )
                result = BoundErrorExpression(syntax)
                return true
            }
            if hasInvalidExplicitTypedInlineOut || hasErrorArgument {
                DeclareClrConstructorInlineOutLocals(
                    syntax,
                    inlineOutArguments,
                    ctors,
                    argumentNames,
                    openGenericDefinition,
                    symbolicTypeArgs
                )
                result = BoundErrorExpression(syntax)
                return hasInvalidExplicitTypedInlineOut || inlineOutArguments.Count > 0
            }
            // Issue #524: CLR value types always have an implicit zero-init
            // default "constructor" — at the IL level that's `initobj T`, not
            // a `newobj` against any `.ctor`. Reflection's
            // `Type.GetConstructors` does NOT surface this synthetic ctor, so
            // overload resolution fails for `T()` on a struct that declares
            // no explicit ctors. Lower the zero-argument case to
            // `BoundDefaultExpression(T)` so the emitter materializes
            // `ldloca/initobj/ldloc`. Reference types (and anything with no
            // declared parameterless ctor) still fall through to the generic
            // "no overload" diagnostic.
            if syntax.Arguments.Count == 0 &&
                argumentNames.IsDefault &&
                ClrTypeUtilities.SafeIsValueType(clrType) &&
                !ClrTypeUtilities.SafeIsEnum(clrType) &&
                !clrType.IsPrimitive &&
                !(
                    ImportedAssemblySemantics.TryGetTypeSemantics(clrType, out var zeroSemantics) &&
                        zeroSemantics.IsData
                ) &&
                !clrType.ContainsGenericParameters {
                let zeroConstruction = BoundDefaultExpression(
                    syntax,
                    resultTypeOverride ??
                        (
                            if openGenericDefinition != nil && !symbolicTypeArgs.IsDefaultOrEmpty {
                                ImportedTypeSymbol.GetConstructed(clrType, openGenericDefinition, symbolicTypeArgs)
                            } else {
                                TypeSymbol.FromClrTypeWithoutNullability(clrType, NullabilityFreeReason.TypeStructure)
                            }
                        )
                )
                zeroConstruction.RequiredMemberConstructionType = clrType
                result = zeroConstruction
                return true
            }
            // Issue #343: a CLR constructor call that mismatched on a name we
            // can show as "no such parameter" is more actionable than the
            // generic fallback diagnostic.
            if !argumentNames.IsDefault &&
                overloads.TryReportUnknownNamedArgumentForClrConstructor(clrType, syntax, argumentNames) {
                DeclareClrConstructorInlineOutLocals(
                    syntax,
                    inlineOutArguments,
                    ctors,
                    argumentNames,
                    openGenericDefinition,
                    symbolicTypeArgs
                )
                result = BoundErrorExpression(syntax)
                return true
            }
            if inlineOutArguments.Count > 0 {
                ReportNoApplicableClrConstructor(
                    syntax,
                    clrType.Name,
                    constructedType(),
                    boundArguments.ToImmutable(),
                    ctors
                )
                DeclareClrConstructorInlineOutLocals(
                    syntax,
                    inlineOutArguments,
                    ctors,
                    argumentNames,
                    openGenericDefinition,
                    symbolicTypeArgs
                )
                result = BoundErrorExpression(syntax)
                return true
            }
            DeclareClrConstructorInlineOutLocals(
                syntax,
                inlineOutArguments,
                ctors,
                argumentNames,
                openGenericDefinition,
                symbolicTypeArgs
            )
            noApplicableOverload = true
            boundArgumentsOnFailure = boundArguments.MoveToImmutable()
            return false
        }
        if TryReportMissingAssemblyReferenceForMember(
            syntax.Identifier.Location,
            clrType,
            ".ctor",
            isStatic: false,
            callArgCount: syntax.Arguments.Count,
            checkHierarchy: false,
            maxLevel: clrType
        ) {
            result = BoundErrorExpression(syntax)
            return true
        }
        let ctorParameters = bestCtor.GetParameters()
        let ctorRawArgs = RebindInlineOutConstructorArguments(
            syntax,
            boundArguments.MoveToImmutable(),
            bestCtor,
            ctorMapping,
            openGenericDefinition,
            symbolicTypeArgs
        )
        let ctorRefKinds = ComputeArgumentRefKinds(ctorParameters)
        let ctorDownstreamMapping = if ctorIsExpanded { default(ImmutableArray[int32]) } else { ctorMapping }
        var ctorParameterTypeOverrides Dictionary[int32, TypeSymbol]? = nil
        if symbolicCtorDelegateTargets.Count > 0 {
            ctorParameterTypeOverrides = Dictionary[int32, TypeSymbol]()
            for pair in symbolicCtorDelegateTargets {
                let parameterIndex = if ctorMapping.IsDefault { pair.Key } else { ctorMapping[pair.Key] }
                ctorParameterTypeOverrides[parameterIndex] = pair.Value
            }
        }
        // Issue #3932: a ctor has no receiver, so neither #765's
        // TrySubstituteParameterTypeFromReceiver nor #1540's
        // TryRecoverReceiverTypeParameterSlot — the two helpers that keep a
        // `List[T].Add(v)` argument OFF the boxing path — can fire for a
        // `newobj`. Recover the same symbolic slot from the construction's own
        // type arguments instead, so `ValueTask[T](v)` converts `v` to `T` (the
        // real `!0` slot) rather than to the erased `object`. Without this the
        // binder inserts a boxing conversion and the emitter writes
        // `box !!T; newobj ValueTask`1<!!T>::.ctor(!0)` — unverifiable IL.
        // Runs AFTER the delegate targets above and never overwrites one: the
        // #1638 delegate recovery is strictly more specific.
        if openGenericDefinition != nil && !symbolicTypeArgs.IsDefaultOrEmpty {
            for var p = 0; p < ctorParameters.Length; p++ {
                if ctorParameterTypeOverrides != nil && ctorParameterTypeOverrides.ContainsKey(p) {
                    continue
                }
                // Issue #4400: an `in` slot's pointee is recovered the same way,
                // so an implicit `in` argument spills/addresses at `!0`, not at
                // the erased `object`.
                let recovered TypeSymbol? = ConversionClassifier.TrySubstituteCtorParameterTypeFromConstructedType(
                    openGenericDefinition,
                    symbolicTypeArgs,
                    bestCtor,
                    p,
                    peelByRef: ctorParameters[p].ParameterType.IsByRef
                )
                if recovered == nil {
                    continue
                }
                ctorParameterTypeOverrides ??= Dictionary[int32, TypeSymbol]()
                ctorParameterTypeOverrides[p] = recovered
            }
        }
        // Issue #1638: route through the shared CLR call-argument-construction
        // pipeline (interpolation rebind → handler args → delegate rebind →
        // parameter conversions) so a Func/Action-literal argument to a CLR
        // ctor is void-ized/adapted the same way an instance/static call's
        // argument is, instead of skipping straight to boxing conversions.
        let ctorSymbolicDeclaringType = ResolveSymbolicClrConstructorType(
            bestCtor.DeclaringType,
            openGenericDefinition,
            symbolicTypeArgs
        )
        let ctorMethodCandidates = List[MethodBase](ctors.Length)
        for ctorCandidate in ctors {
            ctorMethodCandidates.Add(ctorCandidate)
        }
        var ctorConvertedArgs ImmutableArray[BoundExpression]
        var ctorHandlerPrelude ImmutableArray[BoundStatement]
        var ctorArgs ImmutableArray[BoundExpression]
        {
            using let _ = Diagnostics.PushCallDiagnosticContext(
                DiagnosticBag.CallDiagnosticContext(
                    callText: syntax.Location.Text,
                    callSpan: syntax.Location.Span,
                    calleeName: bestCtor.DeclaringType?.Name ?? syntax.Identifier.ValueText,
                    calleeMethod: bestCtor,
                    methodCandidates: ctorMethodCandidates,
                    symbolicDeclaringType: ctorSymbolicDeclaringType
                )
            )
            ctorConvertedArgs = BuildResolvedClrCallArguments(
                ctorRawArgs,
                syntax.Arguments,
                ctorParameters,
                ctorMapping,
                receiver: nil,
                syntax.Location,
                syntax,
                ClrCallDelegateRebindMode.Full,
                out ctorHandlerPrelude,
                out _,
                parameterTypeOverrides: ctorParameterTypeOverrides,
                isExpanded: ctorIsExpanded
            )
            ctorArgs = OverloadResolver.BuildOrderedCallArguments(
                ctorConvertedArgs,
                ctorDownstreamMapping,
                ctorParameters,
                parameterTypeOverrides: ctorParameterTypeOverrides,
                callerInfo: CallerInfo.ForClrCall(
                    syntax.Location,
                    getCurrentFunction(),
                    ctorParameters,
                    syntax.Arguments,
                    ctorDownstreamMapping
                )
            )
        }
        if !ctorRefKinds.IsDefault {
            overloads.ValidateRefArguments(ctorArgs, ctorRefKinds, clrType.Name, syntax.Location, ctorParameters)
        }
        // Issue #671: when the closed CLR shape was type-erased to fit a G#
        // user-defined type argument, surface the result type as a constructed
        // ImportedTypeSymbol carrying the real symbolic arguments. The emitter
        // uses this to re-emit the parent TypeSpec of the ctor MemberRef with
        // the user-defined TypeDef tokens (so the NEWOBJ targets, e.g.,
        // `List<MyGs>` rather than the erased `List<object>`).
        var resultType TypeSymbol
        if resultTypeOverride != nil {
            resultType = resultTypeOverride
        } else if openGenericDefinition != nil && !symbolicTypeArgs.IsDefaultOrEmpty {
            resultType = ImportedTypeSymbol.GetConstructed(clrType, openGenericDefinition, symbolicTypeArgs)
        } else {
            resultType = ByRefStorageMatching.PreserveNominalClrPointeeType(
                clrType,
                TypeSymbol.FromClrTypeWithoutNullability(clrType, NullabilityFreeReason.TypeStructure)
            )
        }
        let ctorCall BoundExpression = BoundClrConstructorCallExpression(
            syntax,
            clrType,
            bestCtor,
            ctorArgs,
            resultType,
            ctorRefKinds
        )
        result = WrapWithHandlerPrelude(ctorCall, ctorHandlerPrelude, syntax)
        if verifyCallArgumentsAfterConversions != nil {
            var verifiedNoApplicable = false
            var verifiedFailedArgs = default(ImmutableArray[BoundExpression])
            result = verifyCallArgumentsAfterConversions(
                syntax.Arguments,
                result,
                () -> {
                    if TryBindClrConstructorFromTypeCore(
                        clrType,
                        syntax,
                        out var reboundResult,
                        out verifiedNoApplicable,
                        out verifiedFailedArgs,
                        openGenericDefinition,
                        symbolicTypeArgs,
                        resultTypeOverride
                    ) &&
                        reboundResult != nil {
                        return reboundResult
                    }
                    return BoundErrorExpression(syntax)
                }
            ) ??
                result
            if verifiedNoApplicable {
                noApplicableOverload = true
                boundArgumentsOnFailure = verifiedFailedArgs
                result = nil
                return false
            }
        }
        return true
    }

    private func FindIncompatibleSymbolicConstructors(
        receiver TypeSymbol,
        constructors IReadOnlyList[ConstructorInfo],
        argument TypeSymbol,
        argumentNames ImmutableArray[string]
    ) []ConstructorInfo {
        if !Conversion.NeedsSymbolicNominalProof(receiver) || !Conversion.NeedsSymbolicNominalProof(argument) {
            return []ConstructorInfo{}
        }
        return constructors
            .Where(
                (candidate ConstructorInfo) -> {
                    if !TryMatchClrCandidateArity(
                        candidate,
                        1,
                        argumentNames,
                        !argumentNames.IsDefault,
                        out var mapping,
                        out var expanded,
                        out _
                    ) ||
                        expanded {
                        return false
                    }
                    let target = MemberLookup.GetClrMethodParameterTypeSymbol(receiver, candidate, mapping?[0] ?? 0)
                    let relatedShape = Conversion.ShareImportedGenericDefinition(argument, target) ||
                        (
                            MemberLookup
                                .GetProjectionReceiverImportedType(target)
                                ?.OpenDefinition is {} targetDefinition &&
                                MemberLookup
                                    .EnumerateConstructedTypeArgumentsThroughHierarchy(argument, targetDefinition)
                                    .Any()
                        )
                    return relatedShape && !Conversion.ClassifyNonStructural(argument, target).IsImplicit
                }
            )
            .ToArray()
    }

    private func TryReportClrConstructorArgumentTypeMismatch(
        syntax CallExpressionSyntax,
        constructors IReadOnlyList[ConstructorInfo],
        argumentNames ImmutableArray[string],
        boundArguments ImmutableArray[BoundExpression].Builder,
        openGenericDefinition Type? = nil,
        symbolicTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol])
    ) bool {
        let candidates = constructors
            .Where((constructor ConstructorInfo) -> constructor.GetParameters().Length == syntax.Arguments.Count)
            .Take(2)
            .ToArray()
        if candidates.Length != 1 {
            return false
        }
        let symbolicDeclaringType = ResolveSymbolicClrConstructorType(
            candidates[0].DeclaringType,
            openGenericDefinition,
            symbolicTypeArguments
        )
        let parameters = candidates[0].GetParameters()
        for var index = 0; index < boundArguments.Count; index++ {
            let name string? = if argumentNames.IsDefault { default(string?) } else { argumentNames[index] }
            let parameterIndex = if name == nil { index } else { FindClrParameterIndex(parameters, name) }
            if parameterIndex < 0 || parameterIndex >= parameters.Length {
                return false
            }
            let parameter = parameters[parameterIndex]
            if parameter.ParameterType.IsByRef {
                continue
            }
            let expectedType = (
                if symbolicDeclaringType != nil {
                    MemberLookup.GetClrMethodParameterTypeSymbol(symbolicDeclaringType, candidates[0], parameterIndex)
                } else {
                    ClrNullability.GetParameterTypeSymbol(parameter)
                }
            ).StripToBareShape()
            let actualType = boundArguments[index].Type
            if actualType == TypeSymbol.Error {
                continue
            }
            if !Conversion.Classify(actualType, expectedType).IsImplicit {
                let ctorCandidates = List[MethodBase](constructors.Count)
                for ctor in constructors {
                    ctorCandidates.Add(ctor)
                }
                Diagnostics.ReportWrongArgumentType(
                    syntax.Arguments[index].Location,
                    parameter.Name ?? "value",
                    expectedType,
                    actualType,
                    DiagnosticBag.CallDiagnosticContext(
                        callText: syntax.Location.Text,
                        callSpan: syntax.Location.Span,
                        calleeName: candidates[0].DeclaringType?.Name ?? syntax.Identifier.ValueText,
                        calleeMethod: candidates[0],
                        methodCandidates: ctorCandidates,
                        symbolicDeclaringType: symbolicDeclaringType
                    )
                )
                return true
            }
        }
        return false
    }

    private func ResolveSymbolicClrConstructorType(
        declaringType Type?,
        openGenericDefinition Type?,
        symbolicTypeArguments ImmutableArray[TypeSymbol]
    ) TypeSymbol? -> if declaringType != nil &&
        openGenericDefinition != nil &&
        !symbolicTypeArguments.IsDefaultOrEmpty {
        cast[TypeSymbol](ImportedTypeSymbol.GetConstructed(declaringType, openGenericDefinition, symbolicTypeArguments))
    } else {
        default(TypeSymbol?)
    }

    private func TryReportClrConstructorByRefArgumentStorageMismatch(
        syntax CallExpressionSyntax,
        constructors IReadOnlyList[ConstructorInfo],
        argumentNames ImmutableArray[string],
        boundArguments ImmutableArray[BoundExpression].Builder,
        openGenericDefinition Type?,
        symbolicTypeArguments ImmutableArray[TypeSymbol]
    ) bool {
        let IsValueNullablePair = func(first TypeSymbol, second TypeSymbol) bool {
            return (
                first.TryGetValueNullableUnderlying(out var firstUnderlying) &&
                    !second.IsStatedNullable &&
                    TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(firstUnderlying, second)
            ) ||
                (
                    second.TryGetValueNullableUnderlying(out var secondUnderlying) &&
                        !first.IsStatedNullable &&
                        TypeSymbol.AreRuntimeEquivalentIgnoringReferenceNullability(secondUnderlying, first)
                )
        }
        for var pass = 0; pass < 2; pass++ {
            for var index = 0; index < boundArguments.Count; index++ {
                if ByRefStorageMatching.TryGetStorageType(boundArguments[index]) is not{} storage {
                    continue
                }
                let name string? = if argumentNames.IsDefault { default(string?) } else { argumentNames[index] }
                for constructor in constructors {
                    let parameters = constructor.GetParameters()
                    if !ClrOverloadResolution.TryMapSourceArgumentsToParameters(
                        parameters,
                        syntax,
                        offset: 0,
                        out var mapping
                    ) {
                        continue
                    }
                    let parameterIndex = mapping[index]
                    if parameterIndex < 0 ||
                        parameterIndex >= parameters.Length ||
                        !parameters[parameterIndex].ParameterType.IsByRef ||
                        (
                            parameters[parameterIndex].ParameterType.ContainsGenericParameters &&
                                symbolicTypeArguments.IsDefaultOrEmpty
                        ) {
                        continue
                    }
                    let expectedType = ByRefStorageMatching.PreserveNominalClrPointeeType(
                        parameters[parameterIndex].ParameterType,
                        ResolveConstructorParameterPointeeType(
                            constructor,
                            parameterIndex,
                            openGenericDefinition,
                            symbolicTypeArguments
                        ) ??
                            ClrNullability.GetParameterTypeSymbol(parameters[parameterIndex])
                    )
                    if ByRefStorageMatching.AreSameStorageType(storage, expectedType, out _, out _, out _) {
                        continue
                    }
                    if pass == 0 && !IsValueNullablePair(storage, expectedType) {
                        continue
                    }
                    let location = if index < syntax.Arguments.Count {
                        syntax.Arguments[index].Location
                    } else {
                        syntax.Location
                    }
                    let ctorCandidates = List[MethodBase](constructors.Count)
                    for ctor in constructors {
                        ctorCandidates.Add(ctor)
                    }
                    let symbolicDeclaringType = ResolveSymbolicClrConstructorType(
                        constructor.DeclaringType,
                        openGenericDefinition,
                        symbolicTypeArguments
                    )
                    using let _ = Diagnostics.PushCallDiagnosticContext(
                        DiagnosticBag.CallDiagnosticContext(
                            callText: syntax.Location.Text,
                            callSpan: syntax.Location.Span,
                            calleeName: constructor.DeclaringType?.Name ?? syntax.Identifier.ValueText,
                            calleeMethod: constructor,
                            methodCandidates: ctorCandidates,
                            symbolicDeclaringType: symbolicDeclaringType
                        )
                    )
                    conversions.ReportByRefStorageMismatch(
                        location,
                        parameters[parameterIndex].Name ?? "value",
                        expectedType,
                        storage
                    )
                    return true
                }
            }
        }
        return false
    }

    private func TryReportClrConstructorInlineOutTypeMismatch(
        syntax CallExpressionSyntax,
        inlineOutArguments IReadOnlyList[int32],
        constructors IReadOnlyList[ConstructorInfo],
        argumentNames ImmutableArray[string],
        boundArguments ImmutableArray[BoundExpression].Builder,
        openGenericDefinition Type?,
        symbolicTypeArguments ImmutableArray[TypeSymbol]
    ) bool {
        for index in inlineOutArguments {
            let inlineOut = cast[RefArgumentExpressionSyntax](
                OverloadResolver.UnwrapNamedArgumentValue(syntax.Arguments[index])
            )
            if inlineOut.DeclaredType == nil ||
                !(boundArguments[index] is BoundAddressOfExpression{Operand: {Type: var actualType}}) ||
                actualType == TypeSymbol.Error {
                continue
            }
            var expectedType TypeSymbol? = nil
            var parameterName string? = nil
            for constructor in constructors {
                let parameters = constructor.GetParameters()
                let name string? = if argumentNames.IsDefault { default(string?) } else { argumentNames[index] }
                let parameterIndex = if name == nil { index } else { FindClrParameterIndex(parameters, name) }
                if parameterIndex < 0 ||
                    parameterIndex >= parameters.Length ||
                    RefCapabilities.GetParameterRefKind(parameters[parameterIndex]) != RefKind.Out {
                    continue
                }
                let candidateType = ByRefStorageMatching.PreserveNominalClrPointeeType(
                    parameters[parameterIndex].ParameterType,
                    ResolveConstructorParameterPointeeType(
                        constructor,
                        parameterIndex,
                        openGenericDefinition,
                        symbolicTypeArguments
                    ) ??
                        ClrNullability.GetParameterTypeSymbol(parameters[parameterIndex])
                )
                if expectedType != nil &&
                    !ByRefStorageMatching.AreSameStorageType(expectedType, candidateType, out _, out _, out _) {
                    expectedType = nil
                    break
                }
                expectedType = candidateType
                parameterName = parameters[parameterIndex].Name ?? "value"
            }
            if expectedType != nil &&
                !ByRefStorageMatching.AreSameStorageType(actualType, expectedType, out _, out _, out _) {
                let ctorCandidates = List[MethodBase](constructors.Count)
                for ctor in constructors {
                    ctorCandidates.Add(ctor)
                }
                let symbolicDeclaringType = if constructors.Count > 0 {
                    ResolveSymbolicClrConstructorType(
                        constructors[0].DeclaringType,
                        openGenericDefinition,
                        symbolicTypeArguments
                    )
                } else {
                    default(TypeSymbol?)
                }
                using let _ = Diagnostics.PushCallDiagnosticContext(
                    DiagnosticBag.CallDiagnosticContext(
                        callText: syntax.Location.Text,
                        callSpan: syntax.Location.Span,
                        calleeName: if constructors.Count > 0 {
                            constructors[0].DeclaringType?.Name ?? syntax.Identifier.ValueText
                        } else {
                            syntax.Identifier.ValueText
                        },
                        calleeMethod: if constructors.Count == 1 { constructors[0] } else { default(MethodBase?) },
                        methodCandidates: ctorCandidates,
                        symbolicDeclaringType: symbolicDeclaringType
                    )
                )
                conversions.ReportByRefStorageMismatch(
                    inlineOut.Location,
                    parameterName ?? "value",
                    expectedType,
                    actualType
                )
                return true
            }
        }
        return false
    }

    private func DeclareInvalidClrConstructorInlineOutLocals(
        syntax CallExpressionSyntax,
        inlineOutArguments IReadOnlyList[int32],
        bindExplicitTyped bool = false
    ) {
        let errorParameter = ParameterSymbol("value", TypeSymbol.Error, refKind: RefKind.Out)
        for index in inlineOutArguments {
            let inlineOut = cast[RefArgumentExpressionSyntax](
                OverloadResolver.UnwrapNamedArgumentValue(syntax.Arguments[index])
            )
            if !inlineOut.IsDiscard && (bindExplicitTyped || inlineOut.DeclaredType == nil) {
                let _ = BindRefArgumentExpression(inlineOut, errorParameter)
            }
        }
    }

    private func DeclareClrConstructorInlineOutLocals(
        syntax CallExpressionSyntax,
        inlineOutArguments IReadOnlyList[int32],
        constructors IReadOnlyList[ConstructorInfo],
        argumentNames ImmutableArray[string],
        openGenericDefinition Type?,
        symbolicTypeArguments ImmutableArray[TypeSymbol]
    ) {
        for index in inlineOutArguments {
            let inlineOut = cast[RefArgumentExpressionSyntax](
                OverloadResolver.UnwrapNamedArgumentValue(syntax.Arguments[index])
            )
            if inlineOut.IsDiscard || inlineOut.DeclaredType != nil {
                continue
            }
            let name string? = if argumentNames.IsDefault { default(string?) } else { argumentNames[index] }
            var matchingConstructor ConstructorInfo? = nil
            var matchingParameterIndex = -1
            for constructor in constructors {
                let parameters = constructor.GetParameters()
                let parameterIndex = if name == nil { index } else { FindClrParameterIndex(parameters, name) }
                if parameterIndex < 0 ||
                    parameterIndex >= parameters.Length ||
                    RefCapabilities.GetParameterRefKind(parameters[parameterIndex]) != RefKind.Out {
                    continue
                }
                if matchingConstructor != nil {
                    matchingConstructor = nil
                    matchingParameterIndex = -1
                    break
                }
                matchingConstructor = constructor
                matchingParameterIndex = parameterIndex
            }
            if matchingConstructor == nil {
                let errorParameter = ParameterSymbol("value", TypeSymbol.Error, refKind: RefKind.Out)
                let _ = BindRefArgumentExpression(inlineOut, errorParameter)
                continue
            }
            let parameter = matchingConstructor.GetParameters()[matchingParameterIndex]
            let pointeeType = ResolveConstructorParameterPointeeType(
                matchingConstructor,
                matchingParameterIndex,
                openGenericDefinition,
                symbolicTypeArguments
            ) ??
                ClrNullability.GetParameterTypeSymbol(parameter).StripToBareShape()
            let resolvedParameter = RefCapabilities.CreateParameterSymbol(parameter, pointeeType, "value")
            let _ = BindRefArgumentExpression(inlineOut, resolvedParameter)
        }
    }

    private func RebindInlineOutConstructorArguments(
        syntax CallExpressionSyntax,
        arguments ImmutableArray[BoundExpression],
        constructor ConstructorInfo,
        parameterMapping ImmutableArray[int32],
        openGenericDefinition Type?,
        symbolicTypeArguments ImmutableArray[TypeSymbol]
    ) ImmutableArray[BoundExpression] {
        var rebuilt ImmutableArray[BoundExpression].Builder? = nil
        let parameters = constructor.GetParameters()
        for var i = 0; i < arguments.Length; i++ {
            if !TryGetInlineOutVarArgument(syntax, i, out var refArgument) {
                continue
            }
            if refArgument.DeclaredType != nil {
                continue
            }
            let parameterIndex = if parameterMapping.IsDefault { i } else { parameterMapping[i] }
            let parameter = parameters[parameterIndex]
            let pointeeType = ResolveConstructorParameterPointeeType(
                constructor,
                parameterIndex,
                openGenericDefinition,
                symbolicTypeArguments
            ) ??
                ClrNullability.GetParameterTypeSymbol(parameter).StripToBareShape()
            let syntheticParameter = RefCapabilities.CreateParameterSymbol(parameter, pointeeType, "value")
            rebuilt ??= arguments.ToBuilder()
            rebuilt[i] = BindRefArgumentExpression(refArgument, syntheticParameter)
        }
        return rebuilt?.ToImmutable() ?? arguments
    }

    /// Issue #891: binds a single call argument, target-typing arrow/func
    /// literals against the matching delegate-typed parameter discovered from
    /// the candidate (constructor or method) parameter lists. This lets an
    /// arrow lambda — including a statement body that only throws — be bound
    /// directly as the corresponding delegate (Func/Action) instead of
    /// inferring a standalone (often void) function type that fails overload
    /// resolution and misroutes the call.
    private func BindCallArgumentWithDelegateTargetTyping(
        argumentSyntax ExpressionSyntax,
        candidateParameterLists IReadOnlyList[[]ParameterInfo],
        sourceArgumentCount int32,
        sourceArgIndex int32,
        argName string?,
        paramOffset int32
    ) BoundExpression {
        let inner = OverloadResolver.UnwrapNamedArgumentValue(argumentSyntax)
        recordDeferredArgumentSnapshot?(inner)
        if IsTargetDependentBlockArgumentSyntax(inner) &&
            TryResolveTargetDependentBlockTarget(
                candidateParameterLists,
                paramOffset,
                sourceArgumentCount,
                sourceArgIndex,
                argName,
                inner,
                out var blockTarget,
                out _
            ) {
            return BindExpression(inner, blockTarget)
        }
        if OverloadResolver.GetLambdaArgumentSyntax(inner) is {} lambdaSyntax &&
            TryResolveDelegateTargetFromCandidates(
                candidateParameterLists,
                paramOffset,
                sourceArgIndex,
                argName,
                out var target,
                out var nominalTarget,
                out _,
                out _,
                out _
            ) {
            return BindLambdaWithCandidateTarget(
                lambdaSyntax,
                candidateParameterLists,
                (parameters []ParameterInfo) -> FindCandidateSlot(parameters, paramOffset, sourceArgIndex, argName),
                target,
                false,
                (literal BoundExpression) -> ConvertLiteralToNominalDelegate(argumentSyntax, literal, nominalTarget)
            )
        }
        return BindArgumentDeferringBranchy(inner)
    }

    /// Issue #5569: binds a function literal against the delegate target that the delegate candidates agree on.
    /// When another candidate takes a value at this position that is not a delegate (also as an element of the
    /// expanded form of a trailing `params` array), the bind is speculative: the
    /// literal binds once with its return conversions deferred (see `LambdaBinder.BindLambdaExpression`). A
    /// literal whose `return` value does not convert to the target keeps its natural function type when such a
    /// candidate accepts that type. The delegate candidates are then not applicable, and overload resolution can
    /// select the other candidate, as in C#. The target conversion diagnostics are kept until the call ends (see
    /// (cref:ReportDiscardedLiteralTargetDiagnostics)). With only delegate candidates, the bind is the ordinary
    /// target bind, so a single delegate candidate reports the same error. The literal binds once in each case,
    /// so nested literals cost linear work.
    /// @param lambdaSyntax The function literal.
    /// @param candidateParameterLists The parameter lists of the candidates.
    /// @param slotOf Gives the parameter index of the literal in a candidate (past the last parameter for an expanded
    /// `params` position), or -1.
    /// @param target The agreed delegate function type.
    /// @param inferReturnTypeFromBody Whether the target's return slot is only a placeholder.
    /// @param convertToTarget Converts a target-typed literal to the nominal delegate of the slot.
    /// @returns The bound literal.
    private func BindLambdaWithCandidateTarget(
        lambdaSyntax LambdaExpressionSyntax,
        candidateParameterLists IReadOnlyList[[]ParameterInfo],
        slotOf([]ParameterInfo) -> int32,
        target FunctionTypeSymbol,
        inferReturnTypeFromBody bool,
        convertToTarget(BoundExpression) -> BoundExpression,
        callArgumentCount int32 = -1
    ) BoundExpression -> BindLambdaWithCandidateTarget(
        lambdaSyntax,
        candidateParameterLists,
        slotOf,
        target,
        inferReturnTypeFromBody,
        convertToTarget,
        out _,
        callArgumentCount
    )

    /// Issue #5569: (cref:BindLambdaWithCandidateTarget) that also tells whether the literal keeps its natural type.
    /// @param lambdaSyntax The function literal.
    /// @param candidateParameterLists The parameter lists of the candidates.
    /// @param slotOf Gives the parameter index of the literal in a candidate (past the last parameter for an expanded
    /// `params` position), or -1.
    /// @param target The agreed delegate function type.
    /// @param inferReturnTypeFromBody Whether the target's return slot is only a placeholder.
    /// @param convertToTarget Converts a target-typed literal to the nominal delegate of the slot.
    /// @param keepsNaturalType Set when the literal keeps its natural function type.
    /// @returns The bound literal.
    private func BindLambdaWithCandidateTarget(
        lambdaSyntax LambdaExpressionSyntax,
        candidateParameterLists IReadOnlyList[[]ParameterInfo],
        slotOf([]ParameterInfo) -> int32,
        target FunctionTypeSymbol,
        inferReturnTypeFromBody bool,
        convertToTarget(BoundExpression) -> BoundExpression,
        out keepsNaturalType bool,
        callArgumentCount int32 = -1
    ) BoundExpression {
        keepsNaturalType = false
        let alternatives = List[Type]()
        var isExpressionTreeTarget = false
        var hasRuntimeDelegateTarget = false
        var treeCount = 0
        var hasOtherLiteralTarget = false
        let AddAlternative = func(slotType Type, matchesArity bool) {
            if MemberLookup.TryGetExpressionTreeDelegateType(slotType, out _) {
                isExpressionTreeTarget = true
                if matchesArity {
                    treeCount++
                }
                return
            }
            if MemberLookup.TryGetLambdaTargetFunctionType(slotType, out _) {
                hasRuntimeDelegateTarget = true
                hasOtherLiteralTarget |= matchesArity
                return
            }
            // A bare type parameter can take the natural type by inference, if its constraints accept it.
            if !slotType.IsByRef && (slotType.IsGenericParameter || !slotType.ContainsGenericParameters) {
                alternatives.Add(slotType)
                hasOtherLiteralTarget |= matchesArity &&
                    (
                        slotType.IsGenericParameter ||
                            ClrTypeUtilities.AreSame(slotType, typeof(object)) ||
                            ClrTypeUtilities.AreSame(slotType, typeof(Delegate)) ||
                            ClrTypeUtilities.AreSame(slotType, typeof(MulticastDelegate)) ||
                            ClrTypeUtilities.AreSame(slotType, typeof(System.Linq.Expressions.Expression)) ||
                            ClrTypeUtilities.AreSame(slotType, typeof(System.Linq.Expressions.LambdaExpression))
                    )
            }
        }
        for parameters in candidateParameterLists {
            let index = slotOf(parameters)
            if index < 0 {
                continue
            }
            // A trailing `params` array also takes the literal as an element of its expanded form.
            let last = parameters.Length - 1
            let hasParams = last >= 0 && ClrOverloadResolution.IsParamsArrayParameter(parameters[last])
            let matchesArity = callArgumentCount < 0 ||
                (
                    (callArgumentCount <= parameters.Length || hasParams) &&
                        !parameters
                            .Skip(callArgumentCount)
                            .Any(
                                (parameter ParameterInfo) -> !parameter.IsOptional &&
                                    !parameter.HasDefaultValue &&
                                    !ClrOverloadResolution.IsParamsArrayParameter(parameter)
                            )
                )
            if hasParams && index >= last {
                if ClrOverloadResolution.GetParamsElementClrType(parameters[last].ParameterType) is {} elementType {
                    AddAlternative(elementType, matchesArity)
                }
            }
            if index < parameters.Length {
                let slotParameterType = ConversionClassifier.GetPlainValueClrParameterType(parameters[index])
                AddAlternative(slotParameterType, matchesArity)
            }
        }
        if treeCount >= 2 &&
            !hasOtherLiteralTarget &&
            target.ReturnType == TypeSymbol.Void &&
            lambdaSyntax.Body is not BlockExpressionSyntax {
            // Keep the natural return type until the two tree conversions are ranked.
            return lambdas.BindLambdaExpression(lambdaSyntax, target, inferReturnTypeFromBody: true)
        }
        let applyTargetConversion = !(isExpressionTreeTarget && hasRuntimeDelegateTarget)
        if alternatives.Count == 0 {
            let bound = lambdas.BindLambdaExpression(
                lambdaSyntax,
                target,
                inferReturnTypeFromBody: inferReturnTypeFromBody,
                isExpressionTreeTarget: isExpressionTreeTarget
            )
            return if applyTargetConversion { convertToTarget(bound) } else { bound }
        }
        var accepted = false
        let literal = lambdas.BindLambdaExpression(
            lambdaSyntax,
            target,
            inferReturnTypeFromBody: inferReturnTypeFromBody,
            acceptsNaturalType: (naturalType TypeSymbol) -> {
                accepted = GetEffectiveArgumentClrTypeForOverloadResolution(naturalType) is {} naturalClrType &&
                    alternatives.Any((slotType Type) -> AcceptsNaturalLiteral(slotType, naturalClrType))
                return accepted
            },
            discardedTargetDiagnostics: literalTargetDiagnostics,
            isExpressionTreeTarget: isExpressionTreeTarget
        )
        keepsNaturalType = accepted
        return if accepted || !applyTargetConversion { literal } else { convertToTarget(literal) }
    }

    // Issue #5569: whether a candidate slot that is not a delegate takes a literal of the natural CLR type.
    private func AcceptsNaturalLiteral(slotType Type, naturalClrType Type) bool -> if slotType.IsGenericParameter {
        ClrOverloadResolution.SatisfiesTypeParameterConstraints(slotType, naturalClrType)
    } else {
        ClrOverloadResolution.ClassifyImplicit(slotType, naturalClrType) != ClrOverloadResolution
            .ImplicitConversionKind
            .None
    }

    private func HasErrorDiagnosticSince(mark int32) bool -> Diagnostics.HasErrorSince(mark)

    /// Issue #5569: ends a call bind that (cref:BindLambdaWithCandidateTarget) can make speculative. When the call
    /// failed, the diagnostics of each discarded literal target bind are reported, as for a call with no other
    /// candidate. A call that binds keeps none of them.
    /// @param pending The count of (cref:literalTargetDiagnostics) when the call bind started.
    /// @param failed Whether the call bind failed.
    private func ReportDiscardedLiteralTargetDiagnostics(pending int32, failed bool) {
        if literalTargetDiagnostics.Count <= pending {
            return
        }
        if failed {
            for var i = pending; i < literalTargetDiagnostics.Count; i++ {
                Diagnostics.AddRange(literalTargetDiagnostics[i])
            }
        }
        literalTargetDiagnostics.RemoveRange(pending, literalTargetDiagnostics.Count - pending)
    }

    /// Issue #5569: the parameter index of a source argument in a candidate, by name or by position.
    /// @param parameters The candidate's parameters.
    /// @param paramOffset The number of leading parameters that no source argument fills.
    /// @param sourceArgIndex The source argument index.
    /// @param argName The argument name, when the argument is named.
    /// @returns The parameter index, or -1 when no parameter has the name. A positional index can be past the last
    /// parameter, where only the expanded form of a trailing `params` array takes the argument.
    private func FindCandidateSlot(
        parameters []ParameterInfo,
        paramOffset int32,
        sourceArgIndex int32,
        argName string?
    ) int32 {
        if !string.IsNullOrEmpty(argName) {
            for var p = 0; p < parameters.Length; p++ {
                if string.Equals(parameters[p].Name, argName, StringComparison.Ordinal) {
                    return p
                }
            }
            return -1
        }
        let index = sourceArgIndex + paramOffset
        return if index < 0 { -1 } else { index }
    }

    private func ConvertLiteralToNominalDelegate(
        argumentSyntax ExpressionSyntax,
        literal BoundExpression,
        nominalTarget TypeSymbol?
    ) BoundExpression {
        if nominalTarget != nil {
            if MemberLookup.HasExpressionTreeRepresentationMismatch(literal.Type, nominalTarget) &&
                !MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(nominalTarget, out _) &&
                OverloadResolver.GetLambdaArgumentSyntax(argumentSyntax) is {} lambda {
                return Diagnostics.ReplaceDiagnosticsIn(
                    lambda.Location,
                    () -> BindExpressionWithTargetTypeCore(lambda, nominalTarget)
                )
            }
            if ShouldConvertToNominalDelegate(nominalTarget) {
                return conversions.BindConversion(argumentSyntax.Location, literal, nominalTarget)
            }
        }
        return literal
    }

    /// Issue #569: resolves a nested type constructor call when the call
    /// identifier names a nested type within a containing CLR type.
    /// For example, `Outer.Inner()` where `Inner` is a nested class
    /// inside `Outer`. Supports generic nested types via
    /// `Outer.Inner[T]()` and deeply-nested types via recursive accessor
    /// chains (`Outer.Middle.Inner()` is handled by the accessor step
    /// resolving `Outer.Middle` as a nested type that becomes the new
    /// classSymbol for the terminal call). This unifies the call-expression
    /// path with the type-clause resolution that #526 added.
    /// @param classSymbol The enclosing CLR class symbol (e.g. `Outer` or `Outer[T]`).
    /// @param syntax The call expression (identifier = nested type name, args = ctor args).
    /// @param result The bound constructor call on success.
    /// @returns Whether a nested type was found and a constructor was bound.
    private func TryBindNestedTypeConstructorCall(
        classSymbol ImportedClassSymbol,
        syntax CallExpressionSyntax,
        @NotNullWhen(true) out result BoundExpression?,
        typeArgumentsAlreadyBound bool = false,
        argumentsAlreadyBound bool = false
    ) bool {
        result = nil
        if typeArgumentsAlreadyBound && syntax.TypeArgumentList is {} failedTypeArguments {
            if TryFindNestedClrTypeExpectedArity(
                classSymbol,
                syntax.Identifier.ValueText,
                failedTypeArguments.Arguments.Count,
                out var expectedArity,
                honorStaticMemberHiding: true
            ) {
                if !argumentsAlreadyBound {
                    BindCallArgumentsForErrorRecovery(syntax.Arguments)
                }
                if expectedArity != failedTypeArguments.Arguments.Count {
                    Diagnostics.ReportWrongTypeArgumentCount(
                        failedTypeArguments.Location,
                        syntax.Identifier.ValueText,
                        expectedArity,
                        failedTypeArguments.Arguments.Count
                    )
                }
                result = BoundErrorExpression(syntax)
                return true
            }
            return false
        }
        if !TryResolveClosedNestedClrType(
            classSymbol,
            syntax.Identifier.ValueText,
            syntax.TypeArgumentList,
            syntax.Identifier.Location,
            out var nestedType,
            out var openGenericDefinition,
            out var symbolicTypeArgs,
            out var constraintFailed,
            out var typeArgumentsFailed,
            honorStaticMemberHiding: true
        ) {
            if constraintFailed || typeArgumentsFailed {
                if !argumentsAlreadyBound {
                    BindCallArgumentsForErrorRecovery(syntax.Arguments)
                }
                result = BoundErrorExpression(syntax)
                return true
            }
            if syntax.TypeArgumentList is {} unexpectedTypeArguments &&
                TryFindNestedClrTypeExpectedArity(
                    classSymbol,
                    syntax.Identifier.ValueText,
                    unexpectedTypeArguments.Arguments.Count,
                    out var expectedArity,
                    honorStaticMemberHiding: true
                ) &&
                expectedArity != unexpectedTypeArguments.Arguments.Count {
                if !argumentsAlreadyBound {
                    BindCallArgumentsForErrorRecovery(syntax.Arguments)
                }
                Diagnostics.ReportWrongTypeArgumentCount(
                    unexpectedTypeArguments.Location,
                    syntax.Identifier.ValueText,
                    expectedArity,
                    unexpectedTypeArguments.Arguments.Count
                )
                result = BoundErrorExpression(syntax)
                return true
            }
            return false
        }
        if TryBindClrNonConstructorCall(nestedType, syntax, openGenericDefinition, symbolicTypeArgs, out result) {
            return true
        }
        let constructedTarget = BuildClrCallTargetType(nestedType, openGenericDefinition, symbolicTypeArgs)
        let bound = TryBindClrConstructorFromType(
            nestedType,
            syntax,
            out result,
            out var noApplicableOverload,
            out var boundArguments,
            openGenericDefinition,
            symbolicTypeArgs
        )
        return bound ||
            FinishClrConstructorBindingFailure(
                syntax,
                nestedType.Name,
                noApplicableOverload,
                boundArguments,
                &result,
                constructedTarget
            )
    }

    /// Reports whether [`syntax`](paramref) targets an exact-arity nested CLR delegate, abstract,
    /// interface, or nullable conversion without a competing visible static member (#6288).
    private func ShouldBindNestedClrNonConstructorCallBeforeArguments(
        classSymbol ImportedClassSymbol,
        syntax CallExpressionSyntax
    ) bool {
        let memberName = syntax.Identifier.ValueText
        let explicitTypeArity = syntax.TypeArgumentList?.Arguments.Count ?? 0
        if HasCompetingVisibleClrStaticMember(classSymbol, memberName, explicitTypeArity) {
            return false
        }
        if !TryResolveNestedClrTypeForCall(
            classSymbol.ClassType,
            memberName,
            explicitTypeArity,
            honorStaticMemberHiding: true,
            out var nestedType,
            out var declaringContainer
        ) {
            return false
        }
        if !nestedType.IsGenericTypeDefinition {
            if explicitTypeArity != 0 {
                return false
            }
        } else {
            let outerArity = if declaringContainer.IsGenericType {
                declaringContainer.GetGenericArguments().Length
            } else {
                0
            }
            if nestedType.GetGenericArguments().Length != outerArity + explicitTypeArity {
                return false
            }
        }
        return IsClrNonConstructorCallShape(nestedType, syntax)
    }

    private func HasCompetingVisibleClrStaticMember(
        classSymbol ImportedClassSymbol,
        memberName string,
        explicitTypeArity int32
    ) bool {
        let candidateMethods = classSymbol.GetVisibleStaticCandidateMethods(memberName)
        if explicitTypeArity == 0 {
            if candidateMethods.Count > 0 {
                return true
            }
        } else {
            for method in candidateMethods {
                if method.IsGenericMethodDefinition && method.GetGenericArguments().Length == explicitTypeArity {
                    return true
                }
            }
        }
        return HasVisibleClrStaticNonMethodMember(classSymbol.ClassType, memberName)
    }

    private func HasVisibleClrStaticNonMethodMember(containingType Type, memberName string) bool {
        const Flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly
        var current Type? = containingType
        while current != nil {
            let includeInternal = $scope.CanAccessInternalMembers(current.Assembly)
            let fromDerived = CanAccessProtectedClrNestedType(current)
            for prop_ in ClrTypeUtilities.SafeGetProperties(current, Flags) {
                if string.Equals(prop_.Name, memberName, StringComparison.Ordinal) &&
                    (
                        ClrMemberVisibility.IsVisible(prop_, includeInternal) ||
                            (
                                fromDerived &&
                                    (
                                        ClrMemberVisibility.GetDerivedVisibleGetter(prop_, includeInternal) != nil ||
                                            ClrMemberVisibility.GetDerivedVisibleSetter(prop_, includeInternal) != nil
                                    )
                            )
                    ) {
                    return true
                }
            }
            for field in ClrTypeUtilities.SafeGetFields(current, Flags) {
                if string.Equals(field.Name, memberName, StringComparison.Ordinal) &&
                    (
                        ClrMemberVisibility.IsVisible(field, includeInternal) ||
                            (fromDerived && ClrMemberVisibility.IsVisibleFromDerived(field, includeInternal))
                    ) {
                    return true
                }
            }
            try {
                if current.GetEvent(memberName, Flags) is {} evt &&
                    (
                        ClrMemberVisibility.IsVisible(evt, includeInternal) ||
                            (fromDerived && ClrMemberVisibility.IsVisibleFromDerived(evt, includeInternal))
                    ) {
                    return true
                }
                current = current.BaseType
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                break
            }
        }
        return false
    }

    private func CanAccessProtectedClrNestedType(declaringType Type) bool -> binderCtx.HasClrFamilyAccess(
        declaringType,
        getCurrentFunction()
    )

    private func HasVisibleClrStaticMemberBeforeDeclaringType(
        containingType Type,
        declaringContainer Type,
        memberName string
    ) bool {
        if object.ReferenceEquals(containingType, declaringContainer) || containingType.IsSameAs(declaringContainer) {
            return false
        }
        const Flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly
        var current Type? = containingType
        while current != nil && !current.IsSameAs(declaringContainer) {
            let includeInternal = $scope.CanAccessInternalMembers(current.Assembly)
            let fromDerived = CanAccessProtectedClrNestedType(current)
            for method in ClrTypeUtilities.SafeGetMethods(current, Flags) {
                if string.Equals(method.Name, memberName, StringComparison.Ordinal) &&
                    (
                        ClrMemberVisibility.IsVisible(method, includeInternal) ||
                            (fromDerived && ClrMemberVisibility.IsVisibleFromDerived(method, includeInternal))
                    ) {
                    return true
                }
            }
            for prop_ in ClrTypeUtilities.SafeGetProperties(current, Flags) {
                if string.Equals(prop_.Name, memberName, StringComparison.Ordinal) &&
                    (
                        ClrMemberVisibility.IsVisible(prop_, includeInternal) ||
                            (
                                fromDerived &&
                                    (
                                        ClrMemberVisibility.GetDerivedVisibleGetter(prop_, includeInternal) != nil ||
                                            ClrMemberVisibility.GetDerivedVisibleSetter(prop_, includeInternal) != nil
                                    )
                            )
                    ) {
                    return true
                }
            }
            for field in ClrTypeUtilities.SafeGetFields(current, Flags) {
                if string.Equals(field.Name, memberName, StringComparison.Ordinal) &&
                    (
                        ClrMemberVisibility.IsVisible(field, includeInternal) ||
                            (fromDerived && ClrMemberVisibility.IsVisibleFromDerived(field, includeInternal))
                    ) {
                    return true
                }
            }
            try {
                if current.GetEvent(memberName, Flags) is {} evt &&
                    (
                        ClrMemberVisibility.IsVisible(evt, includeInternal) ||
                            (fromDerived && ClrMemberVisibility.IsVisibleFromDerived(evt, includeInternal))
                    ) {
                    return true
                }
                current = current.BaseType
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                break
            }
        }
        return false
    }

    private func TryResolveNestedClrTypeForUseSite(
        containingType Type?,
        nestedName string,
        @NotNullWhen(true) out nestedType Type?,
        @NotNullWhen(true) out declaringContainer Type?
    ) bool -> $scope
        .TryResolveNestedClrType(
            containingType,
            nestedName,
            out nestedType,
            out declaringContainer,
            CanAccessProtectedClrNestedType
        )

    private func TryResolveNestedClrTypeForCall(
        containingType Type?,
        simpleName string,
        arity int32,
        honorStaticMemberHiding bool,
        @NotNullWhen(true) out nestedType Type?,
        @NotNullWhen(true) out declaringContainer Type?
    ) bool {
        let metaName = if arity > 0 { simpleName + "`" + arity.ToString() } else { simpleName }
        if !TryResolveNestedClrTypeForUseSite(containingType, metaName, out nestedType, out declaringContainer) {
            return false
        }
        if honorStaticMemberHiding &&
            containingType != nil &&
            declaringContainer != nil &&
            HasVisibleClrStaticMemberBeforeDeclaringType(containingType, declaringContainer, simpleName) {
            nestedType = nil
            declaringContainer = nil
            return false
        }
        return true
    }

    private func GetEffectiveClrNestedEnclosingArguments(
        containingType Type,
        outerReceiver ImportedTypeSymbol?,
        declaringContainer Type,
        out enclosingClrArgs []Type,
        out enclosingSymbolicArgs ImmutableArray[TypeSymbol],
        out enclosingHasSymbolic bool
    ) {
        MemberLookup.TryGetEffectiveClrNestedEnclosingArguments(
            containingType,
            outerReceiver,
            declaringContainer,
            out enclosingSymbolicArgs,
            out enclosingHasSymbolic
        )
        if enclosingSymbolicArgs.IsDefaultOrEmpty {
            enclosingClrArgs = Array.Empty[Type]()
            return
        }
        let projectedClr = [enclosingSymbolicArgs.Length]Type
        for var i = 0; i < enclosingSymbolicArgs.Length; i++ {
            let arg = enclosingSymbolicArgs[i]
            if !CallBindingHandleQueries.TryResolveGenericArgReflectionType(
                arg,
                resolveClrTypeForGenericArg,
                $scope.References,
                out var resolvedArgClr
            ) {
                enclosingHasSymbolic = true
                if (
                    arg is TupleTypeSymbol ||
                        (arg.TryGetStatedNullableUnderlying(out var argUnderlying) && argUnderlying is TupleTypeSymbol)
                ) &&
                    MemberLookup.TryProjectErasedClrType(arg, $scope.References, out var projectedTuple) {
                    projectedClr[i] = $scope.References!!.MapClrTypeToReferences(projectedTuple)!!
                } else {
                    projectedClr[i] = $scope.References!!.GetCoreType("System.Object")
                }
            } else {
                projectedClr[i] = resolvedArgClr
            }
        }
        enclosingClrArgs = projectedClr
    }

    private func TryFindNestedClrTypeExpectedArity(
        classSymbol ImportedClassSymbol,
        nestedName string,
        explicitArity int32,
        out expectedArity int32,
        isArityBlocked((int32) -> bool)? = nil,
        honorStaticMemberHiding bool = false
    ) bool {
        let containingType = classSymbol.ClassType
        if explicitArity > 0 &&
            TryResolveNestedClrTypeForCall(
                containingType,
                nestedName,
                explicitArity,
                honorStaticMemberHiding,
                out var matchingNested,
                out var matchingDeclaring
            ) {
            let outerArity = if matchingDeclaring.IsGenericType {
                matchingDeclaring.GetGenericArguments().Length
            } else {
                0
            }
            let ownArity = matchingNested.GetGenericArguments().Length - outerArity
            if ownArity >= 0 && (isArityBlocked == nil || !isArityBlocked(ownArity)) {
                expectedArity = ownArity
                return true
            }
        }
        // A generic nested type of the same name gives its arity before the non-generic nested type
        // gives 0 (#6203), so GS0148 names the generic type, as C# CS0305 does.
        for arity in $scope.GetNestedClrGenericArities(containingType, nestedName) {
            if arity != explicitArity &&
                TryResolveNestedClrTypeForCall(
                    containingType,
                    nestedName,
                    arity,
                    honorStaticMemberHiding,
                    out var otherNested,
                    out var otherDeclaring
                ) {
                let outerArity = if otherDeclaring.IsGenericType {
                    otherDeclaring.GetGenericArguments().Length
                } else {
                    0
                }
                let ownArity = otherNested.GetGenericArguments().Length - outerArity
                if ownArity >= 0 && (isArityBlocked == nil || !isArityBlocked(ownArity)) {
                    expectedArity = ownArity
                    return true
                }
            }
        }
        if TryResolveNestedClrTypeForCall(
            containingType,
            nestedName,
            0,
            honorStaticMemberHiding,
            out var plainNested,
            out var plainDeclaring
        ) {
            let outerArity = if plainDeclaring.IsGenericType { plainDeclaring.GetGenericArguments().Length } else { 0 }
            let ownArity = if plainNested.IsGenericTypeDefinition {
                plainNested.GetGenericArguments().Length - outerArity
            } else {
                0
            }
            if ownArity >= 0 && (isArityBlocked == nil || !isArityBlocked(ownArity)) {
                expectedArity = ownArity
                return true
            }
        }
        expectedArity = 0
        return false
    }

    /// Resolves a nested CLR type under [`classSymbol`](paramref) and closes it
    /// over both the enclosing type arguments and the nested type's own
    /// [`typeArgumentList`](paramref), preserving symbolic type arguments.
    private func TryResolveClosedNestedClrType(
        classSymbol ImportedClassSymbol,
        nestedName string,
        typeArgumentList TypeArgumentListSyntax?,
        diagnosticLocation TextLocation,
        @NotNullWhen(true) out closedType Type?,
        out openGenericDefinition Type?,
        out symbolicTypeArgs ImmutableArray[TypeSymbol],
        out constraintFailed bool,
        honorStaticMemberHiding bool = false
    ) bool -> TryResolveClosedNestedClrType(
        classSymbol,
        nestedName,
        typeArgumentList,
        diagnosticLocation,
        out closedType,
        out openGenericDefinition,
        out symbolicTypeArgs,
        out constraintFailed,
        out _,
        honorStaticMemberHiding
    )

    private func TryResolveClosedNestedClrType(
        classSymbol ImportedClassSymbol,
        nestedName string,
        typeArgumentList TypeArgumentListSyntax?,
        diagnosticLocation TextLocation,
        @NotNullWhen(true) out closedType Type?,
        out openGenericDefinition Type?,
        out symbolicTypeArgs ImmutableArray[TypeSymbol],
        out constraintFailed bool,
        out typeArgumentsFailed bool,
        honorStaticMemberHiding bool = false
    ) bool {
        closedType = nil
        openGenericDefinition = nil
        symbolicTypeArgs = default(ImmutableArray[TypeSymbol])
        constraintFailed = false
        typeArgumentsFailed = false
        let containingType = classSymbol.ClassType
        let arity = typeArgumentList?.Arguments.Count ?? 0
        var nestedType Type? = nil
        var declaringContainer Type? = nil
        if arity > 0 {
            let _ = TryResolveNestedClrTypeForCall(
                containingType,
                nestedName,
                arity,
                honorStaticMemberHiding,
                out nestedType,
                out declaringContainer
            )
        }
        if nestedType == nil {
            let _ = TryResolveNestedClrTypeForCall(
                containingType,
                nestedName,
                0,
                honorStaticMemberHiding,
                out nestedType,
                out declaringContainer
            )
        }
        if nestedType == nil || declaringContainer == nil {
            return false
        }
        if !nestedType.IsGenericTypeDefinition {
            if arity > 0 {
                return false
            }
            closedType = nestedType
            return true
        }
        let outerReceiver = classSymbol.ConstructedReceiver ?? classSymbol.SymbolicReceiver
        GetEffectiveClrNestedEnclosingArguments(
            containingType,
            outerReceiver,
            declaringContainer,
            out var outerClrArgs,
            out var outerSymbolicArgs,
            out var outerHasSymbolic
        )
        outerHasSymbolic |= classSymbol.SymbolicReceiver != nil && outerClrArgs.Length > 0
        let totalArity = outerClrArgs.Length + arity
        if nestedType.GetGenericArguments().Length != totalArity {
            return false
        }
        var innerClrArgs = Array.Empty[Type]()
        var innerSymbolicArgs = ImmutableArray[TypeSymbol].Empty
        var innerHasSymbolic = false
        if arity > 0 {
            if typeArgumentList == nil ||
                !TryResolveClrConstructionTypeArgs(
                    typeArgumentList,
                    out innerClrArgs,
                    out innerSymbolicArgs,
                    out innerHasSymbolic
                ) {
                typeArgumentsFailed = true
                return false
            }
        }
        let combinedClrArgs = [totalArity]Type
        let combinedSymbolicBuilder = ImmutableArray.CreateBuilder[TypeSymbol](totalArity)
        for var i = 0; i < outerClrArgs.Length; i++ {
            combinedClrArgs[i] = outerClrArgs[i]
            combinedSymbolicBuilder.Add(outerSymbolicArgs[i])
        }
        for var i = 0; i < arity; i++ {
            combinedClrArgs[outerClrArgs.Length + i] = innerClrArgs[i]
            combinedSymbolicBuilder.Add(innerSymbolicArgs[i])
        }
        let combinedSymbolic = combinedSymbolicBuilder.MoveToImmutable()
        if Binder.ReportUnsatisfiedGenericTypeConstraint(
            Diagnostics,
            nestedType,
            combinedClrArgs,
            combinedSymbolic,
            typeArgumentList?.Location ?? diagnosticLocation,
            bindingScope: $scope,
            typeArgumentLocation: (i int32) -> if i >= outerClrArgs.Length && typeArgumentList != nil {
                typeArgumentList.Arguments[i - outerClrArgs.Length].Location
            } else {
                diagnosticLocation
            }
        ) {
            constraintFailed = true
            return false
        }
        try {
            closedType = nestedType.MakeGenericType(combinedClrArgs)
            if outerHasSymbolic || innerHasSymbolic {
                openGenericDefinition = nestedType
                symbolicTypeArgs = combinedSymbolic
            }
            return true
        } catch (ArgumentException) {
            return false
        }
    }

    private class SymbolicDelegateTarget {
        init(delegateType TypeSymbol, functionType FunctionTypeSymbol) {
            DelegateType = delegateType
            FunctionType = functionType
        }

        prop DelegateType TypeSymbol {
            get;
        }

        prop FunctionType FunctionTypeSymbol {
            get;
        }
    }

    shared {
        /// Issue #4013: the synthesized collection-initializer `Add` call
        /// nodes, which keep the pre-#4013 candidate view. Weak-keyed so the marks
        /// die with the syntax nodes, and thread-safe like the other process-wide
        /// binder caches.
        private let SynthesizedCollectionAddCalls ConditionalWeakTable[
            CallExpressionSyntax,
            object
        ] = ConditionalWeakTable[CallExpressionSyntax, object]()

        /// The value stored for every marked node; only the key matters.
        private let MarkerValue object = SystemObject()

        private func TryGetCollectionSpreadElementType(
            collectionType TypeSymbol,
            @NotNullWhen(true) out elementType TypeSymbol?
        ) bool {
            switch collectionType {
                case slice is SliceTypeSymbol {
                    elementType = slice.ElementType
                    return true
                }
                case array is ArrayTypeSymbol {
                    elementType = array.ElementType
                    return true
                }
                case sequence_ is SequenceTypeSymbol {
                    elementType = sequence_.ElementType
                    return true
                }
                case imported is ImportedTypeSymbol when imported.OpenDefinition != nil &&
                    MemberLookup.TryGetClrEnumerableElementType(imported.OpenDefinition, out var openElement) {
                    elementType = MemberLookup.MapOpenClrTypeToSymbolicWithoutNullability(
                        openElement,
                        imported,
                        NullabilityFreeReason.TypeStructure
                    )
                    return true
                }
                case imported is ImportedTypeSymbol when MemberLookupHandleQueries.TryGetLegacyClrType(
                    imported,
                    out var importedClr
                ) &&
                    MemberLookup.TryGetClrEnumerableElementType(importedClr, out var importedElement) {
                    elementType = TypeSymbol.FromClrTypeWithoutNullability(
                        importedElement,
                        NullabilityFreeReason.TypeStructure
                    )
                    return true
                }
                default {
                    if CallBindingHandleQueries.TryGetMetadataCollectionElementType(
                        collectionType,
                        out var metadataElement
                    ) {
                        elementType = metadataElement
                        return true
                    }
                    if collectionType.HasNullabilityAnnotation &&
                        MemberLookupHandleQueries.TryGetLegacyClrType(collectionType, out var annotatedClr) &&
                        MemberLookup.TryGetClrEnumerableElementType(annotatedClr, out var annotatedElement) &&
                        collectionType.TryGetAnnotatedTypeArgumentForClrType(
                            annotatedElement,
                            out var annotatedElemType
                        ) {
                        elementType = annotatedElemType
                        return true
                    }
                }
            }
            let singleArityAddMethods = TypeMemberModel
                .GetMethods(collectionType, "Add", MemberQuery.Instance(MemberKinds.Method))
                .Where(
                    (method FunctionSymbol) -> IsCallableWithSingleArgument(method) &&
                        method.Parameters[0].RefKind != RefKind.Ref &&
                        method.Parameters[0].RefKind != RefKind.Out
                )
                .ToArray()
            if singleArityAddMethods.Length > 0 &&
                !singleArityAddMethods.Any(
                    (method FunctionSymbol) -> method.TypeParameters.Length > 0 || method.Parameters[0].IsVariadic
                ) {
                let userParameterTypes = singleArityAddMethods
                    .Select(
                        (method FunctionSymbol) -> {
                            let parameterType = method.Parameters[0].Type
                            if collectionType is StructSymbol collectionStruct {
                                let methodOwner = if method.ReceiverType is StructSymbol declaredReceiver {
                                    TypeMemberModel.ResolveStaticMemberOwner(collectionStruct, declaredReceiver)
                                } else {
                                    collectionStruct
                                }
                                return methodOwner.SubstituteMemberType(parameterType) ?? parameterType
                            }
                            if collectionType is InterfaceSymbol collectionInterface {
                                let interfaceOwner = if method.ReceiverType is InterfaceSymbol declaredInterface {
                                    let declaredDefinition = declaredInterface.Definition ?? declaredInterface
                                    collectionInterface
                                        .SelfAndAllBaseInterfaces()
                                        .FirstOrDefault(
                                            (candidate InterfaceSymbol) -> object.ReferenceEquals(
                                                candidate.Definition ?? candidate,
                                                declaredDefinition
                                            )
                                        ) ??
                                        collectionInterface
                                } else {
                                    collectionInterface
                                }
                                return interfaceOwner.SubstituteMemberType(parameterType)
                            }
                            return parameterType
                        }
                    )
                    .Distinct()
                    .ToArray()
                if userParameterTypes.Length == 1 {
                    elementType = userParameterTypes[0]
                    return true
                }
            }
            if singleArityAddMethods.Length == 0 &&
                collectionType is StructSymbol user &&
                MemberLookup.TryGetUserPatternEnumerableElementType(user, out var userElement) {
                elementType = Invariant.Required(
                    userElement,
                    "a successful user enumerable-element lookup produces an element type",
                    expression: "userElement"
                )
                return true
            }
            elementType = nil
            if !MemberLookupHandleQueries.TryGetReflectionType(collectionType, references: nil, out var collClr) {
                return false
            }
            var clrElement Type? = nil
            var elementParameter ParameterInfo? = nil
            // Issue #4013: the collection-literal view again (see HasCollectionAdd).
            // Passing the narrowed ordinary-call view here would change which
            // element type a literal infers — `List[T]` would stop seeing
            // `IList.Add(object)` beside `Add(T)` and so stop being ambiguous —
            // which is a behaviour change this issue is not about. Kept identical
            // to the pre-#4013 candidate set on purpose.
            for method in MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(
                collClr,
                "Add",
                includeInternal: false,
                includeExplicitInterfaceMembers: true
            ) {
                let parameters = method.GetParameters()
                if parameters.Length != 1 {
                    continue
                }
                if clrElement != nil && !clrElement.IsSameAs(parameters[0].ParameterType) {
                    return false
                }
                clrElement = parameters[0].ParameterType
                elementParameter = parameters[0]
            }
            if elementParameter == nil {
                return false
            }
            elementType = ClrNullability.GetParameterTypeSymbol(elementParameter)
            return true
        }

        private func HasCollectionAdd(type TypeSymbol) bool {
            if !TypeMemberModel.GetMethods(type, "Add", MemberQuery.Instance(MemberKinds.Method)).IsDefaultOrEmpty {
                return true
            }
            if type is StructSymbol source && TypeMemberModel.GetNearestImportedBase(source) is {} importedBase {
                return HasCollectionAdd(importedBase)
            }
            if CallBindingHandleQueries.HasMetadataCollectionAdd(type, unaryOnly: false) {
                return true
            }
            // Issue #4013: the collection-literal `Add` probe deliberately keeps
            // seeing an explicitly-implemented interface `Add`, which the
            // ordinary-call candidate view no longer offers. `Dictionary[K, V]`
            // implements `ICollection<KeyValuePair<K, V>>.Add` explicitly, and the
            // #3096 spread form fills a dictionary through exactly that member,
            // emitting the call through the interface. Without the wider view
            // `Dictionary[string, int32](){ ...pairs }` reports GS0369.
            return MemberLookupHandleQueries.TryGetReflectionType(type, references: nil, out var clrType) &&
                MemberLookup
                    .SafeGetMethodsIncludingSelfAndInterfaces(
                        clrType,
                        "Add",
                        includeInternal: false,
                        includeExplicitInterfaceMembers: true
                    )
                    .Count > 0
        }

        private func HasUnaryCollectionAdd(type TypeSymbol) bool {
            if TypeMemberModel
                .GetMethods(type, "Add", MemberQuery.Instance(MemberKinds.Method))
                .Any(IsCallableWithSingleArgument) {
                return true
            }
            if type is StructSymbol source && TypeMemberModel.GetNearestImportedBase(source) is {} importedBase {
                return HasUnaryCollectionAdd(importedBase)
            }
            if CallBindingHandleQueries.HasMetadataCollectionAdd(type, unaryOnly: true) {
                return true
            }
            if !MemberLookupHandleQueries.TryGetReflectionType(type, references: nil, out var clrType) {
                return false
            }
            // Issue #4013: same wider view as HasCollectionAdd above — the unary
            // `Add` a spread needs on a `Dictionary[K, V]` is the explicit
            // `ICollection<KeyValuePair<K, V>>.Add`.
            for method in MemberLookup.SafeGetMethodsIncludingSelfAndInterfaces(
                clrType,
                "Add",
                includeInternal: false,
                includeExplicitInterfaceMembers: true
            ) {
                if IsCallableWithSingleArgument(method.GetParameters()) {
                    return true
                }
            }
            return false
        }

        // Reviewer finding: this is a capability PROBE for "is there an Add
        // overload reachable with exactly one argument", not the overload
        // resolution itself — BindCollectionAddCall does the real resolution
        // (§D). Requiring exactly one DECLARED parameter wrongly rejected
        // `Add(child Node, trace bool = false)`, which is callable with one
        // argument via its trailing optional parameter. Mirrors the
        // required-parameter-count scan OverloadResolver.Candidates.cs'
        // IsApplicableUserCallable already uses.
        private func IsCallableWithSingleArgument(method FunctionSymbol) bool {
            let paramLen = method.Parameters.Length
            if paramLen == 0 {
                return false
            }
            let isVariadic = method.Parameters[paramLen - 1].IsVariadic
            let fixedParamCount = if isVariadic { paramLen - 1 } else { paramLen }
            var requiredParamCount = fixedParamCount
            for var i = fixedParamCount - 1; i >= 0; i-- {
                if !method.Parameters[i].HasExplicitDefaultValue {
                    break
                }
                requiredParamCount = i
            }
            return requiredParamCount <= 1
        }

        // Reviewer finding: mirrors the FunctionSymbol overload above — a
        // TRAILING `params` array (e.g. an imported `Add(T item, params U[]
        // rest)`) is callable with a single non-params argument, so it must not
        // count toward the required parameter count. Only a params array in the
        // LAST declared position qualifies; C# forbids it anywhere else.
        private func IsCallableWithSingleArgument(parameters []ParameterInfo) bool {
            let paramLen = parameters.Length
            if paramLen == 0 {
                return false
            }
            let isVariadic = HasParamArrayAttribute(parameters[paramLen - 1])
            let fixedParamCount = if isVariadic { paramLen - 1 } else { paramLen }
            var requiredParamCount = fixedParamCount
            for var i = fixedParamCount - 1; i >= 0; i-- {
                if !parameters[i].IsOptional {
                    break
                }
                requiredParamCount = i
            }
            return requiredParamCount <= 1
        }

        private func HasParamArrayAttribute(parameter ParameterInfo) bool {
            for attribute in parameter.GetCustomAttributesData() {
                if string.Equals(
                    attribute.AttributeType.FullName,
                    "System.ParamArrayAttribute",
                    StringComparison.Ordinal
                ) {
                    return true
                }
            }
            return false
        }

        /// Issue #4013: whether [`call`](paramref) is a synthesized
        /// collection-initializer `Add`, which may still bind to an
        /// explicitly-implemented interface member.
        /// @param call The call syntax being bound.
        /// @returns True for a synthesized collection `Add`.
        internal func IsSynthesizedCollectionAddCall(call CallExpressionSyntax?) bool -> call != nil &&
            SynthesizedCollectionAddCalls.TryGetValue(call, out _)

        private func TryGetCopyOverrides(
            call CallExpressionSyntax,
            @MaybeNullWhen(false) out overrides GSharp
                .Core
                .CodeAnalysis
                .Syntax
                .SeparatedSyntaxList[FieldInitializerSyntax]
        ) bool {
            let nodesAndSeparators = ImmutableArray.CreateBuilder[SyntaxNode]()
            for node in call.Arguments.GetWithSeparators() {
                if node is SyntaxToken token {
                    nodesAndSeparators.Add(token)
                    continue
                }
                if node is NamedArgumentExpressionSyntax named {
                    nodesAndSeparators.Add(
                        FieldInitializerSyntax(named.SyntaxTree, named.NameToken, named.EqualsToken, named.Expression)
                    )
                    continue
                }
                overrides = default(GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[FieldInitializerSyntax]?)!!
                return false
            }
            overrides = GSharp
                .Core
                .CodeAnalysis
                .Syntax
                .SeparatedSyntaxList[FieldInitializerSyntax](nodesAndSeparators.ToImmutable())
            return true
        }

        private func ComputeArgumentRefKinds(parameters []ParameterInfo) ImmutableArray[RefKind] {
            var hasAnyRef = false
            for var i = 0; i < parameters.Length; i++ {
                if parameters[i].ParameterType.IsByRef {
                    hasAnyRef = true
                    break
                }
            }
            if !hasAnyRef {
                return default(ImmutableArray[RefKind])
            }
            let builder = ImmutableArray.CreateBuilder[RefKind](parameters.Length)
            for var i = 0; i < parameters.Length; i++ {
                builder.Add(RefCapabilities.GetParameterRefKind(parameters[i]))
            }
            return builder.MoveToImmutable()
        }

        private func GetInlineOutArgumentIndices(syntax CallExpressionSyntax) List[int32] {
            let result = List[int32]()
            for var i = 0; i < syntax.Arguments.Count; i++ {
                if (
                    OverloadResolver.UnwrapNamedArgumentValue(syntax.Arguments[i]) is RefArgumentExpressionSyntax and
                        {IsInlineDeclaration: true}
                ) {
                    result.Add(i)
                }
            }
            return result
        }

        private func ConstructorSupportsInlineOutArguments(
            constructor ConstructorInfo,
            argumentNames ImmutableArray[string],
            inlineOutArguments IReadOnlyList[int32]
        ) bool {
            for sourceIndex in inlineOutArguments {
                if !ConstructorSupportsInlineOutArgument(constructor, argumentNames, sourceIndex) {
                    return false
                }
            }
            return true
        }

        private func ConstructorSupportsInlineOutArgument(
            constructor ConstructorInfo,
            argumentNames ImmutableArray[string],
            sourceIndex int32
        ) bool {
            let parameters = constructor.GetParameters()
            let name string? = if argumentNames.IsDefault { default(string?) } else { argumentNames[sourceIndex] }
            let parameterIndex = if name == nil { sourceIndex } else { FindClrParameterIndex(parameters, name) }
            return parameterIndex >= 0 &&
                parameterIndex < parameters.Length &&
                RefCapabilities.GetParameterRefKind(parameters[parameterIndex]) == RefKind.Out
        }

        private func FindClrParameterIndex(parameters []ParameterInfo, argumentName string) int32 {
            let parameterNames = parameters
                .Select((parameter ParameterInfo) -> parameter.Name ?? string.Empty)
                .ToArray()
            for var i = 0; i < parameters.Length; i++ {
                if OverloadResolver.ClrParameterNameMatches(
                    parameters[i].Name ?? string.Empty,
                    argumentName,
                    parameterNames
                ) {
                    return i
                }
            }
            return -1
        }

        private func ResolveConstructorParameterPointeeType(
            constructor ConstructorInfo,
            parameterIndex int32,
            openGenericDefinition Type?,
            symbolicTypeArguments ImmutableArray[TypeSymbol]
        ) TypeSymbol? {
            if openGenericDefinition == nil || symbolicTypeArguments.IsDefaultOrEmpty {
                return nil
            }
            let openConstructor ConstructorInfo? = ClrTypeUtilities
                .SafeGetConstructors(
                    openGenericDefinition,
                    BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance
                )
                .FirstOrDefault(
                    (candidate ConstructorInfo) -> candidate.MetadataToken == constructor.MetadataToken &&
                        candidate.Module == constructor.Module
                )
            if openConstructor == nil {
                return nil
            }
            let openParameters = openConstructor.GetParameters()
            if parameterIndex >= openParameters.Length {
                return nil
            }
            let openParameter = openParameters[parameterIndex]
            return if openParameter.ParameterType.IsByRef && openParameter.ParameterType.ContainsGenericParameters {
                ByRefStorageMatching.PreserveNominalClrPointeeType(
                    openParameter.ParameterType,
                    MemberLookup.GetClrOpenParameterPointeeTypeSymbol(
                        openParameter,
                        openGenericDefinition,
                        symbolicTypeArguments
                    )
                )
            } else {
                default(TypeSymbol?)
            }
        }

        /// Issue #891 / #2345 / #3149: discovers the closed delegate function shape
        /// and nominal identity shared by a lambda argument's candidate parameters.
        /// Open generic candidates are reported separately so all-open block lambdas
        /// and mixed open/closed sets can wait for overload resolution.
        private func TryResolveDelegateTargetFromCandidates(
            candidateParameterLists IReadOnlyList[[]ParameterInfo],
            paramOffset int32,
            sourceArgIndex int32,
            argName string?,
            @NotNullWhen(true) out target FunctionTypeSymbol?,
            out nominalTarget TypeSymbol?,
            out blockedByOpenGenericParameter bool,
            out sawOpenGenericParameter bool,
            out hadConflict bool
        ) bool {
            target = default(FunctionTypeSymbol?)
            nominalTarget = nil
            blockedByOpenGenericParameter = false
            sawOpenGenericParameter = false
            hadConflict = false
            var nominalTargetsAgree = true
            var sawAnyMatchingSlot = false
            for parameters in candidateParameterLists {
                let last = parameters.Length - 1
                var paramIndex int32
                if !string.IsNullOrEmpty(argName) {
                    paramIndex = -1
                    for var p = 0; p < parameters.Length; p++ {
                        if string.Equals(parameters[p].Name, argName, StringComparison.Ordinal) {
                            paramIndex = p
                            break
                        }
                    }
                    if paramIndex < 0 {
                        continue
                    }
                } else {
                    paramIndex = sourceArgIndex + paramOffset
                    if paramIndex < 0 {
                        continue
                    }
                    if paramIndex >= parameters.Length &&
                        !(
                            last >= 0 &&
                                ClrOverloadResolution.IsParamsArrayParameter(parameters[last]) &&
                                !parameters[last].ParameterType.ContainsGenericParameters
                        ) {
                        continue
                    }
                }
                let isExpandedParams = last >= 0 &&
                    paramIndex >= last &&
                    ClrOverloadResolution.IsParamsArrayParameter(parameters[last])
                let effectiveParamIndex = if isExpandedParams { last } else { paramIndex }
                // Issue #5543: a literal is a plain value, so an `in` slot targets its pointee.
                let rawParameterType = ConversionClassifier.GetPlainValueClrParameterType(
                    parameters[effectiveParamIndex]
                )
                let parameterType = if isExpandedParams {
                    ClrOverloadResolution.GetParamsElementClrType(rawParameterType) ?? rawParameterType
                } else {
                    rawParameterType
                }
                if parameterType.IsByRef {
                    continue
                }
                sawAnyMatchingSlot = true
                if parameterType.ContainsGenericParameters {
                    // Open generic delegate parameters are resolved later, once the
                    // generic method's type arguments have been inferred.
                    blockedByOpenGenericParameter = true
                    sawOpenGenericParameter = true
                    continue
                }
                // Issue #2782: a general Delegate candidate has no Invoke shape with which to
                // contextually bind the lambda. It can still win overload
                // resolution, so a sibling's concrete delegate signature must not
                // pin (and potentially erase) the lambda's natural return type.
                let parameterFullName = parameterType.FullName
                if string.Equals(parameterFullName, "System.Delegate", StringComparison.Ordinal) ||
                    string.Equals(parameterFullName, "System.MulticastDelegate", StringComparison.Ordinal) {
                    target = default(FunctionTypeSymbol?)
                    nominalTarget = nil
                    blockedByOpenGenericParameter = false
                    sawOpenGenericParameter = false
                    hadConflict = true
                    return false
                }
                // The delegate slot's bare shape: a function literal is never nil.
                let rawParameterTypeSymbol = ClrNullability.GetParameterTypeSymbol(parameters[effectiveParamIndex])
                let parameterTypeSymbol = if isExpandedParams {
                    VariadicCarriers.GetElementType(rawParameterTypeSymbol)
                } else {
                    rawParameterTypeSymbol
                }
                let nominalCandidate = StripTopLevelNullability(parameterTypeSymbol)
                if !MemberLookup.TryGetLambdaTargetFunctionTypeFromSymbol(parameterTypeSymbol, out var candidate) ||
                    candidate == nil {
                    continue
                }
                if target == nil {
                    target = candidate
                } else if !object.ReferenceEquals(target, candidate) && !target.Equals(candidate) {
                    // Candidates disagree on the delegate shape — leave the lambda
                    // to be bound without a target (overload resolution decides).
                    target = default(FunctionTypeSymbol?)
                    nominalTarget = nil
                    blockedByOpenGenericParameter = false
                    sawOpenGenericParameter = false
                    hadConflict = true
                    return false
                }
                if nominalTargetsAgree {
                    if nominalTarget == nil {
                        nominalTarget = nominalCandidate
                    } else {
                        let previousNominalTarget = nominalTarget
                        if MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(previousNominalTarget, out _) !=
                        MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(nominalCandidate, out _) ||
                            !SameDelegateIdentity(previousNominalTarget, nominalCandidate) {
                            // Issue #3149: reached but not mutation-pinned. TryBindClrConstructorCall
                            // is the sole constructor caller; BindAccessorCall also consumes this output.
                            nominalTarget = nil
                            nominalTargetsAgree = false
                        }
                    }
                }
            }
            // Only report the "blocked" signal when every matching slot was open —
            // if some candidate produced a usable closed target, that target wins
            // and there is nothing left to defer.
            blockedByOpenGenericParameter = blockedByOpenGenericParameter && target == nil && sawAnyMatchingSlot
            // Issue #3149: reached but not mutation-pinned. BindAccessorCall consumes
            // sawOpen to defer mixed open/closed candidates, so this reset must remain.
            if sawOpenGenericParameter {
                nominalTarget = nil
            }
            return target != nil
        }

        /// Issue #1502: resolves the symbolic delegate target shape for a lambda
        /// argument at [`sourceArgIndex`](paramref) (or named
        /// [`argName`](paramref)) of a constructed-generic CLR constructor whose
        /// type arguments include a same-compilation user-defined type. The closed
        /// CLR ctor parameter is type-erased (e.g. `Func<object>`); this
        /// recovers the exact mapped delegate identity and its real shape (e.g.
        /// `Func<Foo>` and `() -> Foo`) by substituting the
        /// receiver's symbolic type arguments through the OPEN constructor's
        /// parameter type. Returns `false` (deferring to the ordinary
        /// erased path) when there is no symbolic substitution in effect, when the
        /// candidate ctors disagree on identity or shape, or when no open ctor
        /// exposes a delegate parameter at that position.
        private func TryResolveSymbolicDelegateTargetForCtor(
            openGenericDefinition Type?,
            symbolicTypeArgs ImmutableArray[TypeSymbol],
            lambdaArity int32,
            sourceArgIndex int32,
            argName string?,
            @NotNullWhen(true) out target SymbolicDelegateTarget?
        ) bool {
            target = nil
            if openGenericDefinition == nil || symbolicTypeArgs.IsDefaultOrEmpty {
                return false
            }
            var openCtors []ConstructorInfo
            try {
                openCtors = openGenericDefinition.GetConstructors(BindingFlags.Public | BindingFlags.Instance)
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                return false
            }
            for ctor in openCtors {
                let parameters = ctor.GetParameters()
                var paramIndex int32
                if !string.IsNullOrEmpty(argName) {
                    paramIndex = -1
                    for var p = 0; p < parameters.Length; p++ {
                        if string.Equals(parameters[p].Name, argName, StringComparison.Ordinal) {
                            paramIndex = p
                            break
                        }
                    }
                    if paramIndex < 0 {
                        continue
                    }
                } else {
                    paramIndex = sourceArgIndex
                    if paramIndex < 0 || paramIndex >= parameters.Length {
                        continue
                    }
                }
                // Issue #5543: a lambda is a plain value, so an `in` slot targets its pointee.
                if !TryBuildSymbolicDelegateTarget(
                    parameters[paramIndex],
                    openGenericDefinition,
                    symbolicTypeArgs,
                    out var mappedDelegate,
                    out var candidate
                ) ||
                    mappedDelegate == nil ||
                    candidate == nil {
                    continue
                }
                if target == nil {
                    target = SymbolicDelegateTarget(mappedDelegate, candidate)
                } else {
                    let previousTarget = target
                    if !SameDelegateIdentity(previousTarget.DelegateType, mappedDelegate) ||
                        (
                            !object.ReferenceEquals(previousTarget.FunctionType, candidate) &&
                                !previousTarget.FunctionType.Equals(candidate)
                        ) {
                        // `Lazy[D](() -> d)` with a delegate D: only one of the slots `T` and `Func<T>` takes the literal.
                        let previousFits = previousTarget.FunctionType.Arity == lambdaArity
                        if previousFits == (candidate.Arity == lambdaArity) {
                            target = nil
                            return false
                        }
                        if !previousFits {
                            target = SymbolicDelegateTarget(mappedDelegate, candidate)
                        }
                    }
                }
            }
            return target != nil && target.FunctionType != nil
        }
    }
}
