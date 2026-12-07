// <copyright file="SemanticModel.Scopes.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Runtime.CompilerServices
import System.Threading

/// Position-based queries of (cref:SemanticModel) (ADR-0212 section 7b): the
/// symbol that encloses a position and the symbols a simple name resolves to
/// there.
/// @remarks The bound bodies the model indexes are lowered, so their block
/// structure does not hold the source regions. The shape of each scope comes
/// from the syntax; the identity of each symbol comes from the model's index of
/// declared symbols, so a query answers with the symbols the binder created.
partial class SemanticModel {
    /// Returns the innermost declaration that contains [`position`](paramref):
    /// a function (including a method), a constructor (its function), a property
    /// accessor (its getter or setter function, else the property), a struct or
    /// interface, or a top-level variable. Returns null at top level outside a
    /// declaration, and for a position inside a local function literal's own
    /// declaration (a literal is not a declaration; its enclosing declaration
    /// answers).
    /// @remarks Contract, one row per construct that contains the position:
    /// function or method declaration answers its function; constructor
    /// declaration answers the constructor's function; accessor answers the
    /// accessor function; `deinit` answers the destructor's function; property header
    /// answers the property; struct or interface answers the type, also for a part
    /// of a nested partial type; a top-level `let` answers the global.
    /// @param position A character offset into this model's tree.
    /// @param cancellationToken Cancels index construction on first use.
    /// @returns The enclosing symbol, or null.
    func GetEnclosingSymbol(position int32, cancellationToken CancellationToken = default(CancellationToken)) Symbol? {
        cancellationToken.ThrowIfCancellationRequested()
        if !compilation.ConditionalCompilation.IsActiveAt(syntaxTree, position) {
            return nil
        }
        using let overlayScope = compilation.EnterSymbolOverlay()
        return compilation.MaterializeSymbolForCaller(GetEnclosingSymbolCore(position, cancellationToken))
    }

    private func GetEnclosingSymbolCore(position int32, cancellationToken CancellationToken) Symbol? {
        index.Get(cancellationToken)
        return EnclosingSymbolOf(FindInnermostNode(position), cancellationToken)
    }

    private func EnclosingSymbolOf(innermost SyntaxNode, cancellationToken CancellationToken) Symbol? {
        var node SyntaxNode? = innermost
        while node is {} current {
            let symbol = DeclarationSymbolOf(current, cancellationToken)
            if symbol != nil {
                return symbol
            }
            node = current.Parent
        }
        return nil
    }

    /// Returns the symbols a simple name resolves to at [`position`](paramref)
    /// in this tree, one symbol per name: the innermost declaration shadows.
    /// @remarks Contract, tiers from innermost to outermost; a tier only
    /// answers a name no inner tier answered.
    /// <list type="table">
    /// <item>Locals (tier 1): a `let` or `var` is visible from the end of its
    /// declaration (from the start of its initializer when that is a function
    /// literal, so it can call itself) to the end of the nearest enclosing block or
    /// block expression; an `if`, `for` or `if let` header initializer to the end of
    /// its statement; an `if let` binding from the end of its clause to the end
    /// of the then-region (never the else branch); a `while let` binding from
    /// the end of its clause to the end of the body; a `guard let` binding to
    /// the end of the enclosing block; a `for`, `await for` or tuple `for`
    /// variable through its body; a catch variable through its `when` filter and
    /// body; a parameter (also a destructured, lambda or function-literal
    /// parameter) through its function, constructor, lambda, literal or accessor;
    /// the pattern variable of a `switch` case or arm through that case or arm; the
    /// pattern variable of a boolean `is` test through the regions where the binder
    /// proves its match (the when-true or when-false branch, short-circuit operand,
    /// loop or guard body, and the rest of the enclosing block after an early exit); any
    /// other pattern variable from its declaration to the end of the enclosing
    /// block.</item>
    /// <item>The implicit `ctx` of a `scope` is visible in the scope body.</item>
    /// <item>The implicit `this` parameter of the enclosing instance method,
    /// constructor, destructor or accessor follows the locals.</item>
    /// <item>Members (tier 2): inside an instance method, constructor or
    /// accessor of a struct or class, the members of that type reachable without
    /// a receiver, inherited ones included; inside a `shared` member or a field
    /// initializer, the static ones. An instance member wins over a static member of
    /// the same name, whatever the depth, as in the binder.</item>
    /// <item>Globals (tier 3): the compilation's functions, variables, structs,
    /// interfaces, enums, delegates and type aliases, then those of the prior
    /// submissions, newest first, when the compilation is a submission.</item>
    /// </list>
    /// Order: scope depth innermost first, then declaration order within a scope.
    /// The globals are listed in source order across kinds (files by name, then
    /// position), and the members of a type by their depth in its hierarchy, so the
    /// result is deterministic. Imported (CLR) types are not listed.
    /// @param position A character offset into this model's tree.
    /// @param name When given, only the symbol of this name.
    /// @param cancellationToken Cancels index construction on first use.
    /// @returns The symbols, empty when none resolves.
    func LookupSymbols(
        position int32,
        name string? = nil,
        cancellationToken CancellationToken = default(CancellationToken)
    ) ImmutableArray[Symbol] {
        cancellationToken.ThrowIfCancellationRequested()
        if !compilation.ConditionalCompilation.IsActiveAt(syntaxTree, position) {
            return ImmutableArray[Symbol].Empty
        }
        using let overlayScope = compilation.EnterSymbolOverlay()
        return compilation.MaterializeSymbolsForCaller(LookupSymbolsCore(position, name, cancellationToken))
    }

    private func LookupSymbolsCore(position int32, name string?, cancellationToken CancellationToken) ImmutableArray[
        Symbol
    ] {
        index.Get(cancellationToken)
        EnsureReusedBodyIndexedForSpan(TextSpan(position, 0), cancellationToken)
        let result = ImmutableArray.CreateBuilder[Symbol]()
        let seen = HashSet[string](StringComparer.Ordinal)
        AddScopedLocals(position, name, result, seen)
        if name != nil && result.Count > 0 {
            return result.ToImmutable()
        }
        // The declaration walk below is shared by the implicit `this` and the members.
        let innermost = FindInnermostNode(position)
        AddImplicitThis(innermost, name, result, seen, cancellationToken)
        if name != nil && result.Count > 0 {
            return result.ToImmutable()
        }
        AddReceiverlessMembers(innermost, name, result, seen, outerTypes: false)
        if name != nil && result.Count > 0 {
            return result.ToImmutable()
        }
        AddGlobals(compilation.GlobalScope, name, result, seen)
        if compilation.Submission is {Imports: {} imports} && !imports.NewestFirst.IsDefaultOrEmpty {
            for reference in imports.NewestFirst {
                if name != nil && result.Count > 0 {
                    break
                }
                AddGlobals(reference.GlobalScope, name, result, seen)
            }
        }
        // The binder reaches the static members of the lexically enclosing types after the package's
        // functions and variables (Issue #3660), so they come last.
        if name == nil || result.Count == 0 {
            AddReceiverlessMembers(innermost, name, result, seen, outerTypes: true)
        }
        return result.ToImmutable()
    }

    private data class ScopedLocal(Local Symbol, Depth int32, Start int32) : IEquatable[ScopedLocal] { }

    private func AddScopedLocals(
        position int32,
        name string?,
        result ImmutableArray[Symbol].Builder,
        seen HashSet[string]
    ) {
        let candidates = ScopedLocalCandidates(position, name)
        // The innermost, then the latest, declaration of a name shadows the others.
        let winners = List[ScopedLocal]()
        for candidate in candidates.OrderByDescending((c ScopedLocal) -> c.Depth).ThenByDescending(
            (c ScopedLocal) -> c.Start
        ) {
            if seen.Add(candidate.Local.Name) {
                winners.Add(candidate)
            }
        }
        for winner in winners.OrderByDescending((c ScopedLocal) -> c.Depth).ThenBy((c ScopedLocal) -> c.Start) {
            result.Add(winner.Local)
        }
    }

