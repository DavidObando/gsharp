// <copyright file="ImportedSymbolQueries.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335

/// Classifies the kind of an imported member for consumer queries (ADR-0209 PR 6b).
enum ImportedMemberKind {
    None,
    Method,
    Property,
    Field,
    Event
}

/// Handle-backed or legacy metadata identity for an imported type definition (ADR-0209 PR 6b).
class ImportedTypeMetadata {
    internal init(assemblyPath string?, simpleName string, metadataFullName string, metadataToken int32) {
        AssemblyPath = assemblyPath
        SimpleName = simpleName
        MetadataFullName = metadataFullName
        MetadataToken = metadataToken
    }

    /// Gets the path to the declaring assembly on disk, or `null`.
    prop AssemblyPath string? {
        get;
    }

    /// Gets the metadata simple name (including generic arity suffix when generic).
    prop SimpleName string {
        get;
    }

    /// Gets the full metadata type name (`Namespace.Outer+Inner`N`).
    prop MetadataFullName string {
        get;
    }

    /// Gets the `0x02xxxxxx` type definition metadata token.
    prop MetadataToken int32 {
        get;
    }
}

/// Handle-backed or legacy metadata identity for an imported member definition (ADR-0209 PR 6b).
class ImportedMemberMetadata {
    internal init(
        kind ImportedMemberKind,
        name string,
        declaringType ImportedTypeMetadata?,
        metadataToken int32,
        accessorMetadataToken int32?,
        parameterCount int32
    ) {
        Kind = kind
        Name = name
        DeclaringType = declaringType
        MetadataToken = metadataToken
        AccessorMetadataToken = accessorMetadataToken
        ParameterCount = parameterCount
    }

    /// Gets the member kind.
    prop Kind ImportedMemberKind {
        get;
    }

    /// Gets the member metadata name.
    prop Name string {
        get;
    }

    /// Gets the declaring type metadata, or `null`.
    prop DeclaringType ImportedTypeMetadata? {
        get;
    }

    /// Gets the member definition metadata token.
    prop MetadataToken int32 {
        get;
    }

    /// Gets the primary accessor method token (`0x06xxxxxx`) for a property or event, or `null`.
    prop AccessorMetadataToken int32? {
        get;
    }

    /// Gets the parameter count (or indexer parameter count for a property).
    prop ParameterCount int32 {
        get;
    }
}

