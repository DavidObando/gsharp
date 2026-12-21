// <copyright file="MetadataCustomAttributeEncoder.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics
import System.Globalization
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335

/// Encodes ECMA-335 II.23.3 `CustomAttribute` constructor `MemberRef` rows and value blobs
/// directly from handle-backed symbols without `System.Type` or `System.Reflection` member
/// objects (ADR-0209 PR 5).
/// @remarks Preserves the four legacy emitter fallback encodings cited in ADR-0209 §13
/// (`Object()`, `STRING`, `int32`, `WriteSerializedString`) behind [`legacyParity`](paramref)
/// for compare-mode parity, while failing closed when `legacyParity` is `false`.
internal class MetadataCustomAttributeEncoder {
    private let metadata MetadataBuilder
    private let metadataRows MetadataRowInterner
    private let symbolEmitter MetadataSymbolEmitter
    private let imageSet ReferenceImageSet
    private let importContext CompilationImportContext
    private let compilationAssemblyName string
    private let legacyParity bool

    /// Initializes a handle-backed custom-attribute encoder over an existing metadata builder
    /// and (cref:MetadataSymbolEmitter).
    /// @param metadata The target ECMA-335 metadata builder.
    /// @param metadataRows The row interner for `MemberRef` rows.
    /// @param symbolEmitter The handle-backed symbol emitter owning `TypeRef`/`TypeSpec` caches.
    /// @param compilationAssemblyName The simple assembly name of the compilation being emitted.
    /// @param legacyParity When `true`, reproduces the ADR-0209 §13 legacy fallback encodings; when `false`, throws on unsupported shapes.
    /// @param importContext Optional compilation-owned import context for consumer-dependent substitutions (such as `Attr<SourceEnum>..ctor(T[])`); created lazily when omitted.
    internal init(
        metadata MetadataBuilder,
        metadataRows MetadataRowInterner,
        symbolEmitter MetadataSymbolEmitter,
        compilationAssemblyName string = "Default",
        legacyParity bool = true,
        importContext CompilationImportContext? = nil
    ) {
        this.metadata = metadata ?? throw ArgumentNullException(nameof(metadata))
        this.metadataRows = metadataRows ?? throw ArgumentNullException(nameof(metadataRows))
        this.symbolEmitter = symbolEmitter ?? throw ArgumentNullException(nameof(symbolEmitter))
        this.imageSet = symbolEmitter.ImageSet
        this.compilationAssemblyName = if string.IsNullOrEmpty(compilationAssemblyName) {
            "Default"
        } else {
            compilationAssemblyName
        }
        this.importContext = importContext ?? CompilationImportContext(this.imageSet, this.compilationAssemblyName)
        this.legacyParity = legacyParity
    }

    internal prop LegacyParity bool -> this.legacyParity

    /// Resolves or creates the `MemberRef` row for an imported attribute constructor without
    /// touching `ConstructorInfo` or `System.Type`.
    internal func GetAttributeConstructorReference(
        ctor MetadataMethodSymbol,
        containingType TypeSymbol? = nil
    ) MemberReferenceHandle {
        let effectiveParent = containingType ?? ctor.Owner
        if !ctor.Owner.TypeParameters.IsEmpty && !this.legacyParity {
            return this.symbolEmitter.GetMethodReference(ctor, effectiveParent)
        }
        let signature = if effectiveParent is ConstructedMetadataTypeSymbol constructed {
            MetadataTypeSubstitution.SubstituteMethodSignature(
                this.imageSet,
                ctor,
                constructed.TypeArguments,
                context: this.importContext
            )
        } else {
            ctor.Signature
        }
        let paramTypes = ImmutableArray.CreateBuilder[TypeSymbol](signature.Parameters.Length)
        for parameter in signature.Parameters {
            paramTypes.Add(parameter.Type)
        }
        let ctorSig = BlobBuilder()
        this.EncodeAttributeConstructorSignature(ctorSig, paramTypes.MoveToImmutable())
        // Legacy CustomAttributeEncoder.EmitImportedCustomAttribute (CustomAttributeEncoder.gs:761)
        // resolves the attribute type via getTypeReference(resolved), emitting a definition-only
        // TypeRef parent even for constructed generic attributes. Keep that parent in legacyParity
        // mode; faithful mode handles constructed generics via GetMethodReference above (TypeSpec).
        let parent EntityHandle = if this.legacyParity {
            this.symbolEmitter.GetTypeReference(ctor.Owner)
        } else {
            this.symbolEmitter.GetTypeHandleForMember(effectiveParent)
        }
        return this.metadataRows.AddMemberReference(
            parent,
            this.metadata.GetOrAddString(".ctor"),
            this.metadata.GetOrAddBlob(ctorSig)
        )
    }

    /// Encodes the ECMA-335 II.23.2.12 method signature for an attribute `.ctor` directly from
    /// parameter (cref:TypeSymbol) entries.
    internal func EncodeAttributeConstructorSignature(sigBlob BlobBuilder, parameterTypes ImmutableArray[TypeSymbol]) {
        BlobEncoder(sigBlob).MethodSignature(isInstanceMethod: true).Parameters(
            parameterTypes.Length,
            (r ReturnTypeEncoder) -> r.Void(),
            (ps ParametersEncoder) -> {
                for paramType in parameterTypes {
                    this.EncodeTypeForCtorSig(ps.AddParameter().Type(), paramType)
                }
            }
        )
    }

    /// Encodes one attribute constructor parameter type into [`enc`](paramref).
    /// Linear SZARRAY wrappers unwind iteratively so deep shapes remain stack-safe.
    internal func EncodeTypeForCtorSig(enc SignatureTypeEncoder, type TypeSymbol) {
        var currentEncoder = enc
        var current = UnwrapAttributeType(type)
        while this.TryGetAttributeArrayElementType(current, out var elementType) {
            currentEncoder = currentEncoder.SZArray()
            current = UnwrapAttributeType(elementType!!)
        }
        let special = MetadataTypeSubstitution.TryGetSpecialType(this.imageSet, current)
        switch special {
            case SpecialType.Boolean {
                currentEncoder.Boolean()
                return
            }
            case SpecialType.Char {
                currentEncoder.Char()
                return
            }
            case SpecialType.SByte {
                currentEncoder.SByte()
                return
            }
            case SpecialType.Byte {
                currentEncoder.Byte()
                return
            }
            case SpecialType.Int16 {
                currentEncoder.Int16()
                return
            }
            case SpecialType.UInt16 {
                currentEncoder.UInt16()
                return
            }
            case SpecialType.Int32 {
                currentEncoder.Int32()
                return
            }
            case SpecialType.UInt32 {
                currentEncoder.UInt32()
                return
            }
            case SpecialType.Int64 {
                currentEncoder.Int64()
                return
            }
            case SpecialType.UInt64 {
                currentEncoder.UInt64()
                return
            }
            case SpecialType.Single {
                currentEncoder.Single()
                return
            }
            case SpecialType.Double {
                currentEncoder.Double()
                return
            }
            case SpecialType.String {
                currentEncoder.String()
                return
            }
            case SpecialType.Object {
                currentEncoder.Object()
                return
            }
            default { }
        }
        if this.IsSystemType(current) {
            if !this.symbolEmitter.TryGetWellKnownTypeReference("System.Type", out var systemTypeRef) {
                throw InvalidOperationException("System.Type is not available in the reference image set.")
            }
            currentEncoder.Type(systemTypeRef, isValueType: false)
            return
        }
        if current is MetadataTypeSymbol mdEnum && mdEnum.Kinds.IsEnum {
            currentEncoder.Type(this.symbolEmitter.GetTypeReference(mdEnum), isValueType: true)
            return
        }
        if current is ConstructedMetadataTypeSymbol constructedEnum && constructedEnum.Definition.Kinds.IsEnum {
            let defRef = this.symbolEmitter.GetTypeReference(constructedEnum.Definition)
            if this.legacyParity {
                // Legacy CustomAttributeEncoder.EncodeClrTypeForCtorSig emits VALUETYPE + bare
                // enum TypeRef even for a nested enum inside a constructed generic type.
                currentEncoder.Type(defRef, isValueType: true)
                return
            }
            let gi = currentEncoder.GenericInstantiation(
                defRef,
                constructedEnum.TypeArguments.Length,
                isValueType: true
            )
            for arg in constructedEnum.TypeArguments {
                this.symbolEmitter.EncodeType(gi.AddArgument(), arg, applyRemaps: true)
            }
            return
        }
        if current is EnumSymbol {
            this.symbolEmitter.EncodeType(currentEncoder, current, applyRemaps: true)
            return
        }
        // ADR-0209 §13 (`CustomAttributeEncoder.gs:899-902`): legacy parity falls back to
        // System.Object so malformed or non-attribute parameter shapes stay byte-identical.
        if this.legacyParity {
            currentEncoder.Object()
            return
        }
        throw NotSupportedException("Unsupported custom attribute constructor parameter type '${current.Name}'.")
    }

