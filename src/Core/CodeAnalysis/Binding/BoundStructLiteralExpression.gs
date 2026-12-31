// <copyright file="BoundStructLiteralExpression.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Emit
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection

/// A struct composite literal: `Point{X: 1, Y: 2}` (Phase 3.B.1).
class BoundStructLiteralExpression : BoundExpression {
    internal override func RecordSelectedUseSites(recorder UseSiteSelectionRecorder) {
        if Syntax is not StructLiteralExpressionSyntax syntax {
            return
        }
        recorder.Member(GetSelectedConstructor())
        for initializer in Initializers {
            if initializer.IsDeclarationInitializer {
                continue
            }
            if (CallsDataConstructor || CallsPrimaryConstructor) &&
                GetPrimaryMember(StructType, initializer.MemberName) is {} primary &&
                (initializer.Field == primary || initializer.Property == primary) {
                continue
            }
            let memberSyntax = syntax.Initializers.FirstOrDefault(
                (entry FieldInitializerSyntax) -> entry.FieldIdentifier.ValueText == initializer.MemberName
            )
            if memberSyntax == nil {
                continue
            }
            let memberRecorder = recorder.At(memberSyntax.FieldIdentifier.Location)
            if initializer.Field is {} field {
                memberRecorder.Member(KnownAttributes.GetUseSiteField(field, StructType))
            }
            memberRecorder.Property(initializer.Property, write: true)
        }
    }

    convenience init(syntax SyntaxNode?, structType StructSymbol, initializers ImmutableArray[BoundFieldInitializer]) {
        init(syntax, structType, initializers, nil)
    }

    convenience init(
        syntax SyntaxNode?,
        structType StructSymbol,
        initializers ImmutableArray[BoundFieldInitializer],
        copySource BoundExpression?
    ) {
        init(syntax, structType, initializers, copySource, false)
    }

    convenience init(
        syntax SyntaxNode?,
        structType StructSymbol,
        initializers ImmutableArray[BoundFieldInitializer],
        copySource BoundExpression?,
        isZeroInitialization bool
    ) {
        init(syntax, structType, initializers, copySource, isZeroInitialization, nil)
    }

    internal init(
        syntax SyntaxNode?,
        structType StructSymbol,
        initializers ImmutableArray[BoundFieldInitializer],
        copySource BoundExpression?,
        isZeroInitialization bool,
        resultType TypeSymbol?
    ) : base(syntax) {
        if copySource != nil && (!structType.IsData || !initializers.IsEmpty) {
            throw ArgumentException("A copy literal must be a data type without member initializers.", "copySource")
        }
        StructType = structType
        CopySource = copySource
        IsZeroInitialization = isZeroInitialization
        ResultType = resultType
        let explicitInitializers = if CallsDataConstructor || CallsPrimaryConstructor {
            initializers
                .Where((initializer BoundFieldInitializer) -> !initializer.IsDeclarationInitializer)
                .ToImmutableArray()
        } else {
            initializers
        }
        Initializers = if CallsPrimaryConstructor {
            PreparePrimaryArguments(syntax, structType, explicitInitializers)
        } else {
            explicitInitializers
        }
    }

    internal func Rebuild(
        syntax SyntaxNode?,
        structType StructSymbol,
        initializers ImmutableArray[BoundFieldInitializer],
        copySource BoundExpression?,
        isZeroInitialization bool,
        resultType TypeSymbol?
    ) BoundStructLiteralExpression -> BoundStructLiteralExpression(
        syntax,
        structType,
        initializers,
        copySource,
        isZeroInitialization,
        resultType
    ){RequiredMemberAssignments = RequiredMemberAssignments}

    prop StructType StructSymbol {
        get;
    }

    prop Initializers ImmutableArray[BoundFieldInitializer] {
        get;
    }

    internal prop RequiredMemberAssignments ImmutableArray[MemberInfo] {
        get;
        set;
    }

    /// Gets the whole-value copy or class-clone source, when this expression
    /// materializes a native data copy rather than constructing a new value.
    prop CopySource BoundExpression? {
        get;
    }

    /// Gets a value indicating whether this literal supplies only sound collection zero values
    /// for an omitted initializer, rather than explicitly constructing a value.
    prop IsZeroInitialization bool {
        get;
    }

    internal prop ResultType TypeSymbol? {
        get;
    }

    override prop Type TypeSymbol -> CopySource?.Type ?? ResultType ?? StructType
    override prop Kind BoundNodeKind -> BoundNodeKind.StructLiteralExpression

    internal prop CallsDataConstructor bool -> !IsZeroInitialization &&
        CopySource == nil &&
        StructType.UsesConstructorOwnedDataConstruction

