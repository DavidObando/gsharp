// <copyright file="ExpressionBinder.Access.Accessor.cs" company="GSharp">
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
import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Emit
import System.Globalization

internal partial class ExpressionBinder {
    private func BindAccessorExpression(syntax AccessorExpressionSyntax) BoundExpression {
        // Issue #1323: a GenericNameExpression only arises from the parser as the
        // receiver of a member access; the accessor leftPart switch below resolves
        // it to a constructed generic type. See BindGenericNameExpression for the
        // standalone (non-receiver) diagnostic path.
        // Phase 3.C.3b / ADR-0001: null-conditional access `lhs?.rhs`.
        // Evaluate the receiver once, capture it into a synthetic local,
        // then bind the rest of the access against the capture so the
        // subtree can be evaluated against the non-nil value without a
        // second evaluation of the receiver expression.
        if syntax.IsNullConditional {
            return BindNullConditionalAccessExpression(syntax)
        }
        // ADR-0225 D3 (#6452): a leading-dot member access can follow a qualified type or namespace
        // receiver that ends at the last source token before the cut.
        let pushed = Diagnostics.PushStandaloneTypeReceiverContinuationIf(
            CanContinueAsMemberAccessTypeOrNamespaceReceiver(syntax)
        )
        try {
            return BindAccessorExpressionCore(syntax)
        } finally {
            Diagnostics.PopStandaloneTypeReceiverContinuationIf(pushed)
        }
    }

    /// Binds an accessor chain by trying each of its readings in order.
    /// @param syntax The accessor expression to bind.
    /// @param importFailed Whether an imported constructor has already rejected the call, so that it is not tried again.
    /// @returns The bound expression.
    private func BindAccessorExpressionCore(
        syntax AccessorExpressionSyntax,
        importFailed bool = false
    ) BoundExpression {
        var missingQualifiedType SyntaxToken? = nil
        var invalidQualifiedGenericType SyntaxToken? = nil
        var invalidQualifiedGenericExpectedArity = 0
        var invalidQualifiedGenericActualArity = 0
        var invalidQualifiedGenericArgsLocation TextLocation? = nil
        var invalidQualifiedGenericSegment ExpressionSyntax? = nil
        var invalidQualifiedGenericMember ExpressionSyntax? = nil
        var invalidQualifiedTypeArgument ExpressionSyntax? = nil
        var resolvedPrefix string? = nil
        var resolvedPrefixIsPackage = false
        var qualifiedClrFailureHandled = false
        // A same-compilation SOURCE type constructed/referenced through a
        // package-qualified name — `Oahu.Decrypt.Mp4Operation(...)`,
        // `Oahu.Decrypt.Mp4Operation[TResult](...)`. Source types take
        // precedence over imported CLR types carrying the same qualified name
        // (#3907, #4683), so resolve exact package-qualified source identity
        // before the CLR reflection paths below.
        if TryBindQualifiedSourceTypeConstruction(syntax, out var qualifiedSourceCtor) {
            return qualifiedSourceCtor
        }
        // Issue #293: a fully-qualified imported-type constructor
        // (`System.Text.StringBuilder()`, `System.Collections.Generic.List[int]()`)
        // parses as an accessor chain whose terminal segment is the call, so it
        // never reaches the simple-name constructor path in BindCallExpression.
        // Resolve it the same way here so construction works identically whether
        // written as a simple name or a fully-qualified path, at top level and
        // inside function/method bodies alike.
        if !importFailed && TryBindQualifiedClrConstructorCall(syntax, out var qualifiedCtorCall) {
            return qualifiedCtorCall
        }
        // Issue #2258: a fully-qualified imported-type object-initializer
        // literal (`System.Text.Json.JsonWriterOptions{ Indented: true }`)
        // parses as an accessor chain whose terminal segment is the struct
        // literal, so it never reaches the simple-name literal path below.
        if TryBindQualifiedClrStructLiteral(syntax, out var qualifiedClrLiteral) {
            return qualifiedClrLiteral
        }
        // Resolve an exact CLR namespace/type path before the flat source-type
        // fallback below can select an unrelated same-simple-name source type.
        if !syntax.IsNullConditional &&
            !QualifiedAccessStartsWithValue(syntax) &&
            syntax.LeftPart is NameExpressionSyntax qualifiedClrRoot &&
            !(syntax.RightPart is NameExpressionSyntax) {
            var qualifiedClrMember = syntax.RightPart
            if TryBindFullyQualifiedClrStaticAccess(
                qualifiedClrRoot,
                &qualifiedClrMember,
                out var qualifiedClrType,
                out missingQualifiedType,
                out resolvedPrefix,
                out resolvedPrefixIsPackage,
                out qualifiedClrFailureHandled,
                out invalidQualifiedGenericType,
                out invalidQualifiedGenericExpectedArity,
                out invalidQualifiedGenericActualArity,
                out invalidQualifiedGenericArgsLocation,
                out invalidQualifiedGenericSegment,
                out invalidQualifiedGenericMember,
                out invalidQualifiedTypeArgument
            ) {
                return BindAccessorStep(nil, qualifiedClrType, qualifiedClrMember)
            }
        }
        // Issue #1069: a nested user type referenced by a qualified name from
        // outside its enclosing type (`Outer.Entry(...)`, `Outer.Inner().M()`).
        // Keep the enclosing receiver when binding nested construction/member
        // access, just as for a constructed generic receiver below. Simple-name
        // rebinding would lose the owner or select a top-level homonym. This
        // only fires when the next segment names a nested type; a bare terminal
        // name remains a type receiver handled below.
        if syntax.LeftPart is NameExpressionSyntax enclosingNameSyntax &&
            !(syntax.RightPart is NameExpressionSyntax) &&
            !($scope.TryLookupSymbol(enclosingNameSyntax.IdentifierToken.ValueText) is VariableSymbol) &&
            TryLookupSourceTypeWithImportPrecedence(
                enclosingNameSyntax.IdentifierToken.ValueText,
                preferredArity: -1,
                enclosingNameSyntax,
                out var enclosingAliasType
            ) &&
            IsUserAggregateType(enclosingAliasType) &&
            TryGetHeadIdentifier(syntax.RightPart, out var headIdentifier) {
            // Qualified source construction uses the same receiver-aware path
            // whether the enclosing type is generic or nongeneric (#4803).
            if enclosingAliasType is StructSymbol enclosingStruct && IsNestedTypeOf(headIdentifier, enclosingStruct) {
                return BindUserTypeStaticAccessorStep(enclosingStruct, syntax.RightPart, syntax.LeftPart)
            }
            if enclosingAliasType is InterfaceSymbol enclosingInterface &&
                IsNestedTypeOf(headIdentifier, enclosingInterface) {
                return BindInterfaceStaticAccessorStep(enclosingInterface, syntax.RightPart, syntax.LeftPart)
            }
            // No collision (the nested type still holds its simple key): peel off
            // the redundant enclosing-type qualifier and bind the remainder by
            // simple name. This mirrors how the enclosing type's own members
            // reference a sibling nested type.
            if IsNestedTypeOf(headIdentifier, enclosingAliasType) {
                return BindExpression(syntax.RightPart)
            }
            // Issue #2203: a type whose simple name equals the last segment of
            // its own containing package (e.g. `class Tokens` in `package
            // Oahu.Cli.Tui.Tokens`) is referenced from outside that package as
            // `Tokens.Tokens.Member` — mirroring the C# idiom where a nested
            // namespace is visible unqualified from a sibling namespace under a
            // shared ancestor, which cs2gs translates literally since G# has no
            // equivalent namespace-visibility rule. The leading "Tokens" plays
            // the namespace's role and is redundant (G# resolves the trailing
            // "Tokens" type by simple name from its flat, cross-package type
            // scope regardless), so peel it off the same way as the
            // nested-type case above whenever the qualifier names the type's own
            // simple name AND that name is also the tail of its package.
            if headIdentifier == enclosingNameSyntax.IdentifierToken.ValueText &&
                GetSymbolPackageName(enclosingAliasType) is string ownPackageName &&
                (
                    ownPackageName == headIdentifier ||
                        ownPackageName.EndsWith("." + headIdentifier, StringComparison.Ordinal)
                ) {
                return BindExpression(syntax.RightPart)
            }
        }
        // Determine what the left side of the accessor is: either an imported
        // class (for static member access) or a value-producing expression (for
        // instance member access). Then apply the right side, which may itself
        // be a chain of accessors (e.g. Guid.NewGuid().ToString()).
        let leftPart = syntax.LeftPart
        var rightPart = syntax.RightPart
        let leftName NameExpressionSyntax? = leftPart as NameExpressionSyntax
        var receiver BoundExpression? = nil
        var classSymbol ImportedClassSymbol? = nil
        var enumSymbol EnumSymbol? = nil
        var userStructSymbol StructSymbol? = nil
        var userInterfaceSymbol InterfaceSymbol? = nil
        if leftName == nil {
            let genericTypeIndex IndexExpressionSyntax? = leftPart as IndexExpressionSyntax
            if genericTypeIndex != nil && !genericTypeIndex.IsNullConditional {
                if TryResolveConstructedGenericTypeReceiver(
                    genericTypeIndex,
                    out var indexedStruct,
                    out var indexedInterface,
                    out var indexedImported,
                    out var indexedFailureHandled
                ) {
                    return BindConstructedGenericTypeAccessorStep(
                        indexedStruct,
                        indexedInterface,
                        indexedImported,
                        rightPart,
                        leftPart
                    )
                }
                // Issue #4051: THIS is the site the cascade came from — not the
                // `else if` chain further down. When the resolver fails the
                // whole method falls through to `receiver =
                // BindExpression(leftPart)` a few lines below, which binds
                // `Nullable[string]` as an ordinary INDEX expression and looks
                // up `Nullable` and `string` as values — two `GS0125 Variable
                // 'X' doesn't exist` beside the accurate GS0152, one of them
                // naming a predefined type keyword. The construction already
                // explained why it is invalid; stop here.
                if indexedFailureHandled {
                    return BindFailedReceiverAccessRecovery(syntax, rightPart)
                }
            }
            let genericTypeName GenericNameExpressionSyntax? = leftPart as GenericNameExpressionSyntax
            if genericTypeName != nil {
                if TryResolveConstructedGenericTypeReceiver(
                    genericTypeName,
                    out var namedStruct,
                    out var namedInterface,
                    out var namedImported,
                    out var namedFailureHandled
                ) {
                    return BindConstructedGenericTypeAccessorStep(
                        namedStruct,
                        namedInterface,
                        namedImported,
                        rightPart,
                        leftPart
                    )
                }
                // Issue #4051: the generic-NAME shape of the same fall-through.
                // `Handler[string?].Describe()` added `GS0124 Expression must
                // have a value` and `GS0159 Cannot find function Describe`.
                if namedFailureHandled {
                    return BindFailedReceiverAccessRecovery(syntax, rightPart)
                }
            }
        }
        if leftName == nil {
            receiver = BindExpression(leftPart)
        }
        if leftName != nil {
            let name = leftName.IdentifierToken.ValueText
            let variableHit VariableSymbol? = $scope.TryLookupSymbol(name) as VariableSymbol
            // Issue #1104: `base.Prop` — a non-virtual read of the nearest base
            // class implementation of property `Prop`, mirroring C# `base.Prop`.
            // `base` is a contextual keyword: only intercepted when it is not a
            // real value in scope (so a hypothetical local named `base` still
            // wins).
            if IsContextualBaseKeyword(leftName) && rightPart is NameExpressionSyntax basePropName {
                return BindBaseClassPropertyRead(
                    basePropName,
                    leftName.Location,
                    explicitBaseType: nil,
                    selectorLocation: leftName.Location
                )
            }
            // Issue #1147 (Facet A — "Color Color" + unified overload
            // resolution): when the receiver name binds to BOTH an in-scope
            // value AND a same-named user struct/class, and the right-hand side
            // is a CALL to a method declared as BOTH an instance and a static
            // (`shared`) overload, neither the value nor the type interpretation
            // is correct on its own. Resolve the call against the COMBINED
            // instance + static overload set (C# §12.8.7.1) and route by the
            // selected method's IsStatic: an instance overload binds the VALUE
            // as the receiver; a static overload binds against the TYPE. This is
            // strictly scoped to the both-buckets-non-empty case, so a
            // static-only member name still falls through to the #687 type path
            // below and an instance-only name still falls through to the
            // value/instance path — both unchanged.
            if variableHit != nil &&
                rightPart is CallExpressionSyntax colorColorCall &&
                TryResolveColorColorType(name, leftName, out _, out var unifiedColorStruct, out _, out _) &&
                unifiedColorStruct != nil &&
                TryBindColorColorUnifiedCall(unifiedColorStruct, leftName, colorColorCall, out var unifiedColorResult) {
                return unifiedColorResult
            }
            // Issue #687 (Option A — C#-style "color color"): when an identifier
            // resolves to both a value (field/local/parameter) AND a same-named
            // type in scope, prefer the type interpretation if the right-hand
            // side of the accessor is a static member of that type. Fall through
            // to the value interpretation otherwise so instance access continues
            // to bind as today (`field.InstanceMethod()`).
            if variableHit != nil &&
                TryResolveColorColorType(
                    name,
                    leftName,
                    out var colorClassSymbol,
                    out var colorStructSymbol,
                    out var colorInterfaceSymbol,
                    out var colorEnumSymbol
                ) &&
                RightPartLooksLikeStaticMember(
                    colorClassSymbol,
                    colorStructSymbol,
                    colorInterfaceSymbol,
                    colorEnumSymbol,
                    rightPart
                ) {
                if colorClassSymbol != nil {
                    classSymbol = colorClassSymbol
                } else if colorStructSymbol != nil {
                    userStructSymbol = colorStructSymbol
                } else if colorInterfaceSymbol != nil {
                    userInterfaceSymbol = colorInterfaceSymbol
                } else {
                    enumSymbol = colorEnumSymbol
                }
            } else if variableHit is VariableSymbol variable {
                if variable is ImplicitFieldVariableSymbol implicitField {
                    // Bare field name inside a method: rebind as `this.field`
                    // so chained access (`Field.Sub`) emits a load of the
                    // backing field through the `this` receiver.
                    // Issue #186 / #175: implicit field as accessor receiver
                    // fires GS0204 if the field carries `@Obsolete`.
                    reportObsoleteUseIfApplicable(
                        leftName.IdentifierToken.Location,
                        implicitField.Field,
                        "${implicitField.StructType.Name}.${implicitField.Field.Name}"
                    )
                    // Issue #208: apply any [MemberNotNull] narrowing so that
                    // chained access like `_name.Length` after a [MemberNotNull]
                    // call is accepted without a nil-guard.
                    let makeNarrowedField(TypeSymbol) -> BoundExpression = (
                        narrowedType TypeSymbol
                    ) -> BoundFieldAccessExpression(
                        leftName,
                        BoundVariableExpression(nil, implicitField.Receiver),
                        implicitField.StructType,
                        implicitField.Field,
                        narrowedType
                    )
                    receiver = BuildNarrowedRead(
                        BoundFieldAccessExpression(
                            leftName,
                            BoundVariableExpression(nil, implicitField.Receiver),
                            implicitField.StructType,
                            implicitField.Field
                        ),
                        implicitField.Field.Type,
                        TryGetNarrowedType(implicitField, leftName.Location),
                        makeNarrowedField
                    )
                } else if variable is ImplicitStaticFieldVariableSymbol implicitStaticField {
                    // Issue #261: bare static field name as accessor receiver
                    // inside a shared method body.
                    reportObsoleteUseIfApplicable(
                        leftName.IdentifierToken.Location,
                        implicitStaticField.Field,
                        "${implicitStaticField.OwnerName}.${implicitStaticField.Field.Name}"
                    )
                    // Issue #1030: an interface-owned static field carries its
                    // owning interface (self-instantiation for a generic
                    // interface) so emit/interpreter resolve it correctly.
                    receiver = if implicitStaticField.InterfaceType != nil {
                        BoundFieldAccessExpression(nil, implicitStaticField.Field, implicitStaticField.InterfaceType)
                    } else {
                        BoundFieldAccessExpression(
                            nil,
                            receiver: nil,
                            implicitStaticField.StructType,
                            implicitStaticField.Field
                        )
                    }
                } else if variable is ImplicitStaticPropertyVariableSymbol implicitStaticProp {
                    // ADR-0053: bare static property name as accessor receiver
                    // (e.g., `StaticProp.Sub` inside a method body of the
                    // enclosing type).
                    reportObsoleteUseIfApplicable(
                        leftName.IdentifierToken.Location,
                        implicitStaticProp.Property,
                        "${implicitStaticProp.StructType.Name}.${implicitStaticProp.Property.Name}"
                    )
                    if !implicitStaticProp.Property.HasGetter {
                        Diagnostics.ReportCannotAssign(
                            leftName.IdentifierToken.Location,
                            implicitStaticProp.Property.Name
                        )
                        return BoundErrorExpression(nil)
                    }
                    receiver = BoundPropertyAccessExpression(
                        nil,
                        receiver: nil,
                        implicitStaticProp.StructType,
                        implicitStaticProp.Property
                    )
                } else if variable is ImplicitPropertyVariableSymbol implicitProp {
                    // Issue #1339: a bare instance-property name used as the
                    // receiver of a member access (`Prop.Member`, e.g.
                    // `Entries.Values`/`Items.Count`) must rebind as
                    // `this.Prop` so the getter call is emitted before the
                    // member access. Without this the property falls through to
                    // the bare-variable case below and emits as a load of a
                    // non-existent local slot named after the property (GS9998).
                    // Mirrors the static-property arm above and the standalone
                    // bare-name path in BindNameExpression.
                    reportObsoleteUseIfApplicable(
                        leftName.IdentifierToken.Location,
                        implicitProp.Property,
                        "${implicitProp.StructType.Name}.${implicitProp.Property.Name}"
                    )
                    if !implicitProp.Property.HasGetter {
                        Diagnostics.ReportCannotAssign(leftName.IdentifierToken.Location, implicitProp.Property.Name)
                        return BoundErrorExpression(nil)
                    }
                    receiver = BoundPropertyAccessExpression(
                        nil,
                        BoundVariableExpression(nil, implicitProp.Receiver),
                        implicitProp.StructType,
                        implicitProp.Property
                    )
                } else if TryRejectNonHoistedGlobalAccess(variable, leftName.IdentifierToken.Location) {
                    return BoundErrorExpression(nil)
                } else {
                    // Preserve the name anchor when this fast path bypasses
                    // BindExpression, so semantic lookup sees the selected local.
                    let makeNarrowedVariable(TypeSymbol) -> BoundExpression = (
                        narrowedType TypeSymbol
                    ) -> BoundVariableExpression(leftName, variable, narrowedType)
                    receiver = BuildNarrowedRead(
                        BoundVariableExpression(leftName, variable),
                        variable.Type,
                        TryGetNarrowedType(variable, leftName.Location),
                        makeNarrowedVariable
                    )
                }
                // Issues #4287 and #4310: a bare member name rebinds as
                // `this.member` (or `Type.member`) above, and so does the nil
                // test that guards it:
                // `memo != nil` binds `memo` as a field access, and ADR-0069
                // records that narrowing under the member's AccessPath, not under
                // the implicit VariableSymbol the branches above look up. So
                // `this.memo.TryGetValue(…)` was narrowed after the guard while
                // `memo.TryGetValue(…)` was not. Consult the path too, the same way
                // an explicit `this.memo` receiver does. This returns the read
                // unchanged when it already carries a narrowing.
                if variable is ImplicitFieldVariableSymbol ||
                    variable is ImplicitStaticFieldVariableSymbol ||
                    variable is ImplicitPropertyVariableSymbol ||
                    variable is ImplicitStaticPropertyVariableSymbol {
                    receiver!!.AnchorSyntax(leftName)
                    receiver = ApplyMemberNarrowing(receiver!!)
                }
            } else if TryBindInheritedClrInstanceMemberByBareName(name, out var inheritedClrHead) {
                // Issue #2809: an unqualified accessor chain whose head is an
                // inherited CLR property/field (`Clients.All()`) must bind as
                // `this.Clients.All()`. Preserve #687's type/value collision
                // rule: a same-named type still wins when the right side is one
                // of its static members (`Path.Combine(...)`).
                if TryResolveColorColorType(
                    name,
                    leftName,
                    out var inheritedColorClass,
                    out var inheritedColorStruct,
                    out var inheritedColorInterface,
                    out var inheritedColorEnum
                ) &&
                    RightPartLooksLikeStaticMember(
                        inheritedColorClass,
                        inheritedColorStruct,
                        inheritedColorInterface,
                        inheritedColorEnum,
                        rightPart
                    ) {
                    classSymbol = inheritedColorClass
                    userStructSymbol = inheritedColorStruct
                    userInterfaceSymbol = inheritedColorInterface
                    enumSymbol = inheritedColorEnum
                } else {
                    inheritedClrHead?.AnchorSyntax(leftName)
                    return BindAccessorStep(inheritedClrHead, nil, rightPart, leftName)
                }
            } else if TryResolveInterfaceInstancePropertyByBareName(name, out _, out _) &&
                !(
                    TryResolveColorColorType(
                        name,
                        leftName,
                        out var dimColorClass,
                        out var dimColorStruct,
                        out var dimColorInterface,
                        out var dimColorEnum
                    ) &&
                        RightPartLooksLikeStaticMember(
                            dimColorClass,
                            dimColorStruct,
                            dimColorInterface,
                            dimColorEnum,
                            rightPart
                        )
                ) {
                // Issue #3840: an unqualified accessor chain inside a DEFAULT
                // INTERFACE METHOD body whose head names the enclosing
                // interface's own property (`Count.ToString()`) binds as
                // `this.Count.ToString()`. Mirrors the inherited-CLR arm above,
                // including #687's type/value collision rule (a same-named type
                // wins on the static-member shape, by falling through to the
                // source-type arms below).
                return if TryBindInterfaceInstancePropertyByBareName(leftName, out var dimHead) {
                    BindAccessorStep(dimHead, nil, rightPart, leftName)
                } else {
                    cast[BoundExpression](BoundErrorExpression(nil))
                }
            } else if SubmissionBinding.TryBindStaticMember(this, leftName, out var submissionHead) &&
                !(submissionHead is BoundErrorExpression) {
                // ADR-0156 Phase 2: an accessor chain whose head names a
                // top-level global (or function) of a prior interactive
                // submission — e.g. `p.Sum()` where `p` was declared in an
                // earlier cell — binds the head as the submission's static
                // field read and continues the chain on that value.
                submissionHead?.AnchorSyntax(leftName)
                return BindAccessorStep(submissionHead, nil, rightPart, leftName)
            } else if binderCtx.TryLookupSourceType(
                $scope,
                name,
                preferredArity: 0,
                getCurrentFunction(),
                out var typeAlias,
                out _
            ) {
                if TryResolveImportedTypeOverride(
                    name,
                    typeAlias,
                    requestedArity: 0,
                    leftName,
                    out var importedStaticCandidate
                ) {
                    classSymbol = importedStaticCandidate
                } else if typeAlias is EnumSymbol foundEnum {
                    enumSymbol = CloseNestedEnumOverCurrentTypeParameters(foundEnum)
                } else if typeAlias is StructSymbol foundStruct {
                    userStructSymbol = foundStruct
                } else if typeAlias is InterfaceSymbol foundInterface {
                    // ADR-0089 / issue #1030: `IName.StaticField` — qualified
                    // access to an interface static field (storage or const).
                    userInterfaceSymbol = foundInterface
                } else {
                    Diagnostics.ReportUnableToFindType(leftName.Location, name)
                    return BoundErrorExpression(nil)
                }
            } else if $scope.TryLookupImport(name, out var matchedImport) &&
                TryBindImportAccessor(matchedImport, &rightPart, out var typeFromImport) {
                classSymbol = typeFromImport
            } else if $scope.TryLookupImport(name, out var matchedTypeAliasImport) &&
                matchedTypeAliasImport.IsAlias &&
                lookupType(name) is TypeSymbol aliasedType {
                // Issue #2273: `import R = Namespace.Type` where the aliased
                // target is a same-compilation SOURCE type (a class/struct,
                // enum, or interface declared elsewhere in this compilation —
                // e.g. the conventional resx `import R = ...Properties.Resources`
                // pattern) rather than a CLR type. `TryBindImportAccessor` above
                // only resolves CLR alias targets via the reference resolver, so
                // a source-type alias falls through to here; `lookupType` (bound
                // to `Binder.LookupType`) now also resolves an alias's target
                // through the same import, so it recovers the aliased type
                // symbol directly.
                if aliasedType is EnumSymbol foundAliasEnum {
                    enumSymbol = CloseNestedEnumOverCurrentTypeParameters(foundAliasEnum)
                } else if aliasedType is StructSymbol foundAliasStruct {
                    userStructSymbol = foundAliasStruct
                } else if aliasedType is InterfaceSymbol foundAliasInterface {
                    userInterfaceSymbol = foundAliasInterface
                } else if MemberLookupHandleQueries.TryGetReflectionType(
                    aliasedType,
                    $scope.References,
                    out var aliasedClr,
                    allowSymbolicErasure: true
                ) {
                    classSymbol = $scope.CreateImportedClassSymbol(aliasedClr, leftName)
                } else {
                    Diagnostics.ReportUnableToFindType(leftName.Location, name)
                    return BoundErrorExpression(nil)
                }
            } else if $scope.TryLookupImportedClass(name, leftName, out var importedClass, out var ambiguity) {
                // Issue #3734: the receiver still binds first-import-wins, but
                // the choice came from import order, not from the source.
                if ambiguity != nil {
                    Diagnostics.ReportAmbiguousImportedTypeReference(leftName.Location, name, ambiguity)
                }
                classSymbol = importedClass
            } else if binderCtx.CurrentTypeParameters != nil &&
                binderCtx.CurrentTypeParameters!!.TryGetValue(name, out var tpSym) {
                // ADR-0089 / issue #755: `T.Member(args)` where `T` is a
                // generic type parameter with an interface constraint
                // dispatches to a static-virtual interface member. We
                // delegate to a helper that resolves the rightPart against
                // the constraint interface's static-virtual table.
                return BindTypeParameterStaticAccessorStep(tpSym, leftName, rightPart)
            } else if leftName.IdentifierToken.Text == "bytestring" &&
                binderCtx.CanUseIntrinsicAlias(
                    $scope,
                    leftName.IdentifierToken,
                    getCurrentFunction(),
                    expression: true
                ) {
                if !ByteStringTypes.TryResolveDefinition($scope.References!!, out var byteStringType) {
                    Diagnostics.ReportByteStringRuntime(leftName.Location)
                    return BoundErrorExpression(syntax)
                }
                classSymbol = $scope.CreateImportedClassSymbol(byteStringType, leftName)
            } else if TryResolvePredefinedTypeReceiver(name, leftName, out var predefinedClass) {
                // Issue #919: a lowercase predefined primitive type alias used as
                // the receiver of a static member access (e.g. `string.Empty`,
                // `int32.MaxValue`). The earlier import/alias lookups only match
                // the capitalized CLR name (`String`, `Int32`); the keyword form
                // is resolved here to the same underlying CLR type so static
                // member access binds identically to the capitalized form.
                classSymbol = predefinedClass
            } else if !(rightPart is NameExpressionSyntax) &&
                TryBindFullyQualifiedClrStaticAccess(leftName, &rightPart, out var fullyQualifiedClrClass) {
                // Issue #2258: a fully-qualified CLR type reference whose leading
                // segment is not a registered import — e.g.
                // `Microsoft.Extensions.Logging.LogLevel.Warning`. cs2gs emits the
                // full namespace path; walk it to the referenced CLR type and bind
                // the trailing member as a static access. Gated on the right part
                // being a further chain (not a bare terminal name) so a genuine
                // undefined single-segment name still reports GS0157 below.
                classSymbol = fullyQualifiedClrClass
            } else if binderCtx.PatternVariableNames.Contains(name) {
                // ADR-0166: `t.Member` where `t` is a pattern variable read
                // outside the region its match dominates — a definite-
                // assignment error, not a missing type.
                Diagnostics.ReportPatternVariableNotDefinitelyAssigned(leftName.Location, name)
                return BoundErrorExpression(nil)
            } else {
                if qualifiedClrFailureHandled {
                    return BoundErrorExpression(syntax)
                }
                if invalidQualifiedTypeArgument != nil {
                    let invalidArgumentLocation = invalidQualifiedTypeArgument.Location
                    Diagnostics.ReportUnableToFindType(
                        invalidArgumentLocation,
                        invalidArgumentLocation.Text?.ToString(invalidArgumentLocation.Span) ?? string.Empty
                    )
                    return BoundErrorExpression(syntax)
                }
                if invalidQualifiedGenericType != nil {
                    if invalidQualifiedGenericSegment != nil {
                        BindTypeArgumentsForRejectionRecovery(invalidQualifiedGenericSegment)
                    }
                    if invalidQualifiedGenericExpectedArity > 0 {
                        Diagnostics.ReportWrongTypeArgumentCount(
                            invalidQualifiedGenericArgsLocation ?? invalidQualifiedGenericType.Location,
                            invalidQualifiedGenericType.ValueText,
                            invalidQualifiedGenericExpectedArity,
                            invalidQualifiedGenericActualArity
                        )
                    } else {
                        Diagnostics.ReportTypeNotGeneric(
                            invalidQualifiedGenericType.Location,
                            invalidQualifiedGenericType.ValueText
                        )
                    }
                    return if invalidQualifiedGenericMember != nil {
                        BindFailedReceiverAccessRecovery(syntax, invalidQualifiedGenericMember)
                    } else {
                        BoundErrorExpression(syntax)
                    }
                }
                if missingQualifiedType != nil && resolvedPrefix != nil {
                    // Issue #3842: report the deepest verified namespace/package
                    // boundary after every existing receiver path has failed.
                    Diagnostics.ReportUnableToFindQualifiedType(
                        missingQualifiedType.Location,
                        missingQualifiedType.ValueText,
                        resolvedPrefix,
                        resolvedPrefixIsPackage
                    )
                    return BoundErrorExpression(syntax)
                }
                Diagnostics.ReportUnableToFindType(leftName.Location, name)
                return BoundErrorExpression(nil)
            }
        } else if leftPart is IndexExpressionSyntax genericTypeIndex &&
            !genericTypeIndex.IsNullConditional &&
            TryResolveConstructedGenericTypeReceiver(
                genericTypeIndex,
                out var constructedStruct,
                out var constructedInterface,
                out var constructedImported
            ) {
            // Issue #1209 (extends ADR-0089 / issue #1030): a generic-type
            // reference with explicit type arguments used in expression /
            // member-access receiver position — `Box[int32].Default`,
            // `ArrayPool[uint8].Shared`, `Comparer[int32].Default`. The parser
            // shapes `Name[Arg]` as an index expression; when `Name` is NOT a
            // value but IS a generic type definition of matching arity (user
            // class/struct, user interface, or imported CLR generic), bind the
            // whole `Name[Arg]` as the constructed generic *type* receiver
            // rather than as element access. The closed construction is carried
            // so static-member access (and static method calls) resolve against
            // the construction.
            if constructedInterface != nil {
                userInterfaceSymbol = constructedInterface
            } else if constructedStruct != nil {
                userStructSymbol = constructedStruct
            } else {
                if constructedImported == nil {
                    return BoundErrorExpression(nil)
                }
                classSymbol = constructedImported
            }
        } else if leftPart is GenericNameExpressionSyntax genericTypeName &&
            TryResolveConstructedGenericTypeReceiver(
                genericTypeName,
                out var genericConstructedStruct,
                out var genericConstructedInterface,
                out var genericConstructedImported
            ) {
            // Issue #1323: a constructed generic *type* reference used as a
            // member-access receiver where the type argument is unambiguously a
            // type (`Box[int32?].Make(5)`, `Box[[]int32].Make(5)`,
            // `Box[List[int32]].Make(5)`, `Pair[int, string].Default`). The
            // parser emits a GenericNameExpression here (the bracket contents
            // cannot be reshaped from an index expression), so bind the closed
            // construction directly as the static-access receiver.
            if genericConstructedInterface != nil {
                userInterfaceSymbol = genericConstructedInterface
            } else if genericConstructedStruct != nil {
                userStructSymbol = genericConstructedStruct
            } else {
                if genericConstructedImported == nil {
                    return BoundErrorExpression(nil)
                }
                classSymbol = genericConstructedImported
            }
        } else if leftPart is AccessorExpressionSyntax qualifiedNestedType &&
            !qualifiedNestedType.IsNullConditional &&
            (
                TryResolveQualifiedUserNestedType(
                    qualifiedNestedType,
                    out var qualifiedNestedSymbol,
                    out var qualifiedNestedFailureHandled
                ) ||
                    qualifiedNestedFailureHandled
            ) {
            if qualifiedNestedFailureHandled {
                return BoundErrorExpression(nil)
            }
            // Issue #1069: a qualified nested *type* used as the receiver of a
            // further member access, e.g. `Outer.Color.Red` (the `Outer.Color`
            // sub-chain names the nested enum) or `Outer.Inner.StaticMember`.
            switch qualifiedNestedSymbol {
                case qualifiedEnum is EnumSymbol {
                    enumSymbol = qualifiedEnum
                }
                case qualifiedStruct is StructSymbol {
                    userStructSymbol = qualifiedStruct
                }
                case qualifiedInterface is InterfaceSymbol {
                    userInterfaceSymbol = qualifiedInterface
                }
                default {
                    receiver = BindExpression(leftPart)
                }
            }
        } else if leftPart is AccessorExpressionSyntax inheritedImportedNestedType &&
            !inheritedImportedNestedType.IsNullConditional &&
            (
                TryResolveInheritedImportedNestedType(
                    inheritedImportedNestedType,
                    out var inheritedImportedNestedSymbol,
                    out var inheritedNestedFailureHandled
                ) ||
                    inheritedNestedFailureHandled
            ) {
            if inheritedNestedFailureHandled {
                return BoundErrorExpression(syntax)
            }
            classSymbol = inheritedImportedNestedSymbol
        } else if leftPart is IndexExpressionSyntax nestedTypeIndex &&
            !nestedTypeIndex.IsNullConditional &&
            (
                TryResolveUserNestedTypeExpression(
                    nestedTypeIndex,
                    out var nestedTypeIndexSymbol,
                    out var nestedIndexFailureHandled
                ) ||
                    nestedIndexFailureHandled
            ) {
            if nestedIndexFailureHandled {
                return BoundErrorExpression(nil)
            }
            // Issue #1537: a per-segment generic nested-type chain whose deepest
            // segment carries a SINGLE type argument parses as an index over the
            // preceding accessor (`Outer[int32].Middle[string]` is
            // `((Outer[int32]).Middle)[string]`), so it never reaches the
            // NAME-target index branch above. Resolve it as the constructed
            // nested type receiver (`Outer`1+Middle`2<int32, string>`) so the
            // trailing member access / composite literal binds against a type
            // whose members substitute every enclosing level.
            switch nestedTypeIndexSymbol {
                case nestedIndexEnum is EnumSymbol {
                    enumSymbol = nestedIndexEnum
                }
                case nestedIndexStruct is StructSymbol {
                    userStructSymbol = nestedIndexStruct
                }
                case nestedIndexInterface is InterfaceSymbol {
                    userInterfaceSymbol = nestedIndexInterface
                }
                default {
                    receiver = BindExpression(leftPart)
                }
            }
        }
        if enumSymbol != nil {
            return BindEnumAccessorStep(enumSymbol, rightPart, leftPart)
        }
        if userStructSymbol != nil {
            return BindUserTypeStaticAccessorStep(userStructSymbol, rightPart, leftPart)
        }
        if userInterfaceSymbol != nil {
            return BindInterfaceStaticAccessorStep(userInterfaceSymbol, rightPart, leftPart)
        }
        return BindAccessorStep(receiver, classSymbol, rightPart, leftPart)
    }