    /// Collects the local declarations in scope at [`position`](paramref).
    private func ScopedLocalCandidates(position int32, name string?) List[ScopedLocal] {
        let candidates = List[ScopedLocal]()
        let idx = index.Value
        var named ImmutableArray[(Anchor SyntaxNode, Local Symbol)] = idx.LocalDeclarations
        if name != nil {
            // The name map is only looked up, never enumerated.
            if !idx.LocalDeclarationsByName.TryGetValue(name, out named) {
                named = ImmutableArray[(Anchor SyntaxNode, Local Symbol)].Empty
            }
        }
        let inEntryPoint = IsInEntryPointContext(position)
        for (anchor, local) in named {
            // A local function is visible from the start of its group, so that local functions in a
            // consecutive group can call themselves and each other; every other local follows its declaration.
            let hoisted = IsLocalFunction(local)
            let region = RegionOf(anchor, local, position)
            if region == nil || IsInGuardElse(anchor, position) {
                continue
            }
            if region.Owner is CompilationUnitSyntax && !inEntryPoint {
                continue
            }
            // The one declaration-order rule: a local is visible from the end of its own
            // declaration, or from where its region starts when that is later.
            let start = if hoisted {
                LocalFunctionGroupStart(anchor)
            } else {
                Math.Max(region.Start, anchor.Span.End)
            }
            if !RegionContains(start, region.End, position, region.Owner) {
                continue
            }
            candidates.Add(ScopedLocal(local, Depth(region.Owner), anchor.Span.Start))
        }
        return candidates
    }

    /// Collects the local functions in scope at [`position`](paramref), grouped by lexical scope depth from
    /// outermost to innermost and ordered by declaration position within each scope, excluding any function
    /// whose nearest declaration at [`position`](paramref) is a variable or parameter.
    private func ScopedLocalFunctionScopes(position int32) List[ImmutableArray[FunctionSymbol]] {
        let visible = List[ScopedLocal]()
        let claimed = HashSet[string](StringComparer.Ordinal)
        let shadowedByVariable = HashSet[string](StringComparer.Ordinal)
        for candidate in ScopedLocalCandidates(position, nil).OrderByDescending((c ScopedLocal) -> c.Depth)
            .ThenByDescending((c ScopedLocal) -> c.Start) {
            if claimed.Add(candidate.Local.Name) && candidate.Local is VariableSymbol {
                shadowedByVariable.Add(candidate.Local.Name)
            }
            if candidate.Local is FunctionSymbol && !shadowedByVariable.Contains(candidate.Local.Name) {
                visible.Add(candidate)
            }
        }
        let scopes = List[ImmutableArray[FunctionSymbol]]()
        for group in visible
            .OrderBy((c ScopedLocal) -> c.Depth)
            .ThenBy((c ScopedLocal) -> c.Start)
            .GroupBy((c ScopedLocal) -> c.Depth) {
            scopes.Add(group.Select((c ScopedLocal) -> cast[FunctionSymbol](c.Local)).ToImmutableArray())
        }
        return scopes
    }

    /// Collects the type parameters of any generic local functions whose declarations enclose
    /// [`position`](paramref), from outermost to innermost so inner type parameters shadow outer ones.
    private func EnclosingLocalFunctionTypeParameters(position int32) List[TypeParameterSymbol] {
        let typeParameters = List[TypeParameterSymbol]()
        for (anchor, local) in index.Value.LocalDeclarations {
            if local is FunctionSymbol{IsGeneric: true} localFunction &&
                IsLocalFunction(localFunction) &&
                RegionContains(anchor.Span.Start, anchor.Span.End, position) {
                typeParameters.AddRange(localFunction.TypeParameters)
            }
        }
        return typeParameters
    }

    /// Gets the start of the consecutive local-function group that contains [`anchor`](paramref),
    /// matching `StatementBinder.BindLocalFunctionLiteralGroup`.
    private func LocalFunctionGroupStart(anchor SyntaxNode) int32 {
        if anchor is not VariableDeclarationSyntax declaration {
            return anchor.Span.Start
        }
        let statements = EnclosingStatements(declaration)
        var statementIndex = -1
        for var i = 0; i < statements.Count; i++ {
            if object.ReferenceEquals(statements[i], declaration) {
                statementIndex = i
                break
            }
        }
        if statementIndex <= 0 {
            return declaration.Span.Start
        }
        var start = declaration.Span.Start
        for var i = statementIndex - 1; i >= 0; i-- {
            if statements[i] is not VariableDeclarationSyntax previous ||
                !SameLocalFunctionGroup(previous, declaration) {
                break
            }
            start = previous.Span.Start
        }
        return start
    }

    private func EnclosingStatements(declaration VariableDeclarationSyntax) IReadOnlyList[StatementSyntax] {
        return switch declaration.Parent {
            case block is BlockStatementSyntax: block.Statements
            case blockExpression is BlockExpressionSyntax: blockExpression.Statements
            case global is GlobalStatementSyntax when global.Parent is CompilationUnitSyntax unit: unit
                .Members
                .OfType[GlobalStatementSyntax]()
                .Select((member GlobalStatementSyntax) -> member.Statement)
                .ToArray()
            default: Array.Empty[StatementSyntax]()
        }
    }

    private func SameLocalFunctionGroup(first VariableDeclarationSyntax, second VariableDeclarationSyntax) bool {
        if !object.ReferenceEquals(first.SyntaxTree, second.SyntaxTree) ||
            !index.Value.DeclaredBySyntax.TryGetValue(first, out var firstSymbol) ||
            !IsLocalFunction(firstSymbol) {
            return false
        }
        let firstRef = (first.Initializer as FunctionLiteralExpressionSyntax)?.IsRefReturn == true
        let secondRef = (second.Initializer as FunctionLiteralExpressionSyntax)?.IsRefReturn == true
        return (first.TypeParameterList != nil) == (second.TypeParameterList != nil) && firstRef == secondRef
    }

    /// Adds the implicit `this` parameter of the enclosing instance method, constructor or
    /// accessor, and the parameters the binder made without syntax (a setter's `value`),
    /// after the declared locals and parameters.
    private func AddImplicitThis(
        innermost SyntaxNode,
        name string?,
        result ImmutableArray[Symbol].Builder,
        seen HashSet[string],
        cancellationToken CancellationToken
    ) {
        if EnclosingSymbolOf(innermost, cancellationToken) is not FunctionSymbol function {
            return
        }
        // The arguments of `: base(...)` see no `this`.
        if innermost.FirstAncestorOrSelf[ConstructorDeclarationSyntax]() is {} header &&
            !IsInConstructorBody(header, innermost) {
            return
        }
        if function.ThisParameter is {} thisParameter &&
            (name == nil || string.Equals(thisParameter.Name, name, StringComparison.Ordinal)) &&
            seen.Add(thisParameter.Name) {
            result.Add(thisParameter)
        }
        for parameter in function.Parameters {
            if parameter.DeclaringSyntaxNodes.IsDefaultOrEmpty &&
                IsListable(parameter.Name) &&
                (name == nil || string.Equals(parameter.Name, name, StringComparison.Ordinal)) &&
                seen.Add(parameter.Name) {
                result.Add(parameter)
            }
        }
    }