    internal func GetSelectedConstructor() object? {
        if IsZeroInitialization || CopySource != nil {
            return nil
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(StructType, out var imported) {
            if !StructType.IsClass {
                return if CallsDataConstructor { StructType.GetDataConstructionConstructor() } else { nil }
            }
            let defaultConstructor = imported.GetConstructor(Type.EmptyTypes)
            if ReflectionMetadataEmitter.IsUserGenericTypeReference(StructType) ||
                (
                    defaultConstructor != nil &&
                        !Initializers.Any(
                            (initializer BoundFieldInitializer) -> initializer.Property is {HasSetter: false}
                        )
                ) {
                return defaultConstructor
            }
            return ResolveImportedPositionalConstructor(imported, StructType.PrimaryConstructorParameters.Length)
        }
        let definition = StructType.Definition ?? StructType
        if StructType.IsClass {
            return if CallsPrimaryConstructor {
                definition
                    .ExplicitConstructors
                    .FirstOrDefault((candidate ConstructorSymbol) -> candidate.IsSynthesizedFromPrimaryConstructor)
                    ?.Function
            } else {
                FindExplicitParameterlessConstructor(definition)?.Function
            }
        }
        if CallsDataConstructor {
            return FindDataDefaultConstructor(definition)?.Function
        }
        return nil
    }

    internal func IsInTypeZeroInitializer(initializer BoundFieldInitializer) bool -> IsZeroInitialization &&
        !MetadataTypeSymbolQueries.IsImportedAggregate(StructType) &&
        (StructType.Definition ?? StructType).ValueStructDefaultCtorIsZeroInitialization &&
        (StructType.Definition ?? StructType).NeedsSynthesizedValueStructDefaultCtor &&
        initializer.Field is {} field &&
        MagicCollectionZeroValue.TrySynthesizeInTypeZeroField(Syntax, StructType, field) != nil

    internal prop CallsPrimaryConstructor bool -> !IsZeroInitialization &&
        CopySource == nil &&
        UsesPrimaryConstructor(StructType)

    /// Checks imported value-type stores after every construction path selects its initializers.
    internal func ValidateInitializerWrites(diagnostics DiagnosticBag, anchor SyntaxNode?) {
        // Class positional initializers may instead be arguments to an owning CLR constructor.
        if StructType.IsClass {
            return
        }
        for initializer in Initializers {
            if initializer.Field is not{} field ||
                CanWriteInitializerField(initializer.FieldDeclaringType ?? StructType, field) ||
                IsInTypeZeroInitializer(initializer) ||
                (
                    IsZeroInitialization &&
                        !MetadataTypeSymbolQueries.IsImportedAggregate(StructType) &&
                        StructType.GetDefinitionField(field) != nil
                ) ||
                (CallsPrimaryConstructor && GetPrimaryMember(StructType, field.Name) == field) {
                continue
            }
            let syntax = anchor ?? Syntax
            let location = if syntax is StructLiteralExpressionSyntax literal {
                literal
                    .Initializers
                    .FirstOrDefault(
                        (candidate FieldInitializerSyntax) -> candidate.FieldIdentifier.ValueText == field.Name
                    )
                    ?.FieldIdentifier
                    .Location ??
                    literal.TypeIdentifier.Location
            } else {
                syntax?.Location ?? default(TextLocation)
            }
            if StructType.RequiresImportedZeroConstructor {
                diagnostics.ReportMissingImportedZeroConstructor(
                    Syntax?.Location ?? location,
                    Type.ToString(),
                    field.Name
                )
                return
            } else {
                diagnostics.ReportCannotAssign(location, field.Name)
            }
        }
    }

    internal func GetPrimaryArgument(name string) BoundFieldInitializer? {
        let member = GetPrimaryMember(StructType, name)
        for initializer in Initializers {
            if (initializer.Property != nil && initializer.Property == member) ||
                (initializer.Field != nil && initializer.Field == member) {
                return initializer
            }
        }
        return nil
    }

    internal func GetPrimaryConstructorArguments() ImmutableArray[
        (Field FieldSymbol, Value BoundExpression, IsSupplied bool)
    ] {
        // Imported positional literals already carry their CLR constructor's
        // property arguments; they do not have compiler-owned storage fields.
        if MetadataTypeSymbolQueries.IsImportedAggregate(StructType) {
            return ImmutableArray[(Field FieldSymbol, Value BoundExpression, IsSupplied bool)].Empty
        }
        let arguments = ImmutableArray.CreateBuilder[(Field FieldSymbol, Value BoundExpression, IsSupplied bool)](
            StructType.PrimaryConstructorParameters.Length
        )
        for parameter in StructType.PrimaryConstructorParameters {
            ReflectionMetadataEmitter.TryGetPrimaryCtorTargetField(StructType, parameter.Name, out var field)
            if field == nil {
                continue
            }
            let storage = field
            let initializer BoundFieldInitializer? = Initializers.FirstOrDefault(
                (candidate BoundFieldInitializer) -> candidate.Field == storage ||
                    candidate.Property?.BackingField == storage
            )
            arguments.Add(
                (storage, initializer?.Value ?? BoundDefaultExpression(Syntax, storage.Type), initializer != nil)
            )
        }
        return arguments.ToImmutable()
    }

    shared {
        internal func FindExplicitParameterlessConstructor(type StructSymbol) ConstructorSymbol? ->
        type.EffectiveExplicitConstructors.FirstOrDefault((candidate ConstructorSymbol) -> candidate.Parameters.IsEmpty)

        internal func FindDataDefaultConstructor(definition StructSymbol) ConstructorSymbol? ->
        if !definition.IsClass && definition.IsData && !definition.HasDataConstructionPrimary {
            definition.EffectiveExplicitConstructors.FirstOrDefault(
                (candidate ConstructorSymbol) -> !candidate.IsSynthesizedFromPrimaryConstructor &&
                    candidate.Parameters.IsEmpty
            )
        } else {
            nil
        }

        /// Issue #2291: finds the public instance constructor on an imported
        /// record class matching its positional shape — [`parameterCount`](paramref)
        /// parameters, excluding the synthesized copy constructor
        /// (`.ctor(SameType)`, recognizable as a single parameter whose type is
        /// the declaring type itself).
        internal func ResolveImportedPositionalConstructor(
            importedClrType Type,
            parameterCount int32
        ) ConstructorInfo? {
            for ctor in ClrTypeUtilities.SafeGetConstructors(
                importedClrType,
                BindingFlags.Public | BindingFlags.Instance
            ) {
                let ctorParameters = ctor.GetParameters()
                if ctorParameters.Length != parameterCount {
                    continue
                }
                if ctorParameters.Length == 1 &&
                    ClrTypeUtilities.AreSame(ctorParameters[0].ParameterType, importedClrType) {
                    continue
                }
                return ctor
            }
            return nil
        }

        internal func UsesPrimaryConstructor(type StructSymbol) bool -> if type.IsClass {
            !MetadataTypeSymbolQueries.IsImportedAggregate(type) && (type.Definition ?? type).HasPrimaryConstructor
        } else {
            type.HasDataConstructionPrimary
        }

        /// Gets whether an imported record class can only be constructed through
        /// its positional constructor, so brace inputs stage like primary arguments.
        internal func UsesImportedPositionalConstructor(type StructSymbol) bool -> type.IsClass &&
            !type.PrimaryConstructorParameters.IsDefaultOrEmpty &&
            !ReflectionMetadataEmitter.IsUserGenericTypeReference(type) &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var imported) &&
            imported.GetConstructor(Type.EmptyTypes) == nil &&
            ResolveImportedPositionalConstructor(imported, type.PrimaryConstructorParameters.Length) != nil &&
            type.PrimaryConstructorParameters.All(
                (parameter ParameterSymbol) -> GetPrimaryMember(type, parameter.Name) != nil
            )

        /// Gets whether brace inputs supply constructor arguments before construction.
        internal func StagesPositionalInputs(type StructSymbol) bool ->
        UsesPrimaryConstructor(type) || UsesImportedPositionalConstructor(type)

        internal func CanWriteInitializerField(type StructSymbol, field FieldSymbol) bool ->
        !(MetadataTypeSymbolQueries.IsImportedAggregate(type) && field.Accessibility == Accessibility.Private) &&
            (!field.IsReadOnly || !MetadataTypeSymbolQueries.IsImportedAggregate(type))

        internal func ValidateDataConstructor(
            type StructSymbol,
            diagnostics DiagnosticBag,
            syntax SyntaxNode?,
            currentFunction FunctionSymbol?,
            canAccessInternal bool,
            checkAccessibility bool = true,
            suppliedPrimaryInputs IEnumerable[string]? = nil
        ) bool {
            if !type.UsesConstructorOwnedDataConstruction && !UsesPrimaryConstructor(type) {
                return true
            }
            var valid = true
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var imported) {
                let constructor = type.GetDataConstructionConstructor()
                valid = if constructor != nil {
                    !checkAccessibility ||
                        constructor.IsPublic ||
                        (canAccessInternal && (constructor.IsAssembly || constructor.IsFamilyOrAssembly))
                } else {
                    !ImportedAssemblySemantics.TryGetTypeSemantics(imported, out _) &&
                        !type.HasDataConstructionPrimary &&
                        !ClrTypeUtilities
                            .SafeGetConstructors(
                                imported,
                                System.Reflection.BindingFlags.Instance |
                                    System.Reflection.BindingFlags.Public |
                                    System.Reflection.BindingFlags.NonPublic
                            )
                            .Any((candidate System.Reflection.ConstructorInfo) -> candidate.GetParameters().Length == 0)
                }
            } else if !UsesPrimaryConstructor(type) {
                let constructor = type.EffectiveExplicitConstructors.FirstOrDefault(
                    (candidate ConstructorSymbol) -> candidate.Parameters.IsEmpty
                )
                valid = !checkAccessibility ||
                    constructor == nil ||
                    AccessibilityChecker.IsAccessible(constructor.Function.Accessibility, type, currentFunction)
            }
            if valid &&
                UsesPrimaryConstructor(type) &&
                (suppliedPrimaryInputs != nil || syntax is StructLiteralExpressionSyntax) {
                let suppliedNames = suppliedPrimaryInputs ??
                    (
                        cast[StructLiteralExpressionSyntax](syntax)
                            .Initializers
                            .Where(
                                (initializer FieldInitializerSyntax) ->
                                initializer.Value is not CollectionInitializerExpressionSyntax{Target: nil}
                            )
                            .Select((initializer FieldInitializerSyntax) -> initializer.FieldIdentifier.ValueText)
                    )
                for parameter in type.PrimaryConstructorParameters {
                    if suppliedNames.Contains(parameter.Name) {
                        continue
                    }
                    let zero = MagicCollectionZeroValue.TrySynthesizePrimaryArgument(
                        syntax,
                        type,
                        parameter,
                        out var missingDeclarationShape
                    )
                    if missingDeclarationShape ||
                        parameter.Type.ReferenceNullability == ReferenceNullabilityKind.NotNull &&
                            ConversionMetadataHelpers.IsAnyArrayType(parameter.Type) &&
                            zero == nil {
                        valid = false
                        break
                    }
                }
            }
            if !valid {
                let location = if syntax is StructLiteralExpressionSyntax literal {
                    literal.TypeIdentifier.Location
                } else {
                    syntax?.Location ?? default(TextLocation)
                }
                diagnostics.ReportNoApplicableOverload(location, type.Name)
            }
            return valid
        }