    private func BindConstructedGenericTypeAccessorStep(
        constructedStruct StructSymbol?,
        constructedInterface InterfaceSymbol?,
        constructedImported ImportedClassSymbol?,
        rightPart ExpressionSyntax,
        leftPart ExpressionSyntax
    ) BoundExpression {
        if constructedInterface != nil {
            return BindInterfaceStaticAccessorStep(constructedInterface, rightPart, leftPart)
        }
        if constructedStruct != nil {
            return BindUserTypeStaticAccessorStep(constructedStruct, rightPart, leftPart)
        }
        if constructedImported != nil {
            return BindAccessorStep(nil, constructedImported, rightPart, leftPart)
        }
        return BoundErrorExpression(nil)
    }

    private func TryResolveInheritedImportedNestedType(
        syntax AccessorExpressionSyntax,
        @NotNullWhen(true) out nestedClassSymbol ImportedClassSymbol?,
        out failureHandled bool
    ) bool {
        nestedClassSymbol = nil
        failureHandled = false
        var sourceType StructSymbol? = nil
        if syntax.LeftPart is NameExpressionSyntax sourceName &&
            TryLookupSourceTypeWithImportPrecedence(
                sourceName.IdentifierToken.ValueText,
                preferredArity: -1,
                sourceName,
                out var sourceAlias
            ) &&
            sourceAlias is StructSymbol namedSourceType {
            sourceType = namedSourceType
        } else if syntax.LeftPart is IndexExpressionSyntax constructedSource &&
            TryResolveConstructedGenericTypeReceiver(constructedSource, out var constructedStruct, out _, out _) {
            sourceType = constructedStruct
        } else if syntax.LeftPart is GenericNameExpressionSyntax genericSource &&
            TryResolveConstructedGenericTypeReceiver(genericSource, out var genericStruct, out _, out _) {
            sourceType = genericStruct
        }
        let importedBaseType = if sourceType == nil {
            default(TypeSymbol?)
        } else {
            TypeMemberModel.GetNearestImportedBase(sourceType)
        }
        if !MemberLookupHandleQueries.TryGetReflectionType(
            importedBaseType,
            $scope.References,
            out var importedBase,
            allowSymbolicErasure: true
        ) {
            return false
        }
        let importedBaseSymbol = CreateInheritedImportedClassSymbol(importedBaseType!!, syntax.LeftPart)
        if !TryResolveNestedTypeFromAccessorLeft(
            importedBaseSymbol,
            syntax.RightPart,
            out nestedClassSymbol,
            out failureHandled
        ) {
            return false
        }
        nestedClassSymbol = CloseImportedNestedType(
            importedBase,
            nestedClassSymbol!!,
            syntax.RightPart,
            importedBaseSymbol.SymbolicReceiver,
            importedBaseSymbol.ConstructedReceiver
        )
        return true
    }

    private func CreateInheritedImportedClassSymbol(
        importedType TypeSymbol,
        syntax ExpressionSyntax
    ) ImportedClassSymbol -> $scope
        .CreateImportedClassSymbol(
            Invariant.Required(
                MemberLookupHandleQueries.GetReflectionTypeOrNull(
                    importedType,
                    $scope.References,
                    allowSymbolicErasure: true
                ),
                "an imported base has a CLR type",
                expression: "importedType"
            ),
            syntax,
            constructedReceiver: MemberLookup.GetProjectionReceiverImportedType(importedType)
        )

    private func CloseImportedNestedType(
        constructedOuter Type,
        nested ImportedClassSymbol,
        syntax ExpressionSyntax,
        symbolicOuter ImportedTypeSymbol?,
        constructedOuterSymbol ImportedTypeSymbol?
    ) ImportedClassSymbol {
        let nestedType = nested.ClassType
        if !constructedOuter.IsConstructedGenericType || !nestedType.ContainsGenericParameters {
            return nested
        }
        let outerArguments = constructedOuter.GetGenericArguments()
        if nestedType.GetGenericArguments().Length != outerArguments.Length {
            return nested
        }
        try {
            let closedType = nestedType.MakeGenericType(outerArguments)
            var symbolicNested ImportedTypeSymbol? = nil
            if symbolicOuter != nil && symbolicOuter.TypeArguments.Length == nestedType.GetGenericArguments().Length {
                symbolicNested = ImportedTypeSymbol.GetConstructed(closedType, nestedType, symbolicOuter.TypeArguments)
            }
            let constructedNested = if constructedOuterSymbol != nil &&
                constructedOuterSymbol.TypeArguments.Length == nestedType.GetGenericArguments().Length {
                ImportedTypeSymbol.GetConstructed(closedType, nestedType, constructedOuterSymbol.TypeArguments)
            } else {
                symbolicNested
            }
            return $scope.CreateImportedClassSymbol(closedType, syntax, symbolicNested, constructedNested)
        } catch (ArgumentException) {
            return nested
        }
    }

    private func CloseNestedEnumOverCurrentTypeParameters(
        enumSymbol EnumSymbol
    ) EnumSymbol -> EnumSymbol.ConstructNestedFromTypeParameterScope(enumSymbol, binderCtx.CurrentTypeParameters)!!

    /// Issue #1213: whether the function currently being bound belongs to
    /// [`type`](paramref) (or a type derived from it). Used to gate
    /// in-type resolution of a field-like event to its private backing
    /// delegate field, matching C# (an event name in expression position is
    /// only valid inside the declaring type).
    private func IsWithinType(type StructSymbol?) bool {
        if type == nil {
            return false
        }
        let enclosingType StructSymbol? = (this.function?.ReceiverType as StructSymbol) ??
            (this.function?.StaticOwnerType as StructSymbol)
        if enclosingType == nil {
            return false
        }
        for t in enclosingType.GetHierarchy() {
            if object.ReferenceEquals(t, type) ||
                (t.Declaration != nil && object.ReferenceEquals(t.Declaration, type.Declaration)) {
                return true
            }
        }
        return false
    }

    /// Issue #1069: whether [`name`](paramref) resolves to a user-defined
    /// type whose enclosing type is [`container`](paramref).
    private func IsNestedTypeOf(name string, container TypeSymbol) bool -> (
        $scope.TryLookupNestedTypeAlias(container, name, preferredArity: -1, out var candidate) &&
            IsUserAggregateType(candidate)
    ) ||
        (
            container is StructSymbol containerStruct &&
                $scope.TryLookupNestedTypeAliasIncludingInherited(
                    containerStruct,
                    name,
                    preferredArity: -1,
                    out var inheritedCandidate,
                    out _
                ) &&
                IsUserAggregateType(inheritedCandidate)
        )

    /// Issue #1069: resolves a dotted accessor of the form
    /// `Outer.Nested` (optionally deeper, `A.B.C`) to the user-defined
    /// nested type it names, by walking the enclosing-type chain. Each segment
    /// after the first must name a user type whose enclosing type is the symbol
    /// resolved for the preceding segment. Returns `false` when
    /// the chain is not a pure user nested-type reference.
    private func TryResolveQualifiedUserNestedType(
        accessor AccessorExpressionSyntax,
        @NotNullWhen(true) out nestedType TypeSymbol?
    ) bool -> TryResolveUserNestedTypeExpression(accessor, out nestedType, out _)

    private func TryResolveQualifiedUserNestedType(
        accessor AccessorExpressionSyntax,
        @NotNullWhen(true) out nestedType TypeSymbol?,
        out failureHandled bool
    ) bool -> TryResolveUserNestedTypeExpression(accessor, out nestedType, out failureHandled)

    /// Issue #1069/#1506/#1521/#1537: resolves an expression that names a
    /// (possibly nested, possibly per-segment generic) user type — e.g.
    /// `Outer.Middle`, `Outer[int32].Middle`,
    /// `Outer[int32].Middle[string]`, or the arbitrarily deep
    /// `Outer[int32].Middle[string].Inner[bool]` — to its constructed type
    /// symbol. The chain is flattened to per-segment (name, own type-arguments)
    /// pairs, each segment is resolved as a nested type of the previous one, and
    /// the deepest segment is constructed threading BOTH the flattened enclosing
    /// construction's arguments (outermost-first, occupying the low ordinals)
    /// and its own arguments, so member lookup substitutes every level and the
    /// emitter encodes the reified nested type (`Outer`1+Middle`2<int32,
    /// string>`). Generalizes to arbitrary depth and mixed generic /
    /// non-generic levels; a fully non-generic chain returns the definition
    /// unchanged (preserving #1069 behavior).
    /// @param expr The type-naming expression (accessor or index chain).
    /// @param nestedType The resolved (possibly constructed) type symbol.
    /// @returns Whether the expression resolved to a user nested type.
    private func TryResolveUserNestedTypeExpression(
        expr ExpressionSyntax,
        @NotNullWhen(true) out nestedType TypeSymbol?
    ) bool -> TryResolveUserNestedTypeExpression(expr, out nestedType, out _)

    private func TryResolveUserNestedTypeExpression(
        expr ExpressionSyntax,
        @NotNullWhen(true) out nestedType TypeSymbol?,
        out failureHandled bool
    ) bool {
        nestedType = nil
        failureHandled = false
        // Issue #942 regression guard: this probe speculatively binds each
        // bracketed segment's contents as TYPE arguments to decide whether
        // `expr` names a constructed nested type (#1537) rather than an indexer
        // receiver. In a genuine per-segment nested-type chain the ROOT names a
        // user aggregate TYPE (`Outer` in `Outer[int32].Middle[string]`); in a
        // real indexer the root is a VALUE — a local/parameter/field such as
        // `xs` in `xs[i]`. Gate on the head naming a user aggregate type (and
        // NOT a value) BEFORE binding any bracket as a type — mirroring
        // TryResolveConstructedGenericTypeReceiver — so a real indexer whose
        // index is an identifier is never probed as a nested type (which would
        // look the index up as a type and report a spurious GS0113).
        if !TryGetUserTypeChainHead(expr, out var headName, out var headArity) ||
            $scope.TryLookupSymbol(headName) is VariableSymbol ||
            !TryLookupSourceTypeWithImportPrecedence(headName, headArity, expr, out var headCandidate) ||
            !IsUserAggregateType(headCandidate) {
            return false
        }
        return TryResolveUserNestedTypeExpressionCore(expr, out nestedType, out failureHandled)
    }

    /// Issue #1537: the flatten-and-construct core of
    /// (cref:TryResolveUserNestedTypeExpression). Invoked only after the
    /// wrapper has confirmed the chain head names a user aggregate type, so the
    /// speculative type-argument binding it performs cannot mistake a genuine
    /// indexer receiver for a nested-type chain.
    /// @param expr The type-naming expression (accessor or index chain).
    /// @param nestedType The resolved (possibly constructed) type symbol.
    /// @returns Whether the expression resolved to a user nested type.
    private func TryResolveUserNestedTypeExpressionCore(
        expr ExpressionSyntax,
        @NotNullWhen(true) out nestedType TypeSymbol?,
        out failureHandled bool,
        resolvedHeadDef TypeSymbol? = nil
    ) bool {
        nestedType = nil
        failureHandled = false
        let segments = List[(Name string, Args ImmutableArray[TypeSymbol], Syntax ExpressionSyntax)]()
        if !TryFlattenUserTypeExpressionSegments(expr, segments) || segments.Count < 2 {
            return false
        }
        let headArity = if segments[0].Args.IsDefaultOrEmpty { -1 } else { segments[0].Args.Length }
        var headDef = resolvedHeadDef
        if headDef == nil {
            if !TryLookupSourceTypeWithImportPrecedence(segments[0].Name, headArity, expr, out headDef) {
                return false
            }
        }
        if headDef == nil || !IsUserAggregateType(headDef) {
            return false
        }
        let definitions = [segments.Count]TypeSymbol
        let inheritedDeclaringContainers = [segments.Count]StructSymbol?
        definitions[0] = headDef
        for var i = 1; i < segments.Count; i++ {
            let arity = if segments[i].Args.IsDefaultOrEmpty { -1 } else { segments[i].Args.Length }
            if $scope.TryLookupNestedTypeAliasInHierarchy(
                definitions[i - 1],
                segments[i].Name,
                arity,
                out var nested,
                out var resolvedOwner
            ) {
                if !object.ReferenceEquals(resolvedOwner, definitions[i - 1]) &&
                    resolvedOwner is StructSymbol declaringContainer {
                    inheritedDeclaringContainers[i - 1] = declaringContainer
                }
                definitions[i] = nested
            } else {
                return false
            }
        }
        for segment in segments {
            if ReportByRefLikeSourceTypeArguments(segment.Args, segment.Syntax) {
                failureHandled = true
                return false
            }
        }
        // Thread the flattened enclosing construction's arguments (the own
        // arguments of every generic enclosing segment, outermost-first) onto
        // the deepest segment, together with its own arguments. A generic
        // enclosing segment left without matching arguments cannot be threaded,
        // so the whole chain stays open (mirrors the type-clause path's
        // CollectConstructedEnclosingArguments).
        var enclosingBuilder ImmutableArray[TypeSymbol].Builder? = ImmutableArray.CreateBuilder[TypeSymbol]()
        var hasConstructedSegment = false
        for var i = 0; i < segments.Count - 1; i++ {
            if definitions[i] is StructSymbol nestedConstruction &&
                !nestedConstruction.EnclosingTypeArguments.IsDefaultOrEmpty {
                enclosingBuilder!!.Clear()
                enclosingBuilder!!.AddRange(nestedConstruction.EnclosingTypeArguments)
                hasConstructedSegment = true
            } else if definitions[i] is InterfaceSymbol nestedIfaceConstruction &&
                !nestedIfaceConstruction.EnclosingTypeArguments.IsDefaultOrEmpty {
                enclosingBuilder!!.Clear()
                enclosingBuilder!!.AddRange(nestedIfaceConstruction.EnclosingTypeArguments)
                hasConstructedSegment = true
            } else if i == 0 {
                let headEnclosingParams = StructSymbol.CollectEnclosingTypeParameters(definitions[0])
                for tp in headEnclosingParams {
                    enclosingBuilder!!.Add(tp)
                }
            }
            let ownParams = switch definitions[i] {
                case s is StructSymbol: (s.Definition ?? s).DeclaredTypeParameters
                case iface is InterfaceSymbol: (iface.Definition ?? iface).DeclaredTypeParameters
                default: ImmutableArray[TypeParameterSymbol].Empty
            }
            if definitions[i] is InterfaceSymbol midIface {
                let midIfaceDef = midIface.Definition ?? midIface
                let midOwnArgs = if !midIface.TypeArguments.IsDefaultOrEmpty {
                    midIface.TypeArguments
                } else {
                    segments[i].Args
                }
                if binderCtx.HasUnclosedOwnTypeParameters(midIfaceDef, midOwnArgs, getCurrentFunction()) {
                    return false
                }
                if !IsNestedInterfaceAccessible(midIfaceDef) {
                    Diagnostics.ReportMemberInaccessible(
                        expr.Location,
                        midIfaceDef.Name,
                        (midIfaceDef.ContainingType ?? definitions[Math.Max(0, i - 1)]).Name,
                        midIfaceDef.Accessibility
                    )
                    failureHandled = true
                    return false
                }
                let midEnclosingArgs = if enclosingBuilder != nil && enclosingBuilder.Count > 0 {
                    enclosingBuilder.ToImmutable()
                } else {
                    default(ImmutableArray[TypeSymbol])
                }
                if CheckNestedInterfaceConstraints(midIfaceDef, midEnclosingArgs, midOwnArgs, expr.Location) {
                    failureHandled = true
                    return false
                }
            }
            var constructionArgs = default(ImmutableArray[TypeSymbol])
            if !ownParams.IsDefaultOrEmpty {
                constructionArgs = if definitions[i] is StructSymbol constructedStruct &&
                    !constructedStruct.TypeArguments.IsDefaultOrEmpty {
                    constructedStruct.TypeArguments
                } else if definitions[i] is InterfaceSymbol constructedIface &&
                    !constructedIface.TypeArguments.IsDefaultOrEmpty {
                    constructedIface.TypeArguments
                } else {
                    segments[i].Args
                }
                if constructionArgs.IsDefaultOrEmpty && definitions[i] is InterfaceSymbol {
                    constructionArgs = ownParams.CastArray[TypeSymbol]()
                }
                if constructionArgs.IsDefaultOrEmpty || constructionArgs.Length != ownParams.Length {
                    enclosingBuilder = nil
                    break
                }
            }
            if inheritedDeclaringContainers[i] is {} declaredOwner && definitions[i] is StructSymbol containerStruct {
                let def = containerStruct.Definition ?? containerStruct
                let precedingEnclosingArgs = if enclosingBuilder!!.Count > 0 {
                    enclosingBuilder!!.ToImmutable()
                } else {
                    default(ImmutableArray[TypeSymbol])
                }
                let resolvedContainer = if !precedingEnclosingArgs.IsDefaultOrEmpty &&
                    !constructionArgs.IsDefaultOrEmpty {
                    StructSymbol.ConstructNestedGeneric(
                        def,
                        precedingEnclosingArgs,
                        constructionArgs,
                        $scope.References!!.MapClrTypeToReferences
                    )!!
                } else if !precedingEnclosingArgs.IsDefaultOrEmpty {
                    StructSymbol.ConstructNested(
                        def,
                        precedingEnclosingArgs,
                        $scope.References!!.MapClrTypeToReferences
                    )!!
                } else if !constructionArgs.IsDefaultOrEmpty {
                    StructSymbol.Construct(def, constructionArgs, $scope.References!!.MapClrTypeToReferences)!!
                } else {
                    containerStruct
                }
                let projectedOwner = TypeMemberModel.ResolveStaticMemberOwner(resolvedContainer, declaredOwner)
                enclosingBuilder!!.Clear()
                if !projectedOwner.EnclosingTypeArguments.IsDefaultOrEmpty {
                    enclosingBuilder!!.AddRange(projectedOwner.EnclosingTypeArguments)
                    hasConstructedSegment = true
                }
                let projectedOwnParams = (projectedOwner.Definition ?? projectedOwner).DeclaredTypeParameters
                if !projectedOwnParams.IsDefaultOrEmpty {
                    if projectedOwner.TypeArguments.IsDefaultOrEmpty ||
                        projectedOwner.TypeArguments.Length != projectedOwnParams.Length {
                        enclosingBuilder = nil
                        break
                    }
                    enclosingBuilder!!.AddRange(projectedOwner.TypeArguments)
                    hasConstructedSegment = true
                }
                continue
            }
            if !constructionArgs.IsDefaultOrEmpty {
                enclosingBuilder!!.AddRange(constructionArgs)
                hasConstructedSegment = true
            }
        }
        let enclosingArgs = if hasConstructedSegment && enclosingBuilder != nil && enclosingBuilder.Count > 0 {
            enclosingBuilder.ToImmutable()
        } else {
            default(ImmutableArray[TypeSymbol])
        }
        let ownArgs = segments[segments.Count - 1].Args
        switch definitions[segments.Count - 1] {
            case nestedStruct is StructSymbol {
                let def = nestedStruct.Definition ?? nestedStruct
                if !enclosingArgs.IsDefaultOrEmpty && !ownArgs.IsDefaultOrEmpty {
                    nestedType = StructSymbol.ConstructNestedGeneric(
                        def,
                        enclosingArgs,
                        ownArgs,
                        $scope.References!!.MapClrTypeToReferences
                    )
                } else if !enclosingArgs.IsDefaultOrEmpty {
                    nestedType = StructSymbol.ConstructNested(
                        def,
                        enclosingArgs,
                        $scope.References!!.MapClrTypeToReferences
                    )
                } else if !ownArgs.IsDefaultOrEmpty {
                    nestedType = StructSymbol.Construct(def, ownArgs, $scope.References!!.MapClrTypeToReferences)
                } else {
                    nestedType = def
                }
                if binderCtx.HasUnclosedEnclosingTypeParameters(nestedType, getCurrentFunction()) {
                    nestedType = nil
                    return false
                }
                return true
            }
            case nestedIface is InterfaceSymbol {
                let ifaceDef = nestedIface.Definition ?? nestedIface
                if binderCtx.HasUnclosedOwnTypeParameters(ifaceDef, ownArgs, getCurrentFunction()) {
                    return false
                }
                if !IsNestedInterfaceAccessible(ifaceDef) {
                    Diagnostics.ReportMemberInaccessible(
                        expr.Location,
                        ifaceDef.Name,
                        (ifaceDef.ContainingType ?? definitions[segments.Count - 2]).Name,
                        ifaceDef.Accessibility
                    )
                    failureHandled = true
                    return false
                }
                if CheckNestedInterfaceConstraints(ifaceDef, enclosingArgs, ownArgs, expr.Location) {
                    failureHandled = true
                    return false
                }
                nestedType = if !enclosingArgs.IsDefaultOrEmpty && !ownArgs.IsDefaultOrEmpty {
                    InterfaceSymbol.ConstructNestedGeneric(
                        ifaceDef,
                        enclosingArgs,
                        ownArgs,
                        $scope.References!!.MapClrTypeToReferences
                    )
                } else if !enclosingArgs.IsDefaultOrEmpty {
                    InterfaceSymbol.ConstructNested(ifaceDef, enclosingArgs, $scope.References!!.MapClrTypeToReferences)
                } else if !ownArgs.IsDefaultOrEmpty {
                    InterfaceSymbol.Construct(ifaceDef, ownArgs, $scope.References!!.MapClrTypeToReferences)
                } else {
                    ifaceDef
                }
                if binderCtx.HasUnclosedEnclosingTypeParameters(nestedType, getCurrentFunction()) {
                    nestedType = nil
                    return false
                }
                return true
            }
            case nestedEnum is EnumSymbol {
                let enumDef = nestedEnum.Definition ?? nestedEnum
                nestedType = if !enclosingArgs.IsDefaultOrEmpty {
                    EnumSymbol.ConstructNested(enumDef, enclosingArgs)
                } else {
                    enumDef
                }
                if binderCtx.HasUnclosedEnclosingTypeParameters(nestedType, getCurrentFunction()) {
                    nestedType = nil
                    return false
                }
                return true
            }
            default {
                nestedType = definitions[segments.Count - 1]
                if binderCtx.HasUnclosedEnclosingTypeParameters(nestedType, getCurrentFunction()) {
                    nestedType = nil
                    return false
                }
                return true
            }
        }
    }

    /// Flattens a user-type-naming expression into syntactic (name, explicit arity, syntax)
    /// segments without binding type arguments or emitting diagnostics (#6279).
    /// @param expr The type-naming expression.
    /// @param shapes The accumulator for segments (outermost-first).
    /// @returns Whether the expression has a valid user-type chain shape.
    private func TryFlattenUserTypeExpressionShapes(
        expr ExpressionSyntax,
        shapes List[(Name string, ExplicitArity int32, Syntax ExpressionSyntax)]
    ) bool {
        switch expr {
            case name is NameExpressionSyntax {
                shapes.Add((name.IdentifierToken.ValueText, -1, name))
                return true
            }
            case generic is GenericNameExpressionSyntax {
                shapes.Add((generic.Identifier.ValueText, generic.TypeArgumentList.Arguments.Count, generic))
                return true
            }
            case index is IndexExpressionSyntax when !index.IsNullConditional {
                if index.Target is NameExpressionSyntax indexTargetName {
                    shapes.Add((indexTargetName.IdentifierToken.ValueText, index.Indices.Count, index))
                    return true
                }
                if !TryFlattenUserTypeExpressionShapes(index.Target, shapes) || shapes.Count == 0 {
                    return false
                }
                let last = shapes[shapes.Count - 1]
                if last.ExplicitArity >= 0 {
                    return false
                }
                shapes[shapes.Count - 1] = (last.Name, index.Indices.Count, index)
                return true
            }
            case accessor is AccessorExpressionSyntax when !accessor.IsNullConditional {
                return TryFlattenUserTypeExpressionShapes(accessor.LeftPart, shapes) &&
                    TryFlattenUserTypeExpressionShapes(accessor.RightPart, shapes)
            }
            default {
                return false
            }
        }
    }

    /// Issue #1537: flattens a user-type-naming expression into its ordered
    /// per-segment (simple name, bound own type-arguments) pairs. Because
    /// per-segment generics parse as an index over the preceding accessor
    /// (`Outer[int32].Middle[string]` is
    /// `((Outer[int32]).Middle)[string]`) and multi-argument segments parse
    /// as generic-name expressions, every shape (name, generic-name, index,
    /// accessor) is handled so arbitrary depth and arity flatten uniformly.
    /// @param expr The type-naming expression.
    /// @param segments The accumulator for resolved segments (outermost-first).
    /// @returns Whether the expression is a well-formed user-type name chain.
    private func TryFlattenUserTypeExpressionSegments(
        expr ExpressionSyntax,
        segments List[(Name string, Args ImmutableArray[TypeSymbol], Syntax ExpressionSyntax)]
    ) bool {
        // Issue #942 regression guard: flattening speculatively binds each
        // bracketed segment's contents as TYPE arguments. When the expression is
        // NOT a well-formed user-type name chain (e.g. a genuine indexer whose
        // index is a value), that speculative bind can report a type diagnostic
        // (GS0113) even though this probe ultimately returns false and the caller
        // falls back to normal binding. Snapshot the diagnostic bag and roll it
        // back on failure so the probe is side-effect-free for ANY chain shape.
        let diagMark = Diagnostics.Count
        if TryFlattenUserTypeExpressionSegmentsCore(expr, segments) {
            return true
        }
        Diagnostics.TruncateTo(diagMark)
        return false
    }

    /// Issue #1537: the recursive core of
    /// (cref:TryFlattenUserTypeExpressionSegments). The wrapper snapshots
    /// and rolls back the diagnostic bag around this method so a failed probe
    /// never leaks the speculative type-argument-binding diagnostics it emits.
    /// @param expr The type-naming expression.
    /// @param segments The accumulator for resolved segments (outermost-first).
    /// @returns Whether the expression is a well-formed user-type name chain.
    private func TryFlattenUserTypeExpressionSegmentsCore(
        expr ExpressionSyntax,
        segments List[(Name string, Args ImmutableArray[TypeSymbol], Syntax ExpressionSyntax)]
    ) bool {
        switch expr {
            case name is NameExpressionSyntax {
                segments.Add((name.IdentifierToken.ValueText, default(ImmutableArray[TypeSymbol]), name))
                return true
            }
            case generic is GenericNameExpressionSyntax {
                if !TryBindGenericSegmentArguments(generic, out var genericArgs) {
                    return false
                }
                segments.Add((generic.Identifier.ValueText, genericArgs, generic))
                return true
            }
            case index is IndexExpressionSyntax when !index.IsNullConditional {
                if index.Target is NameExpressionSyntax indexTargetName {
                    if !TryBindTypeArgumentExpressions(index.Indices, out var rootArgs) {
                        return false
                    }
                    segments.Add((indexTargetName.IdentifierToken.ValueText, rootArgs, index))
                    return true
                }
                if !TryFlattenUserTypeExpressionSegments(index.Target, segments) || segments.Count == 0 {
                    return false
                }
                let last = segments[segments.Count - 1]
                if !last.Args.IsDefaultOrEmpty {
                    return false
                }
                if !TryBindTypeArgumentExpressions(index.Indices, out var lastArgs) {
                    return false
                }
                segments[segments.Count - 1] = (last.Name, lastArgs, index)
                return true
            }
            case accessor is AccessorExpressionSyntax when !accessor.IsNullConditional {
                return TryFlattenUserTypeExpressionSegmentsCore(accessor.LeftPart, segments) &&
                    TryFlattenUserTypeExpressionSegmentsCore(accessor.RightPart, segments)
            }
            default {
                return false
            }
        }
    }

    /// Issue #1537: binds the type-argument clauses of a generic-name segment
    /// (`Middle[string]`) to their type symbols for nested-type chain
    /// resolution in expression position.
    /// @param generic The generic-name segment.
    /// @param typeArgs The bound type arguments on success.
    /// @returns Whether all type-argument clauses bound successfully.
    private func TryBindGenericSegmentArguments(
        generic GenericNameExpressionSyntax,
        out typeArgs ImmutableArray[TypeSymbol]
    ) bool {
        typeArgs = default(ImmutableArray[TypeSymbol])
        let argClauses = generic.TypeArgumentList.Arguments
        let builder = ImmutableArray.CreateBuilder[TypeSymbol](argClauses.Count)
        for clause in argClauses {
            let bound TypeSymbol? = bindTypeClause(clause)
            if bound == nil {
                return false
            }
            builder.Add(bound)
        }
        typeArgs = builder.ToImmutable()
        return true
    }

    /// Issue #919: resolves a lowercase predefined primitive type alias used as
    /// the receiver of a static member access (e.g. `string.Empty`,
    /// `int32.MaxValue`, `object.ReferenceEquals(...)`) to an
    /// (cref:ImportedClassSymbol) over its underlying CLR type.
    /// @remarks This runs only after the import/alias/imported-class lookups have failed,
    /// so it never shadows a user alias or an imported type. The keyword aliases
    /// (`string`, `int32`, `bool`, ...) are reserved names that
    /// cannot be redeclared, so resolving them here is unambiguous and mirrors
    /// the capitalized CLR-name form (`String`, `Int32`) that already
    /// binds through (cref:BoundScope.TryLookupImportedClass(string, ExpressionSyntax, out
    /// ImportedClassSymbol)).
    /// @param name The identifier text written as the accessor receiver.
    /// @param declaration The receiver name syntax (for symbol provenance).
    /// @param classSymbol The resolved CLR class symbol on success.
    /// @returns `true` when [`name`](paramref) is a predefined primitive alias with a backing CLR type.
    private func TryResolvePredefinedTypeReceiver(
        name string,
        declaration ExpressionSyntax,
        @NotNullWhen(true) out classSymbol ImportedClassSymbol?
    ) bool {
        classSymbol = nil
        let typeSymbol TypeSymbol? = lookupType(name)
        // Only genuine predefined primitive aliases carry a non-null ClrType and
        // are not already handled by an earlier branch. User struct/enum aliases
        // (resolved by TryLookupTypeAlias) have a null ClrType and are excluded.
        // `void` has a CLR type but is meaningless as a static-access receiver, so
        // exclude it and let the normal "cannot find type" diagnostic apply.
        if typeSymbol == nil ||
            !MemberLookupHandleQueries.TryGetReflectionType(typeSymbol, $scope.References, out var predefinedClrType) ||
            object.ReferenceEquals(typeSymbol, TypeSymbol.Void) {
            return false
        }
        // Primitive symbols hold host-runtime CLR types. Project the receiver
        // into the active reference context so its overload parameter types
        // share identity with imported argument types under SDK compilation,
        // and so only the target framework's members are candidates (#4924;
        // the same decision as the instance-receiver lookups).
        if !$scope.References!!.TryGetMemberLookupType(predefinedClrType, out var receiverType) {
            return false
        }
        classSymbol = $scope.CreateImportedClassSymbol(receiverType, declaration)
        return true
    }

    private func BindNullConditionalAccessExpression(syntax AccessorExpressionSyntax) BoundExpression {
        let receiver = BindExpression(syntax.LeftPart)
        if receiver is BoundErrorExpression {
            return receiver
        }
        return BindPossiblySkippedOperand(
            () -> BindNullConditionalAccessExpressionCore(receiver, syntax.RightPart, syntax.DotToken.Location)
        )
    }

