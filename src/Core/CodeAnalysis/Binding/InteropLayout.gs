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
    internal func FindAutoLayout(type TypeSymbol) TypeSymbol? ->
    Find(type, false, HashSet[TypeSymbol](ReferenceEqualityComparer.Instance), 0)

    internal func HasPlaceholderLayout(type TypeSymbol) bool ->
    Find(type, true, HashSet[TypeSymbol](ReferenceEqualityComparer.Instance), 0) != nil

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

    private func IsFrameworkAutoLayout(type TypeSymbol) bool {
        let name = type.Name
        return if name == "DateTime" || name == "System.DateTime" {
            DeclarationBinderHandleQueries.MatchesKnownAttributeType(
                type,
                typeof(DateTime),
                requireRuntimeIdentity: true
            )
        } else if name == "DateTimeOffset" || name == "System.DateTimeOffset" {
            DeclarationBinderHandleQueries.MatchesKnownAttributeType(
                type,
                typeof(DateTimeOffset),
                requireRuntimeIdentity: true
            )
        } else {
            false
        }
    }

    private func Find(type TypeSymbol, placeholders bool, seen HashSet[TypeSymbol], depth int32) TypeSymbol? {
        let type = MetadataModifiers.Strip(type.StripTopLevelReferenceNullability())
        if !seen.Add(type) {
            return nil
        }
        if depth >= 64 {
            return type
        }
        if !placeholders && (IsAutoLayout(type) || IsFrameworkAutoLayout(type)) {
            return type
        }
        if TypeSymbol.TryGetPointeeType(type, out var pointee) {
            return if placeholders { nil } else { Find(pointee, false, seen, depth + 1) }
        }
        if !placeholders && type is FunctionPointerTypeSymbol pointer && !pointer.IsManaged {
            return FindSignature(pointer.ReturnType, pointer.ParameterTypes, seen, depth)
        }
        if !placeholders && type is MetadataFunctionPointerTypeSymbol metadataPointer {
            return FindSignature(metadataPointer.ReturnType, metadataPointer.ParameterTypes, seen, depth)
        }
        if MetadataStructLayout.GetBuiltInSpecialType(type) != SpecialType.None ||
            DeclarationBinderHandleQueries.IsEnumLikeType(type) {
            return nil
        }
        if !type.IsValueType &&
            type.BaseType is {} baseType &&
            Find(baseType, placeholders, seen, depth + 1) is {} invalidBase {
            return invalidBase
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            return FindMetadataFields(constructed.Definition, constructed.TypeArguments, placeholders, seen, depth)
        }
        if type is MetadataTypeSymbol definition {
            return FindMetadataFields(definition, ImmutableArray[TypeSymbol].Empty, placeholders, seen, depth)
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) {
            if !clr.IsValueType && !clr.IsLayoutSequential && !clr.IsExplicitLayout {
                return nil
            }
            let referenceAssembly = placeholders &&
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
                if Find(MemberLookup.GetClrFieldTypeSymbol(type, field), placeholders, seen, depth + 1) is {} invalid {
                    return invalid
                }
            }
            return nil
        }
        if type is StructSymbol source &&
            (!source.IsClass || source.LayoutMetadata?.Layout is LayoutKind.Sequential or LayoutKind.Explicit) {
            for field in source.Fields {
                if !field.IsStatic && !field.IsConst && Find(field.Type, placeholders, seen, depth + 1) is {} invalid {
                    return invalid
                }
            }
            for property in source.Properties {
                if !property.IsStatic &&
                    (property.IsAutoProperty || property.BackingField != nil) &&
                    Find(property.Type, placeholders, seen, depth + 1) is {} invalid {
                    return invalid
                }
            }
        }
        return nil
    }

    private func FindMetadataFields(
        definition MetadataTypeSymbol,
        arguments ImmutableArray[TypeSymbol],
        placeholders bool,
        seen HashSet[TypeSymbol],
        depth int32
    ) TypeSymbol? {
        if !definition.Kinds.IsValueType &&
            definition.Layout?.Kind is not(LayoutKind.Sequential or LayoutKind.Explicit) {
            return nil
        }
        let reader = definition.Module.Reader
        let referenceAssembly = placeholders &&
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
            if Find(fieldType, placeholders, seen, depth + 1) is {} invalid {
                return invalid
            }
        }
        return nil
    }

    private func FindSignature(
        result TypeSymbol,
        parameters ImmutableArray[TypeSymbol],
        seen HashSet[TypeSymbol],
        depth int32
    ) TypeSymbol? {
        if Find(result, false, seen, depth + 1) is {} invalid {
            return invalid
        }
        for parameter in parameters {
            if Find(parameter, false, seen, depth + 1) is {} invalid {
                return invalid
            }
        }
        return nil
    }

    private func IsPlaceholderField(name string) bool -> name is "_dummyPrimitive" or "_dummy" or "_dummyIntPtr"
}
