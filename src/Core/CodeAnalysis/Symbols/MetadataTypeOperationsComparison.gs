// <copyright file="MetadataTypeOperationsComparison.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection

/// Differential compare-mode harness for handle-backed Q5 (interface closure), Q13 (generic constraints),
/// Q14 (type/method construction & signature substitution), and Q15 (structural assignability & variance)
/// against reflection (`MetadataLoadContext`) (ADR-0209 section 10).
/// @remarks Runs only under `GSHARP_METADATA_MODEL=compare`; zero overhead in default `mlc` mode.
internal shared class MetadataTypeOperationsComparison {
    private let AllDeclared BindingFlags = BindingFlags.DeclaredOnly |
        BindingFlags.Instance |
        BindingFlags.Static |
        BindingFlags.Public |
        BindingFlags.NonPublic

    /// Compares Q5, Q13, Q14, and Q15 answers between the handle model and the `MetadataLoadContext` oracle.
    internal func Compare(
        resolver ReferenceResolver,
        set ReferenceImageSet,
        result List[ModelDisagreement],
        skipHostFallback bool
    ) {
        let probes = BuildProbes(resolver, set)
        if probes == nil {
            return
        }
        if !skipHostFallback {
            CompareBclAssignabilityMatrix(set, probes, result)
        }

        for var m = 0; m < set.SearchedCount; m++ {
            let module = set.Modules[m]
            if !MetadataModelComparison.Includes(resolver, module, skipHostFallback) {
                continue
            }
            for fullName in module.DefinedNames {
                module.TryGetDefinition(fullName, out var handle)
                let symbol = module.GetTypeSymbol(handle)
                let clrType = resolver.FindTypeForComparison(module.Identity.Name, fullName)
                if clrType == nil || MetadataModelComparison.IsRuntimeComProjection(clrType) {
                    continue
                }
                let subject = module.Identity.Name + "!" + fullName
                let secondaryCoreLib = UsesSecondaryCoreLibrary(set, probes, symbol)
                CompareInterfacesAndAssignability(set, probes, subject, symbol, clrType, !secondaryCoreLib, result)
                if symbol.TypeParameters.Length > 0 && symbol.TypeParameters.Length <= 2 {
                    CompareGenericTypeOperations(set, probes, subject, symbol, clrType, !secondaryCoreLib, result)
                }
            }
        }
    }

    private func CompareInterfacesAndAssignability(
        set ReferenceImageSet,
        probes TypeOperationProbes,
        subject string,
        symbol MetadataTypeSymbol,
        clrType Type,
        compareAssignability bool,
        result List[ModelDisagreement]
    ) {
        if !symbol.IsBaseChainComplete || HasMissingDirectInterfaces(symbol) {
            return
        }
        var expectedIfaces []Type
        try {
            // Probe raw GetInterfaces first so a missing dependency fails cleanly before SafeGetInterfaces swallows it.
            let rawIfaces = clrType.GetInterfaces()
            let _ = SortDistinctKeys(rawIfaces)
            // SafeGetInterfaces completes the transitive closure that MetadataLoadContext leaves partial (ADR-0209 Q5).
            expectedIfaces = ClrTypeUtilities.SafeGetInterfaces(clrType)
            let expectedKeys = SortDistinctKeys(expectedIfaces)
            let actualIfaces = MetadataAssignability.GetAllInterfaces(set, symbol)
            if ContainsAnyMissing(actualIfaces) {
                return
            }
            let actualKeys = SortDistinctKeys(actualIfaces)
            if expectedKeys != actualKeys {
                result.Add(ModelDisagreement("Q5.interfaces", subject, expectedKeys, actualKeys))
            }
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            return
        }

        // Q5: compare transitive interface closure on generic type parameters when constraints are complete.
        if !symbol.TypeParameters.IsEmpty && !HasMissingConstraints(symbol) {
            try {
                let clrParams = clrType.GetGenericArguments()
                if clrParams.Length == symbol.TypeParameters.Length {
                    for var i = 0; i < clrParams.Length; i++ {
                        let rawParamIfaces = clrParams[i].GetInterfaces()
                        let _ = SortDistinctKeys(rawParamIfaces)
                        let expectedParamKeys = SortDistinctKeys(ClrTypeUtilities.SafeGetInterfaces(clrParams[i]))
                        let actualParamIfaces = MetadataAssignability.GetAllInterfaces(set, symbol.TypeParameters[i])
                        if ContainsAnyMissing(actualParamIfaces) {
                            continue
                        }
                        let actualParamKeys = SortDistinctKeys(actualParamIfaces)
                        if expectedParamKeys != actualParamKeys {
                            result.Add(
                                ModelDisagreement(
                                    "Q5.type-parameter-interfaces",
                                    subject + "!" + i.ToString(),
                                    expectedParamKeys,
                                    actualParamKeys
                                )
                            )
                        }
                    }
                }
            } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
                /* Unavailable reflection interface data cannot supply assignability expectations. */
            }
        }

        if !compareAssignability {
            return
        }

        // Q15: compare assignability against well-known roots (Object, ValueType, Enum, Delegate, Array).
        CompareAssignabilityPair(
            set,
            subject + "->Object",
            symbol,
            probes.ObjectSymbol,
            clrType,
            probes.ObjectClr,
            result
        )
        CompareAssignabilityPair(
            set,
            subject + "->ValueType",
            symbol,
            probes.ValueTypeSymbol,
            clrType,
            probes.ValueTypeClr,
            result
        )
        CompareAssignabilityPair(set, subject + "->Enum", symbol, probes.EnumSymbol, clrType, probes.EnumClr, result)
        CompareAssignabilityPair(
            set,
            subject + "->Delegate",
            symbol,
            probes.DelegateSymbol,
            clrType,
            probes.DelegateClr,
            result
        )
        CompareAssignabilityPair(set, subject + "->Array", symbol, probes.ArraySymbol, clrType, probes.ArrayClr, result)

        // Compare assignability to own base type (when non-generic / closed).
        if symbol.BaseType is {} baseSymbol && !MetadataTypeKeys.ContainsMissing(baseSymbol) {
            try {
                if clrType.BaseType is {} baseClr {
                    CompareAssignabilityPair(set, subject + "->base", symbol, baseSymbol, clrType, baseClr, result)
                }
            } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
                /* An unavailable reflection base type supplies no assignability expectation. */
            }
        }
    }

    private func CompareGenericTypeOperations(
        set ReferenceImageSet,
        probes TypeOperationProbes,
        subject string,
        symbol MetadataTypeSymbol,
        clrType Type,
        compareConstraints bool,
        result List[ModelDisagreement]
    ) {
        let arity = symbol.TypeParameters.Length
        let symArgs = if arity == 1 {
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        } else {
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String)
        }
        let clrArgs = if arity == 1 { []Type{probes.Int32Clr} } else { []Type{probes.Int32Clr, probes.StringClr} }

        // Q14: Compare generic type construction, substituted base type, substituted interfaces, and member signatures.
        if symbol.IsBaseChainComplete && !HasMissingDirectInterfaces(symbol) {
            if MetadataTypeSubstitution.TryConstruct(set, symbol, symArgs, out var constructedSym) &&
                constructedSym != nil {
                var constructedClr Type? = nil
                try {
                    constructedClr = clrType.MakeGenericType(clrArgs)
                } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) ||
                    ex is ArgumentException ||
                    ex is NotSupportedException {
                    constructedClr = nil
                }
                if constructedClr != nil {
                    let expectedKey = MetadataTypeKeys.Of(constructedClr)
                    let actualKey = MetadataTypeKeys.Of(constructedSym)
                    if expectedKey != actualKey {
                        result.Add(ModelDisagreement("Q14.construct", subject, expectedKey, actualKey))
                    }
                    CompareSubstitutedBase(set, subject, constructedSym, constructedClr, result)
                    CompareSubstitutedInterfaces(set, subject, constructedSym, constructedClr, result)
                    CompareSubstitutedFields(set, subject, symbol, symArgs, constructedClr, result)
                    CompareSubstitutedMethods(set, probes, subject, symbol, symArgs, constructedClr, result)
                }
            }
        }

        // Q13: Compare generic type constraint satisfaction for arity-1 definitions against the reflection oracle.
        if compareConstraints && arity == 1 && !HasMissingConstraints(symbol) {
            for candidate in probes.ConstraintCandidates {
                var expectedOpt bool? = TryEvaluateTypeConstraintsOracle(clrType, []Type{candidate.Clr})
                if expectedOpt is {} expected {
                    let actual = MetadataConstraintChecker.SatisfiesTypeConstraints(
                        set,
                        symbol,
                        ImmutableArray.Create(candidate.Symbol)
                    )
                    if expected != actual {
                        result.Add(
                            ModelDisagreement(
                                "Q13.type-constraints",
                                subject + "<" + candidate.Label + ">",
                                expected.ToString(),
                                actual.ToString()
                            )
                        )
                    }
                }
            }
        }
    }

    private func CompareSubstitutedBase(
        set ReferenceImageSet,
        subject string,
        constructedSym TypeSymbol,
        constructedClr Type,
        result List[ModelDisagreement]
    ) {
        let actualBase = MetadataTypeSubstitution.GetSubstitutedBaseType(set, constructedSym)
        if MetadataTypeKeys.ContainsMissing(actualBase) {
            return
        }
        try {
            let expectedBase = constructedClr.BaseType
            let expectedKey = MetadataTypeKeys.Of(expectedBase)
            let actualKey = MetadataTypeKeys.Of(actualBase)
            if expectedKey != actualKey && !AreSameCoreLibValueType(set, expectedBase, actualBase) {
                result.Add(ModelDisagreement("Q14.substituted-base", subject, expectedKey, actualKey))
            }
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            /* An unavailable reflection base type supplies no substituted base to compare. */
        }
    }

    // NullableTypeSymbol canonicalizes System.Nullable<T> across all core libraries in the set, so its base resolves
    // through WellKnown.Get(SpecialType.ValueType) even when the tested definition came from a secondary core library.
    private func AreSameCoreLibValueType(set ReferenceImageSet, expected Type?, actual TypeSymbol?) bool ->
    expected != nil &&
        actual != nil &&
        expected.FullName == "System.ValueType" &&
        MetadataTypeKeys.IsCoreLibrary(expected.Assembly) &&
        MetadataTypeSubstitution.TryGetSpecialType(set, actual) == SpecialType.ValueType

    private func CompareSubstitutedInterfaces(
        set ReferenceImageSet,
        subject string,
        constructedSym TypeSymbol,
        constructedClr Type,
        result List[ModelDisagreement]
    ) {
        let actualIfaces = MetadataAssignability.GetAllInterfaces(set, constructedSym)
        if ContainsAnyMissing(actualIfaces) {
            return
        }
        try {
            let rawIfaces = constructedClr.GetInterfaces()
            let _ = SortDistinctKeys(rawIfaces)
            let expectedKeys = SortDistinctKeys(ClrTypeUtilities.SafeGetInterfaces(constructedClr))
            let actualKeys = SortDistinctKeys(actualIfaces)
            if expectedKeys != actualKeys {
                result.Add(ModelDisagreement("Q14.substituted-interfaces", subject, expectedKeys, actualKeys))
            }
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            /* An unavailable reflection interface list supplies no substituted interfaces to compare. */
        }
    }

    private func CompareSubstitutedFields(
        set ReferenceImageSet,
        subject string,
        definition MetadataTypeSymbol,
        symArgs ImmutableArray[TypeSymbol],
        constructedClr Type,
        result List[ModelDisagreement]
    ) {
        let fields = definition.Fields
        if fields.IsEmpty {
            return
        }
        try {
            let clrFields = constructedClr.GetFields(AllDeclared).OrderBy((f FieldInfo) -> f.MetadataToken).ToArray()
            if clrFields.Length != fields.Length {
                return
            }
            for var i = 0; i < fields.Length; i++ {
                let fieldSym = fields[i]
                if MetadataTypeKeys.ContainsMissing(fieldSym.FieldType) {
                    continue
                }
                let actualType = MetadataTypeSubstitution.SubstituteFieldType(set, fieldSym, symArgs)
                let expectedKey = MetadataTypeKeys.Of(clrFields[i].FieldType)
                let actualKey = MetadataTypeKeys.Of(actualType)
                if expectedKey != actualKey {
                    result.Add(
                        ModelDisagreement(
                            "Q14.field-substitution",
                            subject + "." + fieldSym.Name,
                            expectedKey,
                            actualKey
                        )
                    )
                }
            }
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            /* Unavailable reflection fields supply no substituted field signatures to compare. */
        }
    }

    private func CompareSubstitutedMethods(
        set ReferenceImageSet,
        probes TypeOperationProbes,
        subject string,
        definition MetadataTypeSymbol,
        symArgs ImmutableArray[TypeSymbol],
        constructedClr Type,
        result List[ModelDisagreement]
    ) {
        let methods = definition.Methods
        if methods.IsEmpty {
            return
        }
        try {
            let clrMethods = List[MethodBase]()
            clrMethods.AddRange(constructedClr.GetMethods(AllDeclared))
            clrMethods.AddRange(constructedClr.GetConstructors(AllDeclared))
            let orderedClr = clrMethods.OrderBy((m MethodBase) -> m.MetadataToken).ToArray()
            if orderedClr.Length != methods.Length {
                return
            }
            // Compare up to 8 methods per generic definition to keep compare-mode builds fast while covering every type.
            let limit = Math.Min(methods.Length, 8)
            for var i = 0; i < limit; i++ {
                let methodSym = methods[i]
                if methodSym.Signature.ContainsMissing {
                    continue
                }
                let clrMethod = orderedClr[i]
                let methodArity = methodSym.GenericParameters.Parameters.Length
                if methodArity == 0 {
                    let actualSig = MetadataTypeSubstitution.SubstituteMethodSignature(set, methodSym, symArgs)
                    CompareMethodSignaturePair(subject + "." + methodSym.Name, clrMethod, actualSig, result)
                } else if methodArity == 1 &&
                    clrMethod is MethodInfo clrMethodInfo &&
                    clrMethodInfo.IsGenericMethodDefinition {
                    let closedClr = clrMethodInfo.MakeGenericMethod([]Type{probes.StringClr})
                    let actualSig = MetadataTypeSubstitution.SubstituteMethodSignature(
                        set,
                        methodSym,
                        symArgs,
                        ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
                    )
                    CompareMethodSignaturePair(
                        subject + "." + methodSym.Name + "<string>",
                        closedClr,
                        actualSig,
                        result
                    )
                }
            }
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) ||
            ex is ArgumentException ||
            ex is NotSupportedException {
            /* Unavailable reflection methods supply no substituted method signatures to compare. */
        }
    }

    private func CompareMethodSignaturePair(
        subject string,
        clrMethod MethodBase,
        actualSig MetadataMethodSignature,
        result List[ModelDisagreement]
    ) {
        try {
            let expectedReturn = if clrMethod is MethodInfo mi {
                MetadataTypeKeys.Of(mi.ReturnType)
            } else {
                "System.Void"
            }
            let expectedParams = clrMethod
                .GetParameters()
                .Select((p ParameterInfo) -> MetadataTypeKeys.Of(p.ParameterType))
            let expected = expectedReturn + "(" + string.Join(";", expectedParams) + ")"
            let actualParams = actualSig.Parameters.Select((p MetadataParameter) -> MetadataTypeKeys.Of(p.Type))
            let actual = MetadataTypeKeys.Of(actualSig.ReturnType) + "(" + string.Join(";", actualParams) + ")"
            if expected != actual {
                result.Add(ModelDisagreement("Q14.method-substitution", subject, expected, actual))
            }
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            /* An unavailable reflection signature supplies no expected parameter or result types. */
        }
    }

    private func CompareBclAssignabilityMatrix(
        set ReferenceImageSet,
        probes TypeOperationProbes,
        result List[ModelDisagreement]
    ) {
        let pairs = List[(string, TypeSymbol, TypeSymbol, Type, Type)]()

        // Primitives, Object, ValueType, Nullable<int>.
        let nullableIntSym = NullableTypeSymbol.Get(TypeSymbol.Int32)
        if probes.NullableIntClr is {} nullableIntClr {
            pairs.Add(("int->int?", TypeSymbol.Int32, nullableIntSym, probes.Int32Clr, nullableIntClr))
            pairs.Add(("int?->int", nullableIntSym, TypeSymbol.Int32, nullableIntClr, probes.Int32Clr))
            pairs.Add(("int?->object", nullableIntSym, probes.ObjectSymbol, nullableIntClr, probes.ObjectClr))
            pairs.Add(("int?->ValueType", nullableIntSym, probes.ValueTypeSymbol, nullableIntClr, probes.ValueTypeClr))
            if probes.IComparableSym is {} iCompSym && probes.IComparableClr is {} iCompClr {
                pairs.Add(("int->IComparable", TypeSymbol.Int32, iCompSym, probes.Int32Clr, iCompClr))
                pairs.Add(("int?->IComparable", nullableIntSym, iCompSym, nullableIntClr, iCompClr))
            }
        }

        // Pointers and byrefs (note: MetadataLoadContext's RoType.IsAssignableFrom has a quirk for int*->object;
        // CoreCLR runtime behavior for int*->object == false is verified in Issue5144TypeOperationsTests).
        let intPtrSym = PointerTypeSymbol.Get(TypeSymbol.Int32)
        let intPtrClr = probes.Int32Clr.MakePointerType()
        pairs.Add(("int*->int*", intPtrSym, intPtrSym, intPtrClr, intPtrClr))
        let intByRefSym = ByRefTypeSymbol.Get(TypeSymbol.Int32)
        let intByRefClr = probes.Int32Clr.MakeByRefType()
        pairs.Add(("int&->int&", intByRefSym, intByRefSym, intByRefClr, intByRefClr))
        pairs.Add(("int&->object", intByRefSym, probes.ObjectSymbol, intByRefClr, probes.ObjectClr))
        let strByRefSym = ByRefTypeSymbol.Get(TypeSymbol.String)
        let objByRefSym = ByRefTypeSymbol.Get(TypeSymbol.Object)
        pairs.Add(
            (
                "string&->object&",
                strByRefSym,
                objByRefSym,
                probes.StringClr.MakeByRefType(),
                probes.ObjectClr.MakeByRefType()
            )
        )
        if probes.UInt32Clr is {} uintPtrProbeClr {
            let uintPtrSym = PointerTypeSymbol.Get(TypeSymbol.UInt32)
            let uintPtrClr = uintPtrProbeClr.MakePointerType()
            let uintByRefSym = ByRefTypeSymbol.Get(TypeSymbol.UInt32)
            let uintByRefClr = uintPtrProbeClr.MakeByRefType()
            pairs.Add(("int*->uint*", intPtrSym, uintPtrSym, intPtrClr, uintPtrClr))
            pairs.Add(("int&->uint&", intByRefSym, uintByRefSym, intByRefClr, uintByRefClr))
        }
        if probes.NullableDefSym is {} nullableDefSym && probes.NullableDefClr is {} nullableDefClr {
            let structTpSym = nullableDefSym.TypeParameters[0]
            let structTpClr = nullableDefClr.GetGenericArguments()[0]
            pairs.Add(
                (
                    "T(struct)->Nullable<T>",
                    structTpSym,
                    NullableTypeSymbol.Get(structTpSym),
                    structTpClr,
                    nullableDefClr.MakeGenericType([]Type{structTpClr})
                )
            )
        }

        // Arrays: SZ covariance, non-covariance for value types, multi-dimensional covariance, and generic array interfaces.
        let strArrSym = set.GetArray(TypeSymbol.String)
        let objArrSym = set.GetArray(TypeSymbol.Object)
        let intArrSym = set.GetArray(TypeSymbol.Int32)
        let uintArrSym = set.GetArray(TypeSymbol.UInt32)
        let intNonVecSym = set.GetNonVectorArray(TypeSymbol.Int32)
        let uintNonVecSym = set.GetNonVectorArray(TypeSymbol.UInt32)
        let objNonVecSym = set.GetNonVectorArray(TypeSymbol.Object)
        let strArrClr = probes.StringClr.MakeArrayType()
        let objArrClr = probes.ObjectClr.MakeArrayType()
        let intArrClr = probes.Int32Clr.MakeArrayType()
        let intNonVecClr = probes.Int32Clr.MakeArrayType(1)
        let objNonVecClr = probes.ObjectClr.MakeArrayType(1)
        pairs.Add(("string[]->object[]", strArrSym, objArrSym, strArrClr, objArrClr))
        pairs.Add(("object[]->string[]", objArrSym, strArrSym, objArrClr, strArrClr))
        pairs.Add(("int[]->object[]", intArrSym, objArrSym, intArrClr, objArrClr))
        pairs.Add(("string[]->Array", strArrSym, probes.ArraySymbol, strArrClr, probes.ArrayClr))
        pairs.Add(("int[]->int[*]", intArrSym, intNonVecSym, intArrClr, intNonVecClr))
        pairs.Add(("int[*]->int[]", intNonVecSym, intArrSym, intNonVecClr, intArrClr))
        pairs.Add(("string[]->object[*]", strArrSym, objNonVecSym, strArrClr, objNonVecClr))
        if probes.UInt32Clr is {} uintClr {
            let uintArrClr = uintClr.MakeArrayType()
            let uintNonVecClr = uintClr.MakeArrayType(1)
            pairs.Add(("int[]->uint[]", intArrSym, uintArrSym, intArrClr, uintArrClr))
            pairs.Add(("uint[]->int[]", uintArrSym, intArrSym, uintArrClr, intArrClr))
            pairs.Add(("int[]->uint[*]", intArrSym, uintNonVecSym, intArrClr, uintNonVecClr))
            pairs.Add(
                (
                    "int[,]->uint[,]",
                    RectangularArrayTypeSymbol.Get(TypeSymbol.Int32, 2),
                    RectangularArrayTypeSymbol.Get(TypeSymbol.UInt32, 2),
                    probes.Int32Clr.MakeArrayType(2),
                    uintClr.MakeArrayType(2)
                )
            )
            if probes.DayOfWeekSym is {} dowSym && probes.DayOfWeekClr is {} dowClr {
                let dowArrSym = set.GetArray(dowSym)
                let dowArrClr = dowClr.MakeArrayType()
                pairs.Add(("DayOfWeek[]->int[]", dowArrSym, intArrSym, dowArrClr, intArrClr))
                pairs.Add(("int[]->DayOfWeek[]", intArrSym, dowArrSym, intArrClr, dowArrClr))
                pairs.Add(("DayOfWeek[]->uint[]", dowArrSym, uintArrSym, dowArrClr, uintArrClr))
            }
            if probes.IListDefSym is {} iListDef && probes.IListDefClr is {} iListClr {
                pairs.Add(
                    (
                        "int[]->IList<uint>",
                        intArrSym,
                        set.GetConstructed(iListDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.UInt32)),
                        intArrClr,
                        iListClr.MakeGenericType([]Type{uintClr})
                    )
                )
            }
            if probes.IEnumerableDefSym is {} iEnumDef && probes.IEnumerableDefClr is {} iEnumClr {
                pairs.Add(
                    (
                        "IEnumerable<int>->IEnumerable<uint>",
                        set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)),
                        set.GetConstructed(iEnumDef, ImmutableArray.Create[TypeSymbol](TypeSymbol.UInt32)),
                        iEnumClr.MakeGenericType([]Type{probes.Int32Clr}),
                        iEnumClr.MakeGenericType([]Type{uintClr})
                    )
                )
            }
        }

        let strRectSym = RectangularArrayTypeSymbol.Get(TypeSymbol.String, 2)
        let objRectSym = RectangularArrayTypeSymbol.Get(TypeSymbol.Object, 2)
        let intRectSym = RectangularArrayTypeSymbol.Get(TypeSymbol.Int32, 2)
        let strRectClr = probes.StringClr.MakeArrayType(2)
        let objRectClr = probes.ObjectClr.MakeArrayType(2)
        let intRectClr = probes.Int32Clr.MakeArrayType(2)
        pairs.Add(("string[,]->object[,]", strRectSym, objRectSym, strRectClr, objRectClr))
        pairs.Add(("int[,]->object[,]", intRectSym, objRectSym, intRectClr, objRectClr))
        pairs.Add(("string[,]->string[]", strRectSym, strArrSym, strRectClr, strArrClr))

        // Generic variance: IEnumerable<out T>, IList<T>, IReadOnlyList<out T>, IComparer<in T>, Func<in T, out R>.
        if probes.IEnumerableDefSym is {} iEnumDefSym && probes.IEnumerableDefClr is {} iEnumDefClr {
            let enumStrSym = set.GetConstructed(iEnumDefSym, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
            let enumObjSym = set.GetConstructed(iEnumDefSym, ImmutableArray.Create[TypeSymbol](TypeSymbol.Object))
            let enumIntSym = set.GetConstructed(iEnumDefSym, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
            let enumStrClr = iEnumDefClr.MakeGenericType([]Type{probes.StringClr})
            let enumObjClr = iEnumDefClr.MakeGenericType([]Type{probes.ObjectClr})
            let enumIntClr = iEnumDefClr.MakeGenericType([]Type{probes.Int32Clr})
            pairs.Add(("IEnumerable<string>->IEnumerable<object>", enumStrSym, enumObjSym, enumStrClr, enumObjClr))
            pairs.Add(("IEnumerable<object>->IEnumerable<string>", enumObjSym, enumStrSym, enumObjClr, enumStrClr))
            pairs.Add(("IEnumerable<int>->IEnumerable<object>", enumIntSym, enumObjSym, enumIntClr, enumObjClr))
            pairs.Add(("string[]->IEnumerable<object>", strArrSym, enumObjSym, strArrClr, enumObjClr))
            pairs.Add(("int[]->IEnumerable<int>", intArrSym, enumIntSym, intArrClr, enumIntClr))
            pairs.Add(("int[]->IEnumerable<object>", intArrSym, enumObjSym, intArrClr, enumObjClr))
            pairs.Add(("string[,]->IEnumerable<string>", strRectSym, enumStrSym, strRectClr, enumStrClr))
            if probes.ListDefSym is {} listDefSym && probes.ListDefClr is {} listDefClr {
                let listStrSym = set.GetConstructed(listDefSym, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
                let listIntSym = set.GetConstructed(listDefSym, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
                let listStrClr = listDefClr.MakeGenericType([]Type{probes.StringClr})
                let listIntClr = listDefClr.MakeGenericType([]Type{probes.Int32Clr})
                pairs.Add(("List<string>->IEnumerable<object>", listStrSym, enumObjSym, listStrClr, enumObjClr))
                pairs.Add(("List<int>->IEnumerable<object>", listIntSym, enumObjSym, listIntClr, enumObjClr))
                pairs.Add(("List<>->object", listDefSym, probes.ObjectSymbol, listDefClr, probes.ObjectClr))
                pairs.Add(("List<>->IEnumerable<>", listDefSym, iEnumDefSym, listDefClr, iEnumDefClr))
            }
        }
        if probes.IListDefSym is {} iListDefSym && probes.IListDefClr is {} iListDefClr {
            let ilistStrSym = set.GetConstructed(iListDefSym, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
            let ilistObjSym = set.GetConstructed(iListDefSym, ImmutableArray.Create[TypeSymbol](TypeSymbol.Object))
            let ilistIntSym = set.GetConstructed(iListDefSym, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
            let ilistStrClr = iListDefClr.MakeGenericType([]Type{probes.StringClr})
            let ilistObjClr = iListDefClr.MakeGenericType([]Type{probes.ObjectClr})
            let ilistIntClr = iListDefClr.MakeGenericType([]Type{probes.Int32Clr})
            pairs.Add(("IList<string>->IList<object>", ilistStrSym, ilistObjSym, ilistStrClr, ilistObjClr))
            pairs.Add(("string[]->IList<object>", strArrSym, ilistObjSym, strArrClr, ilistObjClr))
            pairs.Add(("int[]->IList<int>", intArrSym, ilistIntSym, intArrClr, ilistIntClr))
            pairs.Add(("string[,]->IList<string>", strRectSym, ilistStrSym, strRectClr, ilistStrClr))
        }
        if probes.IComparerDefSym is {} iCmpDefSym && probes.IComparerDefClr is {} iCmpDefClr {
            let cmpObjSym = set.GetConstructed(iCmpDefSym, ImmutableArray.Create[TypeSymbol](TypeSymbol.Object))
            let cmpStrSym = set.GetConstructed(iCmpDefSym, ImmutableArray.Create[TypeSymbol](TypeSymbol.String))
            let cmpIntSym = set.GetConstructed(iCmpDefSym, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
            let cmpObjClr = iCmpDefClr.MakeGenericType([]Type{probes.ObjectClr})
            let cmpStrClr = iCmpDefClr.MakeGenericType([]Type{probes.StringClr})
            let cmpIntClr = iCmpDefClr.MakeGenericType([]Type{probes.Int32Clr})
            pairs.Add(("IComparer<object>->IComparer<string>", cmpObjSym, cmpStrSym, cmpObjClr, cmpStrClr))
            pairs.Add(("IComparer<string>->IComparer<object>", cmpStrSym, cmpObjSym, cmpStrClr, cmpObjClr))
            pairs.Add(("IComparer<object>->IComparer<int>", cmpObjSym, cmpIntSym, cmpObjClr, cmpIntClr))
        }
        if probes.Func2DefSym is {} func2DefSym && probes.Func2DefClr is {} func2DefClr {
            let fObjStrSym = set.GetConstructed(
                func2DefSym,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Object, TypeSymbol.String)
            )
            let fStrObjSym = set.GetConstructed(
                func2DefSym,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Object)
            )
            let fObjIntSym = set.GetConstructed(
                func2DefSym,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Object, TypeSymbol.Int32)
            )
            let fObjStrClr = func2DefClr.MakeGenericType([]Type{probes.ObjectClr, probes.StringClr})
            let fStrObjClr = func2DefClr.MakeGenericType([]Type{probes.StringClr, probes.ObjectClr})
            let fObjIntClr = func2DefClr.MakeGenericType([]Type{probes.ObjectClr, probes.Int32Clr})
            pairs.Add(("Func<object,string>->Func<string,object>", fObjStrSym, fStrObjSym, fObjStrClr, fStrObjClr))
            pairs.Add(("Func<string,object>->Func<object,string>", fStrObjSym, fObjStrSym, fStrObjClr, fObjStrClr))
            pairs.Add(("Func<object,int>->Func<string,object>", fObjIntSym, fStrObjSym, fObjIntClr, fStrObjClr))
        }

        for pair in pairs {
            CompareAssignabilityPair(set, pair.Item1, pair.Item2, pair.Item3, pair.Item4, pair.Item5, result)
        }
    }

    private func CompareAssignabilityPair(
        set ReferenceImageSet,
        subject string,
        sourceSym TypeSymbol,
        targetSym TypeSymbol,
        sourceClr Type,
        targetClr Type,
        result List[ModelDisagreement]
    ) {
        var expected bool
        try {
            expected = targetClr.IsAssignableFrom(sourceClr)
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) ||
            ex is InvalidOperationException ||
            ex is NotSupportedException {
            return
        }
        let actual = MetadataAssignability.IsAssignableTo(set, sourceSym, targetSym)
        if expected != actual {
            result.Add(ModelDisagreement("Q15.assignability", subject, expected.ToString(), actual.ToString()))
        }
    }

    // Reflection-side Q13 constraint oracle matching CLR rules (since MetadataLoadContext.MakeGenericType does not
    // enforce generic constraints). Returns `nil` when a metadata load failure prevents reading the oracle.
    private func TryEvaluateTypeConstraintsOracle(definition Type, typeArgs []Type) bool? {
        try {
            let parameters = definition.GetGenericArguments()
            if parameters.Length != typeArgs.Length {
                return false
            }
            for var i = 0; i < parameters.Length; i++ {
                let param = parameters[i]
                let arg = typeArgs[i]
                if arg.IsPointer ||
                    arg.IsByRef ||
                    arg.IsFunctionPointer ||
                    arg.FullName == "System.Void" ||
                    arg.FullName == "System.TypedReference" ||
                    arg.FullName == "System.ArgIterator" ||
                    arg.FullName == "System.RuntimeArgumentHandle" {
                    return false
                }
                let attrs = param.GenericParameterAttributes
                if ClrTypeUtilities.IsByRefLike(arg) && !ClrTypeUtilities.AllowsByRefLikeArgument(attrs) {
                    return false
                }
                let hasClass = (attrs & GenericParameterAttributes.ReferenceTypeConstraint) != 0
                let hasStruct = (attrs & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0
                let hasNew = (attrs & GenericParameterAttributes.DefaultConstructorConstraint) != 0
                let argIsValueType = arg.IsValueType
                if hasClass && argIsValueType {
                    return false
                }
                if hasStruct && (!argIsValueType || NullableLifting.IsValueTypeNullableClr(arg)) {
                    return false
                }
                if hasNew && !hasStruct {
                    if !argIsValueType {
                        if arg.IsInterface || arg.IsAbstract || arg.IsArray {
                            return false
                        }
                        let ctor = arg.GetConstructor(Type.EmptyTypes)
                        if ctor == nil || !ctor.IsPublic {
                            return false
                        }
                    }
                }
                let constraints = param.GetGenericParameterConstraints()
                for rawConstraint in constraints {
                    let substituted = SubstituteClrConstraint(rawConstraint, parameters, typeArgs)
                    // CoreCLR CanCastTo excludes value-to-Nullable<T> lifting from generic constraint satisfaction.
                    if NullableLifting.GetValueTypeNullableUnderlyingClr(substituted) is {} nullableInner &&
                        ClrTypeUtilities.AreSame(nullableInner, arg) {
                        return false
                    }
                    if !substituted.IsAssignableFrom(arg) {
                        return false
                    }
                }
            }
            return true
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) ||
            ex is ArgumentException ||
            ex is NotSupportedException {
            return nil
        }
    }

    private func SubstituteClrConstraint(constraint Type, parameters []Type, typeArgs []Type) Type {
        if constraint.IsGenericParameter {
            for var i = 0; i < parameters.Length; i++ {
                if constraint.DeclaringMethod == nil &&
                    parameters[i].DeclaringMethod == nil &&
                    constraint.GenericParameterPosition == parameters[i].GenericParameterPosition &&
                    ClrTypeUtilities.AreSame(constraint.DeclaringType, parameters[i].DeclaringType) {
                    return typeArgs[i]
                }
            }
            return constraint
        }
        if constraint.IsByRef {
            return SubstituteClrConstraint(constraint.GetElementType()!!, parameters, typeArgs).MakeByRefType()
        }
        if constraint.IsPointer {
            return SubstituteClrConstraint(constraint.GetElementType()!!, parameters, typeArgs).MakePointerType()
        }
        if constraint.IsArray {
            let elem = SubstituteClrConstraint(constraint.GetElementType()!!, parameters, typeArgs)
            return if constraint.IsSZArray {
                elem.MakeArrayType()
            } else {
                elem.MakeArrayType(constraint.GetArrayRank())
            }
        }
        if constraint.IsGenericType && (!constraint.IsGenericTypeDefinition || constraint.IsRuntimeProvidedType()) {
            let origArgs = constraint.GetGenericArguments()
            let newArgs = [origArgs.Length]Type
            var changed = false
            for var i = 0; i < origArgs.Length; i++ {
                newArgs[i] = SubstituteClrConstraint(origArgs[i], parameters, typeArgs)
                if !object.ReferenceEquals(newArgs[i], origArgs[i]) {
                    changed = true
                }
            }
            return if changed { constraint.GetGenericTypeDefinition().MakeGenericType(newArgs) } else { constraint }
        }
        return constraint
    }

    private func HasMissingDirectInterfaces(symbol MetadataTypeSymbol) bool {
        for iface in symbol.Interfaces {
            if MetadataTypeKeys.ContainsMissing(iface) {
                return true
            }
        }
        return false
    }

    private func HasMissingConstraints(symbol MetadataTypeSymbol) bool {
        for var i = 0; i < symbol.TypeParameters.Length; i++ {
            for constraint in symbol.GetConstraintTypes(i) {
                if MetadataTypeKeys.ContainsMissing(constraint) {
                    return true
                }
            }
        }
        return false
    }

    private func ContainsAnyMissing(types ImmutableArray[TypeSymbol]) bool {
        for type in types {
            if MetadataTypeKeys.ContainsMissing(type) {
                return true
            }
        }
        return false
    }

    private func SortDistinctKeys(types []Type) string -> string.Join(
        ",",
        types
            .Select((t Type) -> MetadataTypeKeys.OfSignature(t))
            .Distinct(StringComparer.Ordinal)
            .OrderBy((k string) -> k, StringComparer.Ordinal)
    )

    private func SortDistinctKeys(types ImmutableArray[TypeSymbol]) string -> string.Join(
        ",",
        types
            .Select((t TypeSymbol) -> MetadataTypeKeys.Of(t))
            .Distinct(StringComparer.Ordinal)
            .OrderBy((k string) -> k, StringComparer.Ordinal)
    )

    private func BuildProbes(resolver ReferenceResolver, set ReferenceImageSet) TypeOperationProbes? {
        let objSym = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Object))
        let vtSym = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.ValueType))
        let enumSym = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Enum))
        let delSym = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Delegate))
        let arrSym = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Array))
        let intSym = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Int32))
        let strSym = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.String))
        if objSym == nil ||
            vtSym == nil ||
            enumSym == nil ||
            delSym == nil ||
            arrSym == nil ||
            intSym == nil ||
            strSym == nil {
            return nil
        }
        let objClr = resolver.FindTypeForComparison(objSym.Module.Identity.Name, objSym.FullName)
        let vtClr = resolver.FindTypeForComparison(vtSym.Module.Identity.Name, vtSym.FullName)
        let enumClr = resolver.FindTypeForComparison(enumSym.Module.Identity.Name, enumSym.FullName)
        let delClr = resolver.FindTypeForComparison(delSym.Module.Identity.Name, delSym.FullName)
        let arrClr = resolver.FindTypeForComparison(arrSym.Module.Identity.Name, arrSym.FullName)
        let intClr = resolver.FindTypeForComparison(intSym.Module.Identity.Name, intSym.FullName)
        let strClr = resolver.FindTypeForComparison(strSym.Module.Identity.Name, strSym.FullName)
        if objClr == nil ||
            vtClr == nil ||
            enumClr == nil ||
            delClr == nil ||
            arrClr == nil ||
            intClr == nil ||
            strClr == nil {
            return nil
        }

        let nullableDefSym = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Nullable))
        let nullableDefClr = if nullableDefSym != nil {
            resolver.FindTypeForComparison(nullableDefSym.Module.Identity.Name, nullableDefSym.FullName)
        } else {
            default(Type?)
        }
        let nullableIntClr = if nullableDefClr != nil {
            nullableDefClr.MakeGenericType([]Type{intClr})
        } else {
            default(Type?)
        }

        let (iComparableSym, iComparableClr) = ResolvePair(resolver, set, "System.IComparable")
        let (iEnumerableSym, iEnumerableClr) = ResolvePair(resolver, set, "System.Collections.Generic.IEnumerable`1")
        let (iListSym, iListClr) = ResolvePair(resolver, set, "System.Collections.Generic.IList`1")
        let (iComparerSym, iComparerClr) = ResolvePair(resolver, set, "System.Collections.Generic.IComparer`1")
        let (listSym, listClr) = ResolvePair(resolver, set, "System.Collections.Generic.List`1")
        let (func2Sym, func2Clr) = ResolvePair(resolver, set, "System.Func`2")
        let (spanSym, spanClr) = ResolvePair(resolver, set, "System.Span`1")
        let (_, uintClr) = ResolvePair(resolver, set, "System.UInt32")
        let (dowSym, dowClr) = ResolvePair(resolver, set, "System.DayOfWeek")

        let candidates = List[ConstraintProbeCandidate]{
            ConstraintProbeCandidate("int", TypeSymbol.Int32, intClr),
            ConstraintProbeCandidate("string", TypeSymbol.String, strClr),
            ConstraintProbeCandidate("object", TypeSymbol.Object, objClr),
            ConstraintProbeCandidate("Enum", enumSym, enumClr)
        }
        if nullableIntClr != nil {
            candidates.Add(ConstraintProbeCandidate("int?", NullableTypeSymbol.Get(TypeSymbol.Int32), nullableIntClr))
        }
        if spanSym != nil && spanClr != nil {
            let spanIntSym = set.GetConstructed(spanSym, ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32))
            let spanIntClr = spanClr.MakeGenericType([]Type{intClr})
            candidates.Add(ConstraintProbeCandidate("Span<int>", spanIntSym, spanIntClr))
        }

        return TypeOperationProbes(
            objSym,
            objClr,
            vtSym,
            vtClr,
            enumSym,
            enumClr,
            delSym,
            delClr,
            arrSym,
            arrClr,
            intClr,
            strClr,
            nullableDefSym,
            nullableDefClr,
            nullableIntClr,
            iComparableSym,
            iComparableClr,
            iEnumerableSym,
            iEnumerableClr,
            iListSym,
            iListClr,
            iComparerSym,
            iComparerClr,
            listSym,
            listClr,
            func2Sym,
            func2Clr,
            uintClr,
            dowSym,
            dowClr,
            candidates
        )
    }

    // MetadataLoadContext pins a single CoreAssembly (e.g. System.Runtime in a reference-pack compile).
    // When a host-fallback implementation assembly (System.Private.CoreLib, System.Private.Uri) is also loaded,
    // its types root at System.Private.CoreLib!System.Object, where MLC's own RoType.IsAssignableFrom and
    // RoType.IsValueType return false against the primary CoreAssembly (ADR-0209 §7 Q3).
    private func UsesSecondaryCoreLibrary(
        set ReferenceImageSet,
        probes TypeOperationProbes,
        symbol MetadataTypeSymbol
    ) bool {
        let primaryCore = probes.ObjectSymbol.Module
        if symbol.Module.IsCoreLibrary && !object.ReferenceEquals(symbol.Module, primaryCore) {
            return true
        }
        var current MetadataTypeSymbol? = symbol
        let visited = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
        while current != nil && visited.Add(current) {
            if current.Module.IsCoreLibrary && !object.ReferenceEquals(current.Module, primaryCore) {
                return true
            }
            let next = current.BaseDefinition
            current = if next == nil || !next.IsResolved { nil } else { set.GetTypeSymbol(next) }
        }
        return false
    }

    private func ResolvePair(resolver ReferenceResolver, set ReferenceImageSet, fullName string)(
        MetadataTypeSymbol?,
        Type?
    ) {
        let resolved = set.TryResolveVisibleName(fullName, requireCoreLibrary: false)
        if resolved == nil {
            return (nil, nil)
        }
        let sym = set.GetTypeSymbol(resolved)
        if sym == nil {
            return (nil, nil)
        }
        let clr = resolver.FindTypeForComparison(sym.Module.Identity.Name, sym.FullName)
        return if clr != nil { (sym, clr) } else { (nil, nil) }
    }
}