    private func BindNullConditionalAccessExpressionCore(
        receiver BoundExpression,
        rightPart ExpressionSyntax,
        operatorLocation TextLocation
    ) BoundExpression {
        var receiver = receiver
        if rightPart is UnaryExpressionSyntax unary && unary.OperatorToken.Kind == SyntaxKind.BangBangToken {
            let liftedOperand = BindNullConditionalAccessExpressionCore(receiver, unary.Operand, operatorLocation)
            if liftedOperand is BoundErrorExpression {
                return liftedOperand
            }
            ReportNullAssertionIfRedundant(unary.OperatorToken, liftedOperand)
            let assertionOperator BoundUnaryOperator? = BoundUnaryOperator.Bind(
                unary.OperatorToken.Kind,
                liftedOperand.Type
            )
            if assertionOperator == nil {
                Diagnostics.ReportUndefinedUnaryOperator(
                    unary.OperatorToken.Location,
                    unary.OperatorToken.Text,
                    liftedOperand.Type
                )
                return BoundErrorExpression(nil)
            }
            return BoundUnaryExpression(nil, assertionOperator, liftedOperand, binderCtx.IsCheckedContext)
        }
        let materializedReceiverType = TypeSymbol.MaterializeNeverFunctionReturns(receiver.Type)
        if !object.ReferenceEquals(materializedReceiverType, receiver.Type) {
            receiver = conversions.BindConversion(
                receiver.Syntax?.Location ?? rightPart.Location,
                receiver,
                materializedReceiverType
            )
        }
        if receiver.Type != TypeSymbol.Never && TypeSymbol.ContainsNeverType(receiver.Type) {
            Diagnostics.ReportExpressionMustHaveValue(receiver.Syntax?.Location ?? rightPart.Location)
            return BoundErrorExpression(nil)
        }
        let receiverType = receiver.Type
        var underlying TypeSymbol
        if receiverType.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            underlying = nullableUnderlying
        } else if receiverType.TryGetPlatformUnderlying(out var platformUnderlying) {
            underlying = platformUnderlying
        } else if receiverType == TypeSymbol.Null {
            // `nil?.x` is statically nil.
            return BoundLiteralExpression(nil, nil)
        } else {
            // Non-nullable receiver: `?.` collapses to `.`, but we still
            // produce a nullable result type for syntactic consistency.
            underlying = receiverType
        }
        // Create a synthetic capture local. Name is not user-visible; we
        // include a leading `$` so it cannot collide with user identifiers.
        ApplySubExpressionNarrowingEffects(receiver.Syntax, receiver)
        let captureName = "$$ncap_" +
            (binderCtx.NullConditionalCaptureCounter += 1).ToString(CultureInfo.InvariantCulture)
        let capture = LocalVariableSymbol(captureName, isReadOnly: true, type: underlying)
        StatementBinder.CopyCallableMetadata(receiver, capture)
        let receiverSetup = ImmutableArray.CreateBuilder[BoundStatement]()
        var accessReceiver BoundExpression = BoundVariableExpression(nil, capture)
        if receiverType is TypeParameterSymbol parameter &&
            !Binder.IsReferenceTypeForConstraint(parameter) &&
            IsLvalue(receiver) &&
            !RefCapabilities.IsReadOnlyCallReceiverStorage(receiver) {
            // Ref-returning access can spill a temporary receiver. Call it before splitting control flow.
            let storage = if SideEffectSpiller.IsOpaqueStorageReceiver(receiver) {
                let reference = BoundAddressOfExpression(receiver.Syntax, receiver)
                let location = DeclareRangeTemp("conditionalStorage", reference.Type, reference, receiverSetup)
                cast[BoundExpression](BoundDereferenceExpression(nil, BoundVariableExpression(nil, location)))
            } else {
                receiver
            }
            // Only value instantiations take the original address. A covariant array does not allow it.
            let saved = CaptureSavedStorageReceiver(storage, receiverSetup)
            let address = if saved is BoundDereferenceExpression dereference {
                dereference.Operand
            } else {
                cast[BoundExpression](BoundAddressOfExpression(receiver.Syntax, saved, unmanaged: false))
            }
            let addressLocal = DeclareRangeTemp("conditionalAddress", address.Type, address, receiverSetup)
            accessReceiver = BoundDereferenceExpression(nil, BoundVariableExpression(nil, addressLocal))
            receiver = accessReceiver
        }
        // Bind the access using the capture as the receiver. We push a temp
        // scope so the capture is in scope for any nested name lookup that
        // happens during access binding (defensive — current accessor paths
        // don't look up the receiver by name).
        $scope = BoundScope($scope)
        $scope.TryDeclareVariable(capture)
        let whenNotNull = BindAccessorStep(accessReceiver, nil, rightPart)
        // Issue #3978: the temp scope above exists only to hold the synthetic
        // capture, but binding the right part can DECLARE user-visible names
        // in it — an inline `out var` argument is the one that matters:
        //
        //     if map?.TryGetValue(key, out var found) == true { use(found) }
        //
        // An `out var` binds in the scope enclosing the call, exactly as it
        // does when the receiver is spelled `map!!.`. Popping this scope
        // wholesale discarded those declarations, so every later reference
        // reported GS0125 "Variable 'found' doesn't exist": a `?.` receiver
        // silently changed where an `out var` landed. Promote whatever the
        // right part declared — everything except the capture itself, which is
        // synthetic and must stay invisible — into the enclosing scope.
        //
        // Spelled without `?.` and without a discarded call result on purpose:
        // this file is inside the self-migration corpus, and the defect being
        // fixed here is precisely a construct that C# accepted and the
        // migrated G# did not.
        let enclosingScope BoundScope? = $scope.Parent
        if enclosingScope != nil {
            for declared in $scope.GetDeclaredVariables() {
                if !object.ReferenceEquals(declared, capture) {
                    // A name already declared in the enclosing scope loses the
                    // race and keeps its existing binding, which is the same
                    // shadowing outcome the non-`?.` spelling produces.
                    enclosingScope.TryDeclareVariable(declared)
                }
            }
        }
        $scope = $scope.Pop()
        if whenNotNull is BoundCallOperationExpression{IsElidedConditionalCall: true} {
            return ApplyConditionalCallElision(
                BoundBlockExpression(
                    nil,
                    ImmutableArray.Create[BoundStatement](BoundVariableDeclaration(nil, capture, receiver)),
                    whenNotNull
                )
            )
        }
        // Issue #1213: a null-conditional invocation whose access produces no
        // value — the canonical event-raise form `evt?.Invoke(args)` where the
        // delegate returns `void` — is itself a `void` statement. Do not wrap
        // `void` in a nullable result type; that would force the emitter to
        // push a `null` on the nil branch with nothing to match it on the
        // not-null branch (a stack-imbalance). The emitter special-cases a
        // `void`-typed null-conditional to a plain null-guarded call.
        if object.ReferenceEquals(whenNotNull.Type, TypeSymbol.Void) {
            let conditional = BoundNullConditionalAccessExpression(
                nil,
                receiver,
                capture,
                whenNotNull,
                TypeSymbol.Void,
                resultSlot: nil
            )
            return if receiverSetup.Count == 0 {
                conditional
            } else {
                BoundBlockExpression(nil, receiverSetup.ToImmutable(), conditional)
            }
        }
        let resultType = binderCtx.BindSourceNullable(whenNotNull.Type, operatorLocation, isOperator: true)
        if resultType == TypeSymbol.Error {
            return BoundErrorExpression(rightPart)
        }
        // P2-7 / Issue #421: when the access result is a value type, the
        // bound result type is `Nullable<T>` but the not-null branch pushes
        // a raw `T` and the nil branch would push `null`. The emitter needs
        // a typed temp slot to materialize `default(Nullable<T>)` for the
        // nil branch (initobj) and to host the wrapped value for the
        // not-null branch (newobj `Nullable<T>::.ctor(!0)`). We allocate
        // that synthetic slot here so the emit pre-pass can give it a
        // local index alongside the capture local.
        //
        // ADR-0073 / issue #710: chained `?.`/`?[]` can yield a
        // `WhenNotNull` that is itself already a `Nullable<T>`. In that
        // case both branches still need to leave a Nullable<T> on the
        // stack, so we MUST allocate the slot whenever the *result type's
        // underlying* is a value type — even if `whenNotNull.Type` is
        // already nullable. The emitter inspects `WhenNotNull.Type` to
        // decide whether to wrap with `newobj` or pass through.
        //
        // Issue #1475: the slot must be allocated for ANY value-type
        // underlying recognised by SYMBOL — user `EnumSymbol`, value-type
        // `StructSymbol`, a value-constrained type parameter, tuple — not only
        // when the underlying carries a runtime `ClrType.IsValueType`. User
        // enums/structs have a null `ClrType`, so the old gate skipped them and
        // emit fell to the reference (`ldnull`) branch, producing unverifiable
        // IL (`StackUnexpected`/`PathStackUnexpected`). Routing through the
        // canonical symbol-level value-type predicate keeps BCL behaviour
        // identical while covering user value types.
        var resultSlot LocalVariableSymbol? = nil
        if resultType.TryGetStatedNullableUnderlying(out var nullableResultUnderlying) &&
            ReflectionMetadataEmitter.IsValueTypeSymbol(nullableResultUnderlying) {
            let resultSlotName = "$$nres_" +
                binderCtx.NullConditionalCaptureCounter.ToString(CultureInfo.InvariantCulture)
            resultSlot = LocalVariableSymbol(resultSlotName, isReadOnly: false, type: resultType)
        }
        let conditional = BoundNullConditionalAccessExpression(
            nil,
            receiver,
            capture,
            whenNotNull,
            resultType,
            resultSlot
        )
        return if receiverSetup.Count == 0 {
            conditional
        } else {
            BoundBlockExpression(nil, receiverSetup.ToImmutable(), conditional)
        }
    }

    private func TryBindImportAccessor(
        $import ImportSymbol,
        ref rightPart ExpressionSyntax,
        @NotNullWhen(true) out importedClass ImportedClassSymbol?
    ) bool {
        // Handle `<importName>.<Segment>(.<Segment>)*.<TypeName>(.<more>)*` where
        // <importName> is either an alias or the import's path. Walks the accessor
        // chain extending the namespace prefix until a segment resolves as a type;
        // unresolved leading segments are treated as additional namespace levels
        // (issue #687: e.g. `System.IO.Path.Combine(...)` with `import System.IO`
        // peels `IO` as a namespace continuation, then resolves `System.IO.Path`).
        importedClass = nil
        let currentPath = $import.Target
        // A type alias (`import R = System.Console`) names a type outright: the
        // import target itself resolves as a type, and the accessor's right part
        // is a *static member* of it (`R.WriteLine`, `R.EncryptedFileExt`) rather
        // than a further namespace/type segment. Resolve the target as a type
        // first and leave the right part unconsumed so the caller binds it as the
        // member access on the aliased type. (A plain namespace import target does
        // not resolve as a type, so the segment-walk below still owns that case.)
        if $scope.TryResolveType(currentPath, out var aliasTargetType) {
            importedClass = $scope.CreateImportedClassSymbol(aliasTargetType, rightPart)
            return true
        }
        return TryWalkQualifiedClrTypePath(currentPath, &rightPart, out importedClass)
    }

    /// Issue #2258: last-resort fallback for a fully-qualified CLR type reference
    /// written in expression position whose leading segment is NOT a registered
    /// import/alias — e.g. `Microsoft.Extensions.Logging.LogLevel.Warning`
    /// (CLR enum member) or
    /// `Microsoft.Extensions.Logging.Abstractions.NullLoggerFactory.Instance`
    /// (CLR static field). cs2gs fully-qualifies every type reference, so a
    /// referenced-assembly type accessed by its full namespace path lands here
    /// when the root namespace segment (`Microsoft`) matches no import.
    /// Walks the dotted chain the same way (cref:TryBindImportAccessor)
    /// does, but starting from the bare leading name as the first namespace
    /// segment, so any referenced CLR type — regardless of namespace depth —
    /// resolves and its trailing member binds as a static access.
    private func TryBindFullyQualifiedClrStaticAccess(
        leftName NameExpressionSyntax,
        ref rightPart ExpressionSyntax,
        @NotNullWhen(true) out importedClass ImportedClassSymbol?
    ) bool -> TryWalkQualifiedClrTypePath(leftName.IdentifierToken.ValueText, &rightPart, out importedClass)

    private func TryBindFullyQualifiedClrStaticAccess(
        leftName NameExpressionSyntax,
        ref rightPart ExpressionSyntax,
        @NotNullWhen(true) out importedClass ImportedClassSymbol?,
        out missingType SyntaxToken?,
        out resolvedPrefix string?,
        out resolvedPrefixIsPackage bool,
        out failureHandled bool,
        out invalidGenericType SyntaxToken?,
        out invalidGenericExpectedArity int32,
        out invalidGenericActualArity int32,
        out invalidGenericArgsLocation TextLocation?,
        out invalidGenericSegment ExpressionSyntax?,
        out invalidGenericMember ExpressionSyntax?,
        out invalidTypeArgument ExpressionSyntax?
    ) bool -> TryWalkQualifiedClrTypePath(
        leftName.IdentifierToken.ValueText,
        &rightPart,
        out importedClass,
        out missingType,
        out resolvedPrefix,
        out resolvedPrefixIsPackage,
        out failureHandled,
        out invalidGenericType,
        out invalidGenericExpectedArity,
        out invalidGenericActualArity,
        out invalidGenericArgsLocation,
        out invalidGenericSegment,
        out invalidGenericMember,
        out invalidTypeArgument
    )

    /// Walks a dotted accessor chain, extending a namespace prefix segment by
    /// segment until a prefix resolves to a referenced CLR type. On success the
    /// resolved type is returned as an (cref:ImportedClassSymbol) and
    /// [`rightPart`](paramref) is advanced to the remaining (post-type)
    /// member-access chain. Shared by (cref:TryBindImportAccessor) (which
    /// starts from a registered import target) and
    /// `TryBindFullyQualifiedClrStaticAccess` (which starts from a
    /// bare leading namespace name).
    private func TryWalkQualifiedClrTypePath(
        startPath string,
        ref rightPart ExpressionSyntax,
        @NotNullWhen(true) out importedClass ImportedClassSymbol?
    ) bool -> TryWalkQualifiedClrTypePath(
        startPath,
        &rightPart,
        out importedClass,
        out _,
        out _,
        out _,
        out _,
        out _,
        out _,
        out _,
        out _,
        out _,
        out _,
        out _
    )

    private func TryWalkQualifiedClrTypePath(
        startPath string,
        ref rightPart ExpressionSyntax,
        @NotNullWhen(true) out importedClass ImportedClassSymbol?,
        out missingType SyntaxToken?,
        out resolvedPrefix string?,
        out resolvedPrefixIsPackage bool,
        out failureHandled bool,
        out invalidGenericType SyntaxToken?,
        out invalidGenericExpectedArity int32,
        out invalidGenericActualArity int32,
        out invalidGenericArgsLocation TextLocation?,
        out invalidGenericSegment ExpressionSyntax?,
        out invalidGenericMember ExpressionSyntax?,
        out invalidTypeArgument ExpressionSyntax?
    ) bool {
        importedClass = nil
        missingType = nil
        resolvedPrefix = nil
        resolvedPrefixIsPackage = false
        failureHandled = false
        invalidGenericType = nil
        invalidGenericExpectedArity = 0
        invalidGenericActualArity = 0
        invalidGenericArgsLocation = nil
        invalidGenericSegment = nil
        invalidGenericMember = nil
        invalidTypeArgument = nil
        var currentPath = startPath
        var currentRight = rightPart
        while true {
            // Issue #2209: `Ns.Sub.Generic[Args].StaticMember` places a generic
            // instantiation (`Comparer[int32]`, parsed as an `IndexExpressionSyntax`
            // for a single type argument or a `GenericNameExpressionSyntax` for
            // multiple/type-shaped arguments) in the middle of the dotted chain,
            // immediately followed by the static member access. Neither shape is
            // a plain `NameExpressionSyntax` segment, so without this case the
            // walk below falls through to `default: return false` at the FIRST
            // segment, and the caller re-reports the whole chain as an undefined
            // type starting from its leftmost name. Close the generic type here
            // (mirroring the non-generic branch just below) and hand the
            // remaining chain back as the static-member access on the closed type.
            let genericSegmentPart ExpressionSyntax = if currentRight is AccessorExpressionSyntax genericAccessor {
                genericAccessor.LeftPart
            } else {
                currentRight
            }
            let genericSegmentTail ExpressionSyntax? = if currentRight is AccessorExpressionSyntax genericAccessorTail {
                genericAccessorTail.RightPart
            } else {
                nil
            }
            if (
                genericSegmentTail != nil || genericSegmentPart is IndexExpressionSyntax or GenericNameExpressionSyntax
            ) &&
                TryGetGenericSegmentNameAndArity(genericSegmentPart, out var genericIdentifier, out var genericArity) {
                let mangledName = currentPath + "." + genericIdentifier.ValueText + "`" + genericArity.ToString()
                var openGenericType Type? = nil
                var declaringContainer Type? = nil
                var resolvedOpenGeneric = $scope.TryResolveType(mangledName, out openGenericType)
                var currentContainerClrType Type? = nil
                if !resolvedOpenGeneric && $scope.TryResolveType(currentPath, out currentContainerClrType) {
                    resolvedOpenGeneric = TryResolveNestedClrTypeForUseSite(
                        currentContainerClrType,
                        genericIdentifier.ValueText + "`" + genericArity.ToString(),
                        out openGenericType,
                        out declaringContainer
                    )
                }
                if genericSegmentTail != nil && resolvedOpenGeneric && openGenericType != nil {
                    let diagnosticCount = Diagnostics.Count
                    if !TryBindGenericImportSegmentTypeArguments(
                        genericSegmentPart,
                        genericArity,
                        out var segmentTypeArgs
                    ) {
                        if Diagnostics.Count > diagnosticCount {
                            failureHandled = true
                        } else {
                            invalidTypeArgument = if genericSegmentPart is IndexExpressionSyntax index {
                                index.Indices.FirstOrDefault(
                                    (argument ExpressionSyntax) -> !TryBuildTypeClauseFromExpression(argument, out _)
                                )
                            } else {
                                genericSegmentPart
                            }
                            invalidTypeArgument ??= genericSegmentPart
                        }
                        return false
                    }
                    var closeArgs = segmentTypeArgs
                    if declaringContainer != nil && declaringContainer.IsConstructedGenericType {
                        MemberLookup.TryGetEffectiveClrNestedEnclosingArguments(
                            currentContainerClrType ?? declaringContainer,
                            outerReceiver: nil,
                            declaringContainer,
                            out var baseSymbolicArgs,
                            out _
                        )
                        let combined = ImmutableArray.CreateBuilder[TypeSymbol](
                            baseSymbolicArgs.Length + segmentTypeArgs.Length
                        )
                        combined.AddRange(baseSymbolicArgs)
                        combined.AddRange(segmentTypeArgs)
                        closeArgs = combined.MoveToImmutable()
                    }
                    let closeDiagnosticCount = Diagnostics.Count
                    if TryCloseImportedGenericTypeReceiver(
                        openGenericType,
                        closeArgs,
                        genericSegmentPart,
                        out var closedGenericImported
                    ) {
                        importedClass = closedGenericImported
                        rightPart = genericSegmentTail
                        return true
                    }
                    // Issue #4032: the close can now fail for a reason it has
                    // already EXPLAINED — a type argument that does not satisfy
                    // the open definition's declared constraint (GS0152). The
                    // `invalidGenericType` fallback below exists for the
                    // unexplained case, and its message is "Type 'X' is not
                    // generic" — which for `System.Nullable[string]` is simply
                    // false: `Nullable`1` IS generic, the argument is wrong.
                    // Follow the same convention the type-argument branch above
                    // already uses (snapshot the bag, and treat growth as
                    // "handled") so the accurate diagnostic stands alone.
                    if Diagnostics.Count > closeDiagnosticCount {
                        failureHandled = true
                        return false
                    }
                    if !$scope.TryLookupSourceTypeInPackage(
                        currentPath,
                        genericIdentifier.ValueText,
                        genericArity,
                        out _
                    ) {
                        invalidGenericType = genericIdentifier
                        invalidGenericActualArity = genericArity
                        invalidGenericMember = genericSegmentTail
                    }
                    return false
                }
                if genericSegmentTail == nil && resolvedOpenGeneric {
                    return false
                }
                var qualifiedArities SortedSet[int32]? = nil
                let qualifiedCandidateName = currentPath + "." + genericIdentifier.ValueText
                for arity in $scope.GetClrGenericArities(qualifiedCandidateName) {
                    qualifiedArities ??= SortedSet[int32]()
                    qualifiedArities.Add(arity)
                }
                if currentContainerClrType != nil {
                    for arity in $scope.GetNestedClrGenericArities(
                        currentContainerClrType,
                        genericIdentifier.ValueText
                    ) {
                        qualifiedArities ??= SortedSet[int32]()
                        qualifiedArities.Add(arity)
                    }
                }
                if qualifiedArities != nil {
                    for otherArity in qualifiedArities {
                        if otherArity != genericArity &&
                            (
                                $scope.TryResolveType(qualifiedCandidateName + "`" + otherArity.ToString(), out _) ||
                                    (
                                        currentContainerClrType != nil &&
                                            TryResolveNestedClrTypeForUseSite(
                                                currentContainerClrType,
                                                genericIdentifier.ValueText + "`" + otherArity.ToString(),
                                                out _,
                                                out _
                                            )
                                    )
                            ) {
                            invalidGenericType = genericIdentifier
                            invalidGenericExpectedArity = otherArity
                            invalidGenericActualArity = genericArity
                            invalidGenericArgsLocation = GetTypeReceiverTypeArgumentsLocation(genericSegmentPart)
                            invalidGenericSegment = genericSegmentPart
                            invalidGenericMember = genericSegmentTail
                            return false
                        }
                    }
                }
                if $scope.TryResolveType(currentPath + "." + genericIdentifier.ValueText, out _) ||
                    $scope.TryLookupSourceTypeInPackage(
                        currentPath,
                        genericIdentifier.ValueText,
                        preferredArity: 0,
                        out _
                    ) {
                    invalidGenericType = genericIdentifier
                    invalidGenericActualArity = genericArity
                    invalidGenericSegment = genericSegmentPart
                    invalidGenericMember = genericSegmentTail
                    return false
                }
                // A generic instantiation can never be a further namespace
                // level, so a failed resolution here ends the walk instead of
                // falling through to the plain-segment cases below.
                if TryClassifyQualifiedNamespaceOrPackage(currentPath, out resolvedPrefixIsPackage) {
                    missingType = genericIdentifier
                    resolvedPrefix = currentPath
                }
                return false
            }
            var typeNameSyntax NameExpressionSyntax
            var remainder ExpressionSyntax
            var hasMoreChain bool
            switch currentRight {
                case nested is AccessorExpressionSyntax {
                    if nested.LeftPart is not NameExpressionSyntax leftName {
                        return false
                    }
                    typeNameSyntax = leftName
                    remainder = nested.RightPart
                    hasMoreChain = true
                }
                case ne is NameExpressionSyntax {
                    typeNameSyntax = ne
                    remainder = ne
                    hasMoreChain = false
                }
                case call is CallExpressionSyntax when !call.Identifier.IsMissing {
                    if TryClassifyQualifiedNamespaceOrPackage(currentPath, out resolvedPrefixIsPackage) {
                        missingType = call.Identifier
                        resolvedPrefix = currentPath
                    }
                    return false
                }
                default {
                    return false
                }
            }
            let fullTypeName = currentPath + "." + typeNameSyntax.IdentifierToken.ValueText
            if $scope.TryResolveType(fullTypeName, out var type) {
                importedClass = $scope.CreateImportedClassSymbol(type, typeNameSyntax)
                rightPart = remainder
                return true
            }
            // Not a type. If there's still a chain to consume, treat this segment
            // as another namespace level and keep walking. Otherwise, give up.
            if !hasMoreChain {
                if TryClassifyQualifiedNamespaceOrPackage(currentPath, out resolvedPrefixIsPackage) {
                    missingType = typeNameSyntax.IdentifierToken
                    resolvedPrefix = currentPath
                }
                return false
            }
            if TryClassifyQualifiedNamespaceOrPackage(fullTypeName, out _) {
                currentPath = fullTypeName
                currentRight = remainder
                continue
            }
            if TryClassifyQualifiedNamespaceOrPackage(currentPath, out resolvedPrefixIsPackage) {
                missingType = typeNameSyntax.IdentifierToken
                resolvedPrefix = currentPath
                return false
            }
            currentPath = fullTypeName
            currentRight = remainder
        }
    }

    private func TryClassifyQualifiedNamespaceOrPackage(prefix string, out isPackage bool) bool {
        if $scope.TryMatchSourcePackagePrefix(prefix, out var exactPackage) {
            isPackage = exactPackage
            return true
        }
        if $scope.References?.ContainsNamespace(prefix) == true {
            isPackage = false
            return true
        }
        isPackage = false
        return false
    }

    /// ADR-0225 D3 (#6452): tells whether [`syntax`](paramref) ends at the last source token before the
    /// cut and resolves to an accessible, constraint-valid type, namespace, package, or alias that a
    /// leading-dot member access can continue on the next line.
    private func CanContinueAsMemberAccessTypeOrNamespaceReceiver(syntax ExpressionSyntax) bool {
        if !PrefixBindingContext.IsLastTokenBeforeCut(syntax) {
            return false
        }
        switch syntax {
            case nameSyntax is NameExpressionSyntax {
                return IsMemberAccessTypeOrNamespaceReceiverName(nameSyntax)
            }
            case accessor is AccessorExpressionSyntax when !accessor.IsNullConditional {
                return IsQualifiedMemberAccessTypeOrNamespaceReceiver(accessor)
            }
            case index is IndexExpressionSyntax when !index.IsNullConditional {
                return ProbeReceiverWithoutErrors(
                    () -> TryResolveConstructedGenericTypeReceiver(
                        index,
                        out var constructedStruct,
                        out var constructedInterface,
                        out _
                    ) &&
                        IsSourceTypeChainAccessibleForContinuation(
                            cast[TypeSymbol?](constructedStruct) ?? constructedInterface
                        ) &&
                        AreSourceTypeConstraintsSatisfied(
                            cast[TypeSymbol?](constructedStruct) ?? constructedInterface,
                            index.Location
                        )
                ) ||
                    ProbeReceiverWithoutErrors(
                        () -> TryResolveUserNestedTypeExpression(index, out var nestedIndexType, out _) &&
                            IsSourceTypeChainAccessibleForContinuation(nestedIndexType) &&
                            AreSourceTypeConstraintsSatisfied(nestedIndexType, index.Location)
                    )
            }
            case generic is GenericNameExpressionSyntax {
                return ProbeReceiverWithoutErrors(
                    () -> TryResolveConstructedGenericTypeReceiver(
                        generic,
                        out var constructedStruct,
                        out var constructedInterface,
                        out _
                    ) &&
                        IsSourceTypeChainAccessibleForContinuation(
                            cast[TypeSymbol?](constructedStruct) ?? constructedInterface
                        ) &&
                        AreSourceTypeConstraintsSatisfied(
                            cast[TypeSymbol?](constructedStruct) ?? constructedInterface,
                            generic.Location
                        )
                )
            }
            default {
                return false
            }
        }
    }

    private func ProbeReceiverWithoutErrors(probe() -> bool) bool {
        let mark = Diagnostics.Count
        try {
            return probe() && !Diagnostics.HasErrorSince(mark)
        } finally {
            Diagnostics.TruncateTo(mark)
        }
    }

    private func IsMemberAccessTypeOrNamespaceReceiverName(syntax NameExpressionSyntax) bool {
        let name = syntax.IdentifierToken.ValueText
        if string.IsNullOrEmpty(name) {
            return false
        }
        if binderCtx.TryLookupSourceType(
            $scope,
            name,
            preferredArity: -1,
            getCurrentFunction(),
            out var sourceType,
            out var sourceAmbiguous
        ) &&
            !sourceAmbiguous &&
            IsSourceTypeChainAccessibleForContinuation(sourceType) {
            return true
        }
        if $scope.TryLookupImport(name, out _) {
            return true
        }
        let foundImported = $scope.TryLookupImportedClass(name, declaration: nil, out _, out var importedAmbiguity)
        if importedAmbiguity != nil {
            return false
        }
        if foundImported || ($scope.References != nil && $scope.HasImportedTypeName(name)) {
            return true
        }
        if binderCtx.CurrentTypeParameters != nil && binderCtx.CurrentTypeParameters!!.ContainsKey(name) {
            return true
        }
        if syntax.IdentifierToken.Text == "bytestring" &&
            binderCtx.CanUseIntrinsicAlias($scope, syntax.IdentifierToken, getCurrentFunction(), expression: true) {
            return true
        }
        if TryResolvePredefinedTypeReceiver(name, syntax, out _) {
            return true
        }
        if TryClassifyQualifiedNamespaceOrPackage(name, out _) {
            return true
        }
        return IsContextualBaseKeyword(syntax) && GetEffectiveThisParameter() != nil
    }

    private func IsQualifiedMemberAccessTypeOrNamespaceReceiver(accessor AccessorExpressionSyntax) bool {
        if QualifiedAccessStartsWithValue(accessor) {
            return false
        }
        if ProbeReceiverWithoutErrors(() -> TryResolvePackageQualifiedSourceReceiverForContinuation(accessor)) {
            return true
        }
        if accessor.LeftPart is NameExpressionSyntax headName {
            let head = headName.IdentifierToken.ValueText
            if $scope.TryLookupImport(head, out var matchedImport) {
                if $scope.TryResolveType(matchedImport.Target, out var aliasClrType) &&
                    aliasClrType is {} resolvedAliasClr {
                    if ProbeReceiverWithoutErrors(
                        () -> TryResolveNestedTypeFromAccessorLeft(
                            $scope.CreateImportedClassSymbol(resolvedAliasClr, headName),
                            accessor.RightPart,
                            out _,
                            out _
                        )
                    ) {
                        return true
                    }
                }
                if CanContinueQualifiedClrOrPackagePath(matchedImport.Target, accessor.RightPart) {
                    return true
                }
            }
            if CanContinueQualifiedClrOrPackagePath(head, accessor.RightPart) {
                return true
            }
            if $scope.TryLookupImportedClass(head, declaration: nil, out var importedHead, out var headAmbiguity) &&
                headAmbiguity == nil &&
                importedHead is {} resolvedImportedHead &&
                ProbeReceiverWithoutErrors(
                    () -> TryResolveNestedTypeFromAccessorLeft(resolvedImportedHead, accessor.RightPart, out _, out _)
                ) {
                return true
            }
        } else if accessor.LeftPart is (IndexExpressionSyntax or GenericNameExpressionSyntax) &&
            ProbeReceiverWithoutErrors(
                () -> TryResolveConstructedGenericTypeReceiver(accessor.LeftPart, out _, out _, out var headImported) &&
                    headImported != nil &&
                    TryResolveNestedTypeFromAccessorLeft(headImported, accessor.RightPart, out _, out _)
            ) {
            return true
        }
        if ProbeReceiverWithoutErrors(
            () -> TryResolveQualifiedUserNestedType(accessor, out var nestedSourceType, out _) &&
                IsSourceTypeChainAccessibleForContinuation(nestedSourceType) &&
                AreSourceTypeConstraintsSatisfied(nestedSourceType, accessor.Location)
        ) {
            return true
        }
        return ProbeReceiverWithoutErrors(() -> TryResolveInheritedImportedNestedType(accessor, out _, out _))
    }

    private func TryResolvePackageQualifiedSourceReceiverForContinuation(accessor AccessorExpressionSyntax) bool {
        if !TryResolveQualifiedSourceType(accessor, out var remainder, out var sourceType) {
            return false
        }
        if remainder is NameExpressionSyntax {
            return IsSourceTypeChainAccessibleForContinuation(sourceType)
        }
        if remainder is (IndexExpressionSyntax or GenericNameExpressionSyntax) {
            if ProbeReceiverWithoutErrors(
                () -> TryResolveConstructedGenericTypeReceiver(
                    remainder,
                    out var constructedStruct,
                    out var constructedInterface,
                    out _,
                    out _,
                    resolvedType: sourceType
                ) &&
                    IsSourceTypeChainAccessibleForContinuation(
                        cast[TypeSymbol?](constructedStruct) ?? constructedInterface
                    ) &&
                    AreSourceTypeConstraintsSatisfied(
                        cast[TypeSymbol?](constructedStruct) ?? constructedInterface,
                        remainder.Location
                    )
            ) {
                return true
            }
            return ProbeReceiverWithoutErrors(
                () -> TryResolveUserNestedTypeExpressionCore(
                    remainder,
                    out var nestedIndexType,
                    out _,
                    resolvedHeadDef: sourceType
                ) &&
                    IsSourceTypeChainAccessibleForContinuation(nestedIndexType) &&
                    AreSourceTypeConstraintsSatisfied(nestedIndexType, remainder.Location)
            )
        }
        if remainder is AccessorExpressionSyntax {
            return ProbeReceiverWithoutErrors(
                () -> TryResolveUserNestedTypeExpressionCore(
                    remainder,
                    out var nestedType,
                    out _,
                    resolvedHeadDef: sourceType
                ) &&
                    IsSourceTypeChainAccessibleForContinuation(nestedType) &&
                    AreSourceTypeConstraintsSatisfied(nestedType, remainder.Location)
            )
        }
        return false
    }

    private func CanContinueQualifiedClrOrPackagePath(startPath string, rightPart ExpressionSyntax) bool {
        // Reuse the CLR type-path walker and nested-CLR resolver so constructed generic segments
        // (`glib.Outer[int32].Color`, `System.Environment.SpecialFolder`) enforce constraints and
        // visibility through the same code paths as ordinary member access (#6452).
        if ProbeReceiverWithoutErrors(
            () -> {
                var remaining = rightPart
                if !TryWalkQualifiedClrTypePath(startPath, &remaining, out var resolvedClr) {
                    return false
                }
                if object.ReferenceEquals(resolvedClr.Declaration, remaining) {
                    return true
                }
                return TryResolveNestedTypeFromAccessorLeft(resolvedClr, remaining, out _, out _)
            }
        ) {
            return true
        }
        let segments = List[string]()
        if !TryFlattenQualifiedTailSegments(
            rightPart,
            segments,
            out var trailingGenericSegment,
            out var trailingArity
        ) ||
            segments.Count == 0 {
            return false
        }
        var fullPath = startPath
        for segment in segments {
            fullPath = fullPath + "." + segment
        }
        if trailingArity < 0 && TryClassifyQualifiedNamespaceOrPackage(fullPath, out _) {
            return true
        }
        if trailingGenericSegment is {} genericSegment && trailingArity > 0 {
            let openName = fullPath + "`" + trailingArity.ToString()
            if $scope.TryResolveType(openName, out var openClrType) && openClrType is {} resolvedOpenClr {
                return ProbeReceiverWithoutErrors(
                    () -> TryBindGenericImportSegmentTypeArguments(
                        genericSegment,
                        trailingArity,
                        out var clrTypeArgs
                    ) &&
                        TryCloseImportedGenericTypeReceiver(resolvedOpenClr, clrTypeArgs, genericSegment, out _, out _)
                )
            }
            return false
        }
        return $scope.TryResolveType(fullPath, out _) ||
            (
                $scope.References?.HasTypeNameAtAnyArity(
                    fullPath,
                    $scope.ConsumerAssemblyName,
                    $scope.HasExplicitConsumerAssemblyName
                ) == true
            )
    }

    private func TryFlattenQualifiedTailSegments(
        tail ExpressionSyntax,
        segments List[string],
        out trailingGenericSegment ExpressionSyntax?,
        out trailingArity int32
    ) bool {
        trailingGenericSegment = nil
        trailingArity = -1
        var current ExpressionSyntax = tail
        while current is AccessorExpressionSyntax step {
            if step.IsNullConditional || step.LeftPart is not NameExpressionSyntax leftName {
                return false
            }
            segments.Add(leftName.IdentifierToken.ValueText)
            current = step.RightPart
        }
        if current is NameExpressionSyntax tailName {
            segments.Add(tailName.IdentifierToken.ValueText)
            return true
        }
        if (current is IndexExpressionSyntax or GenericNameExpressionSyntax) &&
            TryGetGenericSegmentNameAndArity(current, out var genericIdent, out var arity) {
            segments.Add(genericIdent.ValueText)
            trailingGenericSegment = current
            trailingArity = arity
            return true
        }
        return false
    }

    private func AreSourceTypeConstraintsSatisfied(type TypeSymbol?, location TextLocation) bool {
        if type is InterfaceSymbol iface {
            let ifaceDef = iface.Definition ?? iface
            return !CheckNestedInterfaceConstraints(
                ifaceDef,
                iface.EnclosingTypeArguments,
                iface.TypeArguments,
                location
            )
        }
        if type is EnumSymbol enumSym {
            let enumDef = enumSym.Definition ?? enumSym
            let enumEnclosingParams = StructSymbol.CollectEnclosingTypeParameters(enumDef)
            if !enumEnclosingParams.IsDefaultOrEmpty &&
                !enumSym.EnclosingTypeArguments.IsDefaultOrEmpty &&
                enumEnclosingParams.Length == enumSym.EnclosingTypeArguments.Length {
                return !Binder.CheckUserGenericTypeClauseConstraints(
                    $scope,
                    Diagnostics,
                    enumEnclosingParams,
                    enumSym.EnclosingTypeArguments,
                    location
                )
            }
            return true
        }
        if type is not StructSymbol s {
            return true
        }
        let def = s.Definition ?? s
        let enclosingParams = StructSymbol.CollectEnclosingTypeParameters(def)
        let ownParams = def.DeclaredTypeParameters
        let hasEnclosing = !enclosingParams.IsDefaultOrEmpty &&
            !s.EnclosingTypeArguments.IsDefaultOrEmpty &&
            enclosingParams.Length == s.EnclosingTypeArguments.Length
        let hasOwn = !ownParams.IsDefaultOrEmpty &&
            !s.TypeArguments.IsDefaultOrEmpty &&
            ownParams.Length == s.TypeArguments.Length
        if !hasEnclosing && !hasOwn {
            return true
        }
        let (checkParams, checkArgs) = if hasEnclosing && hasOwn {
            (enclosingParams.AddRange(ownParams), s.EnclosingTypeArguments.AddRange(s.TypeArguments))
        } else if hasEnclosing {
            (enclosingParams, s.EnclosingTypeArguments)
        } else {
            (ownParams, s.TypeArguments)
        }
        return !Binder.CheckUserGenericTypeClauseConstraints($scope, Diagnostics, checkParams, checkArgs, location)
    }

    private func IsSourceTypeChainAccessibleForContinuation(type TypeSymbol?) bool {
        var current = type
        while current != nil {
            switch current {
                case iface is InterfaceSymbol {
                    let ifaceDef = iface.Definition ?? iface
                    if !IsNestedInterfaceAccessible(ifaceDef) {
                        return false
                    }
                    current = ifaceDef.ContainingType
                }
                case structure is StructSymbol {
                    let structDef = structure.Definition ?? structure
                    if structDef.ContainingType != nil &&
                        !AccessibilityChecker.IsAccessible(
                            structDef.Accessibility,
                            structDef.ContainingType,
                            getCurrentFunction()
                        ) {
                        return false
                    }
                    current = structDef.ContainingType
                }
                case enumSym is EnumSymbol {
                    let enumDef = enumSym.Definition ?? enumSym
                    if enumDef.ContainingType != nil &&
                        !AccessibilityChecker.IsAccessible(
                            enumDef.Accessibility,
                            enumDef.ContainingType,
                            getCurrentFunction()
                        ) {
                        return false
                    }
                    current = enumDef.ContainingType
                }
                default {
                    return true
                }
            }
        }
        return true
    }

    /// Issue #2209: binds the type-argument(s) of a generic-instantiation
    /// segment recognised by (cref:TryGetGenericSegmentNameAndArity),
    /// dispatching to the matching argument shape (index-expression argument or
    /// generic-name type-argument list).
    private func TryBindGenericImportSegmentTypeArguments(
        segment ExpressionSyntax,
        arity int32,
        out typeArgs ImmutableArray[TypeSymbol]
    ) bool {
        switch segment {
            case index is IndexExpressionSyntax {
                return TryBindTypeArgumentExpressions(index.Indices, out typeArgs) && typeArgs.Length == arity
            }
            case generic is GenericNameExpressionSyntax {
                return TryBindGenericSegmentArguments(generic, out typeArgs) && typeArgs.Length == arity
            }
            case CallExpressionSyntax{TypeArgumentList: not nil} call {
                return TryResolveClrConstructionTypeArgs(call.TypeArgumentList!!, out _, out typeArgs, out _) &&
                    typeArgs.Length == arity
            }
            default {
                typeArgs = default(ImmutableArray[TypeSymbol])
                return false
            }
        }
    }

    /// Issue #687 (Option A): when a name resolves to a value but also matches an
    /// in-scope type with the same simple name (an imported/aliased CLR type,
    /// user-defined struct/class, or enum), surface that type so the caller can
    /// apply the C#-style "color color" preference when the right-hand side of
    /// the accessor is a static member of the type.
    private func TryResolveColorColorType(
        name string,
        leftName NameExpressionSyntax?,
        out importedClassSymbol ImportedClassSymbol?,
        out userStructSymbol StructSymbol?,
        out interfaceSymbol InterfaceSymbol?,
        out enumSymbol EnumSymbol?
    ) bool {
        importedClassSymbol = nil
        userStructSymbol = nil
        interfaceSymbol = nil
        enumSymbol = nil
        if binderCtx.TryLookupSourceType(
            $scope,
            name,
            preferredArity: 0,
            getCurrentFunction(),
            out var typeAlias,
            out _
        ) {
            if TryResolveImportedTypeOverride(name, typeAlias, requestedArity: 0, leftName, out var importedOverride) {
                importedClassSymbol = importedOverride
                return true
            }
            if typeAlias is StructSymbol foundStruct {
                userStructSymbol = foundStruct
                return true
            }
            if typeAlias is EnumSymbol foundEnum {
                enumSymbol = foundEnum
                return true
            }
            if typeAlias is InterfaceSymbol foundInterface {
                interfaceSymbol = foundInterface
                return true
            }
        }
        let clrType = lookupType(name)
        if clrType != nil &&
            !object.ReferenceEquals(clrType, TypeSymbol.Void) &&
            MemberLookupHandleQueries.TryGetReflectionType(
                clrType,
                $scope.References,
                out var resolvedClr,
                allowSymbolicErasure: true
            ) {
            importedClassSymbol = $scope.CreateImportedClassSymbol(resolvedClr, leftName)
            return true
        }
        if $scope.TryLookupImportedClass(name, leftName, out var importedClass, out var ambiguity) {
            // Issue #3734: see BindStaticAccessorStep — report the collision at
            // the receiver, keep the first-import-wins answer.
            if ambiguity != nil && leftName != nil {
                Diagnostics.ReportAmbiguousImportedTypeReference(leftName.Location, name, ambiguity)
            }
            importedClassSymbol = importedClass
            return true
        }
        return false
    }

    /// Applies the shared lexical source/import precedence for a simple type receiver.
    private func TryResolveImportedTypeOverride(
        name string,
        sourceType TypeSymbol,
        requestedArity int32,
        declaration ExpressionSyntax?,
        @NotNullWhen(true) out importedType ImportedClassSymbol?
    ) bool {
        if $scope.TryLookupImportedClassByArity(name, requestedArity, declaration, out var candidate) &&
            binderCtx.ImportedTypeOverridesSourceType(
                $scope,
                name,
                sourceType,
                requestedArity,
                getCurrentFunction(),
                candidate.ClassType
            ) {
            importedType = candidate
            return true
        }
        importedType = nil
        return false
    }

    /// Resolves a source type only when it remains visible after applying the
    /// same lexical-inside / explicit-import-outside precedence as ordinary
    /// type receivers.
    private func TryLookupSourceTypeWithImportPrecedence(
        name string,
        preferredArity int32,
        declaration ExpressionSyntax?,
        @NotNullWhen(true) out sourceType TypeSymbol?
    ) bool {
        if !binderCtx.TryLookupSourceType($scope, name, preferredArity, getCurrentFunction(), out sourceType, out _) ||
            TryResolveImportedTypeOverride(name, sourceType, preferredArity, declaration, out _) {
            sourceType = nil
            return false
        }
        return true
    }

    /// Issue #1147 (Facet A): finalizes a "Color Color" member-access CALL whose
    /// receiver name binds to BOTH a value (an in-scope property/field/local/
    /// parameter) and a same-named user struct/class ([`structSym`](paramref)),
    /// when the invoked method name is declared as BOTH an instance and a static
    /// (`shared`) overload. The call is resolved against the unified
    /// instance + static overload set and routed by the selected method's
    /// (cref:FunctionSymbol.IsStatic):
    /// - instance overload → the value is bound as the receiver and the call is dispatched as an ordinary
    /// instance call;
    /// - static overload → the call is bound as a static member call on the type.
    /// Returns `false` (leaving [`result`](paramref) unset)
    /// when the method name is not declared in BOTH buckets, so the existing #687
    /// type path (static-only) and the value/instance path (instance-only) keep
    /// their current behavior unchanged.
    private func TryBindColorColorUnifiedCall(
        structSym StructSymbol,
        leftName NameExpressionSyntax,
        ce CallExpressionSyntax,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        let methodName = ce.Identifier.ValueText
        let instanceGroup = TypeMemberModel.GetMethods(structSym, methodName, MemberQuery.Instance(MemberKinds.Method))
        let staticGroup = TypeMemberModel.GetMethods(structSym, methodName, MemberQuery.Static(MemberKinds.Method))
        // Only intercept the genuinely-ambiguous case: the name is declared as
        // BOTH an instance and a static overload. Otherwise defer to the existing
        // paths so behavior is unchanged.
        if instanceGroup.IsDefaultOrEmpty || staticGroup.IsDefaultOrEmpty {
            return false
        }
        if !overloads.TryAnalyzeCallArgumentLayout(ce.Arguments, out _, out var argumentNames) {
            CallCandidateRecorder.RecordFunctions(instanceGroup.AddRange(staticGroup), structSym)
            overloads.BindCallArgumentsForLayoutRecovery(ce.Arguments)
            result = BoundErrorExpression(nil)
            return true
        }
        let preArgumentsDiagMark = Diagnostics.Count
        let preArgumentsNarrowing = CaptureNarrowingBindSnapshot()
        let probeArgumentsBuilder = ImmutableArray.CreateBuilder[BoundExpression](ce.Arguments.Count)
        for argument in ce.Arguments {
            let argSyntax = OverloadResolver.UnwrapNamedArgumentValue(argument)
            let boundArg = if argSyntax is RefArgumentExpressionSyntax refArg {
                BindRefArgumentExpression(refArg, parameter: nil)
            } else {
                BindArgumentDeferringBranchy(argSyntax)
            }
            ApplySubExpressionNarrowingEffects(argSyntax, boundArg)
            probeArgumentsBuilder.Add(boundArg)
        }
        let probeArguments = probeArgumentsBuilder.ToImmutable()
        let unified = instanceGroup.AddRange(staticGroup)
        let method FunctionSymbol? = overloads.SelectInstanceOverloadOrReport(
            unified,
            probeArguments,
            ce,
            methodName,
            argumentNames,
            structSym
        )
        if method == nil {
            result = BoundErrorExpression(nil)
            return true
        }
        Diagnostics.TruncateTo(preArgumentsDiagMark)
        $scope.RemoveVariablesDeclaredInSpan(ce.SyntaxTree, ce.Span)
        RestoreNarrowingBindSnapshot(preArgumentsNarrowing)
        if method.IsStatic {
            // Static overload selected: bind as a static member call on the type
            // (re-resolves the static group, applying optional/variadic/generic
            // fidelity through the shared static-call finalizer).
            result = BindUserTypeStaticCall(structSym, ce, qualifierSyntax: leftName)
            return true
        }
        // Instance overload selected: materialize the value (property / field /
        // local / parameter) as the receiver in the entry narrowing state, apply
        // its effects, and then bind the arguments.
        let receiver = BindNameExpression(leftName)
        if receiver is BoundErrorExpression {
            result = receiver
            return true
        }
        ApplySubExpressionNarrowingEffects(leftName, receiver)
        let BindSelectedInstanceCall = func() BoundExpression {
            let boundArguments = ImmutableArray.CreateBuilder[BoundExpression](ce.Arguments.Count)
            for argument in ce.Arguments {
                let argSyntax = OverloadResolver.UnwrapNamedArgumentValue(argument)
                recordDeferredArgumentSnapshot?(argSyntax)
                let boundArg = if argSyntax is RefArgumentExpressionSyntax refArg {
                    BindRefArgumentExpression(refArg, parameter: nil)
                } else {
                    BindArgumentDeferringBranchy(argSyntax)
                }
                ApplySubExpressionNarrowingEffects(argSyntax, boundArg)
                boundArguments.Add(boundArg)
            }
            let arguments = boundArguments.ToImmutable()
            var selectedMethod FunctionSymbol? = method
            for var i = 0; i < arguments.Length; i++ {
                if !object.ReferenceEquals(arguments[i].Type, probeArguments[i].Type) {
                    selectedMethod = overloads.SelectInstanceOverloadOrReport(
                        instanceGroup,
                        arguments,
                        ce,
                        methodName,
                        argumentNames,
                        structSym
                    )
                    break
                }
            }
            if selectedMethod == nil {
                return BoundErrorExpression(nil)
            }
            return overloads.BindUserInstanceCall(receiver, selectedMethod, arguments, ce, argumentNames)
        }
        var instanceCall = BindSelectedInstanceCall()
        if verifyCallArgumentsAfterConversions != nil {
            instanceCall = verifyCallArgumentsAfterConversions(ce.Arguments, instanceCall, BindSelectedInstanceCall) ??
                instanceCall
        }
        result = instanceCall
        return true
    }

    /// Issue #687 (Option A): inspects the right-hand side of an accessor chain
    /// to determine whether it would bind as a static member (field, property,
    /// event, nested type, or method) of the supplied type. Used to decide
    /// between the value and type interpretation when a name collides with a
    /// same-named type in scope. When no static member matches, the binder
    /// falls back to the value interpretation so existing instance-access
    /// semantics continue to work unchanged.
    private func RightPartLooksLikeStaticMember(
        importedClassSymbol ImportedClassSymbol?,
        userStructSymbol StructSymbol?,
        interfaceSymbol InterfaceSymbol?,
        enumSymbol EnumSymbol?,
        rightPart ExpressionSyntax
    ) bool {
        if !TryGetAccessorChainHead(rightPart, out var headName, out var isCall) {
            return false
        }
        if importedClassSymbol != nil {
            return HasStaticMember(importedClassSymbol.ClassType, headName, isCall)
        }
        if userStructSymbol != nil {
            return HasUserTypeStaticMember(userStructSymbol, headName, isCall) ||
                IsNestedTypeOf(headName, userStructSymbol)
        }
        if interfaceSymbol != nil {
            return HasUserTypeStaticMember(interfaceSymbol, headName, isCall) ||
                IsNestedTypeOf(headName, interfaceSymbol)
        }
        if enumSymbol != nil {
            return !isCall && enumSymbol.TryGetMember(headName, out _)
        }
        return false
    }

    private func HasStaticMember(clrType Type?, headName string, isCall bool) bool {
        if clrType == nil {
            return false
        }
        if isCall {
            let methods = ClrTypeUtilities.SafeGetMethodsIncludingInterfaces(
                clrType,
                BindingFlags.Public | BindingFlags.Static
            )
            for m in methods {
                if m.Name == headName {
                    return true
                }
            }
            if TryResolveNestedClrTypeForUseSite(clrType, headName, out _, out _) {
                return true
            }
            return false
        }
        if ClrTypeUtilities.SafeGetField(clrType, headName, BindingFlags.Public | BindingFlags.Static) != nil {
            return true
        }
        let prop PropertyInfo? = ClrTypeUtilities.SafeGetProperty(
            clrType,
            headName,
            BindingFlags.Public | BindingFlags.Static
        )
        if prop != nil && prop.GetIndexParameters().Length == 0 {
            return true
        }
        if TryResolveNestedClrTypeForUseSite(clrType, headName, out _, out _) {
            return true
        }
        try {
            if clrType.GetEvent(headName, BindingFlags.Public | BindingFlags.Static) != nil {
                return true
            }
        } catch (Exception) {
            // Defensive: some metadata-load-context types throw on event lookup;
            // treat as "no event" so the binder falls back to instance semantics.
        }
        return false
    }

    private func BindEnumAccessorStep(
        enumSymbol EnumSymbol,
        rightPart ExpressionSyntax,
        qualifierSyntax ExpressionSyntax? = nil
    ) BoundExpression {
        switch rightPart {
            case nested is AccessorExpressionSyntax {
                let head = BindEnumAccessorStep(enumSymbol, nested.LeftPart, qualifierSyntax)
                if head is BoundErrorExpression {
                    return head
                }
                return BindAccessorStep(head, nil, nested.RightPart)
            }
            case ne is NameExpressionSyntax {
                let memberName = ne.IdentifierToken.ValueText
                if enumSymbol.TryGetMember(memberName, out var member) {
                    if binderCtx.ReportIncompatibleCoreUse?(
                        qualifierSyntax?.Location ?? ne.Location,
                        enumSymbol
                    ) == true {
                        return BoundErrorExpression(ne)
                    }
                    // Issue #188 / #175: every read of an `@Obsolete` enum
                    // member surfaces GS0204 at the member-identifier
                    // location (e.g. `Color.Red`).
                    reportObsoleteUseIfApplicable(ne.Location, member, "${enumSymbol.Name}.${member.Name}")
                    let literal = BoundLiteralExpression(nil, member.Value, enumSymbol)
                    literal.RecordStaticEnumQualifier(enumSymbol, ne, member, qualifierSyntax)
                    return literal
                }
                Diagnostics.ReportUndefinedEnumMember(ne.Location, memberName, enumSymbol.Name)
                return BoundErrorExpression(nil)
            }
            default {
                return BoundErrorExpression(nil)
            }
        }
    }

    /// Resolves user struct/class static members (ADR-0053) and nested
    /// construction under the actual enclosing receiver.
    private func BindUserTypeStaticAccessorStep(
        structSym StructSymbol,
        rightPart ExpressionSyntax,
        qualifierSyntax ExpressionSyntax? = nil
    ) BoundExpression {
        let result = BindUserTypeStaticAccessorStepCore(structSym, rightPart, qualifierSyntax)
        RecordStaticTypeQualifier(result, structSym, rightPart, qualifierSyntax)
        return result
    }

    private func IsSourceNestedArityBlocked(container TypeSymbol, name string, arity int32) bool {
        let _ = $scope.TryLookupNestedTypeAliasInHierarchy(container, name, arity, out _, out _, out var blocked)
        return blocked
    }

    private func BindUserTypeStaticAccessorStepCore(
        structSym StructSymbol,
        rightPart ExpressionSyntax,
        qualifierSyntax ExpressionSyntax? = nil
    ) BoundExpression {
        switch rightPart {
            case nested is AccessorExpressionSyntax {
                let importedBaseType = TypeMemberModel.GetNearestImportedBase(structSym)
                let hasImportedBase = MemberLookupHandleQueries.HasImportedClrMemberSurface(importedBaseType)
                if TryResolveNestedTypeChainUnderReceiver(
                    structSym,
                    nested.LeftPart,
                    out var innerStruct,
                    out var innerEnum,
                    out var innerInterface,
                    out var nestedFailureHandled,
                    out var nestedBlockedByHiding,
                    exactArityOnly: hasImportedBase
                ) {
                    if innerEnum != nil {
                        return BindEnumAccessorStep(innerEnum, nested.RightPart, nested.LeftPart)
                    }
                    if innerInterface != nil {
                        return BindInterfaceStaticAccessorStep(innerInterface, nested.RightPart, nested.LeftPart)
                    }
                    return if innerStruct != nil {
                        BindUserTypeStaticAccessorStep(innerStruct, nested.RightPart, nested.LeftPart)
                    } else {
                        cast[BoundExpression](BoundErrorExpression(nil))
                    }
                }
                if nestedFailureHandled {
                    return BindFailedReceiverAccessRecovery(nested, nested.RightPart)
                }
                if importedBaseType != nil &&
                    MemberLookupHandleQueries.TryGetReflectionType(
                        importedBaseType,
                        $scope.References,
                        out var importedBase,
                        allowSymbolicErasure: true
                    ) {
                    if !nestedBlockedByHiding {
                        let importedBaseSymbol = CreateInheritedImportedClassSymbol(importedBaseType, nested.LeftPart)
                        if TryResolveNestedTypeFromAccessorLeft(
                            importedBaseSymbol,
                            nested.LeftPart,
                            out var importedNested,
                            out var importedNestedFailureHandled,
                            sourceContainer: structSym
                        ) {
                            importedNested = CloseImportedNestedType(
                                importedBase,
                                importedNested,
                                nested.LeftPart,
                                importedBaseSymbol.SymbolicReceiver,
                                importedBaseSymbol.ConstructedReceiver
                            )
                            return BindAccessorStep(receiver: nil, importedNested, nested.RightPart, nested.LeftPart)
                        }
                        if importedNestedFailureHandled {
                            return BindFailedReceiverAccessRecovery(nested, nested.RightPart)
                        }
                    }
                    // No matching imported CLR nested type (or blocked by source hiding): re-run
                    // source lookup with full fallback and wrong-arity/not-generic diagnostics (#6289).
                    if TryResolveNestedTypeChainUnderReceiver(
                        structSym,
                        nested.LeftPart,
                        out var fallbackStruct,
                        out var fallbackEnum,
                        out var fallbackInterface,
                        out var fallbackFailureHandled
                    ) {
                        if fallbackEnum != nil {
                            return BindEnumAccessorStep(fallbackEnum, nested.RightPart, nested.LeftPart)
                        }
                        if fallbackInterface != nil {
                            return BindInterfaceStaticAccessorStep(fallbackInterface, nested.RightPart, nested.LeftPart)
                        }
                        return if fallbackStruct != nil {
                            BindUserTypeStaticAccessorStep(fallbackStruct, nested.RightPart, nested.LeftPart)
                        } else {
                            cast[BoundExpression](BoundErrorExpression(nil))
                        }
                    }
                    if fallbackFailureHandled {
                        return BindFailedReceiverAccessRecovery(nested, nested.RightPart)
                    }
                }
                let head = BindUserTypeStaticAccessorStep(structSym, nested.LeftPart, qualifierSyntax)
                if head is BoundErrorExpression {
                    return head
                }
                if nested.IsNullConditional {
                    return BindNullConditionalAccessExpressionCore(head, nested.RightPart, nested.DotToken.Location)
                }
                return BindAccessorStep(head, nil, nested.RightPart, nested.LeftPart)
            }
            case ce is CallExpressionSyntax {
                // Resolve exact-arity source nested types first, then exact-arity inherited CLR
                // nested types before falling back to a different-arity source namesake (#6289).
                let importedBaseType = TypeMemberModel.GetNearestImportedBase(structSym)
                let callExplicitArity = ce.TypeArgumentList?.Arguments.Count ?? -1
                if importedBaseType != nil && MemberLookupHandleQueries.HasImportedClrMemberSurface(importedBaseType) {
                    let exactArity = if callExplicitArity >= 0 { callExplicitArity } else { 0 }
                    if TryResolveNestedTypeChainUnderReceiver(
                        structSym,
                        NameExpressionSyntax(ce.SyntaxTree, ce.Identifier),
                        out var exactSourceStruct,
                        out var exactSourceEnum,
                        out _,
                        out _,
                        out var callBlockedByHiding,
                        exactArity,
                        exactArityOnly: true
                    ) {
                        if exactSourceStruct != nil {
                            return overloads.BindCallExpression(ce, exactSourceStruct)
                        }
                        if exactSourceEnum != nil {
                            if ce.Arguments.Count != 1 {
                                Diagnostics.ReportWrongArgumentCount(
                                    ce.Location,
                                    exactSourceEnum.Name,
                                    1,
                                    ce.Arguments.Count
                                )
                                return BoundErrorExpression(ce)
                            }
                            return overloads.BindCallExpression(ce, exactSourceEnum)
                        }
                    }
                    if !callBlockedByHiding {
                        let importedBaseSymbol = CreateInheritedImportedClassSymbol(
                            importedBaseType,
                            NameExpressionSyntax(ce.SyntaxTree, ce.Identifier)
                        )
                        if TryResolveClosedNestedClrType(
                            importedBaseSymbol,
                            ce.Identifier.ValueText,
                            ce.TypeArgumentList,
                            ce.Identifier.Location,
                            out _,
                            out _,
                            out _,
                            out var importedCtorConstraintFailed,
                            out var importedCtorTypeArgsFailed,
                            honorStaticMemberHiding: true
                        ) {
                            if TryBindNestedTypeConstructorCall(importedBaseSymbol, ce, out var importedNestedCtor) {
                                return importedNestedCtor
                            }
                        } else if importedCtorConstraintFailed || importedCtorTypeArgsFailed {
                            BindCallArgumentsForErrorRecovery(ce.Arguments)
                            let error = BoundErrorExpression(ce)
                            binderCtx.CompleteCall(error, ce.Arguments)
                            return error
                        } else if ce.TypeArgumentList is {} suppliedCallTypeArgs &&
                            TryFindNestedClrTypeExpectedArity(
                                importedBaseSymbol,
                                ce.Identifier.ValueText,
                                suppliedCallTypeArgs.Arguments.Count,
                                out var clrExpectedArity,
                                isArityBlocked: (candidateArity int32) -> IsSourceNestedArityBlocked(
                                    structSym,
                                    ce.Identifier.ValueText,
                                    candidateArity
                                ),
                                honorStaticMemberHiding: true
                            ) &&
                            clrExpectedArity > 0 {
                            let sourceGenericArity = $scope.GetNestedGenericTypeArityInHierarchy(
                                structSym,
                                ce.Identifier.ValueText,
                                suppliedCallTypeArgs.Arguments.Count
                            )
                            if sourceGenericArity == 0 || clrExpectedArity < sourceGenericArity {
                                BindTypeArgumentsForRejectionRecovery(ce)
                                BindCallArgumentsForErrorRecovery(ce.Arguments)
                                Diagnostics.ReportWrongTypeArgumentCount(
                                    suppliedCallTypeArgs.Location,
                                    ce.Identifier.ValueText,
                                    clrExpectedArity,
                                    suppliedCallTypeArgs.Arguments.Count
                                )
                                let error = BoundErrorExpression(ce)
                                binderCtx.CompleteCall(error, ce.Arguments)
                                return error
                            }
                        }
                    }
                }
                // Resolve the nested owner before treating the name as a shared
                // method. Leave its own arguments to the constructor binder so
                // explicit arguments and inference retain the enclosing vector.
                if TryResolveNestedTypeChainUnderReceiver(
                    structSym,
                    NameExpressionSyntax(ce.SyntaxTree, ce.Identifier),
                    out var nestedConstructorType,
                    out var nestedConversionType,
                    out _,
                    callExplicitArity
                ) {
                    if nestedConstructorType != nil {
                        return overloads.BindCallExpression(ce, nestedConstructorType)
                    }
                    // Enums use the same explicit conversion as an unqualified
                    // T(value), retaining the resolved owner rather than a homonym.
                    if nestedConversionType != nil {
                        if ce.TypeArgumentList is {} typeArgumentList {
                            // A same-named generic nested type gets GS0148 with its arity (#6203).
                            Diagnostics.ReportWrongTypeArgumentCount(
                                typeArgumentList.Location,
                                nestedConversionType.Name,
                                $scope.GetSameNamedGenericTypeArity(
                                    nestedConversionType,
                                    ce.Identifier.ValueText,
                                    typeArgumentList.Arguments.Count
                                ),
                                typeArgumentList.Arguments.Count
                            )
                            return BoundErrorExpression(ce)
                        }
                        if ce.Arguments.Count != 1 {
                            Diagnostics.ReportWrongArgumentCount(
                                ce.Location,
                                nestedConversionType.Name,
                                1,
                                ce.Arguments.Count
                            )
                            return BoundErrorExpression(ce)
                        }
                        return overloads.BindCallExpression(ce, nestedConversionType)
                    }
                }
                return BindUserTypeStaticCall(structSym, ce, qualifierSyntax: qualifierSyntax)
            }
            case ObjectCreationExpressionSyntax{Target: {} target} creation {
                return BindObjectInitializerSuffix(
                    creation,
                    BindUserTypeStaticAccessorStep(structSym, target, qualifierSyntax)
                )
            }
            case CollectionInitializerExpressionSyntax{Target: {} target} collection {
                return BindCollectionInitializerSuffix(
                    collection,
                    BindUserTypeStaticAccessorStep(structSym, target, qualifierSyntax)
                )
            }
            case structLiteral is StructLiteralExpressionSyntax {
                return BindQualifiedNestedStructLiteral(structSym, structLiteral)
            }
            case ne is NameExpressionSyntax {
                return BindUserTypeStaticMemberAccess(structSym, ne)
            }
            case ix is IndexExpressionSyntax {
                let indexTarget = BindUserTypeStaticAccessorStep(structSym, ix.Target, qualifierSyntax)
                return BindPostfix(indexTarget, ix)
            }
            default {
                return BoundErrorExpression(nil)
            }
        }
    }

    /// Issue #1537: binds a composite literal naming a type nested inside a
    /// CONSTRUCTED generic enclosing type
    /// (`Outer[int32].Middle[string]{…}`, `Box[int32].Tag{…}`). The
    /// nested type is resolved under [`outerConstructed`](paramref)'s
    /// definition, and the enclosing construction's flattened type arguments
    /// (its own enclosing arguments followed by its own arguments, outermost
    /// first — aligned with (cref:StructSymbol.CollectEnclosingTypeParameters(TypeSymbol)))
    /// are threaded onto the constructed nested symbol so member types
    /// substitute the enclosing parameters and the emitter encodes the reified
    /// nested type. Generalizes to arbitrary depth: at each level the outer
    /// segment already carries the flattened arguments of everything above it.
    /// @param outerConstructed The constructed generic enclosing segment (e.g. `Outer[int32]`).
    /// @param structLiteral The nested composite literal (e.g. `Middle[string]{…}`).
    /// @returns The bound nested struct literal, or a bound error expression.
    private func BindQualifiedNestedStructLiteral(
        outerConstructed TypeSymbol,
        structLiteral StructLiteralExpressionSyntax
    ) BoundExpression {
        let typeName = structLiteral.TypeIdentifier.ValueText
        let explicitArity = if structLiteral.TypeArgumentList != nil {
            structLiteral.TypeArgumentList!!.Arguments.Count
        } else {
            -1
        }
        let exactProbeArity = if explicitArity >= 0 { explicitArity } else { 0 }
        var nestedType TypeSymbol? = nil
        var declaringContainer TypeSymbol? = nil
        // Try exact arity (including arity 0 for unannotated literals) across source and imported
        // bases before permitting generic inference or falling back to a different-arity namesake (#6289).
        var foundSource = $scope.TryLookupNestedTypeAliasInHierarchy(
            outerConstructed,
            typeName,
            exactProbeArity,
            out nestedType,
            out declaringContainer,
            out var blockedByHiding
        )
        if !foundSource {
            if !blockedByHiding &&
                outerConstructed is StructSymbol outerStruct &&
                TypeMemberModel.GetNearestImportedBase(outerStruct) is {} importedBaseType &&
                MemberLookupHandleQueries.HasImportedClrMemberSurface(importedBaseType) {
                let importedBaseSymbol = CreateInheritedImportedClassSymbol(importedBaseType, structLiteral)
                if TryResolveClosedNestedClrType(
                    importedBaseSymbol,
                    typeName,
                    structLiteral.TypeArgumentList,
                    structLiteral.TypeIdentifier.Location,
                    out var nestedLiteralClrType,
                    out var nestedLiteralOpenDef,
                    out var nestedLiteralSymbolicArgs,
                    out var nestedLiteralConstraintFailed,
                    out var nestedLiteralTypeArgsFailed
                ) {
                    return BindImportedTypeLiteralExpression(
                        structLiteral,
                        nestedLiteralClrType,
                        if nestedLiteralOpenDef != nil && !nestedLiteralSymbolicArgs.IsDefaultOrEmpty {
                            ImportedTypeSymbol.GetConstructed(
                                nestedLiteralClrType,
                                nestedLiteralOpenDef,
                                nestedLiteralSymbolicArgs
                            )
                        } else {
                            nil
                        }
                    )
                }
                if nestedLiteralConstraintFailed || nestedLiteralTypeArgsFailed {
                    let error = BoundErrorExpression(structLiteral)
                    CollectFailedStructLiteralBody(structLiteral, error)
                    return error
                }
                if structLiteral.TypeArgumentList is {} suppliedImportedTypeArguments &&
                    TryFindNestedClrTypeExpectedArity(
                        importedBaseSymbol,
                        typeName,
                        suppliedImportedTypeArguments.Arguments.Count,
                        out var clrExpectedArity,
                        isArityBlocked: (candidateArity int32) -> IsSourceNestedArityBlocked(
                            outerConstructed,
                            typeName,
                            candidateArity
                        )
                    ) {
                    let sourceExpectedArity = $scope.GetNestedGenericTypeArityInHierarchy(
                        outerConstructed,
                        typeName,
                        suppliedImportedTypeArguments.Arguments.Count
                    )
                    let bestExpectedArity = if sourceExpectedArity > 0 &&
                        (clrExpectedArity == 0 || sourceExpectedArity < clrExpectedArity) {
                        sourceExpectedArity
                    } else {
                        clrExpectedArity
                    }
                    return RejectStructLiteralInvalidTypeArguments(
                        structLiteral,
                        structLiteral,
                        typeName,
                        bestExpectedArity
                    )
                }
            }
            if explicitArity < 0 {
                foundSource = $scope.TryLookupNestedTypeAliasInHierarchy(
                    outerConstructed,
                    typeName,
                    -1,
                    out nestedType,
                    out declaringContainer
                )
            }
        }
        if !foundSource {
            if structLiteral.TypeArgumentList is {} suppliedTypeArguments &&
                $scope.TryLookupNestedTypeAliasInHierarchy(outerConstructed, typeName, -1, out _, out _) {
                let expectedArity = $scope.GetNestedGenericTypeArityInHierarchy(
                    outerConstructed,
                    typeName,
                    suppliedTypeArguments.Arguments.Count
                )
                return RejectStructLiteralInvalidTypeArguments(structLiteral, structLiteral, typeName, expectedArity)
            }
            Diagnostics.ReportUnableToFindType(structLiteral.TypeIdentifier.Location, typeName)
            return BoundErrorExpression(nil)
        }
        if nestedType is not StructSymbol nestedStructDef {
            Diagnostics.ReportUnableToFindType(structLiteral.TypeIdentifier.Location, typeName)
            return BoundErrorExpression(nil)
        }
        // The enclosing construction already flattens its own enclosing chain in
        // EnclosingTypeArguments; append its own TypeArguments so the nested
        // type sees the full outermost-first vector.
        let enclosingArgs = FlattenConstructedEnclosingArguments(declaringContainer!!)
        return BindStructLiteralExpression(structLiteral, nestedStructDef.Definition ?? nestedStructDef, enclosingArgs)
    }

    /// Issue #1537: resolves a nested-type-naming expression evaluated UNDER a
    /// constructed generic receiver — e.g. `Middle[string]` (or the deeper
    /// `Middle[string].Deeper[y]`) under a receiver `Outer[int32]` —
    /// to the constructed nested type symbol, threading the receiver's flattened
    /// enclosing arguments plus each intervening segment's own arguments so the
    /// deepest segment carries the full outermost-first argument vector
    /// (`Outer`1+Middle`2<int32, string>`). Returns `false`
    /// (without diagnostics) when the expression does not name a nested type of
    /// the receiver, so the caller can fall back to the value/static-member path.
    /// @param receiver The constructed generic receiver the chain is nested under.
    /// @param typeExpr The nested-type-naming expression.
    /// @param constructedStruct The resolved constructed nested struct on success.
    /// @param constructedEnum The resolved constructed nested enum on success.
    /// @param constructedInterface The resolved constructed nested interface on success.
    /// @param preferredArity A terminal constructor's own arity, or -1 when inferred.
    /// @returns Whether the expression named a nested type of the receiver.
    private func TryResolveNestedTypeChainUnderReceiver(
        receiver TypeSymbol,
        typeExpr ExpressionSyntax,
        out constructedStruct StructSymbol?,
        out constructedEnum EnumSymbol?,
        out constructedInterface InterfaceSymbol?,
        preferredArity int32 = -1
    ) bool -> TryResolveNestedTypeChainUnderReceiver(
        receiver,
        typeExpr,
        out constructedStruct,
        out constructedEnum,
        out constructedInterface,
        out _,
        preferredArity
    )

    private func TryResolveNestedTypeChainUnderReceiver(
        receiver TypeSymbol,
        typeExpr ExpressionSyntax,
        out constructedStruct StructSymbol?,
        out constructedEnum EnumSymbol?,
        out constructedInterface InterfaceSymbol?,
        out failureHandled bool,
        preferredArity int32 = -1,
        exactArityOnly bool = false
    ) bool -> TryResolveNestedTypeChainUnderReceiver(
        receiver,
        typeExpr,
        out constructedStruct,
        out constructedEnum,
        out constructedInterface,
        out failureHandled,
        out _,
        preferredArity,
        exactArityOnly
    )

    private func TryResolveNestedTypeChainUnderReceiver(
        receiver TypeSymbol,
        typeExpr ExpressionSyntax,
        out constructedStruct StructSymbol?,
        out constructedEnum EnumSymbol?,
        out constructedInterface InterfaceSymbol?,
        out failureHandled bool,
        out blockedByHiding bool,
        preferredArity int32 = -1,
        exactArityOnly bool = false
    ) bool {
        constructedStruct = nil
        constructedEnum = nil
        constructedInterface = nil
        failureHandled = false
        blockedByHiding = false
        let shapes = List[(Name string, ExplicitArity int32, Syntax ExpressionSyntax)]()
        if !TryFlattenUserTypeExpressionShapes(typeExpr, shapes) || shapes.Count == 0 {
            return false
        }
        var enclosingArgs = FlattenConstructedEnclosingArguments(receiver)
        var container TypeSymbol = receiver
        for var i = 0; i < shapes.Count; i++ {
            let shape = shapes[i]
            let arity = if shape.ExplicitArity >= 0 {
                shape.ExplicitArity
            } else if i == shapes.Count - 1 {
                if exactArityOnly && preferredArity < 0 {
                    0
                } else {
                    preferredArity
                }
            } else if exactArityOnly {
                0
            } else {
                -1
            }
            let constructorArity = !exactArityOnly &&
                i == shapes.Count - 1 &&
                shape.ExplicitArity < 0 &&
                preferredArity >= 0
            var nested TypeSymbol? = nil
            var resolvedOwner TypeSymbol? = nil
            if $scope.TryLookupNestedTypeAliasInHierarchy(
                container,
                shape.Name,
                arity,
                out nested,
                out resolvedOwner,
                out var stepBlockedByHiding
            ) {
                enclosingArgs = FlattenConstructedEnclosingArguments(resolvedOwner)
            } else if exactArityOnly {
                blockedByHiding = stepBlockedByHiding
                return false
            } else if constructorArity {
                // Filter by arity across the hierarchy first (#6289). When no exact arity exists,
                // prefer a reachable generic nested type in the hierarchy so GS0148 names its real
                // arity before falling back to a non-generic namesake (GS0643).
                let expectedArity = if arity > 0 {
                    $scope.GetNestedGenericTypeArityInHierarchy(container, shape.Name, arity)
                } else {
                    0
                }
                if expectedArity > 0 &&
                    $scope.TryLookupNestedTypeAliasInHierarchy(
                        container,
                        shape.Name,
                        expectedArity,
                        out nested,
                        out resolvedOwner
                    ) {
                    enclosingArgs = FlattenConstructedEnclosingArguments(resolvedOwner)
                } else if $scope.TryLookupNestedTypeAliasInHierarchy(
                    container,
                    shape.Name,
                    -1,
                    out nested,
                    out resolvedOwner
                ) {
                    enclosingArgs = FlattenConstructedEnclosingArguments(resolvedOwner)
                } else {
                    return false
                }
            } else {
                if shape.ExplicitArity > 0 &&
                    !HasUserTypeStaticMember(container, shape.Name, isCall: false) &&
                    $scope.TryLookupNestedTypeAliasInHierarchy(container, shape.Name, -1, out _, out _) {
                    BindTypeArgumentsForRejectionRecovery(shape.Syntax)
                    let expectedArity = $scope.GetNestedGenericTypeArityInHierarchy(container, shape.Name, arity)
                    if expectedArity == 0 {
                        Diagnostics.ReportTypeNotGeneric(GetTypeReceiverIdentifierLocation(shape.Syntax), shape.Name)
                    } else {
                        Diagnostics.ReportWrongTypeArgumentCount(
                            GetTypeReceiverTypeArgumentsLocation(shape.Syntax),
                            shape.Name,
                            expectedArity,
                            arity
                        )
                    }
                    failureHandled = true
                }
                return false
            }
            var segmentArgs = default(ImmutableArray[TypeSymbol])
            if shape.ExplicitArity > 0 {
                let typeArgDiagMark = Diagnostics.Count
                if !TryBindGenericImportSegmentTypeArguments(shape.Syntax, shape.ExplicitArity, out segmentArgs) {
                    if HasUserTypeStaticMember(container, shape.Name, isCall: false) {
                        Diagnostics.TruncateTo(typeArgDiagMark)
                        return false
                    }
                    if Diagnostics.Count > typeArgDiagMark {
                        failureHandled = true
                    }
                    return false
                }
            }
            if ReportByRefLikeSourceTypeArguments(segmentArgs, shape.Syntax) {
                failureHandled = true
                return false
            }
            if nested is EnumSymbol nestedEnum {
                if i < shapes.Count - 1 {
                    return false
                }
                constructedEnum = if !enclosingArgs.IsDefaultOrEmpty {
                    EnumSymbol.ConstructNested(nestedEnum.Definition ?? nestedEnum, enclosingArgs)
                } else {
                    nestedEnum.Definition ?? nestedEnum
                }
                if binderCtx.HasUnclosedEnclosingTypeParameters(constructedEnum, getCurrentFunction()) {
                    constructedEnum = nil
                    return false
                }
                return true
            }
            if nested is InterfaceSymbol nestedInterface {
                let ifaceDef = nestedInterface.Definition ?? nestedInterface
                let ownIfaceArgs = segmentArgs
                if binderCtx.HasUnclosedOwnTypeParameters(ifaceDef, ownIfaceArgs, getCurrentFunction()) {
                    return false
                }
                if !IsNestedInterfaceAccessible(ifaceDef) {
                    Diagnostics.ReportMemberInaccessible(
                        typeExpr.Location,
                        ifaceDef.Name,
                        (ifaceDef.ContainingType ?? container).Name,
                        ifaceDef.Accessibility
                    )
                    failureHandled = true
                    return false
                }
                if CheckNestedInterfaceConstraints(ifaceDef, enclosingArgs, ownIfaceArgs, typeExpr.Location) {
                    failureHandled = true
                    return false
                }
                let currentInterface = if !enclosingArgs.IsDefaultOrEmpty && !ownIfaceArgs.IsDefaultOrEmpty {
                    InterfaceSymbol.ConstructNestedGeneric(
                        ifaceDef,
                        enclosingArgs,
                        ownIfaceArgs,
                        $scope.References!!.MapClrTypeToReferences
                    )
                } else if !enclosingArgs.IsDefaultOrEmpty {
                    InterfaceSymbol.ConstructNested(ifaceDef, enclosingArgs, $scope.References!!.MapClrTypeToReferences)
                } else if !ownIfaceArgs.IsDefaultOrEmpty {
                    InterfaceSymbol.Construct(ifaceDef, ownIfaceArgs, $scope.References!!.MapClrTypeToReferences)
                } else {
                    ifaceDef
                }
                if i == shapes.Count - 1 {
                    if binderCtx.HasUnclosedEnclosingTypeParameters(currentInterface, getCurrentFunction()) {
                        return false
                    }
                    constructedInterface = currentInterface
                    return true
                }
                enclosingArgs = FlattenConstructedEnclosingArguments(currentInterface!!)
                container = currentInterface!!
                continue
            }
            if nested is not StructSymbol nestedStruct {
                return false
            }
            let def = nestedStruct.Definition ?? nestedStruct
            let ownArgs = segmentArgs
            if !enclosingArgs.IsDefaultOrEmpty && !ownArgs.IsDefaultOrEmpty {
                constructedStruct = StructSymbol.ConstructNestedGeneric(
                    def,
                    enclosingArgs,
                    ownArgs,
                    $scope.References!!.MapClrTypeToReferences
                )
            } else if !enclosingArgs.IsDefaultOrEmpty {
                constructedStruct = StructSymbol.ConstructNested(
                    def,
                    enclosingArgs,
                    $scope.References!!.MapClrTypeToReferences
                )
            } else if !ownArgs.IsDefaultOrEmpty {
                constructedStruct = StructSymbol.Construct(def, ownArgs, $scope.References!!.MapClrTypeToReferences)
            } else {
                constructedStruct = def
            }
            if i == shapes.Count - 1 {
                if binderCtx.HasUnclosedEnclosingTypeParameters(constructedStruct, getCurrentFunction()) {
                    constructedStruct = nil
                    return false
                }
                return true
            }
            // Inherited nested lookup needs the constructed owner at every
            // level, not just the accumulated arguments of its definition.
            enclosingArgs = FlattenConstructedEnclosingArguments(constructedStruct!!)
            container = constructedStruct!!
            constructedStruct = nil
        }
        return false
    }

    /// ADR-0089 / issue #1030: resolves `IName.StaticField` qualified
    /// access against an interface's static *state* (storage or const fields).
    /// Interface static fields have no per-implementer shape — they are plain
    /// CLR static fields on the interface TypeDef — so a read/write binds to a
    /// static (`receiver: null`) (cref:BoundFieldAccessExpression)
    /// with a `null` declaring struct (the emitter resolves the field by
    /// symbol identity). Non-field members fall through to an error.
    /// @param interfaceSym The interface receiver.
    /// @param rightPart The member being accessed.
    /// @returns The bound access, or a bound error expression.
    private func BindInterfaceStaticAccessorStep(
        interfaceSym InterfaceSymbol,
        rightPart ExpressionSyntax,
        qualifierSyntax ExpressionSyntax? = nil
    ) BoundExpression {
        let result = BindInterfaceStaticAccessorStepCore(interfaceSym, rightPart, qualifierSyntax)
        RecordStaticTypeQualifier(result, interfaceSym, rightPart, qualifierSyntax)
        return result
    }

    private func BindInterfaceStaticAccessorStepCore(
        interfaceSym InterfaceSymbol,
        rightPart ExpressionSyntax,
        qualifierSyntax ExpressionSyntax? = nil
    ) BoundExpression {
        // Issue #1030: a constructed generic interface (`IBox[int32]`) does not
        // re-declare its static fields — they live on the open definition. Look
        // the field up there, but keep `interfaceSym` (the constructed or open
        // symbol) as the carried owner so the emitter parents the field
        // reference at the correct TypeSpec and the interpreter keys storage per
        // construction.
        let fieldOwner = interfaceSym.Definition ?? interfaceSym
        switch rightPart {
            case ce is CallExpressionSyntax {
                if TryResolveNestedTypeChainUnderReceiver(
                    interfaceSym,
                    NameExpressionSyntax(ce.SyntaxTree, ce.Identifier),
                    out var nestedConstructorType,
                    out var nestedConversionType,
                    out _,
                    ce.TypeArgumentList?.Arguments.Count ?? -1
                ) {
                    if nestedConstructorType != nil {
                        return overloads.BindCallExpression(ce, nestedConstructorType)
                    }
                    if nestedConversionType != nil {
                        if ce.TypeArgumentList is {} typeArgList {
                            // A same-named generic nested type gets GS0148 with its arity (#6203).
                            Diagnostics.ReportWrongTypeArgumentCount(
                                typeArgList.Location,
                                nestedConversionType.Name,
                                $scope.GetSameNamedGenericTypeArity(
                                    nestedConversionType,
                                    ce.Identifier.ValueText,
                                    typeArgList.Arguments.Count
                                ),
                                typeArgList.Arguments.Count
                            )
                            return BoundErrorExpression(ce)
                        }
                        if ce.Arguments.Count != 1 {
                            Diagnostics.ReportWrongArgumentCount(
                                ce.Location,
                                nestedConversionType.Name,
                                1,
                                ce.Arguments.Count
                            )
                            return BoundErrorExpression(ce)
                        }
                        return overloads.BindCallExpression(ce, nestedConversionType)
                    }
                }
                return BindUserTypeStaticCall(interfaceSym, ce, qualifierSyntax: qualifierSyntax)
            }
            case structLiteral is StructLiteralExpressionSyntax {
                return BindQualifiedNestedStructLiteral(interfaceSym, structLiteral)
            }
            case ne is NameExpressionSyntax {
                return BindInterfaceStaticMemberAccess(interfaceSym, fieldOwner, ne)
            }
            case nested is AccessorExpressionSyntax {
                if TryResolveNestedTypeChainUnderReceiver(
                    interfaceSym,
                    nested.LeftPart,
                    out var innerStruct,
                    out var innerEnum,
                    out var innerInterface,
                    out var nestedFailureHandled
                ) {
                    if innerEnum != nil {
                        return BindEnumAccessorStep(innerEnum, nested.RightPart, nested.LeftPart)
                    }
                    if innerInterface != nil {
                        return BindInterfaceStaticAccessorStep(innerInterface, nested.RightPart, nested.LeftPart)
                    }
                    return if innerStruct != nil {
                        BindUserTypeStaticAccessorStep(innerStruct, nested.RightPart, nested.LeftPart)
                    } else {
                        cast[BoundExpression](BoundErrorExpression(nil))
                    }
                }
                if nestedFailureHandled {
                    return BindFailedReceiverAccessRecovery(nested, nested.RightPart)
                }
                let head = BindInterfaceStaticAccessorStep(interfaceSym, nested.LeftPart, qualifierSyntax)
                if head is BoundErrorExpression {
                    return head
                }
                return BindAccessorStep(head, nil, nested.RightPart, nested.LeftPart)
            }
            default {
                return BoundErrorExpression(nil)
            }
        }
    }

    /// Issue #1433: resolves `IName.member` in non-call position against an
    /// interface's static members. A static field reads to a static
    /// (cref:BoundFieldAccessExpression) (issue #1030); a static
    /// (`shared`) method named here is a method group with a null receiver
    /// (overload selection deferred to the conversion classifier), mirroring the
    /// struct/class path in (cref:BindUserTypeStaticMemberAccess).
    /// @param interfaceSym The interface receiver (constructed or open).
    /// @param fieldOwner The interface definition owning static fields.
    /// @param ne The member being accessed.
    /// @returns The bound access, or a bound error expression.
    private func BindInterfaceStaticMemberAccess(
        interfaceSym InterfaceSymbol,
        fieldOwner InterfaceSymbol,
        ne NameExpressionSyntax
    ) BoundExpression {
        let memberName = ne.IdentifierToken.ValueText
        let field FieldSymbol? = fieldOwner.GetStaticField(memberName)
        if field != nil {
            if !AccessibilityChecker.IsAccessible(field.Accessibility, fieldOwner, function) {
                Diagnostics.ReportMemberInaccessible(ne.Location, field.Name, fieldOwner.Name, field.Accessibility)
            }
            let fieldType = interfaceSym.SubstituteMemberType(field.Type)
            return BoundFieldAccessExpression(
                nil,
                field,
                interfaceSym,
                if object.ReferenceEquals(fieldType, field.Type) { default(TypeSymbol?) } else { fieldType }
            )
        }
        // Issue #1433: a default-bodied static (`shared`) property on the
        // interface (ADR-0089 / issue #1019) read in non-call position. Static
        // interface properties are modeled as static-virtual accessor methods,
        // not on a `StaticProperties` bucket, so a direct read is lowered to a
        // call of the getter MethodDef — reusing the static-method-call emit
        // path. Only a concrete (non-abstract, default-bodied) getter can be
        // invoked directly on the interface type.
        for prop in fieldOwner.Properties {
            if prop.IsStatic && !prop.IsIndexer && prop.Name == memberName {
                if prop.GetterSymbol != nil && prop.HasGetter {
                    if !AccessibilityChecker.IsAccessible(prop.GetterAccessibility, fieldOwner, function) {
                        Diagnostics.ReportMemberInaccessible(
                            ne.Location,
                            prop.Name,
                            fieldOwner.Name,
                            prop.GetterAccessibility
                        )
                    }
                    return BoundCallExpression(
                        nil,
                        prop.GetterSymbol!!,
                        ImmutableArray[BoundExpression].Empty,
                        interfaceSym.SubstituteMemberType(prop.Type)
                    ){
                        StaticGenericInterfaceOwnerType = if interfaceSym.Definition != nil {
                            interfaceSym
                        } else {
                            default(InterfaceSymbol?)
                        }
                    }
                }
                Diagnostics.ReportUnableToFindMember(
                    ne.Location,
                    memberName,
                    DiagnosticPayloads.ForMissingMember(
                        memberName,
                        DiagnosticPayloads.ResolveReceiverSpan(ne, diagnosticText: ne.Location.Text),
                        interfaceSym
                    )
                )
                return BoundErrorExpression(nil)
            }
        }
        // ADR-0112: a static method named here in non-call position is a method
        // group with a null receiver, driven by the target delegate signature.
        let staticMethods = TypeMemberModel.GetMethods(interfaceSym, memberName, MemberQuery.Static(MemberKinds.Method))
        if TryBuildUserMethodGroup(receiver: nil, staticMethods, out var staticGroup) {
            return staticGroup
        }
        Diagnostics.ReportUnableToFindMember(
            ne.Location,
            memberName,
            DiagnosticPayloads.ForMissingMember(
                memberName,
                DiagnosticPayloads.ResolveReceiverSpan(ne, diagnosticText: ne.Location.Text),
                interfaceSym
            )
        )
        return BoundErrorExpression(nil)
    }

    /// ADR-0089 / issue #1030: resolves an index-expression receiver of the
    /// form `IBox[int32]` to the constructed generic interface symbol when
    /// the indexed target names a generic interface definition and the index
    /// resolves to a type. Returns `false` for anything else (so the caller
    /// falls back to ordinary index/expression binding).
    /// @param index The candidate `Target[Index]` receiver.
    /// @param constructed The constructed generic interface on success.
    /// @returns Whether a constructed generic interface receiver was resolved.
    private func TryResolveConstructedGenericInterfaceReceiver(
        index IndexExpressionSyntax,
        @NotNullWhen(true) out constructed InterfaceSymbol?
    ) bool {
        constructed = nil
        if index.Target is not NameExpressionSyntax targetName {
            return false
        }
        if !binderCtx.TryLookupSourceType(
            $scope,
            targetName.IdentifierToken.ValueText,
            index.Indices.Count,
            getCurrentFunction(),
            out var alias,
            out _
        ) ||
            alias is not InterfaceSymbol ifaceDef ||
            !ifaceDef.IsGenericDefinition {
            return false
        }
        if !TryBindTypeArgumentExpressions(index.Indices, out var typeArgs) ||
            typeArgs.Length != ifaceDef.TypeParameters.Length {
            return false
        }
        constructed = InterfaceSymbol.Construct(ifaceDef, typeArgs, $scope.References!!.MapClrTypeToReferences)
        return true
    }

    /// Issue #1209: resolves a `Name[TypeArg]` index-expression receiver
    /// that appears in expression / member-access position to the constructed
    /// generic *type* it names — a user class/struct, a user interface, or an
    /// imported CLR generic type — so qualified static-member access
    /// (`Box[int32].Default`, `ArrayPool[uint8].Shared`) and static
    /// method calls bind against the construction rather than as element access.
    ///
    /// Disambiguation rule (avoids breaking genuine indexing such as
    /// `arr[i]` / `dict[key]`): the target must be a simple name that
    /// does NOT resolve to a value/variable in scope, AND must resolve to a
    /// generic type definition (user generic class/struct/interface, or imported
    /// CLR generic) whose arity matches the bracketed type-argument count, AND
    /// the bracket contents must parse as type arguments. When the name resolves
    /// to a value, this returns `false` and the caller binds element access
    /// as before.
    /// @param index The candidate `Name[TypeArg]` receiver.
    /// @param constructedStruct The constructed generic class/struct on success.
    /// @param constructedInterface The constructed generic interface on success.
    /// @param constructedImported The constructed imported CLR generic type on success.
    /// @returns Whether a constructed generic type receiver was resolved.
    private func TryResolveConstructedGenericTypeReceiver(
        index IndexExpressionSyntax,
        out constructedStruct StructSymbol?,
        out constructedInterface InterfaceSymbol?,
        out constructedImported ImportedClassSymbol?
    ) bool -> TryResolveConstructedGenericTypeReceiver(
        index,
        out constructedStruct,
        out constructedInterface,
        out constructedImported,
        out _,
        resolvedType: nil,
        reportInvalidTypeArguments: false
    )

    /// Issue #4051: the [`failureHandled`](paramref) overload of the
    /// index-expression resolver. See
    /// (cref:TryCloseImportedGenericTypeReceiver(Type, ImmutableArray{TypeSymbol}, ExpressionSyntax, out
    /// ImportedClassSymbol?, out bool))
    /// for what the flag means and why it is not a diagnostic-count snapshot.
    /// Qualified (cref:StructSymbol) / (cref:InterfaceSymbol) receivers also
    /// retain committed type-argument errors and set this flag.
    /// @param index The candidate `Name[TypeArg]` receiver.
    /// @param constructedStruct The constructed generic class/struct on success.
    /// @param constructedInterface The constructed generic interface on success.
    /// @param constructedImported The constructed imported CLR generic type on success.
    /// @param failureHandled Whether a `false` result already reported its reason.
    /// @param resolvedType The exact qualified source definition, or null for ordinary lookup.
    /// @param reportInvalidTypeArguments Whether to report GS0149 or GS0148 for non-matching type receivers.
    /// @returns Whether a constructed generic type receiver was resolved.
    private func TryResolveConstructedGenericTypeReceiver(
        index IndexExpressionSyntax,
        out constructedStruct StructSymbol?,
        out constructedInterface InterfaceSymbol?,
        out constructedImported ImportedClassSymbol?,
        out failureHandled bool,
        resolvedType TypeSymbol? = nil,
        reportInvalidTypeArguments bool = true
    ) bool {
        constructedStruct = nil
        constructedInterface = nil
        constructedImported = nil
        failureHandled = false
        if index.Target is not NameExpressionSyntax targetName {
            return false
        }
        let name = targetName.IdentifierToken.ValueText
        // Genuine indexing (`arr[i]`, `dict[key]`) requires the target to name a
        // value. Only when the name is NOT a value do we consider the
        // constructed-generic-type interpretation.
        if resolvedType == nil && $scope.TryLookupSymbol(name) is VariableSymbol {
            return false
        }
        // Gate on the name actually naming a generic type definition before
        // binding the bracket contents as type arguments, so that we never emit
        // spurious type diagnostics for a non-generic-type target.
        let arity = index.Indices.Count
        if resolvedType == nil &&
            targetName.IdentifierToken.Text == "managed" &&
            binderCtx.CanUseIntrinsicAlias($scope, targetName.IdentifierToken, getCurrentFunction(), expression: true) {
            failureHandled = true
            if !ManagedReferenceTypes.TryResolveDefinition($scope.References!!, false, out var definition) ||
                !TryBindTypeArgumentExpressions(index.Indices, out var arguments) ||
                arguments.Length != 1 {
                Diagnostics.ReportManagedReference(
                    index.Location,
                    "managed reference types require one referent type and a matching runtime"
                )
                return false
            }
            return TryCloseImportedGenericTypeReceiver(
                definition,
                arguments,
                index,
                out constructedImported,
                out failureHandled
            )
        }
        if resolvedType == nil && CanUseSpanAlias(targetName.IdentifierToken, expression: true) {
            failureHandled = true
            if index.Indices.Count != 1 || !TryBuildTypeClauseFromExpression(index.Indices[0], out var elementClause) {
                Diagnostics.ReportNativeSpanType(index.Location, "span[T] requires exactly one element type")
                return false
            }
            let clause = TypeClauseSyntax(
                index.SyntaxTree,
                nil,
                nil,
                nil,
                targetName.IdentifierToken,
                index.OpenBracketToken,
                GSharp
                    .Core
                    .CodeAnalysis
                    .Syntax
                    .SeparatedSyntaxList[TypeClauseSyntax](ImmutableArray.Create[SyntaxNode](elementClause)),
                index.CloseBracketToken,
                nil
            )
            if bindTypeClause(clause) is not ImportedTypeSymbol spanType {
                return false
            }
            constructedImported = $scope.CreateImportedClassSymbol(spanType.Type, index, spanType)
            return true
        }
        if resolvedType == nil &&
            name == "slice" &&
            binderCtx.CanUseNativeBufferAlias(
                $scope,
                targetName.IdentifierToken,
                getCurrentFunction(),
                expression: true
            ) {
            failureHandled = true
            if !NativeSliceTypes.TryResolveDefinition($scope.References!!, false, out var nativeDefinition) {
                Diagnostics.ReportNativeSliceRuntime(index.Location)
                return false
            }
            if !TryBindTypeArgumentExpressions(index.Indices, out var nativeArguments) || nativeArguments.Length != 1 {
                Diagnostics.ReportNativeSliceType(index.Location, "slice[T] requires one element type")
                return false
            }
            return TryCloseImportedGenericTypeReceiver(
                nativeDefinition,
                nativeArguments,
                index,
                out constructedImported,
                out failureHandled
            )
        }
        // Issue #1395: when a non-generic (arity-0) type and a generic type
        // share the same simple name (arity overloading, e.g. `Box` and
        // `Box[T]`), the arity-unaware lookup prefers the arity-0 type and the
        // generic receiver fails to resolve. Disambiguate using the bracketed
        // type-argument count so `Box[int32]` selects the arity-1 `Box[T]`.
        var alias TypeSymbol? = resolvedType
        var typeNameAmbiguous = false
        var userGenericDef = (
            resolvedType != nil ||
                binderCtx.TryLookupSourceType(
                    $scope,
                    name,
                    preferredArity: arity,
                    getCurrentFunction(),
                    out alias,
                    out typeNameAmbiguous
                )
        ) &&
            (
                (alias is StructSymbol sDef && sDef.IsGenericDefinition && sDef.TypeParameters.Length == arity) ||
                    (alias is InterfaceSymbol iDef && iDef.IsGenericDefinition && iDef.TypeParameters.Length == arity)
            )
        let sourceAmbiguousAtArity = typeNameAmbiguous && $scope.IsImportedSourceTypeAmbiguousAtArity(name, arity)
        var openClrType Type? = nil
        var genericAmbiguity ImportedTypeAmbiguity? = nil
        var clrGenericDef = resolvedType == nil &&
            !sourceAmbiguousAtArity &&
            $scope.TryLookupImportedGenericClass(name, arity, out openClrType, out genericAmbiguity)
        if userGenericDef {
            let importedGenericTakesPrecedence = clrGenericDef &&
                ImportedGenericTypeHasPrecedence(name, alias, openClrType, arity)
            userGenericDef = !importedGenericTakesPrecedence
            clrGenericDef = importedGenericTakesPrecedence
        }
        if clrGenericDef && genericAmbiguity != nil {
            Diagnostics.ReportAmbiguousImportedTypeReference(index.Location, name, genericAmbiguity)
            failureHandled = true
            return false
        }
        if !userGenericDef && !clrGenericDef {
            if reportInvalidTypeArguments {
                if sourceAmbiguousAtArity {
                    BindTypeArgumentsForRejectionRecovery(index)
                    Diagnostics.ReportAmbiguousSourceType(targetName.IdentifierToken.Location, name)
                    failureHandled = true
                } else {
                    let _ = TryReportInvalidTypeReceiverTypeArguments(
                        index,
                        targetName.IdentifierToken,
                        arity,
                        resolvedType,
                        out failureHandled
                    )
                }
            }
            return false
        }
        failureHandled = resolvedType != nil
        if !TryBindTypeArgumentExpressions(index.Indices, out var typeArgs, reportInvalidSyntax: resolvedType != nil) ||
            typeArgs.Length != arity {
            return false
        }
        if userGenericDef {
            if ReportByRefLikeSourceTypeArguments(typeArgs, index) {
                failureHandled = true
                return false
            }
            switch alias {
                case structDef is StructSymbol {
                    constructedStruct = StructSymbol.Construct(
                        structDef,
                        typeArgs,
                        $scope.References!!.MapClrTypeToReferences
                    )
                    return true
                }
                case ifaceDef is InterfaceSymbol {
                    constructedInterface = InterfaceSymbol.Construct(
                        ifaceDef,
                        typeArgs,
                        $scope.References!!.MapClrTypeToReferences
                    )
                    return true
                }
            }
        }
        // Imported CLR generic type: close the open generic definition over the
        // CLR types of the bound type arguments (e.g. ArrayPool`1 + byte ->
        // ArrayPool<byte>) and surface it as an imported class so the existing
        // static-member / static-call binding path resolves members against the
        // closed construction.
        return openClrType != nil &&
            TryCloseImportedGenericTypeReceiver(
                openClrType,
                typeArgs,
                index,
                out constructedImported,
                out failureHandled
            )
    }

    /// Issue #1323: resolves a constructed generic type receiver from a
    /// (cref:GenericNameExpressionSyntax) (`Box[int32?]`,
    /// `Pair[int, string]`, `List[List[int32]]`). Unlike the
    /// index-expression form, the type arguments are real
    /// (cref:TypeClauseSyntax) nodes, so nullable/array/nested-generic
    /// arguments bind directly without needing to be reshaped from an
    /// expression. Mirrors the gating of the index-expression overload: the name
    /// must NOT be a value and must name a generic type definition (user
    /// class/struct/interface or imported CLR generic) of matching arity.
    /// @param generic The constructed-generic type reference.
    /// @param constructedStruct The constructed generic class/struct on success.
    /// @param constructedInterface The constructed generic interface on success.
    /// @param constructedImported The constructed imported CLR generic type on success.
    /// @returns Whether a constructed generic type receiver was resolved.
    private func TryResolveConstructedGenericTypeReceiver(
        generic GenericNameExpressionSyntax,
        out constructedStruct StructSymbol?,
        out constructedInterface InterfaceSymbol?,
        out constructedImported ImportedClassSymbol?
    ) bool -> TryResolveConstructedGenericTypeReceiver(
        generic,
        out constructedStruct,
        out constructedInterface,
        out constructedImported,
        out _,
        resolvedType: nil,
        reportInvalidTypeArguments: false
    )

    /// Issue #4051: the [`failureHandled`](paramref) overload of the
    /// generic-name resolver, mirroring the index-expression one.
    /// @param generic The constructed-generic type reference.
    /// @param constructedStruct The constructed generic class/struct on success.
    /// @param constructedInterface The constructed generic interface on success.
    /// @param constructedImported The constructed imported CLR generic type on success.
    /// @param failureHandled Whether a `false` result already reported its reason.
    /// @param resolvedType The exact qualified source definition, or null for ordinary lookup.
    /// @param reportInvalidTypeArguments Whether to report GS0149 or GS0148 for non-matching type receivers.
    /// @returns Whether a constructed generic type receiver was resolved.
    private func TryResolveConstructedGenericTypeReceiver(
        generic GenericNameExpressionSyntax,
        out constructedStruct StructSymbol?,
        out constructedInterface InterfaceSymbol?,
        out constructedImported ImportedClassSymbol?,
        out failureHandled bool,
        resolvedType TypeSymbol? = nil,
        reportInvalidTypeArguments bool = true
    ) bool {
        constructedStruct = nil
        constructedInterface = nil
        constructedImported = nil
        failureHandled = false
        let name = generic.Identifier.ValueText
        if resolvedType == nil &&
            generic.Identifier.Text == "managed" &&
            (
                generic.ReadOnlyManagedModifier != nil ||
                    binderCtx.CanUseIntrinsicAlias($scope, generic.Identifier, getCurrentFunction(), expression: true)
            ) {
            failureHandled = true
            if binderCtx.HasValueName($scope, name) {
                Diagnostics.ReportManagedReference(
                    generic.Location,
                    "a same-named value shadows the managed type receiver; use the qualified runtime type"
                )
                return false
            }
            let arguments = generic.TypeArgumentList
            let clause = TypeClauseSyntax(
                generic.SyntaxTree,
                nil,
                nil,
                nil,
                generic.Identifier,
                arguments.OpenBracketToken,
                arguments.Arguments,
                arguments.CloseBracketToken,
                nil
            ){ReadOnlyManagedModifier = generic.ReadOnlyManagedModifier}
            if bindTypeClause(clause) is not ImportedTypeSymbol managedType {
                return false
            }
            constructedImported = $scope.CreateImportedClassSymbol(managedType.Type, generic, managedType)
            return true
        }
        if resolvedType == nil &&
            generic.Identifier.Text == "span" &&
            (generic.ReadOnlySpanModifier != nil || CanUseSpanAlias(generic.Identifier, expression: true)) {
            failureHandled = true
            if !CanUseSpanAlias(generic.Identifier, expression: true) {
                Diagnostics.ReportNativeSpanType(
                    generic.Location,
                    "a same-named value shadows the span type receiver; use System.ReadOnlySpan[T] explicitly"
                )
                return false
            }
            let arguments = generic.TypeArgumentList
            let clause = TypeClauseSyntax(
                generic.SyntaxTree,
                nil,
                nil,
                nil,
                generic.Identifier,
                arguments.OpenBracketToken,
                arguments.Arguments,
                arguments.CloseBracketToken,
                nil
            ){ReadOnlySpanModifier = generic.ReadOnlySpanModifier}
            if bindTypeClause(clause) is not ImportedTypeSymbol spanType {
                return false
            }
            constructedImported = $scope.CreateImportedClassSymbol(spanType.Type, generic, spanType)
            return true
        }
        if resolvedType == nil &&
            name == "slice" &&
            (
                generic.ReadOnlySliceModifier != nil ||
                    binderCtx.CanUseNativeBufferAlias(
                        $scope,
                        generic.Identifier,
                        getCurrentFunction(),
                        expression: true
                    )
            ) {
            let args = generic.TypeArgumentList
            let clause = TypeClauseSyntax(
                generic.SyntaxTree,
                nil,
                nil,
                nil,
                generic.Identifier,
                args.OpenBracketToken,
                args.Arguments,
                args.CloseBracketToken,
                nil
            ){ReadOnlySliceModifier = generic.ReadOnlySliceModifier}
            let nativeType = bindTypeClause(clause)
            failureHandled = true
            if nativeType is not ImportedTypeSymbol native {
                return false
            }
            constructedImported = $scope.CreateImportedClassSymbol(native.Type, generic, native)
            return true
        }
        // A value-named receiver is genuine element access, never a type.
        if resolvedType == nil && $scope.TryLookupSymbol(name) is VariableSymbol {
            return false
        }
        let argClauses = generic.TypeArgumentList.Arguments
        let arity = argClauses.Count
        // Issue #1395: same arity-collision disambiguation as the
        // index-expression overload — select the same-name type whose generic
        // arity matches the supplied type-argument count so `Box[int32]`
        // resolves to `Box[T]` rather than the non-generic `Box`.
        var alias TypeSymbol? = resolvedType
        var typeNameAmbiguous = false
        var userGenericDef = (
            resolvedType != nil ||
                binderCtx.TryLookupSourceType(
                    $scope,
                    name,
                    preferredArity: arity,
                    getCurrentFunction(),
                    out alias,
                    out typeNameAmbiguous
                )
        ) &&
            (
                (alias is StructSymbol sDef && sDef.IsGenericDefinition && sDef.TypeParameters.Length == arity) ||
                    (alias is InterfaceSymbol iDef && iDef.IsGenericDefinition && iDef.TypeParameters.Length == arity)
            )
        let sourceAmbiguousAtArity = typeNameAmbiguous && $scope.IsImportedSourceTypeAmbiguousAtArity(name, arity)
        var openClrType Type? = nil
        var genericAmbiguity ImportedTypeAmbiguity? = nil
        var clrGenericDef = resolvedType == nil &&
            !sourceAmbiguousAtArity &&
            $scope.TryLookupImportedGenericClass(name, arity, out openClrType, out genericAmbiguity)
        if userGenericDef {
            let importedGenericTakesPrecedence = clrGenericDef &&
                ImportedGenericTypeHasPrecedence(name, alias, openClrType, arity)
            userGenericDef = !importedGenericTakesPrecedence
            clrGenericDef = importedGenericTakesPrecedence
        }
        if clrGenericDef && genericAmbiguity != nil {
            Diagnostics.ReportAmbiguousImportedTypeReference(generic.Location, name, genericAmbiguity)
            failureHandled = true
            return false
        }
        if !userGenericDef && !clrGenericDef {
            if reportInvalidTypeArguments {
                if sourceAmbiguousAtArity {
                    BindTypeArgumentsForRejectionRecovery(generic)
                    Diagnostics.ReportAmbiguousSourceType(generic.Identifier.Location, name)
                    failureHandled = true
                } else {
                    let _ = TryReportInvalidTypeReceiverTypeArguments(
                        generic,
                        generic.Identifier,
                        arity,
                        resolvedType,
                        out failureHandled
                    )
                }
            }
            return false
        }
        failureHandled = resolvedType != nil
        let typeArgsBuilder = ImmutableArray.CreateBuilder[TypeSymbol](arity)
        for clause in argClauses {
            let bound TypeSymbol? = bindTypeClause(clause)
            if bound == nil {
                return false
            }
            typeArgsBuilder.Add(bound)
        }
        let typeArgs = typeArgsBuilder.ToImmutable()
        if userGenericDef {
            if ReportByRefLikeSourceTypeArguments(typeArgs, generic) {
                failureHandled = true
                return false
            }
            switch alias {
                case structDef is StructSymbol {
                    constructedStruct = StructSymbol.Construct(
                        structDef,
                        typeArgs,
                        $scope.References!!.MapClrTypeToReferences
                    )
                    return true
                }
                case ifaceDef is InterfaceSymbol {
                    constructedInterface = InterfaceSymbol.Construct(
                        ifaceDef,
                        typeArgs,
                        $scope.References!!.MapClrTypeToReferences
                    )
                    return true
                }
            }
        }
        return openClrType != nil &&
            TryCloseImportedGenericTypeReceiver(
                openClrType,
                typeArgs,
                generic,
                out constructedImported,
                out failureHandled
            )
    }

    private func ImportedGenericTypeHasPrecedence(
        name string,
        sourceType TypeSymbol?,
        importedType Type?,
        requestedArity int32
    ) bool -> sourceType != nil &&
        importedType != nil &&
        binderCtx.ImportedTypeOverridesSourceType(
            $scope,
            name,
            sourceType,
            requestedArity,
            getCurrentFunction(),
            importedType
        )

    /// Reports GS0149 or GS0148 when a static-member receiver supplies invalid type arguments (#6279, #6281).
    /// Returns false without diagnostics when the receiver names a value or an unknown identifier.
    /// @param receiverSyntax The receiver syntax carrying the bracketed type arguments.
    /// @param identifier The type name token.
    /// @param arity The supplied type-argument count.
    /// @param resolvedType The exact qualified source type, or null for an unqualified name.
    /// @param failureHandled Whether this method reported a diagnostic.
    /// @returns Whether this method reported a diagnostic.
    private func TryReportInvalidTypeReceiverTypeArguments(
        receiverSyntax ExpressionSyntax,
        identifier SyntaxToken,
        arity int32,
        resolvedType TypeSymbol?,
        out failureHandled bool
    ) bool {
        failureHandled = false
        let name = identifier.ValueText
        var expectedArity = 0
        if resolvedType != nil {
            let openArity = GetOpenGenericArity(resolvedType)
            expectedArity = if openArity > 0 && openArity != arity {
                openArity
            } else {
                $scope.GetSameNamedGenericTypeArity(resolvedType, name, arity)
            }
        } else {
            if IsNonLocalValueReceiverName(name) {
                return false
            }
            let isTypeParameter = binderCtx.CurrentTypeParameters != nil &&
                binderCtx.CurrentTypeParameters!!.ContainsKey(name)
            if !isTypeParameter {
                let hasSource = binderCtx.TryLookupSourceType(
                    $scope,
                    name,
                    preferredArity: -1,
                    getCurrentFunction(),
                    out _,
                    out var sourceAmbiguous
                )
                let hasImported = TryFindImportedClassExpectedArity(name, arity, out var importedExpectedArity)
                let sourceExpectedArity = $scope.GetGenericArityOfName(
                    name,
                    arity,
                    (candidateArity int32) -> {
                        let candidate = LookupSourceTypeByArity(name, candidateArity)
                        if candidate != nil &&
                            $scope.TryLookupImportedClass(name, declaration: nil, out var nonGenericImported) &&
                            binderCtx.ImportedTypeOverridesSourceType(
                                $scope,
                                name,
                                candidate,
                                candidateArity,
                                getCurrentFunction(),
                                nonGenericImported.ClassType
                            ) {
                            return nil
                        }
                        return candidate
                    }
                )
                let isPredefinedType = !hasSource &&
                    !sourceAmbiguous &&
                    !hasImported &&
                    sourceExpectedArity == 0 &&
                    TryResolvePredefinedTypeReceiver(
                        name,
                        NameExpressionSyntax(receiverSyntax.SyntaxTree, identifier),
                        out _
                    )
                if !hasSource && !sourceAmbiguous && !hasImported && sourceExpectedArity == 0 && !isPredefinedType {
                    return false
                }
                expectedArity = if sourceExpectedArity > 0 {
                    sourceExpectedArity
                } else if hasImported && importedExpectedArity > 0 {
                    importedExpectedArity
                } else {
                    0
                }
            }
        }
        // Bind every supplied bracket type argument once after confirming the receiver names a type (#6279).
        BindTypeArgumentsForRejectionRecovery(receiverSyntax)
        if expectedArity == 0 {
            Diagnostics.ReportTypeNotGeneric(identifier.Location, name)
        } else {
            Diagnostics.ReportWrongTypeArgumentCount(
                GetTypeReceiverTypeArgumentsLocation(receiverSyntax),
                name,
                expectedArity,
                arity
            )
        }
        failureHandled = true
        return true
    }

    /// Binds every supplied type argument on a rejected receiver segment without short-circuiting
    /// at the first unresolved type (#6279). Speculative lookup helpers keep short-circuiting.
    /// @param segment The rejected receiver segment.
    private func BindTypeArgumentsForRejectionRecovery(segment ExpressionSyntax) {
        switch segment {
            case generic is GenericNameExpressionSyntax {
                for clause in generic.TypeArgumentList.Arguments {
                    let _ = bindTypeClause(clause)
                }
            }
            case index is IndexExpressionSyntax {
                for argumentSyntax in index.Indices {
                    for argExpr in FlattenCommaList(argumentSyntax) {
                        if TryBuildTypeClauseFromExpression(argExpr, out var typeClause) {
                            let _ = bindTypeClause(typeClause)
                        }
                    }
                }
            }
            case CallExpressionSyntax{TypeArgumentList: {} typeArgumentList} {
                for clause in typeArgumentList.Arguments {
                    let _ = bindTypeClause(clause)
                }
            }
        }
    }

    /// Binds call arguments and dependent member expressions after a failed type receiver so
    /// argument diagnostics and semantic-model answers remain available without double-binding (#6279).
    /// @param syntax The originating accessor expression.
    /// @param memberPart The member tail after the failed receiver.
    /// @returns The error expression keeping recovered operands and failed call arguments.
    private func BindFailedReceiverAccessRecovery(
        syntax ExpressionSyntax,
        memberPart ExpressionSyntax
    ) BoundExpression {
        let error = BoundErrorExpression(syntax)
        CollectFailedMemberTailExpressions(memberPart, error)
        return error
    }

    /// Binds the operands of the postfixes of a construction that failed, so that their own errors are reported.
    /// @param postfixes The postfixes, as (cref:TrySplitQualifiedConstruction) returns them.
    /// @param error The error that keeps the operands.
    private func CollectFailedPostfixes(postfixes Stack[ExpressionSyntax], error BoundErrorExpression) {
        for postfix in postfixes {
            CollectFailedOperands(postfix, error)
        }
    }

    private func CollectFailedMemberTailExpressions(memberPart ExpressionSyntax, error BoundErrorExpression) {
        if PostfixTarget(memberPart) is {} target {
            CollectFailedMemberTailExpressions(target, error)
        }
        CollectFailedOperands(memberPart, error)
    }

    /// Binds the operands of one part of a failed expression, without the target of a postfix.
    private func CollectFailedOperands(memberPart ExpressionSyntax, error BoundErrorExpression) {
        switch memberPart {
            case call is CallExpressionSyntax {
                if call.TypeArgumentList is {} callTypeArguments {
                    for argument in callTypeArguments.Arguments {
                        let _ = bindTypeClause(argument)
                    }
                }
                if call.Arguments.Count > 0 {
                    overloads.BindCallArgumentsForErrorRecovery(call.Arguments)
                    let callError = BoundErrorExpression(call)
                    binderCtx.CompleteCall(callError, call.Arguments)
                    error.KeepOperands(callError)
                }
            }
            case literal is StructLiteralExpressionSyntax {
                if literal.TypeArgumentList is {} literalTypeArguments {
                    for argument in literalTypeArguments.Arguments {
                        let _ = bindTypeClause(argument)
                    }
                }
                CollectFailedStructLiteralBody(literal, error)
            }
            case generic is GenericNameExpressionSyntax {
                BindTypeArgumentsForRejectionRecovery(generic)
            }
            case index is IndexExpressionSyntax {
                for indexArgument in index.Indices {
                    error.KeepOperands(BindExpression(indexArgument))
                }
            }
            case creation is ObjectCreationExpressionSyntax {
                for initializer in creation.Initializers {
                    CollectFailedInitializerValue(initializer.Value, error)
                }
            }
            case collection is CollectionInitializerExpressionSyntax {
                for element in BindCollectionElementValues(collection) {
                    error.KeepOperands(element)
                }
            }
            case accessor is AccessorExpressionSyntax {
                CollectFailedMemberTailExpressions(accessor.RightPart, error)
            }
            case unary is UnaryExpressionSyntax {
                CollectFailedMemberTailExpressions(unary.Operand, error)
            }
        }
    }

    private func CollectFailedStructLiteralBody(literal StructLiteralExpressionSyntax, error BoundErrorExpression) {
        if literal.SpreadExpression is {} spreadSource {
            error.KeepOperands(BindExpression(spreadSource))
        }
        for element in literal.Elements {
            switch element {
                case fieldInit is FieldInitializerSyntax {
                    CollectFailedInitializerValue(fieldInit.Value, error)
                }
                case content is StructLiteralContentElementSyntax {
                    let contentExpr = if content.Expression is SpreadElementExpressionSyntax spreadElement {
                        spreadElement.Expression
                    } else {
                        content.Expression
                    }
                    error.KeepOperands(BindExpression(contentExpr))
                }
            }
        }
    }

    private func RejectStructLiteralInvalidTypeArguments(
        syntax ExpressionSyntax,
        literal StructLiteralExpressionSyntax,
        typeName string,
        expectedArity int32,
        bindTypeArguments bool = true,
        bindBody bool = true
    ) BoundExpression {
        let typeArgumentList = Invariant.Required(
            literal.TypeArgumentList,
            "invalid struct-literal type arguments require a type-argument list",
            expression: "literal.TypeArgumentList"
        )
        if bindTypeArguments {
            for argument in typeArgumentList.Arguments {
                let _ = bindTypeClause(argument)
            }
        }
        Diagnostics.ReportWrongTypeArgumentCount(
            typeArgumentList.Location,
            typeName,
            expectedArity,
            typeArgumentList.Arguments.Count
        )
        let error = BoundErrorExpression(syntax)
        if bindBody {
            CollectFailedStructLiteralBody(literal, error)
        }
        return error
    }

    private func CollectFailedInitializerValue(value ExpressionSyntax, error BoundErrorExpression) {
        if value is CollectionInitializerExpressionSyntax{Target: nil} braced {
            for element in BindCollectionElementValues(braced) {
                error.KeepOperands(element)
            }
            return
        }
        error.KeepOperands(BindExpression(value))
    }

    private func IsNonLocalValueReceiverName(name string) bool -> SubmissionBinding.HasMember($scope, name) ||
        binderCtx
            .GetStaticImportTypes()
            .Any((type StructSymbol) -> BinderContext.ImportedTypeExposesStaticMember(type, name)) ||
        $scope
            .EnumerateStaticImportClrTypes()
            .Any((type Type) -> BinderContext.ClrTypeExposesStaticMember(type, name)) ||
        TryResolveInheritedClrInstanceMemberByBareName(name, out _, out _) ||
        TryResolveInterfaceInstancePropertyByBareName(name, out _, out _)

    private func GetOpenGenericArity(type TypeSymbol) int32 -> switch type {
        case s is StructSymbol when s.IsGenericDefinition: s.TypeParameters.Length
        case i is InterfaceSymbol when i.IsGenericDefinition: i.TypeParameters.Length
        case d is DelegateTypeSymbol when d.IsGenericDefinition: d.TypeParameters.Length
        default: 0
    }

    private func GetTypeReceiverIdentifierLocation(
        receiverSyntax ExpressionSyntax
    ) TextLocation -> switch receiverSyntax {
        case generic is GenericNameExpressionSyntax: generic.Identifier.Location
        case IndexExpressionSyntax{Target: NameExpressionSyntax targetName}: targetName.IdentifierToken.Location
        default: receiverSyntax.Location
    }

    private func GetTypeReceiverTypeArgumentsLocation(receiverSyntax ExpressionSyntax) TextLocation ->
    switch receiverSyntax {
        case generic is GenericNameExpressionSyntax: generic.TypeArgumentList.Location
        case index is IndexExpressionSyntax: TextLocation(
            index.SyntaxTree.Text,
            TextSpan.FromBounds(index.OpenBracketToken.Span.Start, index.CloseBracketToken.Span.End)
        )
        default: receiverSyntax.Location
    }

    /// Issue #1559: syntax-shape-agnostic dispatcher over the two
    /// constructed-generic-type receiver resolvers. A qualified generic-type
    /// receiver `G[T1..Tn]` reaches the binder as either an
    /// (cref:IndexExpressionSyntax) (single type argument that also reads
    /// as an index — `Foo[T]`, `Box[int32]`) or a
    /// (cref:GenericNameExpressionSyntax) (arguments the parser could only
    /// shape as types — `Box[int32?]`, `Pair[int32, string]`,
    /// `Box[List[int32]]`). Both read (member access) and write (assignment
    /// target) receiver resolution route through here so the WRITE path mirrors
    /// the READ path ((cref:BindAccessorExpression)) exactly rather than
    /// duplicating shape-specific logic.
    /// @param receiver The candidate constructed-generic-type receiver syntax.
    /// @param constructedStruct The constructed generic class/struct on success.
    /// @param constructedInterface The constructed generic interface on success.
    /// @param constructedImported The constructed imported CLR generic type on success.
    /// @returns Whether a constructed generic type receiver was resolved.
    private func TryResolveConstructedGenericTypeReceiver(
        receiver ExpressionSyntax,
        out constructedStruct StructSymbol?,
        out constructedInterface InterfaceSymbol?,
        out constructedImported ImportedClassSymbol?
    ) bool -> TryResolveConstructedGenericTypeReceiver(
        receiver,
        out constructedStruct,
        out constructedInterface,
        out constructedImported,
        out _
    )

    /// Issue #4051: the [`failureHandled`](paramref) overload of the
    /// shape-agnostic dispatcher, so a write/compound-assignment receiver gets
    /// the same "the failure explained itself" answer the read path gets.
    /// @param receiver The candidate constructed-generic-type receiver syntax.
    /// @param constructedStruct The constructed generic class/struct on success.
    /// @param constructedInterface The constructed generic interface on success.
    /// @param constructedImported The constructed imported CLR generic type on success.
    /// @param failureHandled Whether a `false` result already reported its reason.
    /// @param resolvedType The exact qualified source definition, or null for ordinary lookup.
    /// @returns Whether a constructed generic type receiver was resolved.
    private func TryResolveConstructedGenericTypeReceiver(
        receiver ExpressionSyntax,
        out constructedStruct StructSymbol?,
        out constructedInterface InterfaceSymbol?,
        out constructedImported ImportedClassSymbol?,
        out failureHandled bool,
        resolvedType TypeSymbol? = nil
    ) bool {
        constructedStruct = nil
        constructedInterface = nil
        constructedImported = nil
        failureHandled = false
        switch receiver {
            case index is IndexExpressionSyntax when !index.IsNullConditional {
                if TryResolveConstructedGenericTypeReceiver(
                    index,
                    out constructedStruct,
                    out constructedInterface,
                    out constructedImported,
                    out failureHandled,
                    resolvedType
                ) {
                    return true
                }
                if !failureHandled &&
                    resolvedType == nil &&
                    TryResolveUserNestedTypeExpression(index, out var nestedIndexType, out failureHandled) {
                    constructedStruct = nestedIndexType as StructSymbol
                    constructedInterface = nestedIndexType as InterfaceSymbol
                    return constructedStruct != nil || constructedInterface != nil
                }
                return false
            }
            case generic is GenericNameExpressionSyntax {
                return TryResolveConstructedGenericTypeReceiver(
                    generic,
                    out constructedStruct,
                    out constructedInterface,
                    out constructedImported,
                    out failureHandled,
                    resolvedType
                )
            }
            case accessorChain is AccessorExpressionSyntax when !accessorChain.IsNullConditional {
                if TryResolveQualifiedSourceType(accessorChain, out var remainder, out var sourceType) {
                    if remainder is IndexExpressionSyntax{IsNullConditional: false, Target: NameExpressionSyntax} or
                        GenericNameExpressionSyntax {
                        return TryResolveConstructedGenericTypeReceiver(
                            remainder,
                            out constructedStruct,
                            out constructedInterface,
                            out constructedImported,
                            out failureHandled,
                            sourceType
                        )
                    }
                    if remainder is NameExpressionSyntax {
                        constructedStruct = sourceType as StructSymbol
                        constructedInterface = sourceType as InterfaceSymbol
                        return constructedStruct != nil || constructedInterface != nil
                    }
                    if remainder is AccessorExpressionSyntax nestedRemainder {
                        var receiverHead TypeSymbol? = sourceType
                        if nestedRemainder.LeftPart is IndexExpressionSyntax{IsNullConditional: false} or
                            GenericNameExpressionSyntax {
                            if !TryResolveConstructedGenericTypeReceiver(
                                nestedRemainder.LeftPart,
                                out var headStruct,
                                out var headInterface,
                                out _,
                                out failureHandled,
                                sourceType
                            ) {
                                return false
                            }
                            receiverHead = (headStruct as TypeSymbol) ?? headInterface
                        }
                        if receiverHead != nil &&
                            TryResolveNestedTypeChainUnderReceiver(
                                receiverHead,
                                nestedRemainder.RightPart,
                                out var pkgNestedStruct,
                                out _,
                                out var pkgNestedInterface,
                                out failureHandled
                            ) {
                            constructedStruct = pkgNestedStruct
                            constructedInterface = pkgNestedInterface
                            return constructedStruct != nil || constructedInterface != nil
                        }
                        if failureHandled {
                            return false
                        }
                    }
                }
                if !failureHandled &&
                    TryResolveQualifiedUserNestedType(accessorChain, out var nestedType, out failureHandled) {
                    constructedStruct = nestedType as StructSymbol
                    constructedInterface = nestedType as InterfaceSymbol
                    return constructedStruct != nil || constructedInterface != nil
                }
                return false
            }
            default {
                return false
            }
        }
    }

    private func IsNestedInterfaceAccessible(ifaceDef InterfaceSymbol) bool {
        if ifaceDef.ContainingType == nil {
            return true
        }
        let currentFunction = getCurrentFunction()
        if currentFunction != nil {
            return AccessibilityChecker.IsAccessible(ifaceDef.Accessibility, ifaceDef.ContainingType, currentFunction)
        }
        if binderCtx.CurrentContainingType is StructSymbol ambientClass {
            return AccessibilityChecker.IsAccessibleFromType(
                ifaceDef.Accessibility,
                ifaceDef.ContainingType as StructSymbol,
                ambientClass
            )
        }
        if binderCtx.CurrentContainingType is InterfaceSymbol ambientInterface &&
            ifaceDef.ContainingType is InterfaceSymbol declaringInterface {
            if ifaceDef.Accessibility != Accessibility.Protected && ifaceDef.Accessibility != Accessibility.Private {
                return true
            }
            if ifaceDef.Accessibility == Accessibility.Private {
                return object.ReferenceEquals(
                    ambientInterface.Definition ?? ambientInterface,
                    declaringInterface.Definition ?? declaringInterface
                )
            }
            return ambientInterface
                .SelfAndAllBaseInterfaces()
                .Any(
                    (candidate InterfaceSymbol) -> object.ReferenceEquals(
                        candidate.Definition ?? candidate,
                        declaringInterface.Definition ?? declaringInterface
                    )
                )
        }
        return AccessibilityChecker.IsAccessible(ifaceDef.Accessibility, ifaceDef.ContainingType, nil)
    }

    private func CheckNestedInterfaceConstraints(
        ifaceDef InterfaceSymbol,
        enclosingArgs ImmutableArray[TypeSymbol],
        ownArgs ImmutableArray[TypeSymbol],
        location TextLocation
    ) bool {
        let ownParams = ifaceDef.DeclaredTypeParameters
        let enclosingParams = StructSymbol.CollectEnclosingTypeParameters(ifaceDef)
        let hasEnclosingArgs = !enclosingParams.IsDefaultOrEmpty &&
            !enclosingArgs.IsDefaultOrEmpty &&
            enclosingArgs.Length == enclosingParams.Length
        let hasOwnArgs = !ownParams.IsDefaultOrEmpty && !ownArgs.IsDefaultOrEmpty && ownArgs.Length == ownParams.Length
        if !hasEnclosingArgs && !hasOwnArgs {
            return false
        }
        let effectiveEnclosingArgs = if hasEnclosingArgs {
            enclosingArgs
        } else {
            enclosingParams.CastArray[TypeSymbol]()
        }
        let effectiveOwnArgs = if hasOwnArgs { ownArgs } else { ownParams.CastArray[TypeSymbol]() }
        let (checkParams, checkArgs) = if !enclosingParams.IsDefaultOrEmpty && !ownParams.IsDefaultOrEmpty {
            (enclosingParams.AddRange(ownParams), effectiveEnclosingArgs.AddRange(effectiveOwnArgs))
        } else if !enclosingParams.IsDefaultOrEmpty {
            (enclosingParams, effectiveEnclosingArgs)
        } else {
            (ownParams, effectiveOwnArgs)
        }
        return Binder.CheckUserGenericTypeClauseConstraints($scope, Diagnostics, checkParams, checkArgs, location)
    }

    /// Whether [`segment`](paramref) is a pure namespace/package prefix component.
    /// Import aliases prevent peeling unless they target source packages.
    /// Leading segments also exclude values, predefined type aliases, and type parameters.
    /// Check import aliases before canonical lookup because namespace targets do not name types.
    /// Later components use the complete prefix through (cref:IsQualifiedSourceTypeBoundary).
    /// A simple name from another package must not stop the qualified lookup.
    /// Namespace aliases use source lookup to avoid recursive namespace resolution.
    /// Source ambiguity does not exclude an independently resolved CLR receiver.
    /// Exact lookup retains the complete prefix when binding the source type.
    ///
    /// The in-scope-value check is restricted to the leading segment because it
    /// is what distinguishes a genuine value-access chain (e.g.
    /// `myOahu.Foo.Ctor()`, where `myOahu` really is a value) from a
    /// namespace-qualified construction. Once a segment has already been
    /// accepted as a namespace-prefix component (i.e. peeling is past the first
    /// segment), the chain can no longer be reinterpreted as a value-access
    /// chain — there is no value at its head to access `.member` on — so a
    /// later segment coincidentally sharing a name with an unrelated in-scope
    /// value (e.g. a field or const declared on the enclosing type, see issue
    /// #2419) is not a genuine alternate interpretation and must not stop
    /// peeling.
    /// @param segment The dotted-name segment to classify.
    /// @param isLeadingSegment Whether [`segment`](paramref) is the first segment being peeled from
    /// the chain (as opposed to a later, already-committed continuation).
    /// @returns Whether the segment is a pure namespace/package prefix.
    private func IsNamespacePrefixSegment(segment string, isLeadingSegment bool = true) bool -> !isLeadingSegment ||
        !($scope.TryLookupSymbol(segment) is VariableSymbol) &&
        !(
            $scope.TryLookupImport(segment, out var import_) &&
                import_.IsAlias &&
                !$scope.TryMatchSourcePackagePrefix(import_.Target, out _)
        ) &&
        (
            if !(import_ is ImportSymbol aliasImport && aliasImport.IsAlias) {
                lookupType(segment) == nil
            } else {
                !binderCtx.TryLookupSourceType($scope, segment, preferredArity: -1, getCurrentFunction(), out _, out _)
            }
        ) &&
        !$scope.TryLookupImportedClass(segment, declaration: nil, out _)

    private func IsQualifiedSourceTypeBoundary(
        peeledSegments List[string],
        segment string
    ) bool -> peeledSegments.Count > 0 &&
        $scope.TryLookupQualifiedSourceType(
            $scope.ExpandQualifiedTypeName(peeledSegments.Append(segment).ToArray(), peeledSegments.Count + 1),
            preferredArity: -1,
            out _
        )

    private func ReportByRefLikeSourceTypeArguments(
        arguments ImmutableArray[TypeSymbol],
        syntax ExpressionSyntax
    ) bool {
        if arguments.IsDefaultOrEmpty {
            return false
        }
        for var i = 0; i < arguments.Length; i++ {
            if Binder.ReportByRefLikeGenericTypeArgument(
                Diagnostics,
                arguments[i],
                GetGenericTypeArgumentLocation(syntax, i, arguments.Length)
            ) {
                return true
            }
        }
        return false
    }

    private func GetGenericTypeArgumentLocation(
        syntax ExpressionSyntax,
        index int32,
        totalArgumentCount int32
    ) TextLocation {
        let ownCount = switch syntax {
            case indexed is IndexExpressionSyntax: indexed.Indices.Count
            case generic is GenericNameExpressionSyntax: generic.TypeArgumentList.Arguments.Count
            case call is CallExpressionSyntax: call.TypeArgumentList?.Arguments.Count ?? 0
            default: 0
        }
        let ownIndex = index - (totalArgumentCount - ownCount)
        if index < 0 || index >= totalArgumentCount || ownIndex < 0 || ownIndex >= ownCount {
            return syntax.Location
        }
        return switch syntax {
            case indexed is IndexExpressionSyntax: indexed.Indices[ownIndex].Location
            case generic is GenericNameExpressionSyntax: generic.TypeArgumentList.Arguments[ownIndex].Location
            case call is CallExpressionSyntax: call.TypeArgumentList?.Arguments[ownIndex].Location ?? syntax.Location
            default: syntax.Location
        }
    }

    /// Closes an open imported CLR generic definition over the CLR types of the
    /// bound type arguments (e.g. `ArrayPool`1` + `byte` ->
    /// `ArrayPool<byte>`) and surfaces it as an
    /// (cref:ImportedClassSymbol) so the existing static-member /
    /// static-call binding path resolves members against the closed
    /// construction. Shared by the index-expression and generic-name receiver
    /// resolvers (Issue #1209 / Issue #1323).
    private func TryCloseImportedGenericTypeReceiver(
        openClrType Type,
        typeArgs ImmutableArray[TypeSymbol],
        receiverSyntax ExpressionSyntax,
        @NotNullWhen(true) out constructedImported ImportedClassSymbol?
    ) bool -> TryCloseImportedGenericTypeReceiver(openClrType, typeArgs, receiverSyntax, out constructedImported, out _)

    /// Issue #4051: the [`failureHandled`](paramref) overload. The close
    /// can now fail for a reason it has already EXPLAINED — a type argument
    /// that violates the open definition's declared constraint (GS0152, added
    /// by #4032). A caller that treats every `false` as "not a type" then
    /// re-reads `Name[Arg]` as an index expression and invents a second,
    /// FALSE reason; `Nullable[string].Value` reported "Variable
    /// 'Nullable' doesn't exist" and "Variable 'string' doesn't exist" beside
    /// the accurate diagnostic, and `string` is a predefined type keyword.
    /// @remarks The flag is taken from the checker's RETURN VALUE, never from a
    /// `Diagnostics.Count` snapshot: `ReportUnsatisfiedGenericTypeConstraint`
    /// suppresses a byte-identical repeat (it is reached twice or three times
    /// per expression, because the binder probes the same receiver through
    /// several entry points before committing to a reading of it), so on the
    /// second probe the bag does not grow while the answer is still "this
    /// construction is invalid, stop". A count snapshot would therefore read
    /// "unexplained" on exactly the probe whose caller decides the message.
    /// @param openClrType The open generic CLR definition.
    /// @param typeArgs The bound type arguments.
    /// @param receiverSyntax The receiver syntax the diagnostic anchors to.
    /// @param constructedImported The closed construction on success.
    /// @param failureHandled On a `false` result, whether the failure already
    /// reported its own reason and the caller must not invent another.
    /// @returns Whether the construction closed.
    private func TryCloseImportedGenericTypeReceiver(
        openClrType Type,
        typeArgs ImmutableArray[TypeSymbol],
        receiverSyntax ExpressionSyntax,
        @NotNullWhen(true) out constructedImported ImportedClassSymbol?,
        out failureHandled bool
    ) bool {
        constructedImported = nil
        failureHandled = false
        let clrArgs = [typeArgs.Length]Type
        for var i = 0; i < typeArgs.Length; i++ {
            // Issue #1330 (#313 / #671): an in-scope generic type-parameter
            // argument (`Comparer[TResult].Create(...)`, `Comparer[U].Default`)
            // — or any other symbolic type that has no CLR type yet (a
            // not-yet-emitted user type) — has no concrete System.Type to close
            // the imported generic over. Mirror ConstructIfGeneric's type-erased
            // generic model and project such an argument onto System.Object for
            // the closed CLR shape, so the constructed-generic *type* receiver is
            // well formed and static-member access / static calls resolve. This
            // keeps the type-parameter receiver consistent with how the same
            // `Comparer[TResult]` shape binds in type-clause position.
            var clr Type? = if TypeSymbol.ContainsTypeParameter(typeArgs[i]) {
                typeof(object)
            } else {
                NullableTypeSymbol.GetEffectiveClrType(typeArgs[i])
            }
            clr ??= typeof(object)
            // Project the host CLR type argument onto the resolver's reference
            // set so it shares the open type's load context (its
            // MetadataLoadContext when references are supplied via /reference:),
            // which MakeGenericType requires (mirrors Binder.BindGenericClrType).
            clrArgs[i] = $scope.References!!.MapClrTypeToReferences(clr)!!
        }
        // Issue #4032 (review finding 1): a static member reached through a
        // closed imported generic — `Handler[string].Describe()` — closes the
        // receiver here, and this site did not ask the constraints. Measured on
        // the first review build: it emitted an instantiation the CLR refuses
        // and threw TypeLoadException. This is the receiver-shaped sibling of
        // the direct-construction and literal sites.
        if Binder.ReportUnsatisfiedGenericTypeConstraint(
            Diagnostics,
            openClrType,
            clrArgs,
            typeArgs,
            receiverSyntax.Location,
            bindingScope: $scope,
            typeArgumentLocation: (i int32) -> GetGenericTypeArgumentLocation(receiverSyntax, i, typeArgs.Length)
        ) {
            // Issue #4051: this failure EXPLAINED itself. Say so, so the caller
            // stops rather than re-reading `Name[Arg]` as an index expression
            // and reporting the type argument as a missing variable.
            failureHandled = true
            return false
        }
        try {
            let closed = openClrType.MakeGenericType(clrArgs)
            // Issues #1330/#2670: when any type argument is symbolic (including
            // a nested imported generic over a same-compilation user type), the
            // closed CLR shape above contains an object-erased slot. Carry the
            // symbolic constructed view alongside it so static-member access and
            // static calls recover symbolic member/return types
            // (`Comparer[TResult].Default : Comparer[TResult]`) and the emitter
            // parents the static member reference at the constructed
            // `Comparer<!TResult>` TypeSpec instead of the erased
            // `Comparer<object>` — yielding verifiable IL exactly as the
            // concrete-argument receiver does.
            // ADR-0172: a named-tuple-bearing argument at any nesting depth
            // (`List[List[(a int32, b string)]]`) shares its CLR backing with
            // the unnamed shape — only the symbolic view preserves the names.
            // Issue #3962: a fixed-length array `[N]T` shares its CLR backing
            // (`T[]`) with `[]T` and with every other length, so without the
            // symbolic view `EqualityComparer[[3]int32].Default` is exposed as
            // a metadata-only `EqualityComparer<int32[]>` and flows into an
            // `EqualityComparer[[4]int32]` slot through the metadata-recovery
            // leniency — the same erasure this issue closes elsewhere.
            // Issue #4024: the SLICE spelling `[]T` shares that backing and is
            // retained by the same gate, so `EqualityComparer[[]int32].Default`
            // no longer reads as a metadata-only `EqualityComparer<int32[]>`.
            let constructedReceiver = ImportedTypeSymbol.GetConstructed(closed, openClrType, typeArgs)
            let symbolicReceiver = if NativeSliceTypes.IsDefinition(closed, out _) ||
                ManagedReferenceTypes.IsDefinition(closed, out _) ||
                typeArgs.Any(
                    (a TypeSymbol) -> TypeSymbol.RequiresSymbolicProjection(a) ||
                        TypeSymbol.ContainsNamedTupleElements(a) ||
                        TypeSymbol.ContainsSourceArrayShape(a)
                ) {
                constructedReceiver
            } else {
                default(ImportedTypeSymbol?)
            }
            constructedImported = $scope.CreateImportedClassSymbol(
                closed,
                receiverSyntax,
                symbolicReceiver,
                constructedReceiver
            )
            return true
        } catch (ArgumentException) {
            return false
        }
    }

    /// ADR-0089 / issue #1030: binds the type-argument expression(s) of a
    /// generic-interface index receiver (`int32` in `IBox[int32]`) to
    /// (cref:TypeSymbol)s. Supports a single argument or a comma list
    /// (`IPair[int32, string]`). Each argument must be a simple/qualified
    /// name or a nested generic; non-type expressions cause a `false`
    /// result.
    /// @param argsSyntax The index expression's argument syntax.
    /// @param typeArgs The bound type arguments on success.
    /// @returns Whether every argument resolved to a type.
    private func TryBindTypeArgumentExpressions(
        argsSyntax ExpressionSyntax,
        out typeArgs ImmutableArray[TypeSymbol],
        reportInvalidSyntax bool = false
    ) bool {
        typeArgs = default(ImmutableArray[TypeSymbol])
        let builder = ImmutableArray.CreateBuilder[TypeSymbol]()
        for argExpr in FlattenCommaList(argsSyntax) {
            if !TryBuildTypeClauseFromExpression(argExpr, out var typeClause) {
                if reportInvalidSyntax {
                    Diagnostics.ReportUndefinedType(argExpr.Location, argExpr.SpanText)
                }
                return false
            }
            let bound TypeSymbol? = bindTypeClause(typeClause)
            if bound == nil {
                return false
            }
            builder.Add(bound)
        }
        if builder.Count == 0 {
            return false
        }
        typeArgs = builder.ToImmutable()
        return true
    }

    private func TryBindTypeArgumentExpressions(
        argumentSyntaxes GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax],
        out typeArgs ImmutableArray[TypeSymbol],
        reportInvalidSyntax bool = false
    ) bool {
        let builder = ImmutableArray.CreateBuilder[TypeSymbol](argumentSyntaxes.Count)
        for argumentSyntax in argumentSyntaxes {
            if !TryBindTypeArgumentExpressions(argumentSyntax, out var argumentTypes, reportInvalidSyntax) {
                typeArgs = default(ImmutableArray[TypeSymbol])
                return false
            }
            builder.AddRange(argumentTypes)
        }
        typeArgs = builder.MoveToImmutable()
        return typeArgs.Length > 0
    }

    /// Issues #1201 / #3334: attempts to resolve an unqualified identifier
    /// against static members exposed by a non-alias imported type or referenced
    /// package. Binds against the single match through the same static-member
    /// paths used by explicit CLR type access; reports GS0414 when two or more
    /// imported containers expose a member of that name.
    /// @param syntax The bare-name reference being resolved.
    /// @param result The bound static-member access, when one is produced.
    /// @returns `true` when an imported static member matched (or an ambiguity was reported).
    private func TryBindImportedStaticMember(
        syntax NameExpressionSyntax,
        @NotNullWhen(true) out result BoundExpression?
    ) bool {
        result = nil
        let name = syntax.IdentifierToken.ValueText
        var match StructSymbol? = nil
        var ambiguous = false
        for importedType in binderCtx.GetStaticImportTypes() {
            if !BinderContext.ImportedTypeExposesStaticMember(importedType, name) {
                continue
            }
            if match == nil {
                match = importedType
            } else if !object.ReferenceEquals(match, importedType) {
                ambiguous = true
                break
            }
        }
        if ambiguous || match != nil {
            if (this.function?.StaticOwnerType ?? this.function?.ReceiverType) is {} lexicalOwner &&
                memberLookup.FindLexicalMemberOwner(lexicalOwner, name) != nil {
                return false
            }
        }
        if ambiguous {
            Diagnostics.ReportAmbiguousImportedStaticMember(syntax.IdentifierToken.Location, name)
            result = BoundErrorExpression(nil)
            return true
        }
        if match != nil {
            result = BindUserTypeStaticMemberAccess(match, syntax)
            return true
        }
        // Issues #3334 / ADR-0134: fall back to static members on imported CLR
        // types and referenced packages' synthetic `<Program>` holders. Only
        // consulted when no same-compilation source class exposed the member.
        var clrMatch Type? = nil
        var clrAmbiguous = false
        for clrType in $scope.EnumerateStaticImportClrTypes() {
            if !BinderContext.ClrTypeExposesStaticMember(clrType, name) {
                continue
            }
            if clrMatch == nil {
                clrMatch = clrType
            } else if !clrMatch.IsSameAs(clrType) {
                clrAmbiguous = true
                break
            }
        }
        if clrAmbiguous || clrMatch != nil {
            if (this.function?.StaticOwnerType ?? this.function?.ReceiverType) is {} lexicalOwner &&
                memberLookup.FindLexicalMemberOwner(lexicalOwner, name) != nil {
                return false
            }
        }
        if clrAmbiguous {
            Diagnostics.ReportAmbiguousImportedStaticMember(syntax.IdentifierToken.Location, name)
            result = BoundErrorExpression(nil)
            return true
        }
        if clrMatch != nil {
            let classSymbol = $scope.CreateImportedClassSymbol(clrMatch, syntax)
            result = BindAccessorStep(receiver: nil, classSymbol, syntax)
            return true
        }
        return false
    }

    private func BindUserTypeStaticMemberAccess(structSym StructSymbol, ne NameExpressionSyntax) BoundExpression {
        let memberName = ne.IdentifierToken.ValueText
        // ADR-0112: static field/property lookups go through the canonical layer.
        if TypeMemberModel.TryGetStaticFieldIncludingInherited(
            structSym,
            memberName,
            out var field,
            out var fieldOwner
        ) {
            if !AccessibilityChecker.IsAccessible(field.Accessibility, fieldOwner, function) {
                Diagnostics.ReportMemberInaccessible(ne.Location, field.Name, fieldOwner.Name, field.Accessibility)
            }
            let fieldType = fieldOwner.SubstituteMemberType(field.Type)
            return BoundFieldAccessExpression(nil, receiver: nil, fieldOwner, field, fieldType, narrowedType: nil)
        }
        if TypeMemberModel.TryGetStaticPropertyIncludingInherited(
            structSym,
            memberName,
            out var prop,
            out var propertyOwner
        ) {
            if !AccessibilityChecker.IsAccessible(prop.GetterAccessibility, propertyOwner, function) {
                Diagnostics.ReportMemberInaccessible(
                    ne.Location,
                    prop.Name,
                    propertyOwner.Name,
                    prop.GetterAccessibility
                )
            }
            return BoundPropertyAccessExpression(nil, receiver: nil, propertyOwner, prop)
        }
        // ADR-0112: a static (shared) method named here in non-call position is a
        // method group with a null receiver. Overload selection (when more than
        // one shared overload shares the name) is deferred to the conversion
        // classifier, driven by the target delegate signature.
        let staticMethods = TypeMemberModel.GetMethods(
            structSym,
            memberName,
            MemberQuery.InheritedStatic(MemberKinds.Method)
        )
        if TryBuildUserMethodGroup(receiver: nil, staticMethods, out var staticGroup, staticOwnerType: structSym) {
            return staticGroup
        }
        let inheritedImportedType = TypeMemberModel.GetNearestImportedBase(structSym)
        if inheritedImportedType != nil &&
            MemberLookupHandleQueries.HasImportedClrMemberSurface(inheritedImportedType) {
            let imported = CreateInheritedImportedClassSymbol(inheritedImportedType, ne)
            return BindAccessorStep(receiver: nil, imported, ne)
        }
        Diagnostics.ReportUnableToFindMember(
            ne.Location,
            memberName,
            DiagnosticPayloads.ForMissingMember(
                memberName,
                DiagnosticPayloads.ResolveReceiverSpan(ne, diagnosticText: ne.Location.Text),
                structSym
            )
        )
        return BoundErrorExpression(nil)
    }

    internal func BindUserTypeStaticCall(
        structSym StructSymbol,
        ce CallExpressionSyntax,
        preboundArguments ImmutableArray[BoundExpression] = default(ImmutableArray[BoundExpression]),
        preArgumentsNarrowing StatementBinder.NarrowingBindSnapshot = default(StatementBinder.NarrowingBindSnapshot),
        qualifierSyntax ExpressionSyntax? = nil,
        hasStaticQualifier bool = true
    ) BoundExpression -> BindUserTypeStaticCall(
        cast[TypeSymbol](structSym),
        ce,
        preboundArguments,
        preArgumentsNarrowing,
        qualifierSyntax,
        hasStaticQualifier
    )

    /// Issue #1433: resolves `TypeName.method(args)` for a static
    /// (`shared`) method declared on a user struct/class OR interface. The
    /// member-resolution and overload/substitution logic is identical for both
    /// owner kinds (it routes through the canonical (cref:TypeMemberModel)
    /// layer, ADR-0112); only the generic-owner carried to the emitter differs:
    /// a constructed generic struct goes through
    /// (cref:BoundCallExpression.StaticGenericOwnerType) (issue #1209) and
    /// a constructed generic interface through
    /// (cref:BoundCallExpression.StaticGenericInterfaceOwnerType) (issue
    /// #1030 parenting extended to methods) so the call is parented at the
    /// correct construction `TypeSpec`. A non-generic owner of either kind
    /// emits a bare `MethodDef` token.
    internal func BindUserTypeStaticCall(
        ownerType TypeSymbol,
        ce CallExpressionSyntax,
        preboundArguments ImmutableArray[BoundExpression] = default(ImmutableArray[BoundExpression]),
        preArgumentsNarrowing StatementBinder.NarrowingBindSnapshot = default(StatementBinder.NarrowingBindSnapshot),
        qualifierSyntax ExpressionSyntax? = nil,
        hasStaticQualifier bool = true
    ) BoundExpression {
        let frame = CallCandidateRecorder.Begin(ce, ownerType)
        let startedLiteralCache = binderCtx.BeginCallLiteralCache(ce)
        binderCtx.ExpectCallArguments(ce.Arguments)
        // ADR-0225 D6.5: the overload and argument reports of this call depend on its candidate set.
        let callDiagnostics = Diagnostics
        let callFramePushed = callDiagnostics.PushCallFrame(ce, PrefixCallKind.Member)
        try {
            var bound = BindUserTypeStaticCallCore(
                ownerType,
                ce,
                preboundArguments,
                preArgumentsNarrowing,
                qualifierSyntax,
                hasStaticQualifier
            )
            if verifyCallArgumentsAfterConversions != nil {
                bound = verifyCallArgumentsAfterConversions(
                    ce.Arguments,
                    bound,
                    () -> BindUserTypeStaticCallCore(
                        ownerType,
                        ce,
                        qualifierSyntax: qualifierSyntax,
                        hasStaticQualifier: hasStaticQualifier
                    )
                ) ??
                    bound
            }
            binderCtx.CompleteCall(bound, ce.Arguments, call: ce)
            CallCandidateRecorder.Stamp(frame, bound)
            // #6179: a later member of an incomplete owner type can retarget the call.
            PrefixRetarget.NoteCall(ce, PrefixCallKind.Member, bound, ownerType)
            return bound
        } finally {
            binderCtx.EndRetriedBindingCaches(startedLiteralCache)
            CallCandidateRecorder.End(frame)
            callDiagnostics.PopCallFrame(callFramePushed)
        }
    }

    internal func BindSelectedBareStaticCall(
        owner StructSymbol,
        syntax CallExpressionSyntax,
        arguments ImmutableArray[BoundExpression],
        preArgumentsNarrowing StatementBinder.NarrowingBindSnapshot,
        selected FunctionSymbol
    ) BoundExpression -> BindUserTypeStaticCallCore(
        owner,
        syntax,
        arguments,
        preArgumentsNarrowing,
        hasStaticQualifier: false,
        selectedOverload: selected
    )

    private func BindUserTypeStaticCallCore(
        ownerType TypeSymbol,
        ce CallExpressionSyntax,
        preboundArguments ImmutableArray[BoundExpression] = default(ImmutableArray[BoundExpression]),
        preboundNarrowing StatementBinder.NarrowingBindSnapshot = default(StatementBinder.NarrowingBindSnapshot),
        qualifierSyntax ExpressionSyntax? = nil,
        hasStaticQualifier bool = true,
        selectedOverload FunctionSymbol? = nil
    ) BoundExpression {
        let structSym StructSymbol? = ownerType as StructSymbol
        let ifaceSym = ownerType as InterfaceSymbol
        let methodName = ce.Identifier.ValueText
        let layoutOk = overloads.TryAnalyzeCallArgumentLayout(ce.Arguments, out _, out var argumentNames)
        let layoutDiagMark = Diagnostics.Count
        let preArgumentsNarrowing = if preboundArguments.IsDefault {
            CaptureNarrowingBindSnapshot()
        } else {
            preboundNarrowing
        }
        let preAppliedCallableProperty = ApplyPreArgumentsCallablePropertyEffects(
            receiver: nil,
            ownerType,
            classSymbol: nil,
            methodName,
            ce,
            isStatic: true
        )
        if PrefixBindingContext.Current is {} prefixCut &&
            !prefixCut.LaterOverloadsPossible &&
            (structSym != nil || ifaceSym != nil) {
            let staticMethods = TypeMemberModel.GetMethods(
                ownerType,
                methodName,
                if structSym != nil {
                    MemberQuery.InheritedStatic(MemberKinds.Method)
                } else {
                    MemberQuery.Static(MemberKinds.Method)
                }
            )
            if staticMethods.Length == 1 && !staticMethods[0].IsGeneric {
                PrefixBindingContext.AddFixedSignatureCall(ce)
            }
        }
        let bindStaticArgumentsAndDispatch = func() BoundExpression {
            let boundArguments = ImmutableArray.CreateBuilder[BoundExpression]()
            var deferredStaticLambdaIndices List[int32]? = nil
            var staticArgIndex = 0
            for argument in ce.Arguments {
                let inner = OverloadResolver.UnwrapNamedArgumentValue(argument)
                var boundArgument BoundExpression? = nil
                if !preboundArguments.IsDefault {
                    boundArgument = preboundArguments[staticArgIndex]
                }
                let refArgument RefArgumentExpressionSyntax? = inner as RefArgumentExpressionSyntax
                if boundArgument == nil && refArgument != nil {
                    boundArgument = BindRefArgumentExpression(refArgument, parameter: nil)
                }
                if layoutOk &&
                    IsUntypedArrowLambda(inner) &&
                    (boundArgument == nil || boundArgument is BoundErrorExpression) {
                    (
                        (
                            if deferredStaticLambdaIndices == nil {
                                (deferredStaticLambdaIndices = List[int32]())
                            } else {
                                deferredStaticLambdaIndices
                            }
                        )!!
                    ).Add(staticArgIndex)
                    boundArgument = BoundErrorExpression(OverloadResolver.GetLambdaArgumentSyntax(inner) ?? inner)
                }
                if boundArgument == nil {
                    if layoutOk {
                        boundArgument = BindArgumentDeferringBranchy(inner)
                    } else {
                        boundArgument = BindExpression(inner)
                    }
                }
                if preboundArguments.IsDefault {
                    ApplySubExpressionNarrowingEffects(inner, boundArgument)
                }
                boundArguments.Add(boundArgument)
                staticArgIndex++
            }
            let initialArguments = boundArguments.ToImmutable()
            let overloadDiagMark = Diagnostics.Count
            let prevPreArgsNarrowing = activePreCallArgumentsNarrowing
            activePreCallArgumentsNarrowing = preArgumentsNarrowing
            try {
                var bound = BindUserTypeStaticCallAfterArguments(
                    ownerType,
                    structSym,
                    ifaceSym,
                    methodName,
                    ce,
                    argumentNames,
                    initialArguments,
                    deferredStaticLambdaIndices,
                    qualifierSyntax,
                    hasStaticQualifier,
                    selectedOverload
                )
                if layoutOk && conversions.TryRefreshReboundArguments(initialArguments, out var refreshedArguments) {
                    Diagnostics.TruncateNonReboundSince(overloadDiagMark)
                    bound = BindUserTypeStaticCallAfterArguments(
                        ownerType,
                        structSym,
                        ifaceSym,
                        methodName,
                        ce,
                        argumentNames,
                        refreshedArguments,
                        deferredStaticLambdaIndices,
                        qualifierSyntax,
                        hasStaticQualifier,
                        selectedOverload
                    )
                }
                return bound
            } finally {
                activePreCallArgumentsNarrowing = prevPreArgsNarrowing
            }
        }
        let prevSelectedProp = lastSelectedCallablePropertyLoad
        lastSelectedCallablePropertyLoad = nil
        try {
            var result = bindStaticArgumentsAndDispatch()
            if layoutOk &&
                !preAppliedCallableProperty &&
                lastSelectedCallablePropertyLoad is {} selectedPropLoad &&
                ce.Arguments.Count > 0 {
                lastSelectedCallablePropertyLoad = nil
                result = Diagnostics.ReplaceDiagnosticsIn(
                    ce.Location,
                    () -> {
                        for arg in ce.Arguments {
                            $scope.RemoveVariablesDeclaredInSpan(arg.SyntaxTree, arg.Span)
                        }
                        RestoreNarrowingBindSnapshot(preArgumentsNarrowing)
                        ApplySubExpressionNarrowingEffects(ce.Identifier, selectedPropLoad)
                        return bindStaticArgumentsAndDispatch()
                    }
                )
            }
            if !layoutOk {
                Diagnostics.TruncateTo(layoutDiagMark)
                for arg in ce.Arguments {
                    $scope.RemoveVariablesDeclaredInSpan(arg.SyntaxTree, arg.Span)
                }
                RestoreNarrowingBindSnapshot(preArgumentsNarrowing)
                return if result is BoundErrorExpression {
                    result
                } else {
                    BoundErrorExpression.FindFailedCall(result) ?? BoundErrorExpression(nil)
                }
            }
            return result
        } finally {
            lastSelectedCallablePropertyLoad = prevSelectedProp
        }
    }

    private func BindUserTypeStaticCallAfterArguments(
        ownerType TypeSymbol,
        structSym StructSymbol?,
        ifaceSym InterfaceSymbol?,
        methodName string,
        ce CallExpressionSyntax,
        argumentNames ImmutableArray[string],
        arguments ImmutableArray[BoundExpression],
        deferredStaticLambdaIndices List[int32]?,
        qualifierSyntax ExpressionSyntax? = nil,
        hasStaticQualifier bool = true,
        selectedOverload FunctionSymbol? = nil
    ) BoundExpression {
        var arguments = arguments
        // Issue #940: resolve static (shared) method overloads against the FULL
        // method group by arity, parameter types, and ref-kinds — identical to
        // the instance-method path — instead of taking the first by-name match
        // and arity-checking it (which rejected every overload but the first,
        // surfacing GS0144). The group is obtained through the ADR-0112
        // canonical member-resolution layer; OverloadResolver selects the best
        // candidate (and reports ambiguity / no-applicable-overload exactly as
        // for instance methods). A single-candidate group is returned unchanged
        // so the legacy per-position arity/optional/variadic diagnostics below
        // still apply (e.g. genuine arity mismatch on a non-overloaded method).
        let staticMethodGroup = if selectedOverload != nil {
            ImmutableArray.Create(selectedOverload)
        } else {
            TypeMemberModel.GetMethods(
                ownerType,
                methodName,
                if structSym != nil {
                    MemberQuery.InheritedStatic(MemberKinds.Method)
                } else {
                    MemberQuery.Static(MemberKinds.Method)
                }
            )
        }
        if !staticMethodGroup.IsDefaultOrEmpty {
            let selectionGroup = BuildConstructedStaticOverloadGroup(
                structSym,
                staticMethodGroup,
                out var originalMethods
            )
            if deferredStaticLambdaIndices != nil {
                let prepared = arguments.ToBuilder()
                overloads.BindDeferredExpressionTreeArguments(selectionGroup, prepared, ce, argumentNames, ownerType)
                arguments = prepared.ToImmutable()
            }
            var method FunctionSymbol? = overloads.SelectInstanceOverloadOrReport(
                selectionGroup,
                arguments,
                ce,
                methodName,
                argumentNames,
                ownerType
            )
            if method == nil {
                return BoundErrorExpression(nil)
            }
            arguments = overloads.RetrySingleUserCallArguments(method, arguments, ce, argumentNames, ownerType)
            if originalMethods != nil && originalMethods.TryGetValue(method, out var originalMethod) {
                method = originalMethod
            }
            let effectiveOwnerType = if structSym != nil && method.StaticOwnerType is StructSymbol declaredOwner {
                cast[TypeSymbol](TypeMemberModel.ResolveStaticMemberOwner(structSym, declaredOwner))
            } else {
                ownerType
            }
            let effectiveStructOwner = effectiveOwnerType as StructSymbol
            let effectiveInterfaceOwner = effectiveOwnerType as InterfaceSymbol
            let ownerDefinition TypeSymbol? = if effectiveStructOwner?.Definition is {} structDefinition {
                cast[TypeSymbol?](structDefinition)
            } else {
                (effectiveInterfaceOwner?.Definition as TypeSymbol?)
            }
            let ownerDefTypeParameters = effectiveStructOwner?.Definition?.TypeParameters ??
                effectiveInterfaceOwner?.Definition?.TypeParameters ??
                ImmutableArray[TypeParameterSymbol].Empty
            let ownerTypeArguments = effectiveStructOwner?.TypeArguments ??
                effectiveInterfaceOwner?.TypeArguments ??
                ImmutableArray[TypeSymbol].Empty
            // Issue #2071: enforce `protected`/`private` accessibility on static
            // (`shared`) method calls, mirroring the instance-call check in
            // OverloadResolver.BindUserInstanceCall (#950/#2044/#2058). Static
            // methods carry their declaring type via StaticOwnerType (they have
            // no receiver), unlike instance methods which use ReceiverType.
            if method.StaticOwnerType is StructSymbol methodDeclaringType &&
                !AccessibilityChecker.IsAccessible(method.Accessibility, methodDeclaringType, function) {
                Diagnostics.ReportMemberInaccessible(
                    ce.Identifier.Location,
                    method.Name,
                    methodDeclaringType.Name,
                    method.Accessibility
                )
            }
            // Issue #951: bind any deferred un-typed arrow lambda against the
            // selected static method's delegate-typed parameter so its omitted
            // parameter type(s) and inferred return type are filled in from the
            // parameter shape. Static (`shared`) methods carry no receiver
            // parameter, so the argument index maps directly to the parameter
            // index. A non-delegate parameter leaves the lambda deferred; it is
            // then bound with no target (surfacing GS0304).
            if deferredStaticLambdaIndices != nil {
                let rebound = arguments.ToBuilder()
                for idx in deferredStaticLambdaIndices {
                    if !(rebound[idx] is BoundErrorExpression{Syntax: LambdaExpressionSyntax staticLambda}) {
                        continue
                    }
                    let sourceArgSyntax = if idx < ce.Arguments.Count {
                        OverloadResolver.UnwrapNamedArgumentValue(ce.Arguments[idx])
                    } else {
                        cast[ExpressionSyntax](staticLambda)
                    }
                    if idx < method.Parameters.Length &&
                        MemberLookup.TryGetExpressionTreeDelegateTypeFromSymbol(method.Parameters[idx].Type, out _) &&
                        TypeSymbol.ContainsTypeParameter(method.Parameters[idx].Type) {
                        // Bind the tree after its method type arguments are known.
                        continue
                    }
                    if idx < method.Parameters.Length &&
                        TryBindLambdaExpressionWithTargetType(
                            sourceArgSyntax,
                            method.Parameters[idx].Type,
                            out var boundStaticLambda
                        ) {
                        rebound[idx] = boundStaticLambda
                    } else {
                        rebound[idx] = lambdas.BindLambdaExpression(staticLambda)
                    }
                }
                arguments = rebound.ToImmutable()
            }
            // The type arguments are checked before the value arguments, as C# reports CS0308 (#6186).
            if !method.IsGeneric && ce.TypeArgumentList is {} unexpectedTypeArguments {
                overloads.ReportTypeArgumentsOnNonGenericFunction(
                    unexpectedTypeArguments,
                    method.Name,
                    rejectedCall: ce
                )
                return BoundErrorExpression(nil)
            }
            // ADR-0101 follow-up / issue #812: a user-declared static method
            // may declare a trailing variadic parameter. Allow flexible
            // arity, infer the element type from trailing args (if generic),
            // and pack / pass-through trailing args into a single slice
            // argument before the per-position conversion loop.
            let isVariadic = method.Parameters.Length > 0 && method.Parameters[method.Parameters.Length - 1].IsVariadic
            let fixedParamCount = if isVariadic { method.Parameters.Length - 1 } else { method.Parameters.Length }
            let methodParameterNameAt(int32) -> string = (parameterIndex int32) -> method!!
                .Parameters[parameterIndex]
                .CallSiteName
            let methodParameterIsOptional(int32) -> bool = (parameterIndex int32) -> method!!
                .Parameters[parameterIndex]
                .HasExplicitDefaultValue
            // ADR-0063 / issue #936: count the leading non-optional parameters.
            // A static (`shared`) call may omit any trailing parameter that
            // declares a default value, mirroring the instance-call path in
            // OverloadResolver. Omitted slots are synthesized below from each
            // parameter's captured default constant.
            var requiredParamCount = method.Parameters.Length
            for var i = method.Parameters.Length - 1; i >= 0; i-- {
                if method.Parameters[i].HasExplicitDefaultValue {
                    requiredParamCount = i
                } else {
                    break
                }
            }
            var requiredFixedParamCount = fixedParamCount
            while requiredFixedParamCount > 0 &&
                method.Parameters[requiredFixedParamCount - 1].HasExplicitDefaultValue {
                requiredFixedParamCount--
            }
            if isVariadic {
                if arguments.Length < requiredFixedParamCount {
                    Diagnostics.ReportTooFewArgumentsForVariadic(
                        ce.Location,
                        method.Name,
                        requiredFixedParamCount,
                        arguments.Length
                    )
                    return BoundErrorExpression(nil)
                }
            } else if arguments.Length < requiredParamCount || arguments.Length > method.Parameters.Length {
                let selected = method
                Diagnostics.ReportInapplicableCall(
                    ce,
                    () -> Diagnostics.ReportWrongArgumentCount(
                        ce.Location,
                        selected.Name,
                        selected.Parameters.Length,
                        arguments.Length
                    ),
                    selected
                )
                return BoundErrorExpression(nil)
            }
            if isVariadic &&
                !overloads.ValidateExpandedVariadicNamedArguments(
                    argumentNames,
                    fixedParamCount,
                    methodParameterNameAt,
                    method.Name,
                    ce
                ) {
                return BoundErrorExpression(nil)
            }
            var parameterSyntax []ExpressionSyntax?
            if !argumentNames.IsDefault && !isVariadic {
                if !overloads.TryReorderUserCallArguments(
                    ce.Arguments,
                    arguments,
                    method.Parameters.Length,
                    methodParameterNameAt,
                    methodParameterIsOptional,
                    method.Name,
                    out parameterSyntax,
                    out arguments
                ) {
                    return BoundErrorExpression(nil)
                }
                let filledArguments = arguments.ToBuilder()
                let reorderedStaticCallerInfo = CallerInfo.ForUserCall(
                    ce.Location,
                    getCurrentFunction(),
                    method.Parameters,
                    parameterSyntax
                )
                for var i = 0; i < filledArguments.Count; i++ {
                    filledArguments[i] ??= OverloadResolver.CreateOptionalUserDefaultArgument(
                        method.Parameters[i],
                        callerInfo: reorderedStaticCallerInfo
                    )
                }
                arguments = filledArguments.MoveToImmutable()
            } else {
                parameterSyntax = [ce.Arguments.Count]ExpressionSyntax?
                for var i = 0; i < ce.Arguments.Count; i++ {
                    parameterSyntax[i] = ce.Arguments[i]
                }
            }
            let staticMethodCallerInfo = CallerInfo.ForUserCall(
                ce.Location,
                getCurrentFunction(),
                method.Parameters,
                parameterSyntax
            )
            if isVariadic && arguments.Length < fixedParamCount {
                let padded = ImmutableArray.CreateBuilder[BoundExpression](fixedParamCount)
                padded.AddRange(arguments)
                for var i = arguments.Length; i < fixedParamCount; i++ {
                    padded.Add(
                        OverloadResolver.CreateOptionalUserDefaultArgument(
                            method.Parameters[i],
                            callerInfo: staticMethodCallerInfo
                        )
                    )
                }
                arguments = padded.MoveToImmutable()
                Array.Resize(&parameterSyntax, fixedParamCount)
            }
            // Issue #1379: a `shared` (static) method on a generic user type may
            // reference the type's own type parameter(s) in its return type
            // and/or parameter types (`func Make(v T) Box[T]`). When the receiver
            // is a closed construction (`Box[int32]`), seed the substitution map
            // with the struct's type parameters -> the construction's type
            // arguments so the call's return (and parameter) types are surfaced
            // closed (`Box[int32]`), not the raw/open form (which fails the
            // conversion to the closed type, GS0155). This is the user-defined
            // counterpart of the imported-generic fix in issue #1216 and exercises
            // the binding receiver added in issue #1323.
            var substitution Dictionary[TypeParameterSymbol, TypeSymbol]? = nil
            if effectiveStructOwner != nil && !effectiveStructOwner.EnclosingTypeArguments.IsDefaultOrEmpty {
                let enclosingParams = StructSymbol.CollectEnclosingTypeParameters(effectiveStructOwner)
                let enclosingCount = Math.Min(
                    enclosingParams.Length,
                    effectiveStructOwner.EnclosingTypeArguments.Length
                )
                if enclosingCount > 0 {
                    substitution = Dictionary[TypeParameterSymbol, TypeSymbol]()
                    for var i = 0; i < enclosingCount; i++ {
                        substitution[enclosingParams[i]] = effectiveStructOwner.EnclosingTypeArguments[i]
                    }
                }
            }
            if ownerDefinition != nil &&
                !object.ReferenceEquals(ownerDefinition, effectiveOwnerType) &&
                !ownerTypeArguments.IsDefaultOrEmpty &&
                !ownerDefTypeParameters.IsDefaultOrEmpty {
                substitution ??= Dictionary[TypeParameterSymbol, TypeSymbol]()
                let defParams = ownerDefTypeParameters
                let count = Math.Min(defParams.Length, ownerTypeArguments.Length)
                for var i = 0; i < count; i++ {
                    substitution[defParams[i]] = ownerTypeArguments[i]
                }
            }
            // Issue #312 / ADR-0020: resolve a generic static method's own type
            // arguments from an explicit `[T1, T2]` list at the call site or by
            // left-to-right inference from argument types.
            if method.IsGeneric {
                substitution ??= Dictionary[TypeParameterSymbol, TypeSymbol]()
                OverloadResolver.SeedFixedOwnerTypeParameters(effectiveOwnerType, substitution)
                if ce.TypeArgumentList is {} typeArgumentList {
                    let explicitArgs = typeArgumentList.Arguments
                    if explicitArgs.Count != method.TypeParameters.Length {
                        Diagnostics.ReportWrongTypeArgumentCount(
                            typeArgumentList.Location,
                            method.Name,
                            method.TypeParameters.Length,
                            explicitArgs.Count
                        )
                        return BoundErrorExpression(nil)
                    }
                    for var i = 0; i < explicitArgs.Count; i++ {
                        let ta TypeSymbol? = bindTypeClause(explicitArgs[i])
                        if ta == nil {
                            return BoundErrorExpression(nil)
                        }
                        substitution[method.TypeParameters[i]] = ta
                    }
                } else {
                    // ADR-0101 follow-up / issue #812: when the static method is
                    // variadic, fixed parameters infer pairwise as before;
                    // for the variadic slot, infer the element type from each
                    // trailing argument. A single trailing `[]U` arg with
                    // pass-through inference still infers `T=U`.
                    let inferenceLimit = if isVariadic { fixedParamCount } else { arguments.Length }
                    for var i = 0; i < inferenceLimit; i++ {
                        if i >= parameterSyntax.Length || parameterSyntax[i] == nil {
                            continue
                        }
                        Binder.InferTypeArguments(
                            method.Parameters[i].Type,
                            RefCapabilities.GetInferenceType(method.Parameters[i], arguments[i]),
                            substitution
                        )
                    }
                    if isVariadic {
                        let variadicParam = method.Parameters[method.Parameters.Length - 1]
                        let variadicElementType = VariadicCarriers.GetElementType(variadicParam.Type)
                        let trailingCount = arguments.Length - fixedParamCount
                        if trailingCount == 1 &&
                            RefCapabilities.GetValueArgumentInferenceType(
                                arguments[fixedParamCount].Type
                            ) is SliceTypeSymbol singleSlice {
                            Binder.InferTypeArguments(variadicElementType, singleSlice.ElementType, substitution)
                        } else {
                            for var i = fixedParamCount; i < arguments.Length; i++ {
                                Binder.InferTypeArguments(
                                    variadicElementType,
                                    RefCapabilities.GetValueArgumentInferenceType(arguments[i].Type),
                                    substitution
                                )
                            }
                        }
                    }
                    overloads.InferFromExpressionTreeArguments(
                        method.TypeParameters,
                        method.Parameters,
                        0,
                        arguments[.. inferenceLimit],
                        substitution
                    )
                    for tp in method.TypeParameters {
                        if !substitution.TryGetValue(tp, out var inferred) ||
                            binderCtx.ContainsOutOfScopeTypeParameter(inferred, function) {
                            Diagnostics.ReportTypeArgumentInferenceFailed(ce.Identifier.Location, method.Name, tp.Name)
                            return BoundErrorExpression(nil)
                        }
                    }
                }
                let constraintLocation = if ce.TypeArgumentList != nil {
                    ce.TypeArgumentList.Location
                } else {
                    ce.Identifier.Location
                }
                for tp in method.TypeParameters {
                    let typeArg = substitution[tp]
                    if !Binder.SatisfiesConstraint(typeArg, tp, substitution) {
                        Diagnostics.ReportTypeArgumentDoesNotSatisfyConstraint(
                            constraintLocation,
                            tp.Name,
                            typeArg,
                            Binder.DescribeConstraint(tp)
                        )
                        return BoundErrorExpression(nil)
                    }
                }
            }
            using let _ = Diagnostics.PushCallDiagnosticContext(
                DiagnosticBag.CallDiagnosticContext(
                    callText: ce.Location.Text,
                    callSpan: ce.Location.Span,
                    calleeName: method.Name,
                    calleeFunction: method,
                    receiverMemberNode: ce,
                    receiverType: ownerType,
                    sourceTypeSubstitution: substitution
                )
            )
            // ADR-0101 follow-up / issue #812: pack / pass-through for the
            // variadic slot. A single trailing arg whose type already equals
            // the substituted slice type passes through; otherwise wrap the
            // trailing args in a fresh `[]T` slice. Empty trailing => empty
            // slice.
            var permutedArgs ImmutableArray[BoundExpression]
            if isVariadic {
                let variadicParam = method.Parameters[method.Parameters.Length - 1]
                let sliceType = variadicParam.Type
                let substitutedSlice = if substitution != nil {
                    Binder.SubstituteType(sliceType, substitution, $scope.References!!.MapClrTypeToReferences)
                } else {
                    sliceType
                }
                var hasVariadicErrors = false
                // Issue #1823: route through the #1630 canonical helper so
                // trailing elements get the same per-element coercion applied
                // at every other variadic pack site (previously packed raw,
                // uncoerced elements here). Coerce against the SUBSTITUTED
                // slice's element type since generic type arguments may have
                // been inferred/substituted above.
                let variadicArgumentLocation(int32) -> TextLocation = (i int32) -> if i < ce.Arguments.Count {
                    ce.Arguments[i].Location
                } else {
                    ce.Identifier.Location
                }
                permutedArgs = OverloadResolver.PackOrPassThroughVariadicArguments(
                    conversions,
                    Diagnostics,
                    ce,
                    arguments,
                    fixedParamCount,
                    substitutedSlice,
                    variadicParam.Name,
                    variadicArgumentLocation,
                    &hasVariadicErrors
                )
                if hasVariadicErrors {
                    return BoundErrorExpression(nil)
                }
            } else {
                // ADR-0063 / issue #936: pad any trailing optional parameters
                // the static call omitted with their captured default values so
                // the per-position conversion loop binds the full parameter
                // list (matching instance-method behavior).
                if arguments.Length < method.Parameters.Length {
                    let padded = ImmutableArray.CreateBuilder[BoundExpression](method.Parameters.Length)
                    padded.AddRange(arguments)
                    for var i = arguments.Length; i < method.Parameters.Length; i++ {
                        padded.Add(
                            OverloadResolver.CreateOptionalUserDefaultArgument(
                                method.Parameters[i],
                                callerInfo: staticMethodCallerInfo
                            )
                        )
                    }
                    permutedArgs = padded.MoveToImmutable()
                } else {
                    permutedArgs = arguments
                }
            }
            let convertedArgs = ImmutableArray.CreateBuilder[BoundExpression](permutedArgs.Length)
            for var i = 0; i < permutedArgs.Length; i++ {
                let paramType = method.Parameters[i].Type
                // ADR-0060 / issue #1139: an inline-decl `out var n` / `out let
                // n` / `out _` was bound with TypeSymbol.Error in the first
                // pass (before the static method was resolved) and never
                // declared a local. Now that overload resolution has chosen the
                // method — and the method type-argument substitution is known —
                // re-bind it (via the shared helper used by the instance path)
                // so the synthesized local is typed from the resolved
                // (substituted) out-parameter pointee type and leaks into the
                // enclosing block scope. The out-var arg always sits in the
                // fixed-parameter region, so permutedArgs[i] / ce.Arguments[i] /
                // method.Parameters[i] line up. This must run BEFORE the
                // open-type-parameter shortcut so generic static out-parameters
                // (`func G[T](out r T)`) are handled too.
                let slotSyntax ExpressionSyntax? = if i < parameterSyntax.Length {
                    parameterSyntax[i]
                } else {
                    default(ExpressionSyntax?)
                }
                let substitutedPointeeType = if substitution != nil {
                    Binder.SubstituteType(paramType, substitution, $scope.References!!.MapClrTypeToReferences)
                } else {
                    paramType
                }
                let reboundOutVar BoundExpression? = TryRebindInlineOutVarPlaceholder(
                    permutedArgs[i],
                    slotSyntax,
                    method.Parameters[i],
                    substitutedPointeeType
                )
                if reboundOutVar != nil {
                    convertedArgs.Add(reboundOutVar)
                    continue
                }
                // Issue #1379: a parameter typed by the GENERIC STRUCT's own type
                // parameter (`func Make(v T)` on `Box[T]`) is substituted to the
                // closed receiver type argument (`int32`) so the argument is
                // converted to the concrete type. A parameter typed by an
                // unsubstituted (method) type parameter still passes through.
                if paramType is TypeParameterSymbol typeParamParam &&
                    (substitution == nil || !substitution.ContainsKey(typeParamParam)) {
                    convertedArgs.Add(permutedArgs[i])
                    continue
                }
                if substitution != nil &&
                    paramType is FunctionTypeSymbol openFunctionParameter &&
                    LambdaBinder.TryGetFunctionLiteral(permutedArgs[i], out var functionLiteralArgument) {
                    // ADR-0087 §3 R6: substitute the open target before
                    // routing through the adapter. When the substituted
                    // target matches the literal's declared shape the
                    // adapter returns the literal unchanged (see
                    // IsIdentityAdapter), so the emitted MethodDef carries
                    // the literal's concrete signature and the reified
                    // Func/Action TypeSpec at the call site dispatches
                    // through real Invoke without DynamicInvoke marshalling.
                    let substitutedOpenTarget = (
                        Binder.SubstituteType(
                            openFunctionParameter,
                            substitution,
                            $scope.References!!.MapClrTypeToReferences
                        ) as FunctionTypeSymbol
                    ) ??
                        openFunctionParameter
                    convertedArgs.Add(
                        lambdas.AdaptFunctionLiteralToSourceTarget(functionLiteralArgument, substitutedOpenTarget)
                    )
                    continue
                }
                let expectedType = if substitution != nil {
                    Binder.SubstituteType(paramType, substitution, $scope.References!!.MapClrTypeToReferences)
                } else {
                    paramType
                }
                if slotSyntax == nil &&
                    !method.Parameters[i].IsVariadic &&
                    expectedType != nil &&
                    expectedType != paramType {
                    permutedArgs = permutedArgs.SetItem(
                        i,
                        OverloadResolver.CreateOptionalUserDefaultArgument(
                            method.Parameters[i],
                            expectedType,
                            staticMethodCallerInfo
                        )
                    )
                }
                let argLoc = if i < parameterSyntax.Length {
                    parameterSyntax[i]?.Location ?? ce.Location
                } else {
                    ce.Location
                }
                let lambdaSyntax = if slotSyntax is {} sourceArgument {
                    OverloadResolver.GetLambdaArgumentSyntax(sourceArgument)
                } else {
                    default(LambdaExpressionSyntax?)
                }
                // Issue #4400: an `in` delegate parameter target-types a lambda
                // like a by-value one; the post-pass below passes it by reference.
                if (
                    (
                        method.Parameters[i].RefKind == RefKind.None ||
                            RefCapabilities.IsReadOnlyParameterKind(method.Parameters[i].RefKind)
                    )
                ) &&
                    overloads.TryConvertLambdaArgumentWithTarget(
                        permutedArgs[i],
                        expectedType,
                        argLoc,
                        out var targetTypedLambda,
                        lambdaSyntax,
                        method.Parameters[i]
                    ) {
                    convertedArgs.Add(
                        Invariant.Required(
                            targetTypedLambda,
                            "a successfully target-typed static lambda produces a bound expression",
                            expression: "targetTypedLambda"
                        )
                    )
                    continue
                }
                convertedArgs.Add(
                    conversions.BindCallArgumentWithRefKind(
                        argLoc,
                        permutedArgs[i],
                        expectedType,
                        method.Parameters[i],
                        i + 1,
                        rejection: (Call: ce, Candidate: cast[object](method))
                    )
                )
            }
            // Issue #4400: the early `continue`s above (type-parameter
            // pass-through, function-literal adapter, target-typed lambda) never
            // reach BindCallArgumentWithRefKind. Finish any plain value they
            // left at a by-ref slot: an `in` one is passed by readonly
            // reference, a `ref`/`out` one reports GS0235.
            for var i = 0; i < convertedArgs.Count && i < method.Parameters.Length; i++ {
                if method.Parameters[i].RefKind == RefKind.None {
                    continue
                }
                let byRefType = if substitution != nil {
                    Binder.SubstituteType(
                        method.Parameters[i].Type,
                        substitution,
                        $scope.References!!.MapClrTypeToReferences
                    )
                } else {
                    method.Parameters[i].Type
                }
                let byRefLocation = if i < parameterSyntax.Length {
                    parameterSyntax[i]?.Location ?? ce.Location
                } else {
                    ce.Location
                }
                convertedArgs[i] = conversions.FinishByRefArgument(
                    convertedArgs[i],
                    method.Parameters[i],
                    byRefType,
                    byRefLocation,
                    i + 1
                )
            }
            // Issue #1209: when the static call dispatches on a constructed
            // generic user type, carry the construction so the emitter parents
            // the call at the construction's TypeSpec (a bare MethodDef token is
            // invalid for a method of a generic type). Null for non-generic
            // receivers leaves the ordinary MethodDef path unchanged.
            // Issue #1433: the same parenting requirement applies to a
            // constructed generic INTERFACE owner; it is carried separately
            // because the emitter resolves interface- and struct-declared
            // statics through different TypeSpec helpers.
            let staticGenericOwner = if effectiveStructOwner?.Definition != nil {
                effectiveStructOwner
            } else {
                default(StructSymbol?)
            }
            let staticGenericInterfaceOwner = if effectiveInterfaceOwner?.Definition != nil {
                effectiveInterfaceOwner
            } else {
                default(InterfaceSymbol?)
            }
            // Issue #1931: stash the method's own (explicit or inferred) type
            // arguments on the bound node so the emitter's MethodSpec
            // construction can use this authoritative bind-time result
            // instead of re-deriving it via structural unification (which
            // can fail for uninformative argument shapes like a bare `nil`).
            var methodTypeArguments = default(ImmutableArray[TypeSymbol])
            if method.IsGeneric && substitution != nil {
                let methodTypeArgsBuilder = ImmutableArray.CreateBuilder[TypeSymbol](method.TypeParameters.Length)
                for tp in method.TypeParameters {
                    methodTypeArgsBuilder.Add(substitution[tp])
                }
                methodTypeArguments = methodTypeArgsBuilder.MoveToImmutable()
            }
            let finalArguments = overloads.PreserveNamedArgumentEvaluationOrder(
                ce.Arguments,
                convertedArgs.ToImmutable(),
                methodParameterNameAt
            )
            let MakeStaticGenericCall = func(substitutedReturnOverride TypeSymbol?) BoundCallExpression {
                let result = overloads
                    .CreatePossiblyElidedCall(
                        ce,
                        method!!,
                        finalArguments,
                        substitutedReturnOverride ?? method!!.Type,
                        methodTypeArguments
                    ){
                        StaticGenericOwnerType = staticGenericOwner,
                        StaticGenericInterfaceOwnerType = staticGenericInterfaceOwner
                    }
                if hasStaticQualifier {
                    RecordStaticTypeQualifier(result, ownerType, ce, qualifierSyntax)
                }
                return result
            }
            if substitution != nil {
                var substitutedReturn = Binder.SubstituteType(
                    method.Type,
                    substitution,
                    $scope.References!!.MapClrTypeToReferences
                )
                if method.IsAsync && !method.IsAsyncVoid && !isAsyncIteratorReturnType(method.Type) {
                    substitutedReturn = lambdas.WrapAsTask(substitutedReturn, method.AsyncReturnsValueTask)
                    return MakeStaticGenericCall(substitutedReturn)
                }
                if method.IsSuspending {
                    return CompleteSuspendingCall(
                        MakeStaticGenericCall(lambdas.WrapAsTask(substitutedReturn, useValueTask: true)),
                        substitutedReturn,
                        ce.Location,
                        method.Name
                    )
                }
                if !object.ReferenceEquals(substitutedReturn, method.Type) {
                    return MakeStaticGenericCall(substitutedReturn)
                }
            }
            if method.IsAsync && !method.IsAsyncVoid && !isAsyncIteratorReturnType(method.Type) {
                let asyncReturn = lambdas.WrapAsTask(method.Type, method.AsyncReturnsValueTask)
                return MakeStaticGenericCall(asyncReturn)
            }
            // ADR-0174 D4: a suspending static method's call is typed ValueTask[R]; the caller sees R.
            if method.IsSuspending {
                return CompleteSuspendingCall(
                    MakeStaticGenericCall(lambdas.WrapAsTask(method.Type, useValueTask: true)),
                    method.Type,
                    ce.Location,
                    method.Name
                )
            }
            return MakeStaticGenericCall(nil)
        }
        if (ownerType is StructSymbol || ownerType is InterfaceSymbol) &&
            TryBindUserCallableMemberInvocation(
                receiver: nil,
                ownerType,
                methodName,
                arguments,
                ce,
                isStatic: true,
                out var delegateMemberCall
            ) {
            return delegateMemberCall
        }
        let inheritedImportedType = if structSym == nil {
            default(TypeSymbol?)
        } else {
            TypeMemberModel.GetNearestImportedBase(structSym)
        }
        if inheritedImportedType != nil &&
            MemberLookupHandleQueries.HasImportedClrMemberSurface(inheritedImportedType) {
            let imported = CreateInheritedImportedClassSymbol(inheritedImportedType, ce)
            return BindAccessorCall(receiver: nil, imported, ce)
        }
        Diagnostics.ReportUnableToFindMember(
            ce.Location,
            methodName,
            DiagnosticPayloads.ForMissingMember(
                methodName,
                DiagnosticPayloads.ResolveReceiverSpan(ce, diagnosticText: ce.Location.Text),
                ownerType
            )
        )
        return BoundErrorExpression(nil)
    }

    shared {
        /// Issue #1069: returns the enclosing (containing) type of a user-defined
        /// nested type symbol, or `null` for a top-level type or a
        /// kind that cannot be nested.
        private func GetSymbolContainingType(type TypeSymbol) TypeSymbol? -> switch type {
            case s is StructSymbol: s.ContainingType
            case e is EnumSymbol: e.ContainingType
            case i is InterfaceSymbol: i.ContainingType
            default: default(TypeSymbol?)
        }

        /// Issue #2203: returns the dotted package name a user-defined aggregate
        /// type was declared in, or `null` for a kind that has no
        /// package (or isn't a user aggregate type at all).
        private func GetSymbolPackageName(type TypeSymbol) string? -> switch type {
            case s is StructSymbol: s.PackageName
            case e is EnumSymbol: e.PackageName
            case i is InterfaceSymbol: i.PackageName
            default: default(string?)
        }

        /// Issue #1069: a user-defined aggregate type (class/struct, enum, or
        /// interface) declared in the current compilation, as opposed to an imported
        /// CLR type or a predefined primitive alias.
        private func IsUserAggregateType(type TypeSymbol) bool -> type is StructSymbol ||
            type is EnumSymbol ||
            type is InterfaceSymbol

        /// Issue #1069: returns the leftmost identifier of an accessor-chain segment
        /// (the head of a call, index, accessor, or bare name), used to detect when a
        /// qualified reference targets a nested type by its simple name.
        private func TryGetHeadIdentifier(
            expression ExpressionSyntax?,
            @NotNullWhen(true) out identifier string?
        ) bool {
            switch expression {
                case name is NameExpressionSyntax {
                    identifier = name.IdentifierToken.ValueText
                    return true
                }
                case call is CallExpressionSyntax {
                    identifier = call.Identifier.ValueText
                    return true
                }
                case generic is GenericNameExpressionSyntax {
                    identifier = generic.Identifier.ValueText
                    return true
                }
                case accessor is AccessorExpressionSyntax {
                    return TryGetHeadIdentifier(accessor.LeftPart, out identifier)
                }
                case index is IndexExpressionSyntax {
                    return TryGetHeadIdentifier(index.Target, out identifier)
                }
                case structLiteral is StructLiteralExpressionSyntax {
                    identifier = structLiteral.TypeIdentifier.ValueText
                    return true
                }
                case objectCreation is ObjectCreationExpressionSyntax {
                    return TryGetHeadIdentifier(objectCreation.Target, out identifier)
                }
                case collection is CollectionInitializerExpressionSyntax {
                    return TryGetHeadIdentifier(collection.Target, out identifier)
                }
                default {
                    identifier = nil
                    return false
                }
            }
        }

        /// Issue #942/#1537: returns the leftmost (root) identifier of a candidate
        /// user-type-naming chain — the head of a bare name, generic name,
        /// per-segment index, or accessor — WITHOUT binding any bracketed contents.
        /// Used to gate the nested-type-chain probe on the head naming a user
        /// aggregate TYPE before any bracket is speculatively bound as a type
        /// argument, so a genuine indexer whose index is an identifier
        /// (`xs[i]`) is never probed as a constructed nested type. Mirrors the
        /// shapes accepted by (cref:TryFlattenUserTypeExpressionSegments) so
        /// the gate never rejects a chain the core would otherwise flatten.
        /// @param expr The candidate type-naming expression.
        /// @param headName The resolved root identifier on success.
        /// @param headArity The root segment's explicit arity, or -1 when unspecified.
        /// @returns Whether a root identifier could be extracted.
        private func TryGetUserTypeChainHead(
            expr ExpressionSyntax,
            @NotNullWhen(true) out headName string?,
            out headArity int32
        ) bool {
            switch expr {
                case name is NameExpressionSyntax {
                    headName = name.IdentifierToken.ValueText
                    headArity = -1
                    return true
                }
                case generic is GenericNameExpressionSyntax {
                    headName = generic.Identifier.ValueText
                    headArity = generic.TypeArgumentList.Arguments.Count
                    return true
                }
                case index is IndexExpressionSyntax when !index.IsNullConditional &&
                    index.Target is NameExpressionSyntax indexName {
                    headName = indexName.IdentifierToken.ValueText
                    headArity = index.Indices.Count
                    return true
                }
                case index is IndexExpressionSyntax when !index.IsNullConditional {
                    return TryGetUserTypeChainHead(index.Target, out headName, out headArity)
                }
                case accessor is AccessorExpressionSyntax when !accessor.IsNullConditional {
                    return TryGetUserTypeChainHead(accessor.LeftPart, out headName, out headArity)
                }
                default {
                    headName = nil
                    headArity = -1
                    return false
                }
            }
        }

        /// Issue #2209: recognises a generic-instantiation segment
        /// (`Comparer[int32]`) in the middle of a fully-qualified dotted
        /// namespace/type chain and returns its simple type name and arity. The
        /// parser shapes a single type argument as an (cref:IndexExpressionSyntax)
        /// (target is the bare type name, e.g. `Comparer[int32]`) and multiple
        /// or type-shaped arguments as a (cref:GenericNameExpressionSyntax)
        /// (e.g. `Pair[int32, string]`, `Box[int32?]`). A generic
        /// constructor followed by another access carries the same type arguments
        /// on a (cref:CallExpressionSyntax).
        private func TryGetGenericSegmentNameAndArity(
            segment ExpressionSyntax,
            @NotNullWhen(true) out identifier SyntaxToken?,
            out arity int32
        ) bool {
            switch segment {
                case index is IndexExpressionSyntax {
                    if index.IsNullConditional || index.Target is not NameExpressionSyntax indexName {
                        identifier = nil
                        arity = 0
                        return false
                    }
                    identifier = indexName.IdentifierToken
                    arity = index.Indices.Count
                    return true
                }
                case generic is GenericNameExpressionSyntax {
                    identifier = generic.Identifier
                    arity = generic.TypeArgumentList.Arguments.Count
                    return true
                }
                case CallExpressionSyntax{TypeArgumentList: not nil} call {
                    identifier = call.Identifier
                    arity = call.TypeArgumentList!!.Arguments.Count
                    return true
                }
                default {
                    identifier = nil
                    arity = 0
                    return false
                }
            }
        }

        private func TryGetAccessorChainHead(
            rightPart ExpressionSyntax?,
            @NotNullWhen(true) out headName string?,
            out isCall bool
        ) bool {
            switch rightPart {
                case ce is CallExpressionSyntax when !ce.Identifier.IsMissing {
                    headName = ce.Identifier.ValueText
                    isCall = true
                    return !string.IsNullOrEmpty(headName)
                }
                case ne is NameExpressionSyntax when !ne.IdentifierToken.IsMissing {
                    headName = ne.IdentifierToken.ValueText
                    isCall = false
                    return !string.IsNullOrEmpty(headName)
                }
                case generic is GenericNameExpressionSyntax when !generic.Identifier.IsMissing {
                    headName = generic.Identifier.ValueText
                    isCall = false
                    return !string.IsNullOrEmpty(headName)
                }
                case structLiteral is StructLiteralExpressionSyntax when !structLiteral.TypeIdentifier.IsMissing {
                    headName = structLiteral.TypeIdentifier.ValueText
                    isCall = false
                    return !string.IsNullOrEmpty(headName)
                }
                case acc is AccessorExpressionSyntax {
                    return TryGetAccessorChainHead(acc.LeftPart, out headName, out isCall)
                }
                case ix is IndexExpressionSyntax {
                    return TryGetAccessorChainHead(ix.Target, out headName, out isCall)
                }
                case objCreate is ObjectCreationExpressionSyntax {
                    return TryGetAccessorChainHead(objCreate.Target, out headName, out isCall)
                }
                case collection is CollectionInitializerExpressionSyntax {
                    return TryGetAccessorChainHead(collection.Target, out headName, out isCall)
                }
                default {
                    headName = nil
                    isCall = false
                    return false
                }
            }
        }

        private func HasUserTypeStaticMember(type TypeSymbol?, headName string, isCall bool) bool {
            if type == nil {
                return false
            }
            if type is InterfaceSymbol interfaceType {
                let fieldOwner = interfaceType.Definition ?? interfaceType
                fieldOwner.EnsureMembersResolved()
                if isCall {
                    return !TypeMemberModel
                        .GetMethods(interfaceType, headName, MemberQuery.Static(MemberKinds.Method))
                        .IsEmpty
                }
                return fieldOwner.GetStaticField(headName) != nil ||
                    fieldOwner.Properties.Any(
                        (property PropertySymbol) -> property.IsStatic &&
                            !property.IsIndexer &&
                            property.Name == headName
                    ) ||
                    !TypeMemberModel.GetMethods(interfaceType, headName, MemberQuery.Static(MemberKinds.Method)).IsEmpty
            }
            // ADR-0112: route through the canonical member-resolution layer.
            if isCall {
                return !TypeMemberModel
                    .GetMethods(type, headName, MemberQuery.InheritedStatic(MemberKinds.Method))
                    .IsEmpty ||
                    (
                        type is StructSymbol structType &&
                            MemberLookupHandleQueries.ImportedTypeExposesStaticMember(
                                TypeMemberModel.GetNearestImportedBase(structType),
                                headName
                            )
                    )
            }
            return TypeMemberModel.LookupMember(
                type,
                headName,
                MemberQuery.InheritedStatic(MemberKinds.Field | MemberKinds.Property)
            ) != nil ||
                (
                    type is StructSymbol nonCallStructType &&
                        MemberLookupHandleQueries.ImportedTypeExposesStaticMember(
                            TypeMemberModel.GetNearestImportedBase(nonCallStructType),
                            headName
                        )
                )
        }

        /// Issue #1537: flattens the type arguments of a constructed generic
        /// enclosing segment into the outermost-first vector its nested types are
        /// reified over — the segment's own (cref:StructSymbol.EnclosingTypeArguments)
        /// (from levels above it) followed by its own (cref:StructSymbol.TypeArguments).
        /// Returns `default` when the segment carries no type arguments (a
        /// non-generic enclosing type contributes nothing to thread).
        /// @param outerConstructed The constructed (or open) enclosing segment.
        /// @returns The flattened enclosing-argument vector, or `default`.
        private func FlattenConstructedEnclosingArguments(outerConstructed TypeSymbol) ImmutableArray[TypeSymbol] {
            let enclosing = switch outerConstructed {
                case s is StructSymbol: s.EnclosingTypeArguments
                case i is InterfaceSymbol: i.EnclosingTypeArguments
                default: ImmutableArray[TypeSymbol].Empty
            }
            let own = switch outerConstructed {
                case s is StructSymbol: s.TypeArguments
                case i is InterfaceSymbol: i.TypeArguments
                default: ImmutableArray[TypeSymbol].Empty
            }
            if enclosing.IsDefaultOrEmpty && own.IsDefaultOrEmpty {
                return default(ImmutableArray[TypeSymbol])
            }
            let builder = ImmutableArray.CreateBuilder[TypeSymbol]()
            if !enclosing.IsDefaultOrEmpty {
                builder.AddRange(enclosing)
            } else {
                let enclosingParams = StructSymbol.CollectEnclosingTypeParameters(outerConstructed)
                for tp in enclosingParams {
                    builder.Add(tp)
                }
            }
            if !own.IsDefaultOrEmpty {
                builder.AddRange(own)
            } else if outerConstructed is InterfaceSymbol outerIface {
                for tp in(outerIface.Definition ?? outerIface).DeclaredTypeParameters {
                    builder.Add(tp)
                }
            }
            return builder.ToImmutable()
        }

        private func FlattenCommaList(expr ExpressionSyntax) sequence[ExpressionSyntax] {
            // The parser models `a, b` inside `[...]` as a right-leaning
            // BinaryExpression over comma tokens in some positions; most generic
            // arities used here are single-argument. Yield a single element unless
            // a comma-separated shape is recognised.
            yield expr
        }

        /// ADR-0089 / issue #1030: reshapes a type-name expression (a simple name
        /// such as `int32`, a dotted name such as
        /// `System.Collections.Immutable.ImmutableArray`, or an ambiguous
        /// generic-shaped index expression such as `List[int32]` from #6071)
        /// into a (cref:TypeClauseSyntax) so it can be bound by the shared
        /// type-clause binder. Returns `false` for non-type shapes.
        /// @param expr The candidate type expression.
        /// @param typeClause The synthesized type clause on success.
        /// @returns Whether the expression names a type.
        private func TryBuildTypeClauseFromExpression(
            expr ExpressionSyntax,
            @NotNullWhen(true) out typeClause TypeClauseSyntax?
        ) bool {
            typeClause = nil
            var expr = expr
            while expr is ParenthesizedExpressionSyntax parenthesized {
                expr = parenthesized.Expression
            }
            if expr is NameExpressionSyntax ne && !ne.IdentifierToken.IsMissing {
                typeClause = TypeClauseSyntax(ne.SyntaxTree, ne.IdentifierToken)
                return true
            }
            // Issue #3658 / #6071: a type argument written as a dotted name or
            // nested generic (`List[int32]`, `Outer.Inner[int32]`,
            // `Outer[int32].Inner`, `Outer[int32, string].Inner`) reaches the
            // binder as an accessor/index/generic-name chain when syntactically
            // indistinguishable from indexing. Flatten the chain into the type
            // clause's qualifier/argument tokens so it binds identically to
            // type position.
            if expr is IndexExpressionSyntax or AccessorExpressionSyntax or GenericNameExpressionSyntax {
                return TryBuildQualifiedTypeClauseFromExpression(expr, out typeClause)
            }
            return false
        }

        private func TryBuildQualifiedTypeClauseFromExpression(
            expr ExpressionSyntax,
            @NotNullWhen(true) out typeClause TypeClauseSyntax?
        ) bool {
            typeClause = nil
            let dots = ImmutableArray.CreateBuilder[SyntaxToken]()
            let segments = List[
                (
                    Identifier SyntaxToken,
                    OpenBracket SyntaxToken?,
                    TypeArguments GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[TypeClauseSyntax]?,
                    CloseBracket SyntaxToken?
                )
            ]()
            if !TryCollectTypeClauseSegments(expr, dots, segments) || segments.Count == 0 {
                return false
            }
            if segments.Count == 1 {
                let seg = segments[0]
                if seg.OpenBracket == nil {
                    return false
                }
                typeClause = TypeClauseSyntax(
                    expr.SyntaxTree,
                    openBracketToken: nil,
                    lengthToken: nil,
                    closeBracketToken: nil,
                    seg.Identifier,
                    seg.OpenBracket,
                    seg.TypeArguments,
                    seg.CloseBracket,
                    questionToken: nil
                )
                return true
            }
            let head = segments[0].Identifier
            let lastIndex = segments.Count - 1
            let qualifierIdentifiers = ImmutableArray.CreateBuilder[SyntaxToken](lastIndex)
            var hasOuterTypeArguments = false
            for var i = 0; i < lastIndex; i++ {
                hasOuterTypeArguments |= segments[i].OpenBracket != nil
                qualifierIdentifiers.Add(segments[i + 1].Identifier)
            }
            let last = segments[lastIndex]
            if !hasOuterTypeArguments {
                typeClause = TypeClauseSyntax(
                    expr.SyntaxTree,
                    openBracketToken: nil,
                    lengthToken: nil,
                    closeBracketToken: nil,
                    head,
                    dots.ToImmutable(),
                    qualifierIdentifiers.ToImmutable(),
                    last.OpenBracket,
                    last.TypeArguments,
                    last.CloseBracket,
                    questionToken: nil
                )
                return true
            }
            let outerOpens = ImmutableArray.CreateBuilder[SyntaxToken?](lastIndex)
            let outerLists = ImmutableArray.CreateBuilder[
                GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[TypeClauseSyntax]?
            ](lastIndex)
            let outerCloses = ImmutableArray.CreateBuilder[SyntaxToken?](lastIndex)
            for var i = 0; i < lastIndex; i++ {
                outerOpens.Add(segments[i].OpenBracket)
                outerLists.Add(segments[i].TypeArguments)
                outerCloses.Add(segments[i].CloseBracket)
            }
            typeClause = TypeClauseSyntax(
                expr.SyntaxTree,
                openBracketToken: nil,
                lengthToken: nil,
                closeBracketToken: nil,
                head,
                dots.ToImmutable(),
                qualifierIdentifiers.ToImmutable(),
                last.OpenBracket,
                last.TypeArguments,
                last.CloseBracket,
                questionToken: nil,
                arrayQuestionToken: nil,
                outerOpens.ToImmutable(),
                outerLists.ToImmutable(),
                outerCloses.ToImmutable()
            )
            return true
        }

        private func TryBuildTypeArgumentListFromExpressions(
            indices GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[ExpressionSyntax],
            out typeArguments GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[TypeClauseSyntax]
        ) bool {
            typeArguments = default(GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[TypeClauseSyntax])
            if indices.Count == 0 {
                return false
            }
            let withSeparators = indices.GetWithSeparators()
            let nodesAndSeparators = ImmutableArray.CreateBuilder[SyntaxNode](withSeparators.Length)
            for node in withSeparators {
                if node is SyntaxToken separatorToken {
                    nodesAndSeparators.Add(separatorToken)
                } else if node is ExpressionSyntax argExpr &&
                    TryBuildTypeClauseFromExpression(argExpr, out var argTypeClause) {
                    nodesAndSeparators.Add(argTypeClause)
                } else {
                    return false
                }
            }
            typeArguments = GSharp
                .Core
                .CodeAnalysis
                .Syntax
                .SeparatedSyntaxList[TypeClauseSyntax](nodesAndSeparators.ToImmutable())
            return true
        }

        /// Issue #3658 / #6071: appends the segments of a dotted/generic type-name
        /// expression to [`segments`](paramref) in source order, and the `.` tokens
        /// that separate them to [`dots`](paramref).
        private func TryCollectTypeClauseSegments(
            expr ExpressionSyntax,
            dots ImmutableArray[SyntaxToken].Builder,
            segments List[
                (
                    Identifier SyntaxToken,
                    OpenBracket SyntaxToken?,
                    TypeArguments GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[TypeClauseSyntax]?,
                    CloseBracket SyntaxToken?
                )
            ]
        ) bool {
            switch expr {
                case name is NameExpressionSyntax when !name.IdentifierToken.IsMissing {
                    segments.Add(
                        (
                            name.IdentifierToken,
                            nil,
                            default(GSharp.Core.CodeAnalysis.Syntax.SeparatedSyntaxList[TypeClauseSyntax]?),
                            nil
                        )
                    )
                    return true
                }
                case generic is GenericNameExpressionSyntax when !generic.Identifier.IsMissing &&
                    generic.ReadOnlySliceModifier == nil &&
                    generic.ReadOnlySpanModifier == nil &&
                    generic.ReadOnlyManagedModifier == nil {
                    segments.Add(
                        (
                            generic.Identifier,
                            generic.TypeArgumentList.OpenBracketToken,
                            generic.TypeArgumentList.Arguments,
                            generic.TypeArgumentList.CloseBracketToken
                        )
                    )
                    return true
                }
                case index is IndexExpressionSyntax when !index.IsNullConditional && index.Indices.Count > 0 {
                    if !TryBuildTypeArgumentListFromExpressions(index.Indices, out var typeArgs) {
                        return false
                    }
                    if !TryCollectTypeClauseSegments(index.Target, dots, segments) || segments.Count == 0 {
                        return false
                    }
                    let lastIndex = segments.Count - 1
                    let last = segments[lastIndex]
                    if last.OpenBracket != nil {
                        return false
                    }
                    segments[lastIndex] = (last.Identifier, index.OpenBracketToken, typeArgs, index.CloseBracketToken)
                    return true
                }
                case step is AccessorExpressionSyntax when !step.IsNullConditional {
                    if !TryCollectTypeClauseSegments(step.LeftPart, dots, segments) {
                        return false
                    }
                    dots.Add(step.DotToken)
                    return TryCollectTypeClauseSegments(step.RightPart, dots, segments)
                }
                default {
                    return false
                }
            }
        }

        private func BuildConstructedStaticOverloadGroup(
            lookupType StructSymbol?,
            methods ImmutableArray[FunctionSymbol],
            out originalMethods Dictionary[FunctionSymbol, FunctionSymbol]?
        ) ImmutableArray[FunctionSymbol] {
            originalMethods = nil
            if lookupType == nil || methods.Length <= 1 {
                return methods
            }
            let builder = ImmutableArray.CreateBuilder[FunctionSymbol](methods.Length)
            for method in methods {
                let owner StructSymbol? = if method.StaticOwnerType is StructSymbol declaredOwner {
                    TypeMemberModel.ResolveStaticMemberOwner(lookupType, declaredOwner)
                } else {
                    default(StructSymbol?)
                }
                if owner == nil || owner.Definition == nil {
                    if !builder.Any((existing FunctionSymbol) -> BoundScope.FunctionSignaturesEqual(existing, method)) {
                        builder.Add(method)
                    }
                    continue
                }
                var changed = false
                let parameters = ImmutableArray.CreateBuilder[ParameterSymbol](method.Parameters.Length)
                for parameter in method.Parameters {
                    let parameterType = owner.SubstituteMemberType(parameter.Type)
                    changed |= !object.ReferenceEquals(parameterType, parameter.Type)
                    let constructedParameter = ParameterSymbol(parameter, parameterType!!, parameter.DeclaringSyntax)
                    if parameter.HasExplicitDefaultValue {
                        constructedParameter.SetExplicitDefaultValue(parameter.ExplicitDefaultValue)
                    }
                    parameters.Add(constructedParameter)
                }
                let returnType = owner.SubstituteMemberType(method.Type)
                changed |= !object.ReferenceEquals(returnType, method.Type)
                if !changed {
                    if !builder.Any((existing FunctionSymbol) -> BoundScope.FunctionSignaturesEqual(existing, method)) {
                        builder.Add(method)
                    }
                    continue
                }
                let constructedMethod = FunctionSymbol(
                    method.Name,
                    parameters.MoveToImmutable(),
                    returnType!!,
                    method.Declaration,
                    method.Package,
                    method.Accessibility
                ){
                    IsStatic = method.IsStatic,
                    StaticOwnerType = owner,
                    TypeParameters = method.TypeParameters,
                    ReturnRefKind = method.ReturnRefKind,
                    OriginalDefinition = method.OriginalDefinition ?? method
                }
                if !builder.Any(
                    (existing FunctionSymbol) -> BoundScope.FunctionSignaturesEqual(existing, constructedMethod)
                ) {
                    originalMethods ??= Dictionary[FunctionSymbol, FunctionSymbol]()
                    originalMethods!!.Add(constructedMethod, method)
                    builder.Add(constructedMethod)
                }
            }
            return builder.ToImmutable()
        }
    }
}
