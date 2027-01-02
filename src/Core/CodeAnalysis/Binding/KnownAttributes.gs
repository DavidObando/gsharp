// <copyright file="KnownAttributes.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Documentation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.Diagnostics.CodeAnalysis
import System.Reflection
import System.Reflection.Metadata
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

/// Type-identity recogniser for the closed set of compiler-recognised
/// attributes (ADR-0047 §6). All checks key off the resolved CLR
/// (cref:System.Type) on a (cref:BoundAttribute) rather
/// than a string name, so renaming an attribute type or shadowing it in
/// user code never breaks compiler semantics.
/// @remarks Issue #835 / ADR-0084 §L5: recognisers compare resolved metadata identity
/// rather than CLR reference identity (`clrType.IsSameAs(typeof(X))`).
/// The reference-identity form silently regresses on the BuildTask path, where
/// imported attribute types are materialised through a
/// (cref:System.Reflection.MetadataLoadContext) and therefore are
/// never reference-equal to the gsc host process's `typeof()` instances.
/// Safety-sensitive runtime attributes additionally require the runtime
/// assembly's simple name and public key token.
internal enum UseSiteAttributeKind {
    Obsolete,
    Experimental,
    RequiresUnreferencedCode,
    RequiresDynamicCode,
    RequiresAssemblyFiles
}

internal class UseSiteAttributeInfo {
    internal init(diagnosticId string?, message string?, urlFormat string?, isError bool = false) {
        IsError = isError
        DiagnosticId = diagnosticId
        Message = message
        UrlFormat = urlFormat
    }

    internal prop IsError bool
    internal prop DiagnosticId string?

    internal prop Message string?

    internal prop UrlFormat string?
}

internal enum PseudoAttributeMetadataKind {
    Type,
    Method,
    Field,
    Property,
    Event,
    MethodImpl,
    Parameter
}

internal class PseudoAttributeInfo {
    internal init(
        attributeType Type,
        targets ImmutableHashSet[AttributeTargetKind],
        typeFlags int32 = 0,
        methodFlags int32 = 0,
        fieldFlags int32 = 0,
        propertyFlags int32 = 0,
        eventFlags int32 = 0,
        methodImplFlags int32 = 0,
        parameterFlags int32 = 0,
        suppressCustomAttribute bool = true
    ) {
        AttributeType = attributeType
        Targets = targets
        TypeFlags = typeFlags
        MethodFlags = methodFlags
        FieldFlags = fieldFlags
        PropertyFlags = propertyFlags
        EventFlags = eventFlags
        MethodImplFlags = methodImplFlags
        ParameterFlags = parameterFlags
        SuppressCustomAttribute = suppressCustomAttribute
    }

    internal prop AttributeType Type
    internal prop Targets ImmutableHashSet[AttributeTargetKind]
    internal prop TypeFlags int32
    internal prop MethodFlags int32
    internal prop FieldFlags int32
    internal prop PropertyFlags int32
    internal prop EventFlags int32
    internal prop MethodImplFlags int32
    internal prop ParameterFlags int32
    internal prop SuppressCustomAttribute bool

    internal func FlagsFor(kind PseudoAttributeMetadataKind) int32 -> switch kind {
        case PseudoAttributeMetadataKind.Type: TypeFlags
        case PseudoAttributeMetadataKind.Method: MethodFlags
        case PseudoAttributeMetadataKind.Field: FieldFlags
        case PseudoAttributeMetadataKind.Property: PropertyFlags
        case PseudoAttributeMetadataKind.Event: EventFlags
        case PseudoAttributeMetadataKind.MethodImpl: MethodImplFlags
        case PseudoAttributeMetadataKind.Parameter: ParameterFlags
    }
}