    private func AddReceiverlessMembers(
        innermost SyntaxNode,
        name string?,
        result ImmutableArray[Symbol].Builder,
        seen HashSet[string],
        outerTypes bool
    ) {
        // Walk the lexically enclosing types, innermost first. The innermost type, when the position is in
        // one of its members, offers its instance and static members (static only inside a `shared` member).
        // Every type further out offers its static members, as a nested type sees them without qualification.
        var node SyntaxNode? = innermost
        var insideMember = false
        // A field initializer sees the statics of its own type only, and an instance one sees the primary
        // constructor parameters (#5340).
        var inInitializer = false
        var inInstanceInitializer = false
        // A member without a receiver is a static context, also where the syntax has no `shared` block
        // (an interface flattens its `shared` members).
        var isShared = EnclosingSymbolOf(innermost, default(CancellationToken)) is FunctionSymbol{
            IsInstanceMethod: false
        }
        var sawType = false
        while node is {} current {
            if current is FunctionDeclarationSyntax or
                ConstructorDeclarationSyntax or
                PropertyAccessorSyntax or
                DeinitDeclarationSyntax {
                insideMember = true
                if current is ConstructorDeclarationSyntax constructor && !IsInConstructorBody(constructor, innermost) {
                    isShared = true
                }
            } else if current is FieldDeclarationSyntax {
                // A field initializer runs without a receiver: it sees the static members only (#5340).
                insideMember = true
                isShared = true
                inInitializer = true
                inInstanceInitializer = current.Parent is not SharedBlockSyntax && !current.IsConst
            } else if current is SharedBlockSyntax {
                isShared = true
            } else if current is StructDeclarationSyntax or InterfaceDeclarationSyntax {
                if sawType == outerTypes && (sawType || insideMember) {
                    let type TypeSymbol? = if current is StructDeclarationSyntax structDeclaration {
                        StructSymbolOf(structDeclaration)
                    } else {
                        GetDeclaredSymbol(current) as TypeSymbol
                    }
                    if type != nil {
                        let before = result.Count
                        if inInstanceInitializer && !sawType && type is StructSymbol primaryOwner {
                            AddPrimaryParameters(primaryOwner, name, result, seen)
                            if name != nil && result.Count > before {
                                return
                            }
                        }
                        AddTypeMembers(
                            type,
                            !sawType && insideMember && !isShared,
                            name,
                            result,
                            seen,
                            ownStaticsOnly: !sawType && inInitializer
                        )
                        if name != nil && result.Count > before {
                            return
                        }
                    }
                }
                sawType = true
                insideMember = false
                isShared = false
                inInitializer = false
                inInstanceInitializer = false
            }
            node = current.Parent
        }
    }

    private func AddPrimaryParameters(
        owner StructSymbol,
        name string?,
        result ImmutableArray[Symbol].Builder,
        seen HashSet[string]
    ) {
        for parameter in owner.PrimaryConstructorParameters {
            if IsListable(parameter.Name) &&
                (name == nil || string.Equals(parameter.Name, name, StringComparison.Ordinal)) &&
                seen.Add(parameter.Name) {
                result.Add(parameter)
            }
        }
    }

    private func AddTypeMembers(
        type TypeSymbol,
        includeInstance bool,
        name string?,
        result ImmutableArray[Symbol].Builder,
        seen HashSet[string],
        ownStaticsOnly bool = false
    ) {
        let query = if includeInstance {
            MemberQuery.All
        } else if ownStaticsOnly {
            // The kinds `PushStaticMemberScope` seeds: static fields, constants, properties and methods.
            MemberQuery.Static(MemberKinds.Field | MemberKinds.Property | MemberKinds.Method)
        } else {
            MemberQuery.InheritedStatic()
        }
        let hierarchy = List[StructSymbol]()
        if type is StructSymbol structSymbol {
            if ownStaticsOnly {
                hierarchy.Add(structSymbol)
            } else {
                hierarchy.AddRange(structSymbol.GetHierarchy())
            }
        }
        if name != nil {
            // The binder binds an instance member before a static one of the same name, whatever the depth.
            var member Symbol? = nil
            if includeInstance {
                // Only the kinds the binder seeds before the statics; a method does not shadow a variable.
                // The nearest accessible match wins.
                member = TypeMemberModel.EnumerateMembers(type, MemberQuery.Instance(InstanceSeededKinds()))
                    .FirstOrDefault(
                    (m Symbol) -> string.Equals(m.Name, name, StringComparison.Ordinal) &&
                        IsInstanceMember(m) &&
                        IsReceiverlessMember(m, type)
                )
            }
            if member == nil {
                member = TypeMemberModel.LookupMember(type, name, query)
            }
            if member != nil && !IsReceiverlessMember(member, type) {
                member = nil
            }
            // An explicit interface implementation is not callable by its bare name: the callable
            // sibling of the same name is.
            if member == nil {
                member = TypeMemberModel.GetMethods(type, name, query).FirstOrDefault(
                    (m FunctionSymbol) -> IsReceiverlessMember(m, type)
                )
            }
            // An interface's own private and static members are outside the member model.
            if member == nil && type is InterfaceSymbol declaringInterface {
                member = InterfaceOwnMembers(declaringInterface, includeInstance).FirstOrDefault(
                    (m Symbol) -> string.Equals(m.Name, name, StringComparison.Ordinal)
                )
            }
            // A constant is held apart from the other fields and is static; the nearest declaring type
            // wins over a member the hierarchy has further up.
            if FindConstant(hierarchy, name, type) is {} constant &&
                (
                member == nil ||
                    (!IsInstanceMember(member) && DepthOf(constant, hierarchy) <= DepthOf(member, hierarchy))
            ) {
                member = constant
            }
            if member != nil && seen.Add(member.Name) {
                result.Add(member)
            }
            return
        }
        let candidates = List[(Depth int32, Member Symbol)]()
        for member in TypeMemberModel.EnumerateMembers(type, query) {
            if IsReceiverlessMember(member, type) && IsListable(member.Name) {
                candidates.Add((DepthOf(member, hierarchy), member))
            }
        }
        if type is InterfaceSymbol ownInterface {
            for own in InterfaceOwnMembers(ownInterface, includeInstance) {
                if IsListable(own.Name) {
                    candidates.Add((0, own))
                }
            }
        }
        for var depth = 0; depth < hierarchy.Count; depth++ {
            for constant in hierarchy[depth].ConstFields {
                if IsReceiverlessMember(constant, type) && IsListable(constant.Name) {
                    candidates.Add((depth, constant))
                }
            }
        }
        // The winner of a name is the instance member, then the nearest declaring type; the listing keeps
        // the depth order.
        let winners = HashSet[Symbol](ReferenceEqualityComparer.Instance)
        let claimed = HashSet[string](StringComparer.Ordinal)
        for candidate in candidates.OrderBy((c(Depth int32, Member Symbol)) -> InstanceRank(c.Member, includeInstance))
            .ThenBy((c(Depth int32, Member Symbol)) -> c.Depth) {
            if !seen.Contains(candidate.Member.Name) && claimed.Add(candidate.Member.Name) {
                winners.Add(candidate.Member)
            }
        }
        for candidate in candidates.OrderBy((c(Depth int32, Member Symbol)) -> c.Depth) {
            if winners.Contains(candidate.Member) && seen.Add(candidate.Member.Name) {
                result.Add(candidate.Member)
            }
        }
    }

    private func InstanceRank(member Symbol, includeInstance bool) int32 {
        if includeInstance && IsInstanceMember(member) {
            return 0
        }
        return 1
    }

    private func InstanceSeededKinds() MemberKinds -> MemberKinds.Field | MemberKinds.Property | MemberKinds.Event

    /// Whether the binder seeds [`member`](paramref) before the static members: an instance field,
    /// property or event. A method does not shadow a variable.
    private func IsInstanceMember(member Symbol) bool {
        return switch member {
            case field is FieldSymbol: !field.IsStatic && !field.IsConst
            case property is PropertySymbol: !property.IsStatic
            case declaredEvent is EventSymbol: !declaredEvent.IsStatic &&
                declaredEvent.IsFieldLike &&
                declaredEvent.BackingField != nil
            default: false
        }
    }

    /// The members of an interface the member model leaves out: private helpers (instance ones only
    /// where an instance is reachable) and the `shared` methods, fields and constants.
    private func InterfaceOwnMembers(declaredInterface InterfaceSymbol, includeInstance bool) sequence[Symbol] {
        if includeInstance {
            for method in declaredInterface.Methods.Concat(declaredInterface.PrivateMethods) {
                yield method
            }
        }
        for method in declaredInterface.StaticMethods.Concat(declaredInterface.StaticPrivateMethods) {
            yield method
        }
        for field in declaredInterface.StaticFields.Concat(declaredInterface.ConstFields) {
            yield field
        }
    }