    /// Tells whether [`type`](paramref) is an enum (source, metadata definition, or constructed nested enum).
    internal func IsEnumType(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        let current = UnwrapAttributeType(type)
        if current is EnumSymbol {
            return true
        }
        if current is MetadataTypeSymbol md {
            return md.Kinds.IsEnum
        }
        if current is ConstructedMetadataTypeSymbol cmd {
            return cmd.Definition.Kinds.IsEnum
        }
        return false
    }

    /// Resolves the underlying primitive (cref:TypeSymbol) of an enum without `Enum.GetUnderlyingType`.
    /// When a malformed enum has no `value__` field, returns `TypeSymbol.Int32` in `legacyParity` mode
    /// (ADR-0209 §13) and throws in faithful mode.
    internal func TryGetEnumUnderlyingType(type TypeSymbol?, out underlying TypeSymbol?) bool {
        underlying = nil
        if type == nil {
            return false
        }
        let current = UnwrapAttributeType(type)
        if current is EnumSymbol sourceEnum {
            underlying = sourceEnum.UnderlyingType
            return true
        }
        var enumDef MetadataTypeSymbol? = nil
        if current is MetadataTypeSymbol md && md.Kinds.IsEnum {
            enumDef = md
        } else if current is ConstructedMetadataTypeSymbol cmd && cmd.Definition.Kinds.IsEnum {
            enumDef = cmd.Definition
        }
        if enumDef == nil {
            return false
        }
        for field in enumDef.Fields {
            if (field.Flags & FieldAttributes.Static) == 0 && field.Name == "value__" {
                underlying = MetadataModifiers.Strip(field.FieldType)
                return true
            }
        }
        // ADR-0209 §13 (`CustomAttributeEncoder.gs:3124-3129`): defensive fallback to int32.
        if this.legacyParity {
            underlying = TypeSymbol.Int32
            return true
        }
        throw InvalidOperationException("Enum '${enumDef.FullName}' does not declare an instance 'value__' field.")
    }

    /// Tells whether [`type`](paramref) is a valid ECMA-335 II.23.3 attribute parameter or member type.
    internal func IsValidAttributeMemberType(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        let current = UnwrapAttributeType(type)
        if this.TryGetAttributeArrayElementType(current, out var elementType) {
            return this.IsValidAttributeMemberScalarType(elementType!!)
        }
        return this.IsValidAttributeMemberScalarType(current)
    }

    /// Tells whether [`type`](paramref) is a valid ECMA-335 II.23.3 scalar attribute type
    /// (primitive other than nint/nuint/decimal, string, System.Type, System.Object, or enum).
    internal func IsValidAttributeMemberScalarType(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        let current = UnwrapAttributeType(type)
        if this.IsEnumType(current) || this.IsSystemType(current) {
            return true
        }
        let special = MetadataTypeSubstitution.TryGetSpecialType(this.imageSet, current)
        return switch special {
            case SpecialType.Boolean,
            SpecialType.Char,
            SpecialType.SByte,
            SpecialType.Byte,
            SpecialType.Int16,
            SpecialType.UInt16,
            SpecialType.Int32,
            SpecialType.UInt32,
            SpecialType.Int64,
            SpecialType.UInt64,
            SpecialType.Single,
            SpecialType.Double,
            SpecialType.String,
            SpecialType.Object: true
            default: false
        }
    }

    /// Formats the canonical ECMA-335 I.8.5.2 / CLR `AssemblyQualifiedName` string for a
    /// `System.Type` custom-attribute argument or `0x55` enum tag directly from [`type`](paramref).
    /// Pass `hasSymbolicSourceProvenance: true` for source-bound type clauses (such as
    /// `typeof(System.Tuple[int32])`) so legacy-parity mode preserves symbolic argument provenance
    /// independently of `IsCompilationOwned` without altering shared interned symbol identity.
    internal func GetSerializedTypeName(type TypeSymbol, hasSymbolicSourceProvenance bool = false) string {
        let (name, assembly) = this.GetSerializedTypeParts(type, hasSymbolicSourceProvenance)
        if string.IsNullOrEmpty(assembly) {
            return name
        }
        return name + ", " + assembly
    }

    /// Splits a symbol's serialized type name into its type-name and assembly-display-name parts.
    /// Linear wrapper prefixes (arrays, pointers, byrefs, nullability, modifiers) peel iteratively
    /// so arbitrarily deep jagged chains remain stack-safe.
    internal func GetSerializedTypeParts(type TypeSymbol, hasSymbolicSourceProvenance bool = false)(
        Name string,
        Assembly string
    ) -> this.GetSerializedTypePartsCore(type, this.legacyParity, hasSymbolicSourceProvenance)