/// Shared symbol-level queries over imported types and members for consumers such as
/// `GSharp.LanguageServer` and `GSharp.GeneratorHost` (ADR-0209 PR 6b).
/// @remarks Answers directly from handle-backed metadata symbols when available and adapts
/// legacy reflection-backed symbols inside `GSharp.Core`, so consumers never read `.ClrType`
/// or `System.Reflection` members.
shared class ImportedSymbolQueries {
    private let BuiltInCSharpKeywords Dictionary[TypeSymbol, string] = Dictionary[TypeSymbol, string](
        ReferenceEqualityComparer.Instance
    ){
        [TypeSymbol.Bool] = "bool",
        [TypeSymbol.UInt8] = "byte",
        [TypeSymbol.Int8] = "sbyte",
        [TypeSymbol.Int16] = "short",
        [TypeSymbol.UInt16] = "ushort",
        [TypeSymbol.Int32] = "int",
        [TypeSymbol.UInt32] = "uint",
        [TypeSymbol.Int64] = "long",
        [TypeSymbol.UInt64] = "ulong",
        [TypeSymbol.Float32] = "float",
        [TypeSymbol.Float64] = "double",
        [TypeSymbol.Decimal] = "decimal",
        [TypeSymbol.Char] = "char",
        [TypeSymbol.String] = "string",
        [TypeSymbol.Object] = "object",
        [TypeSymbol.NInt] = "nint",
        [TypeSymbol.NUInt] = "nuint",
        [TypeSymbol.Void] = "void"
    }

    private let CoreLibCSharpKeywords Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal){
        ["System.Boolean"] = "bool",
        ["System.Byte"] = "byte",
        ["System.SByte"] = "sbyte",
        ["System.Int16"] = "short",
        ["System.UInt16"] = "ushort",
        ["System.Int32"] = "int",
        ["System.UInt32"] = "uint",
        ["System.Int64"] = "long",
        ["System.UInt64"] = "ulong",
        ["System.Single"] = "float",
        ["System.Double"] = "double",
        ["System.Decimal"] = "decimal",
        ["System.Char"] = "char",
        ["System.String"] = "string",
        ["System.Object"] = "object",
        ["System.IntPtr"] = "nint",
        ["System.UIntPtr"] = "nuint",
        ["System.Void"] = "void"
    }

    /// Tells whether [`symbol`](paramref) represents an imported type.
    /// @param symbol The symbol to inspect.
    /// @returns `true` when [`symbol`](paramref) is an imported type symbol.
    func IsImportedType(symbol Symbol?) bool -> switch symbol {
        case MetadataTypeSymbol _: true
        case ConstructedMetadataTypeSymbol _: true
        case modified is MetadataModifiedTypeSymbol: IsImportedType(modified.Unmodified)
        case ImportedTypeSymbol _: true
        case ImportedClassSymbol _: true
        case s is StructSymbol: s.ClrType != nil
        case i is InterfaceSymbol: i.ClrType != nil
        case e is EnumSymbol: e.ClrType != nil
        default: false
    }

    /// Tells whether [`type`](paramref) is a source-declared aggregate (not an imported CLR aggregate).
    internal func IsSourceAggregate(type TypeSymbol?) bool -> switch type {
        case s is StructSymbol: s.ClrType == nil
        case i is InterfaceSymbol: i.ClrType == nil
        case e is EnumSymbol: e.ClrType == nil
        default: false
    }

    /// Tells whether [`symbol`](paramref) represents an imported CLR member symbol.
    /// @remarks Imported record methods arrive as (cref:FunctionSymbol) and are excluded here so
    /// semantic lookup retains their exact bound overload; use (cref:TryGetMemberMetadata) for
    /// cross-assembly navigation metadata on any imported member including record methods.
    /// @param symbol The symbol to inspect.
    /// @returns `true` when [`symbol`](paramref) is an imported member symbol.
    func IsImportedMember(symbol Symbol?) bool -> switch symbol {
        case MetadataMethodSymbol _: true
        case ConstructedMetadataMethodSymbol _: true
        case MetadataPropertySymbol _: true
        case MetadataFieldSymbol _: true
        case MetadataEventSymbol _: true
        case ImportedFunctionSymbol _: true
        case property is PropertySymbol: property.MetadataMember != nil || property.ImportedMember != nil
        case field is FieldSymbol: field.MetadataMember != nil || field.ImportedMember != nil
        case clrEvent is EventSymbol: clrEvent.MetadataMember != nil || clrEvent.ImportedMember != nil
        default: false
    }

    /// Tells whether [`symbol`](paramref) is an imported method symbol (handle-backed or legacy).
    /// @param symbol The symbol to inspect.
    /// @returns `true` when [`symbol`](paramref) is an imported method symbol.
    func IsImportedMethod(symbol Symbol?) bool -> symbol is MetadataMethodSymbol or
        ConstructedMetadataMethodSymbol or
        ImportedFunctionSymbol

    /// Gets the nullability-applied return type of an imported method symbol, or `null` when
    /// [`symbol`](paramref) is not an imported method.
    /// @param symbol The symbol to inspect.
    /// @returns The return type symbol, or `null`.
    func GetImportedMethodReturnType(symbol Symbol?) TypeSymbol? -> switch symbol {
        case constructed is ConstructedMetadataMethodSymbol: constructed.ReturnType
        case method is MetadataMethodSymbol: MetadataNullability.ApplyMethodReturnType(method)
        case function is ImportedFunctionSymbol: function.Type
        default: default(TypeSymbol?)
    }

    /// Tells whether [`symbol`](paramref) is a static imported method.
    /// @param symbol The symbol to inspect.
    /// @returns `true` for a static imported method.
    func IsStaticImportedMethod(symbol Symbol?) bool -> switch symbol {
        case constructed is ConstructedMetadataMethodSymbol: (constructed.Definition.Flags & MethodAttributes.Static) !=
        0
        case method is MetadataMethodSymbol: (method.Flags & MethodAttributes.Static) != 0
        case function is ImportedFunctionSymbol: function.Method.IsStatic
        default: false
    }

    /// Tells whether [`symbol`](paramref) is an extension method (source or imported).
    /// @param symbol The symbol to inspect.
    /// @returns `true` for a source or imported extension method.
    func IsExtensionMember(symbol Symbol?) bool -> switch symbol {
        case constructed is ConstructedMetadataMethodSymbol: (constructed.Definition.Flags & MethodAttributes.Static) !=
        0 && constructed.Definition.IsExtension
        case method is MetadataMethodSymbol: (method.Flags & MethodAttributes.Static) != 0 && method.IsExtension
        case function is ImportedFunctionSymbol: HasExtensionAttribute(function.Method)
        case function is FunctionSymbol: function.IsExtension
        default: false
    }

    /// Tells whether [`member`](paramref) is an extension appended for [`receiver`](paramref)
    /// rather than a static method of the receiver's own declaring type.
    /// @param member The member symbol.
    /// @param receiver The receiver type.
    /// @returns `true` when [`member`](paramref) is called as an extension on [`receiver`](paramref).
    func IsReceiverExtension(member Symbol?, receiver TypeSymbol) bool {
        if member == nil || !IsExtensionMember(member) {
            return false
        }
        if member is MetadataMethodSymbol or ConstructedMetadataMethodSymbol or ImportedFunctionSymbol {
            let unwrapped = UnwrapTopLevelNullability(receiver)
            let ownerFullName = GetMemberDeclaringTypeFullName(member)
            let receiverFullName = GetTypeMetadataFullName(unwrapped)
            return string.IsNullOrEmpty(ownerFullName) ||
                string.IsNullOrEmpty(receiverFullName) ||
                !string.Equals(ownerFullName, receiverFullName, StringComparison.Ordinal)
        }
        return true
    }

    /// Compares two imported method symbols for the same metadata method definition on the same declaring type.
    /// @param left The first symbol.
    /// @param right The second symbol.
    /// @returns `true` when both symbols denote the same imported method definition.
    func SameImportedMethod(left Symbol?, right Symbol?) bool {
        if object.ReferenceEquals(left, right) {
            return left != nil
        }
        let leftMethodDef MetadataMethodSymbol? = switch left {
            case m is MetadataMethodSymbol: m
            case cm is ConstructedMetadataMethodSymbol: cm.Definition
            default: default(MetadataMethodSymbol?)
        }
        let rightMethodDef MetadataMethodSymbol? = switch right {
            case m is MetadataMethodSymbol: m
            case cm is ConstructedMetadataMethodSymbol: cm.Definition
            default: default(MetadataMethodSymbol?)
        }
        if leftMethodDef != nil && rightMethodDef != nil {
            return object.ReferenceEquals(leftMethodDef.Owner, rightMethodDef.Owner) &&
                leftMethodDef.Handle == rightMethodDef.Handle
        }
        if left is ImportedFunctionSymbol leftImp && right is ImportedFunctionSymbol rightImp {
            return leftImp.Method.MetadataToken == rightImp.Method.MetadataToken &&
                leftImp.Method.Module == rightImp.Method.Module &&
                leftImp.Method.DeclaringType == rightImp.Method.DeclaringType
        }
        if TryGetMemberMetadata(left, out var leftInfo) &&
            TryGetMemberMetadata(right, out var rightInfo) &&
            TryGetDeclaringModuleVersionId(left, out var leftMvid) &&
            TryGetDeclaringModuleVersionId(right, out var rightMvid) {
            return leftInfo.Kind == ImportedMemberKind.Method &&
                rightInfo.Kind == ImportedMemberKind.Method &&
                leftMvid == rightMvid &&
                leftInfo.MetadataToken == rightInfo.MetadataToken &&
                string.Equals(
                    leftInfo.DeclaringType?.MetadataFullName,
                    rightInfo.DeclaringType?.MetadataFullName,
                    StringComparison.Ordinal
                )
        }
        return false
    }

    private func TryGetDeclaringModuleVersionId(symbol Symbol?, out mvid Guid) bool {
        mvid = Guid.Empty
        switch symbol {
            case constructed is ConstructedMetadataMethodSymbol {
                return TryGetDeclaringModuleVersionId(constructed.Definition, out mvid)
            }
            case method is MetadataMethodSymbol {
                let reader = method.Owner.Module.Reader
                mvid = reader.GetGuid(reader.GetModuleDefinition().Mvid)
                return mvid != Guid.Empty
            }
            case function is ImportedFunctionSymbol {
                return TryGetClrModuleVersionId(function.Method, out mvid)
            }
            case function is FunctionSymbol {
                if function.MetadataMember is {} metaMethod {
                    return TryGetDeclaringModuleVersionId(metaMethod, out mvid)
                }
                return TryGetClrModuleVersionId(function.ImportedMember, out mvid)
            }
            default {
                return false
            }
        }
    }

    private func TryGetClrModuleVersionId(member MemberInfo?, out mvid Guid) bool {
        mvid = Guid.Empty
        if member == nil {
            return false
        }
        try {
            mvid = member.Module.ModuleVersionId
            return mvid != Guid.Empty
        } catch (Exception) {
            mvid = Guid.Empty
            return false
        }
    }

    /// Tells whether [`type`](paramref) is an enum type (source or imported, handle-backed or legacy).
    internal func IsEnumType(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        let unwrapped = UnwrapTopLevelNullability(type)
        return switch unwrapped {
            case EnumSymbol _: true
            case metadataType is MetadataTypeSymbol: metadataType.Kinds.IsEnum
            case constructed is ConstructedMetadataTypeSymbol: constructed.Definition.Kinds.IsEnum
            case modified is MetadataModifiedTypeSymbol: IsEnumType(modified.Unmodified)
            default: unwrapped.ClrType.IsEnumSafe()
        }
    }

    /// Reports whether [`importedBase`](paramref) has exactly one accessible copy constructor taking
    /// a single parameter of its own type (used by `gsgen` data-class hierarchy projection).
    internal func HasAccessibleCopyConstructor(importedBase TypeSymbol?) bool {
        if importedBase == nil {
            return false
        }
        let unwrapped = MetadataMemberLookup.StripModifiers(UnwrapTopLevelNullability(importedBase))
        if object.ReferenceEquals(unwrapped, TypeSymbol.Object) {
            return false
        }
        let metadataTarget(
            Definition MetadataTypeSymbol,
            TypeArguments ImmutableArray[TypeSymbol]
        )? = switch unwrapped {
            case def is MetadataTypeSymbol: (def, ImmutableArray[TypeSymbol].Empty)
            case constructed is ConstructedMetadataTypeSymbol: (constructed.Definition, constructed.TypeArguments)
            default: default((MetadataTypeSymbol, ImmutableArray[TypeSymbol])?)
        }
        if metadataTarget is {} target {
            let def = target.Definition
            let set = def.Module.Set
            if set.IsWellKnown(def.Module, def.Handle, SpecialType.Object) {
                return false
            }
            let importContext = if set.IsConsumerIndependent(unwrapped) {
                default(CompilationImportContext?)
            } else {
                CompilationImportContext(set)
            }
            var matches = 0
            for ctor in def.Constructors {
                let access = ctor.Flags & MethodAttributes.MemberAccessMask
                if access != MethodAttributes.Public &&
                    access != MethodAttributes.Family &&
                    access != MethodAttributes.FamORAssem {
                    continue
                }
                let sig = if target.TypeArguments.IsEmpty {
                    ctor.Signature
                } else {
                    MetadataTypeSubstitution.SubstituteMethodSignature(
                        set,
                        ctor,
                        target.TypeArguments,
                        context: importContext
                    )
                }
                if sig.Parameters.Length == 1 &&
                    AreSameMetadataType(MetadataMemberLookup.StripModifiers(sig.Parameters[0].Type), unwrapped) {
                    matches++
                }
            }
            return matches == 1
        }
        if unwrapped.ClrType is not{} clrBase || ClrTypeUtilities.AreSame(clrBase, typeof(object)) {
            return false
        }
        var matches = 0
        for constructor in ClrTypeUtilities.SafeGetConstructors(
            clrBase,
            BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic
        ) {
            let parameters = constructor.GetParameters()
            if parameters.Length == 1 &&
                ClrTypeUtilities.AreSame(parameters[0].ParameterType, clrBase) &&
                (constructor.IsPublic || constructor.IsFamily || constructor.IsFamilyOrAssembly) {
                matches++
            }
        }
        return matches == 1
    }

    /// Maps a built-in (cref:TypeSymbol) to its C# keyword (`int`, `string`, `bool`, ...).
    internal func TryGetBuiltInCSharpKeyword(type TypeSymbol?, @NotNullWhen(true) out keyword string?) bool {
        if type == nil {
            keyword = nil
            return false
        }
        return BuiltInCSharpKeywords.TryGetValue(type, out keyword)
    }

    /// Spells an imported or metadata-backed type symbol into its C# stub form (`global::...` or
    /// primitive keyword) without exposing `.ClrType` to callers (ADR-0209 PR 6b).
    internal func TrySpellCSharpImportedType(
        type TypeSymbol,
        spellArgument(TypeSymbol) -> string,
        fallbackType string,
        recordAnonymous(string) -> string,
        @NotNullWhen(true) out spelled string?
    ) bool {
        spelled = nil
        switch type {
            case modified is MetadataModifiedTypeSymbol {
                return TrySpellCSharpImportedType(
                    modified.Unmodified,
                    spellArgument,
                    fallbackType,
                    recordAnonymous,
                    out spelled
                )
            }
            case metadataArray is MetadataArrayTypeSymbol {
                spelled = spellArgument(metadataArray.ElementType) + "[]"
                return true
            }
            case rectangular is RectangularArrayTypeSymbol {
                let rankSuffix = if rectangular.Rank > 1 { "[${String(',', rectangular.Rank - 1)}]" } else { "[]" }
                spelled = spellArgument(rectangular.ElementType) + rankSuffix
                return true
            }
            case metadataType is MetadataTypeSymbol {
                if metadataType.Module.IsCoreLibrary &&
                    CoreLibCSharpKeywords.TryGetValue(metadataType.FullName, out var keyword) {
                    spelled = keyword
                    return true
                }
                if string.IsNullOrEmpty(metadataType.FullName) {
                    spelled = if string.IsNullOrEmpty(metadataType.Name) {
                        recordAnonymous("<anonymous-metadata-type>")
                    } else {
                        metadataType.Name
                    }
                    return true
                }
                spelled = "global::" + StripGenericArity(metadataType.FullName)
                return true
            }
            case constructed is ConstructedMetadataTypeSymbol {
                spelled = FormatNestedCSharpGeneric(constructed.Definition, constructed.TypeArguments, spellArgument)
                return true
            }
            case imported is ImportedTypeSymbol {
                if !imported.TypeArguments.IsDefaultOrEmpty && imported.OpenDefinition is {} openDef {
                    spelled = FormatNestedLegacyCSharpGeneric(openDef, imported.TypeArguments, spellArgument)
                    return true
                }
                if imported.ClrType is {} importedClr {
                    spelled = SpellLegacyClrType(importedClr, fallbackType, recordAnonymous)
                    return true
                }
                return false
            }
        }
        if type.ClrType is {} legacyClr {
            spelled = SpellLegacyClrType(legacyClr, fallbackType, recordAnonymous)
            return true
        }
        return false
    }

    /// Extracts navigation metadata (assembly path, simple name, metadata full name, token) for an
    /// imported type symbol (handle-backed or legacy).
    /// @param symbol The type symbol to inspect.
    /// @param metadata The extracted metadata on success.
    /// @returns `true` when [`symbol`](paramref) carries imported type metadata.
    func TryGetTypeMetadata(symbol Symbol?, @NotNullWhen(true) out metadata ImportedTypeMetadata?) bool {
        metadata = nil
        switch symbol {
            case metadataType is MetadataTypeSymbol {
                metadata = ImportedTypeMetadata(
                    metadataType.Module.Path,
                    metadataType.Name,
                    metadataType.FullName,
                    MetadataTokens.GetToken(metadataType.Handle)
                )
                return true
            }
            case constructed is ConstructedMetadataTypeSymbol {
                return TryGetTypeMetadata(constructed.Definition, out metadata)
            }
            case modified is MetadataModifiedTypeSymbol {
                return TryGetTypeMetadata(modified.Unmodified, out metadata)
            }
            case importedClass is ImportedClassSymbol {
                return TryGetClrTypeMetadata(importedClass.ClassType, out metadata)
            }
            case importedType is ImportedTypeSymbol {
                return TryGetClrTypeMetadata(importedType.OpenDefinition ?? importedType.ClrType, out metadata)
            }
            case typeSym is TypeSymbol when typeSym.ClrType is {} clrType {
                return TryGetClrTypeMetadata(clrType, out metadata)
            }
            default {
                return false
            }
        }
    }

    /// Extracts navigation metadata for an imported member symbol (handle-backed or legacy).
    /// @param symbol The member symbol to inspect.
    /// @param metadata The extracted metadata on success.
    /// @returns `true` when [`symbol`](paramref) carries imported member metadata.
    func TryGetMemberMetadata(symbol Symbol?, @NotNullWhen(true) out metadata ImportedMemberMetadata?) bool {
        metadata = nil
        switch symbol {
            case constructed is ConstructedMetadataMethodSymbol {
                return TryGetMemberMetadata(constructed.Definition, out metadata)
            }
            case method is MetadataMethodSymbol {
                let _ = TryGetTypeMetadata(method.Owner, out var ownerMeta)
                metadata = ImportedMemberMetadata(
                    ImportedMemberKind.Method,
                    method.Name,
                    ownerMeta,
                    MetadataTokens.GetToken(method.Handle),
                    accessorMetadataToken: nil,
                    method.Signature.Parameters.Length
                )
                return true
            }
            case property is MetadataPropertySymbol {
                let _ = TryGetTypeMetadata(property.Owner, out var ownerMeta)
                let accessorToken int32? = if !property.Getter.IsNil {
                    MetadataTokens.GetToken(property.Getter)
                } else if !property.Setter.IsNil {
                    MetadataTokens.GetToken(property.Setter)
                } else {
                    nil
                }
                metadata = ImportedMemberMetadata(
                    ImportedMemberKind.Property,
                    property.Name,
                    ownerMeta,
                    MetadataTokens.GetToken(property.Handle),
                    accessorToken,
                    property.Signature.Parameters.Length
                )
                return true
            }
            case field is MetadataFieldSymbol {
                let _ = TryGetTypeMetadata(field.Owner, out var ownerMeta)
                metadata = ImportedMemberMetadata(
                    ImportedMemberKind.Field,
                    field.Name,
                    ownerMeta,
                    MetadataTokens.GetToken(field.Handle),
                    accessorMetadataToken: nil,
                    parameterCount: 0
                )
                return true
            }
            case ev is MetadataEventSymbol {
                let _ = TryGetTypeMetadata(ev.Owner, out var ownerMeta)
                let accessorToken int32? = if !ev.Adder.IsNil {
                    MetadataTokens.GetToken(ev.Adder)
                } else if !ev.Remover.IsNil {
                    MetadataTokens.GetToken(ev.Remover)
                } else {
                    nil
                }
                metadata = ImportedMemberMetadata(
                    ImportedMemberKind.Event,
                    ev.Name,
                    ownerMeta,
                    MetadataTokens.GetToken(ev.Handle),
                    accessorToken,
                    parameterCount: 0
                )
                return true
            }
            case function is ImportedFunctionSymbol {
                return TryGetClrMemberMetadata(function.Method, out metadata)
            }
            case function is FunctionSymbol {
                if function.MetadataMember is {} metaMethod {
                    return TryGetMemberMetadata(metaMethod, out metadata)
                }
                return TryGetClrMemberMetadata(function.ImportedMember, out metadata)
            }
            case property is PropertySymbol {
                if property.MetadataMember is {} metaProp {
                    return TryGetMemberMetadata(metaProp, out metadata)
                }
                return TryGetClrMemberMetadata(property.ImportedMember, out metadata)
            }
            case field is FieldSymbol {
                if field.MetadataMember is {} metaField {
                    return TryGetMemberMetadata(metaField, out metadata)
                }
                return TryGetClrMemberMetadata(field.ImportedMember, out metadata)
            }
            case clrEvent is EventSymbol {
                if clrEvent.MetadataMember is {} metaEvent {
                    return TryGetMemberMetadata(metaEvent, out metadata)
                }
                return TryGetClrMemberMetadata(clrEvent.ImportedMember, out metadata)
            }
            default {
                return false
            }
        }
    }

    private func TryGetClrTypeMetadata(type Type?, @NotNullWhen(true) out metadata ImportedTypeMetadata?) bool {
        metadata = nil
        if type == nil {
            return false
        }
        let definition = if type.IsGenericType && !type.IsGenericTypeDefinition {
            type.GetGenericTypeDefinition()
        } else {
            type
        }
        let assemblyPath string? = if ReferenceResolver.TryGetAssemblyPath(definition.Assembly, out var path) {
            path
        } else {
            nil
        }
        metadata = ImportedTypeMetadata(
            assemblyPath,
            definition.Name,
            definition.FullName ?? definition.Name,
            definition.MetadataToken
        )
        return true
    }

    private func TryGetClrMemberMetadata(
        member MemberInfo?,
        @NotNullWhen(true) out metadata ImportedMemberMetadata?
    ) bool {
        metadata = nil
        if member == nil {
            return false
        }
        var declaringMeta ImportedTypeMetadata? = nil
        let _ = TryGetClrTypeMetadata(member.DeclaringType, out declaringMeta)
        if declaringMeta == nil &&
            member.Module?.Assembly is {} moduleAsm &&
            ReferenceResolver.TryGetAssemblyPath(moduleAsm, out var modulePath) {
            declaringMeta = ImportedTypeMetadata(modulePath, string.Empty, string.Empty, 0)
        }
        switch member {
            case method is MethodInfo {
                metadata = ImportedMemberMetadata(
                    ImportedMemberKind.Method,
                    method.Name,
                    declaringMeta,
                    method.MetadataToken,
                    accessorMetadataToken: nil,
                    method.GetParameters().Length
                )
                return true
            }
            case property is PropertyInfo {
                let accessor = property.GetGetMethod(nonPublic: true) ?? property.GetSetMethod(nonPublic: true)
                let accessorToken int32? = if accessor != nil { accessor.MetadataToken } else { nil }
                metadata = ImportedMemberMetadata(
                    ImportedMemberKind.Property,
                    property.Name,
                    declaringMeta,
                    property.MetadataToken,
                    accessorToken,
                    property.GetIndexParameters().Length
                )
                return true
            }
            case field is FieldInfo {
                metadata = ImportedMemberMetadata(
                    ImportedMemberKind.Field,
                    field.Name,
                    declaringMeta,
                    field.MetadataToken,
                    accessorMetadataToken: nil,
                    parameterCount: 0
                )
                return true
            }
            case evt is EventInfo {
                let accessor = evt.GetAddMethod(nonPublic: true) ?? evt.GetRemoveMethod(nonPublic: true)
                let accessorToken int32? = if accessor != nil { accessor.MetadataToken } else { nil }
                metadata = ImportedMemberMetadata(
                    ImportedMemberKind.Event,
                    evt.Name,
                    declaringMeta,
                    evt.MetadataToken,
                    accessorToken,
                    parameterCount: 0
                )
                return true
            }
            default {
                return false
            }
        }
    }

    private func AreSameMetadataType(left TypeSymbol, right TypeSymbol) bool {
        if object.ReferenceEquals(left, right) {
            return true
        }
        if left is ConstructedMetadataTypeSymbol leftC && right is ConstructedMetadataTypeSymbol rightC {
            if !object.ReferenceEquals(leftC.Definition, rightC.Definition) ||
                leftC.TypeArguments.Length != rightC.TypeArguments.Length {
                return false
            }
            for var i = 0; i < leftC.TypeArguments.Length; i++ {
                if !AreSameMetadataType(
                    MetadataMemberLookup.StripModifiers(leftC.TypeArguments[i]),
                    MetadataMemberLookup.StripModifiers(rightC.TypeArguments[i])
                ) {
                    return false
                }
            }
            return true
        }
        return string.Equals(MetadataTypeKeys.Of(left), MetadataTypeKeys.Of(right), StringComparison.Ordinal)
    }

    private func UnwrapTopLevelNullability(type TypeSymbol) TypeSymbol {
        var current = type
        while true {
            if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                current = nullableUnderlying
            } else if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                current = platformUnderlying
            } else if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
            } else {
                return current
            }
        }
    }

    private func GetMemberDeclaringTypeFullName(member Symbol) string? -> switch member {
        case constructed is ConstructedMetadataMethodSymbol: constructed.Definition.Owner.FullName
        case method is MetadataMethodSymbol: method.Owner.FullName
        case function is ImportedFunctionSymbol: function.Method.DeclaringType?.FullName
        default: default(string?)
    }

    private func GetTypeMetadataFullName(type TypeSymbol) string? {
        if type is MetadataTypeSymbol metadataType {
            return metadataType.FullName
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            return constructed.Definition.FullName
        }
        if type is MetadataModifiedTypeSymbol modified {
            return GetTypeMetadataFullName(modified.Unmodified)
        }
        if MetadataTypeKeys.IsBuiltIn(type) {
            return MetadataTypeKeys.Of(type)
        }
        return type.ClrType?.FullName
    }

    private func HasExtensionAttribute(method MethodInfo) bool {
        if !method.IsStatic {
            return false
        }
        try {
            return method
                .GetCustomAttributesData()
                .Any(
                    (attribute CustomAttributeData) -> attribute.AttributeType.FullName ==
                    "System.Runtime.CompilerServices.ExtensionAttribute"
                )
        } catch (Exception) {
            return false
        }
    }

    internal func SpellLegacyClrType(
        clrType Type,
        fallbackType string,
        recordAnonymous(string) -> string,
        typeOfOperand bool = false
    ) string {
        if clrType.FullName is {} fullNameForPrimitive &&
            MetadataTypeKeys.IsCoreLibrary(clrType.Assembly) &&
            CoreLibCSharpKeywords.TryGetValue(fullNameForPrimitive, out var keyword) {
            return keyword
        }
        if clrType.IsArray {
            if typeOfOperand {
                var element = clrType
                let ranks = System.Text.StringBuilder()
                // In C# the outer array's rank specifier appears first.
                for element.IsArray {
                    ranks.Append('[').Append(',', element.GetArrayRank() - 1).Append(']')
                    element = element.GetElementType() ?? typeof(object)
                }
                return SpellLegacyClrType(element, fallbackType, recordAnonymous, typeOfOperand: true) +
                    ranks.ToString()
            }
            let element = clrType.GetElementType()
            let rank = clrType.GetArrayRank()
            let suffix = if rank > 1 { "[${String(',', rank - 1)}]" } else { "[]" }
            return (
                if element != nil {
                    SpellLegacyClrType(element, fallbackType, recordAnonymous, typeOfOperand)
                } else {
                    fallbackType
                }
            ) +
                suffix
        }
        if clrType.IsPointer {
            let element = clrType.GetElementType()
            return (
                if element != nil { SpellLegacyClrType(element, fallbackType, recordAnonymous) } else { fallbackType }
            ) +
                "*"
        }
        if clrType.IsGenericType && (!clrType.IsGenericTypeDefinition || typeOfOperand) {
            let isOpen = clrType.IsGenericTypeDefinition
            let definition = if isOpen { clrType } else { clrType.GetGenericTypeDefinition() }
            let clrArgs = clrType.GetGenericArguments()
            return FormatNestedLegacyClrCSharpGeneric(
                definition,
                clrArgs,
                (a Type) -> if isOpen {
                    ""
                } else {
                    SpellLegacyClrType(a, fallbackType, recordAnonymous, typeOfOperand)
                }
            )
        }
        let fullName = clrType.FullName
        if string.IsNullOrEmpty(fullName) {
            return if string.IsNullOrEmpty(clrType.Name) {
                recordAnonymous("<anonymous-clr-type>")
            } else {
                clrType.Name
            }
        }
        return "global::" + StripGenericArity(fullName)
    }

    private func FormatNestedCSharpGeneric(
        definition MetadataTypeSymbol,
        typeArguments ImmutableArray[TypeSymbol],
        spellArgument(TypeSymbol) -> string
    ) string {
        let chain = List[MetadataTypeSymbol]()
        for var current MetadataTypeSymbol? = definition; current != nil; current = current!!.EnclosingType {
            chain.Insert(0, current)
        }
        let sb = System.Text.StringBuilder("global::")
        let outermost = chain[0]
        if !string.IsNullOrEmpty(outermost.Namespace) {
            sb.Append(outermost.Namespace).Append('.')
        }
        var consumed = 0
        for var i = 0; i < chain.Count; i++ {
            if i > 0 {
                sb.Append('.')
            }
            let level = chain[i]
            sb.Append(StripSingleArity(level.Name))
            let enclosingArity = level.EnclosingType?.GenericParameters.Length ?? 0
            let ownArity = level.GenericParameters.Length - enclosingArity
            if ownArity > 0 && consumed + ownArity <= typeArguments.Length {
                sb.Append('<')
                for var a = 0; a < ownArity; a++ {
                    if a > 0 {
                        sb.Append(", ")
                    }
                    sb.Append(spellArgument(typeArguments[consumed + a]))
                }
                sb.Append('>')
                consumed += ownArity
            }
        }
        return sb.ToString()
    }

    private func FormatNestedLegacyCSharpGeneric(
        definition Type,
        typeArguments ImmutableArray[TypeSymbol],
        spellArgument(TypeSymbol) -> string
    ) string {
        let chain = List[Type]()
        for var current Type? = definition; current != nil; current = current!!.DeclaringType {
            chain.Insert(0, current)
        }
        let sb = System.Text.StringBuilder("global::")
        let outermost = chain[0]
        if !string.IsNullOrEmpty(outermost.Namespace) {
            sb.Append(outermost.Namespace).Append('.')
        }
        var consumed = 0
        for var i = 0; i < chain.Count; i++ {
            if i > 0 {
                sb.Append('.')
            }
            let level = chain[i]
            sb.Append(StripSingleArity(level.Name))
            let totalArity = if level.IsGenericType { level.GetGenericArguments().Length } else { 0 }
            let enclosingArity = if level.DeclaringType is {IsGenericType: true} enc {
                enc.GetGenericArguments().Length
            } else {
                0
            }
            let ownArity = totalArity - enclosingArity
            if ownArity > 0 && consumed + ownArity <= typeArguments.Length {
                sb.Append('<')
                for var a = 0; a < ownArity; a++ {
                    if a > 0 {
                        sb.Append(", ")
                    }
                    sb.Append(spellArgument(typeArguments[consumed + a]))
                }
                sb.Append('>')
                consumed += ownArity
            }
        }
        return sb.ToString()
    }

    private func FormatNestedLegacyClrCSharpGeneric(
        definition Type,
        typeArguments []Type,
        spellArgument(Type) -> string
    ) string {
        let chain = List[Type]()
        for var current Type? = definition; current != nil; current = current!!.DeclaringType {
            chain.Insert(0, current)
        }
        let sb = System.Text.StringBuilder("global::")
        let outermost = chain[0]
        if !string.IsNullOrEmpty(outermost.Namespace) {
            sb.Append(outermost.Namespace).Append('.')
        }
        var consumed = 0
        for var i = 0; i < chain.Count; i++ {
            if i > 0 {
                sb.Append('.')
            }
            let level = chain[i]
            sb.Append(StripSingleArity(level.Name))
            let totalArity = if level.IsGenericType { level.GetGenericArguments().Length } else { 0 }
            let enclosingArity = if level.DeclaringType is {IsGenericType: true} enc {
                enc.GetGenericArguments().Length
            } else {
                0
            }
            let ownArity = totalArity - enclosingArity
            if ownArity > 0 && consumed + ownArity <= typeArguments.Length {
                sb.Append('<')
                for var a = 0; a < ownArity; a++ {
                    if a > 0 {
                        sb.Append(", ")
                    }
                    sb.Append(spellArgument(typeArguments[consumed + a]))
                }
                sb.Append('>')
                consumed += ownArity
            }
        }
        return sb.ToString()
    }

    private func StripSingleArity(name string) string {
        let tick = name.IndexOf('`')
        return if tick >= 0 { name.Substring(0, tick) } else { name }
    }

    private func StripGenericArity(metadataName string) string {
        var name = metadataName
        if string.IsNullOrEmpty(name) {
            return name
        }
        for var tick = name.IndexOf('`'); tick >= 0; tick = name.IndexOf('`', tick) {
            var end = tick + 1
            while end < name.Length && char.IsDigit(name[end]) {
                end++
            }
            name = name.Remove(tick, end - tick)
        }
        return name.Replace('+', '.')
    }
}
