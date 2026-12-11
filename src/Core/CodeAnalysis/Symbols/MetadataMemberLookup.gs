// <copyright file="MetadataMemberLookup.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Reflection
import System.Reflection.Metadata
import System.Threading

/// Per-type declared member index in metadata table order (ADR-0209 Q6).
/// @remarks Built lazily and published once per (cref:MetadataTypeSymbol) via `Interlocked.CompareExchange`.
/// Construction reads row names, attribute flags, and property parameter counts without decoding signatures.
internal class MetadataMemberIndex {
    private let methodsByName Dictionary[string, ImmutableArray[MetadataMethodSymbol]]
    private let fieldsByName Dictionary[string, ImmutableArray[MetadataFieldSymbol]]
    private let propertiesByName Dictionary[string, ImmutableArray[MetadataPropertySymbol]]
    private let eventsByName Dictionary[string, ImmutableArray[MetadataEventSymbol]]

    private init(
        methods ImmutableArray[MetadataMethodSymbol],
        fields ImmutableArray[MetadataFieldSymbol],
        properties ImmutableArray[MetadataPropertySymbol],
        events ImmutableArray[MetadataEventSymbol],
        constructors ImmutableArray[MetadataMethodSymbol],
        staticConstructors ImmutableArray[MetadataMethodSymbol],
        indexers ImmutableArray[MetadataPropertySymbol],
        operators ImmutableArray[MetadataMethodSymbol],
        methodsByName Dictionary[string, ImmutableArray[MetadataMethodSymbol]],
        fieldsByName Dictionary[string, ImmutableArray[MetadataFieldSymbol]],
        propertiesByName Dictionary[string, ImmutableArray[MetadataPropertySymbol]],
        eventsByName Dictionary[string, ImmutableArray[MetadataEventSymbol]]
    ) {
        Methods = methods
        Fields = fields
        Properties = properties
        Events = events
        Constructors = constructors
        StaticConstructors = staticConstructors
        Indexers = indexers
        Operators = operators
        this.methodsByName = methodsByName
        this.fieldsByName = fieldsByName
        this.propertiesByName = propertiesByName
        this.eventsByName = eventsByName
    }

    /// Gets all declared methods and constructors in table order.
    internal prop Methods ImmutableArray[MetadataMethodSymbol]

    /// Gets all declared fields in table order.
    internal prop Fields ImmutableArray[MetadataFieldSymbol]

    /// Gets all declared properties in table order.
    internal prop Properties ImmutableArray[MetadataPropertySymbol]

    /// Gets all declared events in table order.
    internal prop Events ImmutableArray[MetadataEventSymbol]

    /// Gets declared instance constructors (`.ctor`) in table order.
    internal prop Constructors ImmutableArray[MetadataMethodSymbol]

    /// Gets declared static constructors (`.cctor`) in table order.
    internal prop StaticConstructors ImmutableArray[MetadataMethodSymbol]

    /// Gets declared indexers (properties declaring at least one index parameter) in table order.
    internal prop Indexers ImmutableArray[MetadataPropertySymbol]

    /// Gets declared special-name operators (`op_*`) in table order.
    internal prop Operators ImmutableArray[MetadataMethodSymbol]

    /// Gets declared methods with [`name`](paramref) in table order.
    internal func GetMethods(name string) ImmutableArray[MetadataMethodSymbol] -> if methodsByName.TryGetValue(
        name,
        out var result
    ) {
        result
    } else {
        ImmutableArray[MetadataMethodSymbol].Empty
    }

    /// Gets declared fields with [`name`](paramref) in table order.
    internal func GetFields(name string) ImmutableArray[MetadataFieldSymbol] -> if fieldsByName.TryGetValue(
        name,
        out var result
    ) {
        result
    } else {
        ImmutableArray[MetadataFieldSymbol].Empty
    }

    /// Gets declared properties with [`name`](paramref) in table order.
    internal func GetProperties(name string) ImmutableArray[MetadataPropertySymbol] -> if propertiesByName.TryGetValue(
        name,
        out var result
    ) {
        result
    } else {
        ImmutableArray[MetadataPropertySymbol].Empty
    }

    /// Gets declared events with [`name`](paramref) in table order.
    internal func GetEvents(name string) ImmutableArray[MetadataEventSymbol] -> if eventsByName.TryGetValue(
        name,
        out var result
    ) {
        result
    } else {
        ImmutableArray[MetadataEventSymbol].Empty
    }

    /// Gets all declared members with [`name`](paramref) in deterministic kind-then-table order:
    /// methods, fields, properties, then events.
    internal func GetMembers(name string) ImmutableArray[Symbol] {
        let methods = GetMethods(name)
        let fields = GetFields(name)
        let properties = GetProperties(name)
        let events = GetEvents(name)
        let total = methods.Length + fields.Length + properties.Length + events.Length
        if total == 0 {
            return ImmutableArray[Symbol].Empty
        }
        let builder = ImmutableArray.CreateBuilder[Symbol](total)
        for method in methods {
            builder.Add(method)
        }
        for field in fields {
            builder.Add(field)
        }
        for property in properties {
            builder.Add(property)
        }
        for event_ in events {
            builder.Add(event_)
        }
        return builder.MoveToImmutable()
    }

    /// Tells whether the type declares any member with [`name`](paramref).
    internal func HasMemberNamed(name string) bool -> methodsByName.ContainsKey(name) || fieldsByName.ContainsKey(
        name
    ) ||
        propertiesByName.ContainsKey(name) || eventsByName.ContainsKey(name)