        internal func PreparePrimaryArguments(
            syntax SyntaxNode?,
            type StructSymbol,
            initializers ImmutableArray[BoundFieldInitializer]
        ) ImmutableArray[BoundFieldInitializer] {
            var builder ImmutableArray[BoundFieldInitializer].Builder? = nil
            for parameter in type.PrimaryConstructorParameters {
                let member = Invariant.Required(
                    GetPrimaryMember(type, parameter.Name),
                    "a primary argument has an own field or property",
                    expression: "GetPrimaryMember(type, parameter.Name)"
                )
                if initializers.Any(
                    (initializer BoundFieldInitializer) -> initializer.Field == member || initializer.Property == member
                ) {
                    continue
                }
                // Defaults are children of the bound literal, so rewriting and
                // slot planning see exactly the nodes that emission will consume.
                let zero = MagicCollectionZeroValue.TrySynthesizePrimaryArgument(
                    syntax,
                    type,
                    parameter,
                    out var missingDeclarationShape
                )
                let value = if missingDeclarationShape {
                    BoundErrorExpression(syntax)
                } else {
                    zero ?? BoundDefaultExpression(syntax, parameter.Type)
                }
                builder ??= initializers.ToBuilder()
                builder.Add(
                    if member is FieldSymbol field {
                        BoundFieldInitializer(field, value)
                    } else {
                        BoundFieldInitializer(
                            Invariant.Required(
                                member as PropertySymbol,
                                "a primary member is a field or property",
                                expression: "member as PropertySymbol"
                            ),
                            value
                        )
                    }
                )
            }
            return builder?.ToImmutable() ?? initializers
        }

        internal func GetPrimaryMember(type StructSymbol, name string) Symbol? {
            for parameter in type.PrimaryConstructorParameters {
                if parameter.Name == name {
                    let found = TypeMemberModel.LookupMember(
                        type,
                        name,
                        MemberQuery(
                            includeInstance: true,
                            includeStatic: false,
                            includeInherited: type.IsData && type.IsClass,
                            MemberKinds.Property | MemberKinds.Field
                        )
                    )
                    if found != nil {
                        return found
                    }
                    if type.IsData &&
                        type.IsClass &&
                        TypeMemberModel.TryGetInheritedDataPositionalProperty(
                            type,
                            parameter,
                            out var inheritedProperty,
                            out _
                        ) {
                        return inheritedProperty
                    }
                    return nil
                }
            }
            return nil
        }

        internal func IsStagedConstruction(block BoundBlockExpression) bool {
            if block.Statements.IsDefaultOrEmpty || !(block.Expression is BoundStructLiteralExpression) {
                return false
            }
            for statement in block.Statements {
                if !(statement is BoundVariableDeclaration && statement.Initializer != nil) {
                    return false
                }
            }
            return true
        }
    }
}