    /// How far up the hierarchy [`member`](paramref) is declared: 0 for the type itself.
    private func DepthOf(member Symbol, hierarchy List[StructSymbol]) int32 {
        let owner = member.ContainingType
        for var depth = 0; depth < hierarchy.Count; depth++ {
            if object.ReferenceEquals(hierarchy[depth], owner) || object.ReferenceEquals(
                hierarchy[depth].Definition,
                owner
            ) {
                return depth
            }
        }
        return 0
    }

    /// Whether a bare name can bind to [`member`](paramref) inside [`current`](paramref): not an
    /// indexer, not a field-like event's backing field, and not a private member of a base type.
    private func IsReceiverlessMember(member Symbol, current TypeSymbol) bool {
        if member is PropertySymbol{IsIndexer: true} ||
            member is FieldSymbol{IsEventBackingField: true} ||
            member is FunctionSymbol{HasExplicitInterfaceClause: true} {
            return false
        }
        let accessibility Accessibility? = switch member {
            case field is FieldSymbol: field.Accessibility
            case property is PropertySymbol: property.Accessibility
            case function is FunctionSymbol: function.Accessibility
            case declaredEvent is EventSymbol: declaredEvent.Accessibility
            default: default(Accessibility?)
        }
        if accessibility == Accessibility.Private {
            let owner = member.ContainingType
            return owner == nil || object.ReferenceEquals(owner, current) ||
                (
                current is StructSymbol{Definition: not nil} definition && object.ReferenceEquals(
                    owner,
                    definition.Definition
                )
            )
        }
        return true
    }

    private func FindConstant(hierarchy List[StructSymbol], name string, current TypeSymbol) Symbol? {
        for type in hierarchy {
            for constant in type.ConstFields {
                if string.Equals(constant.Name, name, StringComparison.Ordinal) &&
                    IsReceiverlessMember(constant, current) {
                    return constant
                }
            }
        }
        return nil
    }

    private func AddGlobals(
        globalScope BoundGlobalScope,
        name string?,
        result ImmutableArray[Symbol].Builder,
        seen HashSet[string]
    ) {
        let table = ResolveGlobalTable(globalScope)
        if name != nil {
            if table.ByName.TryGetValue(name, out var found) && seen.Add(name) {
                result.Add(found)
            }
            return
        }
        for entry in table.Ordered {
            if seen.Add(entry.Name) {
                result.Add(entry.Symbol)
            }
        }
    }

    private let globalTables ConcurrentDictionary[BoundGlobalScope, GlobalTable] = ConcurrentDictionary[
        BoundGlobalScope,
        GlobalTable
    ](ReferenceEqualityComparer.Instance)

    private func ResolveGlobalTable(globalScope BoundGlobalScope) GlobalTable -> globalTables.GetOrAdd(
        globalScope,
        (scope_ BoundGlobalScope) -> {
            let sharedEntry = GlobalTables.GetValue(
                scope_,
                (table BoundGlobalScope) -> GlobalScopeTableEntry(
                    if HasCollidingTypeSymbols(table) {
                        default(GlobalTable?)
                    } else {
                        BuildGlobalTable(table, nil, nil)
                    }
                )
            )
            if sharedEntry.SharedTable != nil {
                return sharedEntry.SharedTable
            }
            let treePackageName = Binder.PackageNameOfTree(
                syntaxTree,
                compilation.Submission?.DefaultPackageName ?? "Default"
            )
            let importedPackages = HashSet[string](StringComparer.Ordinal)
            for import_ in compilation.GlobalScope.Imports.Concat(scope_.Imports) {
                let declaration = import_.Declaration
                if !string.IsNullOrEmpty(import_.Target) &&
                    (declaration == nil || object.ReferenceEquals(declaration.SyntaxTree, syntaxTree)) {
                    importedPackages.Add(import_.Target)
                }
            }
            return BuildGlobalTable(scope_, treePackageName, importedPackages)
        }
    )

    private func StructSymbolOf(
        declaration StructDeclarationSyntax,
        cancellationToken CancellationToken = default(CancellationToken)
    ) StructSymbol? {
        if GetDeclaredSymbolCore(declaration, cancellationToken) is StructSymbol declared {
            return declared
        }
        return if index.Value.TypesByIdentifier.TryGetValue(declaration.Identifier, out var byIdentifier) {
            byIdentifier as StructSymbol
        } else {
            default(StructSymbol?)
        }
    }

    private func DeclarationSymbolOf(node SyntaxNode, cancellationToken CancellationToken) Symbol? {
        if node is FunctionDeclarationSyntax or InterfaceDeclarationSyntax {
            return GetDeclaredSymbolCore(node, cancellationToken)
        }
        if node is StructDeclarationSyntax structDeclaration {
            return StructSymbolOf(structDeclaration, cancellationToken)
        }
        // A property is declared at its identifier, not at its declaration node.
        if node is PropertyDeclarationSyntax propertyDeclaration {
            return GetDeclaredSymbolCore(propertyDeclaration.Identifier, cancellationToken)
        }
        if node is ConstructorDeclarationSyntax constructor {
            if constructor.FirstAncestorOrSelf[StructDeclarationSyntax]() is {} owner &&
                StructSymbolOf(owner, cancellationToken) is {} structSymbol {
                for candidate in structSymbol.ExplicitConstructors {
                    if object.ReferenceEquals(candidate.Declaration, constructor) {
                        return candidate.Function
                    }
                }
            }
            return nil
        }
        if node is DeinitDeclarationSyntax destructorSyntax {
            if destructorSyntax.FirstAncestorOrSelf[StructDeclarationSyntax]() is {} owner &&
                StructSymbolOf(owner, cancellationToken) is {Deinitializer: {} destructor} &&
                object.ReferenceEquals(destructor.Declaration, destructorSyntax) {
                return destructor.Function
            }
            return nil
        }
        if node is PropertyAccessorSyntax accessor {
            if accessor.FirstAncestorOrSelf[PropertyDeclarationSyntax]() is {} declaration &&
                GetDeclaredSymbolCore(declaration.Identifier, cancellationToken) is PropertySymbol property {
                let accessorFunction FunctionSymbol? = if accessor.IsGetter {
                    property.GetterSymbol
                } else {
                    property.SetterSymbol
                }
                return accessorFunction ?? property
            }
            return nil
        }
        if node is VariableDeclarationSyntax variable &&
            GetDeclaredSymbolCore(variable.Identifier, cancellationToken) is GlobalVariableSymbol global {
            return global
        }
        return nil
    }

    /// Finds the innermost node whose span contains [`position`](paramref); a
    /// position at the boundary between two nodes belongs to the one that
    /// starts there, else to the one that ends there.
    private func FindInnermostNode(position int32) SyntaxNode {
        var current SyntaxNode = syntaxTree.Root
        while true {
            var exact SyntaxNode? = nil
            var next SyntaxNode? = nil
            var touching SyntaxNode? = nil
            for child in current.GetChildren() {
                let span = child.Span
                if span.Length == 0 {
                    continue
                }
                let extents = PartialPartExtentsInTree(child)
                if extents.Count > 0 {
                    // The span of a merged node runs from its first part to its last member, so it also
                    // covers what is declared between its parts (types, a merged `shared` block): the
                    // extents of its parts decide, and they win over a span that merely overlaps them (#5455).
                    if exact == nil && extents.Any(
                        (extent TextSpan) -> extent.Start <= position && position < extent.End
                    ) {
                        exact = child
                    } else if extents.Any((extent TextSpan) -> extent.End == position) {
                        touching = child
                    }
                    continue
                }
                if next == nil && span.Start <= position && position < span.End {
                    next = child
                } else if span.End == position {
                    touching = child
                }
            }
            let chosen = exact ?? next ?? touching
            if chosen == nil {
                return current
            }
            current = chosen
        }
    }

