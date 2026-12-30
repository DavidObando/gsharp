// <copyright file="MetadataMemberComparison.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Binding
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.ComponentModel
import System.Globalization
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335

/// Compares the members of every type definition with the context (ADR-0209 section 7, Q6 to Q10).
/// @remarks Each member has an identity (kind, table, row), its own row data that always compares, and a signature part.
/// A member whose signature names a type that the context cannot load is written `signature-missing` on both sides.
/// The grain is the member, not the type (table 7b). One function spells each part for both sides.
internal shared class MetadataMemberComparison {
    private let AllDeclared BindingFlags = BindingFlags.DeclaredOnly |
        BindingFlags.Instance |
        BindingFlags.Static |
        BindingFlags.Public |
        BindingFlags.NonPublic

    /// Compares the members of each type of each searched module.
    internal func Compare(
        resolver ReferenceResolver,
        set ReferenceImageSet,
        result List[ModelDisagreement],
        skipHostFallback bool
    ) {
        for var m = 0; m < set.SearchedCount; m++ {
            let module = set.Modules[m]
            if !MetadataModelComparison.Includes(resolver, module, skipHostFallback) {
                continue
            }
            for fullName in module.DefinedNames {
                module.TryGetDefinition(fullName, out var handle)
                let symbol = module.GetTypeSymbol(handle)
                let type = resolver.FindTypeForComparison(module.Identity.Name, fullName)
                if type == nil {
                    continue
                }
                Add(
                    result,
                    module,
                    fullName,
                    TypeMembers(type, module),
                    SymbolMembers(symbol, skipRuntimeHiddenVtblGaps: type.IsRuntimeProvidedType())
                )
                CompareMemberMetadata(result, module, fullName, type, symbol)
                if !type.IsNested && type.IsAbstract && type.IsSealed && !type.IsGenericTypeDefinition {
                    CompareExtensionBlocks(result, module, fullName, resolver, set, type, symbol)
                }
            }
        }
    }

    private func CompareExtensionBlocks(
        result List[ModelDisagreement],
        module MetadataModule,
        fullName string,
        resolver ReferenceResolver,
        set ReferenceImageSet,
        type Type,
        symbol MetadataTypeSymbol
    ) {
        let expectedLines = ImportedExtensionBlockMetadata.Describe(resolver.GetExtensionBlockMembers(type))
        let actualLines = ImportedExtensionBlockMetadata.Describe(set.GetExtensionBlockMembers(symbol))
        let limit = Math.Max(expectedLines.Count, actualLines.Count)
        for var i = 0; i < limit; i++ {
            let expected = if i < expectedLines.Count { expectedLines[i] } else { "(none)" }
            let actual = if i < actualLines.Count { actualLines[i] } else { "(none)" }
            if expected != actual {
                result.Add(
                    ModelDisagreement("Q11.extension-block", module.Identity.Name + "!" + fullName, expected, actual)
                )
            }
        }
    }

    // The legacy reader cannot always read a position's attributes: a reflection context that cannot resolve an attribute
    // type declared in the assembly itself (a compiler-embedded `NotNullWhenAttribute`) throws a load failure, and the
    // line says `n:n/a`. There is then no nullability to compare, and the rest of the line must still agree.
    internal func SameWhereTheOracleCannotRead(expected string, actual string) bool {
        let expectedFields = expected.Split('|', 6)
        return expectedFields.Length == 6 &&
            expectedFields[4].EndsWith("n:n/a", StringComparison.Ordinal) &&
            WithoutNullability(expectedFields) == WithoutNullability(actual.Split('|', 6))
    }

    // Spells a split line with the nullability of its shape field (the fifth) cut off: after `/n:` for a method or a
    // property, the whole field for a field.
    private func WithoutNullability(fields []string) string {
        if fields.Length != 6 {
            return string.Join("|", fields)
        }
        let shape = fields[4]
        let cut = if shape.StartsWith("n:", StringComparison.Ordinal) {
            0
        } else {
            shape.LastIndexOf("/n:", StringComparison.Ordinal)
        }
        let kept = if cut < 0 { shape } else { shape.Substring(0, cut) }
        return string.Join("|", fields[0], fields[1], fields[2], fields[3], kept, fields[5])
    }

    private func Add(
        result List[ModelDisagreement],
        module MetadataModule,
        fullName string,
        expectedLines List[string]?,
        actualLines List[string]
    ) {
        // A type whose members the context cannot even list has nothing to compare.
        if expectedLines == nil {
            return
        }
        // Both lists are in row order. A line that differs, or a line only one side has, is a disagreement.
        let limit = Math.Max(expectedLines.Count, actualLines.Count)
        for var i = 0; i < limit; i++ {
            let expected = if i < expectedLines.Count { expectedLines[i] } else { "(none)" }
            let actual = if i < actualLines.Count { actualLines[i] } else { "(none)" }
            if expected != actual && !SameWhereTheOracleCannotRead(expected, actual) {
                result.Add(ModelDisagreement("Q6.member", module.Identity.Name + "!" + fullName, expected, actual))
            }
        }
    }

    // The order is by kind and then by table row, on both sides.
    internal func SymbolMembers(symbol MetadataTypeSymbol, skipRuntimeHiddenVtblGaps bool = false) List[string] {
        let lines = List[string]()
        for method in symbol.Methods {
            if skipRuntimeHiddenVtblGaps && IsRuntimeHiddenComVtblGap(method) {
                continue
            }
            lines.Add(DescribeMethod(method))
        }
        for field in symbol.Fields {
            lines.Add(DescribeField(field))
        }
        for property in symbol.Properties {
            lines.Add(DescribeProperty(property))
        }
        for event_ in symbol.Events {
            lines.Add(DescribeEvent(event_))
        }
        return lines
    }

    // CoreCLR runtime reflection omits COM vtable-gap placeholder methods (`_VtblGap*`) from `GetMethods()`.
    private func IsRuntimeHiddenComVtblGap(method MetadataMethodSymbol) bool ->
    (method.Flags & (MethodAttributes.SpecialName | MethodAttributes.RTSpecialName)) ==
        (MethodAttributes.SpecialName | MethodAttributes.RTSpecialName) &&
        method.Name.StartsWith("_VtblGap", StringComparison.Ordinal)

    internal func TypeMembers(type Type, module MetadataModule) List[string]? {
        let lines = List[string]()
        try {
            let methods = List[MethodBase]()
            methods.AddRange(type.GetMethods(AllDeclared))
            methods.AddRange(type.GetConstructors(AllDeclared))
            for method in methods.OrderBy((m MethodBase) -> m.MetadataToken) {
                lines.Add(DescribeMethod(method))
            }
            for field in type.GetFields(AllDeclared).OrderBy((f FieldInfo) -> f.MetadataToken) {
                lines.Add(DescribeField(field))
            }
            for property in type.GetProperties(AllDeclared).OrderBy((p PropertyInfo) -> p.MetadataToken) {
                lines.Add(
                    DescribeProperty(
                        property,
                        MetadataMembers.DeclaredParameterCount(
                            module.Reader,
                            MetadataTokens.PropertyDefinitionHandle(Row(property.MetadataToken))
                        )
                    )
                )
            }
            for event_ in type.GetEvents(AllDeclared).OrderBy((e EventInfo) -> e.MetadataToken) {
                lines.Add(DescribeEvent(event_))
            }
            return lines
        } catch (ex Exception) when IsLoadFailure(ex) {
            return nil
        }
    }

    internal func IsLoadFailure(ex Exception) bool -> ex is FileNotFoundException ||
        ex is FileLoadException ||
        ex is BadImageFormatException ||
        ex is TypeLoadException

    // ---- the one spelling of a member

    private func Line(
        kind string,
        row int32,
        name string,
        attributes int32,
        shape string,
        signature string
    ) string -> string.Join("|", kind, row.ToString(), name, attributes.ToString(), shape, signature)

    private func Row(handle EntityHandle) int32 -> if handle.IsNil { 0 } else { MetadataTokens.GetRowNumber(handle) }

    private func Row(token int32) int32 -> token & 0x00FFFFFF

    private func Parameter(name string, attributes int32, type string) string -> name +
        ":" +
        attributes.ToString() +
        ":" +
        type

    private func GenericShape(name string, ordinal int32, attributes GenericParameterAttributes) string -> string.Join(
        ":",
        name,
        ordinal.ToString(),
        MetadataTypeParameters.VarianceOf(attributes).ToString(),
        ((attributes & GenericParameterAttributes.ReferenceTypeConstraint) != 0).ToString(),
        ((attributes & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0).ToString(),
        ((attributes & GenericParameterAttributes.DefaultConstructorConstraint) != 0).ToString()
    )

    // The one spelling of the signature header fields that the table keeps beyond the flags.
    private func HeaderText(hasThis bool, explicitThis bool, isVarArg bool) string -> "this:" +
        hasThis.ToString() +
        "/" +
        explicitThis.ToString() +
        "/vararg:" +
        isVarArg.ToString()

    private func MethodSignature(returnType string, parameters IEnumerable[string]) string -> returnType +
        "(" +
        string.Join(";", parameters) +
        ")"

    // ---- symbols

    /// Spells the normalized identity of a constructed method: receiver, declaring member row, and ordered
    /// method type arguments (ADR-0209 section 10). Two constructions with different method type arguments stay
    /// distinct even when a type parameter does not occur in any parameter or return type.
    internal func DescribeConstructedMethod(
        receiver TypeSymbol,
        method MetadataMethodSymbol,
        typeArguments ImmutableArray[TypeSymbol]
    ) string -> MetadataTypeKeys.Of(receiver) +
        "::" +
        MetadataTypeKeys.Of(method.Owner) +
        "." +
        method.Name +
        "#" +
        Row(method.Handle).ToString() +
        "<" +
        string.Join(",", typeArguments.Select((t TypeSymbol) -> MetadataTypeKeys.Of(t))) +
        ">"

    /// The reflection-side twin of (cref:DescribeConstructedMethod(TypeSymbol, MetadataMethodSymbol, ImmutableArray{TypeSymbol})).
    internal func DescribeConstructedMethod(receiver Type, method MethodInfo, typeArguments []Type) string {
        let definition = if method.IsGenericMethod && !method.IsGenericMethodDefinition {
            method.GetGenericMethodDefinition()
        } else {
            method
        }
        let declaringType = definition.DeclaringType
        let owner = if declaringType != nil && declaringType.IsGenericType && !declaringType.IsGenericTypeDefinition {
            declaringType.GetGenericTypeDefinition()
        } else {
            declaringType
        }
        return MetadataTypeKeys.Of(receiver) +
            "::" +
            MetadataTypeKeys.Of(owner) +
            "." +
            definition.Name +
            "#" +
            Row(definition.MetadataToken).ToString() +
            "<" +
            string.Join(",", typeArguments.Select((t Type) -> MetadataTypeKeys.Of(t))) +
            ">"
    }

    internal func DescribeMethod(method MetadataMethodSymbol) string {
        let generics = method.GenericParameters
        let shape = string.Join(
            "/",
            ((cast[int32](method.ImplAttributes))).ToString(),
            string.Join(
                ",",
                generics.Parameters.Select((p TypeParameterSymbol) -> GenericShape(p.Name, p.Ordinal, ToAttributes(p)))
            ),
            MetadataModelComparison.ConstraintsOf(generics.Constraints),
            HeaderText(method.Signature.HasThis, method.Signature.Header.HasExplicitThis, method.Signature.IsVarArg)
        )
        let signature = method.Signature
        let text = if signature.ContainsMissing {
            "signature-missing"
        } else {
            MethodSignature(
                MetadataTypeKeys.Of(signature.ReturnType) + ReturnModifiers(method),
                signature.Parameters.Select(
                    (p MetadataParameter) -> Parameter(
                        p.Name,
                        cast[int32](p.Attributes),
                        MetadataTypeKeys.Of(p.Type) + MetadataModifiers.Format(p.Type)
                    )
                )
            )
        }
        let nullability = if signature.ContainsMissing {
            "n:n/a"
        } else {
            "n:" + SignatureMarks(method.NullableSignature)
        }
        return Line(
            "method",
            Row(method.Handle),
            method.Name,
            cast[int32](method.Flags),
            shape + "/" + nullability,
            text
        )
    }

    internal func DescribeField(field MetadataFieldSymbol) string {
        let text = if MetadataTypeKeys.ContainsMissing(field.FieldType) {
            "signature-missing"
        } else {
            MetadataTypeKeys.Of(field.FieldType) + MetadataModifiers.Format(field.FieldType)
        }
        let nullability = if MetadataTypeKeys.ContainsMissing(field.FieldType) {
            "n:n/a"
        } else {
            "n:" + MetadataNullability.Mark(field.NullableFieldType.Type, field.NullableFieldType.IsDeferred)
        }
        return Line("field", Row(field.Handle), field.Name, cast[int32](field.Flags), nullability, text)
    }

    internal func DescribeProperty(property MetadataPropertySymbol) string {
        let signature = property.Signature
        let missing = !MetadataMemberLookup.HasCompleteReadableSignature(property)
        let text = if missing {
            "signature-missing"
        } else {
            MethodSignature(
                MetadataTypeKeys.Of(signature.ReturnType) + MetadataModifiers.Format(signature.ReturnType),
                signature.Parameters.Select(
                    (p MetadataParameter) -> Parameter(
                        p.Name,
                        cast[int32](p.Attributes),
                        MetadataTypeKeys.Of(p.Type) + MetadataModifiers.Format(p.Type)
                    )
                )
            )
        }
        let accessors = Row(property.Getter).ToString() + "/" + Row(property.Setter).ToString()
        let nullability = if missing { "n:n/a" } else { "n:" + SignatureMarks(property.NullableSignature) }
        return Line(
            "property",
            Row(property.Handle),
            property.Name,
            cast[int32](property.Flags),
            accessors + "/" + nullability,
            text
        )
    }

    internal func DescribeEvent(event_ MetadataEventSymbol) string {
        let text = if MetadataTypeKeys.ContainsMissing(event_.HandlerType) {
            "signature-missing"
        } else {
            MetadataTypeKeys.Of(event_.HandlerType)
        }
        let accessors = Row(event_.Adder).ToString() +
            "/" +
            Row(event_.Remover).ToString() +
            "/" +
            Row(event_.Raiser).ToString()
        let nullability = if MetadataTypeKeys.ContainsMissing(event_.HandlerType) {
            "n:n/a"
        } else {
            "n:" + MetadataNullability.Mark(event_.NullableHandlerType.Type, event_.NullableHandlerType.IsDeferred)
        }
        return Line(
            "event",
            Row(event_.Handle),
            event_.Name,
            cast[int32](event_.Flags),
            accessors + "/" + nullability,
            text
        )
    }

    // The attribute bits that the symbol keeps, rebuilt for the shared GenericShape spelling.
    private func ToAttributes(parameter TypeParameterSymbol) GenericParameterAttributes {
        var attributes = GenericParameterAttributes.None
        if parameter.Variance == TypeParameterVariance.Out {
            attributes |= GenericParameterAttributes.Covariant
        }
        if parameter.Variance == TypeParameterVariance.In {
            attributes |= GenericParameterAttributes.Contravariant
        }
        if parameter.HasReferenceTypeConstraint {
            attributes |= GenericParameterAttributes.ReferenceTypeConstraint
        }
        if parameter.HasValueTypeConstraint {
            attributes |= GenericParameterAttributes.NotNullableValueTypeConstraint
        }
        if parameter.HasDefaultConstructorConstraint {
            attributes |= GenericParameterAttributes.DefaultConstructorConstraint
        }
        return attributes
    }

    // ---- reflection types

    internal func DescribeMethod(method MethodBase) string {
        let arguments = if method is MethodInfo { method.GetGenericArguments() } else { Array.Empty[Type]() }
        let shape = string.Join(
            "/",
            (cast[int32](method.GetMethodImplementationFlags())).ToString(),
            string.Join(
                ",",
                arguments.Select(
                    (a Type) -> GenericShape(a.Name, a.GenericParameterPosition, a.GenericParameterAttributes)
                )
            ),
            MetadataModelComparison.ConstraintsOf(arguments),
            HeaderText(
                (method.CallingConvention & CallingConventions.HasThis) != 0,
                (method.CallingConvention & CallingConventions.ExplicitThis) != 0,
                (method.CallingConvention & CallingConventions.VarArgs) != 0
            )
        )
        var text = ""
        try {
            let returnType = if method is MethodInfo info {
                MetadataTypeKeys.OfSignature(info.ReturnType) + Modifiers(info.ReturnParameter)
            } else {
                "System.Void"
            }
            text = MethodSignature(
                returnType,
                method
                    .GetParameters()
                    .Select(
                        (p ParameterInfo) -> Parameter(
                            p.Name ?? "",
                            cast[int32](p.Attributes),
                            MetadataTypeKeys.OfSignature(p.ParameterType) + Modifiers(p)
                        )
                    )
                    .ToList()
            )
        } catch (ex Exception) when IsLoadFailure(ex) {
            text = "signature-missing"
        }
        var nullability = "n:n/a"
        if text != "signature-missing" {
            try {
                nullability = "n:" + SignatureMarks(method)
            } catch (ex Exception) when IsLoadFailure(ex) {
                nullability = "n:n/a"
            }
        }
        return Line(
            "method",
            Row(method.MetadataToken),
            method.Name,
            cast[int32](method.Attributes),
            shape + "/" + nullability,
            text
        )
    }

    internal func DescribeField(field FieldInfo) string {
        var text = ""
        try {
            text = MetadataTypeKeys.OfSignature(field.FieldType) +
                MetadataModifiers.Format(field.GetRequiredCustomModifiers(), field.GetOptionalCustomModifiers())
        } catch (ex Exception) when IsLoadFailure(ex) {
            text = "signature-missing"
        }
        var nullability = "n:n/a"
        if text != "signature-missing" {
            try {
                nullability = "n:" + PositionMark(field.FieldType, field, field.DeclaringType)
            } catch (ex Exception) when IsLoadFailure(ex) {
                nullability = "n:n/a"
            }
        }
        return Line("field", Row(field.MetadataToken), field.Name, cast[int32](field.Attributes), nullability, text)
    }

    internal func DescribeProperty(property PropertyInfo, declaredParameterCount int32) string {
        var text = ""
        var indexParameters = Array.Empty[ParameterInfo]()
        try {
            indexParameters = IndexParameters(property, declaredParameterCount)
            text = MethodSignature(
                MetadataTypeKeys.OfSignature(property.PropertyType) +
                    MetadataModifiers.Format(
                        property.GetRequiredCustomModifiers(),
                        property.GetOptionalCustomModifiers()
                    ),
                indexParameters
                    .Select(
                        (p ParameterInfo) -> Parameter(
                            p.Name ?? "",
                            cast[int32](p.Attributes),
                            MetadataTypeKeys.OfSignature(p.ParameterType) + Modifiers(p)
                        )
                    )
                    .ToList()
            )
        } catch (ex Exception) when IsLoadFailure(ex) {
            text = "signature-missing"
        }
        let getter = property.GetGetMethod(true)
        let setter = property.GetSetMethod(true)
        let accessors = AccessorRow(getter) + "/" + AccessorRow(setter)
        var nullability = "n:n/a"
        if text != "signature-missing" {
            try {
                let paramEnclosing MemberInfo? = cast[MemberInfo?](getter ?? setter) ??
                    cast[MemberInfo?](property.DeclaringType)
                let propMark = PositionMark(property.PropertyType, property, property.DeclaringType)
                let paramMarks = string.Concat(
                    indexParameters.Select(
                        (p ParameterInfo) -> ";" +
                            PositionMark(p.ParameterType, p, paramEnclosing, IsOptionalNullDefaultOracle(p))
                    )
                )
                nullability = "n:r" + propMark + paramMarks
            } catch (ex Exception) when IsLoadFailure(ex) {
                nullability = "n:n/a"
            }
        }
        return Line(
            "property",
            Row(property.MetadataToken),
            property.Name,
            cast[int32](property.Attributes),
            accessors + "/" + nullability,
            text
        )
    }

    internal func DescribeEvent(event_ EventInfo) string {
        var text = ""
        var handlerType Type? = nil
        try {
            handlerType = event_.EventHandlerType
            text = MetadataTypeKeys.OfSignature(handlerType)
        } catch (ex Exception) when IsLoadFailure(ex) {
            text = "signature-missing"
        }
        let accessors = AccessorRow(event_.GetAddMethod(true)) +
            "/" +
            AccessorRow(event_.GetRemoveMethod(true)) +
            "/" +
            AccessorRow(event_.GetRaiseMethod(true))
        var nullability = "n:n/a"
        if text != "signature-missing" && handlerType != nil {
            try {
                nullability = "n:" + PositionMark(handlerType, event_, event_.DeclaringType)
            } catch (ex Exception) when IsLoadFailure(ex) {
                nullability = "n:n/a"
            }
        }
        return Line(
            "event",
            Row(event_.MetadataToken),
            event_.Name,
            cast[int32](event_.Attributes),
            accessors + "/" + nullability,
            text
        )
    }

    // Reflection takes the index parameters of a property from its accessor. F#'s `static member get_IsNone(option)`
    // then reports the accessor's argument as an index parameter, while the property signature in the table declares
    // none. The table is the truth: only as many index parameters as the row declares are kept. A genuine static
    // indexed property declares its parameter in both places and keeps it.
    private func IndexParameters(property PropertyInfo, declaredParameterCount int32) []ParameterInfo -> property
        .GetIndexParameters()
        .Take(declaredParameterCount)
        .ToArray()

    // Reflection has no return parameter for a constructor (ConstructorInfo), so the return modifiers of a `.ctor` or
    // `.cctor` cannot be compared. Both sides leave them out of the line; the symbol keeps them and a structural test
    // covers them.
    private func ReturnModifiers(method MetadataMethodSymbol) string -> if method.Name == ".ctor" ||
        method.Name == ".cctor" {
        ""
    } else {
        MetadataModifiers.Format(method.Signature.ReturnType)
    }

    // ---- nullability: the position marks of the funnel, spelled once for both sides

    // The symbol side: the return mark, then one mark for each parameter.
    private func SignatureMarks(signature MetadataNullableSignature) string -> "r" +
        MetadataNullability.Mark(signature.Return.Type, signature.Return.IsDeferred) +
        string.Concat(
            signature.Parameters.Select(
                (p MetadataNullablePosition) -> ";" + MetadataNullability.Mark(p.Type, p.IsDeferred)
            )
        )

    // The legacy side: the same marks from the legacy flag reader (`ClrNullability.ReadNullableFlags`, which reads
    // `CustomAttributeData`), the same classifier and the same decision function. What is compared is therefore the
    // input of the funnel, the bytes and where they are read from. The legacy walkers are not asked for a symbol:
    // they classify a value type through the raw `Type.IsValueType`, which answers false across reflection contexts
    // (#3764), so `Interop+Error` in a host implementation assembly comes back `!`. The kind of a position is decided
    // here by `IsValueTypeSafe` instead. A position that the handle model defers is deferred here too, by the
    // reflection-type form of the same eligibility rule.
    private func SignatureMarks(method MethodBase) string {
        // Probe enclosing attribute tables first so a load failure on an unrelated custom attribute
        // (swallowed by `ClrNullability.SafeGetCustomAttributesData`) propagates to `n:n/a` instead of
        // silently skipping a `[NullableContext]` on the method or declaring type.
        let _ = method.GetCustomAttributesData()
        var enclosingType Type? = method.DeclaringType
        while enclosingType != nil {
            let _ = enclosingType.GetCustomAttributesData()
            enclosingType = enclosingType.DeclaringType
        }
        let returnText = if method is MethodInfo info {
            let _ = info.ReturnParameter.GetCustomAttributesData()
            PositionMark(info.ReturnType, info.ReturnParameter, info)
        } else {
            ""
        }
        return "r" +
            returnText +
            string.Concat(
                method.GetParameters().Select(
                    (p ParameterInfo) -> {
                        let _ = p.GetCustomAttributesData()
                        return ";" + PositionMark(p.ParameterType, p, p.Member, IsOptionalNullDefaultOracle(p))
                    }
                )
            )
    }

    // `MetadataLoadContext` wraps a parameter with no `Param` row (token row 0) in `RoThinMethodParameter`,
    // which inherits `HasDefaultValue == true` and `RawDefaultValue == null`. ECMA-335 and runtime reflection report
    // no default (`false`, `DBNull.Value`).
    private func HasParamRow(parameter ParameterInfo) bool -> Row(parameter.MetadataToken) != 0

    private func IsOptionalNullDefaultOracle(parameter ParameterInfo) bool {
        if !HasParamRow(parameter) {
            return false
        }
        try {
            if !(parameter.HasDefaultValue || parameter.IsOptional) {
                return false
            }
            let rawDefault object? = parameter.RawDefaultValue
            if rawDefault is decimal ||
                ConstantExpressionEvaluator.TryGetDecimalConstantAttributeValue(
                    parameter.GetCustomAttributesData(),
                    out _
                ) {
                return false
            }
            return rawDefault == nil ||
                object.ReferenceEquals(rawDefault, Missing.Value) ||
                object.ReferenceEquals(rawDefault, DBNull.Value)
        } catch (exception Exception) when exception is FormatException ||
            exception is InvalidOperationException ||
            exception is NotSupportedException ||
            exception is ArgumentException {
            return false
        }
    }

    private func PeelByRef(type Type) Type -> if type.IsByRef { type.GetElementType()!! } else { type }

    // The kind of a position's type, as the decision function needs it. A type parameter is classified from its
    // constraints by the one classifier; any other type is a value type by `IsValueTypeSafe`.
    private func KindOf(type Type) TypeArgumentKind {
        if type.IsGenericParameter {
            return NullabilityImportRule.ClassifyArgument(type)
        }
        return if type.IsValueTypeSafe() || type.IsPointer || type.IsFunctionPointer {
            TypeArgumentKind.Value
        } else {
            TypeArgumentKind.Reference
        }
    }

    // One position on the legacy side. `Nullable<T>` of a value type is a stated nullable by structure, in both models.
    @NullabilityFunnel
    private func PositionMark(
        type Type,
        declaration ICustomAttributeProvider,
        enclosing MemberInfo?,
        liftNullDefault bool = false
    ) string {
        let core = PeelByRef(type)
        if core.IsRuntimeProvidedType() &&
            core.IsGenericTypeDefinition &&
            core.FullName == "System.Nullable`1" &&
            MetadataTypeKeys.IsCoreLibrary(core.Assembly) {
            return MetadataNullability.Mark(ImportedReferenceNullability.Nullable)
        }
        if !MetadataNullability.IsSinglePosition(core) {
            return "~"
        }
        if NullableLifting.GetValueTypeNullableUnderlyingClr(core) != nil {
            return MetadataNullability.Mark(ImportedReferenceNullability.Nullable)
        }
        let kind = KindOf(core)
        var decision = NullabilityImportRule.DecideConcrete(
            ClrNullability.ClassifyPosition(ClrNullability.ReadNullableFlags(declaration, enclosing), 0),
            kind
        )
        if liftNullDefault && kind == TypeArgumentKind.Reference {
            decision = ImportedReferenceNullability.Nullable
        }
        return MetadataNullability.Mark(decision)
    }

    // ---- Q9, Q16, Q19, Q20: parameter defaults/flags, field constants/offsets, and member custom attributes

    private func CompareMemberMetadata(
        result List[ModelDisagreement],
        module MetadataModule,
        fullName string,
        type Type,
        symbol MetadataTypeSymbol
    ) {
        let subjectPrefix = module.Identity.Name + "!" + fullName
        try {
            let reflectionMethods = List[MethodBase]()
            reflectionMethods.AddRange(type.GetMethods(AllDeclared))
            reflectionMethods.AddRange(type.GetConstructors(AllDeclared))
            let symbolMethodsByRow = Dictionary[int32, MetadataMethodSymbol](symbol.Methods.Length)
            for sm in symbol.Methods {
                symbolMethodsByRow[Row(sm.Handle)] = sm
            }
            for rm in reflectionMethods.OrderBy((m MethodBase) -> m.MetadataToken) {
                if symbolMethodsByRow.TryGetValue(Row(rm.MetadataToken), out var sm) {
                    CompareMethodMetadata(result, subjectPrefix, rm, sm)
                }
            }
            let symbolFieldsByRow = Dictionary[int32, MetadataFieldSymbol](symbol.Fields.Length)
            for sf in symbol.Fields {
                symbolFieldsByRow[Row(sf.Handle)] = sf
            }
            for rf in type.GetFields(AllDeclared).OrderBy((f FieldInfo) -> f.MetadataToken) {
                if symbolFieldsByRow.TryGetValue(Row(rf.MetadataToken), out var sf) {
                    CompareFieldMetadata(result, subjectPrefix, rf, sf)
                }
            }
            let symbolPropertiesByRow = Dictionary[int32, MetadataPropertySymbol](symbol.Properties.Length)
            for sp in symbol.Properties {
                symbolPropertiesByRow[Row(sp.Handle)] = sp
            }
            for rp in type.GetProperties(AllDeclared).OrderBy((p PropertyInfo) -> p.MetadataToken) {
                if symbolPropertiesByRow.TryGetValue(Row(rp.MetadataToken), out var sp) {
                    ComparePropertyMetadata(result, subjectPrefix, module, rp, sp)
                }
            }
            let symbolEventsByRow = Dictionary[int32, MetadataEventSymbol](symbol.Events.Length)
            for se in symbol.Events {
                symbolEventsByRow[Row(se.Handle)] = se
            }
            for re in type.GetEvents(AllDeclared).OrderBy((e EventInfo) -> e.MetadataToken) {
                if symbolEventsByRow.TryGetValue(Row(re.MetadataToken), out var se) {
                    CompareEventMetadata(result, subjectPrefix, re, se)
                }
            }
        } catch (ex Exception) when IsLoadFailure(ex) {
            return
        }
    }

    private func CompareMethodMetadata(
        result List[ModelDisagreement],
        subjectPrefix string,
        method MethodBase,
        symbol MetadataMethodSymbol
    ) {
        let memberSubject = subjectPrefix + "." + symbol.Name + "#" + Row(symbol.Handle).ToString()
        try {
            let attrs = method.GetCustomAttributesData()
            let expectedAttrs = FormatMethodAttributes(
                HasAttribute(attrs, "System.Runtime.CompilerServices.ExtensionAttribute"),
                HasAttribute(attrs, "System.Runtime.CompilerServices.IsReadOnlyAttribute"),
                HasAttribute(attrs, "System.Diagnostics.CodeAnalysis.DoesNotReturnAttribute"),
                ReadObsolete(attrs),
                FormatEditorBrowsableOracle(attrs),
                ReadUnsupportedFeature(method)
            )
            let actualAttrs = FormatMethodAttributes(
                symbol.IsExtension,
                symbol.IsReadOnly,
                symbol.IsDoesNotReturn,
                symbol.Obsolete,
                FormatEditorBrowsable(symbol.EditorBrowsable),
                ReadUnsupportedFeature(symbol.Owner.Module, symbol.Handle)
            )
            if expectedAttrs != actualAttrs && !SameAttributesWhereOracleCannotRead(expectedAttrs, actualAttrs) {
                result.Add(ModelDisagreement("Q16.member-attributes", memberSubject, expectedAttrs, actualAttrs))
            }
        } catch (ex Exception) when IsLoadFailure(ex) {
            /* There is no reflection attribute result to compare for this method. */
        }
        try {
            let reflectionParams = method.GetParameters()
            let symbolParams = symbol.Signature.Parameters
            let count = Math.Min(reflectionParams.Length, symbolParams.Length)
            for var i = 0; i < count; i++ {
                CompareParameterMetadata(result, memberSubject, reflectionParams[i], symbolParams[i])
            }
        } catch (ex Exception) when IsLoadFailure(ex) {
            /* There is no reflection parameter list to compare for this method. */
        }
    }

    private func CompareFieldMetadata(
        result List[ModelDisagreement],
        subjectPrefix string,
        field FieldInfo,
        symbol MetadataFieldSymbol
    ) {
        let memberSubject = subjectPrefix + "." + symbol.Name + "#" + Row(symbol.Handle).ToString()
        try {
            let attrs = field.GetCustomAttributesData()
            let expectedAttrs = FormatCommonAttributes(
                ReadObsolete(attrs),
                FormatEditorBrowsableOracle(attrs),
                ReadUnsupportedFeature(field)
            )
            let actualAttrs = FormatCommonAttributes(
                symbol.Obsolete,
                FormatEditorBrowsable(symbol.EditorBrowsable),
                ReadUnsupportedFeature(symbol.Owner.Module, symbol.Handle)
            )
            if expectedAttrs != actualAttrs && !SameAttributesWhereOracleCannotRead(expectedAttrs, actualAttrs) {
                result.Add(ModelDisagreement("Q16.member-attributes", memberSubject, expectedAttrs, actualAttrs))
            }
            let expectedOffset = ReadFieldOffset(attrs)
            if expectedOffset != symbol.FieldOffset {
                result.Add(
                    ModelDisagreement(
                        "Q20.field-layout",
                        memberSubject,
                        expectedOffset.ToString(CultureInfo.InvariantCulture),
                        symbol.FieldOffset.ToString(CultureInfo.InvariantCulture)
                    )
                )
            }
            let expectedHasDec = ConstantExpressionEvaluator.TryGetDecimalConstantAttributeValue(
                attrs,
                out var expectedDec
            )
            let actualHasDec = symbol.TryGetDecimalConstantValue(out var actualDec)
            if expectedHasDec != actualHasDec || (expectedHasDec && expectedDec != actualDec) {
                result.Add(
                    ModelDisagreement(
                        "Q19.field-decimal-constant",
                        memberSubject,
                        if expectedHasDec { MetadataAttributes.FormatConstant(expectedDec) } else { "none" },
                        if actualHasDec { MetadataAttributes.FormatConstant(actualDec) } else { "none" }
                    )
                )
            }
        } catch (ex Exception) when IsLoadFailure(ex) {
            /* There is no reflection attribute result to compare for this field. */
        }
        let expectedHasDefault = (field.Attributes & FieldAttributes.HasDefault) != 0
        let actualHasDefault = symbol.HasDefault
        if expectedHasDefault != actualHasDefault {
            result.Add(
                ModelDisagreement(
                    "Q19.field-constant",
                    memberSubject,
                    expectedHasDefault.ToString(),
                    actualHasDefault.ToString()
                )
            )
        } else if expectedHasDefault {
            try {
                let expectedText = MetadataAttributes.FormatConstant(field.GetRawConstantValue())
                let actualText = if symbol.TryGetRawConstantValue(out var actualVal) {
                    MetadataAttributes.FormatConstant(actualVal)
                } else {
                    "unreadable"
                }
                if expectedText != actualText {
                    result.Add(ModelDisagreement("Q19.field-constant", memberSubject, expectedText, actualText))
                }
            } catch (ex Exception) when IsLoadFailure(ex) ||
                ex is InvalidOperationException ||
                ex is FormatException ||
                ex is ArgumentException {
                /* There is no reflection constant value to compare for this field. */
            }
        }
    }

    private func ComparePropertyMetadata(
        result List[ModelDisagreement],
        subjectPrefix string,
        module MetadataModule,
        property PropertyInfo,
        symbol MetadataPropertySymbol
    ) {
        let memberSubject = subjectPrefix + "." + symbol.Name + "#" + Row(symbol.Handle).ToString()
        try {
            let attrs = property.GetCustomAttributesData()
            let expectedAttrs = FormatCommonAttributes(
                ReadObsolete(attrs),
                FormatEditorBrowsableOracle(attrs),
                ReadUnsupportedFeature(property)
            )
            let actualAttrs = FormatCommonAttributes(
                symbol.Obsolete,
                FormatEditorBrowsable(symbol.EditorBrowsable),
                ReadUnsupportedFeature(symbol.Owner.Module, symbol.Handle)
            )
            if expectedAttrs != actualAttrs && !SameAttributesWhereOracleCannotRead(expectedAttrs, actualAttrs) {
                result.Add(ModelDisagreement("Q16.member-attributes", memberSubject, expectedAttrs, actualAttrs))
            }
        } catch (ex Exception) when IsLoadFailure(ex) {
            /* There is no reflection attribute result to compare for this property. */
        }
        try {
            let declaredCount = MetadataMembers.DeclaredParameterCount(module.Reader, symbol.Handle)
            let reflectionParams = IndexParameters(property, declaredCount)
            let symbolParams = symbol.Signature.Parameters
            let count = Math.Min(reflectionParams.Length, symbolParams.Length)
            for var i = 0; i < count; i++ {
                CompareParameterMetadata(result, memberSubject, reflectionParams[i], symbolParams[i])
            }
        } catch (ex Exception) when IsLoadFailure(ex) {
            /* There is no reflection index-parameter list to compare for this property. */
        }
    }

    private func CompareEventMetadata(
        result List[ModelDisagreement],
        subjectPrefix string,
        event_ EventInfo,
        symbol MetadataEventSymbol
    ) {
        let memberSubject = subjectPrefix + "." + symbol.Name + "#" + Row(symbol.Handle).ToString()
        try {
            let attrs = event_.GetCustomAttributesData()
            let expectedAttrs = FormatCommonAttributes(
                ReadObsolete(attrs),
                FormatEditorBrowsableOracle(attrs),
                ReadUnsupportedFeature(event_)
            )
            let actualAttrs = FormatCommonAttributes(
                symbol.Obsolete,
                FormatEditorBrowsable(symbol.EditorBrowsable),
                ReadUnsupportedFeature(symbol.Owner.Module, symbol.Handle)
            )
            if expectedAttrs != actualAttrs && !SameAttributesWhereOracleCannotRead(expectedAttrs, actualAttrs) {
                result.Add(ModelDisagreement("Q16.member-attributes", memberSubject, expectedAttrs, actualAttrs))
            }
        } catch (ex Exception) when IsLoadFailure(ex) {
            /* There is no reflection attribute result to compare for this event. */
        }
    }

    private func CompareParameterMetadata(
        result List[ModelDisagreement],
        memberSubject string,
        parameter ParameterInfo,
        symbol MetadataParameter
    ) {
        let subject = memberSubject + "[" + symbol.Ordinal.ToString() + ":" + symbol.Name + "]"
        try {
            let hasParamRow = HasParamRow(parameter)
            let attrs = parameter.GetCustomAttributesData()
            let expectedParams = HasAttribute(attrs, "System.ParamArrayAttribute")
            var expectedHasDefault = false
            let expectedIsNullDefault = IsOptionalNullDefaultOracle(parameter)
            let actualDefault = symbol.DefaultInfo
            var expectedDefaultText = "dbnull"
            if hasParamRow {
                try {
                    expectedHasDefault = parameter.HasDefaultValue
                    expectedDefaultText = MetadataAttributes.FormatConstant(parameter.RawDefaultValue)
                } catch (ex Exception) when ex is FormatException ||
                    ex is InvalidOperationException ||
                    ex is NotSupportedException ||
                    ex is ArgumentException {
                    expectedHasDefault = (parameter.Attributes & ParameterAttributes.HasDefault) != 0
                    expectedDefaultText = "unreadable"
                }
            }
            let actualDefaultText = if !actualDefault.HasSimpleValue {
                "other"
            } else if expectedDefaultText == "unreadable" {
                "unreadable"
            } else {
                MetadataAttributes.FormatConstant(actualDefault.RawValue)
            }
            let expected = string.Join(
                "|",
                "in:" + parameter.IsIn.ToString(),
                "out:" + parameter.IsOut.ToString(),
                "opt:" + parameter.IsOptional.ToString(),
                "params:" + expectedParams.ToString(),
                "hasDef:" + expectedHasDefault.ToString(),
                "nullDef:" + expectedIsNullDefault.ToString(),
                "def:" + expectedDefaultText
            )
            let actual = string.Join(
                "|",
                "in:" + symbol.IsIn.ToString(),
                "out:" + symbol.IsOut.ToString(),
                "opt:" + symbol.IsOptional.ToString(),
                "params:" + symbol.IsParams.ToString(),
                "hasDef:" + actualDefault.HasDefaultValue.ToString(),
                "nullDef:" + actualDefault.IsNullDefault.ToString(),
                "def:" + actualDefaultText
            )
            if expected != actual {
                result.Add(ModelDisagreement("Q9.parameter", subject, expected, actual))
            }
        } catch (ex Exception) when IsLoadFailure(ex) {
            /* There is no reflection parameter metadata to compare for this method. */
        }
    }

    internal func HasAttribute(attrs IList[CustomAttributeData], fullName string) bool {
        for ad in attrs {
            if string.Equals(ad.AttributeType?.FullName, fullName, StringComparison.Ordinal) {
                return true
            }
        }
        return false
    }

    internal func ReadObsolete(attrs IList[CustomAttributeData]) MetadataObsoleteInfo? {
        for ad in attrs {
            if !string.Equals(ad.AttributeType?.FullName, "System.ObsoleteAttribute", StringComparison.Ordinal) {
                continue
            }
            var message string? = nil
            var isError = false
            if ad.ConstructorArguments.Count >= 1 {
                message = ad.ConstructorArguments[0].Value as string
            }
            if ad.ConstructorArguments.Count >= 2 && ad.ConstructorArguments[1].Value is bool b {
                isError = b
            }
            var diagnosticId string? = nil
            var urlFormat string? = nil
            for named in ad.NamedArguments {
                if named.MemberName == "DiagnosticId" {
                    diagnosticId = named.TypedValue.Value as string
                } else if named.MemberName == "UrlFormat" {
                    urlFormat = named.TypedValue.Value as string
                }
            }
            return MetadataObsoleteInfo(message, isError, diagnosticId, urlFormat)
        }
        return nil
    }

    // In a reference-pack closure where `System.Runtime` defines `System.Enum` instead of forwarding to
    // `System.Private.CoreLib`, `MetadataLoadContext` throws `ArgumentException` when decoding an enum attribute
    // argument through `ConstructorArguments`. Return `n/a` so only the unreadable `eb:` field is excused.
    internal func FormatEditorBrowsableOracle(attrs IList[CustomAttributeData]) string {
        for ad in attrs {
            if !string.Equals(
                ad.AttributeType?.FullName,
                "System.ComponentModel.EditorBrowsableAttribute",
                StringComparison.Ordinal
            ) {
                continue
            }
            try {
                if ad.ConstructorArguments.Count != 1 {
                    continue
                }
                if ad.ConstructorArguments[0].Value is {} raw {
                    return Convert.ToInt32(raw, CultureInfo.InvariantCulture).ToString(CultureInfo.InvariantCulture)
                }
            } catch (ex Exception) when ex is ArgumentException || IsLoadFailure(ex) {
                return "n/a"
            }
        }
        return "none"
    }

    // Excuses only an `eb:n/a` field when the oracle observed `[EditorBrowsableAttribute]` but could not decode its
    // enum argument; every other field must match and the handle model must have decoded a non-none `eb:` value.
    internal func SameAttributesWhereOracleCannotRead(expected string, actual string) bool {
        let expectedFields = expected.Split('|')
        let actualFields = actual.Split('|')
        if expectedFields.Length != actualFields.Length {
            return false
        }
        var excused = false
        for var i = 0; i < expectedFields.Length; i++ {
            if expectedFields[i] == "eb:n/a" {
                if !actualFields[i].StartsWith("eb:", StringComparison.Ordinal) || actualFields[i] == "eb:none" {
                    return false
                }
                excused = true
            } else if expectedFields[i] != actualFields[i] {
                return false
            }
        }
        return excused
    }

    private func ReadFieldOffset(attrs IList[CustomAttributeData]) int32 {
        for ad in attrs {
            if string.Equals(
                ad.AttributeType?.FullName,
                "System.Runtime.InteropServices.FieldOffsetAttribute",
                StringComparison.Ordinal
            ) &&
                ad.ConstructorArguments.Count == 1 &&
                ad.ConstructorArguments[0].Value is {} raw {
                return Convert.ToInt32(raw, CultureInfo.InvariantCulture)
            }
        }
        return -1
    }

    internal func FormatObsolete(info MetadataObsoleteInfo?) string -> if info == nil {
        "none"
    } else {
        (info.Message ?? "<null>") +
            "/" +
            info.IsError.ToString() +
            "/" +
            (info.DiagnosticId ?? "") +
            "/" +
            (info.UrlFormat ?? "")
    }

    internal func FormatEditorBrowsable(state EditorBrowsableState?) string -> if state == nil {
        "none"
    } else {
        (cast[int32](state.Value)).ToString(CultureInfo.InvariantCulture)
    }

    private func FormatCommonAttributes(
        obsolete MetadataObsoleteInfo?,
        browsable string,
        unsupportedFeature string
    ) string -> string.Join("|", "obs:" + FormatObsolete(obsolete), "eb:" + browsable, "cfr:" + unsupportedFeature)

    private func FormatMethodAttributes(
        isExtension bool,
        isReadOnly bool,
        isDoesNotReturn bool,
        obsolete MetadataObsoleteInfo?,
        browsable string,
        unsupportedFeature string
    ) string -> string
        .Join(
            "|",
            "ext:" + isExtension.ToString(),
            "ro:" + isReadOnly.ToString(),
            "dnr:" + isDoesNotReturn.ToString(),
            "obs:" + FormatObsolete(obsolete),
            "eb:" + browsable,
            "cfr:" + unsupportedFeature
        )

    private func ReadUnsupportedFeature(
        member MemberInfo
    ) string -> if CompilerFeatureRequiredMetadata.TryGetDirectUnsupportedFeature(member, out var feature) {
        feature
    } else {
        ""
    }

    private func ReadUnsupportedFeature(module MetadataModule, handle EntityHandle) string -> if
    CompilerFeatureRequiredMetadata.TryGetDirectUnsupportedFeature(module, handle, out var feature) {
        feature
    } else {
        ""
    }

    // The modifiers of a parameter position, by the shared format.
    private func Modifiers(parameter ParameterInfo) string -> MetadataModifiers.Format(
        parameter.GetRequiredCustomModifiers(),
        parameter.GetOptionalCustomModifiers()
    )

    private func AccessorRow(method MethodInfo?) string -> if method == nil {
        "0"
    } else {
        Row(method.MetadataToken).ToString()
    }
}
