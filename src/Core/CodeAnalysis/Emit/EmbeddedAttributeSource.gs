// <copyright file="EmbeddedAttributeSource.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable
import System.Linq
import System.Reflection.Metadata
import System.Runtime.CompilerServices
import System.Text

/// Issue #4922: the compiler-embedded copies of `NullableAttribute` and
/// `NullableContextAttribute`.
///
/// A target framework that publishes neither attribute (netstandard2.0, .NET
/// Framework) can only carry nullability metadata if the emitted assembly
/// declares the two attribute types itself, as csc does: `internal` (and, being closed classes, CLR-sealed)
/// types in `System.Runtime.CompilerServices`, marked with
/// `Microsoft.CodeAnalysis.EmbeddedAttribute` and
/// `CompilerGenerated`. Binding the metadata to a type in the
/// assembly keeps it loadable on every runtime, where a reference to the host's
/// `System.Private.CoreLib` (issue #4921) is not.
///
/// The copies are produced as ordinary G# source in a synthetic syntax tree
/// that joins the binding of the compilation, so they flow through the normal
/// declaration, member-row planning and emission pipeline. (cref:WellKnownReferences) then
/// binds the nullability stamps to the declared constructors, exactly as it
/// would to a copy the user wrote. Nothing is added when the target publishes
/// the attribute, when the source already declares it, or when the target
/// is not a downlevel framework.
internal shared class EmbeddedAttributeSource {
    /// The pseudo file-name prefix of the synthetic trees.
    internal const FileName string = "<gsc-embedded-attributes"

    // Compiler-owned provenance: only trees this class created are in the table, whatever
    // file name a caller gives its own SourceText (the name is a label, not an identity).
    private let SyntheticTrees ConditionalWeakTable[SyntaxTree, SyntaxTree] = ConditionalWeakTable[
        SyntaxTree,
        SyntaxTree
    ]()

    private const CompilerServicesPackage string = "System.Runtime.CompilerServices"
    private const MarkerPackage string = "Microsoft.CodeAnalysis"
    private const MarkerName string = "EmbeddedAttribute"
    private const NullableName string = "NullableAttribute"
    private const NullableContextName string = "NullableContextAttribute"
    private const IsReadOnlyName string = "IsReadOnlyAttribute"
    private const IsExternalInitName string = "IsExternalInit"
    private const NullableFullName string = "System.Runtime.CompilerServices.NullableAttribute"
    private const NullableContextFullName string = "System.Runtime.CompilerServices.NullableContextAttribute"
    private const IsReadOnlyFullName string = "System.Runtime.CompilerServices.IsReadOnlyAttribute"
    private const IsExternalInitFullName string = "System.Runtime.CompilerServices.IsExternalInit"

    /// Returns whether [`tree`](paramref) is the synthetic tree.
    /// @param tree The tree to test.
    /// @returns `true` for the compiler-embedded attribute tree.
    func IsSyntheticTree(tree SyntaxTree?) bool -> tree != nil && SyntheticTrees.TryGetValue(tree, out var _provenance)

    /// Returns whether [`fullName`](paramref) names one of the embeddable attributes.
    /// @param fullName A package-qualified type name.
    /// @returns `true` for `NullableAttribute`, `NullableContextAttribute`, or `IsReadOnlyAttribute` in `System.Runtime.CompilerServices`.
    func IsEmbeddableAttributeName(fullName string) bool -> fullName == NullableFullName ||
        fullName == NullableContextFullName ||
        fullName == IsReadOnlyFullName

    /// Returns the trees to bind: [`trees`](paramref), plus the synthetic tree when
    /// the target needs embedded copies.
    /// @param trees The user's syntax trees.
    /// @param references The compilation's references, or `null`.
    /// @returns The input, or the input followed by the synthetic tree.
    func AddEmbeddedAttributes(
        trees ImmutableArray[SyntaxTree],
        references ReferenceResolver?,
        consumerAssemblyName string? = nil,
        hasExplicitConsumerAssemblyName bool = false,
        activeCode ConditionalCompilationMap? = nil
    ) ImmutableArray[SyntaxTree] {
        if references == nil || trees.IsDefaultOrEmpty || !references.TargetsDownlevelFramework() {
            return trees
        }
        let effectiveConsumer = if hasExplicitConsumerAssemblyName {
            consumerAssemblyName
        } else {
            consumerAssemblyName ?? references.CurrentAssemblyName
        }
        let needNullable = !references.TryResolvePublishedEmbeddableAttribute(
            NullableFullName,
            effectiveConsumer,
            out var publishedNullable
        ) &&
            !DeclaresType(trees, CompilerServicesPackage, NullableName, activeCode)
        let needContext = !references.TryResolvePublishedEmbeddableAttribute(
            NullableContextFullName,
            effectiveConsumer,
            out var publishedContext
        ) &&
            !DeclaresType(trees, CompilerServicesPackage, NullableContextName, activeCode)
        let needReadOnly = !references.TryResolvePublishedEmbeddableAttribute(
            IsReadOnlyFullName,
            effectiveConsumer,
            out var _publishedReadOnly
        ) &&
            !DeclaresType(trees, CompilerServicesPackage, IsReadOnlyName, activeCode) &&
            MayNeedIsReadOnlyAttribute(trees)
        let needExternalInit = !references.TryResolvePublishedEmbeddableAttribute(
            IsExternalInitFullName,
            effectiveConsumer,
            out var _publishedExternalInit
        ) &&
            !DeclaresType(trees, CompilerServicesPackage, IsExternalInitName, activeCode) &&
            MayNeedIsExternalInit(trees)
        if !needNullable && !needContext && !needReadOnly && !needExternalInit {
            return trees
        }
        // One tree per package: a source file declares a single `package`. The marker is
        // synthesized unless the project already declares it, which the copies then reuse.
        var result = trees
        if !DeclaresType(trees, MarkerPackage, MarkerName, activeCode) {
            result = result.Add(CreateSyntheticTree(BuildMarkerSource(), "-marker>"))
        }
        return result.Add(
            CreateSyntheticTree(BuildSource(needNullable, needContext, needReadOnly, needExternalInit), "-nullable>")
        )
    }

    /// The single decision point for "is this source declaration the framework's type": a
    /// top-level, non-generic type whose package-qualified name is exactly
    /// [`fullName`](paramref). A nested type or a generic type of the same name is a
    /// different metadata type that consumers do not recognize. The syntax-level check used
    /// before binding (`DeclaresType`) applies the same rule to declarations.
    /// @param declared A bound source class or struct.
    /// @param fullName The framework type's fully-qualified name.
    /// @returns `true` when the type is that framework type.
    func IsFrameworkTypeDeclaration(declared StructSymbol, fullName string) bool -> declared.ContainingType == nil &&
        declared.TypeParameters.IsDefaultOrEmpty &&
        declared.PackageName +
        "." +
        declared.Name == fullName

    /// The single decision point for "is this source declaration the framework's attribute
    /// type": a top-level, non-generic class whose package-qualified name is exactly
    /// [`fullName`](paramref). A nested type or a generic type of the same name is a
    /// different metadata type that consumers do not recognize. The syntax-level check used
    /// before binding (`DeclaresType`) applies the same rule to declarations.
    /// @param declared A bound source class.
    /// @param fullName The framework attribute's fully-qualified name.
    /// @returns `true` when the class is that attribute type.
    func IsFrameworkAttributeDeclaration(declared StructSymbol, fullName string) bool -> declared.IsClass &&
        IsFrameworkTypeDeclaration(declared, fullName)

    /// Finds the constructor of a source-declared framework attribute (the injected copy or
    /// a project polyfill) that takes one `byte` (or one `byte[]`), whether it is declared
    /// as an explicit `init` or as the class's primary constructor.
    /// @param structs The bound program's classes and structs.
    /// @param cache The token cache holding the planned constructor MethodDefs.
    /// @param fullName The framework attribute's fully-qualified name.
    /// @param isArrayCtor `true` to select the `(byte[])` constructor.
    /// @returns The MethodDef handle, or `default` when no usable constructor is declared.
    func FindSourceConstructor(
        structs ImmutableArray[StructSymbol],
        cache MetadataTokenCache,
        fullName string,
        isArrayCtor bool
    ) EntityHandle {
        for declared in structs {
            // Custom-attribute rows must name an attribute class: a same-named class that does
            // not derive from System.Attribute is the project's own problem and is not bound.
            if !IsFrameworkAttributeDeclaration(declared, fullName) || !declared.DerivesFromSystemAttribute() {
                continue
            }
            if !declared.ExplicitConstructors.IsDefaultOrEmpty {
                for ctor in declared.ExplicitConstructors {
                    if IsByteConstructor(ctor.Parameters, isArrayCtor) && cache.ExplicitCtorHandles.TryGetValue(
                        ctor,
                        out var explicitHandle
                    ) {
                        return explicitHandle
                    }
                }
            } else if declared.HasPrimaryConstructor &&
                IsByteConstructor(declared.PrimaryConstructorParameters, isArrayCtor) &&
                cache.ClassPrimaryCtorHandles.TryGetValue(declared, out var primaryHandle) {
                return primaryHandle
            }
        }
        return default(EntityHandle)
    }

    /// Finds the parameterless constructor of a source-declared framework attribute (the
    /// injected copy or a project polyfill), whether it is the default constructor or an
    /// explicit `init()`.
    /// @param structs The bound program's classes and structs.
    /// @param cache The token cache holding the planned constructor MethodDefs.
    /// @param fullName The framework attribute's fully-qualified name.
    /// @returns The MethodDef handle, or `default` when no usable constructor is declared.
    func FindSourceParameterlessConstructor(
        structs ImmutableArray[StructSymbol],
        cache MetadataTokenCache,
        fullName string
    ) EntityHandle {
        for declared in structs {
            if !IsFrameworkAttributeDeclaration(declared, fullName) || !declared.DerivesFromSystemAttribute() {
                continue
            }
            if !declared.ExplicitConstructors.IsDefaultOrEmpty {
                for ctor in declared.ExplicitConstructors {
                    if ctor.Parameters.IsDefaultOrEmpty && cache.ExplicitCtorHandles.TryGetValue(
                        ctor,
                        out var explicitHandle
                    ) {
                        return explicitHandle
                    }
                }
            } else if !declared.HasPrimaryConstructor && !declared.IsSharedClass && cache.ClassCtorHandles.TryGetValue(
                declared,
                out var defaultHandle
            ) {
                return defaultHandle
            }
        }
        return default(EntityHandle)
    }

    /// Finds the TypeDef of a source-declared framework type (the injected copy or a
    /// project polyfill).
    /// @param structs The bound program's classes and structs.
    /// @param cache The token cache holding the planned TypeDefs.
    /// @param fullName The framework type's fully-qualified name.
    /// @param requireAttributeBase Whether the type must derive from `System.Attribute`.
    /// @returns The TypeDef handle, or `default` when no usable type is declared.
    func FindSourceType(
        structs ImmutableArray[StructSymbol],
        cache MetadataTokenCache,
        fullName string,
        requireAttributeBase bool
    ) EntityHandle {
        for declared in structs {
            if !IsFrameworkTypeDeclaration(declared, fullName) {
                continue
            }
            if requireAttributeBase && (!declared.IsClass || !declared.DerivesFromSystemAttribute()) {
                continue
            }
            if cache.StructTypeDefs.TryGetValue(declared, out var handle) {
                return handle
            }
        }
        return default(EntityHandle)
    }

    private func IsByteConstructor(parameters ImmutableArray[ParameterSymbol], isArrayCtor bool) bool {
        // By-reference constructors (`ref`/`in`/`out`) are different overloads.
        if parameters.Length != 1 || parameters[0].RefKind != RefKind.None {
            return false
        }
        let parameterType = parameters[0].Type
        if !isArrayCtor {
            return parameterType == TypeSymbol.UInt8
        }
        // `[]uint8` binds to a slice type; accept a CLR array form as well.
        let sliceType = parameterType as SliceTypeSymbol
        if sliceType != nil {
            return sliceType.ElementType == TypeSymbol.UInt8
        }
        let arrayType = parameterType as ArrayTypeSymbol
        return arrayType != nil && arrayType.ElementType == TypeSymbol.UInt8
    }

    /// Returns whether [`type`](paramref) is a source-declared nullability attribute
    /// (the compiler's embedded copy or a polyfill of it). Like csc, explicit application of
    /// these is not allowed: they are written by the compiler only, and a user-written
    /// `@NullableContextAttribute(2)` would override the compiler's own stamp.
    /// @param type The resolved attribute type.
    /// @returns `true` for a source class that is `NullableAttribute` or `NullableContextAttribute`.
    func IsSourceNullabilityAttribute(type TypeSymbol) bool {
        let declared = type as StructSymbol
        return declared != nil &&
            (
                IsFrameworkAttributeDeclaration(declared, NullableFullName) ||
                    IsFrameworkAttributeDeclaration(declared, NullableContextFullName)
            )
    }

    private func CreateSyntheticTree(text string, suffix string) SyntaxTree {
        let tree = SyntaxTree.Parse(SourceText.From(text, FileName + suffix))
        SyntheticTrees.Add(tree, tree)
        return tree
    }

    // Matches the package-qualified, non-generic top-level declaration only: a homonym in
    // another package (or a generic one) is a different type and must not suppress embedding.
    private func DeclaresType(
        trees ImmutableArray[SyntaxTree],
        packageName string,
        name string,
        activeCode ConditionalCompilationMap?
    ) bool {
        for tree in trees {
            let package_ = tree.Root.Members.OfType[PackageSyntax]().FirstOrDefault()
            if package_ == nil || string.Join(
                ".",
                package_.Identifiers.Select((t SyntaxToken) -> t.ValueText)
            ) != packageName {
                continue
            }
            for member in tree.Root.Members {
                let declaration = member as StructDeclarationSyntax
                if declaration != nil && activeCode?.IsActive(declaration) != false &&
                    declaration.Identifier.ValueText == name &&
                    declaration.TypeParameterList == nil {
                    return true
                }
            }
        }
        return false
    }

    // csc declares the marker in Microsoft.CodeAnalysis, the two attributes in
    // System.Runtime.CompilerServices.
    private func BuildMarkerSource() string -> `package Microsoft.CodeAnalysis

@System.Runtime.CompilerServices.CompilerGenerated
internal class EmbeddedAttribute : System.Attribute {
}
`

    private func BuildSource(needNullable bool, needContext bool, needReadOnly bool, needExternalInit bool) string {
        let source = StringBuilder()
        source.Append(`package System.Runtime.CompilerServices

`)
        if needNullable {
            source.Append(`
@System.Runtime.CompilerServices.CompilerGenerated
@Microsoft.CodeAnalysis.EmbeddedAttribute
@System.AttributeUsage(System.AttributeTargets.Class | System.AttributeTargets.Struct | System.AttributeTargets.Method | System.AttributeTargets.Event | System.AttributeTargets.Property | System.AttributeTargets.Field | System.AttributeTargets.Parameter | System.AttributeTargets.ReturnValue | System.AttributeTargets.GenericParameter, AllowMultiple = false, Inherited = false)
internal class NullableAttribute : System.Attribute {
    public let NullableFlags []uint8

    init(flag uint8) {
        this.NullableFlags = []uint8{flag}
    }

    init(flags []uint8) {
        this.NullableFlags = flags
    }
}
`)
        }
        if needContext {
            source.Append(`
@System.Runtime.CompilerServices.CompilerGenerated
@Microsoft.CodeAnalysis.EmbeddedAttribute
@System.AttributeUsage(System.AttributeTargets.Class | System.AttributeTargets.Struct | System.AttributeTargets.Method | System.AttributeTargets.Interface | System.AttributeTargets.Delegate, AllowMultiple = false, Inherited = false)
internal class NullableContextAttribute : System.Attribute {
    public let Flag uint8

    init(flag uint8) {
        this.Flag = flag
    }
}
`)
        }
        if needReadOnly {
            source.Append(`
@System.Runtime.CompilerServices.CompilerGenerated
@Microsoft.CodeAnalysis.EmbeddedAttribute
internal class IsReadOnlyAttribute : System.Attribute {
}
`)
        }
        if needExternalInit {
            source.Append(`
@System.Runtime.CompilerServices.CompilerGenerated
@Microsoft.CodeAnalysis.EmbeddedAttribute
internal shared class IsExternalInit {
}
`)
        }
        return source.ToString()
    }

    private func MayNeedIsReadOnlyAttribute(trees ImmutableArray[SyntaxTree]) bool {
        for tree in trees {
            for node in tree.Root.DescendantNodesAndSelf() {
                switch node {
                    case structDecl is StructDeclarationSyntax when structDecl.IsInline || structDecl.HasBaseType {
                        return true
                    }
                    case param is ParameterSyntax when param.RefKindModifier?.ValueText == "in" {
                        return true
                    }
                    case fn is FunctionDeclarationSyntax when fn.ReturnReadOnlyModifier != nil {
                        return true
                    }
                    case fnLit is FunctionLiteralExpressionSyntax when fnLit.ReturnReadOnlyModifier != nil {
                        return true
                    }
                    case prop is PropertyDeclarationSyntax when prop.ReturnReadOnlyModifier != nil {
                        return true
                    }
                    case typeClause is TypeClauseSyntax when typeClause.ReadOnlyManagedModifier != nil ||
                        typeClause.FunctionParameterRefKindTokens.Any(
                            (token SyntaxToken?) -> token?.ValueText == "in"
                        ) {
                        return true
                    }
                    case iface is InterfaceDeclarationSyntax when iface.IsProtocol {
                        return true
                    }
                }
            }
        }
        return false
    }

    private func MayNeedIsExternalInit(trees ImmutableArray[SyntaxTree]) bool {
        for tree in trees {
            for node in tree.Root.DescendantNodesAndSelf() {
                switch node {
                    case structDecl is StructDeclarationSyntax when structDecl.IsData || structDecl.HasBaseType {
                        return true
                    }
                    case accessor is PropertyAccessorSyntax when accessor.IsInit {
                        return true
                    }
                    case iface is InterfaceDeclarationSyntax when iface.IsProtocol {
                        return true
                    }
                }
            }
        }
        return false
    }
}