    private let NoExtents List[TextSpan] = List[TextSpan]()

    /// The extents of the parts of a merged partial type or `shared` block in this tree (#5455, #5465).
    private func PartialPartExtentsInTree(node SyntaxNode) List[TextSpan] {
        let extents = if node is StructDeclarationSyntax structDeclaration {
            structDeclaration.PartialPartExtents
        } else if node is InterfaceDeclarationSyntax interfaceDeclaration {
            interfaceDeclaration.PartialPartExtents
        } else if node is SharedBlockSyntax sharedBlock {
            sharedBlock.PartialPartExtents
        } else {
            ImmutableArray[TextLocation].Empty
        }
        // Nearly every node is not a merged partial type: answer without allocating.
        if extents.IsDefaultOrEmpty {
            return NoExtents
        }
        let result = List[TextSpan]()
        for extent in extents {
            // An unnamed tree has no path to compare: its text identifies it.
            if object.ReferenceEquals(extent.Text, syntaxTree.Text) || SourcePathIdentity.AreSame(
                extent.FileName,
                syntaxTree.Text?.FileName
            ) {
                result.Add(extent.Span)
            }
        }
        return result
    }

    private func Depth(node SyntaxNode) int32 {
        var depth = 0
        var current SyntaxNode? = node.Parent
        while current != nil {
            depth++
            current = current.Parent
        }
        return depth
    }

    private func RegionContains(start int32, end int32, position int32, owner SyntaxNode? = nil) bool {
        if position < start {
            return false
        }
        if position < end {
            return true
        }
        // ADR-0225: a region that a sealed token closes at the cut of a prefix tree is still open there.
        if position == end && PrefixBindingContext.IsOpen(owner) {
            return true
        }
        // A region that ends at a closing brace does not include the position after it.
        let text = syntaxTree.Text
        return position == end && !(text != nil && end > 0 && end <= text.Length && text[end - 1] == '}')
    }

    private data class Region(Owner SyntaxNode, Start int32, End int32) : IEquatable[Region] { }

    /// Gets the region in which the local declared at [`anchor`](paramref) is
    /// visible, and the node that owns the region.
    /// Whether [`node`](paramref) is in the body of [`constructor`](paramref), not in its parameter list
    /// or base-initializer arguments.
    private func IsInConstructorBody(constructor ConstructorDeclarationSyntax, node SyntaxNode) bool {
        return node.Span.Start >= constructor.Body.Span.Start && node.Span.Start < constructor.Body.Span.End
    }

    private func RegionOf(anchor SyntaxNode, local Symbol, position int32) Region? {
        let parent = anchor.Parent
        // A token the binder synthesized (the implicit `ctx` of a `scope`) has no place in the tree.
        if parent == nil {
            // The token sits at the `scope` keyword: its owner is the statement that starts there, and the
            // context is visible in the body (#5340).
            if FindInnermostNode(anchor.Span.Start).FirstAncestorOrSelf[ScopeStatementSyntax]() is {} scopeStatement &&
                scopeStatement.ScopeKeyword.Span.Start == anchor.Span.Start {
                return BodyRegion(scopeStatement, scopeStatement.Body)
            }
            return nil
        }
        if parent is IfLetBindingClauseSyntax clause {
            var owner SyntaxNode? = clause.Parent
            while owner != nil &&
                owner is not(
                IfLetStatementSyntax or IfLetExpressionSyntax or WhileLetStatementSyntax or GuardLetStatementSyntax
            ) {
                owner = owner.Parent
            }
            if owner is IfLetStatementSyntax ifLet {
                return Region(ifLet, clause.Span.End, ifLet.ThenStatement.Span.End)
            }
            if owner is IfLetExpressionSyntax ifLetExpression {
                return Region(ifLetExpression, clause.Span.End, ifLetExpression.ThenBlock.Span.End)
            }
            if owner is WhileLetStatementSyntax whileLet {
                return Region(whileLet, clause.Span.End, whileLet.Body.Span.End)
            }
            if owner is GuardLetStatementSyntax guardLet {
                // A binding is visible to the clauses after it and, once the statement is done, to the rest
                // of the block, but not to the `else` body (see IsInGuardElse).
                let block = EnclosingBlock(guardLet)
                return Region(block, clause.Span.End, block.Span.End)
            }
        }
        if parent is ForRangeStatementSyntax forRange {
            return BodyRegion(forRange, forRange.Body)
        }
        if parent is AwaitForRangeStatementSyntax awaitFor {
            return BodyRegion(awaitFor, awaitFor.Body)
        }
        if parent is ForTupleRangeStatementSyntax tupleFor {
            return BodyRegion(tupleFor, tupleFor.Body)
        }
        if parent is CatchClauseSyntax catchClause {
            // The variable is declared before the `when` filter binds, so it is visible there too.
            return Region(catchClause, catchClause.Span.Start, catchClause.Span.End)
        }
        if parent is PropertyAccessorSyntax accessor {
            return Region(accessor, accessor.Span.Start, accessor.Span.End)
        }
        // A `fixed` pointer lives in its body; a `select` receive binding lives in its case body.
        if parent is FixedStatementSyntax fixedStatement {
            return BodyRegion(fixedStatement, fixedStatement.Body)
        }
        if parent is SelectCaseSyntax selectCase {
            return BodyRegion(selectCase, selectCase.Body)
        }
        if anchor.FirstAncestorOrSelf[ParameterSyntax]() is {} parameter {
            var owner SyntaxNode? = parameter.Parent
            while owner != nil &&
                owner is not(
                FunctionDeclarationSyntax or
                    ConstructorDeclarationSyntax or
                    LambdaExpressionSyntax or
                    FunctionLiteralExpressionSyntax or
                    PropertyDeclarationSyntax or
                    DeinitDeclarationSyntax
            ) {
                owner = owner.Parent
            }
            if owner != nil {
                return Region(owner, owner.Span.Start, owner.Span.End)
            }
        }
        let declaration VariableDeclarationSyntax? = if anchor is VariableDeclarationSyntax self {
            self
        } else if parent is VariableDeclarationSyntax enclosing {
            enclosing
        } else {
            default(VariableDeclarationSyntax?)
        }
        if declaration != nil {
            let owner = DeclarationScope(declaration)
            // A `let`-bound function literal sees itself, so that it can recurse.
            let start = if declaration.Initializer is FunctionLiteralExpressionSyntax literal {
                literal.Span.Start
            } else {
                declaration.Span.End
            }
            return Region(owner, start, owner.Span.End)
        }
        // A pattern variable of a boolean `is` test is visible in the flow regions where the binder
        // declared it (when-true/when-false branches, short-circuit operands, and after an early exit).
        if local is PatternVariableSymbol patternVariable {
            return PatternRegionOf(anchor, patternVariable, position)
        }
        // A pattern variable of a `switch` case or expression arm belongs to that arm alone.
        var ancestor SyntaxNode? = parent
        while ancestor != nil && ancestor is not(BlockStatementSyntax or BlockExpressionSyntax) {
            if ancestor is SwitchCaseSyntax or SwitchExpressionArmSyntax {
                return Region(ancestor, anchor.Span.End, ancestor.Span.End)
            }
            ancestor = ancestor.Parent
        }
        // The variables of `let (a, b) = ...` and `let {A: a} = ...` are visible after the statement, not in
        // its own initializer.
        if anchor.FirstAncestorOrSelf[StatementSyntax]() is {} deconstruction &&
            deconstruction is TupleDeconstructionStatementSyntax or
            NamedDeconstructionStatementSyntax {
            let block = EnclosingBlock(deconstruction)
            return Region(block, deconstruction.Span.End, block.Span.End)
        }
        if parent is PatternSyntax {
            return nil
        }
        let block = EnclosingBlock(anchor)
        return Region(block, anchor.Span.End, block.Span.End)
    }

