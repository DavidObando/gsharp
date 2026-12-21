// <copyright file="MetadataSymbolEmitComparison.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335

/// Differential compare-mode harness for ADR-0209 PR 5 handle-backed emit foundations:
/// compares `AssemblyRef`, `TypeRef`, `TypeSpec`, `MemberRef` (methods, `.ctor`, fields),
/// `MethodSpec`, `WellKnownTypes` `TypeRef`s, and `NullableFlagsBuilder` bytes between
/// (cref:MetadataSymbolEmitter) and the reflection emitter across the reference closure.
/// @remarks Runs only under `GSHARP_METADATA_MODEL=compare`; zero overhead in default `mlc` mode.
/// All scratch rows write into isolated `MetadataBuilder`s so compilation PE bytes stay untouched.
internal shared class MetadataSymbolEmitComparison {
    private let AllDeclared BindingFlags = BindingFlags.DeclaredOnly |
    BindingFlags.Instance |
    BindingFlags.Static |
    BindingFlags.Public |
    BindingFlags.NonPublic

    /// Compares handle-backed emission against reflection emission across all searched modules.
    internal func Compare(resolver ReferenceResolver, set ReferenceImageSet?) List[ModelDisagreement] -> Compare(
        resolver,
        set,
        skipHostFallback: false
    )

    /// Compares handle-backed emission against reflection emission, skipping host fallback modules
    /// for focused fixture tests.
    internal func CompareFixture(resolver ReferenceResolver, set ReferenceImageSet?) List[ModelDisagreement] -> Compare(
        resolver,
        set,
        skipHostFallback: true
    )

    /// Runs emit-layer comparison, records any disagreements into `metadata.model-disagreements`,
    /// and appends any report lines to the phase report file when measurements are active.
    internal func CompareAndReport(resolver ReferenceResolver, set ReferenceImageSet?) {
        using let measurement = CompilationMeasurements.BeginPhase("emit.model-compare")
        let disagreements = Compare(resolver, set, skipHostFallback: false)
        resolver.DiscardResolutionCache()
        CompilationMeasurements.Count(MetadataModelComparison.CounterName, disagreements.Count)
        if disagreements.Count > 0 && CompilationMeasurements.CurrentOutputPath is {} phasePath {
            File.AppendAllText(
                phasePath + ".model-disagreements.txt",
                MetadataModelComparison.FormatReport(disagreements)
            )
        }
    }

    private func Compare(resolver ReferenceResolver, set ReferenceImageSet?, skipHostFallback bool) List[
        ModelDisagreement
    ] {
        let result = List[ModelDisagreement]()
        if set == nil {
            result.Add(ModelDisagreement("Q25.set", "reference set", "built", "not built"))
            return result
        }
        let probes = BuildEmitProbes(resolver, set)
        let primaryCore = set.WellKnown.Get(SpecialType.Object).Module
        let targetSystemRuntimeVersion = set.FindModule("System.Runtime")?.Identity.Version
        CompareWellKnownTypeRefs(resolver, set, targetSystemRuntimeVersion, result)
        for var m = 0; m < set.SearchedCount; m++ {
            let module = set.Modules[m]
            if !MetadataModelComparison.Includes(resolver, module, skipHostFallback) {
                continue
            }
            for fullName in module.DefinedNames {
                module.TryGetDefinition(fullName, out var handle)
                let symbol = module.GetTypeSymbol(handle)
                let clrType = resolver.FindTypeForComparison(module.Identity.Name, fullName)
                if clrType == nil {
                    continue
                }
                let subject = module.Identity.Name + "!" + fullName
                let isSecondaryCoreLib = UsesSecondaryCoreLibrary(primaryCore, symbol)
                CompareTypeAndMembers(
                    set,
                    probes,
                    targetSystemRuntimeVersion,
                    subject,
                    symbol,
                    clrType,
                    isSecondaryCoreLib,
                    result
                )
            }
        }
        return result
    }

    private func CompareWellKnownTypeRefs(
        resolver ReferenceResolver,
        set ReferenceImageSet,
        targetSystemRuntimeVersion Version?,
        result List[ModelDisagreement]
    ) {
        for fullName in set.WellKnown.FullNames {
            let resolved = set.WellKnown.TryGet(fullName)
            if resolved == nil || !resolved.IsResolved {
                continue
            }
            let symbol = set.GetTypeSymbol(resolved)
            if symbol == nil {
                continue
            }
            let clrType = resolver.FindTypeForComparison(symbol.Module.Identity.Name, symbol.FullName)
            if clrType == nil {
                continue
            }
            let expectedArena = ReflectionEmitArena()
            let actualArena = SymbolEmitArena(set)
            let expectedHandle = expectedArena.GetTypeReference(clrType)
            let actualHandle = actualArena.Emitter.GetTypeReference(symbol)
            if expectedHandle != actualHandle ||
                !AssemblyRefRowsEqual(
                    expectedArena.AssemblyRefs,
                    actualArena.AssemblyRefs,
                    0,
                    targetSystemRuntimeVersion
                ) ||
                !RowsEqualFrom(expectedArena.TypeRefs, actualArena.TypeRefs, 0) {
                let expectedSummary = FormatHandleAndRows(
                    expectedHandle,
                    expectedArena.AssemblyRefs,
                    expectedArena.TypeRefs
                )
                let actualSummary = FormatHandleAndRows(actualHandle, actualArena.AssemblyRefs, actualArena.TypeRefs)
                result.Add(ModelDisagreement("Q25.well-known-typeref", fullName, expectedSummary, actualSummary))
            }
        }
    }

    private func CompareTypeAndMembers(
        set ReferenceImageSet,
        probes EmitProbes?,
        targetSystemRuntimeVersion Version?,
        subject string,
        symbol MetadataTypeSymbol,
        clrType Type,
        isSecondaryCoreLib bool,
        result List[ModelDisagreement]
    ) {
        // 1. Q25: TypeRef row & enclosing chain + AssemblyRef identity.
        // Reuse one arena pair across the type's TypeRef, TypeSpec, and MemberRef checks to avoid
        // allocating dozens of MetadataBuilders per type while still isolating each type on mismatch.
        let typeExpected = ReflectionEmitArena()
        let typeActual = SymbolEmitArena(set)
        let expTypeRef = typeExpected.GetTypeReference(clrType)
        let actTypeRef = typeActual.Emitter.GetTypeReference(symbol)
        if expTypeRef != actTypeRef ||
            !AssemblyRefRowsEqual(typeExpected.AssemblyRefs, typeActual.AssemblyRefs, 0, targetSystemRuntimeVersion) ||
            !RowsEqualFrom(typeExpected.TypeRefs, typeActual.TypeRefs, 0) {
            let expTypeRefText = FormatHandleAndRows(expTypeRef, typeExpected.AssemblyRefs, typeExpected.TypeRefs)
            let actTypeRefText = FormatHandleAndRows(actTypeRef, typeActual.AssemblyRefs, typeActual.TypeRefs)
            result.Add(ModelDisagreement("Q25.typeref", subject, expTypeRefText, actTypeRefText))
            return
        }

        // Secondary core library types (host fallback System.Private.CoreLib appended behind a
        // target ref-pack System.Runtime) hit MLC's cross-context IsValueType=false defect and
        // Decimal canonicalization to the primary core library (ADR-0209 Q3 / section 5).
        if isSecondaryCoreLib {
            return
        }

        // 2. Q17: NullableFlagsBuilder byte-exact parity on the definition and array/nullable shapes.
        CompareNullableFlags(set, subject, symbol, clrType, result)

        // 3. Q7: TypeSpec blobs for BaseType, SZ-array, rank-1 non-vector array, rank-2 array, and pointer.
        if !CompareTypeSpecInArena(
            typeExpected,
            typeActual,
            targetSystemRuntimeVersion,
            "Q7.typespec.szarray",
            subject + "[]",
            set.GetArray(symbol),
            TryMakeArrayType(clrType, 0),
            result
        ) {
            return
        }
        if !CompareTypeSpecInArena(
            typeExpected,
            typeActual,
            targetSystemRuntimeVersion,
            "Q7.typespec.nonvector1",
            subject + "[*]",
            set.GetNonVectorArray(symbol),
            TryMakeArrayType(clrType, 1),
            result
        ) {
            return
        }
        if !CompareTypeSpecInArena(
            typeExpected,
            typeActual,
            targetSystemRuntimeVersion,
            "Q7.typespec.array2",
            subject + "[,]",
            RectangularArrayTypeSymbol.Get(symbol, 2),
            TryMakeArrayType(clrType, 2),
            result
        ) {
            return
        }
        if !CompareTypeSpecInArena(
            typeExpected,
            typeActual,
            targetSystemRuntimeVersion,
            "Q7.typespec.pointer",
            subject + "*",
            PointerTypeSymbol.Get(symbol),
            TryMakePointerType(clrType),
            result
        ) {
            return
        }

        if symbol.BaseType is {} baseSymbol && !MetadataTypeKeys.ContainsMissing(baseSymbol) &&
            !ContainsUnmanagedCallConvFunctionPointer(baseSymbol) {
            if TryGetBaseType(clrType) is {} clrBase {
                if !CompareTypeSpecInArena(
                    typeExpected,
                    typeActual,
                    targetSystemRuntimeVersion,
                    "Q7.typespec.base",
                    subject + ":base",
                    baseSymbol,
                    clrBase,
                    result
                ) {
                    return
                }
            }
        }

        // 4. Q7/Q8: MemberRefs for declared methods (including .ctor), MethodSpecs, and fields.
        CompareDeclaredMembers(
            set,
            probes,
            targetSystemRuntimeVersion,
            typeExpected,
            typeActual,
            subject,
            symbol,
            clrType,
            result
        )

        // 5. Q16: CustomAttribute serialized type names, enum underlying/tag/fixed encoding,
        // and attribute constructor signatures + named-member blobs.
        CompareCustomAttributeEncoding(
            set,
            probes,
            targetSystemRuntimeVersion,
            typeActual,
            subject,
            symbol,
            clrType,
            result
        )

        // 6. Q25: UserTokenResolver handle-backed token resolution parity.
        CompareUserTokenResolver(set, probes, targetSystemRuntimeVersion, subject, symbol, clrType, result)

        // 7. Q5/Q25: ClrInterfaceClosure & ExplicitInterfaceMetadataNaming parity for interfaces.
        if symbol.IsInterface {
            CompareInterfaceClosureAndNaming(set, probes, typeActual, subject, symbol, clrType, result)
        }
    }

    private func CompareNullableFlags(
        set ReferenceImageSet,
        subject string,
        symbol MetadataTypeSymbol,
        clrType Type,
        result List[ModelDisagreement]
    ) {
        let reflectionSymbol = TypeSymbol.FromClrTypeWithoutNullability(clrType, NullabilityFreeReason.TypeStructure)
        CompareNullableFlagsBytes("Q17.nullable-flags.def", subject, symbol, reflectionSymbol, result)

        let symArr = set.GetArray(symbol)
        if TryMakeArrayType(clrType, 0) is {} clrArr {
            let refArr = TypeSymbol.FromClrTypeWithoutNullability(clrArr, NullabilityFreeReason.TypeStructure)
            CompareNullableFlagsBytes("Q17.nullable-flags.array", subject + "[]", symArr, refArr, result)
        }

        let symNullable = NullableTypeSymbol.Get(symbol)
        let refNullable = NullableTypeSymbol.Get(reflectionSymbol)
        CompareNullableFlagsBytes("Q17.nullable-flags.nullable", subject + "?", symNullable, refNullable, result)
    }

    private func CompareNullableFlagsBytes(
        question string,
        subject string,
        actualType TypeSymbol,
        expectedType TypeSymbol,
        result List[ModelDisagreement]
    ) {
        let expected = FormatBytes(NullableFlagsBuilder.Build(expectedType))
        let actual = FormatBytes(NullableFlagsBuilder.Build(actualType))
        if expected != actual {
            result.Add(ModelDisagreement(question, subject, expected, actual))
        }
    }

    private func CompareTypeSpecInArena(
        expectedArena ReflectionEmitArena,
        actualArena SymbolEmitArena,
        targetSystemRuntimeVersion Version?,
        question string,
        subject string,
        symbol TypeSymbol,
        clrType Type?,
        result List[ModelDisagreement]
    ) bool {
        if clrType == nil {
            return true
        }
        let expAsmBefore = expectedArena.AssemblyRefs.Count
        let expTrBefore = expectedArena.TypeRefs.Count
        var expectedBlob []uint8
        try {
            expectedBlob = expectedArena.EncodeTypeSpecBlob(clrType)
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            return true
        }
        let actualBlob = actualArena.EncodeTypeSpecBlob(symbol)
        if !expectedBlob.AsSpan().SequenceEqual(actualBlob.AsSpan()) ||
            !AssemblyRefRowsEqual(
                expectedArena.AssemblyRefs,
                actualArena.AssemblyRefs,
                expAsmBefore,
                targetSystemRuntimeVersion
            ) ||
            !RowsEqualFrom(expectedArena.TypeRefs, actualArena.TypeRefs, expTrBefore) {
            let expectedText = FormatBlobAndRows(expectedBlob, expectedArena.AssemblyRefs, expectedArena.TypeRefs)
            let actualText = FormatBlobAndRows(actualBlob, actualArena.AssemblyRefs, actualArena.TypeRefs)
            result.Add(ModelDisagreement(question, subject, expectedText, actualText))
            return false
        }
        return true
    }

    internal func AssemblyRefRowsEqual(
        expected List[AssemblyRefEntry],
        actual List[AssemblyRefEntry],
        start int32,
        targetSystemRuntimeVersion Version?
    ) bool {
        if expected.Count != actual.Count {
            return false
        }
        for var i = start; i < expected.Count; i++ {
            let exp = expected[i]
            let act = actual[i]
            if exp.RowNumber != act.RowNumber {
                return false
            }
            if !string.Equals(exp.Identity.Name, act.Identity.Name, StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(
                    exp.Identity.CultureName,
                    act.Identity.CultureName,
                    StringComparison.OrdinalIgnoreCase
                ) ||
                !exp.Identity.PublicKeyToken.AsSpan().SequenceEqual(act.Identity.PublicKeyToken.AsSpan()) {
                return false
            }
            if exp.Identity.Version != act.Identity.Version {
                // ADR-0209 §7d D2 (decision Q5): when a System.Private.CoreLib base type remaps to
                // System.Runtime, reflection uses the host System.Runtime version while the handle
                // emitter reads System.Runtime's version from the target reference set. All other
                // identity fields (name, culture, public key token) and non-remapped rows stay strict.
                let permittedD2 = exp.IsSystemRuntimeRemap && act.IsSystemRuntimeRemap && string.Equals(
                    exp.Identity.Name,
                    "System.Runtime",
                    StringComparison.OrdinalIgnoreCase
                ) &&
                    targetSystemRuntimeVersion != nil &&
                    act.Identity.Version == targetSystemRuntimeVersion
                if !permittedD2 {
                    return false
                }
            }
        }
        return true
    }

    private func RowsEqualFrom(left List[string], right List[string], start int32) bool {
        if left.Count != right.Count {
            return false
        }
        for var i = start; i < left.Count; i++ {
            if left[i] != right[i] {
                return false
            }
        }
        return true
    }

    private func CompareDeclaredMembers(
        set ReferenceImageSet,
        probes EmitProbes?,
        targetSystemRuntimeVersion Version?,
        methodExpected ReflectionEmitArena,
        methodActual SymbolEmitArena,
        subject string,
        symbol MetadataTypeSymbol,
        clrType Type,
        result List[ModelDisagreement]
    ) {
        var clrMethodsByToken Dictionary[int32, MethodBase]
        var clrFieldsByToken Dictionary[int32, FieldInfo]
        try {
            clrMethodsByToken = Dictionary[int32, MethodBase]()
            for m in clrType.GetMethods(AllDeclared) {
                clrMethodsByToken[m.MetadataToken] = m
            }
            for c in clrType.GetConstructors(AllDeclared) {
                clrMethodsByToken[c.MetadataToken] = c
            }
            clrFieldsByToken = Dictionary[int32, FieldInfo]()
            for f in clrType.GetFields(AllDeclared) {
                clrFieldsByToken[f.MetadataToken] = f
            }
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            return
        }

        for method in symbol.Methods {
            let token = MetadataTokens.GetToken(method.Handle)
            if !clrMethodsByToken.TryGetValue(token, out var clrMethod) {
                continue
            }
            if method.Signature.ContainsMissing || MethodContainsUnmanagedCallConvFunctionPointer(method) {
                continue
            }
            let memberSubject = subject + "::" + method.Name
            let expAsmBefore = methodExpected.AssemblyRefs.Count
            let expTrBefore = methodExpected.TypeRefs.Count
            var expectedBlob []uint8
            var expectedParent EntityHandle
            try {
                expectedParent = methodExpected.GetTypeHandleForMember(clrType)
                expectedBlob = methodExpected.EncodeMethodSignatureBlob(clrMethod)
            } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
                continue
            }
            let actualParent = methodActual.Emitter.GetTypeHandleForMember(symbol)
            let actualBlob = methodActual.EncodeMethodSignatureBlob(method)
            if expectedParent != actualParent ||
                clrMethod.Name != method.Name ||
                !expectedBlob.AsSpan().SequenceEqual(actualBlob.AsSpan()) ||
                !AssemblyRefRowsEqual(
                    methodExpected.AssemblyRefs,
                    methodActual.AssemblyRefs,
                    expAsmBefore,
                    targetSystemRuntimeVersion
                ) ||
                !RowsEqualFrom(methodExpected.TypeRefs, methodActual.TypeRefs, expTrBefore) {
                let expText = FormatMemberAndRows(
                    expectedParent,
                    clrMethod.Name,
                    expectedBlob,
                    methodExpected.AssemblyRefs,
                    methodExpected.TypeRefs
                )
                let actText = FormatMemberAndRows(
                    actualParent,
                    method.Name,
                    actualBlob,
                    methodActual.AssemblyRefs,
                    methodActual.TypeRefs
                )
                result.Add(ModelDisagreement("Q7.memberref.method", memberSubject, expText, actText))
                return
            }

            // Generic method instantiation (MethodSpec) parity for 1- or 2-parameter generic methods.
            let methodArity = method.GenericParameters.Parameters.Length
            if probes != nil && methodArity > 0 && methodArity <= 2 {
                if clrMethod is MethodInfo clrMethodInfo && clrMethodInfo.IsGenericMethodDefinition {
                    let specAsmBefore = methodExpected.AssemblyRefs.Count
                    let specTrBefore = methodExpected.TypeRefs.Count
                    let probeSymbols = probes.GetSymbolArgs(methodArity)
                    let probeClr = probes.GetClrArgs(methodArity)
                    let expSpec = methodExpected.EncodeMethodSpecBlob(probeClr)
                    let actSpec = methodActual.EncodeMethodSpecBlob(probeSymbols)
                    if !expSpec.AsSpan().SequenceEqual(actSpec.AsSpan()) ||
                        !AssemblyRefRowsEqual(
                            methodExpected.AssemblyRefs,
                            methodActual.AssemblyRefs,
                            specAsmBefore,
                            targetSystemRuntimeVersion
                        ) ||
                        !RowsEqualFrom(methodExpected.TypeRefs, methodActual.TypeRefs, specTrBefore) {
                        let expSpecText = FormatBlobAndRows(
                            expSpec,
                            methodExpected.AssemblyRefs,
                            methodExpected.TypeRefs
                        )
                        let actSpecText = FormatBlobAndRows(actSpec, methodActual.AssemblyRefs, methodActual.TypeRefs)
                        result.Add(ModelDisagreement("Q7.methodspec", memberSubject, expSpecText, actSpecText))
                        return
                    }
                }
            }
        }

        // Constructed generic parent TypeSpec + open-signature MemberRef parity (arity 1 or 2).
        let typeArity = symbol.TypeParameters.Length
        if probes != nil && typeArity > 0 && typeArity <= 2 && clrType.IsGenericTypeDefinition {
            let probeSymbols = probes.GetSymbolArgs(typeArity)
            let probeClr = probes.GetClrArgs(typeArity)
            if MetadataTypeSubstitution.TryConstruct(set, symbol, probeSymbols, out var constructedSymbol) &&
                constructedSymbol != nil &&
                TryMakeGenericType(clrType, probeClr) is {} constructedClr {
                if !CompareTypeSpecInArena(
                    methodExpected,
                    methodActual,
                    targetSystemRuntimeVersion,
                    "Q7.typespec.generic",
                    subject + "<>",
                    constructedSymbol,
                    constructedClr,
                    result
                ) {
                    return
                }
                let refConstructed = TypeSymbol.FromClrTypeWithoutNullability(
                    constructedClr,
                    NullabilityFreeReason.TypeStructure
                )
                CompareNullableFlagsBytes(
                    "Q17.nullable-flags.generic",
                    subject + "<>",
                    constructedSymbol,
                    refConstructed,
                    result
                )

                // Verify MemberRef parent TypeSpec + open !0 signature on the first loadable method/ctor.
                for method in symbol.Methods {
                    let token = MetadataTokens.GetToken(method.Handle)
                    if !clrMethodsByToken.TryGetValue(token, out var clrOpenMethod) {
                        continue
                    }
                    if method.Signature.ContainsMissing || MethodContainsUnmanagedCallConvFunctionPointer(method) {
                        continue
                    }
                    let genAsmBefore = methodExpected.AssemblyRefs.Count
                    let genTrBefore = methodExpected.TypeRefs.Count
                    var expParent EntityHandle
                    var expBlob []uint8
                    try {
                        expParent = methodExpected.GetTypeHandleForMember(constructedClr)
                        expBlob = methodExpected.EncodeMethodSignatureBlob(clrOpenMethod)
                    } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
                        continue
                    }
                    let actParent = methodActual.Emitter.GetTypeHandleForMember(constructedSymbol)
                    let actBlob = methodActual.EncodeMethodSignatureBlob(method)
                    let expParentBlob = methodExpected.LastTypeSpecBlob
                    let actParentBlob = methodActual.EncodeTypeSpecBlob(constructedSymbol)
                    if expParent != actParent ||
                        !expParentBlob.AsSpan().SequenceEqual(actParentBlob.AsSpan()) ||
                        !expBlob.AsSpan().SequenceEqual(actBlob.AsSpan()) ||
                        !AssemblyRefRowsEqual(
                            methodExpected.AssemblyRefs,
                            methodActual.AssemblyRefs,
                            genAsmBefore,
                            targetSystemRuntimeVersion
                        ) ||
                        !RowsEqualFrom(methodExpected.TypeRefs, methodActual.TypeRefs, genTrBefore) {
                        let expCombined = FormatBlobAndRows(
                            expParentBlob,
                            methodExpected.AssemblyRefs,
                            methodExpected.TypeRefs
                        ) +
                            "|" +
                            FormatMemberAndRows(
                                expParent,
                                clrOpenMethod.Name,
                                expBlob,
                                methodExpected.AssemblyRefs,
                                methodExpected.TypeRefs
                            )
                        let actCombined = FormatBlobAndRows(
                            actParentBlob,
                            methodActual.AssemblyRefs,
                            methodActual.TypeRefs
                        ) +
                            "|" +
                            FormatMemberAndRows(
                                actParent,
                                method.Name,
                                actBlob,
                                methodActual.AssemblyRefs,
                                methodActual.TypeRefs
                            )
                        result.Add(
                            ModelDisagreement(
                                "Q7.memberref.constructed-parent",
                                subject + "<>::" + method.Name,
                                expCombined,
                                actCombined
                            )
                        )
                        return
                    }
                    break
                }
            }
        }

        // Declared field MemberRefs.
        for field in symbol.Fields {
            let token = MetadataTokens.GetToken(field.Handle)
            if !clrFieldsByToken.TryGetValue(token, out var clrField) {
                continue
            }
            if MetadataTypeKeys.ContainsMissing(field.FieldType) ||
                ContainsUnmanagedCallConvFunctionPointer(field.FieldType) {
                continue
            }
            let fieldSubject = subject + "::" + field.Name
            let fieldAsmBefore = methodExpected.AssemblyRefs.Count
            let fieldTrBefore = methodExpected.TypeRefs.Count
            var expectedBlob []uint8
            var expectedParent EntityHandle
            try {
                expectedParent = methodExpected.GetTypeHandleForMember(clrType)
                expectedBlob = methodExpected.EncodeFieldSignatureBlob(clrField)
            } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
                continue
            }
            let actualParent = methodActual.Emitter.GetTypeHandleForMember(symbol)
            let actualBlob = methodActual.EncodeFieldSignatureBlob(field)
            if expectedParent != actualParent ||
                clrField.Name != field.Name ||
                !expectedBlob.AsSpan().SequenceEqual(actualBlob.AsSpan()) ||
                !AssemblyRefRowsEqual(
                    methodExpected.AssemblyRefs,
                    methodActual.AssemblyRefs,
                    fieldAsmBefore,
                    targetSystemRuntimeVersion
                ) ||
                !RowsEqualFrom(methodExpected.TypeRefs, methodActual.TypeRefs, fieldTrBefore) {
                let expText = FormatMemberAndRows(
                    expectedParent,
                    clrField.Name,
                    expectedBlob,
                    methodExpected.AssemblyRefs,
                    methodExpected.TypeRefs
                )
                let actText = FormatMemberAndRows(
                    actualParent,
                    field.Name,
                    actualBlob,
                    methodActual.AssemblyRefs,
                    methodActual.TypeRefs
                )
                result.Add(ModelDisagreement("Q8.memberref.field", fieldSubject, expText, actText))
                return
            }
        }
    }

    private func CompareCustomAttributeEncoding(
        set ReferenceImageSet,
        probes EmitProbes?,
        targetSystemRuntimeVersion Version?,
        actualArena SymbolEmitArena,
        subject string,
        symbol MetadataTypeSymbol,
        clrType Type,
        result List[ModelDisagreement]
    ) {
        let attrEncoder = actualArena.AttrEncoder

        // 5a. Serialized System.Type string (AssemblyQualifiedName) parity on def, [], [*], [,], *, and generic inst.
        CompareSerializedTypeName("Q16.attr.ser-type.def", subject, attrEncoder, symbol, clrType, result)
        CompareSerializedTypeName(
            "Q16.attr.ser-type.szarray",
            subject + "[]",
            attrEncoder,
            set.GetArray(symbol),
            TryMakeArrayType(clrType, 0),
            result
        )
        CompareSerializedTypeName(
            "Q16.attr.ser-type.nonvector1",
            subject + "[*]",
            attrEncoder,
            set.GetNonVectorArray(symbol),
            TryMakeArrayType(clrType, 1),
            result
        )
        CompareSerializedTypeName(
            "Q16.attr.ser-type.array2",
            subject + "[,]",
            attrEncoder,
            RectangularArrayTypeSymbol.Get(symbol, 2),
            TryMakeArrayType(clrType, 2),
            result
        )
        CompareSerializedTypeName(
            "Q16.attr.ser-type.pointer",
            subject + "*",
            attrEncoder,
            PointerTypeSymbol.Get(symbol),
            TryMakePointerType(clrType),
            result
        )

        let typeArity = symbol.TypeParameters.Length
        if probes != nil && typeArity > 0 && typeArity <= 2 && clrType.IsGenericTypeDefinition {
            let probeMetadataSymbols = probes.GetMetadataSymbolArgs(typeArity)
            let probeClr = probes.GetClrArgs(typeArity)
            if MetadataTypeSubstitution.TryConstruct(set, symbol, probeMetadataSymbols, out var constructedSymbol) &&
                constructedSymbol != nil &&
                TryMakeGenericType(clrType, probeClr) is {} constructedClr {
                CompareSerializedTypeName(
                    "Q16.attr.ser-type.generic",
                    subject + "<>",
                    attrEncoder,
                    constructedSymbol,
                    constructedClr,
                    result
                )
            }
        }

        // 5b. Enum underlying primitive, 0x55 tag, and fixed-arg blob parity.
        if symbol.Kinds.IsEnum && clrType.IsEnumSafe() {
            var expectedUnderlying Type
            try {
                let valueField = clrType.GetField(
                    "value__",
                    BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic
                )
                expectedUnderlying = valueField?.FieldType ?? typeof(int32)
            } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
                return
            }
            if !attrEncoder.TryGetEnumUnderlyingType(symbol, out var actualUnderlying) || actualUnderlying == nil {
                result.Add(
                    ModelDisagreement(
                        "Q16.attr.enum-underlying",
                        subject,
                        MetadataTypeKeys.Of(expectedUnderlying),
                        "nil"
                    )
                )
                return
            }
            let expKey = MetadataTypeKeys.Of(expectedUnderlying)
            let actKey = MetadataTypeKeys.Of(actualUnderlying)
            if expKey != actKey {
                result.Add(ModelDisagreement("Q16.attr.enum-underlying", subject, expKey, actKey))
                return
            }
            if clrType.AssemblyQualifiedName is {} enumAqn {
                let expTagBlob = BlobBuilder()
                expTagBlob.WriteByte(0x55)
                expTagBlob.WriteSerializedString(enumAqn)
                let actTagBlob = BlobBuilder()
                attrEncoder.WriteFieldOrPropertyType(actTagBlob, symbol)
                if !expTagBlob.ToArray().AsSpan().SequenceEqual(actTagBlob.ToArray().AsSpan()) {
                    result.Add(
                        ModelDisagreement(
                            "Q16.attr.enum-tag",
                            subject,
                            Convert.ToHexString(expTagBlob.ToArray()),
                            Convert.ToHexString(actTagBlob.ToArray())
                        )
                    )
                    return
                }
            }
            let expFixedBlob = BlobBuilder()
            WriteReflectionEnumValue(expFixedBlob, expectedUnderlying, 1)
            let actFixedBlob = BlobBuilder()
            attrEncoder.WriteFixedArg(actFixedBlob, symbol, 1)
            if !expFixedBlob.ToArray().AsSpan().SequenceEqual(actFixedBlob.ToArray().AsSpan()) {
                result.Add(
                    ModelDisagreement(
                        "Q16.attr.enum-fixed",
                        subject,
                        Convert.ToHexString(expFixedBlob.ToArray()),
                        Convert.ToHexString(actFixedBlob.ToArray())
                    )
                )
                return
            }
        }

        // 5c. Attribute-derived types: constructor signature + named-arg (FIELD/PROPERTY) blob parity.
        if !IsAttributeDerivedSymbol(symbol) {
            return
        }
        var clrCtorsByToken Dictionary[int32, ConstructorInfo]
        try {
            clrCtorsByToken = Dictionary[int32, ConstructorInfo]()
            for c in clrType.GetConstructors(BindingFlags.Public | BindingFlags.Instance) {
                clrCtorsByToken[c.MetadataToken] = c
            }
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            return
        }
        for ctor in symbol.Constructors {
            if (ctor.Flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public {
                continue
            }
            let token = MetadataTokens.GetToken(ctor.Handle)
            if !clrCtorsByToken.TryGetValue(token, out var clrCtor) {
                continue
            }
            if ctor.Signature.ContainsMissing {
                continue
            }
            let ctorExpected = ReflectionEmitArena()
            let ctorActual = SymbolEmitArena(set)
            var expBlob []uint8
            var expParent EntityHandle
            try {
                expParent = ctorExpected.GetTypeHandleForMember(clrType)
                expBlob = ctorExpected.EncodeAttributeCtorSignatureBlob(clrCtor)
            } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
                continue
            }
            let actParent = ctorActual.Emitter.GetTypeHandleForMember(symbol)
            let paramTypes = ImmutableArray.CreateBuilder[TypeSymbol](ctor.Signature.Parameters.Length)
            for p in ctor.Signature.Parameters {
                paramTypes.Add(p.Type)
            }
            let actBlobBuilder = BlobBuilder()
            ctorActual.AttrEncoder.EncodeAttributeConstructorSignature(actBlobBuilder, paramTypes.MoveToImmutable())
            let actBlob = actBlobBuilder.ToArray()
            if expParent != actParent ||
                !expBlob.AsSpan().SequenceEqual(actBlob.AsSpan()) ||
                !AssemblyRefRowsEqual(
                    ctorExpected.AssemblyRefs,
                    ctorActual.AssemblyRefs,
                    0,
                    targetSystemRuntimeVersion
                ) ||
                !RowsEqualFrom(ctorExpected.TypeRefs, ctorActual.TypeRefs, 0) {
                result.Add(
                    ModelDisagreement(
                        "Q16.attr.ctor-sig",
                        subject + "::.ctor",
                        FormatMemberAndRows(
                            expParent,
                            ".ctor",
                            expBlob,
                            ctorExpected.AssemblyRefs,
                            ctorExpected.TypeRefs
                        ),
                        FormatMemberAndRows(actParent, ".ctor", actBlob, ctorActual.AssemblyRefs, ctorActual.TypeRefs)
                    )
                )
                return
            }
        }

        // Compare named-arg FIELD/PROPERTY type tags for declared public writable fields and properties.
        CompareAttributeNamedMembers(set, attrEncoder, subject, symbol, clrType, result)
    }

    private func CompareAttributeNamedMembers(
        set ReferenceImageSet,
        attrEncoder MetadataCustomAttributeEncoder,
        subject string,
        symbol MetadataTypeSymbol,
        clrType Type,
        result List[ModelDisagreement]
    ) {
        var clrPropsByToken Dictionary[int32, PropertyInfo]
        var clrFieldsByToken Dictionary[int32, FieldInfo]
        try {
            clrPropsByToken = Dictionary[int32, PropertyInfo]()
            for p in clrType.GetProperties(BindingFlags.DeclaredOnly | BindingFlags.Public | BindingFlags.Instance) {
                if p.SetMethod?.IsPublic == true && p.GetIndexParameters().Length == 0 {
                    clrPropsByToken[p.MetadataToken] = p
                }
            }
            clrFieldsByToken = Dictionary[int32, FieldInfo]()
            for f in clrType.GetFields(BindingFlags.DeclaredOnly | BindingFlags.Public | BindingFlags.Instance) {
                if !f.IsInitOnly && !f.IsLiteral {
                    clrFieldsByToken[f.MetadataToken] = f
                }
            }
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            return
        }
        for prop in symbol.Properties {
            if !clrPropsByToken.TryGetValue(MetadataTokens.GetToken(prop.Handle), out var clrProp) {
                continue
            }
            if MetadataTypeKeys.ContainsMissing(prop.Signature.ReturnType) {
                continue
            }
            var clrPropType Type
            try {
                clrPropType = clrProp.PropertyType
            } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
                continue
            }
            if !IsClosedSerializableForCompare(clrPropType) {
                continue
            }
            let expBlob = BlobBuilder()
            WriteReflectionFieldOrPropertyType(expBlob, clrPropType)
            let actBlob = BlobBuilder()
            attrEncoder.WriteFieldOrPropertyType(actBlob, prop.Signature.ReturnType)
            if !expBlob.ToArray().AsSpan().SequenceEqual(actBlob.ToArray().AsSpan()) {
                result.Add(
                    ModelDisagreement(
                        "Q16.attr.named-prop-tag",
                        subject + "::" + prop.Name,
                        Convert.ToHexString(expBlob.ToArray()),
                        Convert.ToHexString(actBlob.ToArray())
                    )
                )
                return
            }
        }
        for field in symbol.Fields {
            if !clrFieldsByToken.TryGetValue(MetadataTokens.GetToken(field.Handle), out var clrField) {
                continue
            }
            if MetadataTypeKeys.ContainsMissing(field.FieldType) {
                continue
            }
            var clrFieldType Type
            try {
                clrFieldType = clrField.FieldType
            } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
                continue
            }
            if !IsClosedSerializableForCompare(clrFieldType) {
                continue
            }
            let expBlob = BlobBuilder()
            WriteReflectionFieldOrPropertyType(expBlob, clrFieldType)
            let actBlob = BlobBuilder()
            attrEncoder.WriteFieldOrPropertyType(actBlob, field.FieldType)
            if !expBlob.ToArray().AsSpan().SequenceEqual(actBlob.ToArray().AsSpan()) {
                result.Add(
                    ModelDisagreement(
                        "Q16.attr.named-field-tag",
                        subject + "::" + field.Name,
                        Convert.ToHexString(expBlob.ToArray()),
                        Convert.ToHexString(actBlob.ToArray())
                    )
                )
                return
            }
        }
    }

    private func CompareUserTokenResolver(
        set ReferenceImageSet,
        probes EmitProbes?,
        targetSystemRuntimeVersion Version?,
        subject string,
        symbol MetadataTypeSymbol,
        clrType Type,
        result List[ModelDisagreement]
    ) {
        let expArena = ReflectionEmitArena()
        let actArena = SymbolEmitArena(set)
        let expDef = expArena.GetTypeHandleForMember(clrType)
        let actDef = actArena.TokenResolver.ResolveTypeToken(symbol)
        if expDef != actDef ||
            !AssemblyRefRowsEqual(expArena.AssemblyRefs, actArena.AssemblyRefs, 0, targetSystemRuntimeVersion) ||
            !RowsEqualFrom(expArena.TypeRefs, actArena.TypeRefs, 0) {
            result.Add(
                ModelDisagreement(
                    "Q25.user-token.def",
                    subject,
                    FormatHandleAndRows(expDef, expArena.AssemblyRefs, expArena.TypeRefs),
                    FormatHandleAndRows(actDef, actArena.AssemblyRefs, actArena.TypeRefs)
                )
            )
            return
        }

        // Compare composite shapes (SZ-array, rank-1 non-vector, rank-2, pointer) via ResolveTypeToken.
        let shapes = [](Suffix string, Sym TypeSymbol, Clr Type?){
            ("[]", set.GetArray(symbol), TryMakeArrayType(clrType, 0)),
            ("[*]", set.GetNonVectorArray(symbol), TryMakeArrayType(clrType, 1)),
            ("[,]", RectangularArrayTypeSymbol.Get(symbol, 2), TryMakeArrayType(clrType, 2)),
            ("*", PointerTypeSymbol.Get(symbol), TryMakePointerType(clrType))
        }
        for shape in shapes {
            if shape.Clr is not{} shapeClr {
                continue
            }
            let asmBefore = expArena.AssemblyRefs.Count
            let trBefore = expArena.TypeRefs.Count
            var expComposite EntityHandle
            try {
                expComposite = expArena.GetTypeHandleForMember(shapeClr)
            } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
                continue
            }
            let actComposite = actArena.TokenResolver.ResolveTypeToken(shape.Sym)
            let expBlob = expArena.TryGetTypeSpecBlob(expComposite)
            let actBlob = actArena.TryGetTypeSpecBlob(actComposite)
            if !TokenHandlesAndBlobsEqual(expComposite, expBlob, actComposite, actBlob) ||
                !AssemblyRefRowsEqual(
                    expArena.AssemblyRefs,
                    actArena.AssemblyRefs,
                    asmBefore,
                    targetSystemRuntimeVersion
                ) ||
                !RowsEqualFrom(expArena.TypeRefs, actArena.TypeRefs, trBefore) {
                result.Add(
                    ModelDisagreement(
                        "Q25.user-token.composite",
                        subject + shape.Suffix,
                        FormatTokenBlobAndRows(expComposite, expBlob, expArena.AssemblyRefs, expArena.TypeRefs),
                        FormatTokenBlobAndRows(actComposite, actBlob, actArena.AssemblyRefs, actArena.TypeRefs)
                    )
                )
                return
            }
        }

        let typeArity = symbol.TypeParameters.Length
        if probes != nil && typeArity > 0 && typeArity <= 2 && clrType.IsGenericTypeDefinition {
            let probeSymbols = probes.GetSymbolArgs(typeArity)
            let probeClr = probes.GetClrArgs(typeArity)
            if MetadataTypeSubstitution.TryConstruct(set, symbol, probeSymbols, out var constructedSymbol) &&
                constructedSymbol != nil &&
                TryMakeGenericType(clrType, probeClr) is {} constructedClr {
                let asmBefore = expArena.AssemblyRefs.Count
                let trBefore = expArena.TypeRefs.Count
                let expGen = expArena.GetTypeHandleForMember(constructedClr)
                let actGen = actArena.TokenResolver.ResolveTypeToken(constructedSymbol)
                let expGenBlob = expArena.TryGetTypeSpecBlob(expGen)
                let actGenBlob = actArena.TryGetTypeSpecBlob(actGen)
                if !TokenHandlesAndBlobsEqual(expGen, expGenBlob, actGen, actGenBlob) ||
                    !AssemblyRefRowsEqual(
                        expArena.AssemblyRefs,
                        actArena.AssemblyRefs,
                        asmBefore,
                        targetSystemRuntimeVersion
                    ) ||
                    !RowsEqualFrom(expArena.TypeRefs, actArena.TypeRefs, trBefore) {
                    result.Add(
                        ModelDisagreement(
                            "Q25.user-token.generic",
                            subject + "<>",
                            FormatTokenBlobAndRows(expGen, expGenBlob, expArena.AssemblyRefs, expArena.TypeRefs),
                            FormatTokenBlobAndRows(actGen, actGenBlob, actArena.AssemblyRefs, actArena.TypeRefs)
                        )
                    )
                    return
                }
            }
        }
    }

    /// Verifies that two resolved token handles match in kind/row AND, for `TypeSpecification`
    /// handles, carry byte-identical signature blobs.
    internal func TokenHandlesAndBlobsEqual(
        expectedHandle EntityHandle,
        expectedBlob []?uint8,
        actualHandle EntityHandle,
        actualBlob []?uint8
    ) bool {
        if expectedHandle != actualHandle {
            return false
        }
        if expectedHandle.Kind == HandleKind.TypeSpecification {
            if expectedBlob == nil || actualBlob == nil {
                return false
            }
            return expectedBlob.AsSpan().SequenceEqual(actualBlob.AsSpan())
        }
        return true
    }

    private func FormatTokenBlobAndRows(
        handle EntityHandle,
        blob []?uint8,
        assemblyRefs List[AssemblyRefEntry],
        typeRefs List[string]
    ) string {
        let blobPart = if blob != nil {
            ":" + Convert.ToHexString(blob)
        } else {
            string.Empty
        }
        return FormatHandle(handle) + blobPart + "|asm=[" + FormatAssemblyRefs(assemblyRefs) + "]|tr=[" + string.Join(
            ";",
            typeRefs
        ) +
            "]"
    }

    private func CompareInterfaceClosureAndNaming(
        set ReferenceImageSet,
        probes EmitProbes?,
        arena SymbolEmitArena,
        subject string,
        symbol MetadataTypeSymbol,
        clrType Type,
        result List[ModelDisagreement]
    ) {
        // 7a. ExplicitInterfaceMetadataNaming on definition.
        let refDefSymbol = TypeSymbol.FromClrTypeWithoutNullability(clrType, NullabilityFreeReason.TypeStructure)
        let expName = ExplicitInterfaceMetadataNaming.GetMetadataName("M", refDefSymbol)
        let actName = ExplicitInterfaceMetadataNaming.GetMetadataName("M", symbol)
        if expName != actName {
            result.Add(ModelDisagreement("Q25.explicit-iface-name.def", subject, expName, actName))
        }

        // 7b. ClrInterfaceClosure BFS parity on definition (when all transitive links resolve).
        CompareInterfaceClosurePair(set, arena, "Q5.interface-closure.def", subject, symbol, clrType, result)

        // 7c. Constructed generic interfaces of arity 1 and 2.
        let typeArity = symbol.TypeParameters.Length
        if probes != nil && typeArity > 0 && typeArity <= 2 && clrType.IsGenericTypeDefinition {
            let probeSymbols = probes.GetSymbolArgs(typeArity)
            let probeClr = probes.GetClrArgs(typeArity)
            if MetadataTypeSubstitution.TryConstruct(set, symbol, probeSymbols, out var constructedSymbol) &&
                constructedSymbol != nil &&
                TryMakeGenericType(clrType, probeClr) is {} constructedClr {
                let refConstructed = ImportedTypeSymbol.GetConstructed(constructedClr, clrType, probeSymbols)
                let expGenName = ExplicitInterfaceMetadataNaming.GetMetadataName("M", refConstructed)
                let actGenName = ExplicitInterfaceMetadataNaming.GetMetadataName("M", constructedSymbol)
                if expGenName != actGenName {
                    result.Add(
                        ModelDisagreement("Q25.explicit-iface-name.generic", subject + "<>", expGenName, actGenName)
                    )
                }
                CompareInterfaceClosurePair(
                    set,
                    arena,
                    "Q5.interface-closure.generic",
                    subject + "<>",
                    constructedSymbol,
                    constructedClr,
                    result
                )
            }
        }
    }

    private func CompareInterfaceClosurePair(
        set ReferenceImageSet,
        arena SymbolEmitArena,
        question string,
        subject string,
        ifaceSymbol TypeSymbol,
        clrIface Type,
        result List[ModelDisagreement]
    ) {
        var expectedSet HashSet[string]
        try {
            let _ = clrIface.GetInterfaces()
            expectedSet = HashSet[string](StringComparer.Ordinal)
            expectedSet.Add(MetadataTypeKeys.Of(clrIface))
            for transitive in ClrTypeUtilities.SafeGetInterfaces(clrIface) {
                expectedSet.Add(MetadataTypeKeys.Of(transitive))
            }
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            return
        }
        let closure = ClrInterfaceClosure.BuildFromSymbols(
            set,
            ImmutableArray.Create[TypeSymbol](ifaceSymbol),
            arena.Emitter
        )
        let actualSet = HashSet[string](StringComparer.Ordinal)
        for entry in closure.SymbolEntries {
            if MetadataTypeKeys.ContainsMissing(entry) {
                return
            }
            actualSet.Add(MetadataTypeKeys.Of(entry))
        }
        if !expectedSet.SetEquals(actualSet) {
            let expSorted = string.Join(", ", expectedSet.OrderBy((s string) -> s, StringComparer.Ordinal))
            let actSorted = string.Join(", ", actualSet.OrderBy((s string) -> s, StringComparer.Ordinal))
            result.Add(ModelDisagreement(question, subject, expSorted, actSorted))
        }
    }

    private func CompareSerializedTypeName(
        question string,
        subject string,
        attrEncoder MetadataCustomAttributeEncoder,
        symbol TypeSymbol,
        clrType Type?,
        result List[ModelDisagreement]
    ) {
        if clrType == nil {
            return
        }
        var expected string?
        try {
            expected = clrType.AssemblyQualifiedName
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            return
        }
        if expected == nil {
            return
        }
        let actual = attrEncoder.GetSerializedTypeName(symbol)
        if expected != actual {
            result.Add(ModelDisagreement(question, subject, expected, actual))
        }
    }

    private func IsAttributeDerivedSymbol(symbol MetadataTypeSymbol) bool {
        var current MetadataTypeSymbol? = symbol
        let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
        while current != nil && visited.Add(current) {
            if current.Module.IsCoreLibrary && current.FullName == "System.Attribute" {
                return true
            }
            let next = current.BaseDefinition
            current = if next == nil || !next.IsResolved {
                nil
            } else {
                current.Module.Set.GetTypeSymbol(next)
            }
        }
        return false
    }

    private func IsClosedSerializableForCompare(type Type) bool {
        var current = type
        while current.IsArray {
            if !current.IsSZArray {
                return true
            }
            current = current.GetElementType()!!
        }
        return !current.IsEnumSafe() || current.AssemblyQualifiedName != nil
    }

    private func WriteReflectionEnumValue(bb BlobBuilder, underlying Type, rawValue int32) {
        switch underlying.FullName {
            case "System.SByte" {
                bb.WriteSByte(int8(rawValue))
            }
            case "System.Byte" {
                bb.WriteByte(uint8(rawValue))
            }
            case "System.Int16" {
                bb.WriteInt16(int16(rawValue))
            }
            case "System.UInt16" {
                bb.WriteUInt16(uint16(rawValue))
            }
            case "System.Int32" {
                bb.WriteInt32(rawValue)
            }
            case "System.UInt32" {
                bb.WriteUInt32(uint32(rawValue))
            }
            case "System.Int64" {
                bb.WriteInt64(int64(rawValue))
            }
            case "System.UInt64" {
                bb.WriteUInt64(uint64(rawValue))
            }
            default {
                bb.WriteInt32(rawValue)
            }
        }
    }

    private func WriteReflectionFieldOrPropertyType(bb BlobBuilder, t Type) {
        if t.IsArray && t.GetArrayRank() == 1 {
            bb.WriteByte(0x1D)
            WriteReflectionFieldOrPropertyType(bb, t.GetElementType()!!)
            return
        }
        if t.IsEnumSafe() {
            bb.WriteByte(0x55)
            bb.WriteSerializedString(t.AssemblyQualifiedName ?? t.FullName ?? t.Name)
            return
        }
        switch t.FullName {
            case "System.Boolean" {
                bb.WriteByte(0x02)
            }
            case "System.Char" {
                bb.WriteByte(0x03)
            }
            case "System.SByte" {
                bb.WriteByte(0x04)
            }
            case "System.Byte" {
                bb.WriteByte(0x05)
            }
            case "System.Int16" {
                bb.WriteByte(0x06)
            }
            case "System.UInt16" {
                bb.WriteByte(0x07)
            }
            case "System.Int32" {
                bb.WriteByte(0x08)
            }
            case "System.UInt32" {
                bb.WriteByte(0x09)
            }
            case "System.Int64" {
                bb.WriteByte(0x0A)
            }
            case "System.UInt64" {
                bb.WriteByte(0x0B)
            }
            case "System.Single" {
                bb.WriteByte(0x0C)
            }
            case "System.Double" {
                bb.WriteByte(0x0D)
            }
            case "System.String" {
                bb.WriteByte(0x0E)
            }
            case "System.Type" {
                bb.WriteByte(0x50)
            }
            case "System.Object" {
                bb.WriteByte(0x51)
            }
            default {
                bb.WriteByte(0x0E)
            }
        }
    }

    private func MethodContainsUnmanagedCallConvFunctionPointer(method MetadataMethodSymbol) bool {
        if ContainsUnmanagedCallConvFunctionPointer(method.Signature.ReturnType) {
            return true
        }
        for p in method.Signature.Parameters {
            if ContainsUnmanagedCallConvFunctionPointer(p.Type) {
                return true
            }
        }
        return false
    }

    // MetadataLoadContext drops CallConv* modifiers on imported function pointers (MetadataTypeKeys.gs:183),
    // so reflection cannot report them; unmanaged CallConv* function pointers are covered directly by unit tests.
    private func ContainsUnmanagedCallConvFunctionPointer(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        if type is MetadataFunctionPointerTypeSymbol fnPtr {
            if !fnPtr.UnmanagedConventions.IsEmpty {
                return true
            }
        }
        for part in MetadataTypeKeys.Parts(type) {
            if ContainsUnmanagedCallConvFunctionPointer(part) {
                return true
            }
        }
        return false
    }

    private func UsesSecondaryCoreLibrary(primaryCore MetadataModule?, symbol MetadataTypeSymbol) bool {
        if primaryCore == nil {
            return false
        }
        var current MetadataTypeSymbol? = symbol
        let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
        while current != nil && visited.Add(current) {
            if current.Module.IsCoreLibrary && !object.ReferenceEquals(current.Module, primaryCore) {
                return true
            }
            let next = current.BaseDefinition
            current = if next == nil || !next.IsResolved {
                nil
            } else {
                current.Module.Set.GetTypeSymbol(next)
            }
        }
        return false
    }

    private func TryMakeArrayType(type Type, rank int32) Type? {
        try {
            return if rank == 0 {
                type.MakeArrayType()
            } else {
                type.MakeArrayType(rank)
            }
        } catch (Exception) {
            return nil
        }
    }

    private func TryMakePointerType(type Type) Type? {
        try {
            return type.MakePointerType()
        } catch (Exception) {
            return nil
        }
    }

    private func TryGetBaseType(type Type) Type? {
        try {
            return type.BaseType
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            return nil
        }
    }

    private func TryMakeGenericType(openDef Type, args []Type) Type? {
        try {
            return openDef.MakeGenericType(args)
        } catch (Exception) {
            return nil
        }
    }

    private func BuildEmitProbes(resolver ReferenceResolver, set ReferenceImageSet) EmitProbes? {
        let objResolved = set.WellKnown.Get(SpecialType.Object)
        let intResolved = set.WellKnown.Get(SpecialType.Int32)
        let strResolved = set.WellKnown.Get(SpecialType.String)
        if !objResolved.IsResolved || !intResolved.IsResolved || !strResolved.IsResolved {
            return nil
        }
        let clrInt = resolver.FindTypeForComparison(intResolved.Module!!.Identity.Name, "System.Int32")
        let clrStr = resolver.FindTypeForComparison(strResolved.Module!!.Identity.Name, "System.String")
        let mdInt = set.GetTypeSymbol(intResolved)
        let mdStr = set.GetTypeSymbol(strResolved)
        if clrInt == nil || clrStr == nil || mdInt == nil || mdStr == nil {
            return nil
        }
        return EmitProbes(TypeSymbol.Int32, TypeSymbol.String, mdInt, mdStr, clrInt, clrStr)
    }

    private func FormatBytes(bytes ImmutableArray[uint8]) string -> if bytes.IsDefaultOrEmpty {
        ""
    } else {
        Convert.ToHexString(bytes.AsSpan())
    }

    internal class AssemblyRefEntry {
        internal init(rowNumber int32, identity AssemblyIdentity, isSystemRuntimeRemap bool) {
            RowNumber = rowNumber
            Identity = identity
            IsSystemRuntimeRemap = isSystemRuntimeRemap
        }

        internal prop RowNumber int32
        internal prop Identity AssemblyIdentity
        internal prop IsSystemRuntimeRemap bool

        internal func Format() string -> "#${RowNumber}:${Identity.ToString()}"
    }

    private func FormatAssemblyRefs(assemblyRefs List[AssemblyRefEntry]) string -> string.Join(
        ";",
        assemblyRefs.Select((entry AssemblyRefEntry) -> entry.Format())
    )

    private func FormatHandleAndRows(
        handle EntityHandle,
        assemblyRefs List[AssemblyRefEntry],
        typeRefs List[string]
    ) string -> FormatHandle(handle) +
        "|asm=[" +
        FormatAssemblyRefs(assemblyRefs) +
        "]|tr=[" +
        string.Join(";", typeRefs) + "]"

    private func FormatBlobAndRows(
        blob []uint8,
        assemblyRefs List[AssemblyRefEntry],
        typeRefs List[string]
    ) string -> Convert.ToHexString(blob) + "|asm=[" + FormatAssemblyRefs(assemblyRefs) + "]|tr=[" + string.Join(
        ";",
        typeRefs
    ) +
        "]"

    private func FormatMemberAndRows(
        parent EntityHandle,
        name string,
        blob []uint8,
        assemblyRefs List[AssemblyRefEntry],
        typeRefs List[string]
    ) string -> FormatHandle(parent) +
        ":" +
        name +
        ":" +
        Convert.ToHexString(blob) + "|asm=[" + FormatAssemblyRefs(assemblyRefs) + "]|tr=[" + string.Join(
        ";",
        typeRefs
    ) +
        "]"

    private func FormatHandle(handle EntityHandle) string -> "${handle.Kind}#${MetadataTokens.GetRowNumber(handle)}"

    private func FormatTypeRefRow(
        resolutionScope EntityHandle,
        ns string,
        name string,
        handle TypeReferenceHandle
    ) string -> "#${MetadataTokens.GetRowNumber(handle)}:${FormatHandle(resolutionScope)}:${ns}.${name}"

    private class EmitProbes {
        private let sym1 ImmutableArray[TypeSymbol]
        private let sym2 ImmutableArray[TypeSymbol]
        private let mdSym1 ImmutableArray[TypeSymbol]
        private let mdSym2 ImmutableArray[TypeSymbol]
        private let clr1 []Type
        private let clr2 []Type

        internal init(
            symInt TypeSymbol,
            symStr TypeSymbol,
            mdInt MetadataTypeSymbol,
            mdStr MetadataTypeSymbol,
            clrInt Type,
            clrStr Type
        ) {
            sym1 = ImmutableArray.Create(symInt)
            sym2 = ImmutableArray.Create(symInt, symStr)
            mdSym1 = ImmutableArray.Create[TypeSymbol](mdInt)
            mdSym2 = ImmutableArray.Create[TypeSymbol](mdInt, mdStr)
            clr1 = []Type{clrInt}
            clr2 = []Type{clrInt, clrStr}
        }

        internal func GetSymbolArgs(arity int32) ImmutableArray[TypeSymbol] -> if arity == 1 {
            sym1
        } else {
            sym2
        }

        internal func GetMetadataSymbolArgs(arity int32) ImmutableArray[TypeSymbol] -> if arity == 1 {
            mdSym1
        } else {
            mdSym2
        }

        internal func GetClrArgs(arity int32) []Type -> if arity == 1 {
            clr1
        } else {
            clr2
        }
    }

    private class SymbolEmitArena {
        internal let AssemblyRefs List[AssemblyRefEntry] = List[AssemblyRefEntry]()
        internal let TypeRefs List[string] = List[string]()
        private let typeSpecBlobs Dictionary[TypeSpecificationHandle, []uint8] = Dictionary[
            TypeSpecificationHandle,
            []uint8
        ]()
        internal let Emitter MetadataSymbolEmitter
        internal let AttrEncoder MetadataCustomAttributeEncoder
        internal let TokenResolver MetadataUserTokenResolver

        internal init(set ReferenceImageSet) {
            let metadata = MetadataBuilder()
            let rows = MetadataRowInterner(metadata)
            let cache = MetadataTokenCache()
            Emitter = MetadataSymbolEmitter(
                metadata,
                rows,
                cache,
                set,
                legacyModifierParity: true,
                onAssemblyRefAdded: (identity AssemblyIdentity, handle AssemblyReferenceHandle) -> AssemblyRefs.Add(
                    AssemblyRefEntry(
                        MetadataTokens.GetRowNumber(handle),
                        identity,
                        !cache.SymbolSystemRuntimeAssemblyRef.IsNil && handle == cache.SymbolSystemRuntimeAssemblyRef
                    )
                ),
                onTypeRefAdded: (resolutionScope EntityHandle, ns string, name string, handle TypeReferenceHandle) ->
                TypeRefs.Add(
                    FormatTypeRefRow(
                        resolutionScope,
                        MetadataTypeNameReader.Escape(ns),
                        MetadataTypeNameReader.Escape(name),
                        handle
                    )
                ),
                onTypeSpecAdded: (blob []uint8, handle TypeSpecificationHandle) -> {
                    typeSpecBlobs[handle] = blob
                }
            )
            AttrEncoder = MetadataCustomAttributeEncoder(metadata, rows, Emitter, "Default", legacyParity: true)
            TokenResolver = MetadataUserTokenResolver(metadata, rows, cache, Emitter)
        }

        internal func TryGetTypeSpecBlob(handle EntityHandle) []?uint8 {
            if handle.Kind == HandleKind.TypeSpecification && typeSpecBlobs.TryGetValue(
                cast[TypeSpecificationHandle](handle),
                out var blob
            ) {
                return blob
            }
            return nil
        }

        internal func EncodeTypeSpecBlob(type TypeSymbol) []uint8 {
            let blob = BlobBuilder()
            Emitter.EncodeType(BlobEncoder(blob).TypeSpecificationSignature(), type, applyRemaps: false)
            return blob.ToArray()
        }

        internal func EncodeMethodSignatureBlob(method MetadataMethodSymbol) []uint8 {
            let blob = BlobBuilder()
            Emitter.EncodeMethodSignature(blob, method)
            return blob.ToArray()
        }

        internal func EncodeMethodSpecBlob(args ImmutableArray[TypeSymbol]) []uint8 {
            let blob = BlobBuilder()
            let argsEnc = BlobEncoder(blob).MethodSpecificationSignature(args.Length)
            for arg in args {
                Emitter.EncodeType(argsEnc.AddArgument(), arg, applyRemaps: false)
            }
            return blob.ToArray()
        }

        internal func EncodeFieldSignatureBlob(field MetadataFieldSymbol) []uint8 {
            let blob = BlobBuilder()
            Emitter.EncodeFieldSignature(blob, field)
            return blob.ToArray()
        }
    }

    /// Reflection-side scratch emitter replicating `ImportedMemberRefFactory` and `SignatureEncoder`
    /// row and blob encoding without mutating any compilation `MetadataBuilder`.
    private class ReflectionEmitArena {
        private let metadata MetadataBuilder = MetadataBuilder()
        private let rows MetadataRowInterner
        private let assemblyRefCache Dictionary[Assembly, AssemblyReferenceHandle] = Dictionary[
            Assembly,
            AssemblyReferenceHandle
        ]()
        private let typeRefCache Dictionary[Type, TypeReferenceHandle] = Dictionary[Type, TypeReferenceHandle](
            TypeIdentityComparer.Instance
        )
        private let typeSpecCache Dictionary[Type, TypeSpecificationHandle] = Dictionary[Type, TypeSpecificationHandle](
            TypeIdentityComparer.Instance
        )
        private let typeSpecBlobs Dictionary[TypeSpecificationHandle, []uint8] = Dictionary[
            TypeSpecificationHandle,
            []uint8
        ]()
        private var systemRuntimeRef AssemblyReferenceHandle

        internal let AssemblyRefs List[AssemblyRefEntry] = List[AssemblyRefEntry]()
        internal let TypeRefs List[string] = List[string]()
        internal var LastTypeSpecBlob []uint8 = Array.Empty[uint8]()

        internal init() {
            rows = MetadataRowInterner(metadata)
        }

        internal func TryGetTypeSpecBlob(handle EntityHandle) []?uint8 {
            if handle.Kind == HandleKind.TypeSpecification && typeSpecBlobs.TryGetValue(
                cast[TypeSpecificationHandle](handle),
                out var blob
            ) {
                return blob
            }
            return nil
        }

        internal func GetAssemblyReference(assembly Assembly) AssemblyReferenceHandle {
            if assemblyRefCache.TryGetValue(assembly, out var existing) {
                return existing
            }
            let identity = IdentityFromAssemblyName(assembly.GetName())
            let handle = ImportedMemberRefFactory.AddAssemblyReferenceRow(metadata, identity)
            assemblyRefCache[assembly] = handle
            AssemblyRefs.Add(AssemblyRefEntry(MetadataTokens.GetRowNumber(handle), identity, false))
            return handle
        }

        private func GetSystemRuntimeAssemblyReference() AssemblyReferenceHandle {
            if !systemRuntimeRef.IsNil {
                return systemRuntimeRef
            }
            var sysRuntimeName AssemblyName
            try {
                sysRuntimeName = Assembly.Load("System.Runtime").GetName()
            } catch {
                sysRuntimeName = AssemblyName("System.Runtime"){
                    Version = typeof(object).Assembly.GetName().Version ?? Version(0, 0, 0, 0)
                }
                sysRuntimeName.SetPublicKeyToken(
                    []uint8{
                        uint8(0xb0),
                        uint8(0x3f),
                        uint8(0x5f),
                        uint8(0x7f),
                        uint8(0x11),
                        uint8(0xd5),
                        uint8(0x0a),
                        uint8(0x3a)
                    }
                )
            }
            let identity = IdentityFromAssemblyName(sysRuntimeName)
            let handle = ImportedMemberRefFactory.AddAssemblyReferenceRow(metadata, identity)
            systemRuntimeRef = handle
            AssemblyRefs.Add(AssemblyRefEntry(MetadataTokens.GetRowNumber(handle), identity, true))
            return handle
        }

        internal func GetTypeReference(type Type) TypeReferenceHandle {
            let type = type.UnderlyingSystemType
            if typeRefCache.TryGetValue(type, out var existing) {
                return existing
            }
            var resolutionScope EntityHandle
            var ns string
            if type.IsNested && type.DeclaringType is {} declaring {
                resolutionScope = GetTypeReference(declaring)
                ns = string.Empty
            } else if ImportedMemberRefFactory.IsCoreLibBaseType(
                type.Assembly.GetName().Name ?? string.Empty,
                type.FullName
            ) {
                resolutionScope = GetSystemRuntimeAssemblyReference()
                ns = type.Namespace ?? string.Empty
            } else {
                resolutionScope = GetAssemblyReference(type.Assembly)
                ns = type.Namespace ?? string.Empty
            }
            let handle = ImportedMemberRefFactory.AddTypeReferenceRow(metadata, resolutionScope, ns, type.Name)
            typeRefCache[type] = handle
            TypeRefs.Add(FormatTypeRefRow(resolutionScope, ns, type.Name, handle))
            return handle
        }

        internal func GetTypeHandleForMember(type Type) EntityHandle {
            if type.IsConstructedGenericType || type.HasElementType {
                if typeSpecCache.TryGetValue(type, out var existingSpec) {
                    return existingSpec
                }
                let sigBlob = BlobBuilder()
                EncodeClrType(BlobEncoder(sigBlob).TypeSpecificationSignature(), type)
                let blobBytes = sigBlob.ToArray()
                LastTypeSpecBlob = blobBytes
                let spec = rows.AddTypeSpecification(metadata.GetOrAddBlob(sigBlob))
                typeSpecCache[type] = spec
                typeSpecBlobs[spec] = blobBytes
                return spec
            }
            return GetTypeReference(type)
        }

        internal func EncodeTypeSpecBlob(type Type) []uint8 {
            let blob = BlobBuilder()
            EncodeClrType(BlobEncoder(blob).TypeSpecificationSignature(), type)
            return blob.ToArray()
        }

        internal func EncodeMethodSignatureBlob(method MethodBase) []uint8 {
            let genericCount = if method is MethodInfo mi && mi.IsGenericMethodDefinition {
                mi.GetGenericArguments().Length
            } else {
                0
            }
            let parameters = method.GetParameters()
            let blob = BlobBuilder()
            let sig = BlobEncoder(blob).MethodSignature(
                isInstanceMethod: !method.IsStatic,
                genericParameterCount: genericCount
            )
            sig.Parameters(
                parameters.Length,
                returnType: (r ReturnTypeEncoder) -> {
                    if method is MethodInfo mi {
                        EncodeReturnClr(r, mi.ReturnParameter, mi.ReturnType)
                    } else {
                        r.Void()
                    }
                },
                parameters: (ps ParametersEncoder) -> {
                    for p in parameters {
                        EncodeParameterClr(ps.AddParameter(), p)
                    }
                }
            )
            return blob.ToArray()
        }

        internal func EncodeMethodSpecBlob(args []Type) []uint8 {
            let blob = BlobBuilder()
            let argsEnc = BlobEncoder(blob).MethodSpecificationSignature(args.Length)
            for arg in args {
                EncodeClrType(argsEnc.AddArgument(), arg)
            }
            return blob.ToArray()
        }

        internal func EncodeFieldSignatureBlob(field FieldInfo) []uint8 {
            let blob = BlobBuilder()
            let enc = BlobEncoder(blob).FieldSignature()
            let fieldType = ClrNullability.GetSignatureType(field)
            if fieldType.IsByRef {
                enc.Builder.WriteByte(uint8(SignatureTypeCode.ByReference))
                EncodeClrType(enc, fieldType.GetElementType()!!)
            } else {
                EncodeClrType(enc, fieldType)
            }
            return blob.ToArray()
        }

        internal func EncodeAttributeCtorSignatureBlob(ctor ConstructorInfo) []uint8 {
            let parameters = ctor.GetParameters()
            let blob = BlobBuilder()
            BlobEncoder(blob).MethodSignature(isInstanceMethod: true).Parameters(
                parameters.Length,
                (r ReturnTypeEncoder) -> r.Void(),
                (ps ParametersEncoder) -> {
                    for p in parameters {
                        EncodeAttributeCtorParamClr(ps.AddParameter().Type(), p.ParameterType)
                    }
                }
            )
            return blob.ToArray()
        }

        private func EncodeAttributeCtorParamClr(enc SignatureTypeEncoder, t Type) {
            if t.IsArray && t.GetArrayRank() == 1 {
                EncodeAttributeCtorParamClr(enc.SZArray(), t.GetElementType()!!)
                return
            }
            if t.IsEnumSafe() {
                enc.Type(GetTypeReference(t), isValueType: true)
                return
            }
            switch t.FullName {
                case "System.Boolean" {
                    enc.Boolean()
                }
                case "System.Char" {
                    enc.Char()
                }
                case "System.SByte" {
                    enc.SByte()
                }
                case "System.Byte" {
                    enc.Byte()
                }
                case "System.Int16" {
                    enc.Int16()
                }
                case "System.UInt16" {
                    enc.UInt16()
                }
                case "System.Int32" {
                    enc.Int32()
                }
                case "System.UInt32" {
                    enc.UInt32()
                }
                case "System.Int64" {
                    enc.Int64()
                }
                case "System.UInt64" {
                    enc.UInt64()
                }
                case "System.Single" {
                    enc.Single()
                }
                case "System.Double" {
                    enc.Double()
                }
                case "System.String" {
                    enc.String()
                }
                case "System.Object" {
                    enc.Object()
                }
                case "System.Type" {
                    enc.Type(GetTypeReference(t), isValueType: false)
                }
                default {
                    enc.Object()
                }
            }
        }

        private func EncodeParameterClr(encoder ParameterTypeEncoder, parameter ParameterInfo) {
            let modifiers = encoder.CustomModifiers()
            for modifier in parameter.GetRequiredCustomModifiers() {
                modifiers.AddModifier(GetTypeReference(modifier), isOptional: false)
            }
            for modifier in parameter.GetOptionalCustomModifiers() {
                modifiers.AddModifier(GetTypeReference(modifier), isOptional: true)
            }
            let type = ClrNullability.GetSignatureType(parameter)
            EncodeClrType(
                encoder.Type(isByRef: type.IsByRef),
                if type.IsByRef {
                    type.GetElementType()
                } else {
                    type
                }
            )
        }

        private func EncodeReturnClr(encoder ReturnTypeEncoder, returnParameter ParameterInfo?, type Type?) {
            var resolved = type
            if resolved != nil && returnParameter != nil {
                resolved = ClrNullability.GetSignatureType(returnParameter)
            }
            if resolved?.UnderlyingSystemType.FullName == "System.Void" {
                let voidRequired = returnParameter?.GetRequiredCustomModifiers() ?? Type.EmptyTypes
                if voidRequired.Length > 0 {
                    let modifiers = encoder.CustomModifiers()
                    for modifier in voidRequired {
                        modifiers.AddModifier(GetTypeReference(modifier), isOptional: false)
                    }
                }
                encoder.Void()
            } else if resolved != nil && resolved.IsByRef {
                let required = returnParameter?.GetRequiredCustomModifiers() ?? Type.EmptyTypes
                if required.Length > 0 {
                    let modifiers = encoder.CustomModifiers()
                    for modifier in required {
                        modifiers.AddModifier(GetTypeReference(modifier), isOptional: false)
                    }
                }
                EncodeClrType(encoder.Type(isByRef: true), resolved.GetElementType()!!)
            } else {
                EncodeClrType(encoder.Type(), resolved)
            }
        }

        private func EncodeClrType(encoder SignatureTypeEncoder, type Type?) {
            if type is {IsFunctionPointer: true} fnPtr {
                // Reuse the production FunctionPointerTypeSymbol + SignatureEncoder calling-convention
                // projection so single-convention pointers (`delegate* unmanaged[Cdecl]<...>`) preserve
                // legacy calling-convention codes (`CDecl` 0x01, `StdCall` 0x02, ...) instead of `Unmanaged` (0x09).
                let projected = FunctionPointerTypeSymbol.FromClrSignature(
                    fnPtr,
                    (position Type) -> TypeSymbol.FromClrTypeWithoutNullability(
                        position,
                        NullabilityFreeReason.TypeStructure
                    )
                )
                let convention = SignatureEncoder.FunctionPointerCallingConvention(projected)
                let sig = encoder.FunctionPointer(convention, FunctionPointerAttributes.None, 0)
                let paramTypes = fnPtr.GetFunctionPointerParameterTypes()
                sig.Parameters(paramTypes.Length, out var retEnc, out var paramsEnc)
                if projected.IsUnmanagedExtended && !projected.UnmanagedConventionClrTypes.IsDefaultOrEmpty {
                    var modifiers = retEnc.CustomModifiers()
                    for callConvType in projected.UnmanagedConventionClrTypes {
                        modifiers = modifiers.AddModifier(GetTypeReference(callConvType), isOptional: true)
                    }
                }
                let retType = fnPtr.GetFunctionPointerReturnType()
                if retType.UnderlyingSystemType.FullName == "System.Void" {
                    retEnc.Void()
                } else if retType.IsByRef {
                    EncodeClrType(retEnc.Type(isByRef: true), retType.GetElementType()!!)
                } else {
                    EncodeClrType(retEnc.Type(), retType)
                }
                for p in paramTypes {
                    if p.IsByRef {
                        EncodeClrType(paramsEnc.AddParameter().Type(isByRef: true), p.GetElementType()!!)
                    } else {
                        EncodeClrType(paramsEnc.AddParameter().Type(), p)
                    }
                }
                return
            }
            if type != nil && type.IsPointer {
                EncodeClrType(encoder.Pointer(), type.GetElementType()!!)
                return
            }
            let underlying = type?.UnderlyingSystemType
            switch underlying?.FullName {
                case "System.Boolean" {
                    encoder.Boolean()
                }
                case "System.Byte" {
                    encoder.Byte()
                }
                case "System.SByte" {
                    encoder.SByte()
                }
                case "System.Int16" {
                    encoder.Int16()
                }
                case "System.UInt16" {
                    encoder.UInt16()
                }
                case "System.Int32" {
                    encoder.Int32()
                }
                case "System.UInt32" {
                    encoder.UInt32()
                }
                case "System.Int64" {
                    encoder.Int64()
                }
                case "System.UInt64" {
                    encoder.UInt64()
                }
                case "System.Single" {
                    encoder.Single()
                }
                case "System.Double" {
                    encoder.Double()
                }
                case "System.Char" {
                    encoder.Char()
                }
                case "System.String" {
                    encoder.String()
                }
                case "System.Object" {
                    encoder.Object()
                }
                case "System.IntPtr" {
                    encoder.IntPtr()
                }
                case "System.UIntPtr" {
                    encoder.UIntPtr()
                }
                case "System.Void" {
                    encoder.Builder.WriteByte(uint8(SignatureTypeCode.Void))
                }
                default {
                    if type == nil || underlying == nil {
                        throw NotSupportedException("Cannot encode signature for a null CLR type.")
                    }
                    if underlying.IsGenericParameter {
                        if underlying.DeclaringMethod != nil {
                            encoder.GenericMethodTypeParameter(underlying.GenericParameterPosition)
                        } else {
                            encoder.GenericTypeParameter(underlying.GenericParameterPosition)
                        }
                        break
                    }
                    if type.IsSZArray {
                        EncodeClrType(encoder.SZArray(), type.GetElementType()!!)
                        break
                    }
                    if type.IsArray {
                        encoder.Array(out var elementEncoder, out var shapeEncoder)
                        EncodeClrType(elementEncoder, type.GetElementType()!!)
                        let rank = type.GetArrayRank()
                        shapeEncoder.Shape(
                            rank,
                            ImmutableArray[int32].Empty,
                            if rank == 1 {
                                ImmutableArray[int32].Empty
                            } else {
                                Enumerable.Repeat(0, rank).ToImmutableArray()
                            }
                        )
                        break
                    }
                    if type.IsConstructedGenericType {
                        let openDef = underlying.GetGenericTypeDefinition()
                        let typeArgs = type.GetGenericArguments()
                        let genericInst = encoder.GenericInstantiation(
                            GetTypeReference(openDef),
                            typeArgs.Length,
                            isValueType: openDef.IsValueTypeSafe()
                        )
                        for arg in typeArgs {
                            EncodeClrType(genericInst.AddArgument(), arg)
                        }
                        break
                    }
                    if underlying.IsGenericTypeDefinition {
                        let typeParams = underlying.GetGenericArguments()
                        let genericInst = encoder.GenericInstantiation(
                            GetTypeReference(underlying),
                            typeParams.Length,
                            isValueType: underlying.IsValueTypeSafe()
                        )
                        for tp in typeParams {
                            EncodeClrType(genericInst.AddArgument(), tp)
                        }
                        break
                    }
                    encoder.Type(GetTypeReference(underlying), isValueType: underlying.IsValueTypeSafe())
                }
            }
        }

        private func IdentityFromAssemblyName(name AssemblyName) AssemblyIdentity {
            let pkt = name.GetPublicKeyToken()
            // Production ImportedMemberRefFactory.GetAssemblyReference always writes an empty
            // culture (default(StringHandle)) on AssemblyRef rows.
            return AssemblyIdentity(
                name.Name ?? string.Empty,
                name.Version ?? Version(0, 0, 0, 0),
                string.Empty,
                if pkt == nil || pkt.Length == 0 {
                    ImmutableArray[uint8].Empty
                } else {
                    ImmutableArray.Create(pkt)
                }
            )
        }
    }
}
