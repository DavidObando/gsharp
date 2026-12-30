// <copyright file="MetadataOverrideAndPatternComparison.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Lowering.Async
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335

/// Differential compare-mode harness for handle-backed Q11 (override & interface slot identity),
/// Q23 (pattern shapes), and Q29 (override & interface completeness verification) against the
/// reflection (`MetadataLoadContext`) oracle (ADR-0209 section 10).
/// @remarks Runs only under `GSHARP_METADATA_MODEL=compare`; zero overhead in default `mlc` mode.
internal shared class MetadataOverrideAndPatternComparison {
    private const AllInstanceFlags BindingFlags = BindingFlags.DeclaredOnly |
        BindingFlags.Instance |
        BindingFlags.Public |
        BindingFlags.NonPublic

    /// Compares Q11, Q23, and Q29 answers between the handle model and the `MetadataLoadContext` oracle.
    internal func Compare(
        resolver ReferenceResolver,
        set ReferenceImageSet,
        result List[ModelDisagreement],
        skipHostFallback bool
    ) {
        if !skipHostFallback {
            CompareConstructedBclPatternShapes(resolver, set, result)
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
                if clrType == nil {
                    continue
                }
                let subject = module.Identity.Name + "!" + fullName
                CompareMethodImplRows(set, subject, symbol, clrType, result)
                if !symbol.IsInterface && symbol.IsBaseChainComplete {
                    CompareVirtualBaseSlots(set, subject, symbol, clrType, result)
                    CompareConcreteCompleteness(set, subject, symbol, result)
                }
                CompareTypePatternShapes(resolver, set, subject, symbol, clrType, result)
            }
        }
    }

    // -------------------------------------------------------------------------
    // Q11: MethodImpl rows & virtual base slot identity
    // -------------------------------------------------------------------------

    private func CompareMethodImplRows(
        set ReferenceImageSet,
        subject string,
        symbol MetadataTypeSymbol,
        clrType Type,
        result List[ModelDisagreement]
    ) {
        if !ClrSignatureMetadata.TryGetMethodImplRows(clrType, out var expectedRows, out var expectedUnresolved) ||
            expectedUnresolved {
            return
        }
        let actualRows = MetadataOverrideSlots.GetMethodImplRows(set, symbol, out var actualUnresolved)
        CompareResolvedMethodImplRows(subject, expectedRows, actualRows, actualUnresolved, result)
    }

    internal func CompareResolvedMethodImplRows(
        subject string,
        expectedRows ImmutableArray[ClrSignatureMetadata.ResolvedMethodImplRow],
        actualRows ImmutableArray[MetadataMethodImplRow],
        actualUnresolved bool,
        result List[ModelDisagreement]
    ) {
        let expectedText = FormatExpectedMethodImplRows(expectedRows)
        if actualUnresolved {
            result.Add(ModelDisagreement("Q11.method-impl", subject, expectedText, "<unresolved>"))
            return
        }
        let actualText = FormatActualMethodImplRows(actualRows)
        if expectedText != actualText {
            result.Add(ModelDisagreement("Q11.method-impl", subject, expectedText, actualText))
        }
    }

    private func CompareVirtualBaseSlots(
        set ReferenceImageSet,
        subject string,
        symbol MetadataTypeSymbol,
        clrType Type,
        result List[ModelDisagreement]
    ) {
        let declared = symbol.Methods
        if declared.IsEmpty {
            return
        }
        var clrMethods []MethodInfo
        try {
            clrMethods = ClrTypeUtilities.SafeGetMethods(clrType, AllInstanceFlags)
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            return
        }
        let byToken = Dictionary[int32, MethodInfo](clrMethods.Length)
        for m in clrMethods {
            byToken.TryAdd(m.MetadataToken, m)
        }
        for method in declared {
            let flags = method.Flags
            if (flags & MethodAttributes.Static) != 0 || (flags & MethodAttributes.Virtual) == 0 {
                continue
            }
            if method.Signature.ContainsMissing {
                continue
            }
            let token = MetadataTokens.GetToken(method.Handle)
            if !byToken.TryGetValue(token, out var clrMethod) {
                continue
            }
            var expectedBase MethodInfo
            try {
                expectedBase = ClrSignatureMetadata.GetBaseSlotDefinition(clrMethod)
            } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
                continue
            }
            let actualBase = MetadataOverrideSlots.GetVirtualBaseSlot(set, method)
            let expectedKey = MethodIdentity(expectedBase)
            let actualKey = MethodIdentity(actualBase)
            if expectedKey != actualKey {
                result.Add(
                    ModelDisagreement("Q11.virtual-base-slot", subject + "." + method.Name, expectedKey, actualKey)
                )
            }
        }
    }

    // -------------------------------------------------------------------------
    // Q29: Concrete type abstract-slot completeness & self-consistency
    // -------------------------------------------------------------------------

    private func CompareConcreteCompleteness(
        set ReferenceImageSet,
        subject string,
        symbol MetadataTypeSymbol,
        result List[ModelDisagreement]
    ) {
        if symbol.Kinds.IsAbstract || symbol.Kinds.IsInterface {
            return
        }
        // Skip concrete types whose hierarchy has unresolved MethodImpl rows or missing virtual signature dependencies.
        if !HasReadableVirtualHierarchy(set, symbol) {
            return
        }
        let abstractSlots = MetadataOverrideSlots.GetEffectiveAbstractSlots(set, symbol)
        if !abstractSlots.IsEmpty {
            let names = string.Join(",", abstractSlots.Select((s MetadataMethodInType) -> MethodIdentity(s.Method)))
            result.Add(ModelDisagreement("Q29.concrete-abstract-slots", subject, "none", names))
        }
    }

    private func HasReadableVirtualHierarchy(set ReferenceImageSet, symbol MetadataTypeSymbol) bool {
        let visited = HashSet[(MetadataModule, TypeDefinitionHandle)]()
        var current TypeSymbol? = symbol
        while current != nil {
            if current is MissingTypeSymbol {
                return false
            }
            var defSym MetadataTypeSymbol? = nil
            if current is MetadataTypeSymbol d {
                defSym = d
            } else if current is ConstructedMetadataTypeSymbol c {
                defSym = c.Definition
            } else {
                defSym = MetadataTypeSubstitution.TryGetMetadataDefinition(set, current)
            }
            if defSym == nil {
                current = MetadataTypeSubstitution.GetSubstitutedBaseType(set, current)
                continue
            }
            if !visited.Add((defSym.Module, defSym.Handle)) {
                break
            }
            if !defSym.IsBaseChainComplete {
                return false
            }
            let _ = MetadataOverrideSlots.GetMethodImplRows(set, current, out var hasUnresolved)
            if hasUnresolved {
                return false
            }
            for method in defSym.Methods {
                let flags = method.Flags
                if (flags & MethodAttributes.Static) == 0 &&
                    (flags & MethodAttributes.Virtual) != 0 &&
                    method.Signature.ContainsMissing {
                    return false
                }
            }
            current = MetadataTypeSubstitution.GetSubstitutedBaseType(set, current)
        }
        return true
    }

    // -------------------------------------------------------------------------
    // Q23: Pattern shapes (per-type and constructed BCL types)
    // -------------------------------------------------------------------------

    private func CompareTypePatternShapes(
        resolver ReferenceResolver,
        set ReferenceImageSet,
        subject string,
        symbol MetadataTypeSymbol,
        clrType Type,
        result List[ModelDisagreement]
    ) {
        // InterpolatedStringHandler attribute detection.
        let expectedIsHandler = InterpolatedStringHandlerInfo.IsHandlerType(clrType)
        let actualIsHandler = MetadataPatternShapes.IsInterpolatedStringHandlerType(set, symbol)
        if expectedIsHandler != actualIsHandler {
            result.Add(
                ModelDisagreement(
                    "Q23.interpolated-string-handler",
                    subject,
                    expectedIsHandler.ToString(),
                    actualIsHandler.ToString()
                )
            )
        }

        // Skip open generic definitions for concrete pattern probes (reflection GetMethod/MakeGenericType differs on open defs).
        if symbol.TypeParameters.Length > 0 || !symbol.IsBaseChainComplete || HasMissingDirectInterfaces(symbol) {
            return
        }

        CompareEnumerablePair(set, subject, symbol, clrType, result)
        CompareAsyncEnumerablePair(set, subject, symbol, clrType, result)
        CompareAwaitablePair(set, subject, symbol, clrType, result)
        CompareDisposablePair(set, subject, symbol, clrType, result)
        if HasAsyncMethodBuilderAttribute(symbol) {
            CompareAsyncMethodBuilderPair(resolver, set, subject, symbol, clrType, result)
        }
        CompareHandlerArgumentAttributes(symbol, clrType, subject, result)
    }

    private func CompareConstructedBclPatternShapes(
        resolver ReferenceResolver,
        set ReferenceImageSet,
        result List[ModelDisagreement]
    ) {
        var int32Clr Type? = nil
        var stringClr Type? = nil
        var voidClr Type? = nil
        if !resolver.TryResolveType("System.Int32", false, out int32Clr) ||
            !resolver.TryResolveType("System.String", false, out stringClr) ||
            !resolver.TryResolveType("System.Void", false, out voidClr) ||
            int32Clr == nil ||
            stringClr == nil ||
            voidClr == nil {
            return
        }

        // Async method builders for void, Task, Task<int>, ValueTask, ValueTask<int>, IAsyncEnumerable<int>.
        CompareAsyncMethodBuilderPair(resolver, set, "bcl:void", TypeSymbol.Void, voidClr, result)

        let nonGenericProbes []string = []string{
            "System.Threading.Tasks.Task",
            "System.Threading.Tasks.ValueTask",
            "System.Runtime.CompilerServices.DefaultInterpolatedStringHandler",
            "System.IO.StringReader"
        }
        for fullName in nonGenericProbes {
            if set.TryResolveName(fullName) is {} resolved &&
                set.GetTypeSymbol(resolved) is {} sym &&
                resolver.TryResolveType(fullName, false, out var clr) &&
                clr != nil {
                CompareEnumerablePair(set, "bcl:" + fullName, sym, clr, result)
                CompareAwaitablePair(set, "bcl:" + fullName, sym, clr, result)
                CompareAsyncMethodBuilderPair(resolver, set, "bcl:" + fullName, sym, clr, result)
            }
        }

        let singleArgProbes []string = []string{
            "System.Collections.Generic.List`1",
            "System.Span`1",
            "System.ReadOnlySpan`1",
            "System.Threading.Tasks.Task`1",
            "System.Threading.Tasks.ValueTask`1",
            "System.Collections.Generic.IAsyncEnumerable`1"
        }
        for fullName in singleArgProbes {
            if set.TryResolveName(fullName) is {} resolved &&
                set.GetTypeSymbol(resolved) is {} defSym &&
                MetadataTypeSubstitution.TryConstruct(
                    set,
                    defSym,
                    ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                    out var sym
                ) &&
                sym != nil &&
                resolver.TryResolveType(fullName, false, out var openClr) &&
                openClr != nil {
                try {
                    let closedClr = openClr.MakeGenericType([]Type{int32Clr})
                    let label = "bcl:" + fullName + "<int32>"
                    CompareEnumerablePair(set, label, sym, closedClr, result)
                    CompareAwaitablePair(set, label, sym, closedClr, result)
                    CompareAsyncMethodBuilderPair(resolver, set, label, sym, closedClr, result)
                    CompareAsyncEnumerablePair(set, label, sym, closedClr, result)
                } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) || ex is ArgumentException {
                    /* A type that reflection cannot construct supplies no closed pattern oracle. */
                }
            }
        }

        if set.TryResolveName("System.Collections.Generic.Dictionary`2") is {} dictResolved &&
            set.GetTypeSymbol(dictResolved) is {} dictDef &&
            MetadataTypeSubstitution.TryConstruct(
                set,
                dictDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String, TypeSymbol.Int32),
                out var dictSym
            ) &&
            dictSym != nil &&
            resolver.TryResolveType("System.Collections.Generic.Dictionary`2", false, out var openDictClr) &&
            openDictClr != nil {
            try {
                let closedDictClr = openDictClr.MakeGenericType([]Type{stringClr, int32Clr})
                CompareEnumerablePair(set, "bcl:Dictionary<string,int32>", dictSym, closedDictClr, result)
            } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) || ex is ArgumentException {
                /* A dictionary that reflection cannot construct supplies no closed pattern oracle. */
            }
        }
    }

    private func CompareEnumerablePair(
        set ReferenceImageSet,
        subject string,
        symbol TypeSymbol,
        clrType Type,
        result List[ModelDisagreement]
    ) {
        var expectedGetEnum MethodInfo? = nil
        var expectedAmbiguous = false
        try {
            expectedGetEnum = MemberLookup.ResolveGetEnumerator(clrType, out expectedAmbiguous)
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            return
        }
        let actualGetEnum = MetadataPatternShapes.ResolveGetEnumerator(set, symbol, out var actualAmbiguous, out _)
        let expectedKey = if expectedAmbiguous {
            "ambiguous"
        } else if expectedGetEnum != nil {
            MethodIdentity(expectedGetEnum)
        } else {
            "none"
        }
        let actualKey = if actualAmbiguous {
            "ambiguous"
        } else if actualGetEnum != nil {
            MethodIdentity(actualGetEnum.Method)
        } else {
            "none"
        }
        if expectedKey != actualKey {
            // Skip when the enumerator return type references an unresolved dependency in either model.
            if actualGetEnum != nil && actualGetEnum.Method.Signature.ContainsMissing {
                return
            }
            result.Add(ModelDisagreement("Q23.get-enumerator", subject, expectedKey, actualKey))
            return
        }
        if expectedGetEnum == nil || actualGetEnum == nil {
            return
        }
        if actualGetEnum.Method.Signature.ContainsMissing {
            return
        }
        var expectedHasCurrent = false
        var expectedCurrent MemberInfo? = nil
        try {
            expectedHasCurrent = MemberLookup.TryGetClrPatternEnumerableCurrentMember(clrType, out expectedCurrent)
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            return
        }
        let actualHasShape = MetadataPatternShapes.TryResolveEnumerableShape(set, symbol, out var actualShape)
        if expectedHasCurrent != actualHasShape {
            result.Add(
                ModelDisagreement(
                    "Q23.enumerable-shape",
                    subject,
                    expectedHasCurrent.ToString(),
                    actualHasShape.ToString()
                )
            )
        } else if expectedHasCurrent && actualHasShape && expectedCurrent != nil && actualShape != nil {
            let expectedCurrentKind = if expectedCurrent is PropertyInfo {
                "prop:" + expectedCurrent.Name
            } else {
                "field:" + expectedCurrent.Name
            }
            let actualCurrentKind = if actualShape.CurrentProperty is {} currentProp {
                "prop:" + currentProp.Name
            } else if actualShape.CurrentField is {} currentField {
                "field:" + currentField.Name
            } else {
                "none"
            }
            if expectedCurrentKind != actualCurrentKind {
                result.Add(ModelDisagreement("Q23.enumerable-current", subject, expectedCurrentKind, actualCurrentKind))
            }
        }
    }

    private func CompareAsyncEnumerablePair(
        set ReferenceImageSet,
        subject string,
        symbol TypeSymbol,
        clrType Type,
        result List[ModelDisagreement]
    ) {
        var expectedOk = false
        var expectedGetAsync MethodInfo? = nil
        var expectedMoveNext MethodInfo? = nil
        try {
            var asyncEnumerableIface Type? = nil
            if clrType.IsGenericType &&
                !clrType.IsGenericTypeDefinition &&
                clrType.GetGenericTypeDefinition().FullName == "System.Collections.Generic.IAsyncEnumerable`1" {
                asyncEnumerableIface = clrType
            } else {
                for iface in ClrTypeUtilities.SafeGetInterfaces(clrType) {
                    if iface.IsGenericType &&
                        !iface.IsGenericTypeDefinition &&
                        iface.GetGenericTypeDefinition().FullName == "System.Collections.Generic.IAsyncEnumerable`1" {
                        asyncEnumerableIface = iface
                        break
                    }
                }
            }
            if asyncEnumerableIface != nil {
                expectedGetAsync = asyncEnumerableIface.GetMethod("GetAsyncEnumerator")
                if expectedGetAsync != nil {
                    expectedMoveNext = expectedGetAsync.ReturnType.GetMethod("MoveNextAsync")
                    expectedOk = expectedMoveNext != nil && expectedGetAsync.ReturnType.GetProperty("Current") != nil
                }
            } else if MemberLookup.TryResolveClrPatternAsyncEnumerator(
                clrType,
                out expectedGetAsync,
                out expectedMoveNext,
                out _
            ) &&
                expectedMoveNext != nil {
                // Verify the complete awaitable MoveNextAsync -> bool shape without weakening handle-side validation.
                let moveNextAwaitable = AwaitableShape.Resolve(expectedMoveNext.ReturnType)
                expectedOk = moveNextAwaitable != nil && moveNextAwaitable.ResultType.FullName == "System.Boolean"
            }
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            return
        }
        let actualOk = MetadataPatternShapes.TryResolveAsyncEnumerableShape(set, symbol, out var actualShape)
        if expectedOk != actualOk {
            result.Add(ModelDisagreement("Q23.async-enumerable", subject, expectedOk.ToString(), actualOk.ToString()))
            return
        }
        if expectedOk && actualOk && expectedGetAsync != nil && expectedMoveNext != nil && actualShape != nil {
            let expectedSig = MethodIdentity(expectedGetAsync) + "|" + MethodIdentity(expectedMoveNext)
            let actualSig = MethodIdentity(actualShape.GetAsyncEnumerator.Method) +
                "|" +
                MethodIdentity(actualShape.MoveNextAsync.Method)
            if expectedSig != actualSig {
                result.Add(ModelDisagreement("Q23.async-enumerable-members", subject, expectedSig, actualSig))
            }
        }
    }

    private func CompareAwaitablePair(
        set ReferenceImageSet,
        subject string,
        symbol TypeSymbol,
        clrType Type,
        result List[ModelDisagreement]
    ) {
        var expected AwaitableShape? = nil
        try {
            expected = AwaitableShape.Resolve(clrType)
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            return
        }
        let actualOk = MetadataPatternShapes.TryResolveAwaitableShape(set, symbol, out var actual)
        let expectedOk = expected != nil
        if expectedOk != actualOk {
            result.Add(ModelDisagreement("Q23.awaitable", subject, expectedOk.ToString(), actualOk.ToString()))
            return
        }
        if expected != nil && actual != nil {
            let expectedDesc = MetadataTypeKeys.Of(expected.AwaiterType) +
                "|" +
                MetadataTypeKeys.Of(expected.ResultType) +
                "|" +
                expected.ImplementsCriticalNotifyCompletion.ToString()
            let actualDesc = MetadataTypeKeys.Of(actual.AwaiterType) +
                "|" +
                MetadataTypeKeys.Of(actual.ResultType) +
                "|" +
                actual.ImplementsCriticalNotifyCompletion.ToString()
            if expectedDesc != actualDesc {
                result.Add(ModelDisagreement("Q23.awaitable-shape", subject, expectedDesc, actualDesc))
            }
        }
    }

    private func CompareAsyncMethodBuilderPair(
        resolver ReferenceResolver,
        set ReferenceImageSet,
        subject string,
        symbol TypeSymbol,
        clrType Type,
        result List[ModelDisagreement]
    ) {
        var expected AsyncMethodBuilderInfo? = nil
        try {
            expected = AsyncMethodBuilderInfo.Resolve(clrType, resolver)
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) ||
            ex is ArgumentException ||
            ex is InvalidOperationException ||
            ex is BadImageFormatException ||
            ex is CustomAttributeFormatException {
            return
        }
        let expectedOk = expected != nil
        var actualOk = false
        var actual MetadataAsyncMethodBuilderShape? = nil
        try {
            actualOk = MetadataPatternShapes.TryResolveAsyncMethodBuilderShape(set, symbol, out actual)
        } catch (BadImageFormatException) {
            result.Add(ModelDisagreement("Q23.async-builder", subject, expectedOk.ToString(), "<unresolved>"))
            return
        }
        if expectedOk != actualOk {
            result.Add(ModelDisagreement("Q23.async-builder", subject, expectedOk.ToString(), actualOk.ToString()))
            return
        }
        if expected != nil && actual != nil {
            let expectedDesc = "${expected.Kind}|${MetadataTypeKeys.Of(expected.BuilderType)}|${MetadataTypeKeys.Of(expected.ResultType)}|${expected.IsValid}"
            let actualDesc = "${actual.Kind}|${MetadataTypeKeys.Of(actual.BuilderType)}|${MetadataTypeKeys.Of(actual.ResultType)}|${actual.IsValid}"
            if expectedDesc != actualDesc {
                result.Add(ModelDisagreement("Q23.async-builder-shape", subject, expectedDesc, actualDesc))
            }
        }
    }

    private func CompareDisposablePair(
        set ReferenceImageSet,
        subject string,
        symbol TypeSymbol,
        clrType Type,
        result List[ModelDisagreement]
    ) {
        var expectedSync = false
        var expectedAsync = false
        try {
            let ifaces = ClrTypeUtilities.SafeGetInterfaces(clrType)
            let isSyncIface = (clrType.IsInterface && clrType.FullName == "System.IDisposable") ||
                ifaces.Any((i Type) -> i.FullName == "System.IDisposable")
            if isSyncIface {
                expectedSync = true
            } else {
                let disposeMethod = MemberLookup.SafeGetMethodIncludingSelfAndInterfaces(
                    clrType,
                    "Dispose",
                    Type.EmptyTypes
                )
                expectedSync = disposeMethod != nil &&
                    !disposeMethod.IsGenericMethod &&
                    disposeMethod.ReturnType.IsSameAs(typeof(Void))
            }

            let isAsyncIface = (clrType.IsInterface && clrType.FullName == "System.IAsyncDisposable") ||
                ifaces.Any((i Type) -> i.FullName == "System.IAsyncDisposable")
            if isAsyncIface {
                expectedAsync = true
            } else {
                let disposeAsyncMethod = MemberLookup.SafeGetMethodIncludingSelfAndInterfaces(
                    clrType,
                    "DisposeAsync",
                    Type.EmptyTypes
                )
                expectedAsync = disposeAsyncMethod != nil &&
                    !disposeAsyncMethod.IsGenericMethod &&
                    disposeAsyncMethod.ReturnType.FullName == "System.Threading.Tasks.ValueTask"
            }
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            return
        }

        let actualSync = MetadataPatternShapes.TryResolveDisposableShape(set, symbol, out _)
        if expectedSync != actualSync {
            result.Add(ModelDisagreement("Q23.disposable", subject, expectedSync.ToString(), actualSync.ToString()))
        }
        let actualAsync = MetadataPatternShapes.TryResolveAsyncDisposableShape(set, symbol, out _)
        if expectedAsync != actualAsync {
            result.Add(
                ModelDisagreement("Q23.async-disposable", subject, expectedAsync.ToString(), actualAsync.ToString())
            )
        }
    }

    private func CompareHandlerArgumentAttributes(
        symbol MetadataTypeSymbol,
        clrType Type,
        subject string,
        result List[ModelDisagreement]
    ) {
        let reader = symbol.Module.Reader
        var hasAny = false
        for method in symbol.Methods {
            for param in method.Signature.Parameters {
                if !param.Handle.IsNil &&
                    MetadataAttributes.HasAttribute(
                        reader,
                        param.Handle,
                        MetadataAttributes.CompilerServicesNamespace,
                        "InterpolatedStringHandlerArgumentAttribute"
                    ) {
                    hasAny = true
                    break
                }
            }
            if hasAny {
                break
            }
        }
        if !hasAny {
            return
        }
        var clrMembers List[MethodBase]
        try {
            clrMembers = List[MethodBase]()
            clrMembers.AddRange(
                clrType.GetMethods(
                    BindingFlags.DeclaredOnly |
                        BindingFlags.Instance |
                        BindingFlags.Static |
                        BindingFlags.Public |
                        BindingFlags.NonPublic
                )
            )
            clrMembers.AddRange(
                clrType.GetConstructors(
                    BindingFlags.DeclaredOnly |
                        BindingFlags.Instance |
                        BindingFlags.Static |
                        BindingFlags.Public |
                        BindingFlags.NonPublic
                )
            )
        } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
            return
        }
        let byToken = Dictionary[int32, MethodBase](clrMembers.Count)
        for m in clrMembers {
            byToken.TryAdd(m.MetadataToken, m)
        }
        for method in symbol.Methods {
            if !byToken.TryGetValue(MetadataTokens.GetToken(method.Handle), out var clrMethod) {
                continue
            }
            var clrParams []ParameterInfo
            try {
                clrParams = clrMethod.GetParameters()
            } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) {
                continue
            }
            let symParams = method.Signature.Parameters
            if clrParams.Length != symParams.Length {
                continue
            }
            for var i = 0; i < symParams.Length; i++ {
                if symParams[i].Handle.IsNil {
                    continue
                }
                var expectedNames ImmutableArray[string?]
                try {
                    expectedNames = InterpolatedStringHandlerInfo.ReadForwardedNames(clrParams[i])
                } catch (ex Exception) when MetadataMemberComparison.IsLoadFailure(ex) ||
                    ex is BadImageFormatException ||
                    ex is CustomAttributeFormatException {
                    continue
                }
                let expectedText = string.Join(",", expectedNames.Select((n string?) -> n ?? "<null>"))
                var actualNames ImmutableArray[string?]
                try {
                    actualNames = MetadataPatternShapes.ReadInterpolatedStringHandlerArguments(
                        symbol.Module,
                        symParams[i].Handle
                    )
                } catch (BadImageFormatException) {
                    result.Add(
                        ModelDisagreement(
                            "Q23.handler-arguments",
                            subject + "." + method.Name + "#" + i.ToString(),
                            expectedText,
                            "<unresolved>"
                        )
                    )
                    continue
                }
                let actualText = string.Join(",", actualNames.Select((n string?) -> n ?? "<null>"))
                if expectedText != actualText {
                    result.Add(
                        ModelDisagreement(
                            "Q23.handler-arguments",
                            subject + "." + method.Name + "#" + i.ToString(),
                            expectedText,
                            actualText
                        )
                    )
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // Formatting helpers
    // -------------------------------------------------------------------------

    private func FormatExpectedMethodImplRows(rows ImmutableArray[ClrSignatureMetadata.ResolvedMethodImplRow]) string {
        if rows.IsDefaultOrEmpty {
            return ""
        }
        return string.Join(
            ";",
            rows.Select(
                (
                    r ClrSignatureMetadata.ResolvedMethodImplRow
                ) -> "${r.BodyModule.Assembly.GetName().Name ?? ""}!0x${r.BodyToken.ToString("X8")}->${MetadataTypeKeys.OfSignature(r.Target.DeclaringType)}::${MethodIdentity(r.Target)}"
            )
        )
    }

    private func FormatActualMethodImplRows(rows ImmutableArray[MetadataMethodImplRow]) string {
        if rows.IsDefaultOrEmpty {
            return ""
        }
        return string.Join(
            ";",
            rows.Select(
                (
                    r MetadataMethodImplRow
                ) -> "${r.Body.Owner.Module.Identity.Name}!0x${MetadataTokens.GetToken(r.Body.Handle).ToString("X8")}->${MetadataTypeKeys.Of(r.DeclarationOwner)}::${MethodIdentity(r.Declaration)}"
            )
        )
    }

    private func MethodIdentity(method MethodInfo) string {
        let asmName = method.Module.Assembly.GetName().Name ?? ""
        let token = method.MetadataToken
        return "${asmName}!0x${token.ToString("X8")}"
    }

    private func MethodIdentity(method MetadataMethodSymbol) string {
        let asmName = method.Owner.Module.Identity.Name
        let token = MetadataTokens.GetToken(method.Handle)
        return "${asmName}!0x${token.ToString("X8")}"
    }

    private func HasMissingDirectInterfaces(symbol MetadataTypeSymbol) bool {
        for iface in symbol.Interfaces {
            if MetadataTypeKeys.ContainsMissing(iface) {
                return true
            }
        }
        return false
    }

    private func HasAsyncMethodBuilderAttribute(symbol MetadataTypeSymbol) bool -> MetadataAttributes.HasAttribute(
        symbol.Module.Reader,
        symbol.Handle,
        MetadataAttributes.CompilerServicesNamespace,
        "AsyncMethodBuilderAttribute"
    )
}