    private func PatternRegionOf(anchor SyntaxNode, variable PatternVariableSymbol, position int32) Region? {
        var best Region? = nil
        var bestDepth = -1
        for entry in variable.Regions {
            if entry.Owner is CompilationUnitSyntax && !IsInEntryPointContext(position) {
                continue
            }
            let start = Math.Max(entry.Start, anchor.Span.End)
            if !RegionContains(start, entry.End, position, entry.Owner) {
                continue
            }
            let depth = Depth(entry.Owner)
            if depth > bestDepth {
                best = Region(entry.Owner, entry.Start, entry.End)
                bestDepth = depth
            }
        }
        return best
    }

    /// Whether [`position`](paramref) is in a top-level entry-point context rather than inside a
    /// non-statement member declaration.
    private func IsInEntryPointContext(position int32) bool {
        var node SyntaxNode? = FindInnermostNode(position)
        while node is {} current {
            if current is GlobalStatementSyntax {
                return true
            }
            if current.Parent is CompilationUnitSyntax && current is MemberSyntax or AnnotationSyntax {
                return false
            }
            node = current.Parent
        }
        return true
    }

    /// Whether [`position`](paramref) is in the `else` body of the `guard let` that declares
    /// [`anchor`](paramref): the body runs when a binding failed.
    private func IsInGuardElse(anchor SyntaxNode, position int32) bool {
        if anchor.Parent is not IfLetBindingClauseSyntax clause {
            return false
        }
        // The nearest binding form owns the clause; an `if let` inside a guard's `else` is not the guard.
        var owner SyntaxNode? = clause.Parent
        while owner != nil &&
            owner is not(
            IfLetStatementSyntax or IfLetExpressionSyntax or WhileLetStatementSyntax or GuardLetStatementSyntax
        ) {
            owner = owner.Parent
        }
        return owner is GuardLetStatementSyntax guardLet &&
            position >= guardLet.ElseKeyword.Span.Start &&
            position < guardLet.Span.End
    }

    private func BodyRegion(owner SyntaxNode, body SyntaxNode?) Region? {
        if body == nil {
            return nil
        }
        return Region(owner, body.Span.Start, body.Span.End)
    }

    /// Gets the nearest enclosing block, block expression or the tree's root.
    private func EnclosingBlock(node SyntaxNode) SyntaxNode {
        var current SyntaxNode? = node.Parent
        while current != nil {
            if current is BlockStatementSyntax or BlockExpressionSyntax {
                return current
            }
            current = current.Parent
        }
        return syntaxTree.Root
    }

    /// Gets the node whose span is the lexical scope of a local declaration: an
    /// `if` / `for` header initializer is scoped to its whole statement (or
    /// if-expression), and any other declaration to its nearest enclosing
    /// block, block expression or the tree's root.
    private func DeclarationScope(declaration VariableDeclarationSyntax) SyntaxNode {
        var child SyntaxNode = declaration
        var node SyntaxNode? = declaration.Parent
        while node is {} current {
            switch current {
                case block is BlockStatementSyntax {
                    return block
                }
                case blockExpression is BlockExpressionSyntax {
                    return blockExpression
                }
                case ifStatement is IfStatementSyntax when object.ReferenceEquals(ifStatement.Initializer, child) {
                    return ifStatement
                }
                case ifExpression is IfExpressionSyntax when object.ReferenceEquals(ifExpression.Initializer, child) {
                    return ifExpression
                }
                case forClause is ForClauseStatementSyntax when object.ReferenceEquals(forClause.Initializer, child) {
                    return forClause
                }
                default { }
            }
            child = current
            node = current.Parent
        }
        return syntaxTree.Root
    }

    private data class GlobalTable(
        Ordered ImmutableArray[(Name string, Symbol Symbol)],
        ByName Dictionary[string, Symbol]
    ) : IEquatable[GlobalTable] { }

    private sealed data class GlobalScopeTableEntry(SharedTable GlobalTable?) : IEquatable[GlobalScopeTableEntry] { }

