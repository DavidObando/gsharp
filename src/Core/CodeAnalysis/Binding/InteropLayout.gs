// <copyright file="InteropLayout.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Runtime.InteropServices

internal shared class InteropLayout {
    private enum Search {
        Auto,
        Placeholder,
        ExcludedFramework,
        UnsupportedNoConversion
    }

    internal func FindAutoLayout(type TypeSymbol) TypeSymbol? ->
    Find(type, Search.Auto, HashSet[TypeSymbol](ReferenceEqualityComparer.Instance), 0)

    internal func HasPlaceholderLayout(type TypeSymbol) bool ->
    Find(type, Search.Placeholder, HashSet[TypeSymbol](ReferenceEqualityComparer.Instance), 0) != nil

    internal func FindExcludedFrameworkLayout(type TypeSymbol) TypeSymbol? ->
    Find(type, Search.ExcludedFramework, HashSet[TypeSymbol](ReferenceEqualityComparer.Instance), 0)

    internal func FindUnsupportedNoConversionLayout(type TypeSymbol) TypeSymbol? ->
    Find(type, Search.UnsupportedNoConversion, HashSet[TypeSymbol](ReferenceEqualityComparer.Instance), 0)

    internal func IsAutoLayout(type TypeSymbol) bool {
        if !type.IsValueType || MetadataStructLayout.GetBuiltInSpecialType(type) != SpecialType.None {
            return false
        }
        if type is MetadataTypeSymbol metadata {
            return !metadata.Kinds.IsEnum && metadata.Layout?.Kind == LayoutKind.Auto
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            return constructed.Definition.Layout?.Kind == LayoutKind.Auto
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) {
            return !clr.IsEnum && !clr.IsPrimitive && clr.IsAutoLayout
        }
        return type is StructSymbol source && (source.LayoutMetadata ?? source.Definition?.LayoutMetadata)?.Layout ==
        LayoutKind.Auto
    }

    private func Find(type TypeSymbol, search Search, seen HashSet[TypeSymbol], depth int32) TypeSymbol? {
        let type = MetadataModifiers.Strip(type.StripTopLevelReferenceNullability())
        if !seen.Add(type) {
            return nil
        }
        if depth >= 64 {
            return type
        }
        if search == Search.Auto &&
            IsAutoLayout(type) ||
            search == Search.ExcludedFramework &&
            FormattedPInvokeAggregate.IsExcludedFrameworkStruct(type, disabled: false) {
            return type
        }
        if search == Search.UnsupportedNoConversion &&
            FormattedPInvokeAggregate.IsExcludedFrameworkStruct(type, disabled: true) {
            return type
        }
        if TypeSymbol.TryGetPointeeType(type, out var pointee) {
            return if search is Search.Auto or Search.ExcludedFramework {
                Find(pointee, search, seen, depth + 1)
            } else {
                nil
            }
        }
        if search is Search.Auto or
            Search.ExcludedFramework &&
            type is FunctionPointerTypeSymbol pointer &&
            !pointer.IsManaged {
            return FindSignature(pointer.ReturnType, pointer.ParameterTypes, search, seen, depth)
        }
        if search is Search.Auto or
            Search.ExcludedFramework &&
            type is MetadataFunctionPointerTypeSymbol metadataPointer {
            return FindSignature(metadataPointer.ReturnType, metadataPointer.ParameterTypes, search, seen, depth)
        }
        if MetadataStructLayout.GetBuiltInSpecialType(type) != SpecialType.None ||
            DeclarationBinderHandleQueries.IsEnumLikeType(type) {
            return nil
        }
        if !type.IsValueType &&
            type.BaseType is {} baseType &&
            Find(baseType, search, seen, depth + 1) is {} invalidBase {
            return invalidBase
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            return FindMetadataFields(constructed.Definition, constructed.TypeArguments, search, seen, depth)
        }
        if type is MetadataTypeSymbol definition {
            return FindMetadataFields(definition, ImmutableArray[TypeSymbol].Empty, search, seen, depth)
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) {
            if !clr.IsValueType && !clr.IsLayoutSequential && !clr.IsExplicitLayout {
                return nil
            }
            let referenceAssembly = search == Search.Placeholder &&
                clr
                    .Assembly
                    .GetCustomAttributesData()
                    .Any(
                        (attribute CustomAttributeData) ->
                        attribute.AttributeType.FullName == "System.Runtime.CompilerServices.ReferenceAssemblyAttribute"
                    )
            for field in clr.GetFields(
                BindingFlags.DeclaredOnly | BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic
            ) {
                if referenceAssembly && IsPlaceholderField(field.Name) {
                    return type
                }
                if Find(MemberLookup.GetClrFieldTypeSymbol(type, field), search, seen, depth + 1) is {} invalid {
                    return invalid
                }
            }
            return nil
        }
        if type is StructSymbol source &&
            (!source.IsClass || source.LayoutMetadata?.Layout is LayoutKind.Sequential or LayoutKind.Explicit) {
            for field in source.Fields {
                if !field.IsStatic && !field.IsConst && Find(field.Type, search, seen, depth + 1) is {} invalid {
                    return invalid
                }
            }
            for property in source.Properties {
                if !property.IsStatic &&
                    (property.IsAutoProperty || property.BackingField != nil) &&
                    Find(property.Type, search, seen, depth + 1) is {} invalid {
                    return invalid
                }
            }
        }
        return nil
    }

    private func FindMetadataFields(
        definition MetadataTypeSymbol,
        arguments ImmutableArray[TypeSymbol],
        search Search,
        seen HashSet[TypeSymbol],
        depth int32
    ) TypeSymbol? {
        if !definition.Kinds.IsValueType &&
            definition.Layout?.Kind is not(LayoutKind.Sequential or LayoutKind.Explicit) {
            return nil
        }
        let reader = definition.Module.Reader
        let referenceAssembly = search == Search.Placeholder &&
            reader.IsAssembly &&
            MetadataAttributes.HasAttribute(
                reader,
                EntityHandle.AssemblyDefinition,
                MetadataAttributes.CompilerServicesNamespace,
                "ReferenceAssemblyAttribute"
            )
        for field in definition.Fields {
            if (field.Flags & FieldAttributes.Static) != 0 {
                continue
            }
            if referenceAssembly && IsPlaceholderField(field.Name) {
                return definition
            }
            let fieldType = if arguments.IsDefaultOrEmpty {
                field.FieldType
            } else {
                MetadataTypeSubstitution.SubstituteFieldType(definition.Module.Set, field, arguments)
            }
            if Find(fieldType, search, seen, depth + 1) is {} invalid {
                return invalid
            }
        }
        return nil
    }

    private func FindSignature(
        result TypeSymbol,
        parameters ImmutableArray[TypeSymbol],
        search Search,
        seen HashSet[TypeSymbol],
        depth int32
    ) TypeSymbol? {
        if Find(result, search, seen, depth + 1) is {} invalid {
            return invalid
        }
        for parameter in parameters {
            if Find(parameter, search, seen, depth + 1) is {} invalid {
                return invalid
            }
        }
        return nil
    }

    private func IsPlaceholderField(name string) bool -> name is "_dummyPrimitive" or "_dummy" or "_dummyIntPtr"
}