    shared {
        /// Builds the declared member index of [`owner`](paramref) in metadata table order.
        internal func Build(owner MetadataTypeSymbol) MetadataMemberIndex {
            let module = owner.Module
            let reader = module.Reader
            let definition = reader.GetTypeDefinition(owner.Handle)

            let methodHandles = definition.GetMethods()
            let methodsBuilder = ImmutableArray.CreateBuilder[MetadataMethodSymbol](methodHandles.Count)
            let constructorsBuilder = ImmutableArray.CreateBuilder[MetadataMethodSymbol]()
            let staticConstructorsBuilder = ImmutableArray.CreateBuilder[MetadataMethodSymbol]()
            let operatorsBuilder = ImmutableArray.CreateBuilder[MetadataMethodSymbol]()
            let methodBuckets = Dictionary[string, List[MetadataMethodSymbol]](StringComparer.Ordinal)
            for handle in methodHandles {
                let method = module.GetMethodSymbol(handle)
                methodsBuilder.Add(method)
                AddBucket(methodBuckets, method.Name, method)
                if method.Name == ".ctor" {
                    constructorsBuilder.Add(method)
                } else if method.Name == ".cctor" {
                    staticConstructorsBuilder.Add(method)
                } else if (method.Flags & MethodAttributes.SpecialName) != 0 && method.Name.StartsWith(
                    "op_",
                    StringComparison.Ordinal
                ) {
                    operatorsBuilder.Add(method)
                }
            }

            let fieldHandles = definition.GetFields()
            let fieldsBuilder = ImmutableArray.CreateBuilder[MetadataFieldSymbol](fieldHandles.Count)
            let fieldBuckets = Dictionary[string, List[MetadataFieldSymbol]](StringComparer.Ordinal)
            for handle in fieldHandles {
                let field = module.GetFieldSymbol(handle)
                fieldsBuilder.Add(field)
                AddBucket(fieldBuckets, field.Name, field)
            }

            let propertyHandles = definition.GetProperties()
            let propertiesBuilder = ImmutableArray.CreateBuilder[MetadataPropertySymbol](propertyHandles.Count)
            let indexersBuilder = ImmutableArray.CreateBuilder[MetadataPropertySymbol]()
            let propertyBuckets = Dictionary[string, List[MetadataPropertySymbol]](StringComparer.Ordinal)
            for handle in propertyHandles {
                let property = module.GetPropertySymbol(owner, handle)
                propertiesBuilder.Add(property)
                AddBucket(propertyBuckets, property.Name, property)
                // Read only the signature parameter count so index building never decodes signature types.
                if MetadataMembers.DeclaredParameterCount(reader, handle) > 0 {
                    indexersBuilder.Add(property)
                }
            }

            let eventHandles = definition.GetEvents()
            let eventsBuilder = ImmutableArray.CreateBuilder[MetadataEventSymbol](eventHandles.Count)
            let eventBuckets = Dictionary[string, List[MetadataEventSymbol]](StringComparer.Ordinal)
            for handle in eventHandles {
                let event_ = module.GetEventSymbol(owner, handle)
                eventsBuilder.Add(event_)
                AddBucket(eventBuckets, event_.Name, event_)
            }

            return MetadataMemberIndex(
                methodsBuilder.MoveToImmutable(),
                fieldsBuilder.MoveToImmutable(),
                propertiesBuilder.MoveToImmutable(),
                eventsBuilder.MoveToImmutable(),
                constructorsBuilder.ToImmutable(),
                staticConstructorsBuilder.ToImmutable(),
                indexersBuilder.ToImmutable(),
                operatorsBuilder.ToImmutable(),
                FreezeBuckets(methodBuckets),
                FreezeBuckets(fieldBuckets),
                FreezeBuckets(propertyBuckets),
                FreezeBuckets(eventBuckets)
            )
        }

        private func AddBucket[T](buckets Dictionary[string, List[T]], name string, item T) {
            if !buckets.TryGetValue(name, out var bucket) {
                bucket = List[T]()
                buckets[name] = bucket
            }
            bucket.Add(item)
        }

        // Dictionary order never leaks because callers only probe by exact key.
        private func FreezeBuckets[T](buckets Dictionary[string, List[T]]) Dictionary[string, ImmutableArray[T]] {
            let frozen = Dictionary[string, ImmutableArray[T]](buckets.Count, StringComparer.Ordinal)
            for pair in buckets {
                frozen[pair.Key] = pair.Value.ToImmutableArray()
            }
            return frozen
        }
    }
}