private class ConstraintProbeCandidate {
    internal init(label string, symbol TypeSymbol, clr Type) {
        Label = label
        Symbol = symbol
        Clr = clr
    }

    internal prop Label string
    internal prop Symbol TypeSymbol
    internal prop Clr Type
}

private class TypeOperationProbes {
    internal init(
        objectSymbol MetadataTypeSymbol,
        objectClr Type,
        valueTypeSymbol MetadataTypeSymbol,
        valueTypeClr Type,
        enumSymbol MetadataTypeSymbol,
        enumClr Type,
        delegateSymbol MetadataTypeSymbol,
        delegateClr Type,
        arraySymbol MetadataTypeSymbol,
        arrayClr Type,
        int32Clr Type,
        stringClr Type,
        nullableDefSym MetadataTypeSymbol?,
        nullableDefClr Type?,
        nullableIntClr Type?,
        iComparableSym MetadataTypeSymbol?,
        iComparableClr Type?,
        iEnumerableDefSym MetadataTypeSymbol?,
        iEnumerableDefClr Type?,
        iListDefSym MetadataTypeSymbol?,
        iListDefClr Type?,
        iComparerDefSym MetadataTypeSymbol?,
        iComparerDefClr Type?,
        listDefSym MetadataTypeSymbol?,
        listDefClr Type?,
        func2DefSym MetadataTypeSymbol?,
        func2DefClr Type?,
        uint32Clr Type?,
        dayOfWeekSym MetadataTypeSymbol?,
        dayOfWeekClr Type?,
        constraintCandidates List[ConstraintProbeCandidate]
    ) {
        ObjectSymbol = objectSymbol
        ObjectClr = objectClr
        ValueTypeSymbol = valueTypeSymbol
        ValueTypeClr = valueTypeClr
        EnumSymbol = enumSymbol
        EnumClr = enumClr
        DelegateSymbol = delegateSymbol
        DelegateClr = delegateClr
        ArraySymbol = arraySymbol
        ArrayClr = arrayClr
        Int32Clr = int32Clr
        StringClr = stringClr
        NullableDefSym = nullableDefSym
        NullableDefClr = nullableDefClr
        NullableIntClr = nullableIntClr
        IComparableSym = iComparableSym
        IComparableClr = iComparableClr
        IEnumerableDefSym = iEnumerableDefSym
        IEnumerableDefClr = iEnumerableDefClr
        IListDefSym = iListDefSym
        IListDefClr = iListDefClr
        IComparerDefSym = iComparerDefSym
        IComparerDefClr = iComparerDefClr
        ListDefSym = listDefSym
        ListDefClr = listDefClr
        Func2DefSym = func2DefSym
        Func2DefClr = func2DefClr
        UInt32Clr = uint32Clr
        DayOfWeekSym = dayOfWeekSym
        DayOfWeekClr = dayOfWeekClr
        ConstraintCandidates = constraintCandidates
    }

