// <copyright file="MetadataMemberLookup.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.IO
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
                if MetadataMemberLookup.IsConstructorMethod(method) {
                    if method.Name == ".ctor" {
                        constructorsBuilder.Add(method)
                    } else {
                        staticConstructorsBuilder.Add(method)
                    }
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
                // Read only the signature parameter count; skip indexer classification on a truncated header
                // so one malformed property never blocks unrelated members in this index.
                if TryReadDeclaredParameterCount(reader, handle, out var declaredParams) && declaredParams > 0 {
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

        private func TryReadDeclaredParameterCount(
            reader MetadataReader,
            handle PropertyDefinitionHandle,
            out parameterCount int32
        ) bool {
            parameterCount = 0
            try {
                parameterCount = MetadataMembers.DeclaredParameterCount(reader, handle)
                return true
            } catch (BadImageFormatException) {
                return false
            }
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

/// `ICustomAttributeTypeProvider` backed by a (cref:MetadataModule) and its (cref:ReferenceImageSet)
/// so (cref:CustomAttribute.DecodeValue) shares the exact ECMA-335 decoder used by `MetadataLoadContext`
/// (ADR-0209 sections 5 and 6).
internal class MetadataCustomAttributeTypeProvider : ICustomAttributeTypeProvider[TypeSymbol?] {
    private let module MetadataModule

    internal init(module MetadataModule) {
        this.module = module
    }

    func GetPrimitiveType(typeCode PrimitiveTypeCode) TypeSymbol? -> MetadataSignatureDecoder.BuiltIn(typeCode)

    func GetSZArrayType(elementType TypeSymbol?) TypeSymbol? {
        if elementType == nil {
            throw BadImageFormatException("Custom attribute array element type is null.")
        }
        return module.Set.GetArray(elementType)
    }

    func GetSystemType() TypeSymbol? {
        if module.Set.WellKnown.TryGet("System.Type") is {} resolved && resolved.IsResolved {
            return module.Set.GetTypeSymbol(resolved)!!
        }
        throw TypeLoadException("Could not resolve System.Type.")
    }

    func IsSystemType(type TypeSymbol?) bool -> type is MetadataTypeSymbol def &&
        def.Module.IsCoreLibrary &&
        def.FullName == "System.Type"

    func GetTypeFromDefinition(
        reader MetadataReader,
        handle TypeDefinitionHandle,
        rawTypeKind uint8
    ) TypeSymbol? -> module.GetTypeSymbol(handle)

    func GetTypeFromReference(reader MetadataReader, handle TypeReferenceHandle, rawTypeKind uint8) TypeSymbol? {
        let resolved = module.Set.ResolveTypeReference(module, handle)
        if !resolved.IsResolved {
            throw TypeLoadException("Could not resolve custom attribute type reference: " + resolved.FullName)
        }
        return module.Set.GetTypeSymbol(resolved)!!
    }

    func GetTypeFromSerializedName(name string?) TypeSymbol? {
        if name == nil {
            return nil
        }
        if name.Length == 0 {
            throw BadImageFormatException("Custom attribute serialized type name is empty.")
        }
        if !TypeName.TryParse(name.AsSpan(), out var parsed, UnlimitedTypeNameOptions) {
            throw BadImageFormatException("Custom attribute serialized type name is malformed: " + name)
        }
        return ResolveParsedTypeName(parsed)
    }

    func GetUnderlyingEnumType(type TypeSymbol?) PrimitiveTypeCode {
        let definition = if type is ConstructedMetadataTypeSymbol constructed {
            constructed.Definition
        } else {
            type
        }
        if definition is not MetadataTypeSymbol enumSymbol || !enumSymbol.Kinds.IsEnum {
            throw BadImageFormatException("Custom attribute enum type is not an enum.")
        }
        var instanceField MetadataFieldSymbol? = nil
        for field in enumSymbol.Fields {
            if (field.Flags & FieldAttributes.Static) != 0 {
                continue
            }
            if instanceField != nil {
                throw BadImageFormatException("Custom attribute enum declares multiple instance fields.")
            }
            instanceField = field
        }
        if instanceField == nil {
            throw BadImageFormatException("Custom attribute enum declares no instance field.")
        }
        let fieldType = instanceField.FieldType
        if MetadataTypeKeys.ContainsMissing(fieldType) {
            throw BadImageFormatException("Custom attribute enum field type references a missing type.")
        }
        let underlying = MetadataMemberLookup.StripModifiers(fieldType)
        if TryMapEnumUnderlyingType(underlying, out var code) {
            return code
        }
        throw BadImageFormatException("Custom attribute enum has an unsupported underlying type.")
    }

    // Matches MLC v9.0.0 EcmaHelpers.GetEnumUnderlyingPrimitiveTypeCode: accepts both built-in
    // primitive encodings and named core-library VALUETYPE TypeRefs (e.g. System.Int32).
    private func TryMapEnumUnderlyingType(type TypeSymbol, out code PrimitiveTypeCode) bool {
        if object.ReferenceEquals(type, TypeSymbol.Bool) {
            code = PrimitiveTypeCode.Boolean
            return true
        }
        if object.ReferenceEquals(type, TypeSymbol.Char) {
            code = PrimitiveTypeCode.Char
            return true
        }
        if object.ReferenceEquals(type, TypeSymbol.Int8) {
            code = PrimitiveTypeCode.SByte
            return true
        }
        if object.ReferenceEquals(type, TypeSymbol.UInt8) {
            code = PrimitiveTypeCode.Byte
            return true
        }
        if object.ReferenceEquals(type, TypeSymbol.Int16) {
            code = PrimitiveTypeCode.Int16
            return true
        }
        if object.ReferenceEquals(type, TypeSymbol.UInt16) {
            code = PrimitiveTypeCode.UInt16
            return true
        }
        if object.ReferenceEquals(type, TypeSymbol.Int32) {
            code = PrimitiveTypeCode.Int32
            return true
        }
        if object.ReferenceEquals(type, TypeSymbol.UInt32) {
            code = PrimitiveTypeCode.UInt32
            return true
        }
        if object.ReferenceEquals(type, TypeSymbol.Int64) {
            code = PrimitiveTypeCode.Int64
            return true
        }
        if object.ReferenceEquals(type, TypeSymbol.UInt64) {
            code = PrimitiveTypeCode.UInt64
            return true
        }
        if object.ReferenceEquals(type, TypeSymbol.NInt) {
            code = PrimitiveTypeCode.IntPtr
            return true
        }
        if object.ReferenceEquals(type, TypeSymbol.NUInt) {
            code = PrimitiveTypeCode.UIntPtr
            return true
        }
        if type is MetadataTypeSymbol coreSymbol {
            let set = coreSymbol.Module.Set
            if set.IsWellKnown(coreSymbol.Module, coreSymbol.Handle, SpecialType.Boolean) {
                code = PrimitiveTypeCode.Boolean
                return true
            }
            if set.IsWellKnown(coreSymbol.Module, coreSymbol.Handle, SpecialType.Char) {
                code = PrimitiveTypeCode.Char
                return true
            }
            if set.IsWellKnown(coreSymbol.Module, coreSymbol.Handle, SpecialType.SByte) {
                code = PrimitiveTypeCode.SByte
                return true
            }
            if set.IsWellKnown(coreSymbol.Module, coreSymbol.Handle, SpecialType.Byte) {
                code = PrimitiveTypeCode.Byte
                return true
            }
            if set.IsWellKnown(coreSymbol.Module, coreSymbol.Handle, SpecialType.Int16) {
                code = PrimitiveTypeCode.Int16
                return true
            }
            if set.IsWellKnown(coreSymbol.Module, coreSymbol.Handle, SpecialType.UInt16) {
                code = PrimitiveTypeCode.UInt16
                return true
            }
            if set.IsWellKnown(coreSymbol.Module, coreSymbol.Handle, SpecialType.Int32) {
                code = PrimitiveTypeCode.Int32
                return true
            }
            if set.IsWellKnown(coreSymbol.Module, coreSymbol.Handle, SpecialType.UInt32) {
                code = PrimitiveTypeCode.UInt32
                return true
            }
            if set.IsWellKnown(coreSymbol.Module, coreSymbol.Handle, SpecialType.Int64) {
                code = PrimitiveTypeCode.Int64
                return true
            }
            if set.IsWellKnown(coreSymbol.Module, coreSymbol.Handle, SpecialType.UInt64) {
                code = PrimitiveTypeCode.UInt64
                return true
            }
            if set.IsWellKnown(coreSymbol.Module, coreSymbol.Handle, SpecialType.IntPtr) {
                code = PrimitiveTypeCode.IntPtr
                return true
            }
            if set.IsWellKnown(coreSymbol.Module, coreSymbol.Handle, SpecialType.UIntPtr) {
                code = PrimitiveTypeCode.UIntPtr
                return true
            }
        }
        code = default(PrimitiveTypeCode)
        return false
    }

    // Iterative post-order evaluation keeps deep jagged arrays and nested generics O(1) in call-stack depth.
    private func ResolveParsedTypeName(root TypeName) TypeSymbol {
        let work = Stack[(TypeName, bool)]()
        let values = Stack[TypeSymbol]()
        work.Push((root, false))
        while work.Count > 0 {
            let entry = work.Pop()
            let node = entry.Item1
            let expanded = entry.Item2
            if !expanded {
                if node.IsPointer || node.IsByRef || node.IsSZArray || node.IsVariableBoundArrayType {
                    work.Push((node, true))
                    work.Push((node.GetElementType(), false))
                } else if node.IsConstructedGenericType {
                    work.Push((node, true))
                    let genericArgs = node.GetGenericArguments()
                    for var i = genericArgs.Length - 1; i >= 0; i-- {
                        work.Push((genericArgs[i], false))
                    }
                    work.Push((node.GetGenericTypeDefinition(), false))
                } else {
                    values.Push(ResolveLeafTypeName(node))
                }
                continue
            }
            if node.IsPointer {
                values.Push(PointerTypeSymbol.Get(values.Pop()))
            } else if node.IsByRef {
                values.Push(ByRefTypeSymbol.Get(values.Pop()))
            } else if node.IsSZArray {
                values.Push(module.Set.GetArray(values.Pop()))
            } else if node.IsVariableBoundArrayType {
                let element = values.Pop()
                let rank = node.GetArrayRank()
                values.Push(
                    if rank == 1 {
                        module.Set.GetNonVectorArray(element)
                    } else {
                        RectangularArrayTypeSymbol.Get(element, rank)
                    }
                )
            } else if node.IsConstructedGenericType {
                let genericCount = node.GetGenericArguments().Length
                let args = [genericCount]TypeSymbol
                for var i = genericCount - 1; i >= 0; i-- {
                    args[i] = values.Pop()
                }
                let definition = values.Pop()
                if definition is not MetadataTypeSymbol metaDef {
                    throw TypeLoadException("Custom attribute generic definition is not a metadata type.")
                }
                if genericCount != metaDef.GenericParameters.Length {
                    throw TypeLoadException("Custom attribute generic argument count mismatch.")
                }
                values.Push(module.Set.GetConstructed(metaDef, ImmutableArray.Create(args)))
            }
        }
        return values.Pop()
    }

    private func ResolveLeafTypeName(typeName TypeName) TypeSymbol {
        let fullName = typeName.FullName
        let asmName = typeName.AssemblyName?.Name
        if !string.IsNullOrEmpty(asmName) {
            let resolved = module.Set.TryResolveNameInAssembly(asmName, fullName)
            if resolved == nil || !resolved.IsResolved {
                throw TypeLoadException("Could not resolve serialized type: " + fullName + ", " + asmName)
            }
            return module.Set.GetTypeSymbol(resolved)!!
        }
        // Unqualified serialized names resolve only in the declaring assembly, matching MetadataLoadContext.
        if module.TryGetDefinition(fullName, out var localHandle) {
            return module.GetTypeSymbol(localHandle)
        }
        if module.Set.TryResolveNameInAssembly(module.Identity.Name, fullName) is {} forwarded && forwarded.IsResolved {
            return module.Set.GetTypeSymbol(forwarded)!!
        }
        throw TypeLoadException("Could not resolve serialized type: " + fullName)
    }

    shared {
        private let UnlimitedTypeNameOptions TypeNameParseOptions = CreateUnlimitedTypeNameOptions()

        private func CreateUnlimitedTypeNameOptions() TypeNameParseOptions {
            let options = TypeNameParseOptions()
            options.MaxNodes = int32.MaxValue
            return options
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

    /// Reads normalized friend assembly names from `[assembly: InternalsVisibleToAttribute]` rows using
    /// (cref:CustomAttribute.DecodeValue). Any unresolvable assembly attribute type or decode failure on
    /// `InternalsVisibleToAttribute` or `AssemblyMetadataAttribute` denies all external friends, matching
    /// (cref:ImportedAssemblySemantics.ReadAssemblySemantics) (ADR-0209 section 6, table 7b Q12).
    internal func ReadFriendAssemblies(module MetadataModule) ImmutableHashSet[string] {
        let reader = module.Reader
        let builder = ImmutableHashSet.CreateBuilder[string](StringComparer.Ordinal)
        var provider MetadataCustomAttributeTypeProvider? = nil
        try {
            for handle in reader.GetAssemblyDefinition().GetCustomAttributes() {
                let attribute = reader.GetCustomAttribute(handle)
                // ImportedAssemblySemantics reads every assembly attribute's AttributeType; any unresolvable
                // or malformed attribute dependency aborts the scan and denies all external friends.
                if !TryResolveAttributeType(module, attribute.Constructor, out var attributeType) {
                    return ImmutableHashSet[string].Empty
                }
                let isIvt = IsResolvedAttribute(
                    attributeType,
                    MetadataAttributes.CompilerServicesNamespace,
                    MetadataAttributes.InternalsVisibleToName
                )
                let isAsmMeta = !isIvt &&
                    IsResolvedAttribute(
                        attributeType,
                        MetadataAttributes.ReflectionNamespace,
                        MetadataAttributes.AssemblyMetadataName
                    )
                if !isIvt && !isAsmMeta {
                    continue
                }
                provider ??= MetadataCustomAttributeTypeProvider(module)
                let decoded = attribute.DecodeValue(provider)
                if isIvt && decoded.FixedArguments.Length > 0 && decoded.FixedArguments[0].Value is string rawName {
                    let normalized = NormalizeAssemblyName(rawName)
                    if !string.IsNullOrEmpty(normalized) {
                        builder.Add(normalized)
                    }
                }
            }
        } catch (ex Exception) when ex is BadImageFormatException ||
            ex is TypeLoadException ||
            ex is FileNotFoundException ||
            ex is FileLoadException ||
            ex is InvalidOperationException ||
            ex is ArgumentException {
            return ImmutableHashSet[string].Empty
        }
        return builder.ToImmutable()
    }

    internal func TryResolveAttributeType(
        module MetadataModule,
        constructor EntityHandle,
        out resolvedType TypeSymbol?
    ) bool {
        resolvedType = nil
        let reader = module.Reader
        if constructor.Kind == HandleKind.MethodDefinition {
            let declaring = reader.GetMethodDefinition(cast[MethodDefinitionHandle](constructor)).GetDeclaringType()
            if declaring.IsNil {
                return false
            }
            resolvedType = module.GetTypeSymbol(declaring)
            return true
        }
        if constructor.Kind != HandleKind.MemberReference {
            return false
        }
        let parent = reader.GetMemberReference(cast[MemberReferenceHandle](constructor)).Parent
        if parent.Kind == HandleKind.TypeDefinition {
            resolvedType = module.GetTypeSymbol(cast[TypeDefinitionHandle](parent))
            return true
        }
        if parent.Kind == HandleKind.TypeReference {
            let resolved = module.Set.ResolveTypeReference(module, cast[TypeReferenceHandle](parent))
            if !resolved.IsResolved {
                return false
            }
            resolvedType = module.Set.GetTypeSymbol(resolved)
            return resolvedType != nil
        }
        if parent.Kind == HandleKind.TypeSpecification {
            let decoded = module.Decoder.Decode(
                parent,
                MetadataGenericContext(ImmutableArray[TypeSymbol].Empty, ImmutableArray[TypeSymbol].Empty)
            )
            if MetadataTypeKeys.ContainsMissing(decoded) {
                return false
            }
            resolvedType = decoded
            return true
        }
        return false
    }

    internal func IsResolvedAttribute(
        attributeType TypeSymbol?,
        namespaceName string,
        typeName string
    ) bool -> attributeType != nil &&
        MetadataMemberLookup.StripModifiers(attributeType) is MetadataTypeSymbol def &&
        def.EnclosingType == nil &&
        string.Equals(def.Namespace, namespaceName, StringComparison.Ordinal) && string.Equals(
        def.Name,
        typeName,
        StringComparison.Ordinal
    )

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
        var kinds MetadataTypeKinds
        var isBaseChainComplete bool
        try {
            kinds = type.Kinds
            isBaseChainComplete = type.IsBaseChainComplete
        } catch (ex Exception) when ex is BadImageFormatException ||
            ex is ArgumentException ||
            ex is InvalidOperationException {
            return nil
        }
        if !isBaseChainComplete || !kinds.IsDelegate || kinds.IsInterface {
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
        var signature MetadataMethodSignature
        try {
            signature = invoke.Signature
        } catch (ex Exception) when ex is BadImageFormatException ||
            ex is ArgumentException ||
            ex is InvalidOperationException {
            return false
        }
        if signature.ContainsMissing {
            return false
        }
        let builder = ImmutableArray.CreateBuilder[TypeSymbol](signature.Parameters.Length)
        for parameter in signature.Parameters {
            let unwrapped = StripModifiers(parameter.Type)
            builder.Add(
                if unwrapped is ByRefTypeSymbol byRef {
                    StripModifiers(byRef.PointeeType)
                } else {
                    unwrapped
                }
            )
        }
        parameterTypes = builder.MoveToImmutable()
        returnType = StripModifiers(signature.ReturnType)
        return true
    }

    /// Tells whether [`method`](paramref)'s signature decodes cleanly with no (cref:MissingTypeSymbol) in its
    /// return type or any parameter type (ADR-0209 table 7b, Q6/Q26).
    internal func HasCompleteReadableSignature(method MetadataMethodSymbol) bool {
        try {
            return !method.Signature.ContainsMissing
        } catch (ex Exception) when ex is BadImageFormatException ||
            ex is ArgumentException ||
            ex is InvalidOperationException {
            return false
        }
    }

    /// Selects the primary accessor (`Getter ?? Setter`) of [`property`](paramref), filtering out private accessors
    /// when [`isInherited`](paramref) is `true` to match MLC v9.0.0 `RoProperty` + `Helpers.FilterInheritedAccessor`.
    internal func SelectPropertyAccessor(property MetadataPropertySymbol, isInherited bool) MetadataMethodSymbol? {
        let module = property.Owner.Module
        if !property.Getter.IsNil {
            let getter = module.GetMethodSymbol(property.Getter)
            if !isInherited || (getter.Flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Private {
                return getter
            }
        }
        if !property.Setter.IsNil {
            let setter = module.GetMethodSymbol(property.Setter)
            if !isInherited || (setter.Flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Private {
                return setter
            }
        }
        return nil
    }

    /// Tells whether [`property`](paramref)'s signature and selected accessor (`Getter ?? Setter`, filtered for
    /// inherited private accessors when [`isInherited`](paramref) is `true` to match MLC `RoProperty.GetIndexParameters`)
    /// decode cleanly with no (cref:MissingTypeSymbol) (ADR-0209 table 7b, Q6/Q26).
    internal func HasCompleteReadableSignature(property MetadataPropertySymbol, isInherited bool = false) bool {
        try {
            if property.Signature.ContainsMissing {
                return false
            }
            let accessor = SelectPropertyAccessor(property, isInherited)
            if accessor == nil {
                return false
            }
            return HasCompleteReadableSignature(accessor)
        } catch (ex Exception) when ex is BadImageFormatException ||
            ex is ArgumentException ||
            ex is InvalidOperationException {
            return false
        }
    }

    /// Tells whether [`field`](paramref)'s type decodes cleanly with no (cref:MissingTypeSymbol)
    /// (ADR-0209 table 7b, Q6/Q26).
    internal func HasCompleteReadableSignature(field MetadataFieldSymbol) bool {
        try {
            return !MetadataTypeKeys.ContainsMissing(field.FieldType)
        } catch (ex Exception) when ex is BadImageFormatException ||
            ex is ArgumentException ||
            ex is InvalidOperationException {
            return false
        }
    }

    /// Tells whether [`eventSymbol`](paramref)'s handler type decodes cleanly with no (cref:MissingTypeSymbol)
    /// (ADR-0209 table 7b, Q6/Q26).
    internal func HasCompleteReadableSignature(eventSymbol MetadataEventSymbol) bool {
        try {
            return !MetadataTypeKeys.ContainsMissing(eventSymbol.HandlerType)
        } catch (ex Exception) when ex is BadImageFormatException ||
            ex is ArgumentException ||
            ex is InvalidOperationException {
            return false
        }
    }

    /// Tells whether [`entity`](paramref) carries a resolved `[System.Runtime.CompilerServices.ExtensionAttribute]`
    /// before any unresolvable or malformed custom attribute in metadata table order, matching
    /// `MemberLookup.HasExtensionAttribute` under `MetadataLoadContext` (ADR-0209 Q26).
    internal func HasResolvedExtensionAttribute(module MetadataModule, entity EntityHandle) bool {
        if entity.IsNil {
            return false
        }
        let reader = module.Reader
        try {
            for handle in reader.GetCustomAttributes(entity) {
                let attribute = reader.GetCustomAttribute(handle)
                if !MetadataAccessibility.TryResolveAttributeType(
                    module,
                    attribute.Constructor,
                    out var attributeType
                ) {
                    return false
                }
                if MetadataAccessibility.IsResolvedAttribute(
                    attributeType,
                    MetadataAttributes.CompilerServicesNamespace,
                    MetadataAttributes.ExtensionName
                ) {
                    return true
                }
            }
        } catch (ex Exception) when ex is BadImageFormatException ||
            ex is TypeLoadException ||
            ex is FileNotFoundException ||
            ex is FileLoadException ||
            ex is InvalidOperationException ||
            ex is ArgumentException {
            return false
        }
        return false
    }

    // Matches MLC v9.0.0 EcmaHelpers.IsConstructor used by GetConstructors / GetMethods.
    internal func IsConstructorMethod(method MetadataMethodSymbol) bool -> (
        method.Flags & (MethodAttributes.SpecialName | MethodAttributes.RTSpecialName)
    ) == (MethodAttributes.SpecialName | MethodAttributes.RTSpecialName) &&
        (method.Name == ".ctor" || method.Name == ".cctor")

    internal func StripModifiers(type TypeSymbol) TypeSymbol {
        var current = type
        while current is MetadataModifiedTypeSymbol modified {
            current = modified.Unmodified
        }
        return current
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
            var readableScopeNames List[string]? = nil
            let allBuilder = ImmutableArray.CreateBuilder[MetadataMethodSymbol]()
            let buckets = Dictionary[string, List[MetadataMethodSymbol]](StringComparer.Ordinal)
            let seen = HashSet[MethodDefinitionHandle]()
            for method in index.Methods {
                if MetadataMemberLookup.IsConstructorMethod(method) ||
                    (method.Flags & MethodAttributes.Static) == 0 ||
                    !MetadataMemberLookup.HasResolvedExtensionAttribute(holder.Module, method.Handle) {
                    continue
                }
                seen.Add(method.Handle)
                allBuilder.Add(method)
                AddCandidate(buckets, method, holder, &readableScopeNames)
            }
            // Merge C# 14/15 extension-block instance methods not carrying `[Extension]` directly (#6335).
            let blockMembers = holder.Module.Set.GetExtensionBlockMembers(holder)
            for extra in blockMembers.ExtraInstanceMethods {
                if !seen.Add(extra.Handle) {
                    continue
                }
                allBuilder.Add(extra)
                AddCandidate(buckets, extra, holder, &readableScopeNames)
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
            holder MetadataTypeSymbol,
            ref readableScopeNames List[string]?
        ) {
            AddBucket(buckets, method.Name, method)
            if !SyntaxFacts.IsReservedIdentifier(method.Name, IdentifierNameContext.General) {
                return
            }
            readableScopeNames ??= BuildReadableScopeNames(holder)
            let emittedName = SyntaxFacts.GetEmittedIdentifier(
                method.Name,
                IdentifierNameContext.General,
                readableScopeNames
            )
            if emittedName != method.Name {
                AddBucket(buckets, emittedName, method)
            }
        }

        // Matches MemberLookup.BuildImportedExtensionIndex (`SafeGetProperties`/`SafeGetFields`/
        // `SafeGetEvents`/`SafeGetMethods` with Public | NonPublic | Static | Instance, without
        // FlattenHierarchy): applies MLC hiding before readability filtering on complete chains,
        // and matches `ClrTypeUtilities.SafeEnumerate`'s `DeclaredOnly` fallback on incomplete chains.
        internal func BuildReadableScopeNames(holder MetadataTypeSymbol) List[string] {
            let chain = List[MetadataTypeSymbol]()
            let isCompleteChain = CollectReachableBaseChain(holder, chain)
            let names = List[string]()
            CollectPropertyScopeNames(chain, isCompleteChain, names)
            CollectFieldScopeNames(chain, isCompleteChain, names)
            CollectEventScopeNames(chain, isCompleteChain, names)
            CollectMethodScopeNames(chain, isCompleteChain, names)
            return names
        }

        private func CollectReachableBaseChain(holder MetadataTypeSymbol, chain List[MetadataTypeSymbol]) bool {
            let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
            var current MetadataTypeSymbol? = holder
            while current != nil {
                if !visited.Add(current) {
                    return false
                }
                chain.Add(current)
                try {
                    let resolved = current.BaseDefinition
                    if resolved == nil {
                        return true
                    }
                    if !resolved.IsResolved || MetadataTypeKeys.ContainsMissing(current.BaseType) {
                        return false
                    }
                    current = current.Module.Set.GetTypeSymbol(resolved)
                } catch (ex Exception) when ex is BadImageFormatException ||
                    ex is ArgumentException ||
                    ex is InvalidOperationException {
                    return false
                }
            }
            return true
        }

        private func CollectFieldScopeNames(chain List[MetadataTypeSymbol], isCompleteChain bool, names List[string]) {
            for var level = 0; level < chain.Count; level++ {
                let includeAll = !isCompleteChain || level == 0
                for field in chain[level].MemberIndex.Fields {
                    if (includeAll || IsInheritedInstanceField(field.Flags)) &&
                        MetadataMemberLookup.HasCompleteReadableSignature(field) {
                        names.Add(field.Name)
                    }
                }
            }
        }

        private func CollectEventScopeNames(chain List[MetadataTypeSymbol], isCompleteChain bool, names List[string]) {
            if !isCompleteChain {
                for level in chain {
                    for event_ in level.MemberIndex.Events {
                        if MetadataMemberLookup.HasCompleteReadableSignature(event_) {
                            names.Add(event_.Name)
                        }
                    }
                }
                return
            }
            // MLC v9.0.0 EventPolicies classifies events from the add accessor only and hides deeper
            // same-named events before filtering out inherited statics or unreadable signatures.
            let hiddenNames = HashSet[string](StringComparer.Ordinal)
            for var level = 0; level < chain.Count; level++ {
                let levelNames = List[string]()
                for event_ in chain[level].MemberIndex.Events {
                    if level > 0 && !IsNonPrivateEvent(event_) {
                        continue
                    }
                    if hiddenNames.Contains(event_.Name) {
                        continue
                    }
                    levelNames.Add(event_.Name)
                    if level > 0 && !HasInheritedInstanceEventAccessor(event_) {
                        continue
                    }
                    if MetadataMemberLookup.HasCompleteReadableSignature(event_) {
                        names.Add(event_.Name)
                    }
                }
                for name in levelNames {
                    hiddenNames.Add(name)
                }
            }
        }

        private func CollectPropertyScopeNames(
            chain List[MetadataTypeSymbol],
            isCompleteChain bool,
            names List[string]
        ) {
            if !isCompleteChain {
                CollectFallbackPropertyScopeNames(chain, names)
                return
            }
            // Matches MLC v9.0.0 QueriedMemberList<PropertyInfo> + PropertyPolicies + MemberPolicies +
            // Helpers.FilterInheritedAccessor: inherited private accessors are hidden before selecting
            // Getter ?? Setter for visibility, suppression, and readability; non-private static ancestors
            // participate in suppression/decoding before inherited-static filtering; accessor names are
            // matched before decoding signatures or PropertyType.
            let priorByAccessorName = Dictionary[string, List[(MetadataPropertySymbol, MetadataMethodSymbol, bool)]](
                StringComparer.Ordinal
            )
            let pendingNames = List[string]()
            for var level = 0; level < chain.Count; level++ {
                let isInherited = level > 0
                let levelProps = List[(MetadataPropertySymbol, MetadataMethodSymbol, bool)]()
                for prop in chain[level].MemberIndex.Properties {
                    let accessor = MetadataMemberLookup.SelectPropertyAccessor(prop, isInherited)
                    if isInherited && accessor == nil {
                        continue
                    }
                    if isInherited && accessor != nil && priorByAccessorName.TryGetValue(
                        accessor.Name,
                        out var moreDerived
                    ) {
                        if !TryCheckPropertySuppressed(moreDerived, prop, accessor, out var isSuppressed) {
                            CollectFallbackPropertyScopeNames(chain, names)
                            return
                        }
                        if isSuppressed {
                            continue
                        }
                    }
                    if accessor != nil {
                        levelProps.Add((prop, accessor, isInherited))
                    }
                    let isInheritedStatic = isInherited &&
                        accessor != nil &&
                        (accessor.Flags & MethodAttributes.Static) != 0
                    if !isInheritedStatic && MetadataMemberLookup.HasCompleteReadableSignature(prop, isInherited) {
                        pendingNames.Add(prop.Name)
                    }
                }
                for entry in levelProps {
                    let accessorName = entry.Item2.Name
                    if !priorByAccessorName.TryGetValue(accessorName, out var list) {
                        list = List[(MetadataPropertySymbol, MetadataMethodSymbol, bool)]()
                        priorByAccessorName[accessorName] = list
                    }
                    list.Add(entry)
                }
            }
            names.AddRange(pendingNames)
        }

        private func CollectFallbackPropertyScopeNames(chain List[MetadataTypeSymbol], names List[string]) {
            for level in chain {
                for prop in level.MemberIndex.Properties {
                    if MetadataMemberLookup.HasCompleteReadableSignature(prop) {
                        names.Add(prop.Name)
                    }
                }
            }
        }

        private func TryCheckPropertySuppressed(
            moreDerived List[(MetadataPropertySymbol, MetadataMethodSymbol, bool)],
            baseProp MetadataPropertySymbol,
            baseAccessor MetadataMethodSymbol,
            out isSuppressed bool
        ) bool {
            isSuppressed = false
            let baseStatic = (baseAccessor.Flags & MethodAttributes.Static) != 0
            for prior in moreDerived {
                let priorProp = prior.Item1
                let priorAccessor = prior.Item2
                let priorIsInherited = prior.Item3
                if !TryAreMethodSignaturesEqual(baseAccessor, priorAccessor, out var sigsEqual) {
                    return false
                }
                if !sigsEqual {
                    continue
                }
                if ((priorAccessor.Flags & MethodAttributes.Static) != 0) != baseStatic {
                    continue
                }
                if !MetadataMemberLookup.HasCompleteReadableSignature(priorProp, priorIsInherited) ||
                    !MetadataMemberLookup.HasCompleteReadableSignature(baseProp, isInherited: true) {
                    return false
                }
                if MetadataTypeKeys.Of(priorProp.Signature.ReturnType) ==
                MetadataTypeKeys.Of(baseProp.Signature.ReturnType) {
                    isSuppressed = true
                    return true
                }
            }
            return true
        }

        private func CollectMethodScopeNames(chain List[MetadataTypeSymbol], isCompleteChain bool, names List[string]) {
            if !isCompleteChain {
                CollectFallbackMethodScopeNames(chain, names)
                return
            }
            // MLC v9.0.0 QueriedMemberList<MethodInfo> + MethodPolicies suppresses only virtual ReuseSlot
            // overrides (independently of HideBySig) and decodes complete signatures via EcmaMethodDecoder,
            // triggering SafeEnumerate's fallback on load failure.
            let overridesByName = Dictionary[string, List[MetadataMethodSymbol]](StringComparer.Ordinal)
            let pendingNames = List[string]()
            for var level = 0; level < chain.Count; level++ {
                let levelOverrides = List[MetadataMethodSymbol]()
                for method in chain[level].MemberIndex.Methods {
                    if MetadataMemberLookup.IsConstructorMethod(method) {
                        continue
                    }
                    if level > 0 && (method.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Private {
                        continue
                    }
                    if level > 0 && (method.Flags & MethodAttributes.Virtual) != 0 && overridesByName.TryGetValue(
                        method.Name,
                        out var moreDerivedOverrides
                    ) {
                        if !TryCheckMethodOverridden(moreDerivedOverrides, method, out var isOverridden) {
                            CollectFallbackMethodScopeNames(chain, names)
                            return
                        }
                        if isOverridden {
                            continue
                        }
                    }
                    if (method.Flags & MethodAttributes.Virtual) != 0 &&
                        (method.Flags & MethodAttributes.NewSlot) == 0 {
                        levelOverrides.Add(method)
                    }
                    let isInheritedStatic = level > 0 && (method.Flags & MethodAttributes.Static) != 0
                    if !isInheritedStatic && MetadataMemberLookup.HasCompleteReadableSignature(method) {
                        pendingNames.Add(method.Name)
                    }
                }
                for ov in levelOverrides {
                    if !overridesByName.TryGetValue(ov.Name, out var list) {
                        list = List[MetadataMethodSymbol]()
                        overridesByName[ov.Name] = list
                    }
                    list.Add(ov)
                }
            }
            names.AddRange(pendingNames)
        }

        private func CollectFallbackMethodScopeNames(chain List[MetadataTypeSymbol], names List[string]) {
            for level in chain {
                for method in level.MemberIndex.Methods {
                    if !MetadataMemberLookup.IsConstructorMethod(method) &&
                        MetadataMemberLookup.HasCompleteReadableSignature(method) {
                        names.Add(method.Name)
                    }
                }
            }
        }

        private func TryCheckMethodOverridden(
            moreDerivedOverrides List[MetadataMethodSymbol],
            baseMethod MetadataMethodSymbol,
            out isOverridden bool
        ) bool {
            isOverridden = false
            for derived in moreDerivedOverrides {
                if !TryAreMethodSignaturesEqual(baseMethod, derived, out var sigsEqual) {
                    return false
                }
                if sigsEqual {
                    isOverridden = true
                    return true
                }
            }
            return true
        }

        // Matches MLC v9.0.0 MemberPolicies.AreNamesAndSignaturesEqual (assuming caller matched names):
        // decodes both complete signatures before checking parameter count or generic arity, returning
        // false when either signature fails to decode or references a missing type.
        private func TryAreMethodSignaturesEqual(
            method1 MetadataMethodSymbol,
            method2 MetadataMethodSymbol,
            out equal bool
        ) bool {
            equal = false
            if !MetadataMemberLookup.HasCompleteReadableSignature(method1) ||
                !MetadataMemberLookup.HasCompleteReadableSignature(method2) {
                return false
            }
            let sig1 = method1.Signature
            let sig2 = method2.Signature
            if sig1.Parameters.Length != sig2.Parameters.Length {
                return true
            }
            if method1.GenericParameters.Parameters.Length != method2.GenericParameters.Parameters.Length {
                return true
            }
            for var i = 0; i < sig1.Parameters.Length; i++ {
                if MetadataTypeKeys.Of(sig1.Parameters[i].Type) != MetadataTypeKeys.Of(sig2.Parameters[i].Type) {
                    return true
                }
            }
            equal = true
            return true
        }

        private func IsInheritedInstanceField(flags FieldAttributes) bool -> (flags & FieldAttributes.Static) == 0 &&
            (flags & FieldAttributes.FieldAccessMask) != FieldAttributes.Private

        // MLC v9.0.0 EventPolicies classifies an event's visibility and static/instance status from its add accessor only.
        private func IsNonPrivateEvent(eventSymbol MetadataEventSymbol) bool {
            if eventSymbol.Adder.IsNil {
                return false
            }
            return (
                eventSymbol.Owner.Module.GetMethodSymbol(eventSymbol.Adder).Flags & MethodAttributes.MemberAccessMask
            ) != MethodAttributes.Private
        }

        private func HasInheritedInstanceEventAccessor(eventSymbol MetadataEventSymbol) bool {
            if eventSymbol.Adder.IsNil {
                return false
            }
            let flags = eventSymbol.Owner.Module.GetMethodSymbol(eventSymbol.Adder).Flags
            return (flags & MethodAttributes.Static) == 0 &&
                (flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Private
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

    /// Gets visible extension methods named [`methodName`](paramref) with at least one parameter and a complete
    /// readable signature on [`holder`](paramref), while raw members stay in the index.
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
        let builder = ImmutableArray.CreateBuilder[MetadataMethodSymbol]()
        for method in candidates {
            if !MetadataAccessibility.IsVisible(method, includeInternal) {
                continue
            }
            if !MetadataMemberLookup.HasCompleteReadableSignature(method) {
                continue
            }
            if method.Signature.Parameters.Length > 0 {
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
                    if !MetadataMemberLookup.HasResolvedExtensionAttribute(module, handle) {
                        continue
                    }
                    let symbol = module.GetTypeSymbol(handle)
                    // MLC's Type.IsClass checks only the immediate base (RoType.TypeClassification): never
                    // walk ancestor chains (`symbol.Kinds` walks the full base chain for `IsDelegate`), so a
                    // missing or malformed distant ancestor retains a holder whose immediate base resolves.
                    try {
                        let immediateBase = symbol.BaseDefinition
                        if (immediateBase != nil && !immediateBase.IsResolved) || MetadataTypeKeys.ContainsMissing(
                            symbol.BaseType
                        ) ||
                            IsImmediateBaseValueType(symbol, immediateBase) {
                            continue
                        }
                    } catch (ex Exception) when ex is BadImageFormatException ||
                        ex is ArgumentException ||
                        ex is InvalidOperationException {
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

        private func IsImmediateBaseValueType(symbol MetadataTypeSymbol, immediateBase ResolvedTypeReference?) bool {
            if immediateBase == nil || !immediateBase.IsResolved {
                return false
            }
            let set = symbol.Module.Set
            let selfIsValueType = set.IsWellKnown(symbol.Module, symbol.Handle, SpecialType.ValueType)
            let selfIsEnum = set.IsWellKnown(symbol.Module, symbol.Handle, SpecialType.Enum)
            let baseIsValueType = set.IsWellKnown(immediateBase, SpecialType.ValueType)
            let baseIsEnum = set.IsWellKnown(immediateBase, SpecialType.Enum)
            return (baseIsValueType || baseIsEnum) && !selfIsValueType && !selfIsEnum
        }
    }
}