/// Handle-backed `[InternalsVisibleTo]` and type/member accessibility rules (ADR-0209 Q12).
/// @remarks Mirrors (cref:ImportedAssemblySemantics.GrantsInternalAccessTo) and (cref:ClrMemberVisibility)
/// without reflection.
internal shared class MetadataAccessibility {
    /// Extracts the trimmed assembly simple name before any `, PublicKey=...` suffix.
    internal func NormalizeAssemblyName(value string?) string? {
        if string.IsNullOrWhiteSpace(value) {
            return nil
        }
        var trimmed = value.Trim()
        let comma = trimmed.IndexOf(',')
        if comma >= 0 {
            trimmed = trimmed.Substring(0, comma)
        }
        return trimmed.Trim()
    }

    /// Reads normalized friend assembly names from `[assembly: InternalsVisibleToAttribute]` rows.
    /// Any unresolvable assembly attribute type or malformed IVT payload denies all external friends to match
    /// (cref:ImportedAssemblySemantics.ReadAssemblySemantics) (ADR-0209 table 7b, Q12).
    internal func ReadFriendAssemblies(module MetadataModule) ImmutableHashSet[string] {
        let reader = module.Reader
        let builder = ImmutableHashSet.CreateBuilder[string](StringComparer.Ordinal)
        for handle in reader.GetAssemblyDefinition().GetCustomAttributes() {
            let attribute = reader.GetCustomAttribute(handle)
            // ImportedAssemblySemantics reads every assembly attribute's AttributeType; any unresolvable
            // attribute dependency aborts the scan and denies all external friends for the assembly.
            if !CanResolveAttributeType(module, attribute.Constructor) {
                return ImmutableHashSet[string].Empty
            }
            if !MetadataAttributes.IsAttribute(
                reader,
                attribute,
                MetadataAttributes.CompilerServicesNamespace,
                MetadataAttributes.InternalsVisibleToName
            ) {
                continue
            }
            let signature = MetadataAttributes.ConstructorSignature(reader, attribute.Constructor)
            if !IsSingleStringConstructorSignature(reader, signature) {
                continue
            }
            try {
                var blob = reader.GetBlobReader(attribute.Value)
                if blob.RemainingBytes < 3 || blob.ReadUInt16() != 1 {
                    return ImmutableHashSet[string].Empty
                }
                let rawName = blob.ReadSerializedString()
                if !TrySkipNamedArguments(module, &blob) {
                    return ImmutableHashSet[string].Empty
                }
                let normalized = NormalizeAssemblyName(rawName)
                if !string.IsNullOrEmpty(normalized) {
                    builder.Add(normalized)
                }
            } catch (BadImageFormatException) {
                return ImmutableHashSet[string].Empty
            }
        }
        return builder.ToImmutable()
    }

    private func CanResolveAttributeType(module MetadataModule, constructor EntityHandle) bool {
        let reader = module.Reader
        if constructor.Kind == HandleKind.MethodDefinition {
            return true
        }
        if constructor.Kind != HandleKind.MemberReference {
            return false
        }
        let parent = reader.GetMemberReference(cast[MemberReferenceHandle](constructor)).Parent
        if parent.Kind == HandleKind.TypeDefinition {
            return true
        }
        if parent.Kind == HandleKind.TypeReference {
            return module.Set.ResolveTypeReference(module, cast[TypeReferenceHandle](parent)).IsResolved
        }
        if parent.Kind == HandleKind.TypeSpecification {
            let decoded = module.Decoder.Decode(
                parent,
                MetadataGenericContext(ImmutableArray[TypeSymbol].Empty, ImmutableArray[TypeSymbol].Empty)
            )
            return !MetadataTypeKeys.ContainsMissing(decoded)
        }
        return false
    }

    private func IsSingleStringConstructorSignature(reader MetadataReader, signature BlobHandle) bool {
        if signature.IsNil {
            return false
        }
        var blob = reader.GetBlobReader(signature)
        if blob.RemainingBytes < 4 {
            return false
        }
        let header = blob.ReadSignatureHeader()
        if header.Kind != SignatureKind.Method || header.IsGeneric || !header.IsInstance {
            return false
        }
        if !blob.TryReadCompressedInteger(out var parameterCount) || parameterCount != 1 {
            return false
        }
        if !TryReadUnmodifiedTypeCode(&blob, out var returnCode) || returnCode != 0x01 {
            return false
        }
        if !TryReadUnmodifiedTypeCode(&blob, out var paramCode) || paramCode != 0x0E {
            return false
        }
        return blob.RemainingBytes == 0
    }

    private func TryReadUnmodifiedTypeCode(ref blob BlobReader, out typeCode uint8) bool {
        typeCode = 0
        while true {
            if blob.RemainingBytes < 1 {
                return false
            }
            let code = blob.ReadByte()
            // Skip CMOD_REQD (0x1F) and CMOD_OPT (0x20) followed by a TypeDefOrRefOrSpec coded index.
            if code == 0x1F || code == 0x20 {
                if !blob.TryReadCompressedInteger(out _) {
                    return false
                }
                continue
            }
            typeCode = code
            return true
        }
    }

    private func TrySkipNamedArguments(module MetadataModule, ref blob BlobReader) bool {
        if blob.RemainingBytes < 2 {
            return false
        }
        let namedCount = blob.ReadUInt16()
        for var i = 0; i < int32(namedCount); i++ {
            if blob.RemainingBytes < 1 {
                return false
            }
            let kind = blob.ReadByte()
            if kind != 0x53 && kind != 0x54 {
                return false
            }
            if !TryReadCustomAttributeFieldOrPropType(
                module,
                &blob,
                allowArray: true,
                allowBoxed: true,
                out var tag,
                out var elementTag,
                out var enumByteSize
            ) {
                return false
            }
            if blob.RemainingBytes < 1 {
                return false
            }
            let name = blob.ReadSerializedString()
            if string.IsNullOrEmpty(name) {
                return false
            }
            if !TrySkipCustomAttributeValue(module, &blob, tag, elementTag, enumByteSize) {
                return false
            }
        }
        return true
    }

    private func TryReadCustomAttributeFieldOrPropType(
        module MetadataModule,
        ref blob BlobReader,
        allowArray bool,
        allowBoxed bool,
        out tag uint8,
        out elementTag uint8,
        out enumByteSize int32
    ) bool {
        tag = 0
        elementTag = 0
        enumByteSize = 0
        if blob.RemainingBytes < 1 {
            return false
        }
        tag = blob.ReadByte()
        if (tag >= 0x02 && tag <= 0x0E) || tag == 0x50 {
            return true
        }
        if tag == 0x51 {
            return allowBoxed
        }
        if tag == 0x55 {
            if blob.RemainingBytes < 1 {
                return false
            }
            let enumTypeName = blob.ReadSerializedString()
            if string.IsNullOrEmpty(enumTypeName) {
                return false
            }
            enumByteSize = ResolveEnumByteSize(module, enumTypeName)
            return enumByteSize > 0
        }
        if tag == 0x1D && allowArray {
            return TryReadCustomAttributeFieldOrPropType(
                module,
                &blob,
                allowArray: false,
                allowBoxed: true,
                out elementTag,
                out _,
                out enumByteSize
            )
        }
        return false
    }

    private func TrySkipCustomAttributeValue(
        module MetadataModule,
        ref blob BlobReader,
        tag uint8,
        elementTag uint8,
        enumByteSize int32
    ) bool {
        switch tag {
            case 0x02, 0x04, 0x05 {
                if blob.RemainingBytes < 1 {
                    return false
                }
                blob.ReadByte()
                return true
            }
            case 0x03, 0x06, 0x07 {
                if blob.RemainingBytes < 2 {
                    return false
                }
                blob.ReadUInt16()
                return true
            }
            case 0x08, 0x09, 0x0C {
                if blob.RemainingBytes < 4 {
                    return false
                }
                blob.ReadUInt32()
                return true
            }
            case 0x0A, 0x0B, 0x0D {
                if blob.RemainingBytes < 8 {
                    return false
                }
                blob.ReadUInt64()
                return true
            }
            case 0x0E, 0x50 {
                if blob.RemainingBytes < 1 {
                    return false
                }
                let _ = blob.ReadSerializedString()
                return true
            }
            case 0x55 {
                if enumByteSize <= 0 || blob.RemainingBytes < enumByteSize {
                    return false
                }
                blob.Offset = blob.Offset + enumByteSize
                return true
            }
            case 0x51 {
                if !TryReadCustomAttributeFieldOrPropType(
                    module,
                    &blob,
                    allowArray: true,
                    allowBoxed: false,
                    out var innerTag,
                    out var innerElementTag,
                    out var innerEnumSize
                ) {
                    return false
                }
                return TrySkipCustomAttributeValue(module, &blob, innerTag, innerElementTag, innerEnumSize)
            }
            case 0x1D {
                if blob.RemainingBytes < 4 {
                    return false
                }
                let length = blob.ReadInt32()
                if length == -1 {
                    return true
                }
                if length < -1 || length > blob.RemainingBytes {
                    return false
                }
                for var i = 0; i < length; i++ {
                    if !TrySkipCustomAttributeValue(module, &blob, elementTag, 0, enumByteSize) {
                        return false
                    }
                }
                return true
            }
            default {
                return false
            }
        }
    }

    private func ResolveEnumByteSize(module MetadataModule, serializedTypeName string) int32 {
        let comma = serializedTypeName.IndexOf(',')
        let fullName = if comma >= 0 {
            serializedTypeName.Substring(0, comma).Trim()
        } else {
            serializedTypeName.Trim()
        }
        let assemblyName = if comma >= 0 {
            NormalizeAssemblyName(serializedTypeName.Substring(comma + 1))
        } else {
            nil
        }
        var resolved ResolvedTypeReference? = nil
        if assemblyName != nil {
            resolved = module.Set.TryResolveNameInAssembly(assemblyName, fullName)
        } else if module.TryGetDefinition(fullName, out var localHandle) {
            resolved = ResolvedTypeReference(module, localHandle)
        } else {
            resolved = module.Set.TryResolveName(fullName)
        }
        if resolved == nil || !resolved.IsResolved {
            return 0
        }
        let enumSymbol = module.Set.GetTypeSymbol(resolved)
        if enumSymbol == nil || !enumSymbol.Kinds.IsEnum {
            return 0
        }
        for field in enumSymbol.Fields {
            if (field.Flags & FieldAttributes.Static) != 0 {
                continue
            }
            let underlying = field.FieldType
            if object.ReferenceEquals(underlying, TypeSymbol.Int8) || object.ReferenceEquals(
                underlying,
                TypeSymbol.UInt8
            ) ||
                object.ReferenceEquals(underlying, TypeSymbol.Bool) {
                return 1
            }
            if object.ReferenceEquals(underlying, TypeSymbol.Int16) || object.ReferenceEquals(
                underlying,
                TypeSymbol.UInt16
            ) ||
                object.ReferenceEquals(underlying, TypeSymbol.Char) {
                return 2
            }
            if object.ReferenceEquals(underlying, TypeSymbol.Int32) || object.ReferenceEquals(
                underlying,
                TypeSymbol.UInt32
            ) {
                return 4
            }
            if object.ReferenceEquals(underlying, TypeSymbol.Int64) || object.ReferenceEquals(
                underlying,
                TypeSymbol.UInt64
            ) {
                return 8
            }
            return 0
        }
        return 0
    }

    /// Tells whether [`module`](paramref) grants internal access to [`consumerAssemblyName`](paramref).
    internal func GrantsInternalAccessTo(
        module MetadataModule,
        consumerAssemblyName string?
    ) bool -> module.GrantsInternalAccessTo(consumerAssemblyName)

    /// Tells whether [`type`](paramref) is accessible to [`consumerAssemblyName`](paramref), walking every enclosing
    /// type in its nesting chain.
    /// @param type The type to test.
    /// @param consumerAssemblyName The simple name of the consuming assembly, or `null`.
    /// @param hasFamilyAccess Whether an enclosing consumer class derives from [`type`](paramref)'s direct declaring type.
    internal func IsTypeAccessibleTo(
        type MetadataTypeSymbol,
        consumerAssemblyName string?,
        hasFamilyAccess bool = false
    ) bool {
        let includeInternal = GrantsInternalAccessTo(type.Module, consumerAssemblyName)
        var current MetadataTypeSymbol? = type
        while current != nil {
            let visibility = current.Attributes & TypeAttributes.VisibilityMask
            if visibility == TypeAttributes.Public {
                return true
            }
            if visibility == TypeAttributes.NotPublic {
                return includeInternal
            }
            let allowFamily = object.ReferenceEquals(current, type) && hasFamilyAccess
            if !IsNestedTypeVisible(current, includeInternal, allowFamily) {
                return false
            }
            current = current.EnclosingType
        }
        return false
    }

    /// Tells whether one nested type level is visible at the current use site, matching
    /// (cref:ClrMemberVisibility.IsNestedTypeVisible).
    internal func IsNestedTypeVisible(nestedType MetadataTypeSymbol?, includeInternal bool, hasFamilyAccess bool) bool {
        if nestedType == nil {
            return false
        }
        return switch nestedType.Attributes & TypeAttributes.VisibilityMask {
            case TypeAttributes.NestedPublic: true
            case TypeAttributes.NestedAssembly: includeInternal
            case TypeAttributes.NestedFamily: hasFamilyAccess
            case TypeAttributes.NestedFamORAssem: hasFamilyAccess || includeInternal
            case TypeAttributes.NestedFamANDAssem: hasFamilyAccess && includeInternal
            default: false
        }
    }

    /// Tells whether a method with [`memberFlags`](paramref) declared on [`declaringType`](paramref) is accessible
    /// to [`consumerAssemblyName`](paramref), matching (cref:ClrMemberVisibility).
    internal func IsMemberAccessibleTo(
        memberFlags MethodAttributes,
        declaringType MetadataTypeSymbol,
        consumerAssemblyName string?,
        isDerivedAccess bool = false
    ) bool {
        let includeInternal = GrantsInternalAccessTo(declaringType.Module, consumerAssemblyName)
        return IsMethodAccessVisible(memberFlags, includeInternal, isDerivedAccess)
    }

    /// Tells whether a field with [`memberFlags`](paramref) declared on [`declaringType`](paramref) is accessible
    /// to [`consumerAssemblyName`](paramref), matching (cref:ClrMemberVisibility).
    internal func IsMemberAccessibleTo(
        memberFlags FieldAttributes,
        declaringType MetadataTypeSymbol,
        consumerAssemblyName string?,
        isDerivedAccess bool = false
    ) bool {
        let includeInternal = GrantsInternalAccessTo(declaringType.Module, consumerAssemblyName)
        return IsFieldAccessVisible(memberFlags, includeInternal, isDerivedAccess)
    }

    /// Tells whether [`method`](paramref) is visible to general member lookup.
    internal func IsVisible(method MetadataMethodSymbol?, includeInternal bool) bool -> method != nil &&
        IsMethodAccessVisible(method.Flags, includeInternal, false)

    /// Tells whether [`method`](paramref) is visible from a derived type.
    internal func IsVisibleFromDerived(method MetadataMethodSymbol?, includeInternal bool) bool -> method != nil &&
        IsMethodAccessVisible(method.Flags, includeInternal, true)

    /// Tells whether [`field`](paramref) is visible to general member lookup.
    internal func IsVisible(field MetadataFieldSymbol?, includeInternal bool) bool -> field != nil &&
        IsFieldAccessVisible(field.Flags, includeInternal, false)

    /// Tells whether [`field`](paramref) is visible from a derived type.
    internal func IsVisibleFromDerived(field MetadataFieldSymbol?, includeInternal bool) bool -> field != nil &&
        IsFieldAccessVisible(field.Flags, includeInternal, true)

    /// Tells whether [`property`](paramref) has at least one visible accessor.
    internal func IsVisible(property MetadataPropertySymbol?, includeInternal bool) bool -> property != nil &&
        (GetVisibleGetter(property, includeInternal) != nil || GetVisibleSetter(property, includeInternal) != nil)

    /// Returns the property's getter when visible to general member lookup.
    internal func GetVisibleGetter(
        property MetadataPropertySymbol,
        includeInternal bool
    ) MetadataMethodSymbol? -> VisibleAccessor(property.Owner.Module, property.Getter, includeInternal, false)

    /// Returns the property's setter when visible to general member lookup.
    internal func GetVisibleSetter(
        property MetadataPropertySymbol,
        includeInternal bool
    ) MetadataMethodSymbol? -> VisibleAccessor(property.Owner.Module, property.Setter, includeInternal, false)

    /// Returns the property's getter when callable from a derived type.
    internal func GetDerivedVisibleGetter(
        property MetadataPropertySymbol,
        includeInternal bool
    ) MetadataMethodSymbol? -> VisibleAccessor(property.Owner.Module, property.Getter, includeInternal, true)

    /// Returns the property's setter when callable from a derived type.
    internal func GetDerivedVisibleSetter(
        property MetadataPropertySymbol,
        includeInternal bool
    ) MetadataMethodSymbol? -> VisibleAccessor(property.Owner.Module, property.Setter, includeInternal, true)

    /// Tells whether [`eventSymbol`](paramref)'s `add` accessor is visible to general member lookup.
    internal func IsVisible(eventSymbol MetadataEventSymbol?, includeInternal bool) bool -> eventSymbol != nil &&
        GetVisibleAddMethod(eventSymbol, includeInternal) != nil

    /// Tells whether [`eventSymbol`](paramref)'s `add` accessor is visible from a derived type.
    internal func IsVisibleFromDerived(
        eventSymbol MetadataEventSymbol?,
        includeInternal bool
    ) bool -> eventSymbol != nil &&
        VisibleAccessor(eventSymbol.Owner.Module, eventSymbol.Adder, includeInternal, true) != nil

    /// Returns the event's `add` accessor when visible to general member lookup.
    internal func GetVisibleAddMethod(
        eventSymbol MetadataEventSymbol,
        includeInternal bool
    ) MetadataMethodSymbol? -> VisibleAccessor(eventSymbol.Owner.Module, eventSymbol.Adder, includeInternal, false)

    /// Returns the event's `remove` accessor when visible to general member lookup.
    internal func GetVisibleRemoveMethod(
        eventSymbol MetadataEventSymbol,
        includeInternal bool
    ) MetadataMethodSymbol? -> VisibleAccessor(eventSymbol.Owner.Module, eventSymbol.Remover, includeInternal, false)

    private func VisibleAccessor(
        module MetadataModule,
        handle MethodDefinitionHandle,
        includeInternal bool,
        isDerivedAccess bool
    ) MetadataMethodSymbol? {
        if handle.IsNil {
            return nil
        }
        let method = module.GetMethodSymbol(handle)
        return if IsMethodAccessVisible(method.Flags, includeInternal, isDerivedAccess) {
            method
        } else {
            nil
        }
    }

    private func IsMethodAccessVisible(flags MethodAttributes, includeInternal bool, isDerivedAccess bool) bool {
        let access = flags & MethodAttributes.MemberAccessMask
        if isDerivedAccess {
            return access == MethodAttributes.Public ||
                access == MethodAttributes.Family ||
                access == MethodAttributes.FamORAssem ||
                (includeInternal && access == MethodAttributes.Assembly)
        }
        return access == MethodAttributes.Public ||
            (includeInternal && (access == MethodAttributes.Assembly || access == MethodAttributes.FamORAssem))
    }

    private func IsFieldAccessVisible(flags FieldAttributes, includeInternal bool, isDerivedAccess bool) bool {
        let access = flags & FieldAttributes.FieldAccessMask
        if isDerivedAccess {
            return access == FieldAttributes.Public ||
                access == FieldAttributes.Family ||
                access == FieldAttributes.FamORAssem ||
                (includeInternal && access == FieldAttributes.Assembly)
        }
        return access == FieldAttributes.Public ||
            (includeInternal && (access == FieldAttributes.Assembly || access == FieldAttributes.FamORAssem))
    }
}