    internal prop ObjectSymbol MetadataTypeSymbol
    internal prop ObjectClr Type
    internal prop ValueTypeSymbol MetadataTypeSymbol
    internal prop ValueTypeClr Type
    internal prop EnumSymbol MetadataTypeSymbol
    internal prop EnumClr Type
    internal prop DelegateSymbol MetadataTypeSymbol
    internal prop DelegateClr Type
    internal prop ArraySymbol MetadataTypeSymbol
    internal prop ArrayClr Type
    internal prop Int32Clr Type
    internal prop StringClr Type
    internal prop NullableDefSym MetadataTypeSymbol?
    internal prop NullableDefClr Type?
    internal prop NullableIntClr Type?
    internal prop IComparableSym MetadataTypeSymbol?
    internal prop IComparableClr Type?
    internal prop IEnumerableDefSym MetadataTypeSymbol?
    internal prop IEnumerableDefClr Type?
    internal prop IListDefSym MetadataTypeSymbol?
    internal prop IListDefClr Type?
    internal prop IComparerDefSym MetadataTypeSymbol?
    internal prop IComparerDefClr Type?
    internal prop ListDefSym MetadataTypeSymbol?
    internal prop ListDefClr Type?
    internal prop Func2DefSym MetadataTypeSymbol?
    internal prop Func2DefClr Type?
    internal prop UInt32Clr Type?
    internal prop DayOfWeekSym MetadataTypeSymbol?
    internal prop DayOfWeekClr Type?
    internal prop ConstraintCandidates List[ConstraintProbeCandidate]
}