    private func GetSerializedTypePartsCore(
        type TypeSymbol,
        useLegacyHostCoreLib bool,
        hasSymbolicSourceProvenance bool
    )(Name string, Assembly string) {
        var current = type
        var suffixes List[string]? = nil
        var effectiveLegacyHostCoreLib = useLegacyHostCoreLib
        while true {
            if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                current = platformUnderlying
                continue
            }
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                continue
            }
            if current is MetadataModifiedTypeSymbol modified {
                current = modified.Unmodified
                continue
            }
            if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
                if !MetadataAssignability.IsNonNullableValueType(this.imageSet, nullableUnderlying) {
                    current = nullableUnderlying
                    continue
                }
                let nullableParts = this.BuildNullableParts(
                    nullableUnderlying,
                    effectiveLegacyHostCoreLib,
                    hasSymbolicSourceProvenance
                )
                return ApplySuffixes(nullableParts, suffixes)
            }
            if current is MetadataArrayTypeSymbol mdArray {
                // Pure imported decoded arrays (`!IsCompilationOwned`, e.g. `int[]` or `List<int>[]`)
                // map to legacy `ImportedTypeSymbol(clrType)` whose assembly identity is the target
                // reference set's corelib, not the host runtime's corelib.
                if !mdArray.IsCompilationOwned {
                    effectiveLegacyHostCoreLib = false
                }
                suffixes ??= List[string]()
                suffixes.Add(
                    if mdArray.IsVector {
                        "[]"
                    } else {
                        "[*]"
                    }
                )
                current = mdArray.ElementType
                continue
            }
            if current is SliceTypeSymbol slice {
                suffixes ??= List[string]()
                suffixes.Add("[]")
                current = slice.ElementType
                continue
            }
            if current is ArrayTypeSymbol array {
                suffixes ??= List[string]()
                suffixes.Add("[]")
                current = array.ElementType
                continue
            }
            if current is RectangularArrayTypeSymbol rect {
                suffixes ??= List[string]()
                suffixes.Add("[" + String(',', Math.Max(rect.Rank - 1, 0)) + "]")
                current = rect.ElementType
                continue
            }
            if current is PointerTypeSymbol ptr {
                suffixes ??= List[string]()
                suffixes.Add("*")
                current = ptr.PointeeType
                continue
            }
            if current is ByRefTypeSymbol byRef {
                suffixes ??= List[string]()
                suffixes.Add("&")
                current = byRef.PointeeType
                continue
            }
            break
        }
        return ApplySuffixes(
            this.GetCoreSerializedTypeParts(current, effectiveLegacyHostCoreLib, hasSymbolicSourceProvenance),
            suffixes
        )
    }

    private func GetCoreSerializedTypeParts(
        type TypeSymbol,
        useLegacyHostCoreLib bool,
        hasSymbolicSourceProvenance bool
    )(Name string, Assembly string) {
        let builtInSpecial = MetadataTypeSubstitution.TryGetBuiltInSpecialType(type)
        if builtInSpecial != SpecialType.None {
            // Legacy CustomAttributeEncoder.GetSerializedTypeParts falls back to the host runtime
            // corelib for built-in TypeSymbol instances in source/mixed-source constructions (such as
            // `typeof(Dictionary[int32, Local])` and source-written `typeof(System.Tuple[int32])`),
            // whereas decoded imported constructions such as `List<int>` use the target reference-set corelib.
            if this.legacyParity &&
                useLegacyHostCoreLib &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var legacyClr) {
                return (
                    legacyClr.FullName ?? legacyClr.Name,
                    legacyClr.Assembly.FullName ?? legacyClr.Assembly.GetName().Name ?? this.compilationAssemblyName
                )
            }
            if this.imageSet.GetTypeSymbol(this.imageSet.WellKnown.Get(builtInSpecial)) is {} wellKnownDef {
                return (wellKnownDef.FullName, wellKnownDef.Module.Identity.ToString())
            }
        }
        if type is MetadataTypeSymbol definition {
            return (definition.FullName, definition.Module.Identity.ToString())
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            let def = constructed.Definition
            let argLegacyHostCoreLib = this.legacyParity &&
                ExplicitInterfaceMetadataNaming.RetainsLegacySymbolicArguments(constructed, hasSymbolicSourceProvenance)
            return (
                def.FullName +
                    this.BuildArgumentList(
                        constructed.TypeArguments,
                        argLegacyHostCoreLib,
                        hasSymbolicSourceProvenance
                    ),
                def.Module.Identity.ToString()
            )
        }
        if this.TryGetStructuralTypeParts(type, out var structuralParts) {
            return structuralParts
        }
        if type is StructSymbol structType {
            let args = Flatten(structType.EnclosingTypeArguments, structType.TypeArguments)
            let baseName = CustomAttributeEncoder.GetMetadataTypeName(structType.Definition ?? structType)
            return (
                if args.IsDefaultOrEmpty {
                    baseName
                } else {
                    baseName + this.BuildArgumentList(args, this.legacyParity, hasSymbolicSourceProvenance)
                },
                this.compilationAssemblyName
            )
        }
        if type is InterfaceSymbol ifaceType {
            let args = Flatten(ifaceType.EnclosingTypeArguments, ifaceType.TypeArguments)
            let baseName = CustomAttributeEncoder.GetMetadataTypeName(ifaceType.Definition ?? ifaceType)
            return (
                if args.IsDefaultOrEmpty {
                    baseName
                } else {
                    baseName + this.BuildArgumentList(args, this.legacyParity, hasSymbolicSourceProvenance)
                },
                this.compilationAssemblyName
            )
        }
        if type is DelegateTypeSymbol delegateType {
            let baseName = CustomAttributeEncoder.GetMetadataTypeName(delegateType.Definition ?? delegateType)
            return (
                if delegateType.TypeArguments.IsDefaultOrEmpty {
                    baseName
                } else {
                    baseName +
                        this.BuildArgumentList(
                            delegateType.TypeArguments,
                            this.legacyParity,
                            hasSymbolicSourceProvenance
                        )
                },
                this.compilationAssemblyName
            )
        }
        if type is EnumSymbol enumType {
            let baseName = CustomAttributeEncoder.GetMetadataTypeName(enumType.Definition ?? enumType)
            return (
                if enumType.EnclosingTypeArguments.IsDefaultOrEmpty {
                    baseName
                } else {
                    baseName +
                        this.BuildArgumentList(
                            enumType.EnclosingTypeArguments,
                            this.legacyParity,
                            hasSymbolicSourceProvenance
                        )
                },
                this.compilationAssemblyName
            )
        }
        if type is MissingTypeSymbol missing {
            return (missing.FullName, missing.AssemblyIdentity?.ToString() ?? this.compilationAssemblyName)
        }
        if type is TypeParameterSymbol tp {
            return (tp.Name, string.Empty)
        }
        return (CustomAttributeEncoder.GetMetadataTypeName(type), this.compilationAssemblyName)
    }

    private func BuildArgumentList(
        typeArguments ImmutableArray[TypeSymbol],
        useLegacyHostCoreLib bool,
        hasSymbolicSourceProvenance bool
    ) string {
        let parts = [typeArguments.Length]string
        for var i = 0; i < typeArguments.Length; i++ {
            let (name, assembly) = this.GetSerializedTypePartsCore(
                typeArguments[i],
                useLegacyHostCoreLib,
                hasSymbolicSourceProvenance
            )
            parts[i] = if string.IsNullOrEmpty(assembly) {
                "[" + name + "]"
            } else {
                "[" + name + ", " + assembly + "]"
            }
        }
        return "[" + string.Join(",", parts) + "]"
    }

    private func BuildNullableParts(underlying TypeSymbol, useLegacyHostCoreLib bool, hasSymbolicSourceProvenance bool)(
        Name string,
        Assembly string
    ) {
        let (innerName, innerAssembly) = this.GetSerializedTypePartsCore(
            underlying,
            useLegacyHostCoreLib,
            hasSymbolicSourceProvenance
        )
        let suffix = "[[" + innerName + ", " + innerAssembly + "]]"
        if this.imageSet.GetTypeSymbol(this.imageSet.WellKnown.Get(SpecialType.Nullable)) is {} nullableDef {
            return (nullableDef.FullName + suffix, nullableDef.Module.Identity.ToString())
        }
        return ("System.Nullable`1" + suffix, innerAssembly)
    }

    private func TryGetStructuralTypeParts(type TypeSymbol, out parts(Name string, Assembly string)) bool {
        switch type {
            case map_ is MapTypeSymbol {
                return this.TryCloseWellKnownDefinition(
                    "System.Collections.Generic.Dictionary`2",
                    [](Name string, Assembly string){
                        this.GetSerializedTypeParts(map_.KeyType),
                        this.GetSerializedTypeParts(map_.ValueType)
                    },
                    out parts
                )
            }
            case channel is ChannelTypeSymbol {
                let openName = switch channel.Direction {
                    case ChannelDirection.In: "System.Threading.Channels.ChannelReader`1"
                    case ChannelDirection.Out: "System.Threading.Channels.ChannelWriter`1"
                    default: "System.Threading.Channels.Channel`1"
                }
                return this.TryCloseWellKnownDefinition(
                    openName,
                    [](Name string, Assembly string){this.GetSerializedTypeParts(channel.ElementType)},
                    out parts
                )
            }
            case seq is SequenceTypeSymbol {
                return this.TryCloseWellKnownDefinition(
                    "System.Collections.Generic.IEnumerable`1",
                    [](Name string, Assembly string){this.GetSerializedTypeParts(seq.ElementType)},
                    out parts
                )
            }
            case aseq is AsyncSequenceTypeSymbol {
                return this.TryCloseWellKnownDefinition(
                    "System.Collections.Generic.IAsyncEnumerable`1",
                    [](Name string, Assembly string){this.GetSerializedTypeParts(aseq.ElementType)},
                    out parts
                )
            }
            case tuple is TupleTypeSymbol {
                return this.TryGetTupleParts(tuple.ElementTypes, 0, out parts)
            }
            case fn is FunctionTypeSymbol {
                return this.TryGetFunctionParts(fn, out parts)
            }
        }
        parts = default((Name string, Assembly string))
        return false
    }

    private func TryGetTupleParts(
        elements ImmutableArray[TypeSymbol],
        start int32,
        out parts(Name string, Assembly string)
    ) bool {
        let count = if elements.IsDefault {
            0
        } else {
            elements.Length - start
        }
        if count <= 0 {
            parts = default((Name string, Assembly string))
            return false
        }
        if count <= 7 {
            let argParts = [count](Name string, Assembly string)
            for var i = 0; i < count; i++ {
                argParts[i] = this.GetSerializedTypeParts(elements[start + i])
            }
            return this.TryCloseWellKnownDefinition(
                "System.ValueTuple`" + count.ToString(CultureInfo.InvariantCulture),
                argParts,
                out parts
            )
        }
        if !this.TryGetTupleParts(elements, start + 7, out var rest) {
            parts = default((Name string, Assembly string))
            return false
        }
        let argParts = [8](Name string, Assembly string)
        for var i = 0; i < 7; i++ {
            argParts[i] = this.GetSerializedTypeParts(elements[start + i])
        }
        argParts[7] = rest
        return this.TryCloseWellKnownDefinition("System.ValueTuple`8", argParts, out parts)
    }

    private func TryGetFunctionParts(fn FunctionTypeSymbol, out parts(Name string, Assembly string)) bool {
        const MaxDelegateArity = 16
        let paramCount = fn.ParameterTypes.Length
        if paramCount > MaxDelegateArity {
            parts = default((Name string, Assembly string))
            return false
        }
        let isVoid = FunctionTypeSymbol.IsVoidReturn(fn.ReturnType)
        if isVoid && paramCount == 0 {
            return this.TryCloseWellKnownDefinition(
                "System.Action",
                Array.Empty[(Name string, Assembly string)](),
                out parts
            )
        }
        let argCount = paramCount +
            (
                if isVoid {
                    0
                } else {
                    1
                }
            )
        let argParts = [argCount](Name string, Assembly string)
        for var i = 0; i < paramCount; i++ {
            argParts[i] = this.GetSerializedTypeParts(fn.ParameterTypes[i])
        }
        if !isVoid {
            argParts[paramCount] = this.GetSerializedTypeParts(fn.ReturnType)
        }
        let openName = if isVoid {
            "System.Action`" + paramCount.ToString(CultureInfo.InvariantCulture)
        } else {
            "System.Func`" + argCount.ToString(CultureInfo.InvariantCulture)
        }
        return this.TryCloseWellKnownDefinition(openName, argParts, out parts)
    }

    private func TryCloseWellKnownDefinition(
        openDefinitionName string,
        argumentParts [](Name string, Assembly string),
        out parts(Name string, Assembly string)
    ) bool {
        let resolved = this.imageSet.WellKnown.TryGet(openDefinitionName) ??
            this.imageSet.TryResolveName(openDefinitionName)
        if resolved == nil || this.imageSet.GetTypeSymbol(resolved) is not{} openDef {
            parts = default((Name string, Assembly string))
            return false
        }
        var suffix = string.Empty
        if argumentParts.Length > 0 {
            let formatted = [argumentParts.Length]string
            for var i = 0; i < argumentParts.Length; i++ {
                formatted[i] = "[" + argumentParts[i].Name + ", " + argumentParts[i].Assembly + "]"
            }
            suffix = "[" + string.Join(",", formatted) + "]"
        }
        parts = (openDef.FullName + suffix, openDef.Module.Identity.ToString())
        return true
    }

    /// Writes the ECMA-335 II.23.3 `FieldOrPropType` byte (and enum `SerString` when `0x55`)
    /// directly from [`type`](paramref).
    internal func WriteFieldOrPropertyType(bb BlobBuilder, type TypeSymbol) {
        var current = UnwrapAttributeType(type)
        while this.TryGetAttributeArrayElementType(current, out var elementType) {
            bb.WriteByte(0x1D)
            current = UnwrapAttributeType(elementType!!)
        }
        let special = MetadataTypeSubstitution.TryGetSpecialType(this.imageSet, current)
        switch special {
            case SpecialType.Boolean {
                bb.WriteByte(0x02)
                return
            }
            case SpecialType.Char {
                bb.WriteByte(0x03)
                return
            }
            case SpecialType.SByte {
                bb.WriteByte(0x04)
                return
            }
            case SpecialType.Byte {
                bb.WriteByte(0x05)
                return
            }
            case SpecialType.Int16 {
                bb.WriteByte(0x06)
                return
            }
            case SpecialType.UInt16 {
                bb.WriteByte(0x07)
                return
            }
            case SpecialType.Int32 {
                bb.WriteByte(0x08)
                return
            }
            case SpecialType.UInt32 {
                bb.WriteByte(0x09)
                return
            }
            case SpecialType.Int64 {
                bb.WriteByte(0x0A)
                return
            }
            case SpecialType.UInt64 {
                bb.WriteByte(0x0B)
                return
            }
            case SpecialType.Single {
                bb.WriteByte(0x0C)
                return
            }
            case SpecialType.Double {
                bb.WriteByte(0x0D)
                return
            }
            case SpecialType.String {
                bb.WriteByte(0x0E)
                return
            }
            case SpecialType.Object {
                bb.WriteByte(0x51)
                return
            }
            default { }
        }
        if this.IsSystemType(current) {
            bb.WriteByte(0x50)
            return
        }
        if this.IsEnumType(current) {
            bb.WriteByte(0x55)
            bb.WriteSerializedString(this.GetSerializedTypeName(current))
            return
        }
        // ADR-0209 §13 (`CustomAttributeEncoder.gs:2292-2295`): legacy parity falls back to STRING (0x0E).
        if this.legacyParity {
            bb.WriteByte(0x0E)
            return
        }
        throw NotSupportedException("Unsupported custom attribute FieldOrPropType '${current.Name}'.")
    }

    /// Writes one ECMA-335 II.23.3 `FixedArg` value directly from [`paramType`](paramref).
    internal func WriteFixedArg(bb BlobBuilder, paramType TypeSymbol, value object?) {
        let unwrappedParam = UnwrapAttributeType(paramType)
        var effectiveValue = value
        while effectiveValue is BoundAttributeArgument{Value: BoundAttributeArgument innerArg} {
            effectiveValue = innerArg
        }
        if effectiveValue is BoundAttributeArgument argument {
            let unwrappedArgType = UnwrapAttributeType(argument.Type)
            let paramIsObject = MetadataTypeSubstitution.TryGetSpecialType(this.imageSet, unwrappedParam) ==
            SpecialType.Object
            if paramIsObject && this.TryGetEnumUnderlyingType(unwrappedArgType, out var boxedEnumUnderlying) {
                bb.WriteByte(0x55)
                bb.WriteSerializedString(this.GetSerializedTypeName(unwrappedArgType))
                this.WriteFixedArg(bb, boxedEnumUnderlying!!, argument.Value)
                return
            }
            if paramIsObject &&
                this.TryGetAttributeArrayElementType(unwrappedArgType, out var argArrayElement) &&
                this.TryGetEnumUnderlyingType(argArrayElement, out var boxedArrayEnumUnderlying) {
                bb.WriteByte(0x1D)
                bb.WriteByte(0x55)
                bb.WriteSerializedString(this.GetSerializedTypeName(UnwrapAttributeType(argArrayElement!!)))
                this.WriteArrayArg(bb, boxedArrayEnumUnderlying!!, argument.Value)
                return
            }
            if paramIsObject && this.TryGetAttributeArrayElementType(unwrappedArgType, out var widenedElement) {
                this.WriteFieldOrPropertyType(bb, unwrappedArgType)
                this.WriteArrayArg(bb, widenedElement!!, argument.Value)
                return
            }
            if paramIsObject && argument.Value == nil && this.IsSystemType(unwrappedArgType) {
                bb.WriteByte(0x50)
                bb.WriteSerializedString(nil)
                return
            }
            effectiveValue = argument.Value
        }

        if this.TryGetEnumUnderlyingType(unwrappedParam, out var enumUnderlying) {
            this.WriteFixedArg(bb, enumUnderlying!!, effectiveValue)
            return
        }

        let special = MetadataTypeSubstitution.TryGetSpecialType(this.imageSet, unwrappedParam)
        switch special {
            case SpecialType.Boolean {
                bb.WriteByte(
                    if object.Equals(effectiveValue, true) {
                        uint8(1)
                    } else {
                        uint8(0)
                    }
                )
                return
            }
            case SpecialType.Char {
                let charValue = Convert.ToUInt16(effectiveValue, CultureInfo.InvariantCulture)
                bb.WriteByte(uint8(charValue))
                bb.WriteByte(uint8((int32(charValue) >> 8)))
                return
            }
            case SpecialType.SByte {
                bb.WriteSByte(Convert.ToSByte(effectiveValue, CultureInfo.InvariantCulture))
                return
            }
            case SpecialType.Byte {
                bb.WriteByte(Convert.ToByte(effectiveValue, CultureInfo.InvariantCulture))
                return
            }
            case SpecialType.Int16 {
                bb.WriteInt16(Convert.ToInt16(effectiveValue, CultureInfo.InvariantCulture))
                return
            }
            case SpecialType.UInt16 {
                bb.WriteUInt16(Convert.ToUInt16(effectiveValue, CultureInfo.InvariantCulture))
                return
            }
            case SpecialType.Int32 {
                bb.WriteInt32(Convert.ToInt32(effectiveValue, CultureInfo.InvariantCulture))
                return
            }
            case SpecialType.UInt32 {
                bb.WriteUInt32(Convert.ToUInt32(effectiveValue, CultureInfo.InvariantCulture))
                return
            }
            case SpecialType.Int64 {
                bb.WriteInt64(Convert.ToInt64(effectiveValue, CultureInfo.InvariantCulture))
                return
            }
            case SpecialType.UInt64 {
                bb.WriteUInt64(Convert.ToUInt64(effectiveValue, CultureInfo.InvariantCulture))
                return
            }
            case SpecialType.Single {
                bb.WriteSingle(
                    if effectiveValue is char charSingle {
                        float32(uint16(charSingle))
                    } else {
                        Convert.ToSingle(effectiveValue, CultureInfo.InvariantCulture)
                    }
                )
                return
            }
            case SpecialType.Double {
                bb.WriteDouble(
                    if effectiveValue is char charDouble {
                        float64(uint16(charDouble))
                    } else {
                        Convert.ToDouble(effectiveValue, CultureInfo.InvariantCulture)
                    }
                )
                return
            }
            case SpecialType.String {
                bb.WriteSerializedString(cast[string?](effectiveValue))
                return
            }
            case SpecialType.Object {
                this.WriteBoxedObjectArg(bb, effectiveValue)
                return
            }
            default { }
        }

        if this.IsSystemType(unwrappedParam) {
            bb.WriteSerializedString(
                switch effectiveValue {
                    case symbol is TypeSymbol: this.GetSerializedTypeName(symbol)
                    case clrType is Type: clrType.AssemblyQualifiedName ?? clrType.FullName ?? clrType.Name
                    default: default(string?)
                }
            )
            return
        }

        if this.TryGetAttributeArrayElementType(unwrappedParam, out var elementType) {
            this.WriteArrayArg(bb, elementType!!, effectiveValue)
            return
        }

        // ADR-0209 §13 (`CustomAttributeEncoder.gs:2175-2188`): legacy parity falls back to SerString.
        if this.legacyParity {
            bb.WriteSerializedString(effectiveValue?.ToString())
            return
        }
        throw NotSupportedException("Unsupported custom attribute fixed argument type '${unwrappedParam.Name}'.")
    }

    /// Writes an ECMA-335 II.23.3 SZARRAY argument (`0xFFFFFFFF` for null, otherwise Int32 length + elements).
    internal func WriteArrayArg(bb BlobBuilder, elementType TypeSymbol, value object?) {
        if value == nil {
            bb.WriteUInt32(0xFFFFFFFFu)
            return
        }
        let array = cast[Array](value)
        bb.WriteInt32(array.Length)
        for var i = 0; i < array.Length; i++ {
            this.WriteFixedArg(bb, elementType, array.GetValue(i))
        }
    }

    private func WriteBoxedObjectArg(bb BlobBuilder, value object?) {
        if value == nil {
            bb.WriteByte(0x0E)
            bb.WriteSerializedString(nil)
            return
        }
        if value is TypeSymbol || value is Type {
            bb.WriteByte(0x50)
            bb.WriteSerializedString(
                switch value {
                    case symbol is TypeSymbol: this.GetSerializedTypeName(symbol)
                    case clrType is Type: clrType.AssemblyQualifiedName ?? clrType.FullName ?? clrType.Name
                    default: default(string?)
                }
            )
            return
        }
        if this.TryGetBoxedValueTypeSymbol(value, out var boxedType) {
            this.WriteFieldOrPropertyType(bb, boxedType!!)
            this.WriteFixedArg(bb, boxedType!!, value)
            return
        }
        if this.legacyParity {
            bb.WriteByte(0x0E)
            bb.WriteSerializedString(value.ToString())
            return
        }
        throw NotSupportedException("Unsupported boxed custom attribute value of type '${value.GetType().Name}'.")
    }

    private func TryGetBoxedValueTypeSymbol(value object, out boxedType TypeSymbol?) bool {
        switch value {
            case _ is bool {
                boxedType = TypeSymbol.Bool
                return true
            }
            case _ is char {
                boxedType = TypeSymbol.Char
                return true
            }
            case _ is int8 {
                boxedType = TypeSymbol.Int8
                return true
            }
            case _ is uint8 {
                boxedType = TypeSymbol.UInt8
                return true
            }
            case _ is int16 {
                boxedType = TypeSymbol.Int16
                return true
            }
            case _ is uint16 {
                boxedType = TypeSymbol.UInt16
                return true
            }
            case _ is int32 {
                boxedType = TypeSymbol.Int32
                return true
            }
            case _ is uint32 {
                boxedType = TypeSymbol.UInt32
                return true
            }
            case _ is int64 {
                boxedType = TypeSymbol.Int64
                return true
            }
            case _ is uint64 {
                boxedType = TypeSymbol.UInt64
                return true
            }
            case _ is float32 {
                boxedType = TypeSymbol.Float32
                return true
            }
            case _ is float64 {
                boxedType = TypeSymbol.Float64
                return true
            }
            case _ is string {
                boxedType = TypeSymbol.String
                return true
            }
            case arr is Array {
                // Match exact runtime array element types rather than CLR `is []T` assignability:
                // CLR treats `uint32[]` as `int32[]` (and same for sbyte/byte, short/ushort,
                // long/ulong, and int-backed enum arrays) and treats `Type[]`/`TypeSymbol[]`/
                // `string[]` as `object[]` via array covariance.
                let arrType = arr.GetType()
                if !arrType.IsArray || arrType.GetArrayRank() != 1 || arrType.GetElementType() is not{} elemType {
                    boxedType = nil
                    return false
                }
                if !this.legacyParity && !arrType.IsSZArray {
                    boxedType = nil
                    return false
                }
                if elemType.IsEnum {
                    if this.TryResolveRuntimeEnumSymbol(elemType, out var elemEnum) {
                        boxedType = this.importContext.GetArray(elemEnum!!)
                        return true
                    }
                    boxedType = nil
                    return false
                }
                if ClrTypeUtilities.AreSame(elemType, typeof(bool)) {
                    boxedType = this.imageSet.GetArray(TypeSymbol.Bool)
                    return true
                }
                if ClrTypeUtilities.AreSame(elemType, typeof(char)) {
                    boxedType = this.imageSet.GetArray(TypeSymbol.Char)
                    return true
                }
                if ClrTypeUtilities.AreSame(elemType, typeof(int8)) {
                    boxedType = this.imageSet.GetArray(TypeSymbol.Int8)
                    return true
                }
                if ClrTypeUtilities.AreSame(elemType, typeof(uint8)) {
                    boxedType = this.imageSet.GetArray(TypeSymbol.UInt8)
                    return true
                }
                if ClrTypeUtilities.AreSame(elemType, typeof(int16)) {
                    boxedType = this.imageSet.GetArray(TypeSymbol.Int16)
                    return true
                }
                if ClrTypeUtilities.AreSame(elemType, typeof(uint16)) {
                    boxedType = this.imageSet.GetArray(TypeSymbol.UInt16)
                    return true
                }
                if ClrTypeUtilities.AreSame(elemType, typeof(int32)) {
                    boxedType = this.imageSet.GetArray(TypeSymbol.Int32)
                    return true
                }
                if ClrTypeUtilities.AreSame(elemType, typeof(uint32)) {
                    boxedType = this.imageSet.GetArray(TypeSymbol.UInt32)
                    return true
                }
                if ClrTypeUtilities.AreSame(elemType, typeof(int64)) {
                    boxedType = this.imageSet.GetArray(TypeSymbol.Int64)
                    return true
                }
                if ClrTypeUtilities.AreSame(elemType, typeof(uint64)) {
                    boxedType = this.imageSet.GetArray(TypeSymbol.UInt64)
                    return true
                }
                if ClrTypeUtilities.AreSame(elemType, typeof(float32)) {
                    boxedType = this.imageSet.GetArray(TypeSymbol.Float32)
                    return true
                }
                if ClrTypeUtilities.AreSame(elemType, typeof(float64)) {
                    boxedType = this.imageSet.GetArray(TypeSymbol.Float64)
                    return true
                }
                if ClrTypeUtilities.AreSame(elemType, typeof(string)) {
                    boxedType = this.imageSet.GetArray(TypeSymbol.String)
                    return true
                }
                if IsSameOrDerivedFrom(elemType, typeof(Type)) || IsSameOrDerivedFrom(elemType, typeof(TypeSymbol)) {
                    if this.TryGetSystemTypeSymbol() is {} sysTypeDef {
                        boxedType = this.imageSet.GetArray(sysTypeDef)
                        return true
                    }
                    boxedType = nil
                    return false
                }
                if ClrTypeUtilities.AreSame(elemType, typeof(object)) {
                    boxedType = this.imageSet.GetArray(TypeSymbol.Object)
                    return true
                }
                boxedType = nil
                return false
            }
            case enumVal is Enum {
                if this.TryResolveRuntimeEnumSymbol(enumVal.GetType(), out var enumSymbol) {
                    boxedType = enumSymbol
                    return true
                }
            }
            default { }
        }
        boxedType = nil
        return false
    }

    private func TryResolveRuntimeEnumSymbol(enumRuntimeType Type, out enumSymbol TypeSymbol?) bool {
        if enumRuntimeType.IsGenericType && !enumRuntimeType.IsGenericTypeDefinition {
            return this.TryResolveRuntimeTypeSymbol(enumRuntimeType, out enumSymbol)
        }
        if this.TryResolveRuntimeTypeDefinition(enumRuntimeType, out var defSym) {
            enumSymbol = defSym
            return true
        }
        enumSymbol = nil
        return false
    }

    private func TryResolveRuntimeTypeSymbol(runtimeType Type, out symbol TypeSymbol?) bool {
        symbol = nil
        if runtimeType.IsPointer {
            if runtimeType.GetElementType() is {} ptrElem &&
                this.TryResolveRuntimeTypeSymbol(ptrElem, out var ptrElemSym) {
                symbol = PointerTypeSymbol.Get(ptrElemSym!!)
                return true
            }
            return false
        }
        if runtimeType.IsArray {
            if runtimeType.GetElementType() is not{} arrElem ||
                !this.TryResolveRuntimeTypeSymbol(arrElem, out var arrElemSym) {
                return false
            }
            if runtimeType.IsSZArray {
                symbol = this.importContext.GetArray(arrElemSym!!)
                return true
            }
            let rank = runtimeType.GetArrayRank()
            symbol = if rank == 1 {
                this.importContext.GetNonVectorArray(arrElemSym!!)
            } else {
                RectangularArrayTypeSymbol.Get(arrElemSym!!, rank)
            }
            return true
        }
        if runtimeType.IsGenericType && !runtimeType.IsGenericTypeDefinition {
            let openDef = runtimeType.GetGenericTypeDefinition()
            if !this.TryResolveRuntimeTypeDefinition(openDef, out var defSym) {
                return false
            }
            let clrArgs = runtimeType.GetGenericArguments()
            let argBuilder = ImmutableArray.CreateBuilder[TypeSymbol](clrArgs.Length)
            for arg in clrArgs {
                if !this.TryResolveRuntimeTypeSymbol(arg, out var argSym) {
                    return false
                }
                argBuilder.Add(argSym!!)
            }
            return MetadataTypeSubstitution.TryConstruct(
                this.imageSet,
                defSym!!,
                argBuilder.MoveToImmutable(),
                out symbol,
                this.importContext
            )
        }
        if this.TryResolveRuntimeTypeDefinition(runtimeType, out var plainDef) {
            symbol = plainDef
            return true
        }
        return false
    }

    private func TryResolveRuntimeTypeDefinition(runtimeType Type, out defSymbol MetadataTypeSymbol?) bool {
        defSymbol = nil
        if runtimeType.FullName is not{} fullName {
            return false
        }
        let runtimeAsm = runtimeType.Assembly
        let runtimeAsmName = runtimeAsm.GetName().Name
        if !string.IsNullOrEmpty(runtimeAsmName) &&
            this.imageSet.TryResolveNameInAssembly(runtimeAsmName, fullName) is {} byAssembly &&
            this.imageSet.GetTypeSymbol(byAssembly) is {} matchedByAssembly {
            defSymbol = matchedByAssembly
            return true
        }
        // Map host runtime core-library types (System.Private.CoreLib / mscorlib) to the target
        // reference set's core library (for example System.Runtime in targeting packs).
        if MetadataTypeKeys.IsCoreLibrary(runtimeAsm) {
            if this.imageSet.WellKnown.Get(SpecialType.Object).Module is {} targetCore &&
                this.imageSet.TryResolveNameInAssembly(targetCore.Identity.Name, fullName) is {} byCore &&
                this.imageSet.GetTypeSymbol(byCore) is {} matchedCore {
                defSymbol = matchedCore
                return true
            }
            if this.imageSet.TryResolveNameInAssembly("System.Runtime", fullName) is {} byRuntime &&
                this.imageSet.GetTypeSymbol(byRuntime) is {} matchedRuntime {
                defSymbol = matchedRuntime
                return true
            }
        }
        return false
    }

    /// Writes one ECMA-335 II.23.3 `NamedArg` (`FIELD` `0x53` or `PROPERTY` `0x54`).
    internal func WriteNamedArg(
        bb BlobBuilder,
        isProperty bool,
        memberName string,
        memberType TypeSymbol,
        value object?
    ) {
        bb.WriteByte(
            if isProperty {
                uint8(0x54)
            } else {
                uint8(0x53)
            }
        )
        this.WriteFieldOrPropertyType(bb, memberType)
        bb.WriteSerializedString(memberName)
        this.WriteFixedArg(bb, memberType, value)
    }

    /// Writes a named `FIELD` (`0x53`) argument directly from a (cref:MetadataFieldSymbol).
    internal func WriteNamedFieldArg(
        bb BlobBuilder,
        field MetadataFieldSymbol,
        value object?,
        declaringTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol])
    ) {
        let memberType = if declaringTypeArguments.IsDefaultOrEmpty {
            field.FieldType
        } else {
            MetadataTypeSubstitution.Substitute(
                this.imageSet,
                field.FieldType,
                MetadataTypeMap.ForType(field.Owner, declaringTypeArguments),
                this.importContext
            )
        }
        this.WriteNamedArg(bb, isProperty: false, field.Name, memberType, value)
    }

    /// Writes a named `PROPERTY` (`0x54`) argument directly from a (cref:MetadataPropertySymbol).
    internal func WriteNamedPropertyArg(
        bb BlobBuilder,
        property MetadataPropertySymbol,
        value object?,
        declaringTypeArguments ImmutableArray[TypeSymbol] = default(ImmutableArray[TypeSymbol])
    ) {
        let memberType = if declaringTypeArguments.IsDefaultOrEmpty {
            property.Signature.ReturnType
        } else {
            MetadataTypeSubstitution
                .SubstitutePropertySignature(this.imageSet, property, declaringTypeArguments, this.importContext)
                .ReturnType
        }
        this.WriteNamedArg(bb, isProperty: true, property.Name, memberType, value)
    }

    /// Resolves a writable public instance field or non-indexer property on an imported attribute
    /// type hierarchy without reflection.
    internal func TryResolveImportedNamedMember(
        attributeType TypeSymbol,
        requestedName string,
        out memberType TypeSymbol?,
        out isProperty bool,
        out metadataName string?
    ) bool {
        let selected = SelectImportedNamedMember(imageSet, importContext, attributeType, requestedName, out memberType)
        isProperty = selected is MetadataPropertySymbol
        metadataName = selected?.Name
        return selected != nil
    }

    /// Builds a complete ECMA-335 II.23.3 custom-attribute value blob (prolog `0x0001`,
    /// fixed arguments, `NumNamed`, named arguments).
    internal func BuildAttributeValueBlob(
        parameterTypes ImmutableArray[TypeSymbol],
        fixedArguments []object?,
        namedArguments ImmutableArray[(IsProperty bool, Name string, Type TypeSymbol, Value object?)] = default(
            ImmutableArray[(IsProperty bool, Name string, Type TypeSymbol, Value object?)]
        )
    ) BlobBuilder {
        if parameterTypes.Length != fixedArguments.Length {
            throw ArgumentException(
                "Attribute constructor expects ${parameterTypes.Length} fixed argument(s), got ${fixedArguments.Length}.",
                nameof(fixedArguments)
            )
        }
        let valueBlob = BlobBuilder()
        valueBlob.WriteUInt16(0x0001)
        for var i = 0; i < parameterTypes.Length; i++ {
            this.WriteFixedArg(valueBlob, parameterTypes[i], fixedArguments[i])
        }
        let namedCount = if namedArguments.IsDefault {
            0
        } else {
            namedArguments.Length
        }
        valueBlob.WriteUInt16(uint16(namedCount))
        for var i = 0; i < namedCount; i++ {
            let named = namedArguments[i]
            this.WriteNamedArg(valueBlob, named.IsProperty, named.Name, named.Type, named.Value)
        }
        return valueBlob
    }

    /// Emits a `CustomAttribute` row for [`ctor`](paramref) on [`parent`](paramref) completely
    /// from handle-backed symbols.
    internal func EmitCustomAttribute(
        parent EntityHandle,
        ctor MetadataMethodSymbol,
        containingType TypeSymbol?,
        fixedArguments []object?,
        namedArguments ImmutableArray[(IsProperty bool, Name string, Type TypeSymbol, Value object?)] = default(
            ImmutableArray[(IsProperty bool, Name string, Type TypeSymbol, Value object?)]
        )
    ) CustomAttributeHandle {
        let effectiveParent = containingType ?? ctor.Owner
        let signature = if effectiveParent is ConstructedMetadataTypeSymbol constructed {
            MetadataTypeSubstitution.SubstituteMethodSignature(
                this.imageSet,
                ctor,
                constructed.TypeArguments,
                context: this.importContext
            )
        } else {
            ctor.Signature
        }
        let paramTypes = ImmutableArray.CreateBuilder[TypeSymbol](signature.Parameters.Length)
        for parameter in signature.Parameters {
            paramTypes.Add(parameter.Type)
        }
        let ctorRef = this.GetAttributeConstructorReference(ctor, effectiveParent)
        let valueBlob = this.BuildAttributeValueBlob(paramTypes.MoveToImmutable(), fixedArguments, namedArguments)
        return this.metadata.AddCustomAttribute(parent, ctorRef, this.metadata.GetOrAddBlob(valueBlob))
    }

    /// Emits a parameterless custom attribute resolved from the reference image set without `System.Type`.
    internal func EmitParameterlessAttribute(parent EntityHandle, attributeFullName string) CustomAttributeHandle {
        if !this.symbolEmitter.TryGetWellKnownTypeReference(attributeFullName, out var attrTypeRef) {
            throw InvalidOperationException(
                "Attribute '${attributeFullName}' is not available in the reference image set."
            )
        }
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            0,
            (r ReturnTypeEncoder) -> r.Void(),
            (_ ParametersEncoder) -> { }
        )
        let ctorRef = this.metadataRows.AddMemberReference(
            attrTypeRef,
            this.metadata.GetOrAddString(".ctor"),
            this.metadata.GetOrAddBlob(ctorSig)
        )
        let valueBlob = BlobBuilder()
        valueBlob.WriteUInt16(0x0001)
        valueBlob.WriteUInt16(0)
        return this.metadata.AddCustomAttribute(parent, ctorRef, this.metadata.GetOrAddBlob(valueBlob))
    }

    /// Emits a single-string custom attribute resolved from the reference image set without `System.Type`.
    internal func EmitStringAttribute(
        parent EntityHandle,
        attributeFullName string,
        value string
    ) CustomAttributeHandle {
        if !this.symbolEmitter.TryGetWellKnownTypeReference(attributeFullName, out var attrTypeRef) {
            throw InvalidOperationException(
                "Attribute '${attributeFullName}' is not available in the reference image set."
            )
        }
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig)
            .MethodSignature(isInstanceMethod: true)
            .Parameters(1, (r ReturnTypeEncoder) -> r.Void(), (p ParametersEncoder) -> p.AddParameter().Type().String())
        let ctorRef = this.metadataRows.AddMemberReference(
            attrTypeRef,
            this.metadata.GetOrAddString(".ctor"),
            this.metadata.GetOrAddBlob(ctorSig)
        )
        let valueBlob = BlobBuilder()
        valueBlob.WriteUInt16(0x0001)
        valueBlob.WriteSerializedString(value)
        valueBlob.WriteUInt16(0)
        return this.metadata.AddCustomAttribute(parent, ctorRef, this.metadata.GetOrAddBlob(valueBlob))
    }

    /// Emits a two-string custom attribute resolved from the reference image set without `System.Type`.
    internal func EmitStringPairAttribute(
        parent EntityHandle,
        attributeFullName string,
        firstValue string,
        secondValue string
    ) CustomAttributeHandle {
        if !this.symbolEmitter.TryGetWellKnownTypeReference(attributeFullName, out var attrTypeRef) {
            throw InvalidOperationException(
                "Attribute '${attributeFullName}' is not available in the reference image set."
            )
        }
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            2,
            (r ReturnTypeEncoder) -> r.Void(),
            (p ParametersEncoder) -> {
                p.AddParameter().Type().String()
                p.AddParameter().Type().String()
            }
        )
        let ctorRef = this.metadataRows.AddMemberReference(
            attrTypeRef,
            this.metadata.GetOrAddString(".ctor"),
            this.metadata.GetOrAddBlob(ctorSig)
        )
        let valueBlob = BlobBuilder()
        valueBlob.WriteUInt16(0x0001)
        valueBlob.WriteSerializedString(firstValue)
        valueBlob.WriteSerializedString(secondValue)
        valueBlob.WriteUInt16(0)
        return this.metadata.AddCustomAttribute(parent, ctorRef, this.metadata.GetOrAddBlob(valueBlob))
    }

    /// Emits `System.Diagnostics.DebuggableAttribute(DebuggingModes)` directly from handle-backed
    /// symbols without `System.Type` or `GetNestedType`.
    internal func EmitDebuggableAttribute(parent EntityHandle, optimize bool) CustomAttributeHandle {
        if !this.symbolEmitter.TryGetWellKnownTypeReference(
            "System.Diagnostics.DebuggableAttribute",
            out var attrTypeRef
        ) {
            throw InvalidOperationException(
                "System.Diagnostics.DebuggableAttribute is not available in the reference image set."
            )
        }
        if !this.symbolEmitter.TryGetWellKnownTypeReference(
            "System.Diagnostics.DebuggableAttribute+DebuggingModes",
            out var modesTypeRef
        ) {
            throw InvalidOperationException(
                "System.Diagnostics.DebuggableAttribute+DebuggingModes is not available in the reference image set."
            )
        }
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig)
            .MethodSignature(isInstanceMethod: true)
            .Parameters(
                1,
                (r ReturnTypeEncoder) -> r.Void(),
                (p ParametersEncoder) -> p.AddParameter().Type().Type(modesTypeRef, isValueType: true)
            )
        let ctorRef = this.metadataRows.AddMemberReference(
            attrTypeRef,
            this.metadata.GetOrAddString(".ctor"),
            this.metadata.GetOrAddBlob(ctorSig)
        )
        let flags = if optimize {
            DebuggableAttribute.DebuggingModes.IgnoreSymbolStoreSequencePoints
        } else {
            DebuggableAttribute.DebuggingModes.Default | DebuggableAttribute.DebuggingModes.DisableOptimizations
        }
        let valueBlob = BlobBuilder()
        valueBlob.WriteUInt16(0x0001)
        valueBlob.WriteInt32(int32(flags))
        valueBlob.WriteUInt16(0)
        return this.metadata.AddCustomAttribute(parent, ctorRef, this.metadata.GetOrAddBlob(valueBlob))
    }

    /// Emits `System.Runtime.CompilerServices.DecimalConstantAttribute(byte, byte, uint, uint, uint)`
    /// directly from handle-backed symbols without `typeof(DecimalConstantAttribute)`.
    internal func EmitDecimalConstantAttribute(parent EntityHandle, value decimal) CustomAttributeHandle {
        if !this.symbolEmitter.TryGetWellKnownTypeReference(
            "System.Runtime.CompilerServices.DecimalConstantAttribute",
            out var attrTypeRef
        ) {
            throw InvalidOperationException(
                "System.Runtime.CompilerServices.DecimalConstantAttribute is not available in the reference image set."
            )
        }
        let ctorSig = BlobBuilder()
        BlobEncoder(ctorSig).MethodSignature(isInstanceMethod: true).Parameters(
            5,
            (returns ReturnTypeEncoder) -> returns.Void(),
            (parameters ParametersEncoder) -> {
                parameters.AddParameter().Type().Byte()
                parameters.AddParameter().Type().Byte()
                parameters.AddParameter().Type().UInt32()
                parameters.AddParameter().Type().UInt32()
                parameters.AddParameter().Type().UInt32()
            }
        )
        let ctorRef = this.metadataRows.AddMemberReference(
            attrTypeRef,
            this.metadata.GetOrAddString(".ctor"),
            this.metadata.GetOrAddBlob(ctorSig)
        )
        let bits = decimal.GetBits(value)
        let valueBlob = BlobBuilder()
        valueBlob.WriteUInt16(0x0001)
        valueBlob.WriteByte(uint8(((bits[3] >> 16) & 0x7F)))
        valueBlob.WriteByte(
            uint8(
                if bits[3] < 0 {
                    1
                } else {
                    0
                }
            )
        )
        valueBlob.WriteUInt32(unchecked(uint32(bits[2])))
        valueBlob.WriteUInt32(unchecked(uint32(bits[1])))
        valueBlob.WriteUInt32(unchecked(uint32(bits[0])))
        valueBlob.WriteUInt16(0)
        return this.metadata.AddCustomAttribute(parent, ctorRef, this.metadata.GetOrAddBlob(valueBlob))
    }

    private func TryGetSystemTypeSymbol() MetadataTypeSymbol? {
        let resolved = this.imageSet.WellKnown.TryGet("System.Type") ?? this.imageSet.TryResolveName("System.Type")
        return if resolved != nil {
            this.imageSet.GetTypeSymbol(resolved)
        } else {
            nil
        }
    }

    private func IsSystemType(type TypeSymbol) bool {
        if type is MetadataTypeSymbol md {
            return md.FullName == "System.Type" &&
                (md.Module.IsCoreLibrary || object.ReferenceEquals(md, this.TryGetSystemTypeSymbol()))
        }
        return false
    }

    private func TryGetAttributeArrayElementType(type TypeSymbol, out elementType TypeSymbol?) bool {
        let current = UnwrapAttributeType(type)
        // Legacy CustomAttributeEncoder checks `t.IsArray && t.GetArrayRank() == 1`, which admits
        // both vector (`[]`) and rank-1 non-vector (`[*]`) arrays. Faithful mode restricts to vectors.
        if current is MetadataArrayTypeSymbol mdArray && (mdArray.IsVector || this.legacyParity) {
            elementType = mdArray.ElementType
            return true
        }
        if current is SliceTypeSymbol slice {
            elementType = slice.ElementType
            return true
        }
        if current is ArrayTypeSymbol array {
            elementType = array.ElementType
            return true
        }
        elementType = nil
        return false
    }

    private func UnwrapAttributeType(type TypeSymbol) TypeSymbol -> MetadataAssignability.UnwrapStructural(
        this.imageSet,
        type
    )

    shared {
        internal func SelectImportedNamedMember(
            imageSet ReferenceImageSet,
            importContext CompilationImportContext?,
            attributeType TypeSymbol,
            requestedName string,
            out memberType TypeSymbol?
        ) Symbol? {
            memberType = nil
            let propertyCandidates = List[(Member Symbol, Type TypeSymbol)]()
            let fieldCandidates = List[(Member Symbol, Type TypeSymbol)]()
            let seenPropertySignatures = List[(Name string, Type TypeSymbol)]()
            var current TypeSymbol? = MetadataAssignability.UnwrapStructural(imageSet, attributeType)
            let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
            while current != nil {
                var def MetadataTypeSymbol? = nil
                var typeArgs = ImmutableArray[TypeSymbol].Empty
                if current is MetadataTypeSymbol md {
                    def = md
                } else if current is ConstructedMetadataTypeSymbol cmd {
                    def = cmd.Definition
                    typeArgs = cmd.TypeArguments
                } else {
                    break
                }
                if !visited.Add(def) {
                    break
                }
                let typeMap = if typeArgs.IsEmpty {
                    MetadataTypeMap.Empty
                } else {
                    MetadataTypeMap.ForType(def, typeArgs)
                }
                for prop in def.Properties {
                    if !prop.Signature.Parameters.IsEmpty {
                        continue
                    }
                    let getter = if prop.Getter.IsNil {
                        default(MetadataMethodSymbol?)
                    } else {
                        def.Module.GetMethodSymbol(prop.Getter)
                    }
                    let setter = if prop.Setter.IsNil {
                        default(MetadataMethodSymbol?)
                    } else {
                        def.Module.GetMethodSymbol(prop.Setter)
                    }
                    let getterIsPublicInstance = getter != nil &&
                        (getter.Flags & MethodAttributes.Static) == 0 &&
                        (getter.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public
                    let setterIsPublicInstance = setter != nil &&
                        (setter.Flags & MethodAttributes.Static) == 0 &&
                        (setter.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public
                    if !getterIsPublicInstance && !setterIsPublicInstance {
                        continue
                    }
                    let resolvedPropType = if typeMap.IsEmpty {
                        prop.Signature.ReturnType
                    } else {
                        MetadataTypeSubstitution.Substitute(imageSet, prop.Signature.ReturnType, typeMap, importContext)
                    }
                    // Match reflection Type.GetMembers property hiding by (name, propertyType, indexParams):
                    // a derived get-only `int X` hides base writable `int X`, while derived get-only
                    // `string X` does NOT hide base writable `int X`.
                    var hidden = false
                    for seen in seenPropertySignatures {
                        if seen.Name == prop.Name &&
                            MetadataAssignability.AreStructurallyEqual(
                                imageSet,
                                seen.Type,
                                resolvedPropType,
                                importContext
                            ) {
                            hidden = true
                            break
                        }
                    }
                    if !hidden {
                        seenPropertySignatures.Add((prop.Name, resolvedPropType))
                        if setterIsPublicInstance {
                            propertyCandidates.Add((prop, resolvedPropType))
                        }
                    }
                }
                for field in def.Fields {
                    if (field.Flags & FieldAttributes.Static) != 0 ||
                        (field.Flags & FieldAttributes.FieldAccessMask) != FieldAttributes.Public {
                        continue
                    }
                    // Reflection Type.GetMembers does NOT hide base fields by name (MetadataMemberLookup.gs:1219),
                    // so a derived `readonly` field X must not suppress an inherited writable field X.
                    if (field.Flags & FieldAttributes.InitOnly) == 0 && (field.Flags & FieldAttributes.Literal) == 0 {
                        let resolvedFieldType = if typeMap.IsEmpty {
                            field.FieldType
                        } else {
                            MetadataTypeSubstitution.Substitute(imageSet, field.FieldType, typeMap, importContext)
                        }
                        fieldCandidates.Add((field, resolvedFieldType))
                    }
                }
                let nextBase = def.BaseType
                current = if nextBase == nil || nextBase is MissingTypeSymbol {
                    nil
                } else if typeMap.IsEmpty {
                    nextBase
                } else {
                    MetadataTypeSubstitution.Substitute(imageSet, nextBase, typeMap, importContext)
                }
            }
            // Reflection Type.GetMembers enumerates properties across the entire inheritance chain
            // BEFORE fields across the hierarchy, so a derived writable field must not shadow an
            // inherited writable property of the same name.
            let candidates = List[(Member Symbol, Type TypeSymbol)](propertyCandidates.Count + fieldCandidates.Count)
            candidates.AddRange(propertyCandidates)
            candidates.AddRange(fieldCandidates)
            for candidate in candidates {
                if candidate.Member.Name == requestedName {
                    memberType = candidate.Type
                    return candidate.Member
                }
            }
            let memberNames = [candidates.Count]string
            for var i = 0; i < candidates.Count; i++ {
                memberNames[i] = candidates[i].Member.Name
            }
            for candidate in candidates {
                if SyntaxFacts.GetEmittedIdentifier(
                    candidate.Member.Name,
                    IdentifierNameContext.General,
                    memberNames
                ) == requestedName {
                    memberType = candidate.Type
                    return candidate.Member
                }
            }
            return nil
        }

        private func IsSameOrDerivedFrom(type Type, ancestor Type) bool {
            var current Type? = type
            while current != nil {
                if ClrTypeUtilities.AreSame(current, ancestor) {
                    return true
                }
                current = current.BaseType
            }
            return false
        }

        private func ApplySuffixes(parts(Name string, Assembly string), suffixes List[string]?)(
            Name string,
            Assembly string
        ) {
            if suffixes == nil || suffixes.Count == 0 {
                return parts
            }
            var name = parts.Name
            for var i = suffixes.Count - 1; i >= 0; i-- {
                name += suffixes[i]
            }
            return (name, parts.Assembly)
        }

        private func Flatten(enclosing ImmutableArray[TypeSymbol], own ImmutableArray[TypeSymbol]) ImmutableArray[
            TypeSymbol
        ] {
            let head = if enclosing.IsDefault {
                ImmutableArray[TypeSymbol].Empty
            } else {
                enclosing
            }
            return if own.IsDefaultOrEmpty {
                head
            } else {
                head.AddRange(own)
            }
        }
    }
}
