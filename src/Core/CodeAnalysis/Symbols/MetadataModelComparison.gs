// <copyright file="MetadataModelComparison.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Compilation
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
import System.Text

/// One question on which the `MetadataLoadContext` model and the handle model gave different answers.
internal class ModelDisagreement {
    internal init(question string, subject string, expected string, actual string) {
        Question = question
        Subject = subject
        Expected = expected
        Actual = actual
    }

    /// Gets the question id of ADR-0209 section 7 and the part of it that was asked.
    internal prop Question string

    /// Gets the module or type that the question was about.
    internal prop Subject string

    /// Gets the answer of the `MetadataLoadContext` model.
    internal prop Expected string

    /// Gets the answer of the handle model.
    internal prop Actual string
}

/// Compares the handle model with the `MetadataLoadContext` model by name (ADR-0209 section 10, PR 1).
/// @remarks The answers are compared as identities: the assembly simple name and the full name in the spelling of reflection.
/// The three questions are the type names of each module (Q1), the resolution of each type reference (Q1) and the well-known types.
internal shared class MetadataModelComparison {
    /// The name of the counter of different answers.
    internal let CounterName string = "metadata.model-disagreements"

    // The report lists at most this many disagreements. The counter holds the true number.
    private let MaximumReportedLines int32 = 1000

    /// Compares the two models over the images of a resolver.
    /// @param resolver The resolver, which answers for the `MetadataLoadContext` model.
    /// @param set The handle model over the same images, or `null` when it could not be built.
    /// @returns The different answers, in a fixed order: by module, then by table row.
    internal func Compare(resolver ReferenceResolver, set ReferenceImageSet?) List[ModelDisagreement] -> Compare(
        resolver,
        set,
        false
    )

    /// Compares the two models over the modules of the reference set, leaving out the host fallback assemblies
    /// (the framework implementation that the resolver appends behind the supplied references). A test that builds a
    /// small fixture uses it, so that the test compares its own modules and not the whole framework again.
    internal func CompareFixture(resolver ReferenceResolver, set ReferenceImageSet?) List[ModelDisagreement] -> Compare(
        resolver,
        set,
        true
    )

    /// Tells whether the comparison covers a module.
    internal func Includes(
        resolver ReferenceResolver,
        module MetadataModule,
        skipHostFallback bool
    ) bool -> !skipHostFallback ||
        !resolver.IsHostFallbackName(module.Identity.Name)

    /// Tells whether COM interop gives a type of the running process another shape than its metadata rows:
    /// `System.__ComObject` reflects as public, and a `[ComImport]` class reflects with it as the base type.
    internal func IsRuntimeComProjection(type Type) bool -> type.IsRuntimeProvidedType() &&
        ((type.IsImport && type.IsClass) || type.FullName == "System.__ComObject")

    private func Compare(resolver ReferenceResolver, set ReferenceImageSet?, skipHostFallback bool) List[
        ModelDisagreement
    ] {
        let result = List[ModelDisagreement]()
        if set == nil {
            result.Add(ModelDisagreement("Q1.set", "reference set", "built", "not built"))
            return result
        }
        CompareNames(resolver, set, result, skipHostFallback)
        CompareTypeReferences(resolver, set, result, skipHostFallback)
        CompareWellKnownTypes(resolver, set, result)
        CompareTypeDefinitions(resolver, set, result, skipHostFallback)
        MetadataMemberComparison.Compare(resolver, set, result, skipHostFallback)
        MetadataMemberLookupComparison.Compare(resolver, set, result, skipHostFallback)
        MetadataTypeOperationsComparison.Compare(resolver, set, result, skipHostFallback)
        MetadataOverrideAndPatternComparison.Compare(resolver, set, result, skipHostFallback)
        MetadataStructLayoutComparison.Compare(resolver, set, result, skipHostFallback)
        return result
    }

    /// Compares the two models, counts the different answers and writes the report.
    /// The counter `metadata.model-disagreements` is present, with the value 0, when the models agree.
    /// The report file is next to the phase JSON: the path of that file with `.model-disagreements.txt` appended.
    internal func CompareAndReport(resolver ReferenceResolver, set ReferenceImageSet?) {
        using let measurement = CompilationMeasurements.BeginPhase("references.model-compare")
        let disagreements = Compare(resolver, set)
        // The oracle lookups fill the resolution cache of the resolver, before the consumer name is known.
        // Discard them, so that comparison cannot change a later binding.
        resolver.DiscardResolutionCache()
        CompilationMeasurements.Count(CounterName, disagreements.Count)
        if CompilationMeasurements.CurrentOutputPath is {} phasePath {
            File.AppendAllText(phasePath + ".model-disagreements.txt", FormatReport(disagreements))
        }
    }

    /// Writes one line for each disagreement: question, subject, expected, actual.
    internal func FormatReport(disagreements List[ModelDisagreement]) string {
        let builder = StringBuilder()
        builder.Append("metadata.model-disagreements: ").Append(disagreements.Count).Append('\n')
        for var i = 0; i < disagreements.Count && i < MaximumReportedLines; i++ {
            let item = disagreements[i]
            builder
                .Append(item.Question)
                .Append('\t')
                .Append(item.Subject)
                .Append('\t')
                .Append(item.Expected)
                .Append('\t')
                .Append(item.Actual)
                .Append('\n')
        }
        return builder.ToString()
    }

    // Q1: the indexed names of each searched module, in order.
    private func CompareNames(
        resolver ReferenceResolver,
        set ReferenceImageSet,
        result List[ModelDisagreement],
        skipHostFallback bool
    ) {
        let expected = resolver.ReadIndexedTypeNames()
        if !resolver.IsHostBacked && expected.Count != set.SearchedCount {
            result.Add(ModelDisagreement("Q1.modules", "reference set", "${expected.Count}", "${set.SearchedCount}"))
            return
        }
        let pairs = List[(Expected List[string], ModuleIndex int32)](set.SearchedCount)
        if expected.Count == set.SearchedCount {
            for var i = 0; i < expected.Count; i++ {
                pairs.Add((expected[i], i))
            }
        } else {
            // Host-backed sets skip dynamic or in-memory assemblies that have no PE image on disk (ADR-0209 §5).
            var asmIndex = 0
            for var m = 0; m < set.SearchedCount; m++ {
                let targetName = set.Modules[m].Identity.Name
                while asmIndex < resolver.Assemblies.Length &&
                    !string.Equals(
                        resolver.Assemblies[asmIndex].GetName().Name,
                        targetName,
                        StringComparison.OrdinalIgnoreCase
                    ) {
                    asmIndex++
                }
                if asmIndex < expected.Count {
                    pairs.Add((expected[asmIndex], m))
                    asmIndex++
                }
            }
        }
        for (expectedNames, moduleIndex) in pairs {
            if !Includes(resolver, set.Modules[moduleIndex], skipHostFallback) {
                continue
            }
            let actual = set.GetIndexedNames(moduleIndex)
            if expectedNames.SequenceEqual(actual) {
                continue
            }
            // ADR-0209 §7d D3: RuntimeAssembly.GetTypes order is unspecified for host-backed resolvers.
            if resolver.IsHostBacked &&
                expectedNames.Count == actual.Count &&
                expectedNames
                    .OrderBy((n string) -> n, StringComparer.Ordinal)
                    .SequenceEqual(actual.OrderBy((n string) -> n, StringComparer.Ordinal)) {
                continue
            }
            var at = 0
            while at < expectedNames.Count && at < actual.Count && expectedNames[at] == actual[at] {
                at++
            }
            result.Add(
                ModelDisagreement(
                    "Q1.names",
                    set.Modules[moduleIndex].Identity.Name,
                    "${expectedNames.Count} names; at ${at}: ${NameAt(expectedNames, at)}",
                    "${actual.Count} names; at ${at}: ${NameAt(actual, at)}"
                )
            )
        }
    }

    private func NameAt(names List[string], index int32) string -> if index < names.Count {
        names[index]
    } else {
        "(end)"
    }

    // Q1: every type reference row of every module resolves to the type that the context reaches by name.
    private func CompareTypeReferences(
        resolver ReferenceResolver,
        set ReferenceImageSet,
        result List[ModelDisagreement],
        skipHostFallback bool
    ) {
        for module in set.Modules {
            if !Includes(resolver, module, skipHostFallback) {
                continue
            }
            for handle in module.Reader.TypeReferences {
                let actual = set.ResolveTypeReference(module, handle)
                var assemblyName = ""
                let fullName = SpellReference(module.Reader, handle, out assemblyName)
                if fullName == nil {
                    // The context has no name for a reference that a module scope or a nil scope holds.
                    continue
                }
                let found = resolver.FindTypeForComparison(assemblyName, fullName)
                let expected = if found == nil {
                    "missing"
                } else {
                    Identify(found)
                }
                let actualText = Describe(actual)
                if !string.Equals(expected, actualText, StringComparison.OrdinalIgnoreCase) {
                    result.Add(ModelDisagreement("Q1.type-reference", Subject(module, handle), expected, actualText))
                }
            }
        }
    }

    // Q1 and the well-known types: each name of the table resolves where the resolver resolves it.
    private func CompareWellKnownTypes(
        resolver ReferenceResolver,
        set ReferenceImageSet,
        result List[ModelDisagreement]
    ) {
        for fullName in set.WellKnown.FullNames {
            let actual = set.WellKnown.TryGet(fullName)!!
            let found = ExpectedWellKnown(resolver, fullName)
            let expected = if found == nil {
                "missing"
            } else {
                Identify(found)
            }
            let actualText = Describe(actual)
            if !string.Equals(expected, actualText, StringComparison.OrdinalIgnoreCase) {
                result.Add(ModelDisagreement("Q1.well-known", fullName, expected, actualText))
            }
        }
    }

    // The context's answer for a well-known name. A name that the runtime binds specially needs a core library, the same
    // rule as the table: the first public core library definition, else the first one. Another name is the resolver's own
    // answer, the first writer with the accessible copy preferred.
    private func ExpectedWellKnown(resolver ReferenceResolver, fullName string) Type? {
        if !WellKnownTypes.RequiresCoreLibrary(fullName) {
            var found Type? = nil
            return if resolver.TryResolveType(fullName, false, out found) {
                found
            } else {
                nil
            }
        }
        var firstCoreLibrary Type? = nil
        for assembly in resolver.Assemblies {
            let candidate = resolver.FindTypeForComparison(assembly.GetName().Name ?? "", fullName)
            if candidate == nil || !MetadataTypeKeys.IsCoreLibrary(candidate.Assembly) {
                continue
            }
            if candidate.IsVisible {
                return candidate
            }
            firstCoreLibrary ??= candidate
        }
        return firstCoreLibrary
    }

    private func Identify(type Type) string -> (type.Assembly.GetName().Name ?? string.Empty) +
        "!" +
        (type.FullName ?? string.Empty)

    // Q2 and Q3: name, nesting, arity, generic parameters, kind flags and base of every type a searched module defines.
    // One function spells each answer, and it spells both sides, so the two cannot be decided apart.
    private func CompareTypeDefinitions(
        resolver ReferenceResolver,
        set ReferenceImageSet,
        result List[ModelDisagreement],
        skipHostFallback bool
    ) {
        for var m = 0; m < set.SearchedCount; m++ {
            let module = set.Modules[m]
            if !Includes(resolver, module, skipHostFallback) {
                continue
            }
            for fullName in module.DefinedNames {
                module.TryGetDefinition(fullName, out var handle)
                let symbol = module.GetTypeSymbol(handle)
                let type = resolver.FindTypeForComparison(module.Identity.Name, fullName)
                let expected = if type == nil {
                    "missing"
                } else {
                    DescribeType(type)
                }
                let actual = DescribeSymbol(symbol)
                if expected != actual && (type == nil || !IsRuntimeComProjection(type)) {
                    result.Add(
                        ModelDisagreement("Q2.type-definition", module.Identity.Name + "!" + fullName, expected, actual)
                    )
                }
                if type != nil {
                    let expectedClosed = DescribeClosedType(type)
                    let actualClosed = DescribeClosedSymbol(symbol)
                    if expectedClosed != actualClosed {
                        result.Add(
                            ModelDisagreement(
                                "Q2.closed-type",
                                module.Identity.Name + "!" + fullName,
                                expectedClosed,
                                actualClosed
                            )
                        )
                    }
                    let expectedUnion = DescribeUnionType(type)
                    let actualUnion = DescribeUnionSymbol(symbol)
                    if expectedUnion != actualUnion {
                        result.Add(
                            ModelDisagreement(
                                "Q2.union-type",
                                module.Identity.Name + "!" + fullName,
                                expectedUnion,
                                actualUnion
                            )
                        )
                    }
                    let expectedLayout = DescribeTypeLayout(type)
                    let actualLayout = DescribeTypeLayout(symbol)
                    if expectedLayout != actualLayout {
                        result.Add(
                            ModelDisagreement(
                                "Q20.type-layout",
                                module.Identity.Name + "!" + fullName,
                                expectedLayout,
                                actualLayout
                            )
                        )
                    }
                    let expectedAttributes = DescribeTypeAttributes(type)
                    if expectedAttributes != nil {
                        let actualAttributes = DescribeTypeAttributes(symbol)
                        if expectedAttributes != actualAttributes &&
                            !MetadataMemberComparison.SameAttributesWhereOracleCannotRead(
                                expectedAttributes,
                                actualAttributes
                            ) {
                            result.Add(
                                ModelDisagreement(
                                    "Q16.type-attributes",
                                    module.Identity.Name + "!" + fullName,
                                    expectedAttributes,
                                    actualAttributes
                                )
                            )
                        }
                    }
                }
            }
        }
    }

    internal func DescribeTypeLayout(symbol MetadataTypeSymbol) string {
        let layout = symbol.Layout
        return if layout == nil {
            "none"
        } else {
            "${layout.Kind}:${layout.PackingSize}:${layout.Size}:${layout.CharSet}"
        }
    }

    internal func DescribeTypeLayout(type Type) string {
        if type.IsInterface {
            return "none"
        }
        let layout = type.StructLayoutAttribute
        return if layout == nil {
            "none"
        } else {
            "${layout.Value}:${layout.Pack}:${layout.Size}:${layout.CharSet}"
        }
    }

    internal func DescribeTypeAttributes(symbol MetadataTypeSymbol) string {
        let unsupported = if CompilerFeatureRequiredMetadata.TryGetDirectUnsupportedFeature(
            symbol.Module,
            symbol.Handle,
            out var feature
        ) {
            feature
        } else {
            ""
        }
        return string.Join(
            "|",
            "ref:" + symbol.IsByRefLike.ToString(),
            "ro:" + symbol.IsReadOnly.ToString(),
            "ext:" + symbol.IsExtension.ToString(),
            "obs:" + MetadataMemberComparison.FormatObsolete(symbol.Obsolete),
            "eb:" + MetadataMemberComparison.FormatEditorBrowsable(symbol.EditorBrowsable),
            "cfr:" + unsupported
        )
    }

    internal func DescribeTypeAttributes(type Type) string? {
        try {
            let attrs = type.GetCustomAttributesData()
            let isByRefLike = MetadataMemberComparison.HasAttribute(
                attrs,
                "System.Runtime.CompilerServices.IsByRefLikeAttribute"
            )
            let isReadOnly = MetadataMemberComparison.HasAttribute(
                attrs,
                "System.Runtime.CompilerServices.IsReadOnlyAttribute"
            )
            let isExtension = MetadataMemberComparison.HasAttribute(
                attrs,
                "System.Runtime.CompilerServices.ExtensionAttribute"
            )
            let obsolete = MetadataMemberComparison.ReadObsolete(attrs)
            let browsable = MetadataMemberComparison.FormatEditorBrowsableOracle(attrs)
            let unsupported = if CompilerFeatureRequiredMetadata.TryGetDirectUnsupportedFeature(type, out var feature) {
                feature
            } else {
                ""
            }
            return string.Join(
                "|",
                "ref:" + isByRefLike.ToString(),
                "ro:" + isReadOnly.ToString(),
                "ext:" + isExtension.ToString(),
                "obs:" + MetadataMemberComparison.FormatObsolete(obsolete),
                "eb:" + browsable,
                "cfr:" + unsupported
            )
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            return nil
        }
    }

    private func DescribeUnionType(type Type) string {
        if !UnionTypeMetadata.TryGetUnionInfo(type, out var info) {
            return "not-union"
        }
        let provider = if info.UsesMemberProvider {
            "IUnionMembers"
        } else {
            "self"
        }
        let hasVal = if info.HasValueGetter != nil {
            "1"
        } else {
            "0"
        }
        let cases = string.Join(
            ",",
            info.CreationMembers.Select(
                (m UnionTypeMetadata.ReflectionUnionCreationMember) -> if m.IsInParameter {
                    "in:" + m.ParameterTypeKey
                } else {
                    m.ParameterTypeKey
                }
            )
        )
        let tryGets = string.Join(
            ",",
            info.TryGetValueMethods.Select((m UnionTypeMetadata.ReflectionUnionTryGetMethod) -> m.OutPointeeTypeKey)
        )
        return "union:" + provider + "|cases=" + cases + "|hasValue=" + hasVal + "|tryGet=" + tryGets
    }

    private func DescribeUnionSymbol(symbol MetadataTypeSymbol) string {
        if !UnionTypeMetadata.TryGetUnionInfo(symbol, out var info) {
            return "not-union"
        }
        let provider = if info.UsesMemberProvider {
            "IUnionMembers"
        } else {
            "self"
        }
        let hasVal = if info.HasValueProperty {
            "1"
        } else {
            "0"
        }
        let cases = string.Join(
            ",",
            info.CreationMembers.Select(
                (m UnionTypeMetadata.MetadataUnionCreationMember) -> if m.IsInParameter {
                    "in:" + m.ParameterTypeKey
                } else {
                    m.ParameterTypeKey
                }
            )
        )
        let tryGets = string.Join(
            ",",
            info.TryGetValueMethods.Select((m UnionTypeMetadata.MetadataUnionTryGetMethod) -> m.OutPointeeTypeKey)
        )
        return "union:" + provider + "|cases=" + cases + "|hasValue=" + hasVal + "|tryGet=" + tryGets
    }

    private func DescribeClosedType(type Type) string {
        if !ClosedTypeMetadata.TryGetDirectDerivedTypes(type, out var derived, out var isComplete) {
            return "open"
        }
        let tag = if isComplete {
            "closed:"
        } else {
            "closed-incomplete:"
        }
        return tag + string.Join(",", derived.Select((d Type) -> d.FullName ?? d.Name))
    }

    private func DescribeClosedSymbol(symbol MetadataTypeSymbol) string {
        if !ClosedTypeMetadata.TryGetDirectDerivedTypes(symbol, out var derived, out var isComplete) {
            return "open"
        }
        let tag = if isComplete {
            "closed:"
        } else {
            "closed-incomplete:"
        }
        return tag + string.Join(",", derived.Select((d MetadataTypeSymbol) -> d.FullName))
    }

    // A description has two parts. The first part reads only the type's own row and always compares.
    // The second part needs the base chain. When the context cannot load a base (table 7b, Q4), both sides
    // write "base-missing" for the second part, and only that part is left out.
    internal func DescribeSymbol(symbol MetadataTypeSymbol) string {
        let parameters = string.Join(
            ",",
            symbol.GenericParameters.Select(
                (p MetadataGenericParameter) -> p.Name +
                    ":" +
                    p.Ordinal.ToString() +
                    ":" +
                    (cast[int32](p.Attributes)).ToString()
            )
        )
        let kinds = symbol.Kinds
        let own = string.Join(
            "|",
            symbol.FullName,
            MetadataTypeNameReader.Escape(symbol.Name),
            MetadataTypeNameReader.Escape(symbol.Namespace),
            parameters,
            kinds.IsInterface,
            kinds.IsAbstract,
            kinds.IsSealed,
            symbol.EnclosingType?.FullName ?? ""
        )
        // The constraints do not depend on the base chain, so they compare even when the chain is not complete.
        if !symbol.IsBaseChainComplete {
            return own + "|base-missing|" + ConstraintsOf(symbol)
        }
        return own +
            "|" +
            string.Join(
                "|",
                kinds.IsValueType,
                kinds.IsEnum,
                kinds.IsDelegate,
                MetadataTypeKeys.Of(symbol.BaseType),
                ConstraintsOf(symbol)
            )
    }

    // Q13: the constraint rows of each generic parameter. A parameter whose constraint names a type that the context
    // cannot load is written "constraints-missing" on both sides; the other parameters still compare (table 7b).
    // Types and methods share these two functions.
    private func ConstraintsOf(symbol MetadataTypeSymbol) string -> ConstraintsOf(
        symbol.TypeParameters.Select((p TypeParameterSymbol) -> symbol.GetConstraintTypes(p.Ordinal)).ToImmutableArray()
    )

    internal func ConstraintsOf(constraints ImmutableArray[ImmutableArray[TypeSymbol]]) string {
        let parts = List[string]()
        for parameter in constraints {
            parts.Add(
                if parameter.Any((c TypeSymbol) -> MetadataTypeKeys.ContainsMissing(c)) {
                    "constraints-missing"
                } else {
                    string.Join("+", parameter.Select((c TypeSymbol) -> MetadataTypeKeys.Of(c)))
                }
            )
        }
        return string.Join(",", parts)
    }

    private func ConstraintsOf(type Type) string -> ConstraintsOf(type.GetGenericArguments())

    internal func ConstraintsOf(arguments []Type) string {
        let parts = List[string]()
        for argument in arguments {
            try {
                parts.Add(
                    string.Join(
                        "+",
                        argument.GetGenericParameterConstraints().Select((c Type) -> MetadataTypeKeys.OfSignature(c))
                    )
                )
            } catch (ex Exception) when ex is FileNotFoundException ||
                ex is FileLoadException ||
                ex is BadImageFormatException ||
                ex is TypeLoadException {
                parts.Add("constraints-missing")
            }
        }
        return string.Join(",", parts)
    }

    internal func DescribeType(type Type) string {
        let all = type.GetGenericArguments()
        let parameters = List[string]()
        for var i = 0; i < all.Length; i++ {
            parameters.Add(
                all[i].Name + ":" + i.ToString() + ":" + (cast[int32](all[i].GenericParameterAttributes)).ToString()
            )
        }
        let isRuntime = type.IsRuntimeProvidedType()
        let rawName = type.Name
        let rawNamespace = if type.DeclaringType == nil {
            type.Namespace ?? ""
        } else {
            ""
        }
        let own = string.Join(
            "|",
            type.FullName ?? "",
            rawName,
            if isRuntime {
                MetadataTypeNameReader.Escape(rawNamespace)
            } else {
                rawNamespace
            },
            string.Join(",", parameters),
            type.IsInterface,
            type.IsAbstract,
            type.IsSealed,
            type.DeclaringType?.FullName ?? ""
        )
        try {
            // Walk the full base chain directly so a missing grandparent normalizes to
            // `base-missing` identically to `MetadataTypeSymbol.IsBaseChainComplete` (#5144, #6425).
            var ancestor Type? = type.BaseType
            while ancestor != nil {
                ancestor = ancestor.BaseType
            }
            // The raw properties answer false across reflection contexts (#3764); the safe forms answer from the base name.
            let valueType = type.IsValueTypeSafe()
            let isEnum = type.BaseType?.FullName == "System.Enum" && type.FullName != "System.Enum"
            let isDelegate = ClrTypeUtilities.IsDelegateType(type)
            // The key holds the defining assembly and the type arguments of the base.
            let baseName = MetadataTypeKeys.OfSignature(type.BaseType)
            return own + "|" + string.Join("|", valueType, isEnum, isDelegate, baseName, ConstraintsOf(type))
        } catch (ex Exception) when ex is FileNotFoundException ||
            ex is FileLoadException ||
            ex is BadImageFormatException ||
            ex is TypeLoadException {
            return own + "|base-missing|" + ConstraintsOf(type)
        }
    }

    private func Describe(resolved ResolvedTypeReference) string -> if resolved.Module is {} module {
        module.Identity.Name + "!" + resolved.FullName
    } else {
        "missing"
    }

    private func Subject(module MetadataModule, handle TypeReferenceHandle) string -> module.Identity.Name +
        " TypeRef#" +
        MetadataTokens.GetRowNumber(handle).ToString()

    // Spells a type reference as the context sees it: the simple name of the assembly that the outermost
    // scope names, and the full name with `+` between the enclosing types. Returns null for a scope
    // that is not an assembly reference or a type reference, and for a chain deeper than the set resolves.
    private func SpellReference(reader MetadataReader, handle TypeReferenceHandle, out assemblyName string) string? {
        assemblyName = ""
        // The same cut as the set, so the oracle sees every answer that the set gives.
        if MetadataTypeNameReader.IsEnclosingChainTooDeep(reader, handle) {
            return nil
        }
        let reference = reader.GetTypeReference(handle)
        let segment = MetadataTypeNameReader.SpellReferenceSegment(reader, reference)
        let resolutionScope = reference.ResolutionScope
        if resolutionScope.Kind == HandleKind.AssemblyReference {
            assemblyName = reader.GetString(
                reader.GetAssemblyReference(cast[AssemblyReferenceHandle](resolutionScope)).Name
            )
            return segment
        }
        if resolutionScope.Kind == HandleKind.TypeReference {
            let outer = SpellReference(reader, cast[TypeReferenceHandle](resolutionScope), out assemblyName)
            return if outer == nil {
                nil
            } else {
                outer + "+" + segment
            }
        }
        return nil
    }
}