/// Handle-backed member-lookup queries over (cref:MetadataTypeSymbol) (ADR-0209 Q6, Q22).
internal shared class MetadataMemberLookup {
    /// Returns the unique public `Invoke` method of a concrete delegate type, or `null` for non-delegates,
    /// `System.Delegate`, `System.MulticastDelegate`, or types without a unique public `Invoke` method (ADR-0209 Q22).
    internal func TryGetDelegateInvokeMethod(type MetadataTypeSymbol) MetadataMethodSymbol? {
        let kinds = type.Kinds
        if !kinds.IsDelegate || kinds.IsInterface {
            return nil
        }
        let set = type.Module.Set
        if set.IsWellKnown(type.Module, type.Handle, SpecialType.Delegate) || set.IsWellKnown(
            type.Module,
            type.Handle,
            SpecialType.MulticastDelegate
        ) {
            return nil
        }
        var match MetadataMethodSymbol? = nil
        for method in type.GetMethods("Invoke") {
            if (method.Flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public {
                continue
            }
            if match != nil {
                return nil
            }
            match = method
        }
        return match
    }

    /// Reads a delegate type's `Invoke` compatibility signature without reflection (ADR-0209 Q22).
    /// By-ref parameter types reduce to their pointee type, matching (cref:ClrLoadContext.TryGetDelegateSignature).
    internal func TryGetDelegateSignature(
        type MetadataTypeSymbol,
        out parameterTypes ImmutableArray[TypeSymbol],
        @NotNullWhen(true) out returnType TypeSymbol?
    ) bool {
        parameterTypes = ImmutableArray[TypeSymbol].Empty
        returnType = nil
        let invoke = TryGetDelegateInvokeMethod(type)
        if invoke == nil {
            return false
        }
        let signature = invoke.Signature
        if signature.ContainsMissing {
            return false
        }
        let builder = ImmutableArray.CreateBuilder[TypeSymbol](signature.Parameters.Length)
        for parameter in signature.Parameters {
            let unwrapped = if parameter.Type is MetadataModifiedTypeSymbol modified {
                modified.Unmodified
            } else {
                parameter.Type
            }
            builder.Add(
                if unwrapped is ByRefTypeSymbol byRef {
                    byRef.PointeeType
                } else {
                    unwrapped
                }
            )
        }
        parameterTypes = builder.MoveToImmutable()
        returnType = signature.ReturnType
        return true
    }
}

/// One imported static `[Extension]` holder class recorded in reference-set table order (ADR-0209 Q26).
internal class MetadataExtensionHolderEntry {
    private var methodIndex MetadataExtensionMethodIndex?

    internal init(holder MetadataTypeSymbol, namespaceName string, ordinal int32) {
        Holder = holder
        Namespace = namespaceName
        Ordinal = ordinal
    }

    /// Gets the static extension-holder type symbol.
    internal prop Holder MetadataTypeSymbol

    /// Gets the namespace of [`Holder`](cref) in reflection spelling.
    internal prop Namespace string

    /// Gets the deterministic position of this holder in reference-set table order.
    internal prop Ordinal int32

    /// Gets the lazily built index of extension methods declared by [`Holder`](cref).
    internal prop MethodIndex MetadataExtensionMethodIndex {
        get {
            let existing = Volatile.Read(&methodIndex)
            if existing != nil {
                return existing
            }
            let created = MetadataExtensionMethodIndex.Build(Holder)
            return Interlocked.CompareExchange(&methodIndex, created, nil) ?? created
        }
    }
}

/// Per-holder index of static `[Extension]` methods and C# 14/15 extension-block extra instance methods (ADR-0209 Q26).
internal class MetadataExtensionMethodIndex {
    private let methodsByName Dictionary[string, ImmutableArray[MetadataMethodSymbol]]

    private init(
        allMethods ImmutableArray[MetadataMethodSymbol],
        methodsByName Dictionary[string, ImmutableArray[MetadataMethodSymbol]]
    ) {
        AllMethods = allMethods
        this.methodsByName = methodsByName
    }

    /// Gets all extension methods declared by the holder in table order, followed by extra extension-block methods.
    internal prop AllMethods ImmutableArray[MetadataMethodSymbol]

    /// Gets extension methods matching [`name`](paramref) (metadata name or emitted identifier) in deterministic order.
    internal func GetMethods(name string) ImmutableArray[MetadataMethodSymbol] -> if methodsByName.TryGetValue(
        name,
        out var result
    ) {
        result
    } else {
        ImmutableArray[MetadataMethodSymbol].Empty
    }

    shared {
        /// Builds the extension-method index of [`holder`](paramref) directly from metadata handles.
        internal func Build(holder MetadataTypeSymbol) MetadataExtensionMethodIndex {
            let index = holder.MemberIndex
            let scopeCount = index.Properties.Length + index.Fields.Length + index.Events.Length + index.Methods.Length
            let scopeNames = [scopeCount]string
            var pos = 0
            for prop in index.Properties {
                scopeNames[pos++] = prop.Name
            }
            for field in index.Fields {
                scopeNames[pos++] = field.Name
            }
            for event_ in index.Events {
                scopeNames[pos++] = event_.Name
            }
            for method in index.Methods {
                scopeNames[pos++] = method.Name
            }

            let allBuilder = ImmutableArray.CreateBuilder[MetadataMethodSymbol]()
            let buckets = Dictionary[string, List[MetadataMethodSymbol]](StringComparer.Ordinal)
            let seen = HashSet[MethodDefinitionHandle]()
            for method in index.Methods {
                if (method.Flags & MethodAttributes.Static) == 0 || !method.IsExtension {
                    continue
                }
                seen.Add(method.Handle)
                allBuilder.Add(method)
                AddCandidate(buckets, method, scopeNames)
            }
            // Merge C# 14/15 extension-block instance methods not carrying `[Extension]` directly (#6335).
            let blockMembers = holder.Module.Set.GetExtensionBlockMembers(holder)
            for extra in blockMembers.ExtraInstanceMethods {
                if !seen.Add(extra.Handle) {
                    continue
                }
                allBuilder.Add(extra)
                AddCandidate(buckets, extra, scopeNames)
            }
            let frozen = Dictionary[string, ImmutableArray[MetadataMethodSymbol]](buckets.Count, StringComparer.Ordinal)
            for pair in buckets {
                frozen[pair.Key] = pair.Value.ToImmutableArray()
            }
            return MetadataExtensionMethodIndex(allBuilder.ToImmutable(), frozen)
        }

        private func AddCandidate(
            buckets Dictionary[string, List[MetadataMethodSymbol]],
            method MetadataMethodSymbol,
            scopeNames[]string
        ) {
            AddBucket(buckets, method.Name, method)
            let emittedName = SyntaxFacts.GetEmittedIdentifier(method.Name, IdentifierNameContext.General, scopeNames)
            if emittedName != method.Name {
                AddBucket(buckets, emittedName, method)
            }
        }

        private func AddBucket(
            buckets Dictionary[string, List[MetadataMethodSymbol]],
            name string,
            method MetadataMethodSymbol
        ) {
            if !buckets.TryGetValue(name, out var bucket) {
                bucket = List[MetadataMethodSymbol]()
                buckets[name] = bucket
            }
            bucket.Add(method)
        }
    }
}

/// Whole-set handle-backed index of imported static `[Extension]` holder classes (ADR-0209 Q26).
/// @remarks Consumer-independent and cached once on (cref:ReferenceImageSet) (ADR-0209 section 7c).
/// Consumer visibility filtering is applied per query through (cref:MetadataAccessibility).
internal class MetadataExtensionHolderIndex {
    private let entriesByNamespace Dictionary[string, ImmutableArray[MetadataExtensionHolderEntry]]
    private let entriesByHolder Dictionary[MetadataTypeSymbol, MetadataExtensionHolderEntry]

    private init(
        allHolders ImmutableArray[MetadataExtensionHolderEntry],
        entriesByNamespace Dictionary[string, ImmutableArray[MetadataExtensionHolderEntry]],
        entriesByHolder Dictionary[MetadataTypeSymbol, MetadataExtensionHolderEntry]
    ) {
        AllHolders = allHolders
        this.entriesByNamespace = entriesByNamespace
        this.entriesByHolder = entriesByHolder
    }

    /// Gets every imported static `[Extension]` holder across all searched modules, in reference-set table order.
    internal prop AllHolders ImmutableArray[MetadataExtensionHolderEntry]

    /// Gets all holder entries declared in [`namespaceName`](paramref), in reference-set table order.
    internal func GetEntries(namespaceName string) ImmutableArray[
        MetadataExtensionHolderEntry
    ] -> if entriesByNamespace.TryGetValue(namespaceName, out var result) {
        result
    } else {
        ImmutableArray[MetadataExtensionHolderEntry].Empty
    }

    /// Gets all static `[Extension]` holder types declared in [`namespaceName`](paramref), in reference-set table order.
    internal func GetHolders(namespaceName string) ImmutableArray[MetadataTypeSymbol] {
        let entries = GetEntries(namespaceName)
        if entries.IsEmpty {
            return ImmutableArray[MetadataTypeSymbol].Empty
        }
        let builder = ImmutableArray.CreateBuilder[MetadataTypeSymbol](entries.Length)
        for entry in entries {
            builder.Add(entry.Holder)
        }
        return builder.MoveToImmutable()
    }

    /// Gets visible static `[Extension]` holder types in [`namespaceName`](paramref) for [`consumerAssemblyName`](paramref).
    internal func GetVisibleHolders(namespaceName string, consumerAssemblyName string?) ImmutableArray[
        MetadataTypeSymbol
    ] {
        let entries = GetEntries(namespaceName)
        if entries.IsEmpty {
            return ImmutableArray[MetadataTypeSymbol].Empty
        }
        let builder = ImmutableArray.CreateBuilder[MetadataTypeSymbol]()
        for entry in entries {
            if MetadataAccessibility.IsTypeAccessibleTo(entry.Holder, consumerAssemblyName) {
                builder.Add(entry.Holder)
            }
        }
        return builder.ToImmutable()
    }

    /// Gets visible static `[Extension]` holder types across [`namespaces`](paramref), merged into deterministic
    /// reference-set table order.
    internal func GetVisibleHolders(namespaces IEnumerable[string], consumerAssemblyName string?) ImmutableArray[
        MetadataTypeSymbol
    ] {
        let seenNamespaces = HashSet[string](StringComparer.Ordinal)
        let merged = List[MetadataExtensionHolderEntry]()
        for namespaceName in namespaces {
            if string.IsNullOrEmpty(namespaceName) || !seenNamespaces.Add(namespaceName) {
                continue
            }
            for entry in GetEntries(namespaceName) {
                merged.Add(entry)
            }
        }
        if merged.Count == 0 {
            return ImmutableArray[MetadataTypeSymbol].Empty
        }
        merged.Sort(
            (left MetadataExtensionHolderEntry, right MetadataExtensionHolderEntry) -> left.Ordinal.CompareTo(
                right.Ordinal
            )
        )
        let builder = ImmutableArray.CreateBuilder[MetadataTypeSymbol](merged.Count)
        for entry in merged {
            if MetadataAccessibility.IsTypeAccessibleTo(entry.Holder, consumerAssemblyName) {
                builder.Add(entry.Holder)
            }
        }
        return builder.ToImmutable()
    }

    /// Gets extension methods named [`methodName`](paramref) on [`holder`](paramref), in deterministic order.
    internal func GetExtensionMethods(holder MetadataTypeSymbol, methodName string) ImmutableArray[
        MetadataMethodSymbol
    ] {
        if entriesByHolder.TryGetValue(holder, out var entry) {
            return entry.MethodIndex.GetMethods(methodName)
        }
        return MetadataExtensionMethodIndex.Build(holder).GetMethods(methodName)
    }

    /// Gets visible extension methods named [`methodName`](paramref) with at least one parameter on [`holder`](paramref).
    internal func GetVisibleExtensionMethods(
        holder MetadataTypeSymbol,
        methodName string,
        consumerAssemblyName string?
    ) ImmutableArray[MetadataMethodSymbol] {
        let candidates = GetExtensionMethods(holder, methodName)
        if candidates.IsEmpty {
            return ImmutableArray[MetadataMethodSymbol].Empty
        }
        let includeInternal = MetadataAccessibility.GrantsInternalAccessTo(holder.Module, consumerAssemblyName)
        let reader = holder.Module.Reader
        let builder = ImmutableArray.CreateBuilder[MetadataMethodSymbol]()
        for method in candidates {
            if !MetadataAccessibility.IsVisible(method, includeInternal) {
                continue
            }
            let signature = reader.GetMethodDefinition(method.Handle).Signature
            if MetadataAttributes.MethodSignatureParameterCount(reader, signature) > 0 {
                builder.Add(method)
            }
        }
        return builder.ToImmutable()
    }

    shared {
        /// Scans all searched modules of [`set`](paramref) in deterministic `(module, TypeDef row)` order.
        internal func Build(set ReferenceImageSet) MetadataExtensionHolderIndex {
            let allBuilder = ImmutableArray.CreateBuilder[MetadataExtensionHolderEntry]()
            let buckets = Dictionary[string, List[MetadataExtensionHolderEntry]](StringComparer.Ordinal)
            let byHolder = Dictionary[MetadataTypeSymbol, MetadataExtensionHolderEntry](
                ReferenceEqualityComparer.Instance
            )
            var ordinal int32 = 0
            for var m = 0; m < set.SearchedCount; m++ {
                let module = set.Modules[m]
                let reader = module.Reader
                for handle in reader.TypeDefinitions {
                    let definition = reader.GetTypeDefinition(handle)
                    let attributes = definition.Attributes
                    // Top-level static classes only: non-nested, non-interface, abstract, and sealed.
                    if (attributes & TypeAttributes.VisibilityMask) > TypeAttributes.Public {
                        continue
                    }
                    if (
                        attributes & (
                            TypeAttributes.ClassSemanticsMask | TypeAttributes.Abstract | TypeAttributes.Sealed
                        )
                    ) !=
                    (TypeAttributes.Class | TypeAttributes.Abstract | TypeAttributes.Sealed) {
                        continue
                    }
                    if definition.Namespace.IsNil {
                        continue
                    }
                    let rawNamespace = reader.GetString(definition.Namespace)
                    if rawNamespace.Length == 0 {
                        continue
                    }
                    if !MetadataAttributes.HasAttribute(
                        reader,
                        handle,
                        MetadataAttributes.CompilerServicesNamespace,
                        MetadataAttributes.ExtensionName
                    ) {
                        continue
                    }
                    let symbol = module.GetTypeSymbol(handle)
                    // Match MemberLookup's IsStaticClass load-failure guard (ADR-0209 table 7b, Q4/Q26).
                    if !symbol.IsBaseChainComplete || symbol.Kinds.IsValueType {
                        continue
                    }
                    let namespaceName = MetadataTypeNameReader.Escape(rawNamespace)
                    let entry = MetadataExtensionHolderEntry(symbol, namespaceName, ordinal)
                    ordinal++
                    allBuilder.Add(entry)
                    byHolder[symbol] = entry
                    if !buckets.TryGetValue(namespaceName, out var bucket) {
                        bucket = List[MetadataExtensionHolderEntry]()
                        buckets[namespaceName] = bucket
                    }
                    bucket.Add(entry)
                }
            }
            let frozen = Dictionary[string, ImmutableArray[MetadataExtensionHolderEntry]](
                buckets.Count,
                StringComparer.Ordinal
            )
            for pair in buckets {
                frozen[pair.Key] = pair.Value.ToImmutableArray()
            }
            return MetadataExtensionHolderIndex(allBuilder.ToImmutable(), frozen, byHolder)
        }
    }
}