internal shared class KnownAttributes {
    // ECMA-335 FieldAttributes.NotSerialized and TypeAttributes.Serializable flag values.
    private const NotSerializedFlag = 0x0080
    private const SerializableFlag = 0x2000

    private let PseudoAttributeMap ImmutableArray[PseudoAttributeInfo] = ImmutableArray.Create(
        PseudoAttributeInfo(typeof(DllImportAttribute), ImmutableHashSet.Create(AttributeTargetKind.Method)),
        PseudoAttributeInfo(typeof(LibraryImportAttribute), ImmutableHashSet.Create(AttributeTargetKind.Method)),
        PseudoAttributeInfo(typeof(StructLayoutAttribute), ImmutableHashSet.Create(AttributeTargetKind.Type)),
        PseudoAttributeInfo(typeof(FieldOffsetAttribute), ImmutableHashSet.Create(AttributeTargetKind.Field)),
        PseudoAttributeInfo(
            typeof(MarshalAsAttribute),
            ImmutableHashSet.Create(AttributeTargetKind.Field, AttributeTargetKind.Param, AttributeTargetKind.Return)
        ),
        PseudoAttributeInfo(typeof(MethodImplAttribute), ImmutableHashSet.Create(AttributeTargetKind.Method)),
        PseudoAttributeInfo(
            typeof(NonSerializedAttribute),
            ImmutableHashSet.Create(AttributeTargetKind.Field),
            fieldFlags: NotSerializedFlag
        ),
        PseudoAttributeInfo(
            typeof(SerializableAttribute),
            ImmutableHashSet.Create(AttributeTargetKind.Type),
            typeFlags: SerializableFlag
        ),
        PseudoAttributeInfo(
            typeof(ComImportAttribute),
            ImmutableHashSet.Create(AttributeTargetKind.Type),
            typeFlags: int32(TypeAttributes.Import)
        ),
        PseudoAttributeInfo(
            typeof(System.Runtime.CompilerServices.SpecialNameAttribute),
            ImmutableHashSet.Create(
                AttributeTargetKind.Type,
                AttributeTargetKind.Method,
                AttributeTargetKind.Field,
                AttributeTargetKind.Property,
                AttributeTargetKind.Event
            ),
            typeFlags: int32(TypeAttributes.SpecialName),
            methodFlags: int32(MethodAttributes.SpecialName),
            fieldFlags: int32(FieldAttributes.SpecialName),
            propertyFlags: int32(PropertyAttributes.SpecialName),
            eventFlags: int32(EventAttributes.SpecialName)
        ),
        PseudoAttributeInfo(
            typeof(PreserveSigAttribute),
            ImmutableHashSet.Create(AttributeTargetKind.Method),
            methodImplFlags: int32(MethodImplAttributes.PreserveSig)
        ),
        PseudoAttributeInfo(
            typeof(InAttribute),
            ImmutableHashSet.Create(AttributeTargetKind.Param, AttributeTargetKind.Return),
            parameterFlags: int32(ParameterAttributes.In)
        ),
        PseudoAttributeInfo(
            typeof(OutAttribute),
            ImmutableHashSet.Create(AttributeTargetKind.Param, AttributeTargetKind.Return),
            parameterFlags: int32(ParameterAttributes.Out)
        ),
        PseudoAttributeInfo(
            typeof(OptionalAttribute),
            ImmutableHashSet.Create(AttributeTargetKind.Param, AttributeTargetKind.Return),
            parameterFlags: int32(ParameterAttributes.Optional)
        )
    )

    // FullName strings instead of typeof(...) so MetadataLoadContext-loaded
    // attribute types match against the reserved set just like host-process
    // ones do (issue #835).
    private let ReservedForCompilerNames HashSet[string] = HashSet[string](StringComparer.Ordinal){
        "System.Runtime.CompilerServices.ExtensionAttribute",
        "System.Runtime.CompilerServices.AsyncStateMachineAttribute",
        "System.Runtime.CompilerServices.CompilerGeneratedAttribute",
        "System.Runtime.CompilerServices.NullableAttribute",
        "System.Runtime.CompilerServices.NullableContextAttribute"
    }

    /// Returns `true` when [`clrType`](paramref) is one of the
    /// attributes ADR-0047 §6 reserves for compiler synthesis. Users
    /// must not write these in source.
    /// @param clrType The resolved attribute CLR type, or `null`.
    /// @returns `true` if the attribute is reserved for the compiler.
    func IsReservedForCompiler(clrType Type?) bool {
        return clrType?.FullName != nil && ReservedForCompilerNames.Contains(clrType.FullName!!)
    }

    /// Returns `true` when [`attributeType`](paramref) is one of the
    /// attributes ADR-0047 §6 reserves for compiler synthesis.
    /// @param attributeType The resolved attribute type symbol, or `null`.
    /// @returns `true` if the attribute is reserved for the compiler.
    func IsReservedForCompiler(attributeType TypeSymbol?) bool -> MetadataTypeSymbolQueries.TryGetFullName(
        attributeType,
        out var fullName
    ) &&
        ReservedForCompilerNames.Contains(fullName)

    /// Tests whether a source-bound attribute has the CLR identity of (cref:System.ObsoleteAttribute).
    func IsObsolete(attr BoundAttribute?) bool -> DeclarationBinderHandleQueries.MatchesKnownAttributeType(
        attr?.AttributeType,
        typeof(ObsoleteAttribute)
    )

    internal func GetUseSiteField(field FieldSymbol, owner StructSymbol?) Symbol {
        if field.IsEventBackingField && owner != nil {
            let definition = owner.Definition ?? owner
            let backing = field.OriginalDefinition ?? field
            for eventSymbol in definition.Events.AddRange(definition.StaticEvents) {
                if object.ReferenceEquals(backing, eventSymbol.BackingField) {
                    return eventSymbol
                }
            }
        }
        return field
    }

    internal func GetUseSitePropertyAccessor(property object?, write bool) object? {
        let projected = property as PropertySymbol
        if (property as MetadataPropertySymbol ?? projected?.MetadataMember) is {} metadata {
            let method = if write { metadata.Setter } else { metadata.Getter }
            if !method.IsNil {
                return metadata.Owner.Module.GetMethodSymbol(method)
            }
        }
        let reflected = property as PropertyInfo ?? projected?.ImportedMember
        return if write {
            reflected?.SetMethod ?? cast[object?](projected?.SetterSymbol)
        } else {
            reflected?.GetMethod ?? cast[object?](projected?.GetterSymbol)
        }
    }

    /// Reads one compiler-recognised attribute from a source, CLR, or handle-backed symbol.
    func TryGetUseSiteAttribute(
        symbol Symbol?,
        kind UseSiteAttributeKind,
        @NotNullWhen(true) out info UseSiteAttributeInfo?
    ) bool {
        info = nil
        if symbol == nil {
            return false
        }
        let original = switch symbol {
            case field is FieldSymbol: field.OriginalDefinition
            case method is FunctionSymbol: method.OriginalDefinition
            case property is PropertySymbol: property.OriginalDefinition
            default: cast[Symbol?](nil)
        }
        if original != nil && !object.ReferenceEquals(symbol, original) {
            return TryGetUseSiteAttribute(original, kind, out info)
        }
        if TryGetBoundUseSiteAttribute(symbol.Attributes, kind, out info) {
            return true
        }
        let metadata Symbol? = switch symbol {
            case method is FunctionSymbol: method.MetadataMember
            case field is FieldSymbol: field.MetadataMember
            case property is PropertySymbol: property.MetadataMember
            default: symbol
        }
        if metadata != nil && TryGetMetadataUseSiteAttribute(metadata, kind, out info) {
            return true
        }
        return TryGetClrUseSiteAttribute(symbol, kind, out info)
    }

    /// Returns true when an unconditional suppression names a diagnostic ID.
    func HasUnconditionalSuppression(
        attributes ImmutableArray[BoundAttribute],
        diagnosticId string,
        contexts IEnumerable[Symbol]? = nil,
        containingType TypeSymbol? = nil
    ) bool {
        if attributes.IsDefaultOrEmpty {
            return false
        }
        for attr in attributes {
            if !TryDecodeSuppression(
                attr,
                "System.Diagnostics.CodeAnalysis.UnconditionalSuppressMessageAttribute",
                diagnosticId,
                out var suppressionScope,
                out var targetId
            ) {
                continue
            }
            if contexts == nil {
                return true
            }
            if string.IsNullOrEmpty(targetId) || string.IsNullOrEmpty(suppressionScope) {
                continue
            }
            if string.Equals(suppressionScope, "member", StringComparison.OrdinalIgnoreCase) {
                for context in contexts {
                    if context is not TypeSymbol &&
                        SymbolDocumentationIdProvider.GetDocumentationId(context, containingType) == targetId {
                        return true
                    }
                }
            }
            for var owner = containingType; owner != nil; owner = owner?.ContainingType {
                if string.Equals(suppressionScope, "type", StringComparison.OrdinalIgnoreCase) &&
                    SymbolDocumentationIdProvider.GetDocumentationId(owner) == targetId {
                    return true
                }
            }
        }
        return false
    }

    /// Decodes a `SuppressMessage`-shaped attribute of type [`attributeFullName`](paramref) that names
    /// [`diagnosticId`](paramref): its `checkId` up to the first `:` equals the ID, ignoring case. The
    /// category is not read, as in Roslyn.
    /// @param attr The attribute.
    /// @param attributeFullName The attribute type's full name.
    /// @param diagnosticId The diagnostic ID.
    /// @param suppressionScope The `Scope` named argument, or null.
    /// @param target The `Target` named argument without a leading `~`, or null.
    /// @returns `true` when the attribute has that type and names the ID.
    func TryDecodeSuppression(
        attr BoundAttribute?,
        attributeFullName string,
        diagnosticId string,
        out suppressionScope string?,
        out target string?
    ) bool {
        suppressionScope = nil
        target = nil
        if attr == nil ||
            !MetadataTypeSymbolQueries.TryGetFullName(attr.AttributeType, out var fullName) ||
            fullName != attributeFullName ||
            attr.GetConstructorArgument(1, "checkId")?.Value is not string checkId {
            return false
        }
        let separator = checkId.IndexOf(':')
        if !string.Equals(
            if separator < 0 { checkId } else { checkId.Substring(0, separator) },
            diagnosticId,
            StringComparison.OrdinalIgnoreCase
        ) {
            return false
        }
        for named in attr.NamedArguments {
            if named.Name == "Scope" {
                suppressionScope = named.Value as string
            }
            if named.Name == "Target" && named.Value is string text {
                target = if text.StartsWith("~", StringComparison.Ordinal) { text.Substring(1) } else { text }
            }
        }
        return true
    }

    /// Reads one compiler-recognised attribute directly from a reflected CLR member.
    func TryGetUseSiteAttribute(
        member MemberInfo?,
        kind UseSiteAttributeKind,
        @NotNullWhen(true) out info UseSiteAttributeInfo?
    ) bool {
        info = nil
        if member == nil {
            return false
        }
        if CompilerEventSource.Log.IsEnabled() {
            WriteUseSiteAttributeRead(member, kind.ToString())
        }
        if TryReadClrUseSiteAttribute(member.GetCustomAttributesData, kind, out info) {
            if kind != UseSiteAttributeKind.Obsolete ||
                !info.IsError ||
                info.Message != MetadataAttributes.ByRefLikeObsoleteMessage ||
                member is not Type type ||
                !ClrTypeUtilities.IsByRefLike(type) {
                return true
            }
            info = nil
        }
        if kind != UseSiteAttributeKind.Experimental {
            return false
        }
        try {
            let module = member.Module
            return TryReadClrUseSiteAttribute(module.Assembly.GetCustomAttributesData, kind, out info) ||
                TryReadClrUseSiteAttribute(module.GetCustomAttributesData, kind, out info)
        } catch (ex Exception) when IsUnavailableAttributeMetadata(ex) {
            return false
        }
    }

    /// ADR-0238: names one member-attribute read for the `UseSiteAttributeRead` event.
    private func WriteUseSiteAttributeRead(member MemberInfo, purpose string) {
        var token = 0
        var module = string.Empty
        try {
            token = member.MetadataToken
            module = member.Module.Name
        } catch (ex Exception) when ex is InvalidOperationException or NotSupportedException {
            /* Record the attribute read even if its metadata location is unavailable. */
        }
        CompilerEventSource.Log.UseSiteAttributeRead(
            "$purpose|$module|${token.ToString("X8")}|${member.DeclaringType}|$member",
            CompilationMeasurements.CurrentTool
        )
    }

    /// Checks recognized use-site attributes on a CLR member and reports whether the result is complete.
    func HasUseSiteAttribute(
        member MemberInfo,
        enableTrimAnalyzer bool,
        enableAotAnalyzer bool,
        enableSingleFileAnalyzer bool,
        moduleCache Dictionary[Module, UseSiteAttributeInfo?],
        out cacheable bool
    ) bool {
        cacheable = false
        var attributes IList[CustomAttributeData]
        var memberReadSucceeded = true
        if CompilerEventSource.Log.IsEnabled() {
            WriteUseSiteAttributeRead(member, "Presence")
        }
        try {
            attributes = member.GetCustomAttributesData()
        } catch (ex Exception) when IsUnavailableAttributeMetadata(ex) {
            attributes = Array.Empty[CustomAttributeData]()
            memberReadSucceeded = false
        }
        let memberFound = HasUseSiteAttribute(
            attributes,
            enableTrimAnalyzer,
            enableAotAnalyzer,
            enableSingleFileAnalyzer,
            out var memberScanSucceeded
        )
        if memberFound {
            cacheable = true
            return true
        }
        let memberComplete = memberReadSucceeded && memberScanSucceeded
        try {
            let module = member.Module
            if moduleCache.TryGetValue(module, out var experimental) {
                cacheable = memberComplete
                return experimental != nil
            }
            let assemblyFound = TryReadClrUseSiteAttribute(
                module.Assembly.GetCustomAttributesData,
                UseSiteAttributeKind.Experimental,
                out var assemblyInfo,
                out var assemblyReadSucceeded
            )
            if assemblyFound {
                moduleCache[module] = assemblyInfo
                cacheable = true
                return true
            }
            let moduleFound = TryReadClrUseSiteAttribute(
                module.GetCustomAttributesData,
                UseSiteAttributeKind.Experimental,
                out var moduleInfo,
                out var moduleReadSucceeded
            )
            if moduleFound {
                moduleCache[module] = moduleInfo
                cacheable = true
                return true
            }
            if memberComplete && assemblyReadSucceeded && moduleReadSucceeded {
                moduleCache[module] = nil
                cacheable = true
            }
            return false
        } catch (ex Exception) when IsUnavailableAttributeMetadata(ex) {
            return false
        }
    }

    private func HasUseSiteAttribute(
        attributes IList[CustomAttributeData],
        enableTrimAnalyzer bool,
        enableAotAnalyzer bool,
        enableSingleFileAnalyzer bool,
        out complete bool
    ) bool {
        complete = true
        for attribute in attributes {
            try {
                let name = attribute.AttributeType.FullName
                if name == FullName(UseSiteAttributeKind.Obsolete) ||
                    name == FullName(UseSiteAttributeKind.Experimental) ||
                    (enableTrimAnalyzer && name == FullName(UseSiteAttributeKind.RequiresUnreferencedCode)) ||
                    (enableAotAnalyzer && name == FullName(UseSiteAttributeKind.RequiresDynamicCode)) ||
                    (enableSingleFileAnalyzer && name == FullName(UseSiteAttributeKind.RequiresAssemblyFiles)) {
                    return true
                }
            } catch (ex Exception) when IsUnavailableAttributeMetadata(ex) {
                complete = false
            }
        }
        return false
    }

    /// Tests a set of bound source attributes for the same diagnostic use-site marker.
    func HasUseSiteAttribute(attributes ImmutableArray[BoundAttribute], kind UseSiteAttributeKind, id string?) bool {
        if attributes.IsDefaultOrEmpty {
            return false
        }
        for attr in attributes {
            if TryGetBoundUseSiteAttribute(attr, kind, out var info) &&
                (
                    kind != UseSiteAttributeKind.Experimental ||
                        string.Equals(info.DiagnosticId, id, StringComparison.Ordinal)
                ) {
                return true
            }
        }
        return false
    }

    private func TryGetBoundUseSiteAttribute(
        attributes ImmutableArray[BoundAttribute],
        kind UseSiteAttributeKind,
        @NotNullWhen(true) out info UseSiteAttributeInfo?
    ) bool {
        info = nil
        if attributes.IsDefaultOrEmpty {
            return false
        }
        for attr in attributes {
            if TryGetBoundUseSiteAttribute(attr, kind, out info) {
                return true
            }
        }
        return false
    }

    private func TryGetBoundUseSiteAttribute(
        attr BoundAttribute,
        kind UseSiteAttributeKind,
        @NotNullWhen(true) out info UseSiteAttributeInfo?
    ) bool {
        info = nil
        let recognized = if kind == UseSiteAttributeKind.Obsolete {
            IsObsolete(attr)
        } else {
            MetadataTypeSymbolQueries.TryGetFullName(attr.AttributeType, out var fullName) && fullName == FullName(kind)
        }
        if !recognized {
            return false
        }
        var id string? = nil
        var message string? = nil
        var url string? = nil
        let first = attr
            .GetConstructorArgument(
                0,
                if kind == UseSiteAttributeKind.Experimental { "diagnosticId" } else { "message" }
            )
            ?.Value as string
        if kind == UseSiteAttributeKind.Experimental {
            id = first
        } else {
            message = first
        }
        for named in attr.NamedArguments {
            if named.Value is not string text {
                continue
            }
            if named.Name == "DiagnosticId" {
                id = text
            } else if named.Name == "Message" {
                message = text
            } else if named.Name == "UrlFormat" || named.Name == "Url" {
                url = text
            }
        }
        let isError = kind == UseSiteAttributeKind.Obsolete &&
            attr.GetConstructorArgument(1, "error")?.Value is bool error &&
            error
        info = UseSiteAttributeInfo(id, message, url, isError)
        return true
    }

    private func TryGetMetadataUseSiteAttribute(
        symbol Symbol,
        kind UseSiteAttributeKind,
        @NotNullWhen(true) out info UseSiteAttributeInfo?
    ) bool {
        info = nil
        let memberFound = switch symbol {
            case type is MetadataTypeSymbol:
            TryGetMetadataUseSiteAttribute(type.Module, type.Handle, kind, out info)
            case type is ConstructedMetadataTypeSymbol:
            TryGetMetadataUseSiteAttribute(type.Definition.Module, type.Definition.Handle, kind, out info)
            case method is MetadataMethodSymbol:
            TryGetMetadataUseSiteAttribute(method.Owner.Module, method.Handle, kind, out info)
            case method is ConstructedMetadataMethodSymbol:
            TryGetMetadataUseSiteAttribute(method.Definition.Owner.Module, method.Definition.Handle, kind, out info)
            case field is MetadataFieldSymbol:
            TryGetMetadataUseSiteAttribute(field.Owner.Module, field.Handle, kind, out info)
            case property is MetadataPropertySymbol:
            TryGetMetadataUseSiteAttribute(property.Owner.Module, property.Handle, kind, out info)
            case event is MetadataEventSymbol:
            TryGetMetadataUseSiteAttribute(event.Owner.Module, event.Handle, kind, out info)
            default: false
        }
        if memberFound || kind != UseSiteAttributeKind.Experimental {
            return memberFound
        }
        let module MetadataModule? = switch symbol {
            case type is MetadataTypeSymbol: type.Module
            case type is ConstructedMetadataTypeSymbol: type.Definition.Module
            case method is MetadataMethodSymbol: method.Owner.Module
            case method is ConstructedMetadataMethodSymbol: method.Definition.Owner.Module
            case field is MetadataFieldSymbol: field.Owner.Module
            case property is MetadataPropertySymbol: property.Owner.Module
            case event is MetadataEventSymbol: event.Owner.Module
            default: nil
        }
        if module == nil {
            return false
        }
        return TryGetMetadataUseSiteAttribute(module, EntityHandle.AssemblyDefinition, kind, out info) ||
            TryGetMetadataUseSiteAttribute(module, EntityHandle.ModuleDefinition, kind, out info)
    }

    private func TryGetMetadataUseSiteAttribute(
        module MetadataModule,
        entity EntityHandle,
        kind UseSiteAttributeKind,
        @NotNullWhen(true) out info UseSiteAttributeInfo?
    ) bool {
        info = nil
        if kind == UseSiteAttributeKind.Obsolete {
            let obsolete = MetadataAttributes.TryReadObsolete(module.Reader, entity)
            if obsolete == nil ||
                (
                    obsolete.IsError &&
                        obsolete.Message == MetadataAttributes.ByRefLikeObsoleteMessage &&
                        entity.Kind == HandleKind.TypeDefinition &&
                        MetadataAttributes.HasAttribute(
                            module.Reader,
                            entity,
                            MetadataAttributes.CompilerServicesNamespace,
                            MetadataAttributes.IsByRefLikeName
                        )
                ) {
                return false
            }
            info = UseSiteAttributeInfo(obsolete.DiagnosticId, obsolete.Message, obsolete.UrlFormat, obsolete.IsError)
            return true
        }
        if !MetadataAttributes.TryReadUseSiteAttribute(
            module.Reader,
            entity,
            "System.Diagnostics.CodeAnalysis",
            AttributeName(kind),
            ParameterCount(kind),
            out var raw
        ) {
            return false
        }
        info = UseSiteAttributeInfo(raw.DiagnosticId, raw.Message, raw.UrlFormat)
        return true
    }

    private func TryGetClrUseSiteAttribute(
        symbol Symbol,
        kind UseSiteAttributeKind,
        @NotNullWhen(true) out info UseSiteAttributeInfo?
    ) bool {
        info = nil
        let member MemberInfo? = switch symbol {
            case imported is ImportedFunctionSymbol: imported.Method
            case imported is ImportedConstructorSymbol: imported.Constructor
            case imported is ImportedClassSymbol: imported.ClassType
            case imported is ImportedTypeSymbol: imported.Type
            case method is FunctionSymbol: method.ImportedMember
            case field is FieldSymbol: field.ImportedMember
            case property is PropertySymbol: property.ImportedMember
            case type is TypeSymbol: MetadataTypeSymbolQueries.GetLegacyClrTypeOrNull(type)
            default: nil
        }
        return member != nil && TryGetUseSiteAttribute(member, kind, out info)
    }

    private func IsUnavailableAttributeMetadata(ex Exception) bool ->
    ClrTypeUtilities.IsMetadataLoadFailure(ex) || ex is NotImplementedException

    private func TryReadClrUseSiteAttribute(
        readAttributes Func[IList[CustomAttributeData]],
        kind UseSiteAttributeKind,
        @NotNullWhen(true) out info UseSiteAttributeInfo?
    ) bool {
        var complete bool
        return TryReadClrUseSiteAttribute(readAttributes, kind, out info, out complete)
    }

    private func TryReadClrUseSiteAttribute(
        readAttributes Func[IList[CustomAttributeData]],
        kind UseSiteAttributeKind,
        @NotNullWhen(true) out info UseSiteAttributeInfo?,
        out complete bool
    ) bool {
        info = nil
        complete = true
        var attributes IList[CustomAttributeData]
        try {
            attributes = readAttributes()
        } catch (ex Exception) when IsUnavailableAttributeMetadata(ex) {
            complete = false
            return false
        }
        for attribute in attributes {
            try {
                if attribute.AttributeType.FullName != FullName(kind) {
                    continue
                }
                var id string? = nil
                var message string? = nil
                var url string? = nil
                if attribute.ConstructorArguments.Count > 0 && attribute.ConstructorArguments[0].Value is string first {
                    if kind == UseSiteAttributeKind.Experimental {
                        id = first
                    } else {
                        message = first
                    }
                }
                for named in attribute.NamedArguments {
                    if named.TypedValue.Value is not string text {
                        continue
                    }
                    if named.MemberName == "DiagnosticId" {
                        id = text
                    } else if named.MemberName == "Message" {
                        message = text
                    } else if named.MemberName == "UrlFormat" || named.MemberName == "Url" {
                        url = text
                    }
                }
                let isError = kind == UseSiteAttributeKind.Obsolete &&
                    attribute.ConstructorArguments.Count > 1 &&
                    attribute.ConstructorArguments[1].Value is bool error &&
                    error
                info = UseSiteAttributeInfo(id, message, url, isError)
                return true
            } catch (ex Exception) when IsUnavailableAttributeMetadata(ex) {
                complete = false
            }
        }
        return false
    }

    private func FullName(kind UseSiteAttributeKind) string -> if kind == UseSiteAttributeKind.Obsolete {
        "System.ObsoleteAttribute"
    } else {
        "System.Diagnostics.CodeAnalysis." + AttributeName(kind)
    }

    private func AttributeName(kind UseSiteAttributeKind) string -> switch kind {
        case UseSiteAttributeKind.Experimental: MetadataAttributes.ExperimentalName
        case UseSiteAttributeKind.RequiresUnreferencedCode: MetadataAttributes.RequiresUnreferencedCodeName
        case UseSiteAttributeKind.RequiresDynamicCode: MetadataAttributes.RequiresDynamicCodeName
        default: MetadataAttributes.RequiresAssemblyFilesName
    }

    private func ParameterCount(
        kind UseSiteAttributeKind
    ) int32 -> if kind == UseSiteAttributeKind.RequiresAssemblyFiles { 0 } else { 1 }

    /// Returns `true` when [`attribute`](paramref) is
    /// (cref:System.Runtime.CompilerServices.CallerLineNumberAttribute).
    func IsCallerLineNumber(attribute BoundAttribute?) bool -> DeclarationBinderHandleQueries.MatchesKnownAttributeType(
        attribute?.AttributeType,
        typeof(CallerLineNumberAttribute)
    )

    /// Returns `true` when [`attribute`](paramref) is
    /// (cref:System.Runtime.CompilerServices.CallerFilePathAttribute).
    func IsCallerFilePath(attribute BoundAttribute?) bool -> DeclarationBinderHandleQueries.MatchesKnownAttributeType(
        attribute?.AttributeType,
        typeof(CallerFilePathAttribute)
    )

    /// Returns `true` when [`attribute`](paramref) is
    /// (cref:System.Runtime.CompilerServices.CallerMemberNameAttribute).
    func IsCallerMemberName(attribute BoundAttribute?) bool -> DeclarationBinderHandleQueries.MatchesKnownAttributeType(
        attribute?.AttributeType,
        typeof(CallerMemberNameAttribute)
    )

    /// Returns `true` when [`attribute`](paramref) is
    /// (cref:System.Runtime.CompilerServices.CallerArgumentExpressionAttribute).
    func IsCallerArgumentExpression(attribute BoundAttribute?) bool ->
    DeclarationBinderHandleQueries.MatchesKnownAttributeType(
        attribute?.AttributeType,
        typeof(CallerArgumentExpressionAttribute)
    )

    /// Extracts the custom indexer name from `@IndexerName("...")`, when present.
    func TryGetIndexerName(attributes ImmutableArray[BoundAttribute], @NotNullWhen(true) out name string?) bool {
        name = nil
        if attributes.IsDefaultOrEmpty {
            return false
        }
        for attribute in attributes {
            if DeclarationBinderHandleQueries.MatchesKnownAttributeType(
                attribute.AttributeType,
                typeof(IndexerNameAttribute)
            ) &&
                attribute.GetConstructorArgument(0, "indexerName")?.Value is string indexerName &&
                indexerName.Length > 0 {
                name = indexerName
                return true
            }
        }
        return false
    }

    /// Returns `true` when [`clrType`](paramref) is
    /// (cref:System.Runtime.InteropServices.DllImportAttribute). ADR-0047 §6
    /// recognises `[DllImport]` but only on declarations whose body marker is
    /// `extern`, which is post-v1.0; for v1.0 the binder reports
    /// `GS0211` (`ERR_DllImportNotSupported`) on any use in source.
    /// Recognition is type-identity based so renaming or shadowing the
    /// source-level name cannot bypass the rule.
    /// @param clrType The resolved attribute CLR type, or `null`.
    /// @returns `true` when the attribute is `[DllImport]`.
    func IsDllImport(clrType Type?) bool {
        return IsPseudoAttributeType(clrType, typeof(DllImportAttribute))
    }

    /// Returns `true` when [`attributeType`](paramref) is
    /// (cref:System.Runtime.InteropServices.DllImportAttribute).
    func IsDllImportType(attributeType TypeSymbol?) bool -> IsPseudoAttributeType(
        attributeType,
        typeof(DllImportAttribute)
    )

    /// Returns `true` when [`attribute`](paramref) is
    /// (cref:System.Runtime.InteropServices.DllImportAttribute).
    /// @param attribute A bound attribute application.
    /// @returns `true` when the attribute is `[DllImport]`.
    func IsDllImport(attribute BoundAttribute?) bool -> IsDllImportType(attribute?.AttributeType)

    internal func HasDisableRuntimeMarshalling(attributes ImmutableArray[BoundAttribute]) bool {
        if !attributes.IsDefaultOrEmpty {
            for attribute in attributes {
                if DeclarationBinderHandleQueries.MatchesKnownAttributeType(
                    attribute.AttributeType,
                    typeof(DisableRuntimeMarshallingAttribute),
                    requireRuntimeIdentity: true
                ) {
                    return true
                }
            }
        }
        return false
    }

    internal func IsLcidConversion(attribute BoundAttribute) bool ->
    DeclarationBinderHandleQueries.MatchesKnownAttributeType(
        attribute.AttributeType,
        typeof(LCIDConversionAttribute),
        requireRuntimeIdentity: true
    )

    /// Returns `true` when [`clrType`](paramref) is
    /// (cref:System.Diagnostics.CodeAnalysis.NotNullWhenAttribute).
    /// ADR-0047 §6 / issue #178: recognised on imported metadata and on
    /// user-written annotations alike; type-identity based so renaming or
    /// shadowing the source-level name cannot bypass the rule.
    /// @param clrType The resolved attribute CLR type, or `null`.
    /// @returns `true` when the attribute is `[NotNullWhen]`.
    func IsNotNullWhen(clrType Type?) bool {
        return clrType.IsSameAs(typeof(NotNullWhenAttribute))
    }

    /// Returns `true` when [`attributeType`](paramref) is
    /// (cref:System.Diagnostics.CodeAnalysis.NotNullWhenAttribute).
    func IsNotNullWhenType(attributeType TypeSymbol?) bool -> DeclarationBinderHandleQueries.MatchesKnownAttributeType(
        attributeType,
        typeof(NotNullWhenAttribute)
    )

    /// Returns `true` when [`attribute`](paramref) is
    /// (cref:System.Diagnostics.CodeAnalysis.NotNullWhenAttribute).
    /// @param attribute A bound attribute application.
    /// @returns `true` when the attribute is `[NotNullWhen]`.
    func IsNotNullWhen(attribute BoundAttribute?) bool -> IsNotNullWhenType(attribute?.AttributeType)

    /// Returns `true` when [`clrType`](paramref) is
    /// (cref:System.Diagnostics.CodeAnalysis.MaybeNullWhenAttribute).
    /// @param clrType The resolved attribute CLR type, or `null`.
    /// @returns `true` when the attribute is `[MaybeNullWhen]`.
    func IsMaybeNullWhen(clrType Type?) bool {
        return clrType.IsSameAs(typeof(MaybeNullWhenAttribute))
    }

    /// Returns `true` when [`attributeType`](paramref) is
    /// (cref:System.Diagnostics.CodeAnalysis.MaybeNullWhenAttribute).
    func IsMaybeNullWhenType(
        attributeType TypeSymbol?
    ) bool -> DeclarationBinderHandleQueries.MatchesKnownAttributeType(attributeType, typeof(MaybeNullWhenAttribute))

    /// Returns `true` when [`attribute`](paramref) is
    /// (cref:System.Diagnostics.CodeAnalysis.MaybeNullWhenAttribute).
    /// @param attribute A bound attribute application.
    /// @returns `true` when the attribute is `[MaybeNullWhen]`.
    func IsMaybeNullWhen(attribute BoundAttribute?) bool -> IsMaybeNullWhenType(attribute?.AttributeType)

    /// Returns `true` when [`clrType`](paramref) is
    /// (cref:System.Diagnostics.CodeAnalysis.MemberNotNullAttribute).
    /// Recognised so it round-trips through the attribute pipeline; field
    /// post-condition tracking is a follow-up.
    /// @param clrType The resolved attribute CLR type, or `null`.
    /// @returns `true` when the attribute is `[MemberNotNull]`.
    func IsMemberNotNull(clrType Type?) bool {
        return clrType.IsSameAs(typeof(MemberNotNullAttribute))
    }

    /// Returns `true` when [`attributeType`](paramref) is
    /// (cref:System.Diagnostics.CodeAnalysis.MemberNotNullAttribute).
    func IsMemberNotNullType(
        attributeType TypeSymbol?
    ) bool -> DeclarationBinderHandleQueries.MatchesKnownAttributeType(attributeType, typeof(MemberNotNullAttribute))

    /// Returns `true` when [`attribute`](paramref) is
    /// (cref:System.Diagnostics.CodeAnalysis.MemberNotNullAttribute).
    /// @param attribute A bound attribute application.
    /// @returns `true` when the attribute is `[MemberNotNull]`.
    func IsMemberNotNull(attribute BoundAttribute?) bool -> IsMemberNotNullType(attribute?.AttributeType)

    /// Returns `true` when [`clrType`](paramref) is
    /// (cref:System.Diagnostics.CodeAnalysis.MemberNotNullWhenAttribute).
    /// @param clrType The resolved attribute CLR type, or `null`.
    /// @returns `true` when the attribute is `[MemberNotNullWhen]`.
    func IsMemberNotNullWhen(clrType Type?) bool {
        return clrType.IsSameAs(typeof(MemberNotNullWhenAttribute))
    }

    /// Returns `true` when [`attributeType`](paramref) is
    /// (cref:System.Diagnostics.CodeAnalysis.MemberNotNullWhenAttribute).
    func IsMemberNotNullWhenType(attributeType TypeSymbol?) bool ->
    DeclarationBinderHandleQueries.MatchesKnownAttributeType(attributeType, typeof(MemberNotNullWhenAttribute))

    /// Returns `true` when [`attribute`](paramref) is
    /// (cref:System.Diagnostics.CodeAnalysis.MemberNotNullWhenAttribute).
    /// @param attribute A bound attribute application.
    /// @returns `true` when the attribute is `[MemberNotNullWhen]`.
    func IsMemberNotNullWhen(attribute BoundAttribute?) bool -> IsMemberNotNullWhenType(attribute?.AttributeType)

    /// Extracts the `returnValue` boolean from a `[NotNullWhen(...)]`
    /// application. The single positional argument is the boolean trigger
    /// (issue #178 / ADR-0047 §6): when the method's `bool` return
    /// matches this value, the annotated parameter is known non-null in the
    /// caller's post-state.
    /// @param attribute A bound attribute application.
    /// @param returnValue Receives the `returnValue` argument.
    /// @returns `true` when [`attribute`](paramref) is `[NotNullWhen]` and the argument is a constant
    /// (cref:bool).
    func TryGetNotNullWhenReturnValue(attribute BoundAttribute, out returnValue bool) bool {
        returnValue = false
        return IsNotNullWhen(attribute) && TryGetSingleBoolArgument(attribute, out returnValue)
    }

    /// Extracts the `returnValue` boolean from a `[MaybeNullWhen(...)]`
    /// application — the inverse postcondition to (cref:TryGetNotNullWhenReturnValue).
    /// @param attribute A bound attribute application.
    /// @param returnValue Receives the `returnValue` argument.
    /// @returns `true` when [`attribute`](paramref) is `[MaybeNullWhen]` and the argument is a constant
    /// (cref:bool).
    func TryGetMaybeNullWhenReturnValue(attribute BoundAttribute, out returnValue bool) bool {
        returnValue = false
        return IsMaybeNullWhen(attribute) && TryGetSingleBoolArgument(attribute, out returnValue)
    }

    /// Collects all member names from every `[MemberNotNull("_f1", "_f2", …)]`
    /// attribute in [`attributes`](paramref). Issue #208: the post-call
    /// postcondition lists which fields are non-null after the annotated method
    /// returns. Multiple attributes and multiple string arguments per attribute
    /// are both supported.
    /// @param attributes The attribute list on a function symbol.
    /// @param members Receives the collected member names.
    /// @returns `true` when at least one name was collected.
    func TryGetMemberNotNullMembers(
        attributes ImmutableArray[BoundAttribute],
        out members ImmutableArray[string]
    ) bool {
        members = ImmutableArray[string].Empty
        if attributes.IsDefaultOrEmpty {
            return false
        }
        var builder ImmutableArray[string].Builder? = nil
        for attr in attributes {
            if !IsMemberNotNull(attr) || attr.PositionalArguments.IsDefaultOrEmpty {
                continue
            }
            for arg in attr.PositionalArguments {
                if arg.Value is string s && !string.IsNullOrEmpty(s) {
                    ((if builder == nil { (builder = ImmutableArray.CreateBuilder[string]()) } else { builder })!!).Add(
                        s
                    )
                } else if arg.Value is Array values {
                    for value in values {
                        if value is string member && !string.IsNullOrEmpty(member) {
                            (
                                (
                                    if builder == nil {
                                        (builder = ImmutableArray.CreateBuilder[string]())
                                    } else {
                                        builder
                                    }
                                )!!
                            ).Add(member)
                        }
                    }
                }
            }
        }
        if builder == nil {
            return false
        }
        members = builder.ToImmutable()
        return true
    }

    /// Extracts the `returnValue` boolean and field names from a single
    /// `[MemberNotNullWhen(returnValue, "_f1", "_f2", …)]` attribute.
    /// Issue #208: on the arm where the call returns [`returnValue`](paramref)
    /// the named fields are guaranteed non-null.
    /// @param attribute A bound attribute application.
    /// @param returnValue Receives the `returnValue` argument.
    /// @param members Receives the member names.
    /// @returns `true` when [`attribute`](paramref) is a valid
    /// `[MemberNotNullWhen]` with at least one string member.
    func TryGetMemberNotNullWhenData(
        attribute BoundAttribute,
        out returnValue bool,
        out members ImmutableArray[string]
    ) bool {
        returnValue = false
        members = ImmutableArray[string].Empty
        let returnArgument = attribute.GetConstructorArgument(0, "returnValue")
        if !IsMemberNotNullWhen(attribute) || returnArgument?.Value is not bool rv {
            return false
        }
        let builder = ImmutableArray.CreateBuilder[string]()
        for argument in attribute.PositionalArguments {
            if object.ReferenceEquals(argument, returnArgument) {
                continue
            }
            if argument.Value is string s && !string.IsNullOrEmpty(s) {
                builder.Add(s)
            } else if argument.Value is Array values {
                for value in values {
                    if value is string member && !string.IsNullOrEmpty(member) {
                        builder.Add(member)
                    }
                }
            }
        }
        if builder.Count == 0 {
            return false
        }
        returnValue = rv
        members = builder.ToImmutable()
        return true
    }

    /// Returns `true` when [`clrType`](paramref) is
    /// (cref:System.Runtime.CompilerServices.EnumeratorCancellationAttribute).
    /// Recognition is type-identity based (ADR-0047 §6 / ADR-0040): the
    /// resolved CLR type — not the source name — selects the behaviour, so a
    /// renamed or shadowed alias cannot bypass the validation rules.
    /// @param clrType The resolved attribute CLR type, or `null`.
    /// @returns `true` when the attribute is `[EnumeratorCancellation]`.
    func IsEnumeratorCancellation(clrType Type?) bool {
        return clrType.IsSameAs(typeof(EnumeratorCancellationAttribute))
    }

    /// Returns `true` when [`attributeType`](paramref) is
    /// (cref:System.Runtime.CompilerServices.EnumeratorCancellationAttribute).
    func IsEnumeratorCancellationType(attributeType TypeSymbol?) bool ->
    DeclarationBinderHandleQueries.MatchesKnownAttributeType(attributeType, typeof(EnumeratorCancellationAttribute))

    /// Returns `true` when [`attribute`](paramref) is
    /// (cref:System.Runtime.CompilerServices.EnumeratorCancellationAttribute).
    /// @param attribute A bound attribute application.
    /// @returns `true` when the attribute is `[EnumeratorCancellation]`.
    func IsEnumeratorCancellation(attribute BoundAttribute?) bool -> IsEnumeratorCancellationType(
        attribute?.AttributeType
    )

    /// Returns the first `[EnumeratorCancellation]` attribute in
    /// [`attributes`](paramref), or `null` if none is present.
    /// @param attributes The attribute list on a parameter symbol.
    /// @returns The matching attribute, or `null`.
    func FindEnumeratorCancellation(attributes ImmutableArray[BoundAttribute]) BoundAttribute? {
        if attributes.IsDefaultOrEmpty {
            return nil
        }
        for attr in attributes {
            if IsEnumeratorCancellation(attr) {
                return attr
            }
        }
        return nil
    }

    /// Returns `true` when [`clrType`](paramref) is
    /// (cref:System.Diagnostics.ConditionalAttribute). ADR-0047 §6 /
    /// issue #176: calls to a method carrying one or more
    /// `[Conditional("SYMBOL")]` applications are elided at every call
    /// site at which none of the named symbols is in the active preprocessor
    /// symbol set. Recognition is type-identity based so renaming or shadowing
    /// the source-level name cannot bypass the rule.
    /// @param clrType The resolved attribute CLR type, or `null`.
    /// @returns `true` when the attribute is `[Conditional]`.
    func IsConditional(clrType Type?) bool {
        return clrType.IsSameAs(typeof(ConditionalAttribute))
    }

    /// Returns `true` when [`attributeType`](paramref) is
    /// (cref:System.Diagnostics.ConditionalAttribute).
    func IsConditionalType(attributeType TypeSymbol?) bool -> DeclarationBinderHandleQueries.MatchesKnownAttributeType(
        attributeType,
        typeof(ConditionalAttribute)
    )

    /// Returns `true` when [`attribute`](paramref) is
    /// (cref:System.Diagnostics.ConditionalAttribute).
    /// @param attribute A bound attribute application.
    /// @returns `true` when the attribute is `[Conditional]`.
    func IsConditional(attribute BoundAttribute?) bool -> IsConditionalType(attribute?.AttributeType)

    /// Returns `true` when any attribute in [`attributes`](paramref)
    /// is (cref:System.Diagnostics.ConditionalAttribute). Used by the
    /// function-declaration binder to drive the void-return validation
    /// (ADR-0047 §6 / issue #176).
    /// @param attributes The attribute list on a function symbol.
    /// @returns `true` when at least one `[Conditional]` is present.
    func HasConditional(attributes ImmutableArray[BoundAttribute]) bool {
        if attributes.IsDefaultOrEmpty {
            return false
        }
        for attr in attributes {
            if IsConditional(attr) {
                return true
            }
        }
        return false
    }

    /// ADR-0184 / issue #376: returns `true` when [`clrType`](paramref)
    /// is (cref:System.Diagnostics.CodeAnalysis.UnscopedRefAttribute).
    /// Recognition is type-identity based (ADR-0084 §L5) — the string-matching
    /// recognition this replaces could be defeated by a same-named user
    /// attribute and could not see the attribute through an alias. Runtime
    /// identity compares the full type name, assembly simple name and public
    /// key token; assembly version and culture do not affect recognition.
    /// Issue #4584: any of the BCL identities that define the attribute
    /// (System.Private.CoreLib at run time, the System.Runtime reference
    /// assembly in an SDK build) is accepted, still by name and key.
    /// @param clrType The resolved attribute CLR type, or `null`.
    /// @returns `true` when the attribute is `[UnscopedRef]`.
    func IsUnscopedRef(clrType Type?) bool {
        return IsKnownRuntimeAttribute(clrType, typeof(UnscopedRefAttribute))
    }

    /// Returns whether [`clrType`](paramref) is the runtime `ScopedRefAttribute`.
    /// @param clrType The resolved attribute CLR type, or `null`.
    /// @returns `true` when the attribute has the runtime type identity.
    func IsScopedRef(clrType Type?) bool {
        return IsKnownRuntimeAttribute(clrType, typeof(ScopedRefAttribute))
    }

    /// Returns whether [`clrType`](paramref) is the runtime `RefSafetyRulesAttribute`.
    /// @param clrType The resolved attribute CLR type, or `null`.
    /// @returns `true` when the attribute has the runtime type identity.
    func IsRefSafetyRules(clrType Type?) bool {
        return IsKnownRuntimeAttribute(
            clrType,
            typeof(ScopedRefAttribute),
            "System.Runtime.CompilerServices.RefSafetyRulesAttribute"
        )
    }

    private func IsKnownRuntimeAttribute(candidate Type?, expected Type, expectedFullName string? = nil) bool {
        if candidate == nil ||
            !string.Equals(candidate.FullName, expectedFullName ?? expected.FullName, StringComparison.Ordinal) {
            return false
        }
        let candidateAssembly = candidate.Assembly.GetName()
        let expectedAssembly = expected.Assembly.GetName()
        let candidateToken = candidateAssembly.GetPublicKeyToken() ?? Array.Empty[uint8]()
        let expectedToken = expectedAssembly.GetPublicKeyToken() ?? Array.Empty[uint8]()
        return (
            string.Equals(candidateAssembly.Name, expectedAssembly.Name, StringComparison.OrdinalIgnoreCase) &&
                candidateToken.AsSpan().SequenceEqual(expectedToken)
        ) ||
            (
                IsPlatformAssemblyIdentity(candidateAssembly.Name, candidateToken) &&
                    IsPlatformAssemblyIdentity(expectedAssembly.Name, expectedToken)
            )
    }

    // Issue #4584: the same BCL type has a different assembly identity
    // depending on where gsc loaded it from. The host runtime defines
    // `typeof(UnscopedRefAttribute)` in System.Private.CoreLib, but a project
    // built by the SDK binds against the reference assembly (System.Runtime,
    // a different name AND key), so a name-and-token comparison against the
    // host type rejected the genuine attribute and GS0589 fired on members
    // that carried `@UnscopedRef`. Platform identities are listed explicitly
    // rather than matched by name alone, so a same-named user assembly with a
    // different key is still not recognized (issue #835 / ADR-0084 section L5,
    // the metadata-identity rule this file follows; ADR-0184 section 1 for
    // UnscopedRef).
    // ReferenceResolver.WellKnownBclAssemblyNames is name-only, so it cannot
    // serve this token-checked identity test.
    private func IsPlatformAssemblyIdentity(name string?, publicKeyToken []uint8) bool -> switch (
        name?.ToLowerInvariant(),
        Convert.ToHexString(publicKeyToken).ToLowerInvariant()
    ) {
        case {Item1: "system.private.corelib", Item2: "7cec85d7bea7798e"}: true
        case {Item1: "system.runtime", Item2: "b03f5f7f11d50a3a"}: true
        case {Item1: "mscorlib", Item2: "b77a5c561934e089"}: true
        case {Item1: "netstandard", Item2: "cc7b13ffcd2ddd51"}: true
        default: false
    }

    /// ADR-0184 / issue #376: returns `true` when [`attributeType`](paramref)
    /// is (cref:System.Diagnostics.CodeAnalysis.UnscopedRefAttribute) from a platform assembly.
    func IsUnscopedRefType(attributeType TypeSymbol?) bool -> DeclarationBinderHandleQueries.MatchesKnownAttributeType(
        attributeType,
        typeof(UnscopedRefAttribute),
        requireRuntimeIdentity: true
    )

    /// Returns whether [`attributeType`](paramref) is the runtime `ScopedRefAttribute`.
    func IsScopedRefType(attributeType TypeSymbol?) bool -> DeclarationBinderHandleQueries.MatchesKnownAttributeType(
        attributeType,
        typeof(ScopedRefAttribute),
        requireRuntimeIdentity: true
    )

    /// Returns whether [`attributeType`](paramref) is the runtime `RefSafetyRulesAttribute`.
    func IsRefSafetyRulesType(attributeType TypeSymbol?) bool ->
    DeclarationBinderHandleQueries.MatchesKnownAttributeType(
        attributeType,
        typeof(ScopedRefAttribute),
        "System.Runtime.CompilerServices.RefSafetyRulesAttribute",
        requireRuntimeIdentity: true
    )

    /// ADR-0184 / issue #376: returns `true` when [`attribute`](paramref)
    /// is (cref:System.Diagnostics.CodeAnalysis.UnscopedRefAttribute).
    /// @param attribute A bound attribute application.
    /// @returns `true` when the attribute is `[UnscopedRef]`.
    func IsUnscopedRef(attribute BoundAttribute?) bool -> IsUnscopedRefType(attribute?.AttributeType)

    /// ADR-0184 / issue #376: returns `true` when the bound attribute list
    /// carries `@UnscopedRef`, which lifts the implicit `scoped` on a
    /// struct instance member's `this` so the member may return a
    /// reference into its own instance state.
    /// @param attributes The attribute list on a function or property symbol.
    /// @returns `true` when at least one `[UnscopedRef]` is present.
    func HasUnscopedRef(attributes ImmutableArray[BoundAttribute]) bool {
        if attributes.IsDefaultOrEmpty {
            return false
        }
        for attr in attributes {
            if IsUnscopedRef(attr) {
                return true
            }
        }
        return false
    }

    /// Returns `true` when [`attributes`](paramref) carries
    /// (cref:System.Diagnostics.CodeAnalysis.AllowNullAttribute)
    /// (issue #3907).
    /// @remarks `[AllowNull]` is the .NET-standard "this INPUT accepts
    /// `null` even though its type is not nullable" annotation. It is the
    /// one nullability contract G# cannot spell in a type, because ADR-0155
    /// gives a declaration a single nullability (Kotlin-style) while C# gives
    /// it separate input and output contracts. cs2gs widens a REFERENCE-typed
    /// `[AllowNull]` declaration to `T?` (issue #3694) — the two
    /// contracts then agree — but an UNCONSTRAINED type parameter has no such
    /// widening, so `[AllowNull] T value` translates verbatim to
    /// `@AllowNull value T` and only the annotation carries the
    /// contract.
    ///
    /// Consumed by `ConversionClassifier` to relax the ARGUMENT
    /// conversion at a call site — never the parameter's own type, which is
    /// exactly the asymmetry the attribute exists to express: reads inside the
    /// body still see a non-nullable `T` and still require the author's
    /// `!!`.
    /// @param attributes The attribute list on a parameter symbol.
    /// @returns `true` when at least one `[AllowNull]` is present.
    func HasAllowNull(attributes ImmutableArray[BoundAttribute]) bool {
        if attributes.IsDefaultOrEmpty {
            return false
        }
        for attr in attributes {
            if DeclarationBinderHandleQueries.MatchesKnownAttributeType(
                attr?.AttributeType,
                typeof(AllowNullAttribute)
            ) {
                return true
            }
        }
        return false
    }

    /// Checks conditional symbols on a source or imported method, including inherited attributes.
    /// @param function The called function.
    /// @param environments The syntax-derived environments.
    /// @param syntax The call's lexical location.
    /// @returns Whether no conditional symbol keeps the call.
    internal func IsConditionallyElided(
        function Symbol,
        environments ConditionalCompilationMap,
        syntax SyntaxNode?
    ) bool {
        CompilationMeasurements.Count("conditional.calls.checked")
        if function is FunctionSymbol source &&
            source.Attributes.IsDefaultOrEmpty &&
            source.OverriddenMethod == nil &&
            source.ExternalOverriddenMethod == nil {
            return false
        }
        if function is ImportedFunctionSymbol imported && ConditionalSymbols(imported.Method).IsDefaultOrEmpty {
            return false
        }
        var active ImmutableHashSet[string]? = nil
        var sawConditional = false
        for symbol in ConditionalSymbols(function) {
            sawConditional = true
            if symbol != nil {
                active ??= environments.SymbolsAt(syntax)
                if active.Contains(symbol) {
                    return false
                }
            }
        }
        return sawConditional
    }

    private func ConditionalSymbols(function Symbol) sequence[string?] {
        if function is ImportedFunctionSymbol imported {
            for symbol in ConditionalSymbols(imported.Method) {
                yield symbol
            }
        } else if function is FunctionSymbol source {
            var current FunctionSymbol? = source
            while current != nil {
                for symbol in ConditionalSymbols(current.Attributes) {
                    yield symbol
                }
                if current.ExternalOverriddenMethod is {} external {
                    for symbol in ConditionalSymbols(external) {
                        yield symbol
                    }
                }
                current = current.OverriddenMethod
            }
        }
    }

    private func ConditionalSymbols(attributes ImmutableArray[BoundAttribute]) sequence[string?] {
        if !attributes.IsDefaultOrEmpty {
            for attribute in attributes {
                if IsConditional(attribute) {
                    yield attribute.GetConstructorArgument(0, "conditionString")?.Value as string
                }
            }
        }
    }

    private class ConditionalMetadata {
        internal init(symbols ImmutableArray[string?]) {
            Symbols = symbols
        }
        internal prop Symbols ImmutableArray[string?] {
            get;
        }
    }

    private let conditionalMetadata ConditionalWeakTable[MethodInfo, ConditionalMetadata] =
    ConditionalWeakTable[MethodInfo, ConditionalMetadata]()

    private func ConditionalSymbols(method MethodInfo) ImmutableArray[string?] {
        var method = method
        if method.IsGenericMethod && !method.IsGenericMethodDefinition {
            method = method.GetGenericMethodDefinition()
        }
        return conditionalMetadata
            .GetValue(method, (key MethodInfo) -> ConditionalMetadata(ReadConditionalSymbols(key)))
            .Symbols
    }

    private func ReadConditionalSymbols(method MethodInfo) ImmutableArray[string?] {
        let symbols = ImmutableArray.CreateBuilder[string?]()
        var current MethodInfo? = method
        while current is {} declaration {
            CompilationMeasurements.Count("conditional.metadata.reads")
            for attribute in declaration.GetCustomAttributesData() {
                if IsConditional(attribute.AttributeType) {
                    symbols.Add(
                        if attribute.ConstructorArguments.Count == 1 {
                            attribute.ConstructorArguments[0].Value as string
                        } else {
                            nil
                        }
                    )
                }
            }
            current = FindOverriddenConditionalMethod(declaration)
        }
        return symbols.ToImmutable()
    }

    private func FindOverriddenConditionalMethod(method MethodInfo) MethodInfo? {
        if !ClrTypeUtilities.SafeIsOverride(method) {
            return nil
        }
        // MetadataLoadContext does not implement GetBaseDefinition. Match the inherited virtual slot instead.
        var owner = method.DeclaringType?.BaseType
        let signature = []MethodInfo{method}
        while owner != nil {
            CompilationMeasurements.Count("conditional.metadata.base-scans")
            for candidate in ClrTypeUtilities.SafeGetMethods(
                owner,
                BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly
            ) {
                if candidate.IsVirtual && MemberLookup.HasSameSignature(signature, candidate) {
                    return candidate
                }
            }
            owner = owner.BaseType
        }
        return nil
    }

    /// Returns `true` when [`attributes`](paramref) contains at
    /// least one `[Conditional("SYMBOL")]` application and *none* of the
    /// named symbols is present in [`preprocessorSymbols`](paramref). In
    /// that case the call site must be elided per ADR-0047 §6 / issue #176.
    /// Returns `false` when no `[Conditional]` attribute is present
    /// (so the caller emits the call normally) or when at least one named
    /// symbol is defined (the C# rule is "any defined symbol keeps the call").
    /// Attributes whose positional argument is missing or not a string are
    /// ignored for the purpose of elision; they were already reported as
    /// invalid by attribute argument binding.
    /// @param attributes The attribute list on the called function.
    /// @param preprocessorSymbols The active preprocessor symbol set; never `null`.
    /// @returns `true` when the call should be elided.
    func IsConditionallyElided(
        attributes ImmutableArray[BoundAttribute],
        preprocessorSymbols ICollection[string]?
    ) bool -> IsConditionallyElided(ConditionalSymbols(attributes), preprocessorSymbols)

    private func IsConditionallyElided(symbols sequence[string?], preprocessorSymbols ICollection[string]?) bool {
        var sawConditional = false
        for symbol in symbols {
            sawConditional = true
            if symbol != nil && preprocessorSymbols != nil && preprocessorSymbols.Contains(symbol) {
                return false
            }
        }
        return sawConditional
    }

    /// Resolves the effective (cref:AttributeUsageAttribute) for the
    /// candidate attribute class [`attributeType`](paramref). ADR-0047
    /// §6 / issue #177: an `@AttributeUsage(...)` annotation on a
    /// user-declared `@Attribute` class supplies `ValidOn` and
    /// `AllowMultiple`; CLR-imported attribute types are read via
    /// (cref:System.Reflection.CustomAttributeData) so they work for
    /// types loaded through a `MetadataLoadContext`. When the attribute
    /// carries no `AttributeUsage` the
    /// C# defaults apply: (cref:AttributeTargets.All) /
    /// `AllowMultiple = false`.
    /// @param attributeType The resolved attribute type symbol.
    /// @param validOn Receives the `ValidOn` flag set.
    /// @param allowMultiple Receives the `AllowMultiple` flag.
    func GetAttributeUsage(attributeType TypeSymbol?, out validOn AttributeTargets, out allowMultiple bool) {
        validOn = AttributeTargets.All
        allowMultiple = false
        if attributeType == nil {
            return
        }
        if attributeType is StructSymbol structSym && structSym.DerivesFromSystemAttribute() {
            if TryReadAttributeUsageFromBound((structSym.Definition ?? structSym).Attributes, out var v, out var am) {
                validOn = v
                allowMultiple = am
            }
            return
        }
        if DeclarationBinderHandleQueries.TryReadAttributeUsageFromMetadata(
            attributeType,
            out var mdValidOn,
            out var mdAllowMultiple
        ) {
            validOn = mdValidOn
            allowMultiple = mdAllowMultiple
            return
        }
        if !MetadataTypeSymbolQueries.TryGetLegacyClrType(attributeType, out var clr) {
            return
        }
        // Attribute types may be loaded through a MetadataLoadContext (reference
        // assemblies), where runtime-reflection Attribute.GetCustomAttribute(s)
        // throws InvalidOperationException. Read the [AttributeUsage] data via
        // CustomAttributeData instead, which works for both runtime and
        // metadata-loaded types. Walk the base-type chain to honour inherited
        // usage, matching Attribute.GetCustomAttribute(..., inherit: true).
        if TryReadAttributeUsageFromClr(clr, out var clrValidOn, out var clrAllowMultiple) {
            validOn = clrValidOn
            allowMultiple = clrAllowMultiple
        }
    }

    private func TryReadAttributeUsageFromClr(clr Type, out validOn AttributeTargets, out allowMultiple bool) bool {
        validOn = AttributeTargets.All
        allowMultiple = false
        var current Type? = clr
        var isSelf = true
        while current != nil && !current.IsSameAs(typeof(object)) {
            var data IList[CustomAttributeData]
            try {
                data = current.GetCustomAttributesData()
            } catch {
                return false
            }
            for cad in data {
                if cad.AttributeType?.FullName != typeof(AttributeUsageAttribute).FullName {
                    continue
                }
                var inheritedForBase = true
                var localValidOn = AttributeTargets.All
                var localAllowMultiple = false
                if cad.ConstructorArguments != nil &&
                    cad.ConstructorArguments.Count >= 1 &&
                    TryConvertToInt32(cad.ConstructorArguments[0].Value, out var raw) {
                    localValidOn = AttributeTargets(raw)
                }
                if cad.NamedArguments != nil {
                    for named in cad.NamedArguments {
                        if named.MemberName == "AllowMultiple" && named.TypedValue.Value is bool b {
                            localAllowMultiple = b
                        } else if named.MemberName == "Inherited" && named.TypedValue.Value is bool inh {
                            inheritedForBase = inh
                        }
                    }
                }
                // For the attribute type itself any usage applies. For an
                // ancestor the usage is only inherited when Inherited != false.
                if isSelf || inheritedForBase {
                    validOn = localValidOn
                    allowMultiple = localAllowMultiple
                    return true
                }
            }
            try {
                current = current.BaseType
            } catch {
                return false
            }
            isSelf = false
        }
        return false
    }

    private func TryReadAttributeUsageFromBound(
        attributes ImmutableArray[BoundAttribute],
        out validOn AttributeTargets,
        out allowMultiple bool
    ) bool {
        validOn = AttributeTargets.All
        allowMultiple = false
        if attributes.IsDefaultOrEmpty {
            return false
        }
        for attr in attributes {
            if !DeclarationBinderHandleQueries.MatchesKnownAttributeType(
                attr?.AttributeType,
                typeof(AttributeUsageAttribute)
            ) {
                continue
            }
            if attr.GetConstructorArgument(0, "validOn") is {} validOnArgument &&
                TryConvertToInt32(validOnArgument.Value, out var raw) {
                validOn = AttributeTargets(raw)
            }
            if !attr.NamedArguments.IsDefaultOrEmpty {
                for named in attr.NamedArguments {
                    if named.Name == "AllowMultiple" && named.Value is bool b {
                        allowMultiple = b
                    }
                }
            }
            return true
        }
        return false
    }

    private func TryConvertToInt32(value object?, out result int32) bool {
        switch value {
            case i is int32 {
                result = i
                return true
            }
            case s is int16 {
                result = s
                return true
            }
            case by is uint8 {
                result = by
                return true
            }
            case sb is int8 {
                result = sb
                return true
            }
            case us is uint16 {
                result = us
                return true
            }
            case ui is uint32 {
                result = int32(ui)
                return true
            }
            case l is int64 {
                result = int32(l)
                return true
            }
            case at is AttributeTargets {
                result = int32(at)
                return true
            }
            case mio is MethodImplOptions {
                result = int32(mio)
                return true
            }
            default {
                result = 0
                return false
            }
        }
    }

    private func TryGetSingleBoolArgument(attribute BoundAttribute, out value bool) bool {
        value = false
        if attribute?.GetConstructorArgument(0, "returnValue")?.Value is not bool b {
            return false
        }
        value = b
        return true
    }

    /// Finds the first `@DllImport(...)` attribute on
    /// [`attributes`](paramref), or `null` when none is present.
    /// Recognition is type-identity based (ADR-0086 / issue #727).
    /// @param attributes The attributes attached to a function symbol.
    /// @returns The matching attribute, or `null`.
    func FindDllImport(attributes ImmutableArray[BoundAttribute]) BoundAttribute? {
        if attributes.IsDefaultOrEmpty {
            return nil
        }
        for attr in attributes {
            if IsDllImport(attr) {
                return attr
            }
        }
        return nil
    }

    /// Returns the resolved CLR enum value for a named argument whose
    /// declared property type is `TEnum`. The binder
    /// stores enum constants as their underlying primitive value, so we
    /// must convert by name lookup (when the source text is a member name)
    /// or by integer round-trip (when the value is a primitive constant).
    /// @typeparam TEnum The CLR enum type to convert to.
    /// @param value The bound constant value carried by the attribute argument.
    /// @param result Receives the resolved enum value on success.
    /// @returns `true` when conversion succeeded; `false` otherwise.
    func TryConvertAttributeEnum[TEnum Enum struct](value object?, out result TEnum) bool {
        result = default(TEnum)
        if value == nil {
            return false
        }
        if value is TEnum already {
            result = already
            return true
        }
        if value is string name && Enum.TryParse[TEnum](name, ignoreCase: false, out var parsed) {
            result = parsed
            return true
        }
        if TryConvertToInt32(value, out var asInt) {
            let underlying = TEnum(Enum.ToObject(typeof(TEnum), asInt))
            if Enum.IsDefined(typeof(TEnum), underlying) {
                result = underlying
                return true
            }
        }
        return false
    }

    /// Returns `true` when [`clrType`](paramref) is
    /// (cref:System.Runtime.InteropServices.LibraryImportAttribute).
    /// ADR-0092 / issue #758: `@LibraryImport(...)` is the modern
    /// source-generator-shaped P/Invoke attribute. Recognition is
    /// type-identity based so renaming or shadowing the source-level name
    /// cannot bypass the rule.
    /// @param clrType The resolved attribute CLR type, or `null`.
    /// @returns `true` when the attribute is `[LibraryImport]`.
    func IsLibraryImport(clrType Type?) bool {
        return IsPseudoAttributeType(clrType, typeof(LibraryImportAttribute))
    }

    /// Returns `true` when [`attributeType`](paramref) is
    /// (cref:System.Runtime.InteropServices.LibraryImportAttribute).
    func IsLibraryImportType(attributeType TypeSymbol?) bool -> IsPseudoAttributeType(
        attributeType,
        typeof(LibraryImportAttribute)
    )

    /// Returns `true` when [`attribute`](paramref) is
    /// (cref:System.Runtime.InteropServices.LibraryImportAttribute).
    /// @param attribute A bound attribute application.
    /// @returns `true` when the attribute is `[LibraryImport]`.
    func IsLibraryImport(attribute BoundAttribute?) bool -> IsLibraryImportType(attribute?.AttributeType)

    /// Returns `true` for a method attribute whose semantics belong on
    /// the hidden native entry point synthesized for `@LibraryImport`.
    /// The managed outer stub must not retain these attributes.
    /// @param attribute A bound method attribute.
    /// @returns `true` for an attribute forwarded to the inner P/Invoke.
    func IsLibraryImportInnerMethodAttribute(attribute BoundAttribute?) bool {
        let attrType = attribute?.AttributeType
        return DeclarationBinderHandleQueries.MatchesKnownAttributeType(
            attrType,
            typeof(SuppressGCTransitionAttribute)
        ) ||
            DeclarationBinderHandleQueries.MatchesKnownAttributeType(
                attrType,
                typeof(DefaultDllImportSearchPathsAttribute)
            )
    }

    /// Finds the first `@LibraryImport(...)` attribute on
    /// [`attributes`](paramref), or `null` when none is present.
    /// Recognition is type-identity based (ADR-0092 / issue #758).
    /// @param attributes The attributes attached to a function symbol.
    /// @returns The matching attribute, or `null`.
    func FindLibraryImport(attributes ImmutableArray[BoundAttribute]) BoundAttribute? {
        if attributes.IsDefaultOrEmpty {
            return nil
        }
        for attr in attributes {
            if IsLibraryImport(attr) {
                return attr
            }
        }
        return nil
    }

    /// ADR-0248 / issue #7304: returns `true` when [`attributeType`](paramref)
    /// is (cref:System.Runtime.CompilerServices.UnsafeAccessorAttribute) from a platform assembly.
    /// The runtime supplies the body of such a method, so a user type with the same name must not match.
    func IsUnsafeAccessorType(attributeType TypeSymbol?) bool ->
    DeclarationBinderHandleQueries.MatchesKnownAttributeType(
        attributeType,
        typeof(UnsafeAccessorAttribute),
        requireRuntimeIdentity: true
    )

    /// Finds the first `@UnsafeAccessor(...)` attribute on
    /// [`attributes`](paramref), or `null` when none is present (ADR-0248).
    /// @param attributes The attributes attached to a function symbol.
    /// @returns The matching attribute, or `null`.
    func FindUnsafeAccessor(attributes ImmutableArray[BoundAttribute]) BoundAttribute? {
        if attributes.IsDefaultOrEmpty {
            return nil
        }
        for attr in attributes {
            if IsUnsafeAccessorType(attr.AttributeType) {
                return attr
            }
        }
        return nil
    }

    /// Returns `true` when [`clrType`](paramref) is
    /// (cref:System.Runtime.InteropServices.UnmanagedFunctionPointerAttribute).
    /// ADR-0095 / issue #761: delegate types passed to native callbacks
    /// must carry this attribute so the CLR records the unmanaged
    /// calling convention for the synthesized function-pointer thunk.
    /// @param clrType The resolved attribute CLR type, or `null`.
    /// @returns `true` when the attribute is `[UnmanagedFunctionPointer]`.
    func IsUnmanagedFunctionPointer(clrType Type?) bool {
        return clrType.IsSameAs(typeof(UnmanagedFunctionPointerAttribute))
    }

    /// Returns `true` when [`attributeType`](paramref) is
    /// (cref:System.Runtime.InteropServices.UnmanagedFunctionPointerAttribute).
    func IsUnmanagedFunctionPointerType(attributeType TypeSymbol?) bool ->
    DeclarationBinderHandleQueries.MatchesKnownAttributeType(attributeType, typeof(UnmanagedFunctionPointerAttribute))

    /// Returns `true` when [`attribute`](paramref) is
    /// (cref:System.Runtime.InteropServices.UnmanagedFunctionPointerAttribute).
    /// @param attribute A bound attribute application.
    /// @returns `true` when the attribute is `[UnmanagedFunctionPointer]`.
    func IsUnmanagedFunctionPointer(attribute BoundAttribute?) bool -> IsUnmanagedFunctionPointerType(
        attribute?.AttributeType
    )

    /// Finds the first `@UnmanagedFunctionPointer(...)` attribute on
    /// [`attributes`](paramref), or `null` when none is
    /// present. ADR-0095 / issue #761.
    /// @param attributes The attributes attached to a symbol.
    /// @returns The matching attribute, or `null`.
    func FindUnmanagedFunctionPointer(attributes ImmutableArray[BoundAttribute]) BoundAttribute? {
        if attributes.IsDefaultOrEmpty {
            return nil
        }
        for attr in attributes {
            if IsUnmanagedFunctionPointer(attr) {
                return attr
            }
        }
        return nil
    }

    /// Returns `true` when [`attributeType`](paramref) is
    /// (cref:System.Runtime.InteropServices.UnmanagedCallersOnlyAttribute).
    func IsUnmanagedCallersOnlyType(attributeType TypeSymbol?) bool ->
    DeclarationBinderHandleQueries.MatchesKnownAttributeType(
        attributeType,
        typeof(UnmanagedCallersOnlyAttribute),
        "System.Runtime.InteropServices.UnmanagedCallersOnlyAttribute"
    )

    /// Returns `true` when [`attribute`](paramref) is
    /// (cref:System.Runtime.InteropServices.UnmanagedCallersOnlyAttribute).
    func IsUnmanagedCallersOnly(attribute BoundAttribute?) bool -> IsUnmanagedCallersOnlyType(attribute?.AttributeType)

    /// Finds the first `@UnmanagedCallersOnly(...)` attribute on
    /// [`attributes`](paramref), or `null` when none is present (issue #6578).
    func FindUnmanagedCallersOnly(attributes ImmutableArray[BoundAttribute]) BoundAttribute? {
        if attributes.IsDefaultOrEmpty {
            return nil
        }
        for attr in attributes {
            if IsUnmanagedCallersOnly(attr) {
                return attr
            }
        }
        return nil
    }

    /// Extracts the deduplicated `CallConv*` short names declared by
    /// `CallConvs` on `@UnmanagedCallersOnly` (issue #6578).
    /// Returns an empty list when `CallConvs` is omitted, `nil`, or empty.
    func TryGetUnmanagedCallersOnlyCallConvs(
        attribute BoundAttribute,
        out conventions ImmutableArray[string],
        out errorReason string?
    ) bool {
        var callConvsArg BoundAttributeArgument? = nil
        for namedArg in attribute.NamedArguments {
            if string.Equals(namedArg.Name, "CallConvs", StringComparison.Ordinal) {
                callConvsArg = namedArg
            }
        }
        return TryReadUnmanagedCallConvs(callConvsArg?.Value, out conventions, out errorReason)
    }

    internal func TryReadUnmanagedCallConvs(
        value object?,
        out conventions ImmutableArray[string],
        out errorReason string?
    ) bool {
        conventions = ImmutableArray[string].Empty
        errorReason = nil
        if value == nil {
            return true
        }
        if value is not Array && value is not IList[CustomAttributeTypedArgument] {
            errorReason = "'@UnmanagedCallersOnly' CallConvs must be an array of 'System.Runtime.CompilerServices.CallConv*' types"
            return false
        }
        let names = ImmutableArray.CreateBuilder[string]()
        let seen = HashSet[string](StringComparer.Ordinal)
        for item in cast[IEnumerable](value) {
            var element object? = item
            if element is BoundAttributeArgument wrapped {
                element = wrapped.Value
            } else if element is CustomAttributeTypedArgument typed {
                element = typed.Value
            }
            if element == nil {
                errorReason = "'@UnmanagedCallersOnly' CallConvs cannot contain a nil entry"
                return false
            }
            if !TryExtractCallConvShortNameFromAttributeElement(element, out var shortName, out var displayName) {
                errorReason = "'@UnmanagedCallersOnly' CallConvs entry '${displayName}' is not a valid 'System.Runtime.CompilerServices.CallConv*' type"
                return false
            }
            if shortName is "Cdecl" or "Stdcall" or "Thiscall" or "Fastcall" {
                if seen.Contains("Cdecl") ||
                    seen.Contains("Stdcall") ||
                    seen.Contains("Thiscall") ||
                    seen.Contains("Fastcall") {
                    errorReason = "'@UnmanagedCallersOnly' CallConvs may specify only one base calling convention"
                    return false
                }
            }
            if seen.Add(shortName) {
                names.Add(shortName)
            }
        }
        conventions = names.ToImmutable()
        return true
    }

    internal func TryExtractCallConvShortNameFromAttributeElement(
        element object,
        @NotNullWhen(true) out shortName string?,
        out displayName string
    ) bool {
        const prefix = "System.Runtime.CompilerServices.CallConv"
        shortName = nil
        var fullName string? = nil
        if element is Type clrType {
            displayName = clrType.FullName ?? clrType.Name
            if clrType.IsGenericType ||
                clrType.IsGenericTypeDefinition ||
                clrType.IsNested ||
                clrType.IsArray ||
                clrType.IsPointer ||
                clrType.IsByRef {
                return false
            }
            fullName = clrType.FullName
        } else if element is TypeSymbol typeSym {
            let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(typeSym)
            displayName = bare?.Name ?? typeSym.Name
            if bare == nil ||
                bare is ConstructedMetadataTypeSymbol ||
                bare is MetadataArrayTypeSymbol ||
                bare is ArrayTypeSymbol ||
                bare is SliceTypeSymbol ||
                bare is PointerTypeSymbol ||
                bare is ByRefTypeSymbol ||
                bare is FunctionPointerTypeSymbol ||
                bare is MetadataFunctionPointerTypeSymbol {
                return false
            }
            if bare is MetadataTypeSymbol md && (!md.GenericParameters.IsEmpty || md.ContainingType != nil) {
                return false
            }
            if bare is ImportedTypeSymbol imp &&
                (
                    !imp.TypeArguments.IsDefaultOrEmpty ||
                        imp.OpenDefinition?.IsGenericType == true ||
                        imp.OpenDefinition?.IsNested == true
                ) {
                return false
            }
            if !MetadataTypeSymbolQueries.TryGetFullName(bare, out fullName) {
                return false
            }
            displayName = fullName
        } else {
            displayName = element.ToString() ?? "<unknown>"
            return false
        }
        if fullName == nil ||
            !fullName.StartsWith(prefix, StringComparison.Ordinal) ||
            fullName.Length <= prefix.Length {
            return false
        }
        let suffix = fullName.Substring(prefix.Length)
        if suffix.IndexOf('+') >= 0 || suffix.IndexOf('`') >= 0 || suffix.IndexOf('.') >= 0 {
            return false
        }
        shortName = suffix
        return true
    }

    /// Returns `true` when [`clrType`](paramref) is
    /// (cref:System.Runtime.InteropServices.StructLayoutAttribute).
    /// ADR-0093 / issue #759: `@StructLayout(LayoutKind.…)` is a
    /// pseudo-custom attribute — the CLR consumes its arguments to set
    /// the `TypeAttributes` layout flag and to write a
    /// `ClassLayout` row, so the emitter must NOT also write it as
    /// a `CustomAttribute` row.
    /// @param clrType The resolved attribute CLR type, or `null`.
    /// @returns `true` when the attribute is `[StructLayout]`.
    func IsStructLayout(clrType Type?) bool {
        return IsPseudoAttributeType(clrType, typeof(StructLayoutAttribute))
    }

    /// Returns `true` when [`attributeType`](paramref) is
    /// (cref:System.Runtime.InteropServices.StructLayoutAttribute).
    func IsStructLayoutType(attributeType TypeSymbol?) bool -> IsPseudoAttributeType(
        attributeType,
        typeof(StructLayoutAttribute)
    )

    /// Returns `true` when [`attribute`](paramref) is
    /// (cref:System.Runtime.InteropServices.StructLayoutAttribute).
    /// @param attribute A bound attribute application.
    /// @returns `true` when the attribute is `[StructLayout]`.
    func IsStructLayout(attribute BoundAttribute?) bool -> IsStructLayoutType(attribute?.AttributeType)

    /// Finds the first `@StructLayout(...)` attribute on
    /// [`attributes`](paramref), or `null` when none is present
    /// (ADR-0093 / issue #759).
    /// @param attributes The attributes attached to a struct or class symbol.
    /// @returns The matching attribute, or `null`.
    func FindStructLayout(attributes ImmutableArray[BoundAttribute]) BoundAttribute? {
        if attributes.IsDefaultOrEmpty {
            return nil
        }
        for attr in attributes {
            if IsStructLayout(attr) {
                return attr
            }
        }
        return nil
    }

    /// Returns `true` when [`clrType`](paramref) is
    /// (cref:System.Runtime.InteropServices.FieldOffsetAttribute).
    /// ADR-0093 / issue #759: `@FieldOffset(N)` is the per-field
    /// peer of `@StructLayout` — also a pseudo-custom attribute that
    /// the emitter encodes via `AddFieldLayout` rather than as a
    /// `CustomAttribute` row.
    /// @param clrType The resolved attribute CLR type, or `null`.
    /// @returns `true` when the attribute is `[FieldOffset]`.
    func IsFieldOffset(clrType Type?) bool {
        return IsPseudoAttributeType(clrType, typeof(FieldOffsetAttribute))
    }

    /// Returns `true` when [`attributeType`](paramref) is
    /// (cref:System.Runtime.InteropServices.FieldOffsetAttribute).
    func IsFieldOffsetType(attributeType TypeSymbol?) bool -> IsPseudoAttributeType(
        attributeType,
        typeof(FieldOffsetAttribute)
    )

    /// Returns `true` when [`attribute`](paramref) is
    /// (cref:System.Runtime.InteropServices.FieldOffsetAttribute).
    /// @param attribute A bound attribute application.
    /// @returns `true` when the attribute is `[FieldOffset]`.
    func IsFieldOffset(attribute BoundAttribute?) bool -> IsFieldOffsetType(attribute?.AttributeType)

    /// Finds the first `@FieldOffset(N)` attribute on
    /// [`attributes`](paramref), or `null` when none is present.
    /// @param attributes The attributes attached to a field symbol.
    /// @returns The matching attribute, or `null`.
    func FindFieldOffset(attributes ImmutableArray[BoundAttribute]) BoundAttribute? {
        if attributes.IsDefaultOrEmpty {
            return nil
        }
        for attr in attributes {
            if IsFieldOffset(attr) {
                return attr
            }
        }
        return nil
    }

    /// Returns `true` when [`attribute`](paramref) is a CLR
    /// pseudo-custom attribute whose state lives in dedicated metadata
    /// rows rather than a `CustomAttribute` row. The emitter elides
    /// these from the user-attribute pass to avoid producing a
    /// duplicate / misleading reflection view (ADR-0086 §6,
    /// ADR-0092 §6, ADR-0093 §5, ADR-0096 §5, ADR-0084 §L5).
    /// @param attribute A bound attribute application.
    /// @returns `true` when the attribute is pseudo-custom.
    func IsPseudoCustomAttribute(attribute BoundAttribute?) bool {
        return FindPseudoAttribute(attribute?.AttributeType)?.SuppressCustomAttribute ?? false
    }

    internal func GetPseudoAttributeFlags(
        attributes ImmutableArray[BoundAttribute],
        target AttributeTargetKind,
        kind PseudoAttributeMetadataKind
    ) int32 {
        if attributes.IsDefaultOrEmpty {
            return 0
        }
        var flags = 0
        for attribute in attributes {
            let info = FindPseudoAttribute(attribute.AttributeType)
            if info != nil && attribute.Target == target && info.Targets.Contains(target) {
                flags |= info.FlagsFor(kind)
                if kind == PseudoAttributeMetadataKind.MethodImpl && IsMethodImpl(attribute) {
                    flags |= int32(GetMethodImplOptions(attribute))
                }
            }
        }
        return flags
    }

    private func FindPseudoAttribute(attributeType TypeSymbol?) PseudoAttributeInfo? {
        if attributeType == nil {
            return nil
        }
        for info in PseudoAttributeMap {
            if DeclarationBinderHandleQueries.MatchesKnownAttributeType(
                attributeType,
                info.AttributeType,
                info.AttributeType.FullName
            ) {
                return info
            }
        }
        return nil
    }

    private func IsPseudoAttributeType(attributeType TypeSymbol?, expected Type) bool ->
    FindPseudoAttribute(attributeType)?.AttributeType.FullName == expected.FullName

    private func IsPseudoAttributeType(attributeType Type?, expected Type) bool ->
    FindPseudoAttribute(attributeType)?.AttributeType.FullName == expected.FullName

    private func FindPseudoAttribute(attributeType Type?) PseudoAttributeInfo? {
        if attributeType?.FullName == nil {
            return nil
        }
        for info in PseudoAttributeMap {
            if ClrTypeUtilities.AreSame(attributeType, info.AttributeType) {
                return info
            }
        }
        return nil
    }

    /// Returns `true` when [`clrType`](paramref) is
    /// (cref:System.Runtime.CompilerServices.MethodImplAttribute).
    /// ADR-0084 §L5 / issue #806: `@MethodImpl(MethodImplOptions.…)`
    /// is a pseudo-custom attribute — its state encodes into the
    /// `MethodImpl` field of the MethodDef row (the bits read by
    /// (cref:System.Reflection.MethodBase.GetMethodImplementationFlags))
    /// rather than into a `CustomAttribute` row. Recognition is
    /// type-identity based so shadowing the source-level name cannot
    /// bypass the rule.
    /// @param clrType The resolved attribute CLR type, or `null`.
    /// @returns `true` when the attribute is `[MethodImpl]`.
    func IsMethodImpl(clrType Type?) bool {
        // Use FullName matching (not typeof identity) so the recognition
        // also fires when the attribute type comes from the consumer's
        // referenced assembly set via MetadataLoadContext rather than
        // the gsc host process. Issue #806: the production SDK build of
        // Gsharp.Extensions hit this gap — every `@MethodImpl(...)` on a
        // hot extension helper was being silently demoted to a regular
        // CustomAttribute row, leaving the MethodImpl field unchanged
        // (so AggressiveInlining never applied at runtime).
        return IsPseudoAttributeType(clrType, typeof(MethodImplAttribute))
    }

    /// Returns `true` when [`attributeType`](paramref) is
    /// (cref:System.Runtime.CompilerServices.MethodImplAttribute).
    func IsMethodImplType(attributeType TypeSymbol?) bool -> IsPseudoAttributeType(
        attributeType,
        typeof(MethodImplAttribute)
    )

    /// Returns `true` when [`attribute`](paramref) is
    /// (cref:System.Runtime.CompilerServices.MethodImplAttribute).
    /// @param attribute A bound attribute application.
    /// @returns `true` when the attribute is `[MethodImpl]`.
    func IsMethodImpl(attribute BoundAttribute?) bool -> IsMethodImplType(attribute?.AttributeType)

    /// Finds the first `@MethodImpl(...)` attribute on
    /// [`attributes`](paramref), or `null` when none is present.
    /// Recognition is type-identity based (ADR-0084 §L5 / issue #806).
    /// @param attributes The attributes attached to a function symbol.
    /// @returns The matching attribute, or `null`.
    func FindMethodImpl(attributes ImmutableArray[BoundAttribute]) BoundAttribute? {
        if attributes.IsDefaultOrEmpty {
            return nil
        }
        for attr in attributes {
            if IsMethodImpl(attr) {
                return attr
            }
        }
        return nil
    }

    /// Extracts the (cref:System.Runtime.CompilerServices.MethodImplOptions)
    /// bits from a `@MethodImpl(...)` application. The recognised
    /// constructor shapes are `MethodImpl()`,
    /// `MethodImpl(MethodImplOptions options)`, and
    /// `MethodImpl(short value)` — all map to the same options
    /// bit-field at the metadata level.
    /// @param attribute A `@MethodImpl` attribute application; may be `null`.
    /// @returns The options bits (zero when absent or unrecognised).
    func GetMethodImplOptions(attribute BoundAttribute?) MethodImplOptions {
        let argument BoundAttributeArgument? = attribute?.GetConstructorArgument(0, "methodImplOptions") ??
            attribute?.GetConstructorArgument(0, "value")
        if argument == nil {
            return default(MethodImplOptions)
        }
        if TryConvertToInt32(argument.Value, out var raw) {
            return MethodImplOptions(raw)
        }
        if argument.Value is MethodImplOptions options {
            return options
        }
        return default(MethodImplOptions)
    }

    /// ECMA-335 MethodImplAttributes.Async / MethodImplOptions.Async bit (ADR-0232, #6340).
    internal const MethodImplAsyncBit int32 = 0x2000

    /// Returns `true` when [`attribute`](paramref) sets the `MethodImplOptions.Async` (`0x2000`) bit.
    /// @param attribute A bound attribute application; may be `null`.
    /// @returns `true` when the `0x2000` bit is set on `@MethodImpl`.
    func HasMethodImplAsyncBit(attribute BoundAttribute?) bool {
        if !IsMethodImpl(attribute) {
            return false
        }
        return (int32(GetMethodImplOptions(attribute)) & MethodImplAsyncBit) != 0
    }

    /// Returns `true` when any `@MethodImpl` in [`attributes`](paramref) sets `MethodImplOptions.Synchronized`.
    /// @param attributes The declaration attributes.
    /// @returns `true` when `Synchronized` is set.
    func HasMethodImplSynchronizedBit(attributes ImmutableArray[BoundAttribute]) bool {
        if attributes.IsDefaultOrEmpty {
            return false
        }
        for attr in attributes {
            if IsMethodImpl(attr) && (int32(GetMethodImplOptions(attr)) & int32(MethodImplOptions.Synchronized)) != 0 {
                return true
            }
        }
        return false
    }

    /// Returns `true` when [`clrType`](paramref) is
    /// (cref:System.Runtime.InteropServices.MarshalAsAttribute).
    /// ADR-0096 / issue #762: `@MarshalAs(UnmanagedType.…)` is a
    /// pseudo-custom attribute — its state is encoded into a
    /// `FieldMarshal` table row and the
    /// `ParameterAttributes.HasFieldMarshal` bit, so the emitter
    /// must NOT also write it as a `CustomAttribute` row.
    /// @param clrType The resolved attribute CLR type, or `null`.
    /// @returns `true` when the attribute is `[MarshalAs]`.
    func IsMarshalAs(clrType Type?) bool {
        return IsPseudoAttributeType(clrType, typeof(MarshalAsAttribute))
    }

    /// Returns `true` when [`attributeType`](paramref) is
    /// (cref:System.Runtime.InteropServices.MarshalAsAttribute).
    func IsMarshalAsType(attributeType TypeSymbol?) bool -> IsPseudoAttributeType(
        attributeType,
        typeof(MarshalAsAttribute)
    )

    /// Returns `true` when [`attribute`](paramref) is
    /// (cref:System.Runtime.InteropServices.MarshalAsAttribute).
    /// @param attribute A bound attribute application.
    /// @returns `true` when the attribute is `[MarshalAs]`.
    func IsMarshalAs(attribute BoundAttribute?) bool -> IsMarshalAsType(attribute?.AttributeType)

    internal func GetMarshallingNamedArgument(attribute BoundAttribute?, name string) object? {
        if attribute != nil {
            for argument in attribute.NamedArguments {
                if argument.Name == name {
                    return argument.Value
                }
            }
        }
        return nil
    }

    internal func GetSourceStructCharSet(type StructSymbol) CharSet {
        let attribute = FindStructLayout((type.Definition ?? type).Attributes)
        let value = GetMarshallingNamedArgument(attribute, "CharSet")
        return if value != nil && TryConvertAttributeEnum[CharSet](value, out var charSet) {
            charSet
        } else {
            CharSet.Ansi
        }
    }

    internal func GetFieldMarshallingAttributes(field FieldSymbol) ImmutableArray[BoundAttribute] ->
    (field.OriginalDefinition ?? field).Attributes

    /// Finds the first `@MarshalAs(...)` attribute on
    /// [`attributes`](paramref), or `null` when none is present
    /// (ADR-0096 / issue #762).
    /// @param attributes The attributes attached to a parameter symbol.
    /// @returns The matching attribute, or `null`.
    func FindMarshalAs(attributes ImmutableArray[BoundAttribute]) BoundAttribute? {
        if attributes.IsDefaultOrEmpty {
            return nil
        }
        for attr in attributes {
            if IsMarshalAs(attr) {
                return attr
            }
        }
        return nil
    }
}