    shared {
        /// The global names of each scope, built once when no type/alias names collide. The table is only
        /// looked up by name, and enumerated in its ordered form, never as the dictionary.
        private let GlobalTables ConditionalWeakTable[BoundGlobalScope, GlobalScopeTableEntry] = ConditionalWeakTable[
            BoundGlobalScope,
            GlobalScopeTableEntry
        ]()

        private func EnumerateGlobalTypeSymbols(globalScope BoundGlobalScope) IEnumerable[Symbol] {
            for aggregate in globalScope.Structs {
                yield aggregate
            }
            for declaredInterface in globalScope.Interfaces {
                yield declaredInterface
            }
            for declaredEnum in globalScope.Enums {
                yield declaredEnum
            }
            for declaredDelegate in globalScope.Delegates {
                yield declaredDelegate
            }
            for declaredAlias in globalScope.DeclaredTypeAliases {
                yield declaredAlias
            }
        }

        private func HasCollidingTypeSymbols(globalScope BoundGlobalScope) bool {
            let seen = HashSet[string](StringComparer.Ordinal)
            for symbol in EnumerateGlobalTypeSymbols(globalScope) {
                if !seen.Add(symbol.Name) {
                    return true
                }
            }
            return false
        }

        private func TypeSymbolContainingType(symbol Symbol) TypeSymbol? -> switch symbol {
            case s is StructSymbol: s.ContainingType
            case i is InterfaceSymbol: i.ContainingType
            case e is EnumSymbol: e.ContainingType
            case d is DelegateTypeSymbol: d.ContainingType
            default: nil
        }

        private func TypeSymbolPackageName(symbol Symbol) string? -> switch symbol {
            case s is StructSymbol: s.PackageName
            case i is InterfaceSymbol: i.PackageName
            case e is EnumSymbol: e.PackageName
            case d is DelegateTypeSymbol: d.PackageName
            case a is TypeAliasSymbol: a.PackageName
            default: nil
        }

        private func ResolvedTypeTarget(symbol Symbol) TypeSymbol? -> switch symbol {
            case a is TypeAliasSymbol: a.Target
            case t is TypeSymbol: t
            default: nil
        }

        private func TypeSymbolArity(symbol Symbol) int32 -> switch symbol {
            case a is TypeAliasSymbol: TypeSymbolArity(a.Target)
            case s is StructSymbol when s.IsGenericDefinition: s.TypeParameters.Length
            case i is InterfaceSymbol when i.IsGenericDefinition: i.TypeParameters.Length
            case d is DelegateTypeSymbol when d.IsGenericDefinition: d.TypeParameters.Length
            default: 0
        }

        private func SelectVisibleTypeSymbols(
            globalScope BoundGlobalScope,
            treePackageName string?,
            importedPackages HashSet[string]?
        ) IEnumerable[Symbol] {
            let allSymbols = EnumerateGlobalTypeSymbols(globalScope)
            if treePackageName == nil {
                return allSymbols
            }
            let selected = List[Symbol]()
            for group in allSymbols.GroupBy((s Symbol) -> s.Name, StringComparer.Ordinal) {
                let topLevel = if group.Any((s Symbol) -> TypeSymbolContainingType(s) == nil) {
                    group.Where((s Symbol) -> TypeSymbolContainingType(s) == nil).ToList()
                } else {
                    group.ToList()
                }
                let minArity = topLevel.Min((s Symbol) -> TypeSymbolArity(s))
                let bucket = topLevel.Where((s Symbol) -> TypeSymbolArity(s) == minArity).ToList()
                if bucket.Count == 1 {
                    selected.Add(bucket[0])
                    continue
                }
                let own = bucket.FirstOrDefault(
                    (s Symbol) -> string.Equals(TypeSymbolPackageName(s), treePackageName, StringComparison.Ordinal)
                )
                if own != nil {
                    selected.Add(own)
                    continue
                }
                if importedPackages != nil && importedPackages.Count > 0 {
                    let imported = List[Symbol]()
                    let seenImportedPackages = HashSet[string](StringComparer.Ordinal)
                    for candidate in bucket {
                        let pkg = TypeSymbolPackageName(candidate)
                        if pkg != nil && importedPackages.Contains(pkg) && seenImportedPackages.Add(pkg) {
                            imported.Add(candidate)
                        }
                    }
                    if imported.Count == 1 {
                        selected.Add(imported[0])
                        continue
                    }
                    if imported.Count > 1 {
                        let firstTarget = ResolvedTypeTarget(imported[0])
                        if firstTarget != nil && imported.All(
                            (s Symbol) -> object.ReferenceEquals(ResolvedTypeTarget(s), firstTarget)
                        ) {
                            selected.Add(imported[0])
                        }
                        continue
                    }
                }
                selected.Add(bucket[0])
            }
            return selected
        }

        private func BuildGlobalTable(
            globalScope BoundGlobalScope,
            treePackageName string?,
            importedPackages HashSet[string]?
        ) GlobalTable {
            let ordered = ImmutableArray.CreateBuilder[(Name string, Symbol Symbol)]()
            let byName = Dictionary[string, Symbol](StringComparer.Ordinal)
            for function in globalScope.Functions {
                AddGlobalEntry(ordered, byName, function.Name, function)
            }
            for variable in globalScope.Variables {
                AddGlobalEntry(ordered, byName, variable.Name, variable)
            }
            for typeSymbol in SelectVisibleTypeSymbols(globalScope, treePackageName, importedPackages) {
                AddGlobalEntry(ordered, byName, typeSymbol.Name, typeSymbol)
            }
            // Source order across kinds: by file name, then position. A symbol without syntax comes last.
            // The sort is stable, so equal keys keep their kind order.
            let sorted = ordered
                .ToImmutable()
                .OrderBy((entry(Name string, Symbol Symbol)) -> DeclarationFile(entry.Symbol), StringComparer.Ordinal)
                .ThenBy((entry(Name string, Symbol Symbol)) -> DeclarationStart(entry.Symbol))
                .ToImmutableArray()
            return GlobalTable(sorted, byName)
        }

        private func AddGlobalEntry(
            ordered ImmutableArray[(Name string, Symbol Symbol)].Builder,
            byName Dictionary[string, Symbol],
            globalName string,
            symbol Symbol
        ) {
            if IsListable(globalName) && byName.TryAdd(globalName, symbol) && string.Equals(
                globalName,
                symbol.Name,
                StringComparison.Ordinal
            ) {
                ordered.Add((globalName, symbol))
            }
        }

        private func DeclarationFile(symbol Symbol) string {
            if symbol.DeclaringSyntaxNodes.IsDefaultOrEmpty {
                // Sorts after every file name that starts with a printable character.
                return "\uffff"
            }
            return DeclarationAnchor(symbol).SyntaxTree?.Text?.FileName ?? string.Empty
        }

        /// The node that places a symbol. A merged partial type spans every part, so its primary identifier
        /// places it instead.
        private func DeclarationAnchor(symbol Symbol) SyntaxNode {
            if symbol is StructSymbol{Declaration: {} structDeclaration} {
                return structDeclaration.Identifier
            }
            if symbol is InterfaceSymbol{Declaration: {} interfaceDeclaration} {
                return interfaceDeclaration.Identifier
            }
            return symbol.DeclaringSyntaxNodes[0]
        }

        private func DeclarationStart(symbol Symbol) int32 {
            if symbol.DeclaringSyntaxNodes.IsDefaultOrEmpty {
                return 0
            }
            return DeclarationAnchor(symbol).Span.Start
        }

        /// Whether a name is one a user wrote, as opposed to a synthesized one.
        private func IsListable(name string?) bool {
            return !string.IsNullOrEmpty(name) && name[0] != '<' && name[0] != '$' && name != "_"
        }

        /// Whether [`symbol`](paramref) is a local function declared in a statement block.
        private func IsLocalFunction(symbol Symbol?) bool -> symbol is FunctionSymbol{LocalDeclaration: not nil}

        /// Collects the local variables, parameters and local functions declared in the tree, in
        /// source order. Globals are listed by (cref:LookupSymbols) from the
        /// global scope instead.
        private func CollectLocalDeclarations(declaredBySyntax Dictionary[SyntaxNode, Symbol]) ImmutableArray[
            (Anchor SyntaxNode, Local Symbol)
        ] {
            let locals = List[(Anchor SyntaxNode, Local Symbol)]()
            for pair in declaredBySyntax {
                let isLocal = IsLocalFunction(pair.Value) || pair.Value is VariableSymbol and not GlobalVariableSymbol
                if isLocal && IsListable(pair.Value.Name) {
                    locals.Add((pair.Key, pair.Value))
                }
            }
            return locals
                .OrderBy((entry(Anchor SyntaxNode, Local Symbol)) -> entry.Anchor.Span.Start)
                .ThenBy((entry(Anchor SyntaxNode, Local Symbol)) -> entry.Local.Name, StringComparer.Ordinal)
                .ToImmutableArray()
        }

        /// Groups the local declarations by name, each group in source order.
        private func GroupByName(locals ImmutableArray[(Anchor SyntaxNode, Local Symbol)]) Dictionary[
            string,
            ImmutableArray[(Anchor SyntaxNode, Local Symbol)]
        ] {
            let groups = Dictionary[string, List[(Anchor SyntaxNode, Local Symbol)]](StringComparer.Ordinal)
            for entry in locals {
                if !groups.TryGetValue(entry.Local.Name, out var group) {
                    group = List[(Anchor SyntaxNode, Local Symbol)]()
                    groups[entry.Local.Name] = group
                }
                group.Add(entry)
            }
            let result = Dictionary[string, ImmutableArray[(Anchor SyntaxNode, Local Symbol)]](
                groups.Count,
                StringComparer.Ordinal
            )
            for pair in groups {
                result[pair.Key] = pair.Value.ToImmutableArray()
            }
            return result
        }

        /// Pairs the type-clause identifiers of declarations in a single tree slice (#6426).
        private func RecordTreeTypeClauses(
            members GlobalScopeTreeMembers,
            tree SyntaxTree,
            record(SyntaxToken, TypeSymbol) -> void
        ) {
            let filtered = (token SyntaxToken, named TypeSymbol) -> {
                if object.ReferenceEquals(token.SyntaxTree, tree) {
                    record(token, named)
                }
            }
            for function in members.Functions {
                RecordFunctionTypeClauses(function, filtered)
            }
            for typeAlias in members.TypeAliases {
                if typeAlias.Declaration is {} aliasDeclaration {
                    RecordTypeClause(aliasDeclaration.AliasedType, typeAlias.Target, filtered)
                }
            }
            for declaredDelegate in members.Delegates {
                if declaredDelegate.Declaration is {} delegateDeclaration {
                    RecordTypeClause(delegateDeclaration.ReturnType, declaredDelegate.ReturnType, filtered)
                    RecordParameterTypeClauses(
                        delegateDeclaration.Parameters.ToArray(),
                        declaredDelegate.Parameters,
                        filtered
                    )
                }
            }
            for declaredInterface in members.MemberBearingInterfaces {
                if declaredInterface.Declaration is {} interfaceDeclaration {
                    let interfaceFields = declaredInterface.StaticFields.Concat(declaredInterface.ConstFields).ToArray()
                    for staticField in interfaceDeclaration.StaticFields {
                        RecordFieldTypeClause(staticField, interfaceFields, filtered)
                    }
                }
            }
            let seenStructs = HashSet[StructSymbol](ReferenceEqualityComparer.Instance)
            for aggregate in members.Structs.Concat(members.MemberBearingStructs) {
                if !seenStructs.Add(aggregate) || aggregate.Declaration is not{} declaration {
                    continue
                }
                if declaration.PrimaryConstructorParameters is {} primaryParameters {
                    RecordParameterTypeClauses(
                        primaryParameters.ToArray(),
                        aggregate.PrimaryConstructorParameters,
                        filtered
                    )
                }
                let fieldSymbols = aggregate
                    .Fields
                    .Concat(aggregate.StaticFields)
                    .Concat(aggregate.ConstFields)
                    .ToArray()
                for field in declaration.Fields {
                    RecordFieldTypeClause(field, fieldSymbols, filtered)
                }
                if declaration.SharedBlock is {} sharedBlock {
                    for field in sharedBlock.Fields {
                        RecordFieldTypeClause(field, fieldSymbols, filtered)
                    }
                }
                for constructor in aggregate.ExplicitConstructors {
                    if constructor.Declaration is {} constructorDeclaration && object.ReferenceEquals(
                        constructorDeclaration.SyntaxTree,
                        tree
                    ) {
                        RecordParameterTypeClauses(
                            constructorDeclaration.Parameters.ToArray(),
                            constructor.Parameters,
                            filtered
                        )
                    }
                }
            }
        }

        /// Pairs the type-clause identifiers of every declaration in [`globalScope`](paramref)
        /// with the types they name, invoking [`record`](paramref) once per token across the compilation.
        private func RecordAllTypeClauses(globalScope BoundGlobalScope, record(SyntaxToken, TypeSymbol) -> void) {
            for function in globalScope.Functions {
                RecordFunctionTypeClauses(function, record)
            }
            for typeAlias in globalScope.DeclaredTypeAliases {
                if typeAlias.Declaration is {} aliasDeclaration {
                    RecordTypeClause(aliasDeclaration.AliasedType, typeAlias.Target, record)
                }
            }
            for declaredDelegate in globalScope.Delegates {
                if declaredDelegate.Declaration is {} delegateDeclaration {
                    RecordTypeClause(delegateDeclaration.ReturnType, declaredDelegate.ReturnType, record)
                    RecordParameterTypeClauses(
                        delegateDeclaration.Parameters.ToArray(),
                        declaredDelegate.Parameters,
                        record
                    )
                }
            }
            for declaredInterface in globalScope.Interfaces {
                for method in declaredInterface
                    .Methods
                    .Concat(declaredInterface.StaticMethods)
                    .Concat(declaredInterface.PrivateMethods)
                    .Concat(declaredInterface.StaticPrivateMethods) {
                    RecordFunctionTypeClauses(method, record)
                }
                // The `shared` fields and constants of an interface (#5340).
                if declaredInterface.Declaration is {} interfaceDeclaration {
                    let interfaceFields = declaredInterface.StaticFields.Concat(declaredInterface.ConstFields).ToArray()
                    for staticField in interfaceDeclaration.StaticFields {
                        RecordFieldTypeClause(staticField, interfaceFields, record)
                    }
                }
            }
            for aggregate in globalScope.Structs {
                if aggregate.Declaration is not{} declaration {
                    continue
                }
                // A field is matched to its symbol by the identifier that declares it: the symbol array also
                // holds primary-constructor fields and leaves constants out, so the two do not line up.
                if declaration.PrimaryConstructorParameters is {} primaryParameters {
                    RecordParameterTypeClauses(
                        primaryParameters.ToArray(),
                        aggregate.PrimaryConstructorParameters,
                        record
                    )
                }
                let fieldSymbols = aggregate
                    .Fields
                    .Concat(aggregate.StaticFields)
                    .Concat(aggregate.ConstFields)
                    .ToArray()
                for field in declaration.Fields {
                    RecordFieldTypeClause(field, fieldSymbols, record)
                }
                if declaration.SharedBlock is {} sharedBlock {
                    for field in sharedBlock.Fields {
                        RecordFieldTypeClause(field, fieldSymbols, record)
                    }
                }
                for method in aggregate.Methods.Concat(aggregate.StaticMethods) {
                    RecordFunctionTypeClauses(method, record)
                }
                for constructor in aggregate.ExplicitConstructors {
                    if constructor.Declaration is {} constructorDeclaration {
                        RecordParameterTypeClauses(
                            constructorDeclaration.Parameters.ToArray(),
                            constructor.Parameters,
                            record
                        )
                    }
                }
            }
        }

        private func RecordFieldTypeClause(
            field FieldDeclarationSyntax,
            fieldSymbols[]FieldSymbol,
            record(SyntaxToken, TypeSymbol) -> void
        ) {
            if field.Identifier is not{} fieldIdentifier {
                return
            }
            for fieldSymbol in fieldSymbols {
                if string.Equals(fieldSymbol.Name, fieldIdentifier.ValueText, StringComparison.Ordinal) {
                    RecordTypeClause(field.Type, fieldSymbol.Type, record)
                    return
                }
            }
        }

        /// Pairs the type clause of each declared variable, parameter and property with the declared type.
        private func RecordSymbolTypeClauses(
            declaredBySyntax Dictionary[SyntaxNode, Symbol],
            tree SyntaxTree,
            typeClauseTokens Dictionary[SyntaxToken, TypeSymbol]
        ) {
            let record = (identifier SyntaxToken, named TypeSymbol) -> {
                if object.ReferenceEquals(identifier.SyntaxTree, tree) {
                    typeClauseTokens[identifier] = named
                }
            }
            for pair in declaredBySyntax {
                if pair.Key is not SyntaxToken identifier {
                    continue
                }
                switch pair.Value {
                    case variable is VariableSymbol {
                        if identifier.Parent is VariableDeclarationSyntax declaration {
                            RecordTypeClause(declaration.TypeClause, variable.Type, record)
                        } else if identifier.Parent is ParameterSyntax parameterSyntax {
                            RecordTypeClause(parameterSyntax.Type, variable.Type, record)
                        }
                    }
                    case property is PropertySymbol {
                        if identifier.Parent is PropertyDeclarationSyntax propertyDeclaration {
                            RecordTypeClause(propertyDeclaration.Type, property.Type, record)
                        }
                    }
                    default { }
                }
            }
        }

        private func RecordFunctionTypeClauses(function FunctionSymbol, record(SyntaxToken, TypeSymbol) -> void) {
            if function.Declaration is not{} declaration {
                return
            }
            RecordTypeClause(declaration.Type, function.Type, record)
            // `func (IFoo) M()` names the interface it implements.
            RecordTypeClause(declaration.ExplicitInterfaceType, function.ExplicitInterfaceClauseTarget, record)
            RecordParameterTypeClauses(declaration.Parameters.ToArray(), function.Parameters, record)
            // The receiver of `func (value int32) Abs()` is a parameter too.
            if declaration.Receiver is {} receiver {
                RecordParameterTypeClauses([]ParameterSyntax{receiver}, function.Parameters, record)
            }
        }

        private func RecordParameterTypeClauses(
            syntaxParameters[]ParameterSyntax,
            parameters ImmutableArray[ParameterSymbol],
            record(SyntaxToken, TypeSymbol) -> void
        ) {
            // A parameter is matched to its symbol by the identifier that declares it (the symbol array can
            // start with a receiver the syntax list does not have).
            // Discards (`_`) share one name, so the nth discard pairs with the nth discard.
            var discard = 0
            for syntaxParameter in syntaxParameters {
                if syntaxParameter.Identifier is not{} parameterIdentifier {
                    continue
                }
                let isDiscard = parameterIdentifier.ValueText == "_"
                var seenDiscards = 0
                for parameter in parameters {
                    if !string.Equals(parameter.Name, parameterIdentifier.ValueText, StringComparison.Ordinal) {
                        continue
                    }
                    if isDiscard && seenDiscards++ != discard {
                        continue
                    }
                    RecordTypeClause(syntaxParameter.Type, parameter.Type, record)
                    break
                }
                if isDiscard {
                    discard++
                }
            }
        }

        private func RecordTypeClause(
            typeClause TypeClauseSyntax?,
            type TypeSymbol?,
            record(SyntaxToken, TypeSymbol) -> void
        ) {
            for (identifier, named) in SemanticModel.GetTypeClauseSymbols(typeClause, type) {
                record(identifier, named)
            }
        }
    }
}
