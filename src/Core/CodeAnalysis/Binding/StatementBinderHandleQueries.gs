// <copyright file="StatementBinderHandleQueries.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding.OverloadResolution
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections
import System.Collections.Generic
import System.Collections.Immutable
import System.Diagnostics.CodeAnalysis
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335

/// Model-agnostic type and member queries for (cref:StatementBinder) across handle-backed metadata symbols
/// and legacy reflection symbols (ADR-0209 PR 6e-iii).
internal shared class StatementBinderHandleQueries {
    private const ExceptionFullName string = "System.Exception"
    private const IDisposableFullName string = "System.IDisposable"
    private const IAsyncDisposableFullName string = "System.IAsyncDisposable"
    private const TaskFullName string = "System.Threading.Tasks.Task"
    private const ValueTaskFullName string = "System.Threading.Tasks.ValueTask"
    private const IEnumerableFullName string = "System.Collections.IEnumerable"
    private const GenericIEnumerableFullName string = "System.Collections.Generic.IEnumerable`1"
    private const GenericIEnumeratorFullName string = "System.Collections.Generic.IEnumerator`1"
    private const GenericIAsyncEnumerableFullName string = "System.Collections.Generic.IAsyncEnumerable`1"
    private const GenericIAsyncEnumeratorFullName string = "System.Collections.Generic.IAsyncEnumerator`1"
    private const GenericIDictionaryFullName string = "System.Collections.Generic.IDictionary`2"
    private const GenericIReadOnlyDictionaryFullName string = "System.Collections.Generic.IReadOnlyDictionary`2"
    private const GenericDictionaryFullName string = "System.Collections.Generic.Dictionary`2"
    private const GenericReadOnlySpanFullName string = "System.ReadOnlySpan`1"
    private const IndexFullName string = "System.Index"
    private const RangeFullName string = "System.Range"
    private const ArrayFullName string = "System.Array"
    private const StringFullName string = "System.String"
    private const DecimalFullName string = "System.Decimal"
    private const IntPtrFullName string = "System.IntPtr"
    private const UIntPtrFullName string = "System.UIntPtr"
    private const IsReadOnlyAttributeNamespace string = "System.Runtime.CompilerServices"
    private const IsReadOnlyAttributeName string = "IsReadOnlyAttribute"

    // -------------------------------------------------------------------------
    // Unwrapping & core identity helpers
    // -------------------------------------------------------------------------

    /// Unwraps custom modifiers, lazy annotations, and platform wrappers while keeping
    /// stated nullable wrappers intact so `Nullable<V>` remains distinct from `V`.
    internal func UnwrapModifiersAndPlatformKeepingStatedNullable(type TypeSymbol?) TypeSymbol? {
        var current = type
        while current != nil {
            if current is MetadataModifiedTypeSymbol modified {
                current = modified.Unmodified
                continue
            }
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                continue
            }
            if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                current = platformUnderlying
                continue
            }
            break
        }
        return current
    }

    /// Extracts the handle-backed (cref:MetadataTypeSymbol) definition, type arguments, and owning
    /// (cref:ReferenceImageSet) from [`type`](paramref).
    internal func TryGetMetadataDefinitionAndArgs(
        type TypeSymbol?,
        @NotNullWhen(true) out definition MetadataTypeSymbol?,
        out typeArguments ImmutableArray[TypeSymbol],
        @NotNullWhen(true) out imageSet ReferenceImageSet?
    ) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            definition = md
            typeArguments = ImmutableArray[TypeSymbol].Empty
            imageSet = md.Module.Set
            return true
        }
        if bare is ConstructedMetadataTypeSymbol constructed {
            definition = constructed.Definition
            typeArguments = constructed.TypeArguments
            imageSet = constructed.OwnerImageSet ?? constructed.Definition.Module.Set
            return true
        }
        definition = nil
        typeArguments = ImmutableArray[TypeSymbol].Empty
        imageSet = nil
        return false
    }

    private func TryGetMetadataDefinitionAndArgsIncludingValueNullable(
        type TypeSymbol?,
        @NotNullWhen(true) out definition MetadataTypeSymbol?,
        out typeArguments ImmutableArray[TypeSymbol],
        @NotNullWhen(true) out imageSet ReferenceImageSet?
    ) bool {
        if TryGetMetadataDefinitionAndArgs(type, out definition, out typeArguments, out imageSet) {
            return true
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare != nil && bare.TryGetStatedNullableUnderlying(out var underlying) &&
            MetadataTypeSymbolQueries.IsValueType(underlying) && MetadataTypeSymbolQueries.TryGetOwnerImageSet(
            underlying,
            out var set
        ) &&
            set.WellKnown.Get(SpecialType.Nullable) is {} known && set.GetTypeSymbol(known) is {} nullableDef {
            definition = nullableDef
            typeArguments = ImmutableArray.Create(underlying)
            imageSet = set
            return true
        }
        definition = nil
        typeArguments = ImmutableArray[TypeSymbol].Empty
        imageSet = nil
        return false
    }

    /// Tells whether [`type`](paramref) is directly backed by a handle-backed metadata symbol.
    internal func IsHandleBacked(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare.TryGetStatedNullableUnderlying(out var underlying) {
            return IsHandleBacked(underlying)
        }
        return bare is MetadataTypeSymbol or
            ConstructedMetadataTypeSymbol or
            MetadataArrayTypeSymbol or
            MetadataFunctionPointerTypeSymbol
    }

    /// Tells whether [`type`](paramref) or a source aggregate/interface/type-parameter's imported base,
    /// implemented CLR interfaces, CLR interface bases, or constraint bounds are handle-backed.
    internal func IsHandleBackedOrHasHandleBackedBase(type TypeSymbol?) bool ->
    IsHandleBackedOrHasHandleBackedBaseCore(type, visited: nil)

    private func IsHandleBackedOrHasHandleBackedBaseCore(type TypeSymbol?, visited HashSet[TypeParameterSymbol]?) bool {
        if IsHandleBacked(type) {
            return true
        }
        var bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare != nil && bare.TryGetStatedNullableUnderlying(out var underlying) {
            bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(underlying)
        }
        if bare is StructSymbol s {
            for level in s.GetHierarchy() {
                if level.ImportedBaseType is {} impBase && IsHandleBacked(impBase) {
                    return true
                }
                for clrIface in level.ImplementedClrInterfaces {
                    if IsHandleBacked(clrIface) {
                        return true
                    }
                }
                for userIface in level.Interfaces {
                    if UserInterfaceHasHandleBackedClrBase(userIface) {
                        return true
                    }
                }
            }
            return false
        }
        if bare is InterfaceSymbol iface {
            return UserInterfaceHasHandleBackedClrBase(iface)
        }
        if bare is TypeParameterSymbol tp {
            let seen = visited ?? HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance)
            if !seen.Add(tp) {
                return false
            }
            if tp.ClrInterfaceConstraint is {} clrIface && IsHandleBackedOrHasHandleBackedBaseCore(clrIface, seen) {
                return true
            }
            if tp.InterfaceConstraint is {} userIface && UserInterfaceHasHandleBackedClrBase(userIface) {
                return true
            }
            if tp.ClassConstraint is {} classBound && IsHandleBackedOrHasHandleBackedBaseCore(classBound, seen) {
                return true
            }
            if tp.TypeParameterBound is {} tpBound && IsHandleBackedOrHasHandleBackedBaseCore(tpBound, seen) {
                return true
            }
            if !tp.MetadataConstraintTypes.IsDefaultOrEmpty {
                for mc in tp.MetadataConstraintTypes {
                    if IsHandleBackedOrHasHandleBackedBaseCore(mc, seen) {
                        return true
                    }
                }
            }
        }
        return false
    }

    private func UserInterfaceHasHandleBackedClrBase(userIface InterfaceSymbol) bool {
        for baseIface in userIface.SelfAndAllBaseInterfaces() {
            baseIface.EnsureMembersResolved()
            for clrBase in baseIface.BaseClrInterfaces {
                if IsHandleBacked(clrBase) {
                    return true
                }
            }
        }
        return false
    }

    private const TasksExtensionsAssemblyName string = "System.Threading.Tasks.Extensions"
    private const AsyncInterfacesAssemblyName string = "Microsoft.Bcl.AsyncInterfaces"

    /// Tells whether [`definition`](paramref) is the core-library definition with exact [`fullName`](paramref).
    internal func IsCoreLibraryDefinition(definition MetadataTypeSymbol, fullName string) bool -> definition
        .Module
        .IsCoreLibrary &&
        string.Equals(definition.FullName, fullName, StringComparison.Ordinal)

    /// Tells whether [`definition`](paramref) denotes `System.Threading.Tasks.ValueTask` from the core library,
    /// signed downlevel `System.Threading.Tasks.Extensions`, or an authenticated framework/targeting-pack assembly.
    internal func IsValueTaskDefinition(definition MetadataTypeSymbol, references ReferenceResolver? = nil) bool ->
    definition.GenericParameters.IsEmpty &&
        IsAuthenticatedAsyncBackportDefinition(definition, ValueTaskFullName, TasksExtensionsAssemblyName, references)

    /// Tells whether [`definition`](paramref) denotes an authenticated async interface (`System.IAsyncDisposable`,
    /// `System.Collections.Generic.IAsyncEnumerable<T>`, or `System.Collections.Generic.IAsyncEnumerator<T>`) from
    /// the core library, signed `Microsoft.Bcl.AsyncInterfaces`, or an authenticated framework/targeting-pack assembly.
    internal func IsAuthenticatedAsyncInterfaceDefinition(
        definition MetadataTypeSymbol,
        fullName string,
        references ReferenceResolver? = nil
    ) bool -> IsAuthenticatedAsyncBackportDefinition(definition, fullName, AsyncInterfacesAssemblyName, references)

    private func IsAuthenticatedDisposableInterfaceDefinition(
        definition MetadataTypeSymbol,
        isAsync bool,
        references ReferenceResolver? = nil
    ) bool -> if isAsync {
        IsAuthenticatedAsyncInterfaceDefinition(definition, IAsyncDisposableFullName, references)
    } else {
        IsCoreLibraryDefinition(definition, IDisposableFullName)
    }

    private func IsAuthenticatedAsyncBackportDefinition(
        definition MetadataTypeSymbol,
        fullName string,
        allowedBackportAssemblyName string,
        references ReferenceResolver? = nil
    ) bool {
        if !string.Equals(definition.FullName, fullName, StringComparison.Ordinal) {
            return false
        }
        if definition.Module.IsCoreLibrary {
            return true
        }
        let id = definition.Module.Identity
        if IsAuthenticatedFrameworkOrBackportIdentity(id, allowedBackportAssemblyName) {
            return true
        }
        if references != nil &&
            HasTrustedFrameworkPublicKeyToken(id.PublicKeyToken.AsSpan()) &&
            references.TryResolveType(fullName, requireExternalVisibility: false, out var refType) && refType != nil {
            let refToken = refType.Assembly.GetName().GetPublicKeyToken()
            return refToken != nil &&
                HasTrustedFrameworkPublicKeyToken(refToken.AsSpan()) &&
                MetadataDefinitionMatchesReflection(definition, refType)
        }
        return false
    }

    private func IsAuthenticatedFrameworkOrBackportIdentity(
        identity AssemblyIdentity,
        allowedBackportAssemblyName string?
    ) bool {
        let token = identity.PublicKeyToken.AsSpan()
        if allowedBackportAssemblyName != nil && string.Equals(
            identity.Name,
            allowedBackportAssemblyName,
            StringComparison.OrdinalIgnoreCase
        ) &&
            MatchesPublicKeyToken(token, 0xcc, 0x7b, 0x13, 0xff, 0xcd, 0x2d, 0xdd, 0x51) {
            return true
        }
        return IsAuthenticatedFrameworkAssembly(identity.Name, token)
    }

    private func IsAuthenticatedFrameworkAssembly(name string?, token ReadOnlySpan[uint8]) bool {
        if string.IsNullOrEmpty(name) || token.Length != 8 {
            return false
        }
        return (
            string.Equals(name, "System.Private.CoreLib", StringComparison.OrdinalIgnoreCase) &&
                MatchesPublicKeyToken(token, 0x7c, 0xec, 0x85, 0xd7, 0xbe, 0xa7, 0x79, 0x8e)
        ) ||
            (
                (
                    string.Equals(name, "System.Runtime", StringComparison.OrdinalIgnoreCase) || string.Equals(
                        name,
                        "System.Threading.Tasks",
                        StringComparison.OrdinalIgnoreCase
                    )
                ) &&
                    MatchesPublicKeyToken(token, 0xb0, 0x3f, 0x5f, 0x7f, 0x11, 0xd5, 0x0a, 0x3a)
            ) ||
            (
                string.Equals(name, "netstandard", StringComparison.OrdinalIgnoreCase) &&
                    MatchesPublicKeyToken(token, 0xcc, 0x7b, 0x13, 0xff, 0xcd, 0x2d, 0xdd, 0x51)
            ) ||
            (
                string.Equals(name, "mscorlib", StringComparison.OrdinalIgnoreCase) &&
                    (
                        MatchesPublicKeyToken(token, 0xb7, 0x7a, 0x5c, 0x56, 0x19, 0x34, 0xe0, 0x89) ||
                            MatchesPublicKeyToken(token, 0x7c, 0xec, 0x85, 0xd7, 0xbe, 0xa7, 0x79, 0x8e)
                    )
            )
    }

    private func HasTrustedFrameworkPublicKeyToken(token ReadOnlySpan[uint8]) bool ->
    MatchesPublicKeyToken(token, 0x7c, 0xec, 0x85, 0xd7, 0xbe, 0xa7, 0x79, 0x8e) ||
        MatchesPublicKeyToken(token, 0xb0, 0x3f, 0x5f, 0x7f, 0x11, 0xd5, 0x0a, 0x3a) ||
        MatchesPublicKeyToken(token, 0xcc, 0x7b, 0x13, 0xff, 0xcd, 0x2d, 0xdd, 0x51) ||
        MatchesPublicKeyToken(token, 0xb7, 0x7a, 0x5c, 0x56, 0x19, 0x34, 0xe0, 0x89)

    private func MatchesPublicKeyToken(
        token ReadOnlySpan[uint8],
        b0 uint8,
        b1 uint8,
        b2 uint8,
        b3 uint8,
        b4 uint8,
        b5 uint8,
        b6 uint8,
        b7 uint8
    ) bool -> token.Length == 8 &&
        token[0] == b0 &&
        token[1] == b1 &&
        token[2] == b2 &&
        token[3] == b3 &&
        token[4] == b4 &&
        token[5] == b5 &&
        token[6] == b6 &&
        token[7] == b7

    private func TryReadModuleMvid(module MetadataModule) Guid {
        let reader = module.Reader
        let mvidHandle = reader.GetModuleDefinition().Mvid
        return if mvidHandle.IsNil {
            Guid.Empty
        } else {
            reader.GetGuid(mvidHandle)
        }
    }

    private func TryReadAssemblyMvid(assembly Assembly) Guid {
        try {
            return assembly.ManifestModule.ModuleVersionId
        } catch (Exception) {
            return Guid.Empty
        }
    }

    private func MetadataDefinitionMatchesReflection(definition MetadataTypeSymbol, clrType Type) bool {
        if !string.Equals(definition.FullName, clrType.FullName, StringComparison.Ordinal) {
            return false
        }
        let mdMvid = TryReadModuleMvid(definition.Module)
        let clrMvid = TryReadAssemblyMvid(clrType.Assembly)
        if mdMvid != Guid.Empty && clrMvid != Guid.Empty && mdMvid == clrMvid {
            return true
        }
        if definition.Module.IsCoreLibrary && MetadataTypeKeys.IsCoreLibrary(clrType.Assembly) {
            let clrToken = clrType.Assembly.GetName().GetPublicKeyToken()
            return clrToken != nil && HasTrustedFrameworkPublicKeyToken(clrToken.AsSpan())
        }
        return false
    }

    private func CreateImportContext(imageSet ReferenceImageSet, type TypeSymbol?) CompilationImportContext ->
    MetadataTypeSymbolQueries.GetOrCreateImportContext(imageSet, type)

    /// Compares two types for runtime identity across handle-backed and legacy models.
    /// Reference-nullability wrappers are stripped while value-type `Nullable<V>` is preserved.
    internal func AreSameImportedRuntimeType(left TypeSymbol?, right TypeSymbol?) bool {
        if left == nil || right == nil {
            return false
        }
        if object.ReferenceEquals(left, right) {
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(left, out var leftClr) &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(right, out var rightClr) {
            return ClrTypeUtilities.AreSame(leftClr, rightClr)
        }
        let leftBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(left)
        let rightBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(right)
        if leftBare == nil || rightBare == nil {
            return false
        }
        if object.ReferenceEquals(leftBare, rightBare) || object.Equals(leftBare, rightBare) {
            return true
        }
        if TryGetArrayShape(leftBare, out var leftElem, out var leftVec, out var leftRank) &&
            TryGetArrayShape(rightBare, out var rightElem, out var rightVec, out var rightRank) {
            return leftVec == rightVec && leftRank == rightRank && AreSameImportedRuntimeType(leftElem, rightElem)
        }
        if leftBare.TryGetStatedNullableUnderlying(out var leftInner) && rightBare.TryGetStatedNullableUnderlying(
            out var rightInner
        ) {
            return AreSameImportedRuntimeType(leftInner, rightInner)
        }
        let leftHasSet = MetadataTypeSymbolQueries.TryGetOwnerImageSet(leftBare, out var leftSet)
        let rightHasSet = MetadataTypeSymbolQueries.TryGetOwnerImageSet(rightBare, out var rightSet)
        if leftHasSet && rightHasSet {
            if object.ReferenceEquals(leftSet, rightSet) {
                let context = CreateImportContext(leftSet!!, leftBare)
                return MetadataAssignability.AreStructurallyEqual(leftSet!!, leftBare, rightBare, context)
            }
            if leftBare is MetadataTypeSymbol lDef && rightBare is MetadataTypeSymbol rDef {
                return MetadataTypeSymbolQueries.AreSameDefinition(lDef, rDef)
            }
            if leftBare is ConstructedMetadataTypeSymbol lCon &&
                rightBare is ConstructedMetadataTypeSymbol rCon &&
                lCon.TypeArguments.Length == rCon.TypeArguments.Length &&
                MetadataTypeSymbolQueries.AreSameDefinition(lCon.Definition, rCon.Definition) {
                for var i = 0; i < lCon.TypeArguments.Length; i++ {
                    if !AreSameImportedRuntimeType(lCon.TypeArguments[i], rCon.TypeArguments[i]) {
                        return false
                    }
                }
                return true
            }
            return false
        }
        let leftSpecial = MetadataTypeSubstitution.TryGetBuiltInSpecialType(leftBare)
        let rightSpecial = MetadataTypeSubstitution.TryGetBuiltInSpecialType(rightBare)
        if leftSpecial != SpecialType.None && leftSpecial == rightSpecial {
            return true
        }
        if leftHasSet && rightBare is ImportedTypeSymbol rightImp {
            return HandleBackedMatchesImportedTypeSymbol(leftBare, rightImp)
        }
        if rightHasSet && leftBare is ImportedTypeSymbol leftImp {
            return HandleBackedMatchesImportedTypeSymbol(rightBare, leftImp)
        }
        if leftHasSet && !rightHasSet && MetadataAssignability.AreStructurallyEqual(
            leftSet!!,
            leftBare,
            rightBare,
            CreateImportContext(leftSet!!, leftBare)
        ) {
            return true
        }
        if rightHasSet && !leftHasSet && MetadataAssignability.AreStructurallyEqual(
            rightSet!!,
            leftBare,
            rightBare,
            CreateImportContext(rightSet!!, rightBare)
        ) {
            return true
        }
        if leftHasSet && MetadataTypeSymbolQueries.TryGetLegacyClrType(rightBare, out var rhsLegacy) {
            return MetadataTypeMatchesReflection(leftBare, rhsLegacy)
        }
        if rightHasSet && MetadataTypeSymbolQueries.TryGetLegacyClrType(leftBare, out var lhsLegacy) {
            return MetadataTypeMatchesReflection(rightBare, lhsLegacy)
        }
        if leftBare is ImportedTypeSymbol lhsImp && AliasMatchesImportedTypeSymbol(rightBare, lhsImp) {
            return true
        }
        if rightBare is ImportedTypeSymbol rhsImp && AliasMatchesImportedTypeSymbol(leftBare, rhsImp) {
            return true
        }
        return false
    }

    /// Matches G# structural aliases containing source type arguments (where neither side has a legacy CLR
    /// `Type` or owning `ReferenceImageSet`) against a corresponding legacy `ImportedTypeSymbol` construction
    /// (`TupleTypeSymbol` <-> `ValueTuple<...>`, `FunctionTypeSymbol` <-> `Func<...>` / `Action<...>`).
    private func AliasMatchesImportedTypeSymbol(alias TypeSymbol, imported ImportedTypeSymbol) bool {
        let openDef = imported.OpenDefinition ?? if imported.Type.IsGenericType {
            imported.Type.GetGenericTypeDefinition()
        } else {
            default(Type?)
        }
        if openDef == nil || !MetadataTypeKeys.IsCoreLibrary(openDef.Assembly) {
            return false
        }
        let openName = openDef.FullName ?? ""
        if alias is TupleTypeSymbol {
            if !openName.StartsWith("System.ValueTuple`", StringComparison.Ordinal) {
                return false
            }
        } else if alias is FunctionTypeSymbol fnSym {
            let expectedPrefix = if object.ReferenceEquals(fnSym.ReturnType, TypeSymbol.Void) {
                "System.Action`"
            } else {
                "System.Func`"
            }
            if !openName.StartsWith(expectedPrefix, StringComparison.Ordinal) {
                return false
            }
        } else {
            return false
        }
        let aliasElems = ConversionMetadataHelpers.GetElementPositions(alias)
        let impElems = ConversionMetadataHelpers.GetElementPositions(imported)
        if aliasElems.IsDefaultOrEmpty || impElems.IsDefaultOrEmpty || aliasElems.Length != impElems.Length {
            return false
        }
        for var i = 0; i < aliasElems.Length; i++ {
            if !AreSameImportedRuntimeType(aliasElems[i], impElems[i]) {
                return false
            }
        }
        return true
    }

    private func HandleBackedMatchesImportedTypeSymbol(handleBacked TypeSymbol, imported ImportedTypeSymbol) bool {
        if handleBacked is ConstructedMetadataTypeSymbol constructed && !imported.TypeArguments.IsDefaultOrEmpty {
            let openClr = imported.OpenDefinition ?? if imported.Type.IsGenericType {
                imported.Type.GetGenericTypeDefinition()
            } else {
                default(Type?)
            }
            if openClr != nil &&
                constructed.TypeArguments.Length == imported.TypeArguments.Length &&
                MetadataDefinitionMatchesReflection(constructed.Definition, openClr) {
                for var i = 0; i < constructed.TypeArguments.Length; i++ {
                    if !AreSameImportedRuntimeType(constructed.TypeArguments[i], imported.TypeArguments[i]) {
                        return false
                    }
                }
                return true
            }
            return false
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(imported, out var impClr) &&
            MetadataTypeMatchesReflection(handleBacked, impClr)
    }

    /// Tells whether [`symbol`](paramref) represents the same runtime type as reflection [`clrType`](paramref).
    internal func MatchesReflectionType(symbol TypeSymbol?, clrType Type, references ReferenceResolver? = nil) bool {
        if symbol == nil {
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(symbol, out var symClr) {
            return ClrTypeUtilities.AreSame(clrType, symClr)
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(symbol)
        if bare == nil {
            return false
        }
        // Keep metadata identity mismatches authoritative for handle-backed metadata shapes so a failed
        // MVID/assembly check (e.g. AsmA::N.Item vs AsmB::N.Item) never falls through to name-only matching.
        if bare is MetadataTypeSymbol or
            ConstructedMetadataTypeSymbol or
            MetadataArrayTypeSymbol or
            MetadataFunctionPointerTypeSymbol {
            return MetadataTypeMatchesReflection(bare, clrType, references)
        }
        if MetadataTypeMatchesReflection(bare, clrType, references) {
            return true
        }
        if MetadataTypeSymbolQueries.TryGetReflectionType(bare, references, out var bridged) {
            return ClrTypeUtilities.AreSame(clrType, bridged)
        }
        return false
    }

    private func MetadataTypeMatchesReflection(
        type TypeSymbol,
        clrType Type,
        references ReferenceResolver? = nil
    ) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is MetadataTypeSymbol md {
            if !md.GenericParameters.IsEmpty {
                return clrType.IsGenericTypeDefinition &&
                    clrType.GetGenericArguments().Length == md.GenericParameters.Length &&
                    MetadataDefinitionMatchesReflection(md, clrType)
            }
            return !clrType.IsGenericType && MetadataDefinitionMatchesReflection(md, clrType)
        }
        if bare is ConstructedMetadataTypeSymbol constructed {
            if !clrType.IsGenericType || clrType.IsGenericTypeDefinition {
                return false
            }
            let openClr = clrType.GetGenericTypeDefinition()
            if !MetadataDefinitionMatchesReflection(constructed.Definition, openClr) {
                return false
            }
            let clrArgs = clrType.GetGenericArguments()
            if clrArgs.Length != constructed.TypeArguments.Length {
                return false
            }
            for var i = 0; i < clrArgs.Length; i++ {
                if !MatchesReflectionType(constructed.TypeArguments[i], clrArgs[i], references) {
                    return false
                }
            }
            return true
        }
        if bare is MetadataArrayTypeSymbol arr {
            return clrType.IsArray && clrType.GetArrayRank() == 1 &&
                arr.IsVector == clrType.IsSZArray &&
                clrType.GetElementType() is {} elemClr && MatchesReflectionType(arr.ElementType, elemClr, references)
        }
        let special = MetadataTypeSubstitution.TryGetBuiltInSpecialType(bare)
        if special != SpecialType.None && LayoutHostTypes.TryGetBuiltInHostType(special, out var builtIn) &&
            builtIn != nil {
            return ClrTypeUtilities.AreSame(clrType, builtIn)
        }
        return false
    }

    // -------------------------------------------------------------------------
    // StatementBinder.Blocks: throw, catch, select await, fixed, using, await for
    // -------------------------------------------------------------------------

    /// Tells whether [`sourceType`](paramref) is assignable to `System.Exception` for `throw`.
    /// Walks source class hierarchies into their imported base and enforces core-library `System.Exception`
    /// identity for handle-backed types so a fake external `System.Exception` is rejected.
    internal func IsAssignableToExceptionType(
        sourceType TypeSymbol?,
        exceptionType TypeSymbol,
        references ReferenceResolver?
    ) bool {
        if sourceType == nil {
            return false
        }
        var effective TypeSymbol? = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(sourceType)
        if effective == nil {
            return false
        }
        if effective.IsValueTypeNullable || effective.IsValueType {
            return false
        }
        if effective is StructSymbol throwStruct {
            var importedBase TypeSymbol? = nil
            for level in throwStruct.GetHierarchy() {
                if level.ImportedBaseType is {} found {
                    importedBase = found
                    break
                }
            }
            effective = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(importedBase)
            if effective == nil {
                return false
            }
        }
        if TryGetMetadataDefinitionAndArgs(effective, out var def, out _, out var imageSet) {
            if def.IsInterface || def.Kinds.IsValueType {
                return false
            }
            let context = CreateImportContext(imageSet, effective)
            let visited = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
            var current TypeSymbol? = effective
            while current != nil {
                let curBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(current)
                if curBare == nil || !visited.Add(curBare) {
                    break
                }
                if TryGetMetadataDefinitionAndArgs(curBare, out var curDef, out _, out _) {
                    if IsCoreLibraryDefinition(curDef, ExceptionFullName) {
                        return true
                    }
                    if MetadataTypeSymbolQueries.TryGetOwnerImageSet(curBare, out var curSet) {
                        current = MetadataTypeSubstitution.GetSubstitutedBaseType(curSet, curBare, context)
                        continue
                    }
                }
                current = curBare.BaseType
            }
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(effective, out var argClr) &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(exceptionType, out var exClr) {
            return ClrTypeUtilities.IsAssignableByName(exClr, argClr)
        }
        return false
    }

    /// Tells whether an earlier unfiltered `catch (handler)` already catches `thrown` (ADR-0177 D).
    internal func IsCaughtBy(thrown TypeSymbol, handler TypeSymbol, references ReferenceResolver? = nil) bool {
        let handlerBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(handler) ?? handler
        let visited = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        var current TypeSymbol? = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(thrown) ?? thrown
        while current != nil {
            let curBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(current) ?? current
            if !visited.Add(curBare) {
                break
            }
            if object.ReferenceEquals(curBare, handlerBare) {
                return true
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(curBare, out var curClr) &&
                MetadataTypeSymbolQueries.TryGetLegacyClrType(handlerBare, out var handlerClr) && curClr == handlerClr {
                return true
            }
            if AreSameImportedRuntimeType(curBare, handlerBare) {
                return true
            }
            if TryGetMetadataDefinitionAndArgs(curBare, out var curDef, out _, out var curSet) {
                if MetadataTypeSymbolQueries.TryGetLegacyClrType(handlerBare, out var handlerLegacy) &&
                    MetadataDefinitionMatchesReflection(curDef, handlerLegacy) &&
                    curBare is MetadataTypeSymbol {
                    return true
                }
                let context = CreateImportContext(curSet, curBare)
                current = MetadataTypeSubstitution.GetSubstitutedBaseType(curSet, curBare, context)
                continue
            }
            current = curBare.BaseType
        }
        return false
    }

    /// Tells whether [`type`](paramref) is non-generic `System.Threading.Tasks.Task`.
    internal func IsNonGenericTaskType(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            return md.GenericParameters.IsEmpty && IsCoreLibraryDefinition(md, TaskFullName)
        }
        if bare is ConstructedMetadataTypeSymbol {
            return false
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) && string.Equals(
            clr.FullName,
            TaskFullName,
            StringComparison.Ordinal
        )
    }

    /// Checks whether a declared `fixed` pointer's pointee matches the pinned buffer element type.
    /// Returns `false` when the declared pointee has no imported/built-in identity (source type),
    /// matching the legacy skip semantics.
    internal func TryMatchFixedPointerPointee(
        declaredPtr PointerTypeSymbol,
        elementType TypeSymbol,
        pinKind FixedPinKind,
        out matches bool
    ) bool {
        let declaredPointee = declaredPtr.PointeeType
        if !MetadataTypeSymbolQueries.IsImportedOrBuiltInType(declaredPointee) {
            matches = false
            return false
        }
        if !MetadataTypeSymbolQueries.IsImportedOrBuiltInType(elementType) {
            matches = false
            return true
        }
        matches = AreSameImportedRuntimeType(declaredPointee, elementType) ||
            (pinKind == FixedPinKind.String && IsUInt16Type(declaredPointee))
        return true
    }

    private func IsUInt16Type(type TypeSymbol?) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if object.ReferenceEquals(bare, TypeSymbol.UInt16) {
            return true
        }
        if bare is MetadataTypeSymbol md {
            return md.Module.Set.IsWellKnown(md.Module, md.Handle, SpecialType.UInt16)
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && clr.IsSameAs(typeof(uint16))
    }

    /// Resolves the symbolic element type of a span-like `fixed` pin source exposing a public instance
    /// parameterless `ref T GetPinnableReference()` (ADR-0125 / #1043 / #2838).
    internal func TryResolvePinnableElementType(
        sourceType TypeSymbol?,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool -> TryResolvePinnableElementType(sourceType, out elementType, out _, out _)

    internal func TryResolvePinnableElementType(
        sourceType TypeSymbol?,
        @NotNullWhen(true) out elementType TypeSymbol?,
        out clrMethod MethodInfo?,
        out metadataMethod MetadataMethodInType?
    ) bool {
        elementType = nil
        clrMethod = nil
        metadataMethod = nil
        if sourceType == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(sourceType)
        if bare == nil {
            return false
        }
        // Handle-backed path.
        if TryGetMetadataDefinitionAndArgs(bare, out _, out _, out var imageSet) {
            let context = CreateImportContext(imageSet, bare)
            let visited = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
            var matched MetadataMethodInType? = nil
            var current TypeSymbol? = bare
            while current != nil {
                let curBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(current)
                if curBare == nil || !visited.Add(curBare) ||
                    !TryGetMetadataDefinitionAndArgs(curBare, out var curDef, out _, out _) {
                    break
                }
                for method in curDef.GetMethods("GetPinnableReference") {
                    let flags = method.Flags
                    if (flags & MethodAttributes.Static) != 0 ||
                        (flags & MethodAttributes.MemberAccessMask) != MethodAttributes.Public {
                        continue
                    }
                    if method.Signature.Parameters.Length != 0 {
                        continue
                    }
                    if matched != nil {
                        return false
                    }
                    matched = MetadataMethodInType(curBare, method)
                }
                if matched != nil {
                    break
                }
                current = MetadataTypeSubstitution.GetSubstitutedBaseType(imageSet, curBare, context)
            }
            if matched == nil {
                return false
            }
            let sig = matched.GetSubstitutedSignature(imageSet, context: context)
            let returnType = MetadataModifiers.Strip(sig.ReturnType)
            if returnType is ByRefTypeSymbol byRef {
                elementType = MetadataModifiers.Strip(byRef.PointeeType)
                metadataMethod = matched
                return true
            }
            return false
        }
        // Legacy path.
        if !MetadataTypeSymbolQueries.TryGetLegacyClrType(sourceType, out var clrType) {
            return false
        }
        var found MethodInfo? = nil
        try {
            found = clrType.GetMethod(
                "GetPinnableReference",
                BindingFlags.Public | BindingFlags.Instance,
                binder: nil,
                types: Type.EmptyTypes,
                modifiers: nil
            )
        } catch (AmbiguousMatchException) {
            return false
        }
        if found == nil || !found.ReturnType.IsByRef {
            return false
        }
        let pinnableElementClr = found.ReturnType.GetElementType()
        if pinnableElementClr == nil {
            return false
        }
        if sourceType is ImportedTypeSymbol{OpenDefinition: not nil} imported &&
            !imported.TypeArguments.IsDefaultOrEmpty {
            var openMethod MethodInfo? = nil
            try {
                openMethod = imported.OpenDefinition!!.GetMethod(
                    "GetPinnableReference",
                    BindingFlags.Public | BindingFlags.Instance,
                    binder: nil,
                    types: Type.EmptyTypes,
                    modifiers: nil
                )
            } catch (AmbiguousMatchException) {
                openMethod = nil
            }
            if openMethod?.ReturnType.IsByRef == true && MemberLookup.GetClrOpenMethodReturnTypeSymbol(
                openMethod,
                imported.OpenDefinition,
                imported.TypeArguments
            ) is ByRefTypeSymbol pinned {
                elementType = pinned.PointeeType
                clrMethod = found
                return true
            }
        }
        if ClrNullability.GetReturnTypeSymbol(found) is ByRefTypeSymbol closedPinned {
            elementType = closedPinned.PointeeType.StripToBareShape()
            clrMethod = found
            return true
        }
        return false
    }

    /// Resolves the element type of a handle-backed `await for` stream, enforcing authenticated core-library or
    /// `Microsoft.Bcl.AsyncInterfaces` identity for `System.Collections.Generic.IAsyncEnumerable<T>` and preserving
    /// element nullability (#4321).
    internal func TryGetHandleBackedAsyncEnumerableElementType(
        streamType TypeSymbol?,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        elementType = nil
        if streamType == nil || !IsHandleBacked(streamType) {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(streamType)
        if !TryGetMetadataDefinitionAndArgs(bare, out var def, out var args, out var imageSet) {
            return false
        }
        let context = CreateImportContext(imageSet, bare)
        // 1. Direct or implemented authenticated IAsyncEnumerable<T>.
        if def.IsInterface &&
            IsAuthenticatedAsyncInterfaceDefinition(def, GenericIAsyncEnumerableFullName) &&
            args.Length == 1 {
            elementType = MetadataModifiers.Strip(args[0])
            return true
        }
        for iface in GetAnnotatedAllInterfaces(imageSet, bare!!, context) {
            if TryGetMetadataDefinitionAndArgs(iface, out var ifaceDef, out var ifaceArgs, out _) &&
                IsAuthenticatedAsyncInterfaceDefinition(ifaceDef, GenericIAsyncEnumerableFullName) &&
                ifaceArgs.Length == 1 {
                elementType = MetadataModifiers.Strip(ifaceArgs[0])
                return true
            }
        }
        // 2. Pattern-based async enumerable via MetadataPatternShapes + MetadataNullability.
        if MetadataPatternShapes.TryResolveAsyncEnumerableShape(imageSet, bare!!, out var shape, context) &&
            shape != nil {
            // Reject spoofed non-authenticated IAsyncEnumerable<T> whether matched via interface fallback
            // or directly when the stream's static type is the spoofed interface itself.
            if shape.AsyncEnumerableInterface != nil {
                if !TryGetMetadataDefinitionAndArgs(
                    shape.AsyncEnumerableInterface,
                    out var asyncIfaceDef,
                    out _,
                    out _
                ) ||
                    !IsAuthenticatedAsyncInterfaceDefinition(asyncIfaceDef, GenericIAsyncEnumerableFullName) {
                    return false
                }
            }
            if TryGetMetadataDefinitionAndArgs(
                shape.GetAsyncEnumerator.DeclaringType,
                out var asyncDeclDef,
                out _,
                out _
            ) &&
                asyncDeclDef.IsInterface &&
                string.Equals(asyncDeclDef.FullName, GenericIAsyncEnumerableFullName, StringComparison.Ordinal) &&
                !IsAuthenticatedAsyncInterfaceDefinition(asyncDeclDef, GenericIAsyncEnumerableFullName) {
                return false
            }
            elementType = ResolveCurrentMemberNullabilityAppliedType(
                imageSet,
                bare!!,
                shape.GetAsyncEnumerator,
                shape.CurrentProperty,
                shape.CurrentField,
                shape.CurrentDeclaringType,
                shape.ElementType,
                context
            )
            return true
        }
        return false
    }

    private func IsSpoofedFrameworkDisposableInterface(
        definition MetadataTypeSymbol,
        isAsync bool,
        references ReferenceResolver? = nil
    ) bool {
        if IsAuthenticatedDisposableInterfaceDefinition(definition, isAsync, references) {
            return false
        }
        let ifaceName = if isAsync {
            IAsyncDisposableFullName
        } else {
            IDisposableFullName
        }
        return string.Equals(definition.FullName, ifaceName, StringComparison.Ordinal)
    }

    private func TryFindDeclaredMetadataDisposeMethodOnType(
        imageSet ReferenceImageSet,
        declaringType TypeSymbol,
        definition MetadataTypeSymbol,
        methodName string,
        isAsync bool,
        references ReferenceResolver?,
        context CompilationImportContext,
        out foundAnyCandidate bool,
        out matched MetadataMethodInType?
    ) bool {
        foundAnyCandidate = false
        matched = nil
        for method in definition.GetMethods(methodName) {
            if (method.Flags & MethodAttributes.Static) == 0 &&
                (method.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public &&
                method.GenericParameters.Parameters.IsEmpty &&
                method.Signature.Parameters.Length == 0 {
                foundAnyCandidate = true
                let candidate = MetadataMethodInType(declaringType, method)
                let retType = MetadataModifiers.Strip(
                    candidate.GetSubstitutedSignature(imageSet, context: context).ReturnType
                )
                if isAsync {
                    if TryGetMetadataDefinitionAndArgs(retType, out var retDef, out _, out _) &&
                        IsValueTaskDefinition(retDef, references) {
                        matched = candidate
                        return true
                    }
                } else if MetadataTypeSymbolQueries.IsVoidType(retType) {
                    matched = candidate
                    return true
                }
            }
        }
        return false
    }

    private func TryGetSymbolicValueNullableUnderlying(
        type TypeSymbol,
        @NotNullWhen(true) out underlying TypeSymbol?
    ) bool {
        if type.TryGetValueNullableUnderlying(out underlying) && underlying != nil {
            return true
        }
        if TryGetMetadataDefinitionAndArgs(type, out var def, out var args, out var imageSet) &&
            args.Length == 1 &&
            imageSet.IsWellKnown(def.Module, def.Handle, SpecialType.Nullable) {
            underlying = MetadataModifiers.Strip(args[0])
            return true
        }
        underlying = nil
        return false
    }

    private func TypeImplementsCoreDisposableInterface(
        type TypeSymbol?,
        isAsync bool,
        references ReferenceResolver?,
        out authenticatedDef MetadataTypeSymbol?,
        visited HashSet[TypeParameterSymbol]? = nil
    ) bool {
        authenticatedDef = nil
        if type == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        let ifaceName = if isAsync {
            IAsyncDisposableFullName
        } else {
            IDisposableFullName
        }
        if bare is StructSymbol sourceStruct {
            for level in sourceStruct.GetHierarchy() {
                for clrIface in level.ImplementedClrInterfaces {
                    if TypeImplementsCoreDisposableInterface(
                        clrIface,
                        isAsync,
                        references,
                        out authenticatedDef,
                        visited
                    ) {
                        return true
                    }
                }
                for userIface in level.Interfaces {
                    if UserInterfaceImplementsCoreDisposableInterface(
                        userIface,
                        isAsync,
                        references,
                        out authenticatedDef,
                        visited
                    ) {
                        return true
                    }
                }
                if level.ImportedBaseType is {} impBase &&
                    TypeImplementsCoreDisposableInterface(impBase, isAsync, references, out authenticatedDef, visited) {
                    return true
                }
            }
            return false
        }
        if bare is InterfaceSymbol userIface {
            return UserInterfaceImplementsCoreDisposableInterface(
                userIface,
                isAsync,
                references,
                out authenticatedDef,
                visited
            )
        }
        if bare is TypeParameterSymbol tp {
            let seen = visited ?? HashSet[TypeParameterSymbol](ReferenceEqualityComparer.Instance)
            if !seen.Add(tp) {
                return false
            }
            if tp.ClrInterfaceConstraint is {} clrIface &&
                TypeImplementsCoreDisposableInterface(clrIface, isAsync, references, out authenticatedDef, seen) {
                return true
            }
            if tp.InterfaceConstraint is {} userIfaceConstraint &&
                UserInterfaceImplementsCoreDisposableInterface(
                    userIfaceConstraint,
                    isAsync,
                    references,
                    out authenticatedDef,
                    seen
                ) {
                return true
            }
            if tp.ClassConstraint is {} classConstraint &&
                TypeImplementsCoreDisposableInterface(
                    classConstraint,
                    isAsync,
                    references,
                    out authenticatedDef,
                    seen
                ) {
                return true
            }
            if tp.TypeParameterBound is {} tpBound &&
                TypeImplementsCoreDisposableInterface(tpBound, isAsync, references, out authenticatedDef, seen) {
                return true
            }
            if !tp.MetadataConstraintTypes.IsDefaultOrEmpty {
                for mc in tp.MetadataConstraintTypes {
                    if TypeImplementsCoreDisposableInterface(mc, isAsync, references, out authenticatedDef, seen) {
                        return true
                    }
                }
            }
            return false
        }
        if TryGetMetadataDefinitionAndArgs(bare, out var def, out _, out var imageSet) {
            if def.IsInterface && IsAuthenticatedDisposableInterfaceDefinition(def, isAsync, references) {
                authenticatedDef = def
                return true
            }
            let context = CreateImportContext(imageSet, bare)
            for iface in MetadataAssignability.GetAllInterfaces(imageSet, bare, context) {
                if TryGetMetadataDefinitionAndArgs(iface, out var ifaceDef, out _, out _) &&
                    IsAuthenticatedDisposableInterfaceDefinition(ifaceDef, isAsync, references) {
                    authenticatedDef = ifaceDef
                    return true
                }
            }
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) {
            let expectedClr = ResolveAuthenticatedInterfaceReflectionType(
                authenticatedDef: nil,
                ifaceName,
                allowedBackportAssemblyName: if isAsync {
                    AsyncInterfacesAssemblyName
                } else {
                    nil
                },
                fallback: if isAsync {
                    typeof(IAsyncDisposable)
                } else {
                    typeof(IDisposable)
                },
                references: references
            )
            return ClrLoadContext.Satisfies(clr, expectedClr)
        }
        return false
    }

    private func UserInterfaceImplementsCoreDisposableInterface(
        userIface InterfaceSymbol,
        isAsync bool,
        references ReferenceResolver?,
        out authenticatedDef MetadataTypeSymbol?,
        visited HashSet[TypeParameterSymbol]?
    ) bool {
        authenticatedDef = nil
        for baseIface in userIface.SelfAndAllBaseInterfaces() {
            baseIface.EnsureMembersResolved()
            for clrBase in baseIface.BaseClrInterfaces {
                if TypeImplementsCoreDisposableInterface(clrBase, isAsync, references, out authenticatedDef, visited) {
                    return true
                }
            }
        }
        return false
    }

    private func TryFindSourcePatternDisposeMethod(
        userType StructSymbol,
        isAsync bool,
        references ReferenceResolver?,
        @NotNullWhen(true) out method FunctionSymbol?,
        out observableReturnType TypeSymbol?,
        out needsDeferredReturnType bool
    ) bool {
        let methodName = if isAsync {
            "DisposeAsync"
        } else {
            "Dispose"
        }
        observableReturnType = nil
        needsDeferredReturnType = false
        for current in userType.GetHierarchy() {
            if current.Methods.IsDefaultOrEmpty {
                continue
            }
            for candidate in current.Methods {
                if candidate.HasExplicitInterfaceClause ||
                    candidate.Name != methodName ||
                    candidate.IsGeneric ||
                    candidate.Parameters.Length != 0 ||
                    candidate.Accessibility != Accessibility.Public {
                    continue
                }
                if isAsync {
                    if candidate.Type == nil {
                        needsDeferredReturnType = true
                        method = nil
                        return false
                    }
                    let obsRet = GetSourceDisposeAsyncObservableReturnType(candidate, references)
                    if !IsDisposeAsyncValueTaskReturnType(obsRet, references) {
                        continue
                    }
                    observableReturnType = obsRet
                } else {
                    if candidate.Type != TypeSymbol.Void && candidate.Type != nil {
                        continue
                    }
                    observableReturnType = TypeSymbol.Void
                }
                method = candidate
                return true
            }
        }
        method = nil
        return false
    }

    /// Computes the observable return type of a source `DisposeAsync()` method, mirroring
    /// `ConversionClassifier`'s `getMethodGroupObservableReturnType` so `async func DisposeAsync() ValueTask`
    /// (whose `FunctionSymbol.Type` stores the awaited `Void` result while `AsyncReturnsValueTask == true`)
    /// normalizes to `System.Threading.Tasks.ValueTask`.
    private func GetSourceDisposeAsyncObservableReturnType(
        candidate FunctionSymbol,
        references ReferenceResolver?
    ) TypeSymbol? {
        if candidate.Type == nil {
            return nil
        }
        if candidate.IsAsyncOrSuspending && !candidate.IsAsyncVoid {
            if candidate.AsyncReturnsValueTask && candidate.Type == TypeSymbol.Void {
                if references?.ImageSet is {} imageSet && imageSet.TryResolveName(ValueTaskFullName) is {} resolved &&
                    imageSet.GetTypeSymbol(resolved) is {} mdValueTask &&
                    IsValueTaskDefinition(mdValueTask, references) {
                    return mdValueTask
                }
                let vtClr = ResolveAuthenticatedInterfaceReflectionType(
                    authenticatedDef: nil,
                    ValueTaskFullName,
                    allowedBackportAssemblyName: TasksExtensionsAssemblyName,
                    fallback: typeof(System.Threading.Tasks.ValueTask),
                    references: references
                )
                return TypeSymbol.FromClrTypeWithoutNullability(vtClr, NullabilityFreeReason.TypeLiteral)
            }
            return nil
        }
        return candidate.Type
    }

    private func IsDisposeAsyncValueTaskReturnType(returnType TypeSymbol?, references ReferenceResolver?) bool {
        if returnType == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(returnType)
        if bare == nil {
            return false
        }
        if TryGetMetadataDefinitionAndArgs(bare, out var def, out _, out _) {
            return IsValueTaskDefinition(def, references)
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) && string.Equals(
            clr.FullName,
            ValueTaskFullName,
            StringComparison.Ordinal
        )
    }

    /// Resolves a handle-backed synchronous or asynchronous disposable shape with core-library /
    /// reference-set identity checks for `System.IDisposable`, `System.IAsyncDisposable`, and `ValueTask`.
    internal func TryResolveHandleBackedDisposableShape(
        type TypeSymbol?,
        isAsync bool,
        references ReferenceResolver?,
        @NotNullWhen(true) out shape MetadataDisposableShape?
    ) bool {
        shape = nil
        if type == nil || !IsHandleBackedOrHasHandleBackedBase(type) {
            return false
        }
        var resourceType = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if resourceType == nil {
            return false
        }
        if TryGetSymbolicValueNullableUnderlying(resourceType, out var nullableUnderlying) &&
            nullableUnderlying != nil {
            resourceType = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(nullableUnderlying)
        }
        if resourceType is StructSymbol s {
            // Check source-implemented handle-backed core-library IDisposable / IAsyncDisposable first,
            // before falling back to the nearest imported base.
            for level in s.GetHierarchy() {
                for clrIface in level.ImplementedClrInterfaces {
                    if TryResolveHandleBackedDisposableShape(clrIface, isAsync, references, out var ifaceShape) &&
                        ifaceShape != nil &&
                        !ifaceShape.IsPatternBased {
                        shape = MetadataDisposableShape(s, ifaceShape.DisposeMethod, isAsync, isPatternBased: false)
                        return true
                    }
                }
                for userIface in level.Interfaces {
                    for baseIface in userIface.SelfAndAllBaseInterfaces() {
                        baseIface.EnsureMembersResolved()
                        for clrBase in baseIface.BaseClrInterfaces {
                            if TryResolveHandleBackedDisposableShape(clrBase, isAsync, references, out var baseShape) &&
                                baseShape != nil &&
                                !baseShape.IsPatternBased {
                                shape = MetadataDisposableShape(
                                    s,
                                    baseShape.DisposeMethod,
                                    isAsync,
                                    isPatternBased: false
                                )
                                return true
                            }
                        }
                    }
                }
            }
            var nearestBase TypeSymbol? = nil
            for level in s.GetHierarchy() {
                if level.ImportedBaseType is {} impBase {
                    nearestBase = impBase
                    break
                }
            }
            resourceType = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(nearestBase)
        }
        if !TryGetMetadataDefinitionAndArgs(resourceType, out var def, out _, out var imageSet) {
            return false
        }
        let nonNullResource = Invariant.Required(
            resourceType,
            "a handle-backed disposable resource has a type",
            expression: "resourceType"
        )
        let context = CreateImportContext(imageSet, nonNullResource)
        let ifaceName = if isAsync {
            IAsyncDisposableFullName
        } else {
            IDisposableFullName
        }
        let methodName = if isAsync {
            "DisposeAsync"
        } else {
            "Dispose"
        }
        // 1. Authenticated IDisposable (core library) / IAsyncDisposable (core library or
        // Microsoft.Bcl.AsyncInterfaces) interface check, rejecting non-authenticated spoofs.
        var matchedCoreIface TypeSymbol? = nil
        if def.IsInterface && IsAuthenticatedDisposableInterfaceDefinition(def, isAsync, references) {
            matchedCoreIface = nonNullResource
        } else {
            for iface in MetadataAssignability.GetAllInterfaces(imageSet, nonNullResource, context) {
                if TryGetMetadataDefinitionAndArgs(iface, out var ifaceDef, out _, out _) &&
                    IsAuthenticatedDisposableInterfaceDefinition(ifaceDef, isAsync, references) {
                    matchedCoreIface = iface
                    break
                }
            }
        }
        if matchedCoreIface != nil &&
            TryGetMetadataDefinitionAndArgs(matchedCoreIface, out var coreIfaceDef, out _, out _) &&
            TryFindDeclaredMetadataDisposeMethodOnType(
                imageSet,
                matchedCoreIface,
                coreIfaceDef,
                methodName,
                isAsync,
                references,
                context,
                out _,
                out var coreMethod
            ) &&
            coreMethod != nil {
            shape = MetadataDisposableShape(nonNullResource, coreMethod, isAsync, isPatternBased: false)
            return true
        }
        // 2. Pattern-based disposal (ref struct / duck-typed Dispose() / DisposeAsync() returning ValueTask,
        // and ordinary imported interfaces including inherited/implemented interface methods). Reject spoofed
        // framework namesakes (non-authenticated System.IDisposable / System.IAsyncDisposable) and stop at the nearest
        // public parameterless declaration so an invalid derived method hides base/interface methods.
        if def.IsInterface {
            if IsSpoofedFrameworkDisposableInterface(def, isAsync, references) {
                return false
            }
            if TryFindDeclaredMetadataDisposeMethodOnType(
                imageSet,
                nonNullResource,
                def,
                methodName,
                isAsync,
                references,
                context,
                out var foundSelfIfaceCandidate,
                out var selfIfaceMethod
            ) &&
                selfIfaceMethod != nil {
                shape = MetadataDisposableShape(nonNullResource, selfIfaceMethod, isAsync, isPatternBased: true)
                return true
            }
            if foundSelfIfaceCandidate {
                return false
            }
            for baseIface in MetadataAssignability.GetAllInterfaces(imageSet, nonNullResource, context) {
                if TryGetMetadataDefinitionAndArgs(baseIface, out var baseIfaceDef, out _, out _) &&
                    !IsSpoofedFrameworkDisposableInterface(baseIfaceDef, isAsync, references) {
                    if TryFindDeclaredMetadataDisposeMethodOnType(
                        imageSet,
                        baseIface,
                        baseIfaceDef,
                        methodName,
                        isAsync,
                        references,
                        context,
                        out var foundBaseIfaceCandidate,
                        out var inheritedIfaceMethod
                    ) &&
                        inheritedIfaceMethod != nil {
                        shape = MetadataDisposableShape(
                            nonNullResource,
                            inheritedIfaceMethod,
                            isAsync,
                            isPatternBased: true
                        )
                        return true
                    }
                    if foundBaseIfaceCandidate {
                        return false
                    }
                }
            }
            return false
        }
        // 2a. Concrete class/struct hierarchy: stop at the nearest type declaring a public parameterless
        // Dispose / DisposeAsync method so an invalid derived declaration hides base and interface methods.
        let visitedHierarchy = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        var current TypeSymbol? = nonNullResource
        while current != nil {
            let curBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(current)
            if curBare == nil || !visitedHierarchy.Add(curBare) ||
                !TryGetMetadataDefinitionAndArgs(curBare, out var curDef, out _, out _) {
                break
            }
            if TryFindDeclaredMetadataDisposeMethodOnType(
                imageSet,
                curBare,
                curDef,
                methodName,
                isAsync,
                references,
                context,
                out var foundConcreteCandidate,
                out var patternMethod
            ) &&
                patternMethod != nil {
                shape = MetadataDisposableShape(nonNullResource, patternMethod, isAsync, isPatternBased: true)
                return true
            }
            if foundConcreteCandidate {
                return false
            }
            current = MetadataTypeSubstitution.GetSubstitutedBaseType(imageSet, curBare, context)
        }
        // 2b. Ordinary implemented interfaces fallback (for example `class C : IResource` with only an
        // explicit private `IResource.Dispose()` implementation), rejecting non-core framework spoofs.
        for implIface in MetadataAssignability.GetAllInterfaces(imageSet, nonNullResource, context) {
            if TryGetMetadataDefinitionAndArgs(implIface, out var implIfaceDef, out _, out _) &&
                !IsSpoofedFrameworkDisposableInterface(implIfaceDef, isAsync, references) {
                if TryFindDeclaredMetadataDisposeMethodOnType(
                    imageSet,
                    implIface,
                    implIfaceDef,
                    methodName,
                    isAsync,
                    references,
                    context,
                    out var foundImplIfaceCandidate,
                    out var implIfaceMethod
                ) &&
                    implIfaceMethod != nil {
                    shape = MetadataDisposableShape(nonNullResource, implIfaceMethod, isAsync, isPatternBased: true)
                    return true
                }
                if foundImplIfaceCandidate {
                    return false
                }
            }
        }
        return false
    }

    /// Builds a bound synchronous `Dispose()` call for a handle-backed `using` variable.
    /// Returns `true` when the variable's type was handle-backed (with `call == nil` if a diagnostic was reported).
    internal func TryBuildHandleBackedDisposeCall(
        variable VariableSymbol,
        location TextLocation,
        references ReferenceResolver?,
        diagnostics DiagnosticBag,
        out call BoundExpression?
    ) bool {
        call = nil
        let variableType = variable.Type
        if !IsHandleBackedOrHasHandleBackedBase(variableType) {
            return false
        }
        let (unwrappedType, receiver) = BuildUnwrappedDisposableReceiver(variable, variableType)
        // Preserve interface/constrained dispatch for source classes, source interfaces, and type parameters,
        // and preserve source pattern Dispose() before falling back to imported base.
        if unwrappedType is StructSymbol or InterfaceSymbol or TypeParameterSymbol {
            if TypeImplementsCoreDisposableInterface(
                unwrappedType,
                isAsync: false,
                references,
                out var authenticatedDispDef
            ) {
                let idisposableClr = ResolveAuthenticatedInterfaceReflectionType(
                    authenticatedDispDef,
                    IDisposableFullName,
                    allowedBackportAssemblyName: nil,
                    fallback: typeof(IDisposable),
                    references: references
                )
                if idisposableClr.GetMethod("Dispose", Type.EmptyTypes) is {} disposeMethod {
                    call = BuildInterfaceDisposeCallExpression(
                        receiver,
                        unwrappedType,
                        idisposableClr,
                        disposeMethod,
                        TypeSymbol.Void
                    )
                    return true
                }
            }
            if unwrappedType is StructSymbol sourceStruct &&
                TryFindSourcePatternDisposeMethod(
                    sourceStruct,
                    isAsync: false,
                    references,
                    out var sourceDispose,
                    out _,
                    out _
                ) &&
                sourceDispose != nil {
                call = BoundUserInstanceCallExpression(
                    nil,
                    receiver,
                    sourceDispose,
                    ImmutableArray[BoundExpression].Empty
                )
                return true
            }
        }
        if !TryResolveHandleBackedDisposableShape(unwrappedType, isAsync: false, references, out var shape) ||
            shape == nil {
            diagnostics.ReportTypeNotDisposable(location, variableType)
            return true
        }
        if !shape.IsPatternBased {
            let idisposableClr = ResolveAuthenticatedInterfaceReflectionType(
                shape.DisposeMethod.Method.Owner,
                IDisposableFullName,
                allowedBackportAssemblyName: nil,
                fallback: typeof(IDisposable),
                references: references
            )
            let disposeMethod = idisposableClr.GetMethod("Dispose", Type.EmptyTypes)
            if disposeMethod != nil {
                call = BuildInterfaceDisposeCallExpression(
                    receiver,
                    unwrappedType,
                    idisposableClr,
                    disposeMethod,
                    TypeSymbol.Void
                )
                return true
            }
        }
        if TryResolvePatternDisposeReflectionMethod(shape, references, out var patternMethod) && patternMethod != nil {
            let declaringType = shape.DisposeMethod.DeclaringType
            if patternMethod.DeclaringType is {IsInterface: true} patternIfaceClr {
                call = BuildInterfaceDisposeCallExpression(
                    receiver,
                    unwrappedType,
                    patternIfaceClr,
                    patternMethod,
                    TypeSymbol.Void,
                    symbolicInterfaceType: declaringType
                )
            } else {
                let patternReceiver = BuildConcretePatternDisposeReceiver(receiver, unwrappedType, declaringType)
                call = BoundImportedInstanceCallExpression(
                    nil,
                    patternReceiver,
                    patternMethod,
                    TypeSymbol.Void,
                    ImmutableArray[BoundExpression].Empty
                )
            }
            return true
        }
        diagnostics.ReportTypeNotDisposable(location, variableType)
        return true
    }

    /// Builds a bound `await receiver.DisposeAsync()` call for a handle-backed `await using` variable.
    /// Returns `true` when the variable's type was handle-backed (with `call == nil` if a diagnostic was reported).
    internal func TryBuildHandleBackedDisposeAsyncCall(
        variable VariableSymbol,
        location TextLocation,
        syntax SyntaxNode?,
        references ReferenceResolver?,
        diagnostics DiagnosticBag,
        out call BoundExpression?
    ) bool {
        call = nil
        let variableType = variable.Type
        if !IsHandleBackedOrHasHandleBackedBase(variableType) {
            return false
        }
        let awaitSyntax = syntax ?? variable.DeclaringSyntax
        let (unwrappedType, receiver) = BuildUnwrappedDisposableReceiver(variable, variableType)
        // Preserve interface/constrained dispatch for source classes, source interfaces, and type parameters,
        // and preserve source pattern DisposeAsync() before falling back to imported base.
        if unwrappedType is StructSymbol or InterfaceSymbol or TypeParameterSymbol {
            if TypeImplementsCoreDisposableInterface(
                unwrappedType,
                isAsync: true,
                references,
                out var authenticatedAsyncDispDef
            ) {
                let iasyncDisposableClr = ResolveAuthenticatedInterfaceReflectionType(
                    authenticatedAsyncDispDef,
                    IAsyncDisposableFullName,
                    allowedBackportAssemblyName: AsyncInterfacesAssemblyName,
                    fallback: typeof(IAsyncDisposable),
                    references: references
                )
                if iasyncDisposableClr.GetMethod("DisposeAsync", Type.EmptyTypes) is {} disposeAsyncMethod {
                    let valueTaskType = ClrNullability.GetReturnTypeSymbol(disposeAsyncMethod).StripToBareShape()
                    let innerCall = BuildInterfaceDisposeCallExpression(
                        receiver,
                        unwrappedType,
                        iasyncDisposableClr,
                        disposeAsyncMethod,
                        valueTaskType
                    )
                    call = BoundAwaitExpression(awaitSyntax, innerCall, TypeSymbol.Void)
                    return true
                }
            }
            if unwrappedType is StructSymbol sourceStruct {
                if TryFindSourcePatternDisposeMethod(
                    sourceStruct,
                    isAsync: true,
                    references,
                    out var sourceDisposeAsync,
                    out var observableReturnType,
                    out var needsDeferredReturnType
                ) &&
                    sourceDisposeAsync != nil {
                    let innerCall = BoundUserInstanceCallExpression(
                        nil,
                        receiver,
                        sourceDisposeAsync,
                        ImmutableArray[BoundExpression].Empty,
                        observableReturnType ?? sourceDisposeAsync.Type
                    )
                    call = BoundAwaitExpression(awaitSyntax, innerCall, TypeSymbol.Void)
                    return true
                }
                if needsDeferredReturnType {
                    return false
                }
            }
        }
        if !TryResolveHandleBackedDisposableShape(unwrappedType, isAsync: true, references, out var shape) ||
            shape == nil {
            diagnostics.ReportTypeNotAsyncDisposable(location, variableType)
            return true
        }
        if !shape.IsPatternBased {
            let iasyncDisposableClr = ResolveAuthenticatedInterfaceReflectionType(
                shape.DisposeMethod.Method.Owner,
                IAsyncDisposableFullName,
                allowedBackportAssemblyName: AsyncInterfacesAssemblyName,
                fallback: typeof(IAsyncDisposable),
                references: references
            )
            let disposeAsyncMethod = iasyncDisposableClr.GetMethod("DisposeAsync", Type.EmptyTypes)
            if disposeAsyncMethod != nil {
                let valueTaskType = ClrNullability.GetReturnTypeSymbol(disposeAsyncMethod).StripToBareShape()
                let innerCall = BuildInterfaceDisposeCallExpression(
                    receiver,
                    unwrappedType,
                    iasyncDisposableClr,
                    disposeAsyncMethod,
                    valueTaskType
                )
                call = BoundAwaitExpression(awaitSyntax, innerCall, TypeSymbol.Void)
                return true
            }
        }
        if TryResolvePatternDisposeReflectionMethod(shape, references, out var patternMethod) && patternMethod != nil {
            let valueTaskType = ClrNullability.GetReturnTypeSymbol(patternMethod).StripToBareShape()
            let declaringType = shape.DisposeMethod.DeclaringType
            let innerCall = if patternMethod.DeclaringType is {IsInterface: true} patternIfaceClr {
                BuildInterfaceDisposeCallExpression(
                    receiver,
                    unwrappedType,
                    patternIfaceClr,
                    patternMethod,
                    valueTaskType,
                    symbolicInterfaceType: declaringType
                )
            } else {
                let patternReceiver = BuildConcretePatternDisposeReceiver(receiver, unwrappedType, declaringType)
                cast[BoundExpression](
                    BoundImportedInstanceCallExpression(
                        nil,
                        patternReceiver,
                        patternMethod,
                        valueTaskType,
                        ImmutableArray[BoundExpression].Empty
                    )
                )
            }
            call = BoundAwaitExpression(awaitSyntax, innerCall, TypeSymbol.Void)
            return true
        }
        diagnostics.ReportTypeNotAsyncDisposable(location, variableType)
        return true
    }

    private func BuildUnwrappedDisposableReceiver(variable VariableSymbol, variableType TypeSymbol)(
        ResourceType TypeSymbol,
        Receiver BoundExpression
    ) {
        var resourceType = variableType.StripToBareShape()
        var receiver BoundExpression = BoundVariableExpression(nil, variable)
        if (
            resourceType.ReferenceNullability != ReferenceNullabilityKind.NotApplicable ||
                resourceType is TypeParameterSymbol
        ) &&
            !object.ReferenceEquals(resourceType, variableType) {
            receiver = BoundConversionExpression(nil, resourceType, receiver)
        }
        if TryGetSymbolicValueNullableUnderlying(resourceType, out var underlying) && underlying != nil {
            var nullableType = resourceType
            if !nullableType.IsStatedNullable {
                nullableType = NullableTypeSymbol.Get(underlying)
            }
            if !object.ReferenceEquals(receiver.Type, nullableType) {
                receiver = BoundConversionExpression(nil, nullableType, receiver)
            }
            let unwrapOp = Invariant.Required(
                BoundUnaryOperator.Bind(SyntaxKind.BangBangToken, nullableType),
                "Nullable<T> supports non-null unwrap",
                expression: "BoundUnaryOperator.Bind(SyntaxKind.BangBangToken, nullableType)"
            )
            receiver = BoundUnaryExpression(nil, unwrapOp, receiver)
            resourceType = underlying.StripReferenceNullability(deep: false)
        }
        return (resourceType, receiver)
    }

    private func BuildConcretePatternDisposeReceiver(
        receiver BoundExpression,
        resourceType TypeSymbol,
        declaringType TypeSymbol
    ) BoundExpression {
        if !MetadataTypeSymbolQueries.IsValueType(resourceType) &&
            declaringType is ConstructedMetadataTypeSymbol &&
            !AreSameImportedRuntimeType(resourceType, declaringType) &&
            (
                TypeSymbol.ContainsSameCompilationUserType(declaringType) || TypeSymbol.ContainsTypeParameter(
                    declaringType
                )
            ) {
            return BoundConversionExpression(nil, declaringType, receiver)
        }
        return receiver
    }

    private func BuildInterfaceDisposeCallExpression(
        receiver BoundExpression,
        resourceType TypeSymbol,
        interfaceClrType Type,
        interfaceMethod MethodInfo,
        returnType TypeSymbol,
        symbolicInterfaceType TypeSymbol? = nil
    ) BoundExpression {
        let ifaceSymbol = symbolicInterfaceType ?? TypeSymbol.FromClrTypeWithoutNullability(
            interfaceClrType,
            NullabilityFreeReason.EmitShape
        )
        if resourceType is TypeParameterSymbol tp {
            return BoundImportedInstanceCallExpression(
                nil,
                receiver,
                interfaceMethod,
                returnType,
                ImmutableArray[BoundExpression].Empty,
                constrainedReceiverTypeParameter: tp,
                constrainedInterfaceType: ifaceSymbol
            )
        }
        let isValueType = MetadataTypeSymbolQueries.IsValueType(resourceType)
        let callReceiver = if isValueType || AreSameImportedRuntimeType(resourceType, ifaceSymbol) {
            receiver
        } else {
            cast[BoundExpression](BoundConversionExpression(nil, ifaceSymbol, receiver))
        }
        return BoundImportedInstanceCallExpression(
            nil,
            callReceiver,
            interfaceMethod,
            returnType,
            ImmutableArray[BoundExpression].Empty,
            constrainedInterfaceType: if isValueType {
                ifaceSymbol
            } else {
                nil
            }
        )
    }

    /// Bridges an authenticated metadata framework/backport type definition to its exact reflection `Type` via
    /// `ReferenceResolver.TryResolveMetadataType`, never falling back to an unauthenticated name-only lookup that
    /// could select a third-party namesake DLL.
    private func ResolveAuthenticatedInterfaceReflectionType(
        authenticatedDef MetadataTypeSymbol?,
        fullName string,
        allowedBackportAssemblyName string?,
        fallback Type,
        references ReferenceResolver?
    ) Type {
        if authenticatedDef != nil && references != nil && references.TryResolveMetadataType(
            authenticatedDef,
            out var exactClr
        ) &&
            exactClr != nil {
            return exactClr
        }
        if references != nil && references.ImageSet is {} imageSet {
            for module in imageSet.Modules {
                if module.TryGetDefinition(fullName, out var handle) {
                    let candidate = module.GetTypeSymbol(handle)
                    let isAuthenticated = if allowedBackportAssemblyName != nil {
                        IsAuthenticatedAsyncBackportDefinition(
                            candidate,
                            fullName,
                            allowedBackportAssemblyName,
                            references
                        )
                    } else {
                        IsCoreLibraryDefinition(candidate, fullName)
                    }
                    if isAuthenticated && references.TryResolveMetadataType(candidate, out var bridged) &&
                        bridged != nil {
                        return bridged
                    }
                }
            }
        }
        if references != nil && references.TryResolveType(
            fullName,
            requireExternalVisibility: false,
            out var resolved
        ) &&
            resolved != nil {
            let asmName = resolved.Assembly.GetName()
            let token = asmName.GetPublicKeyToken()
            if token != nil &&
                (
                    IsAuthenticatedFrameworkAssembly(asmName.Name, token.AsSpan()) ||
                        (
                            allowedBackportAssemblyName != nil && string.Equals(
                                asmName.Name,
                                allowedBackportAssemblyName,
                                StringComparison.OrdinalIgnoreCase
                            ) &&
                                MatchesPublicKeyToken(token.AsSpan(), 0xcc, 0x7b, 0x13, 0xff, 0xcd, 0x2d, 0xdd, 0x51)
                        )
                ) {
                return resolved
            }
        }
        return fallback
    }

    private func TryResolvePatternDisposeReflectionMethod(
        shape MetadataDisposableShape,
        references ReferenceResolver?,
        @NotNullWhen(true) out method MethodInfo?
    ) bool {
        method = nil
        if !MetadataTypeSymbolQueries.TryGetReflectionType(
            shape.DisposeMethod.DeclaringType,
            references,
            out var declClr,
            allowSymbolicErasure: true
        ) {
            return false
        }
        method = MemberLookup.SafeGetMethodIncludingSelfAndInterfaces(
            declClr,
            shape.DisposeMethod.Method.Name,
            Type.EmptyTypes
        )
        return method != nil && !method.IsGenericMethod
    }

    // -------------------------------------------------------------------------
    // StatementBinder.Conditionals & shared delegate / IsNullOrEmpty queries
    // -------------------------------------------------------------------------

    /// Tells whether [`type`](paramref) is an imported delegate type (handle-backed or legacy).
    internal func IsImportedDelegateType(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        if TryGetMetadataDefinitionAndArgs(type, out var def, out _, out _) {
            return def.Kinds.IsDelegate
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) && ClrTypeUtilities.IsDelegateType(clr)
    }

    /// Tells whether [`receiverType`](paramref) is a valid `IsNullOrEmpty` receiver (non-generic-param `string`,
    /// array, or type implementing core-library `System.Collections.IEnumerable`).
    internal func IsNullOrEmptyImportedReceiverType(receiverType TypeSymbol) bool {
        let unwrapped = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(receiverType)
        if unwrapped is MetadataArrayTypeSymbol or ArrayTypeSymbol or RectangularArrayTypeSymbol or SliceTypeSymbol {
            return true
        }
        if TryGetMetadataDefinitionAndArgs(receiverType, out var def, out _, out var imageSet) {
            if IsCoreLibraryDefinition(def, StringFullName) || IsCoreLibraryDefinition(def, IEnumerableFullName) {
                return true
            }
            let bare = unwrapped!!
            let context = CreateImportContext(imageSet, bare)
            for iface in MetadataAssignability.GetAllInterfaces(imageSet, bare, context) {
                if TryGetMetadataDefinitionAndArgs(iface, out var ifaceDef, out _, out _) &&
                    IsCoreLibraryDefinition(ifaceDef, IEnumerableFullName) {
                    return true
                }
            }
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(receiverType, out var clr) {
            return !clr.IsGenericParameter &&
                (ClrTypeUtilities.AreSame(clr, typeof(string)) || ClrLoadContext.Satisfies(clr, typeof(IEnumerable)))
        }
        return false
    }

    // -------------------------------------------------------------------------
    // StatementBinder.Jumps: numeric primitives, ByRefLike ToString, value types
    // -------------------------------------------------------------------------

    /// Extracts the core-library numeric primitive CLR full name (excluding `System.Decimal`), when applicable.
    internal func TryGetCoreNumericPrimitiveFullName(type TypeSymbol?, @NotNullWhen(true) out fullName string?) bool {
        fullName = nil
        if type == nil {
            return false
        }
        if TryGetMetadataDefinitionAndArgs(type, out var def, out _, out _) {
            if !def.Module.IsCoreLibrary || string.Equals(def.FullName, DecimalFullName, StringComparison.Ordinal) {
                return false
            }
            if NumericWideningLattice.IsNumericPrimitive(def.FullName) {
                fullName = def.FullName
                return true
            }
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) && clr.FullName is {} name {
            if !string.Equals(name, DecimalFullName, StringComparison.Ordinal) &&
                NumericWideningLattice.IsNumericPrimitive(name) {
                fullName = name
                return true
            }
        }
        return false
    }

    /// Resolves parameterless `ToString()` on a `ref struct` type for interpolated-string escape analysis.
    /// When [`type`](paramref) is a pure handle-backed type without a reflection bridge, reports
    /// [`isHandleBackedOnly`](paramref) and [`isHandleBackedReadOnly`](paramref) directly from metadata.
    internal func TryFindByRefLikeParameterlessToString(
        type TypeSymbol?,
        references ReferenceResolver?,
        out method MethodInfo?,
        out isHandleBackedOnly bool,
        out isHandleBackedReadOnly bool
    ) bool {
        method = nil
        isHandleBackedOnly = false
        isHandleBackedReadOnly = false
        if type == nil {
            return false
        }
        if MetadataTypeSymbolQueries.FindParameterlessToString(type, references) is {} found {
            method = found
            return true
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if TryGetMetadataDefinitionAndArgs(bare, out _, out _, out var imageSet) {
            let context = CreateImportContext(imageSet, bare)
            let visited = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
            var current TypeSymbol? = bare
            while current != nil {
                let curBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(current)
                if curBare == nil || !visited.Add(curBare) ||
                    !TryGetMetadataDefinitionAndArgs(curBare, out var curDef, out _, out _) {
                    break
                }
                for candidate in curDef.GetMethods("ToString") {
                    if (candidate.Flags & MethodAttributes.Static) == 0 &&
                        (candidate.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public &&
                        candidate.GenericParameters.Parameters.IsEmpty &&
                        candidate.Signature.Parameters.Length == 0 {
                        isHandleBackedOnly = true
                        isHandleBackedReadOnly = HasMetadataIsReadOnlyAttribute(curDef.Module, candidate.Handle) ||
                            HasMetadataIsReadOnlyAttribute(curDef.Module, curDef.Handle)
                        return true
                    }
                }
                current = MetadataTypeSubstitution.GetSubstitutedBaseType(imageSet, curBare, context)
            }
        }
        return false
    }

    private func HasMetadataIsReadOnlyAttribute(
        module MetadataModule,
        target EntityHandle
    ) bool -> MetadataAttributes.HasAttribute(
            module.Reader,
            target,
            IsReadOnlyAttributeNamespace,
            IsReadOnlyAttributeName
        )

    /// Tells whether [`type`](paramref) is an imported or built-in value type (handle-backed or legacy).
    internal func IsImportedOrBuiltInValueType(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        if IsHandleBacked(type) {
            return MetadataTypeSymbolQueries.IsValueType(type)
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) && clr.IsValueType
    }

    // -------------------------------------------------------------------------
    // StatementBinder.Loops: foreach, iterator yield element, lock
    // -------------------------------------------------------------------------

    /// Tells whether `GetEnumerator()` lookup on [`collectionType`](paramref) is ambiguous.
    internal func IsGetEnumeratorAmbiguous(collectionType TypeSymbol?) bool {
        if collectionType == nil {
            return false
        }
        if IsHandleBacked(collectionType) {
            let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(collectionType)
            if bare != nil && MetadataTypeSymbolQueries.TryGetOwnerImageSet(bare, out var imageSet) {
                let context = CreateImportContext(imageSet, bare)
                let _ = MetadataPatternShapes.ResolveGetEnumerator(imageSet, bare, out var isAmbiguous, out _, context)
                return isAmbiguous
            }
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(collectionType, out var clr) {
            MemberLookup.ResolveGetEnumerator(clr, out var ambiguous)
            return ambiguous
        }
        return false
    }

    /// Resolves synchronous `for ... in` iteration kind, key type, and value type for a handle-backed
    /// collection symbol (`MetadataArrayTypeSymbol`, `MetadataTypeSymbol`, `ConstructedMetadataTypeSymbol`),
    /// enforcing core-library interface identity and preserving `#4321` element nullability.
    internal func TryResolveHandleBackedForRangeShape(
        collectionType TypeSymbol?,
        out iterationKind ForRangeKind,
        @NotNullWhen(true) out keyType TypeSymbol?,
        @NotNullWhen(true) out valueType TypeSymbol?
    ) bool {
        iterationKind = ForRangeKind.Indexed
        keyType = nil
        valueType = nil
        if collectionType == nil || !IsHandleBacked(collectionType) {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(collectionType)
        if bare == nil {
            return false
        }
        // 1. Handle-backed CLR 1-D array (`T[]` vector vs `T[*]` non-vector).
        if bare is MetadataArrayTypeSymbol mdArray {
            iterationKind = if mdArray.IsVector {
                ForRangeKind.Indexed
            } else {
                ForRangeKind.PatternEnumerator
            }
            keyType = TypeSymbol.Int32
            valueType = MetadataModifiers.Strip(mdArray.ElementType)
            return true
        }
        if !TryGetMetadataDefinitionAndArgs(bare, out var def, out var args, out var imageSet) {
            return false
        }
        let context = CreateImportContext(imageSet, bare)

        // 2. Core-library dictionary (`IDictionary<K, V>`, `IReadOnlyDictionary<K, V>`, `Dictionary<K, V>`).
        if TryGetCoreDictionaryTypes(imageSet, bare, def, args, context, out var dictKey, out var dictVal) {
            iterationKind = ForRangeKind.Dictionary
            keyType = MetadataModifiers.Strip(dictKey)
            valueType = MetadataModifiers.Strip(dictVal)
            return true
        }

        // 3. Core-library `IEnumerable<T>` or non-generic `IEnumerable`.
        if TryGetCoreEnumerableElementType(imageSet, bare, def, args, context, out var enumElem) {
            iterationKind = ForRangeKind.Enumerable
            keyType = TypeSymbol.Int32
            valueType = MetadataModifiers.Strip(enumElem)
            return true
        }

        // 4. Pattern-based enumerable (`GetEnumerator` -> `MoveNext`/`Current`) with MetadataNullability.
        if MetadataPatternShapes.TryResolveEnumerableShape(imageSet, bare, out var shape, context) && shape != nil {
            if TryGetMetadataDefinitionAndArgs(shape.GetEnumerator.DeclaringType, out var declDef, out _, out _) &&
                declDef.IsInterface &&
                IsSpoofedFrameworkEnumerableInterface(declDef) {
                return false
            }
            iterationKind = ForRangeKind.PatternEnumerator
            keyType = TypeSymbol.Int32
            valueType = ResolveCurrentMemberNullabilityAppliedType(
                imageSet,
                bare,
                shape.GetEnumerator,
                shape.CurrentProperty,
                shape.CurrentField,
                shape.CurrentDeclaringType,
                shape.ElementType,
                context
            )
            return true
        }
        return false
    }

    private func IsSpoofedFrameworkEnumerableInterface(definition MetadataTypeSymbol) bool ->
    !definition.Module.IsCoreLibrary &&
        (
            string.Equals(definition.FullName, GenericIEnumerableFullName, StringComparison.Ordinal) || string.Equals(
                definition.FullName,
                IEnumerableFullName,
                StringComparison.Ordinal
            )
        )

    private func TryGetCoreDictionaryTypes(
        imageSet ReferenceImageSet,
        type TypeSymbol,
        def MetadataTypeSymbol,
        args ImmutableArray[TypeSymbol],
        context CompilationImportContext,
        @NotNullWhen(true) out keyType TypeSymbol?,
        @NotNullWhen(true) out valueType TypeSymbol?
    ) bool {
        if args.Length == 2 &&
            (
                IsCoreLibraryDefinition(def, GenericDictionaryFullName) ||
                    IsCoreLibraryDefinition(def, GenericIDictionaryFullName) ||
                    IsCoreLibraryDefinition(def, GenericIReadOnlyDictionaryFullName)
            ) {
            keyType = args[0]
            valueType = args[1]
            return true
        }
        var readOnlyKey TypeSymbol? = nil
        var readOnlyVal TypeSymbol? = nil
        for iface in GetAnnotatedAllInterfaces(imageSet, type, context) {
            if TryGetMetadataDefinitionAndArgs(iface, out var ifaceDef, out var ifaceArgs, out _) &&
                ifaceArgs.Length == 2 {
                if IsCoreLibraryDefinition(ifaceDef, GenericIDictionaryFullName) {
                    keyType = ifaceArgs[0]
                    valueType = ifaceArgs[1]
                    return true
                }
                if readOnlyKey == nil && IsCoreLibraryDefinition(ifaceDef, GenericIReadOnlyDictionaryFullName) {
                    readOnlyKey = ifaceArgs[0]
                    readOnlyVal = ifaceArgs[1]
                }
            }
        }
        if readOnlyKey != nil && readOnlyVal != nil {
            keyType = readOnlyKey
            valueType = readOnlyVal
            return true
        }
        keyType = nil
        valueType = nil
        return false
    }

    private func TryGetCoreEnumerableElementType(
        imageSet ReferenceImageSet,
        type TypeSymbol,
        def MetadataTypeSymbol,
        args ImmutableArray[TypeSymbol],
        context CompilationImportContext,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        if def.IsInterface && IsCoreLibraryDefinition(def, GenericIEnumerableFullName) && args.Length == 1 {
            elementType = args[0]
            return true
        }
        var hasNonGeneric = def.IsInterface && IsCoreLibraryDefinition(def, IEnumerableFullName)
        for iface in GetAnnotatedAllInterfaces(imageSet, type, context) {
            if TryGetMetadataDefinitionAndArgs(iface, out var ifaceDef, out var ifaceArgs, out _) {
                if IsCoreLibraryDefinition(ifaceDef, GenericIEnumerableFullName) && ifaceArgs.Length == 1 {
                    elementType = ifaceArgs[0]
                    return true
                }
                if IsCoreLibraryDefinition(ifaceDef, IEnumerableFullName) {
                    hasNonGeneric = true
                }
            }
        }
        if hasNonGeneric {
            elementType = TypeSymbol.Object
            return true
        }
        elementType = nil
        return false
    }

    /// Resolves the nullability-applied element type of a pattern `Current` property/field by first projecting
    /// the selected `GetEnumerator`/`GetAsyncEnumerator` return type through `MetadataNullability` (using the
    /// annotation-aware declaring arguments on [`collectionType`](paramref)) and then projecting the resulting
    /// annotated enumerator onto `Current`'s declaring owner (preserving return-position nullability such as
    /// `Enumerator<string?> GetEnumerator()`).
    private func ResolveCurrentMemberNullabilityAppliedType(
        imageSet ReferenceImageSet,
        collectionType TypeSymbol,
        getEnumerator MetadataMethodInType,
        currentProp MetadataPropertySymbol?,
        currentField MetadataFieldSymbol?,
        currentDeclaringType TypeSymbol,
        fallbackElementType TypeSymbol,
        context CompilationImportContext
    ) TypeSymbol {
        let getEnumOwner = getEnumerator.Method.Owner
        var getEnumDeclArgs = if MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(
            getEnumerator.DeclaringType
        ) is ConstructedMetadataTypeSymbol rawGetEnumCon {
            rawGetEnumCon.TypeArguments
        } else {
            ImmutableArray[TypeSymbol].Empty
        }
        let collectionCandidates = if getEnumOwner.IsInterface {
            GetAnnotatedAllInterfaces(imageSet, collectionType, context)
        } else {
            GetAnnotatedBaseTypes(imageSet, collectionType, context)
        }
        if TryGetMetadataDefinitionAndArgs(collectionType, out var colDef, out var colArgs, out _) &&
            MetadataTypeSymbolQueries.AreSameDefinition(colDef, getEnumOwner) {
            getEnumDeclArgs = colArgs
        } else {
            for cand in collectionCandidates {
                if TryGetMetadataDefinitionAndArgs(cand, out var candDef, out var candArgs, out _) &&
                    MetadataTypeSymbolQueries.AreSameDefinition(candDef, getEnumOwner) {
                    getEnumDeclArgs = candArgs
                    break
                }
            }
        }
        let annotatedEnumerator = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(
            MetadataNullability.ApplyMethodReturnType(getEnumerator.Method, getEnumDeclArgs, context)
        )
        let currentOwner MetadataTypeSymbol? = currentProp?.Owner ?? currentField?.Owner
        var declaringArgs = if MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(
            currentDeclaringType
        ) is ConstructedMetadataTypeSymbol constructedDecl {
            constructedDecl.TypeArguments
        } else {
            ImmutableArray[TypeSymbol].Empty
        }
        if annotatedEnumerator != nil && currentOwner != nil {
            if TryGetMetadataDefinitionAndArgs(annotatedEnumerator, out var enumDef, out var enumArgs, out _) &&
                MetadataTypeSymbolQueries.AreSameDefinition(enumDef, currentOwner) {
                declaringArgs = enumArgs
            } else {
                let enumCandidates = if currentOwner.IsInterface {
                    GetAnnotatedAllInterfaces(imageSet, annotatedEnumerator, context)
                } else {
                    GetAnnotatedBaseTypes(imageSet, annotatedEnumerator, context)
                }
                for cand in enumCandidates {
                    if TryGetMetadataDefinitionAndArgs(cand, out var candDef, out var candArgs, out _) &&
                        MetadataTypeSymbolQueries.AreSameDefinition(candDef, currentOwner) {
                        declaringArgs = candArgs
                        break
                    }
                }
            }
        }
        var result = fallbackElementType
        if currentProp != nil {
            result = MetadataNullability.ApplyPropertyType(currentProp, declaringArgs, context)
        } else if currentField != nil {
            result = MetadataNullability.ApplyFieldType(currentField, declaringArgs, context)
        }
        result = MetadataModifiers.Strip(result)
        if result is ByRefTypeSymbol byRef {
            result = MetadataModifiers.Strip(byRef.PointeeType)
        }
        return result
    }

    /// Resolves the element type yielded by an iterator returning [`type`](paramref)
    /// (`sequence[T]`, `async sequence[T]`, `IEnumerable<T>`, `IEnumerator<T>`, `IAsyncEnumerable<T>`,
    /// `IAsyncEnumerator<T>`).
    internal func GetIteratorElementType(type TypeSymbol?) TypeSymbol {
        if type is SequenceTypeSymbol seq {
            return seq.ElementType
        }
        if type is AsyncSequenceTypeSymbol aseq {
            return aseq.ElementType
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if TryGetMetadataDefinitionAndArgs(bare, out var def, out var args, out _) && args.Length == 1 {
            if IsCoreLibraryDefinition(def, GenericIEnumerableFullName) ||
                IsCoreLibraryDefinition(def, GenericIEnumeratorFullName) ||
                IsAuthenticatedAsyncInterfaceDefinition(def, GenericIAsyncEnumerableFullName) ||
                IsAuthenticatedAsyncInterfaceDefinition(def, GenericIAsyncEnumeratorFullName) {
                return MetadataModifiers.Strip(args[0])
            }
        }
        if type is ImportedTypeSymbol importedSym &&
            importedSym.OpenDefinition != nil &&
            !importedSym.TypeArguments.IsDefaultOrEmpty {
            let openName = importedSym.OpenDefinition.FullName
            if openName == GenericIEnumerableFullName ||
                openName == GenericIEnumeratorFullName ||
                openName == GenericIAsyncEnumerableFullName ||
                openName == GenericIAsyncEnumeratorFullName {
                return importedSym.TypeArguments[0]
            }
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) &&
            clr.IsGenericType &&
            !clr.IsGenericTypeDefinition {
            let defName = clr.GetGenericTypeDefinition().FullName
            if defName == GenericIEnumerableFullName ||
                defName == GenericIEnumeratorFullName ||
                defName == GenericIAsyncEnumerableFullName ||
                defName == GenericIAsyncEnumeratorFullName {
                return TypeSymbol.FromClrTypeWithoutNullability(
                    clr.GetGenericArguments()[0],
                    NullabilityFreeReason.TypeStructure
                )
            }
        }
        return TypeSymbol.FromClrTypeWithoutNullability(typeof(object), NullabilityFreeReason.TypeLiteral)
    }

    /// Tells whether [`type`](paramref) is a reference type and therefore a legal `lock` target (#1885).
    /// Handle-backed value types (`struct`, `enum`, `Nullable<V>`) return `false`; reference types
    /// (including `System.Threading.Lock`, classes, interfaces, arrays, delegates) return `true`.
    internal func IsLockableReferenceType(type TypeSymbol?) bool {
        var current = type
        if current == nil || current == TypeSymbol.Error {
            return true
        }
        current = UnwrapModifiersAndPlatformKeepingStatedNullable(current)
        if current == nil || current == TypeSymbol.Error {
            return true
        }
        if current.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            current = UnwrapModifiersAndPlatformKeepingStatedNullable(nullableUnderlying) ?? nullableUnderlying
        }
        switch current {
            case structType is StructSymbol {
                return structType.IsClass
            }
            case EnumSymbol {
                return false
            }
            case InterfaceSymbol,
            ArrayTypeSymbol,
            SliceTypeSymbol,
            RectangularArrayTypeSymbol,
            MetadataArrayTypeSymbol,
            DelegateTypeSymbol,
            FunctionTypeSymbol {
                return true
            }
            default { }
        }
        if IsHandleBacked(current) {
            return !MetadataTypeSymbolQueries.IsValueType(current)
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(current, out var clr) {
            return !clr.IsValueType
        }
        return true
    }

    // -------------------------------------------------------------------------
    // StatementBinder.Narrowing: UTF-8 span, deconstruct, alias & pattern analysis
    // -------------------------------------------------------------------------

    /// Tells whether [`type`](paramref) is `System.ReadOnlySpan<byte>`.
    internal func IsReadOnlyByteSpanType(type TypeSymbol?, references ReferenceResolver) bool {
        if type == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if TryGetMetadataDefinitionAndArgs(bare, out var def, out var args, out _) {
            if !IsCoreLibraryDefinition(def, GenericReadOnlySpanFullName) || args.Length != 1 {
                return false
            }
            let elem = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(args[0])
            if object.ReferenceEquals(elem, TypeSymbol.UInt8) {
                return true
            }
            return elem is MetadataTypeSymbol elemMd &&
                elemMd.Module.Set.IsWellKnown(elemMd.Module, elemMd.Handle, SpecialType.Byte)
        }
        return ClrSpanTypes.TryResolveUtf8Type(references, out var utf8Type) &&
            MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var initClr) && ClrTypeUtilities.AreSame(
            initClr,
            utf8Type
        )
    }

    /// Resolves the reflection (cref:Type) for an imported `Deconstruct` receiver, supporting
    /// handle-backed symbols (via MVID-aware bridging), legacy `ClrType`, and erased symbolic projection.
    internal func TryGetDeconstructReceiverReflectionType(
        type TypeSymbol?,
        references ReferenceResolver?,
        @NotNullWhen(true) out clrType Type?
    ) bool {
        clrType = nil
        if type == nil {
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var legacyClr) {
            clrType = legacyClr
            return true
        }
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(type, out var ownerSet) &&
            TryProjectNestedAliasesToMetadataShape(ownerSet, type, out var projectedForBridge) &&
            projectedForBridge != nil &&
            MetadataTypeSymbolQueries.TryGetReflectionType(
                projectedForBridge,
                references,
                out var projectedClr,
                allowSymbolicErasure: true
            ) {
            clrType = projectedClr
            return true
        }
        if MetadataTypeSymbolQueries.TryGetReflectionType(
            type,
            references,
            out var bridgedClr,
            allowSymbolicErasure: true
        ) {
            clrType = bridgedClr
            return true
        }
        return MemberLookup.TryProjectErasedClrType(type, out clrType) && clrType != nil
    }

    /// Recursively projects nested G# structural aliases (`TupleTypeSymbol`, `FunctionTypeSymbol`, etc.)
    /// inside a handle-backed type onto their metadata constructions so reflection erasure preserves
    /// `ValueTuple<...>` / `Func<...>` / `Action<...>` shapes even when an inner argument is a source type.
    private func TryProjectNestedAliasesToMetadataShape(
        set ReferenceImageSet,
        type TypeSymbol,
        out projected TypeSymbol?
    ) bool {
        projected = nil
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        let ctx = CreateImportContext(set, bare)
        if bare is TupleTypeSymbol or
            FunctionTypeSymbol or
            SequenceTypeSymbol or
            AsyncSequenceTypeSymbol or
            MapTypeSymbol or
            ChannelTypeSymbol {
            if MetadataTypeSubstitution.TryProjectToMetadataShape(set, bare, out var directProj, ctx) &&
                directProj != nil {
                if TryProjectNestedAliasesToMetadataShape(set, directProj, out var deeperProj) && deeperProj != nil {
                    projected = deeperProj
                } else {
                    projected = directProj
                }
                return true
            }
            return false
        }
        if bare is ConstructedMetadataTypeSymbol constructed {
            var anyChanged = false
            let argBuilder = ImmutableArray.CreateBuilder[TypeSymbol](constructed.TypeArguments.Length)
            for arg in constructed.TypeArguments {
                if TryProjectNestedAliasesToMetadataShape(set, arg, out var projArg) && projArg != nil {
                    argBuilder.Add(projArg)
                    anyChanged = true
                } else {
                    argBuilder.Add(arg)
                }
            }
            if !anyChanged {
                return false
            }
            return MetadataTypeSubstitution.TryConstruct(
                set,
                constructed.Definition,
                argBuilder.MoveToImmutable(),
                out projected,
                ctx
            ) &&
                projected != nil
        }
        if bare is MetadataArrayTypeSymbol mdArr &&
            TryProjectNestedAliasesToMetadataShape(set, mdArr.ElementType, out var projElem) &&
            projElem != nil {
            projected = MetadataArrayTypeSymbol(projElem, mdArr.IsVector, mdArr.OwnerImageSet, mdArr.IsCompilationOwned)
            return true
        }
        return false
    }

    /// Infers the complete symbolic method type-argument vector for a generic extension `Deconstruct`
    /// method invoked on a handle-backed receiver (`receiverOffset == 1`), recursively unifying nested
    /// receiver generic arguments (for example `Pair<T, List<U>>`) and rejecting incomplete substitutions.
    internal func TryInferHandleBackedExtensionDeconstructTypeArguments(
        receiverType TypeSymbol?,
        method MethodInfo,
        outArity int32,
        @NotNullWhen(true) out openMethod MethodInfo?,
        out symbolicMethodTypeArguments ImmutableArray[TypeSymbol?]
    ) bool {
        openMethod = nil
        symbolicMethodTypeArguments = default(ImmutableArray[TypeSymbol?])
        if receiverType == nil || !IsHandleBacked(receiverType) || !method.IsGenericMethod {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(receiverType)
        if bare == nil {
            return false
        }
        let openDecl = if method.IsGenericMethodDefinition {
            method
        } else {
            method.GetGenericMethodDefinition()
        }
        let openParams = openDecl.GetParameters()
        if openParams.Length != outArity + 1 {
            return false
        }
        let genArgs = openDecl.GetGenericArguments()
        if genArgs.Length == 0 {
            return false
        }
        var receiverImageSet ReferenceImageSet? = nil
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(bare, out var ownerSet) {
            receiverImageSet = ownerSet
        }
        let exactBounds = [genArgs.Length]List[TypeSymbol]
        let lowerBounds = [genArgs.Length]List[TypeSymbol]
        let upperBounds = [genArgs.Length]List[TypeSymbol]
        for var i = 0; i < genArgs.Length; i++ {
            exactBounds[i] = List[TypeSymbol]()
            lowerBounds[i] = List[TypeSymbol]()
            upperBounds[i] = List[TypeSymbol]()
        }
        let receiverParam = openParams[0]
        let topVariance = if receiverParam.ParameterType.IsByRef && !receiverParam.IsIn {
            GenericParameterAttributes.None
        } else {
            GenericParameterAttributes.Covariant
        }
        let deferredChecks = List[(Type, TypeSymbol, GenericParameterAttributes)]()
        if !TryUnifyClrTypeWithHandleBackedSymbol(
            receiverParam.ParameterType,
            bare,
            exactBounds,
            lowerBounds,
            upperBounds,
            topVariance,
            receiverImageSet,
            deferredChecks
        ) {
            return false
        }
        let bound = [genArgs.Length]TypeSymbol?
        for var i = 0; i < genArgs.Length; i++ {
            if !TryResolveInferredMethodTypeArgument(
                openDecl,
                genArgs,
                genArgs[i],
                exactBounds[i],
                lowerBounds[i],
                upperBounds[i],
                receiverImageSet,
                out bound[i]
            ) ||
                bound[i] == nil {
                return false
            }
        }
        if deferredChecks.Count > 0 {
            if receiverImageSet == nil {
                return false
            }
            for (deferredPattern, deferredActual, deferredVariance) in deferredChecks {
                if !ValidateDeferredOpenPatternCheck(
                    receiverImageSet,
                    deferredPattern,
                    deferredActual,
                    deferredVariance,
                    bound
                ) {
                    return false
                }
            }
        }
        openMethod = openDecl
        symbolicMethodTypeArguments = ImmutableArray.CreateRange(bound)
        return true
    }

    /// Extracts the element type and runtime array shape `(isVector, rank)` for any array or slice symbol
    /// (`ArrayTypeSymbol`, `SliceTypeSymbol`, `RectangularArrayTypeSymbol`, `MetadataArrayTypeSymbol`, or
    /// legacy `ImportedTypeSymbol` array), preserving lazy annotated elements beneath outer `?`/`!` wrappers.
    /// Vector 1-D shapes (`[]T`, `[N]T`, `MetadataArrayTypeSymbol{IsVector: true}`, legacy `T[]`) share `(true, 1)`;
    /// non-vector rank-1 `MetadataArrayTypeSymbol{IsVector: false}` / legacy `T[*]` has `(false, 1)`;
    /// multi-dimensional arrays have `(false, rank)`.
    internal func TryGetArrayShape(
        type TypeSymbol?,
        @NotNullWhen(true) out elementType TypeSymbol?,
        out isVector bool,
        out rank int32
    ) bool {
        let hasAnnotatedElem = TryGetAnnotatedElementPositionsThroughOuterNullability(type, out var annotElems) &&
            annotElems.Length == 1
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        switch bare {
            case arr is ArrayTypeSymbol {
                elementType = if hasAnnotatedElem {
                    annotElems[0]
                } else {
                    arr.ElementType
                }
                isVector = true
                rank = 1
                return true
            }
            case slice is SliceTypeSymbol {
                elementType = if hasAnnotatedElem {
                    annotElems[0]
                } else {
                    slice.ElementType
                }
                isVector = true
                rank = 1
                return true
            }
            case mdArr is MetadataArrayTypeSymbol {
                elementType = if hasAnnotatedElem {
                    annotElems[0]
                } else {
                    MetadataModifiers.Strip(mdArr.ElementType)
                }
                isVector = mdArr.IsVector
                rank = 1
                return true
            }
            case rect is RectangularArrayTypeSymbol {
                elementType = if hasAnnotatedElem {
                    annotElems[0]
                } else {
                    rect.ElementType
                }
                isVector = false
                rank = rect.Rank
                return true
            }
            case imp is ImportedTypeSymbol {
                if imp.Type.IsArray {
                    if hasAnnotatedElem {
                        elementType = annotElems[0]
                    } else if !imp.TypeArguments.IsDefaultOrEmpty {
                        elementType = imp.TypeArguments[0]
                    } else {
                        let impElems = imp.GetElementPositions()
                        if impElems.Length != 1 {
                            elementType = nil
                            isVector = false
                            rank = 0
                            return false
                        }
                        elementType = impElems[0]
                    }
                    isVector = imp.Type.IsSZArray
                    rank = imp.Type.GetArrayRank()
                    return true
                }
                elementType = nil
                isVector = false
                rank = 0
                return false
            }
            default {
                elementType = nil
                isVector = false
                rank = 0
                return false
            }
        }
    }

    /// Queries a lazy `NullabilityAnnotatedTypeSymbol`'s element positions even when wrapped in outer
    /// custom modifiers (`MetadataModifiedTypeSymbol`) or top-level reference nullability (`T?` / `T!`),
    /// using only ADR-0193 `TypeSymbol` query methods.
    private func TryGetAnnotatedElementPositionsThroughOuterNullability(
        type TypeSymbol?,
        out positions ImmutableArray[TypeSymbol]
    ) bool {
        positions = ImmutableArray[TypeSymbol].Empty
        var current = type
        while current != nil {
            if current is MetadataModifiedTypeSymbol mod {
                current = mod.Unmodified
                continue
            }
            if current.TryGetAnnotatedElementPositions(out var direct) && !direct.IsDefaultOrEmpty {
                positions = direct
                return true
            }
            if current.TryGetStatedNullableUnderlying(out var nullableInner) && !current.IsValueTypeNullable {
                current = nullableInner
                continue
            }
            if current.TryGetPlatformUnderlying(out var platformInner) {
                current = platformInner
                continue
            }
            break
        }
        return false
    }

    private func UnwrapModifiersAndAnnotation(type TypeSymbol?) TypeSymbol? {
        var current = type
        while current != nil {
            if current is MetadataModifiedTypeSymbol modified {
                current = modified.Unmodified
                continue
            }
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                continue
            }
            break
        }
        return current
    }

    /// Tells whether [`from`](paramref) and [`to`](paramref) have identical inner nullability contracts
    /// (ignoring top-level reference nullability on [`from`](paramref)/[`to`](paramref) themselves).
    /// Used when reconciling repeated bindings of the same generic type parameter (e.g. `Pair<T, T>` on
    /// `Pair[List[string], List[string?]]` must reject the conflicting inner contracts).
    private func HaveSameInnerNullabilityContracts(from TypeSymbol, to TypeSymbol) bool {
        let fromStripped = UnwrapModifiersAndAnnotation(from) ?? from
        let toStripped = UnwrapModifiersAndAnnotation(to) ?? to
        if TryGetSymbolicValueNullableUnderlying(fromStripped, out var fromVal) ||
            TryGetSymbolicValueNullableUnderlying(toStripped, out var toVal) {
            return TryGetSymbolicValueNullableUnderlying(fromStripped, out var fv) &&
                TryGetSymbolicValueNullableUnderlying(toStripped, out var tv) &&
                HaveFullNullabilityContractEquality(fv, tv)
        }
        let fromBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(fromStripped) ?? fromStripped
        let toBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(toStripped) ?? toStripped
        if TryGetArrayShape(from, out var fromElem, out var fromVec, out var fromRank) &&
            TryGetArrayShape(to, out var toElem, out var toVec, out var toRank) {
            if !HaveCompatibleSourceArrayIdentity(fromBare, toBare) {
                return false
            }
            return fromVec == toVec && fromRank == toRank && HaveFullNullabilityContractEquality(fromElem, toElem)
        }
        if fromBare is TupleTypeSymbol fromTuple && toBare is TupleTypeSymbol toTuple {
            if fromTuple.ElementTypes.Length != toTuple.ElementTypes.Length {
                return false
            }
            for var i = 0; i < fromTuple.ElementTypes.Length; i++ {
                if !HaveFullNullabilityContractEquality(fromTuple.ElementTypes[i], toTuple.ElementTypes[i]) {
                    return false
                }
            }
            return true
        }
        if TryGetGenericArgumentsForContractCheck(from, out var fromArgs) &&
            TryGetGenericArgumentsForContractCheck(to, out var toArgs) {
            if fromArgs.Length != toArgs.Length {
                return false
            }
            for var i = 0; i < fromArgs.Length; i++ {
                if !HaveFullNullabilityContractEquality(fromArgs[i], toArgs[i]) {
                    return false
                }
            }
            return true
        }
        return true
    }

    /// Preserves source fixed-array lengths (`[3]T != [4]T`) and fixed-array vs slice identity (`[3]T != []T`)
    /// during contract comparisons, while keeping metadata-recovered `MetadataArrayTypeSymbol` length-lenient.
    private func HaveCompatibleSourceArrayIdentity(left TypeSymbol, right TypeSymbol) bool {
        if left is ArrayTypeSymbol lArr && right is ArrayTypeSymbol rArr {
            return lArr.Length == rArr.Length
        }
        if (left is ArrayTypeSymbol && right is SliceTypeSymbol) ||
            (left is SliceTypeSymbol && right is ArrayTypeSymbol) {
            return false
        }
        return true
    }

    private func HaveFullNullabilityContractEquality(left TypeSymbol, right TypeSymbol) bool {
        let l = UnwrapModifiersAndAnnotation(left) ?? left
        let r = UnwrapModifiersAndAnnotation(right) ?? right
        if l.ReferenceNullability != r.ReferenceNullability || l.IsValueTypeNullable != r.IsValueTypeNullable {
            return false
        }
        if !object.Equals(l, r) && !AreSameImportedRuntimeType(l, r) {
            return false
        }
        return HaveSameInnerNullabilityContracts(left, right)
    }

    private func TryGetGenericArgumentsForContractCheck(type TypeSymbol, out args ImmutableArray[TypeSymbol]) bool {
        let elementPositions = ConversionMetadataHelpers.GetElementPositions(type)
        if !elementPositions.IsDefaultOrEmpty {
            args = elementPositions
            return true
        }
        args = ImmutableArray[TypeSymbol].Empty
        return false
    }

    /// Checks whether a handle-backed extension `Deconstruct` receiver can soundly convert to
    /// [`targetType`](paramref) without violating top-level or nested `#4321` / ADR-0186 nullability contracts
    /// (for example rejecting `Dictionary[int32, string?]` for `Dictionary[int32, string]` or
    /// `IEnumerable[string!]` for `IEnumerable[string]`).
    internal func IsHandleBackedExtensionReceiverContractCompatible(
        receiverType TypeSymbol?,
        targetType TypeSymbol?,
        out needsBoxing bool
    ) bool {
        needsBoxing = false
        if receiverType == nil || targetType == nil {
            return false
        }
        if (
            receiverType.ReferenceNullability == ReferenceNullabilityKind.Nullable ||
                receiverType.ReferenceNullability == ReferenceNullabilityKind.Platform
        ) &&
            targetType.ReferenceNullability == ReferenceNullabilityKind.NotNull {
            return false
        }
        let recBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(receiverType)
        let tgtBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(targetType)
        if recBare == nil || tgtBare == nil {
            return false
        }
        let hasOwnerSet = MetadataTypeSymbolQueries.TryGetOwnerImageSet(recBare, out var imageSet)
        if AreSameImportedRuntimeType(recBare, tgtBare) {
            return HaveCompatibleConstructedContracts(
                receiverType,
                targetType,
                fallbackImageSet: if hasOwnerSet {
                    imageSet
                } else {
                    default(ReferenceImageSet?)
                }
            )
        }
        if hasOwnerSet && imageSet != nil {
            let context = CreateImportContext(imageSet, recBare)
            if HaveSameGenericDefinitionForContractCheck(recBare, tgtBare) && MetadataAssignability.IsAssignableTo(
                imageSet,
                recBare,
                tgtBare,
                context,
                allowNullableLift: false
            ) {
                return HaveCompatibleConstructedContracts(receiverType, targetType, fallbackImageSet: imageSet)
            }
            if MetadataTypeSymbolQueries.IsImportedInterface(tgtBare) {
                for iface in GetAnnotatedAllInterfaces(imageSet, recBare, context) {
                    if AreSameImportedRuntimeType(iface, tgtBare) ||
                        (
                            HaveSameGenericDefinitionForContractCheck(iface, tgtBare) &&
                                MetadataAssignability.IsAssignableTo(
                                    imageSet,
                                    iface,
                                    tgtBare,
                                    context,
                                    allowNullableLift: false
                                )
                        ) {
                        needsBoxing = MetadataTypeSymbolQueries.IsValueType(recBare)
                        if needsBoxing && MetadataAssignability.IsByRefLike(imageSet, recBare) {
                            return false
                        }
                        if HaveCompatibleConstructedContracts(iface, targetType, fallbackImageSet: imageSet) {
                            return true
                        }
                    }
                }
                return false
            }
            let baseTypes = GetAnnotatedBaseTypes(imageSet, recBare, context)
            for var i = 1; i < baseTypes.Count; i++ {
                let curBare = baseTypes[i]
                if AreSameImportedRuntimeType(curBare, tgtBare) {
                    needsBoxing = MetadataTypeSymbolQueries.IsValueType(recBare) &&
                        !MetadataTypeSymbolQueries.IsValueType(tgtBare)
                    if needsBoxing && MetadataAssignability.IsByRefLike(imageSet, recBare) {
                        return false
                    }
                    return HaveCompatibleConstructedContracts(curBare, targetType, fallbackImageSet: imageSet)
                }
            }
        }
        return false
    }

    /// Walks [`root`](paramref) and its substituted base-class chain, applying declared `[Nullable]` /
    /// `[NullableContext]` annotations on every `TypeDef` base-type inheritance edge (for example
    /// `Rows<T> : List<string?>` -> `List<string?>`), with cycle protection and `System.Array` handling.
    private func GetAnnotatedBaseTypes(set ReferenceImageSet, root TypeSymbol, context CompilationImportContext) List[
        TypeSymbol
    ] {
        let levels = List[TypeSymbol]()
        let visited = List[TypeSymbol]()
        var current TypeSymbol? = root
        while current != nil {
            let unwrapped = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(current)
            if unwrapped == nil {
                break
            }
            var alreadySeen = false
            for prev in visited {
                if MetadataAssignability.AreStructurallyEqual(set, prev, unwrapped, context) {
                    alreadySeen = true
                    break
                }
            }
            if alreadySeen {
                break
            }
            visited.Add(unwrapped)
            levels.Add(unwrapped)
            if unwrapped is MetadataTypeSymbol || unwrapped is ConstructedMetadataTypeSymbol {
                current = GetAnnotatedSubstitutedBaseType(set, unwrapped, context)
            } else if unwrapped is MetadataArrayTypeSymbol ||
                unwrapped is SliceTypeSymbol ||
                unwrapped is ArrayTypeSymbol ||
                unwrapped is RectangularArrayTypeSymbol {
                current = set.GetTypeSymbol(set.WellKnown.Get(SpecialType.Array))
            } else if unwrapped is StructSymbol sourceStruct {
                current = sourceStruct.BaseClass ?? sourceStruct.ImportedBaseType
            } else {
                break
            }
        }
        return levels
    }

    /// Computes the transitive interface closure of [`root`](paramref) in deterministic order, applying declared
    /// `[Nullable]` / `[NullableContext]` annotations on every `TypeDef` base-class edge and every `InterfaceImpl`
    /// edge (and preserving SZ-array element nullability for vector `MetadataArrayTypeSymbol`).
    private func GetAnnotatedAllInterfaces(
        set ReferenceImageSet,
        root TypeSymbol,
        context CompilationImportContext
    ) List[TypeSymbol] {
        let result = List[TypeSymbol]()
        let queue = Queue[TypeSymbol]()
        for level in GetAnnotatedBaseTypes(set, root, context) {
            queue.Enqueue(level)
        }
        while queue.Count > 0 {
            let node = queue.Dequeue()
            for iface in GetAnnotatedSubstitutedDirectInterfaces(set, node, context) {
                let unwrapped = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(iface)
                if unwrapped == nil {
                    continue
                }
                var seen = false
                for prev in result {
                    if MetadataAssignability.AreStructurallyEqual(set, prev, unwrapped, context) &&
                        HaveSameInnerNullabilityContracts(prev, unwrapped) {
                        seen = true
                        break
                    }
                }
                if seen {
                    continue
                }
                result.Add(unwrapped)
                queue.Enqueue(unwrapped)
            }
        }
        return result
    }

    private func GetAnnotatedSubstitutedBaseType(
        set ReferenceImageSet,
        owner TypeSymbol,
        context CompilationImportContext
    ) TypeSymbol? {
        var def MetadataTypeSymbol? = nil
        var typeArgs = ImmutableArray[TypeSymbol].Empty
        if owner is MetadataTypeSymbol md {
            def = md
        } else if owner is ConstructedMetadataTypeSymbol con {
            def = con.Definition
            typeArgs = con.TypeArguments
        } else {
            return nil
        }
        let rawBase = def.BaseType
        if rawBase == nil || rawBase is MissingTypeSymbol {
            return nil
        }
        let holders = MetadataNullability.ContextHolders(def.Module, default(EntityHandle), def.Handle)
        let baseFlags = MetadataNullability.ReadFlags(def.Module, def.Handle, holders)
        let typeMap = MetadataTypeMap.ForType(def, typeArgs)
        return MetadataNullability
            .ApplyPositionSubstituted(set, rawBase, baseFlags, typeMap, liftNullDefault: false, context)
            .StripTopLevelPlatform()
            .StripTopLevelReferenceNullability()
    }

    private func GetAnnotatedSubstitutedDirectInterfaces(
        set ReferenceImageSet,
        owner TypeSymbol,
        context CompilationImportContext
    ) List[TypeSymbol] {
        let result = List[TypeSymbol]()
        if owner is MetadataTypeSymbol || owner is ConstructedMetadataTypeSymbol {
            var def MetadataTypeSymbol
            var typeArgs = ImmutableArray[TypeSymbol].Empty
            if owner is MetadataTypeSymbol md {
                def = md
            } else {
                let con = cast[ConstructedMetadataTypeSymbol](owner)
                def = con.Definition
                typeArgs = con.TypeArguments
            }
            let directIfaces = def.Interfaces
            if directIfaces.IsEmpty {
                return result
            }
            let module = def.Module
            let implHandles = module.Reader.GetTypeDefinition(def.Handle).GetInterfaceImplementations()
            let holders = MetadataNullability.ContextHolders(module, default(EntityHandle), def.Handle)
            let typeMap = MetadataTypeMap.ForType(def, typeArgs)
            var idx = 0
            for implHandle in implHandles {
                if idx >= directIfaces.Length {
                    break
                }
                let rawIface = directIfaces[idx]
                idx++
                if rawIface is MissingTypeSymbol {
                    continue
                }
                let ifaceFlags = MetadataNullability.ReadFlags(module, implHandle, holders)
                let applied = MetadataNullability
                    .ApplyPositionSubstituted(set, rawIface, ifaceFlags, typeMap, liftNullDefault: false, context)
                    .StripTopLevelPlatform()
                    .StripTopLevelReferenceNullability()
                result.Add(applied)
            }
            return result
        }
        if owner is StructSymbol srcStruct {
            if !srcStruct.Interfaces.IsDefaultOrEmpty {
                for si in srcStruct.Interfaces {
                    result.Add(si)
                }
            }
            if !srcStruct.ImplementedClrInterfaces.IsDefaultOrEmpty {
                for ci in srcStruct.ImplementedClrInterfaces {
                    result.Add(ci)
                }
            }
            return result
        }
        if owner is InterfaceSymbol srcIface {
            if !srcIface.BaseInterfaces.IsDefaultOrEmpty {
                for bi in srcIface.BaseInterfaces {
                    result.Add(bi)
                }
            }
            if !srcIface.BaseClrInterfaces.IsDefaultOrEmpty {
                for bci in srcIface.BaseClrInterfaces {
                    result.Add(bci)
                }
            }
            return result
        }
        if owner is TypeParameterSymbol tp {
            for bound in MetadataAssignability.GetTypeParameterConstraints(set, tp, context) {
                result.Add(bound)
            }
            return result
        }
        if owner is MetadataArrayTypeSymbol ||
            owner is SliceTypeSymbol ||
            owner is ArrayTypeSymbol ||
            owner is RectangularArrayTypeSymbol {
            for arrIface in MetadataAssignability.GetAllInterfaces(set, owner, context) {
                result.Add(arrIface)
            }
        }
        return result
    }

    private func HaveCompatibleConstructedContracts(
        sourceType TypeSymbol,
        targetType TypeSymbol,
        requireStrictNullabilityEquality bool = false,
        fallbackImageSet ReferenceImageSet? = nil
    ) bool {
        var sourceBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(sourceType) ?? sourceType
        var targetBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(targetType) ?? targetType
        let effectiveSet = ResolveEffectiveImageSet(sourceBare, targetBare, fallbackImageSet)
        var effectiveTarget = targetType
        if effectiveSet != nil {
            if sourceBare is FunctionTypeSymbol srcFn &&
                TryProjectFunctionAliasPreservingNullability(effectiveSet, srcFn, out var projSrc) &&
                projSrc != nil {
                sourceBare = projSrc
            } else if TryNormalizeLegacyImportedToMetadata(effectiveSet, sourceType, out var normSrc) &&
                normSrc != nil {
                sourceBare = normSrc
            }
            if targetBare is FunctionTypeSymbol tgtFn &&
                TryProjectFunctionAliasPreservingNullability(effectiveSet, tgtFn, out var projTgt) &&
                projTgt != nil {
                targetBare = projTgt
                effectiveTarget = projTgt
            } else if TryNormalizeLegacyImportedToMetadata(effectiveSet, targetType, out var normTgt) &&
                normTgt != nil {
                targetBare = normTgt
                effectiveTarget = normTgt
            }
        }
        if (sourceBare is TupleTypeSymbol || IsMetadataValueTuple8(sourceBare)) &&
            (targetBare is TupleTypeSymbol || IsMetadataValueTuple8(targetBare)) &&
            TryGetGenericArgumentsForContractCheck(sourceType, out var srcTupleArgs) &&
            TryGetGenericArgumentsForContractCheck(effectiveTarget, out var tgtTupleArgs) &&
            srcTupleArgs.Length == tgtTupleArgs.Length {
            for var i = 0; i < srcTupleArgs.Length; i++ {
                let srcArg = srcTupleArgs[i]
                let tgtArg = tgtTupleArgs[i]
                if !IsPlatformArgumentPairCompatible(srcArg, tgtArg) {
                    return false
                }
                if !HaveFullNullabilityContractEquality(srcArg, tgtArg) &&
                    (requireStrictNullabilityEquality || !Conversion.IsPlatformArgumentWidening(srcArg, tgtArg)) {
                    return false
                }
            }
            return true
        }
        if sourceBare is ConstructedMetadataTypeSymbol srcCon &&
            HaveSameGenericDefinitionForContractCheck(sourceBare, targetBare) &&
            TryGetGenericArgumentsForContractCheck(effectiveTarget, out var tgtArgs) &&
            srcCon.TypeArguments.Length == tgtArgs.Length {
            let isDelegate = ConversionMetadataHelpers.IsDelegateType(sourceBare) &&
                ConversionMetadataHelpers.IsDelegateType(targetBare)
            let genParams = srcCon.Definition.GenericParameters
            for var i = 0; i < srcCon.TypeArguments.Length; i++ {
                let variance = if i < genParams.Length {
                    genParams[i].Variance
                } else {
                    GenericParameterAttributes.None
                }
                let srcArg = srcCon.TypeArguments[i]
                let tgtArg = tgtArgs[i]
                // Apply the canonical ADR-0186 §3 platform-argument rule before variance shortcuts for
                // container types; delegate types are conformance boundaries (Conversion.gs:5544-5552)
                // where platform-vs-non-null parameter/return positions conform in both directions.
                if !isDelegate && !IsPlatformArgumentPairCompatible(srcArg, tgtArg) {
                    return false
                }
                if variance == GenericParameterAttributes.Covariant {
                    if !IsCovariantNullabilityCompatible(
                        srcArg,
                        tgtArg,
                        requireReferenceTypeForVariance: true,
                        requireStrictNullabilityEquality: requireStrictNullabilityEquality,
                        fallbackImageSet: effectiveSet,
                        allowPlatformConformance: isDelegate
                    ) {
                        return false
                    }
                } else if variance == GenericParameterAttributes.Contravariant {
                    if !IsCovariantNullabilityCompatible(
                        tgtArg,
                        srcArg,
                        requireReferenceTypeForVariance: true,
                        requireStrictNullabilityEquality: requireStrictNullabilityEquality,
                        fallbackImageSet: effectiveSet,
                        allowPlatformConformance: isDelegate
                    ) {
                        return false
                    }
                } else if !HaveFullNullabilityContractEquality(srcArg, tgtArg) &&
                    (requireStrictNullabilityEquality || !Conversion.IsPlatformArgumentWidening(srcArg, tgtArg)) {
                    return false
                }
            }
            return true
        }
        return IsPlatformArgumentPairCompatible(sourceType, targetType) &&
            HaveSameInnerNullabilityContracts(sourceType, targetType)
    }

    private func IsMetadataValueTuple8(type TypeSymbol) bool -> type is ConstructedMetadataTypeSymbol con &&
        con.TypeArguments.Length == 8 &&
        IsCoreLibraryDefinition(con.Definition, "System.ValueTuple`8")

    private func ResolveEffectiveImageSet(
        first TypeSymbol,
        second TypeSymbol,
        fallback ReferenceImageSet?
    ) ReferenceImageSet? {
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(first, out var firstSet) {
            return firstSet
        }
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(second, out var secondSet) {
            return secondSet
        }
        return fallback
    }

    /// Projects a G# `FunctionTypeSymbol` onto its canonical metadata `System.Func` / `System.Action`
    /// construction while preserving every parameter and return nullability annotation verbatim.
    private func TryProjectFunctionAliasPreservingNullability(
        set ReferenceImageSet,
        fnSym FunctionTypeSymbol,
        out projected TypeSymbol?
    ) bool {
        projected = nil
        let isVoid = object.ReferenceEquals(fnSym.ReturnType, TypeSymbol.Void)
        let paramCount = fnSym.ParameterTypes.Length
        if isVoid {
            if paramCount > 16 {
                return false
            }
            let actionName = if paramCount == 0 {
                "System.Action"
            } else {
                "System.Action`${paramCount}"
            }
            let resolved = set.WellKnown.TryGet(actionName)
            let actionDef = if resolved != nil && resolved.IsResolved {
                set.GetTypeSymbol(resolved)
            } else {
                default(MetadataTypeSymbol?)
            }
            if actionDef == nil {
                return false
            }
            if paramCount == 0 {
                projected = actionDef
                return true
            }
            let ctx = CreateImportContext(set, fnSym)
            return MetadataTypeSubstitution.TryConstruct(set, actionDef, fnSym.ParameterTypes, out projected, ctx) &&
                projected != nil
        }
        let arity = paramCount + 1
        if arity > 17 {
            return false
        }
        let resolved = set.WellKnown.TryGet("System.Func`${arity}")
        let funcDef = if resolved != nil && resolved.IsResolved {
            set.GetTypeSymbol(resolved)
        } else {
            default(MetadataTypeSymbol?)
        }
        if funcDef == nil {
            return false
        }
        let args = ImmutableArray.CreateBuilder[TypeSymbol](arity)
        for p in fnSym.ParameterTypes {
            args.Add(p)
        }
        args.Add(fnSym.ReturnType)
        let ctx = CreateImportContext(set, fnSym)
        return MetadataTypeSubstitution.TryConstruct(set, funcDef, args.MoveToImmutable(), out projected, ctx) &&
            projected != nil
    }

    /// ADR-0186 §3 canonical platform-argument check for corresponding argument positions across handle-backed
    /// and legacy symbols: forbids `T! -> T` (including covariant platform escape), `T -> T!`, and `T? -> T!`,
    /// permitting only `T! -> T!` and widening `T! -> T?`, recursively through nested type arguments / elements.
    private func IsPlatformArgumentPairCompatible(from TypeSymbol, to TypeSymbol) bool {
        let f = UnwrapModifiersAndAnnotation(from) ?? from
        let t = UnwrapModifiersAndAnnotation(to) ?? to
        let fRef = f.ReferenceNullability
        let tRef = t.ReferenceNullability
        if fRef == ReferenceNullabilityKind.Platform {
            if tRef != ReferenceNullabilityKind.Platform && tRef != ReferenceNullabilityKind.Nullable {
                return false
            }
        } else if tRef == ReferenceNullabilityKind.Platform {
            return false
        }
        // ADR-0186 open question 13 (`Conversion.gs:5544-5552`): delegate conversions are conformance
        // boundaries, not container value conversions; inner parameter/return `T` <-> `T!` conformance
        // is validated by delegate contract checks rather than container platform rejection.
        if IsDelegateConformancePair(f, t) {
            return true
        }
        if Conversion.IsPlatformArgumentIllegal(from, to) {
            return false
        }
        let fBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(f) ?? f
        let tBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(t) ?? t
        if TryGetArrayShape(from, out var fElem, out var fVec, out var fRank) &&
            TryGetArrayShape(to, out var tElem, out var tVec, out var tRank) {
            return fVec == tVec && fRank == tRank && IsPlatformArgumentPairCompatible(fElem, tElem)
        }
        if fBare is TupleTypeSymbol fTuple && tBare is TupleTypeSymbol tTuple {
            if fTuple.ElementTypes.Length != tTuple.ElementTypes.Length {
                return false
            }
            for var i = 0; i < fTuple.ElementTypes.Length; i++ {
                if !IsPlatformArgumentPairCompatible(fTuple.ElementTypes[i], tTuple.ElementTypes[i]) {
                    return false
                }
            }
            return true
        }
        if TryGetGenericArgumentsForContractCheck(from, out var fArgs) &&
            TryGetGenericArgumentsForContractCheck(to, out var tArgs) &&
            fArgs.Length == tArgs.Length &&
            HaveSameGenericDefinitionForContractCheck(fBare, tBare) {
            for var i = 0; i < fArgs.Length; i++ {
                if !IsPlatformArgumentPairCompatible(fArgs[i], tArgs[i]) {
                    return false
                }
            }
        }
        return true
    }

    private func HaveSameGenericDefinitionForContractCheck(left TypeSymbol, right TypeSymbol) bool {
        if left is ConstructedMetadataTypeSymbol lCon && right is ConstructedMetadataTypeSymbol rCon {
            return MetadataTypeSymbolQueries.AreSameDefinition(lCon.Definition, rCon.Definition)
        }
        let leftImpOpen = TryGetImportedOpenDefinition(left)
        let rightImpOpen = TryGetImportedOpenDefinition(right)
        if left is ConstructedMetadataTypeSymbol lMd && rightImpOpen != nil {
            return MetadataDefinitionMatchesReflection(lMd.Definition, rightImpOpen)
        }
        if right is ConstructedMetadataTypeSymbol rMd && leftImpOpen != nil {
            return MetadataDefinitionMatchesReflection(rMd.Definition, leftImpOpen)
        }
        if leftImpOpen != nil && rightImpOpen != nil {
            return ClrTypeUtilities.AreSame(leftImpOpen, rightImpOpen)
        }
        if left is StructSymbol lS && right is StructSymbol rS {
            return object.ReferenceEquals(lS.Definition ?? lS, rS.Definition ?? rS)
        }
        if left is InterfaceSymbol lI && right is InterfaceSymbol rI {
            return object.ReferenceEquals(lI.Definition ?? lI, rI.Definition ?? rI)
        }
        return AreSameImportedRuntimeType(left, right)
    }

    private func TryGetImportedOpenDefinition(type TypeSymbol) Type? {
        if type is ImportedTypeSymbol imp {
            if imp.OpenDefinition != nil {
                return imp.OpenDefinition
            }
            if imp.Type.IsGenericType {
                return imp.Type.GetGenericTypeDefinition()
            }
        }
        return nil
    }

    private func IsDelegateConformancePair(left TypeSymbol, right TypeSymbol) bool {
        let lBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(left)
        let rBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(right)
        return lBare != nil && rBare != nil && ConversionMetadataHelpers.IsDelegateType(lBare) &&
            ConversionMetadataHelpers.IsDelegateType(rBare)
    }

    private func IsCovariantNullabilityCompatible(
        from TypeSymbol,
        to TypeSymbol,
        requireReferenceTypeForVariance bool = true,
        requireStrictNullabilityEquality bool = false,
        fallbackImageSet ReferenceImageSet? = nil,
        allowPlatformConformance bool = false
    ) bool {
        let f = UnwrapModifiersAndAnnotation(from) ?? from
        let t = UnwrapModifiersAndAnnotation(to) ?? to
        let isDelegatePair = IsDelegateConformancePair(f, t)
        if !allowPlatformConformance {
            if isDelegatePair {
                // Delegate conversions are conformance boundaries (Conversion.gs:5544-5552): enforce
                // top-level platform/nullability rules without rejecting inner `T` <-> `T!` parameter/return pairs.
                let fRef = f.ReferenceNullability
                let tRef = t.ReferenceNullability
                if fRef == ReferenceNullabilityKind.Platform {
                    if tRef != ReferenceNullabilityKind.Platform && tRef != ReferenceNullabilityKind.Nullable {
                        return false
                    }
                } else if tRef == ReferenceNullabilityKind.Platform {
                    return false
                }
            } else if !IsPlatformArgumentPairCompatible(from, to) {
                return false
            }
        }
        if f.IsValueTypeNullable != t.IsValueTypeNullable {
            return false
        }
        if requireStrictNullabilityEquality {
            if f.ReferenceNullability != t.ReferenceNullability {
                return false
            }
        } else if f.ReferenceNullability == ReferenceNullabilityKind.Nullable &&
            t.ReferenceNullability == ReferenceNullabilityKind.NotNull {
            return false
        }
        let fBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(f) ?? f
        let tBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(t) ?? t
        let effectiveSet = ResolveEffectiveImageSet(fBare, tBare, fallbackImageSet)
        if TryGetArrayShape(from, out var fElem, out var fVec, out var fRank) &&
            TryGetArrayShape(to, out var tElem, out var tVec, out var tRank) {
            if fVec != tVec || fRank != tRank || !HaveCompatibleSourceArrayIdentity(fBare, tBare) {
                return false
            }
            if AreSameImportedRuntimeType(fElem, tElem) {
                return HaveFullNullabilityContractEquality(fElem, tElem) ||
                    (!requireStrictNullabilityEquality && Conversion.IsPlatformArgumentWidening(fElem, tElem))
            }
            // Mutable arrays support both reads (`A -> B`) and `stelem.ref` writes (`B -> cast[A]`):
            // mirror Conversion.gs bidirectional element-nullability checks for matching-rank arrays (both
            // vectors and rectangular arrays) so `string[] -> object?[]` is rejected while `string[,] -> object[,]` succeeds.
            if !IsKnownReferenceTypeForVarianceCheck(fElem, tElem, effectiveSet) {
                return false
            }
            let fElemRef = (UnwrapModifiersAndAnnotation(fElem) ?? fElem).ReferenceNullability
            let tElemRef = (UnwrapModifiersAndAnnotation(tElem) ?? tElem).ReferenceNullability
            if fElemRef == ReferenceNullabilityKind.Platform {
                if tElemRef != ReferenceNullabilityKind.Nullable {
                    return false
                }
            } else if tElemRef == ReferenceNullabilityKind.Platform || fElemRef != tElemRef {
                return false
            }
            return IsCovariantNullabilityCompatible(
                fElem,
                tElem,
                requireReferenceTypeForVariance: true,
                requireStrictNullabilityEquality: fElemRef != ReferenceNullabilityKind.Platform,
                fallbackImageSet: effectiveSet
            )
        }
        if fBare is TupleTypeSymbol fTuple && tBare is TupleTypeSymbol tTuple {
            if fTuple.ElementTypes.Length != tTuple.ElementTypes.Length {
                return false
            }
            for var i = 0; i < fTuple.ElementTypes.Length; i++ {
                if !HaveFullNullabilityContractEquality(fTuple.ElementTypes[i], tTuple.ElementTypes[i]) {
                    return false
                }
            }
            return true
        }
        // Normalize function aliases (`(P...) -> R`), legacy `ImportedTypeSymbol` bounds (preserving lazy
        // nullability annotations and symbolic type arguments), and built-in special types (`string`, etc.)
        // to their metadata symbols using `effectiveSet` so delegate variance, legacy/metadata variance,
        // and built-in interface/base hierarchies work uniformly.
        var fromNorm = from
        var toNorm = to
        var fNorm = fBare
        var tNorm = tBare
        if effectiveSet != nil {
            if fBare is FunctionTypeSymbol fFn &&
                TryProjectFunctionAliasPreservingNullability(effectiveSet, fFn, out var projFrom) &&
                projFrom != nil {
                fNorm = projFrom
                fromNorm = projFrom
            } else if TryNormalizeLegacyImportedToMetadata(effectiveSet, from, out var normFrom) && normFrom != nil {
                fNorm = normFrom
                fromNorm = normFrom
            } else if !TryGetMetadataDefinitionAndArgs(fBare, out _, out _, out _) {
                let fSpecial = MetadataTypeSubstitution.TryGetBuiltInSpecialType(fBare)
                if fSpecial != SpecialType.None {
                    let resolvedF = effectiveSet.WellKnown.Get(fSpecial)
                    if resolvedF.IsResolved && effectiveSet.GetTypeSymbol(resolvedF) is {} fSpecialDef {
                        fNorm = fSpecialDef
                    }
                }
            }
            if tBare is FunctionTypeSymbol tFn &&
                TryProjectFunctionAliasPreservingNullability(effectiveSet, tFn, out var projTo) &&
                projTo != nil {
                tNorm = projTo
                toNorm = projTo
            } else if TryNormalizeLegacyImportedToMetadata(effectiveSet, to, out var normTo) && normTo != nil {
                tNorm = normTo
                toNorm = normTo
            }
        }
        if HaveSameGenericDefinitionForContractCheck(fNorm, tNorm) &&
            TryGetGenericArgumentsForContractCheck(fromNorm, out _) &&
            TryGetGenericArgumentsForContractCheck(toNorm, out _) {
            return HaveCompatibleConstructedContracts(fromNorm, toNorm, requireStrictNullabilityEquality, effectiveSet)
        }
        if tNorm is ConstructedMetadataTypeSymbol targetCon {
            let imageSet = targetCon.Definition.Module.Set
            let context = CreateImportContext(imageSet, fNorm)
            if requireReferenceTypeForVariance && !MetadataAssignability.IsReferenceTypeForVariance(
                imageSet,
                fNorm,
                context
            ) {
                return false
            }
            let candidates = if targetCon.Definition.IsInterface {
                GetAnnotatedAllInterfaces(imageSet, fNorm, context)
            } else {
                GetAnnotatedBaseTypes(imageSet, fNorm, context)
            }
            for cand in candidates {
                if cand is ConstructedMetadataTypeSymbol candCon && MetadataTypeSymbolQueries.AreSameDefinition(
                    candCon.Definition,
                    targetCon.Definition
                ) &&
                    MetadataAssignability.IsAssignableTo(imageSet, cand, tNorm, context, allowNullableLift: false) &&
                    HaveCompatibleConstructedContracts(cand, toNorm, requireStrictNullabilityEquality, imageSet) {
                    return true
                }
            }
            return false
        }
        if !TryGetGenericArgumentsForContractCheck(toNorm, out _) {
            return !requireReferenceTypeForVariance ||
                AreSameImportedRuntimeType(fNorm, tNorm) ||
                IsKnownReferenceTypeForVarianceCheck(fNorm, tNorm, effectiveSet)
        }
        return HaveSameInnerNullabilityContracts(fromNorm, toNorm)
    }

    private func IsKnownReferenceTypeForVarianceCheck(
        from TypeSymbol,
        to TypeSymbol,
        fallbackImageSet ReferenceImageSet? = nil
    ) bool {
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(from, out var fromSet) {
            return MetadataAssignability.IsReferenceTypeForVariance(fromSet, from, CreateImportContext(fromSet, from))
        }
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(to, out var toSet) {
            return MetadataAssignability.IsReferenceTypeForVariance(toSet, from, CreateImportContext(toSet, from))
        }
        if fallbackImageSet != nil {
            return MetadataAssignability.IsReferenceTypeForVariance(
                fallbackImageSet,
                from,
                CreateImportContext(fallbackImageSet, from)
            )
        }
        return !MetadataTypeSymbolQueries.IsValueType(from) && !(from is TypeParameterSymbol)
    }

    /// Validates generic constraints for an imported extension `Deconstruct` candidate whose inferred symbolic
    /// type arguments may include handle-backed metadata symbols (`MetadataTypeSymbol`,
    /// `ConstructedMetadataTypeSymbol`, `MetadataArrayTypeSymbol`) or source symbols whose bases, implemented
    /// interfaces, or constraint bounds are handle-backed.
    internal func SatisfiesExtensionDeconstructGenericConstraints(
        openMethod MethodInfo,
        clrTypeArgs []Type,
        symbolicTypeArgs ImmutableArray[TypeSymbol?],
        references ReferenceResolver?
    ) bool {
        var anyHandleBacked = false
        var imageSet ReferenceImageSet? = nil
        if !symbolicTypeArgs.IsDefaultOrEmpty {
            for sym in symbolicTypeArgs {
                if sym != nil && IsHandleBackedOrHasHandleBackedBase(sym) {
                    anyHandleBacked = true
                    if imageSet == nil {
                        imageSet = TryGetImageSetFromSymbolOrBounds(sym)
                    }
                }
            }
        }
        imageSet ??= references?.ImageSet
        if !anyHandleBacked || imageSet == nil {
            return ClrOverloadResolution.SatisfiesGenericConstraints(openMethod, clrTypeArgs, symbolicTypeArgs)
        }
        var typeParams []Type
        try {
            typeParams = openMethod.GetGenericArguments()
        } catch (Exception) {
            return false
        }
        if typeParams.Length != clrTypeArgs.Length || symbolicTypeArgs.Length != typeParams.Length {
            return ClrOverloadResolution.SatisfiesGenericConstraints(openMethod, clrTypeArgs, symbolicTypeArgs)
        }
        for var i = 0; i < typeParams.Length; i++ {
            let param = typeParams[i]
            let argSymbol = symbolicTypeArgs[i]
            if argSymbol == nil {
                continue
            }
            if IsHandleBackedOrHasHandleBackedBase(argSymbol) {
                if !SatisfiesHandleBackedTypeParameterConstraints(
                    imageSet,
                    openMethod,
                    param,
                    typeParams,
                    symbolicTypeArgs,
                    argSymbol
                ) {
                    return false
                }
            } else {
                if !ClrOverloadResolution.SatisfiesSingleGenericParameterConstraints(param, clrTypeArgs[i], argSymbol) {
                    return false
                }
                if !SatisfiesDependentConstraintsAgainstHandleBackedSiblings(
                    imageSet,
                    openMethod,
                    param,
                    typeParams,
                    symbolicTypeArgs,
                    argSymbol
                ) {
                    return false
                }
            }
        }
        return true
    }

    private func TryGetImageSetFromSymbolOrBounds(type TypeSymbol?) ReferenceImageSet? {
        if type == nil {
            return nil
        }
        var bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare != nil && bare.TryGetStatedNullableUnderlying(out var underlying) {
            bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(underlying)
        }
        if bare == nil {
            return nil
        }
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(bare, out var directSet) {
            return directSet
        }
        if bare is StructSymbol s {
            for level in s.GetHierarchy() {
                if level.ImportedBaseType is {} impBase && MetadataTypeSymbolQueries.TryGetOwnerImageSet(
                    MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(impBase) ?? impBase,
                    out var baseSet
                ) {
                    return baseSet
                }
                for clrIface in level.ImplementedClrInterfaces {
                    if MetadataTypeSymbolQueries.TryGetOwnerImageSet(
                        MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(clrIface) ?? clrIface,
                        out var ifaceSet
                    ) {
                        return ifaceSet
                    }
                }
                for userIface in level.Interfaces {
                    for baseIface in userIface.SelfAndAllBaseInterfaces() {
                        baseIface.EnsureMembersResolved()
                        for clrBase in baseIface.BaseClrInterfaces {
                            if MetadataTypeSymbolQueries.TryGetOwnerImageSet(
                                MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(clrBase) ?? clrBase,
                                out var baseIfaceSet
                            ) {
                                return baseIfaceSet
                            }
                        }
                    }
                }
            }
        }
        if bare is InterfaceSymbol iface {
            for baseIface in iface.SelfAndAllBaseInterfaces() {
                baseIface.EnsureMembersResolved()
                for clrBase in baseIface.BaseClrInterfaces {
                    if MetadataTypeSymbolQueries.TryGetOwnerImageSet(
                        MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(clrBase) ?? clrBase,
                        out var ifaceSet
                    ) {
                        return ifaceSet
                    }
                }
            }
        }
        if bare is TypeParameterSymbol tp {
            if tp.OwnerImageSet != nil {
                return tp.OwnerImageSet
            }
            for bound in MetadataAssignability.GetTypeParameterConstraints(tp) {
                if MetadataTypeSymbolQueries.TryGetOwnerImageSet(
                    MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(bound) ?? bound,
                    out var boundSet
                ) {
                    return boundSet
                }
            }
        }
        return nil
    }

    private func SatisfiesDependentConstraintsAgainstHandleBackedSiblings(
        imageSet ReferenceImageSet,
        openMethod MethodInfo,
        param Type,
        typeParams []Type,
        symbolicTypeArgs ImmutableArray[TypeSymbol?],
        argSymbol TypeSymbol
    ) bool {
        var typeConstraints []Type
        try {
            typeConstraints = param.GetGenericParameterConstraints()
        } catch (Exception) {
            return false
        }
        let effectiveArg = if TryNormalizeLegacyImportedToMetadata(imageSet, argSymbol, out var normArg) &&
            normArg != nil {
            TypeSymbol.JoinReferenceNullability(normArg, argSymbol, argSymbol)
        } else {
            argSymbol
        }
        let argBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(effectiveArg) ?? effectiveArg
        let context = CreateImportContext(imageSet, argBare)
        for var c = 0; c < typeConstraints.Length; c++ {
            let rawConstraint = typeConstraints[c]
            if rawConstraint == nil || !rawConstraint.ContainsGenericParameters {
                continue
            }
            if !SatisfiesProjectedConstraintRow(
                imageSet,
                openMethod,
                param,
                c,
                rawConstraint,
                typeParams,
                symbolicTypeArgs,
                effectiveArg,
                argBare,
                context
            ) {
                return false
            }
        }
        return true
    }

    private func SatisfiesHandleBackedTypeParameterConstraints(
        imageSet ReferenceImageSet,
        openMethod MethodInfo,
        param Type,
        typeParams []Type,
        symbolicTypeArgs ImmutableArray[TypeSymbol?],
        argSymbol TypeSymbol,
        skipDependentTypeConstraints bool = false
    ) bool {
        var attrs GenericParameterAttributes
        try {
            attrs = param.GenericParameterAttributes
        } catch (Exception) {
            return false
        }
        // Normalize legacy `ImportedTypeSymbol` arguments (preserving outer nullability and inner
        // annotations/symbolic arguments) so metadata constraint checks (`class`, `struct`, `new()`,
        // base/interface constraints) work uniformly across handle-backed and legacy candidates.
        let effectiveArg = if TryNormalizeLegacyImportedToMetadata(imageSet, argSymbol, out var normArg) &&
            normArg != nil {
            TypeSymbol.JoinReferenceNullability(normArg, argSymbol, argSymbol)
        } else {
            argSymbol
        }
        let argBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(effectiveArg) ?? effectiveArg
        if argBare is PointerTypeSymbol or
            ByRefTypeSymbol or
            FunctionPointerTypeSymbol or
            MetadataFunctionPointerTypeSymbol {
            return false
        }
        if MetadataAssignability.IsByRefLike(imageSet, effectiveArg) && !ClrTypeUtilities.AllowsByRefLikeArgument(
            attrs
        ) {
            return false
        }
        let context = CreateImportContext(imageSet, argBare)
        let special = attrs & GenericParameterAttributes.SpecialConstraintMask
        if (special & GenericParameterAttributes.ReferenceTypeConstraint) != 0 {
            if !MetadataAssignability.IsReferenceTypeForVariance(imageSet, effectiveArg, context) {
                return false
            }
            if GetDeclaredGenericParameterNullability(param) == ReferenceNullabilityKind.NotNull &&
                !Binder.SatisfiesNotNullConstraint(effectiveArg) {
                return false
            }
        } else if HasDeclaredNotNullConstraint(param) {
            if MetadataAssignability.TryGetValueNullableUnderlying(imageSet, effectiveArg, out _) ||
                !Binder.SatisfiesNotNullConstraint(effectiveArg) {
                return false
            }
        }
        if (special & GenericParameterAttributes.NotNullableValueTypeConstraint) != 0 {
            if !MetadataAssignability.IsNonNullableValueType(imageSet, effectiveArg) {
                return false
            }
            if HasDeclaredUnmanagedConstraint(param) && !Binder.IsUnmanagedTypeForConstraint(effectiveArg) {
                return false
            }
        }
        if (special & GenericParameterAttributes.DefaultConstructorConstraint) != 0 &&
            (special & GenericParameterAttributes.NotNullableValueTypeConstraint) == 0 {
            if !HandleBackedSatisfiesDefaultConstructorConstraint(imageSet, effectiveArg, argBare) {
                return false
            }
        }
        var typeConstraints []Type
        try {
            typeConstraints = param.GetGenericParameterConstraints()
        } catch (Exception) {
            return false
        }
        for var c = 0; c < typeConstraints.Length; c++ {
            let rawConstraint = typeConstraints[c]
            if rawConstraint == nil {
                continue
            }
            if skipDependentTypeConstraints {
                if rawConstraint.IsGenericParameter {
                    continue
                }
                if rawConstraint.ContainsGenericParameters {
                    if rawConstraint.IsGenericType &&
                        !TryGetMatchingGenericArgumentsForClrOpenDef(
                            argBare,
                            effectiveArg,
                            rawConstraint.GetGenericTypeDefinition(),
                            imageSet,
                            out _
                        ) {
                        return false
                    }
                    continue
                }
            }
            if !SatisfiesProjectedConstraintRow(
                imageSet,
                openMethod,
                param,
                c,
                rawConstraint,
                typeParams,
                symbolicTypeArgs,
                effectiveArg,
                argBare,
                context
            ) {
                return false
            }
        }
        return true
    }

    /// Validates both runtime assignability and annotated `#4321` / ADR-0186 nested nullability contracts for a
    /// single `GenericParameterConstraint` row (mirroring `ClrOverloadResolution.SatisfiesAnnotatedClrTypeConstraint`).
    private func SatisfiesProjectedConstraintRow(
        imageSet ReferenceImageSet,
        openMethod MethodInfo,
        param Type,
        constraintIndex int32,
        rawConstraint Type,
        typeParams []Type,
        symbolicTypeArgs ImmutableArray[TypeSymbol?],
        argSymbol TypeSymbol,
        argBare TypeSymbol,
        context CompilationImportContext
    ) bool {
        if rawConstraint.IsGenericParameter &&
            argSymbol.IsStatedNullable &&
            !IsNullableConstraintRow(param, constraintIndex) {
            let boundIndex = IndexOfGenericParameter(typeParams, rawConstraint)
            let boundSymbol = if boundIndex >= 0 && boundIndex < symbolicTypeArgs.Length {
                symbolicTypeArgs[boundIndex]
            } else {
                default(TypeSymbol?)
            }
            if HasDeclaredNotNullConstraint(rawConstraint) || Binder.SatisfiesNotNullConstraint(boundSymbol) {
                return false
            }
        }
        if argSymbol.IsStatedNullable && IsNonNullConstraintRow(param, constraintIndex) {
            return false
        }
        var hasAnnotatedRow = false
        var constraintSymbol TypeSymbol? = nil
        if TryProjectAnnotatedConstraintViaMetadataNullability(
            imageSet,
            openMethod,
            param,
            constraintIndex,
            symbolicTypeArgs,
            context,
            out var annotatedConstraint,
            out hasAnnotatedRow
        ) &&
            annotatedConstraint != nil {
            constraintSymbol = annotatedConstraint
        } else if !TryProjectClrConstraintToMetadataSymbol(
            imageSet,
            rawConstraint,
            typeParams,
            symbolicTypeArgs,
            context,
            out constraintSymbol,
            preserveNullability: true
        ) ||
            constraintSymbol == nil {
            return false
        }
        let constraintBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(constraintSymbol) ?? constraintSymbol
        if !MetadataAssignability.IsAssignableTo(imageSet, argBare, constraintBare, context, allowNullableLift: false) {
            return false
        }
        // Validate nested nullability contracts whenever the constraint row carries declared nullability flags
        // or substitutes a generic parameter (mirroring ClrOverloadResolution.SatisfiesAnnotatedClrTypeConstraint).
        if !hasAnnotatedRow && !rawConstraint.ContainsGenericParameters {
            return true
        }
        if argSymbol.IsStatedNullable && constraintSymbol.ReferenceNullability == ReferenceNullabilityKind.NotNull {
            return false
        }
        if rawConstraint.IsGenericParameter {
            // Normalize G# alias bounds (seq[T], map[K, V], etc.) to metadata shape when applicable, then
            // validate through the shared annotation-aware hierarchy projection + variance/array contract check.
            let projectedBound = if MetadataTypeSubstitution.TryProjectToMetadataShape(
                imageSet,
                constraintBare,
                out var normalizedBound,
                context
            ) &&
                normalizedBound != nil {
                normalizedBound
            } else {
                constraintSymbol
            }
            return IsCovariantNullabilityCompatible(
                argSymbol,
                projectedBound,
                requireReferenceTypeForVariance: false,
                fallbackImageSet: imageSet
            )
        }
        if !rawConstraint.IsGenericType {
            return true
        }
        return IsCovariantNullabilityCompatible(
            argSymbol,
            constraintSymbol,
            requireReferenceTypeForVariance: false,
            fallbackImageSet: imageSet
        )
    }

    private func TryProjectAnnotatedConstraintViaMetadataNullability(
        imageSet ReferenceImageSet,
        openMethod MethodInfo,
        param Type,
        constraintIndex int32,
        symbolicTypeArgs ImmutableArray[TypeSymbol?],
        context CompilationImportContext,
        @NotNullWhen(true) out projected TypeSymbol?,
        out hasAnnotatedRow bool
    ) bool {
        projected = nil
        hasAnnotatedRow = false
        let declaringType = openMethod.DeclaringType
        if declaringType == nil ||
            !TryFindMetadataDefinitionForClrType(imageSet, declaringType, out var ownerDef) ||
            ownerDef == nil {
            return false
        }
        let targetToken = openMethod.MetadataToken
        var mdMethod MetadataMethodSymbol? = nil
        for m in ownerDef.Methods {
            if MetadataTokens.GetToken(m.Handle) == targetToken {
                mdMethod = m
                break
            }
        }
        let paramPos = param.GenericParameterPosition
        if mdMethod == nil ||
            paramPos < 0 ||
            paramPos >= mdMethod.GenericParameters.Constraints.Length ||
            constraintIndex < 0 ||
            constraintIndex >= mdMethod.GenericParameters.Constraints[paramPos].Length {
            return false
        }
        let methodArgsBuilder = ImmutableArray.CreateBuilder[TypeSymbol](symbolicTypeArgs.Length)
        for sym in symbolicTypeArgs {
            if sym == nil {
                return false
            }
            methodArgsBuilder.Add(sym)
        }
        let module = ownerDef.Module
        let reader = module.Reader
        let methodDef = reader.GetMethodDefinition(mdMethod.Handle)
        var gpHandle = default(GenericParameterHandle)
        for h in methodDef.GetGenericParameters() {
            if reader.GetGenericParameter(h).Index == paramPos {
                gpHandle = h
                break
            }
        }
        if gpHandle.IsNil {
            return false
        }
        var constraintHandle = default(GenericParameterConstraintHandle)
        var idx = 0
        for ch in reader.GetGenericParameter(gpHandle).GetConstraints() {
            if idx == constraintIndex {
                constraintHandle = ch
                break
            }
            idx++
        }
        if constraintHandle.IsNil {
            return false
        }
        let holders = MetadataNullability.ContextHolders(module, mdMethod.Handle, methodDef.GetDeclaringType())
        let flags = MetadataNullability.ReadFlags(module, constraintHandle, holders)
        hasAnnotatedRow = !flags.IsDefaultOrEmpty
        let rawStructure = mdMethod.GenericParameters.Constraints[paramPos][constraintIndex]
        let typeMap = MetadataTypeMap(
            ImmutableArray[TypeParameterSymbol].Empty,
            ImmutableArray[TypeSymbol].Empty,
            ImmutableArray[TypeParameterSymbol].Empty,
            methodArgsBuilder.MoveToImmutable()
        )
        projected = MetadataNullability.ApplyPositionSubstituted(
            imageSet,
            rawStructure,
            flags,
            typeMap,
            liftNullDefault: false,
            context
        )
        return true
    }

    private func IndexOfGenericParameter(typeParams []Type, target Type) int32 {
        for var p = 0; p < typeParams.Length; p++ {
            if object.ReferenceEquals(typeParams[p], target) ||
                (
                    typeParams[p].GenericParameterPosition == target.GenericParameterPosition &&
                        (typeParams[p].DeclaringMethod != nil) == (target.DeclaringMethod != nil)
                ) {
                return p
            }
        }
        return -1
    }

    private func IsNullableConstraintRow(param Type, constraintIndex int32) bool {
        try {
            let metadataRows = ClrSignatureMetadata.Constraints(param)
            return uint32(constraintIndex) < uint32(metadataRows.Length) &&
                !metadataRows[constraintIndex].Flags.IsDefaultOrEmpty &&
                metadataRows[constraintIndex].Flags[0] == NullableFlagsBuilder.Annotated
        } catch (Exception) {
            return false
        }
    }

    private func HandleBackedSatisfiesDefaultConstructorConstraint(
        imageSet ReferenceImageSet,
        argSymbol TypeSymbol,
        argBare TypeSymbol
    ) bool {
        if MetadataAssignability.IsValueType(imageSet, argSymbol) {
            if TryGetMetadataDefinitionAndArgs(argBare, out var valDef, out _, out _) {
                for method in valDef.Methods {
                    if (method.Flags & MethodAttributes.Static) == 0 &&
                        method.Name == ".ctor" &&
                        method.Signature.Parameters.IsEmpty &&
                        (method.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public &&
                        CompilerFeatureRequiredMetadata.TryGetDirectUnsupportedFeature(
                            valDef.Module,
                            method.Handle,
                            out _
                        ) {
                        return false
                    }
                }
            }
            return true
        }
        if argBare is MetadataArrayTypeSymbol {
            return false
        }
        if argBare is StructSymbol{IsClass: true} srcClass {
            return !srcClass.IsAbstract &&
                !srcClass.HasPrimaryConstructor &&
                (
                    srcClass.EffectiveExplicitConstructors.IsDefaultOrEmpty ||
                        srcClass.EffectiveExplicitConstructors.Any(
                            (ctor ConstructorSymbol) -> ctor.Parameters.Length == 0 &&
                                ctor.Function.Accessibility == Accessibility.Public
                        )
                )
        }
        if argBare is InterfaceSymbol {
            return false
        }
        if argBare is TypeParameterSymbol tpCtor {
            return MetadataAssignability.TypeParameterHasDefaultConstructorConstraint(tpCtor)
        }
        if !TryGetMetadataDefinitionAndArgs(argBare, out var def, out _, out _) {
            return false
        }
        if def.IsInterface || (def.Attributes & TypeAttributes.Abstract) != 0 {
            return false
        }
        for method in def.Methods {
            if (method.Flags & MethodAttributes.Static) == 0 &&
                method.Name == ".ctor" &&
                method.Signature.Parameters.IsEmpty &&
                (method.Flags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public &&
                !CompilerFeatureRequiredMetadata.TryGetDirectUnsupportedFeature(def.Module, method.Handle, out _) {
                return true
            }
        }
        return false
    }

    /// Projects an open extension `Deconstruct` parameter (`this` receiver or `out` element) with
    /// [`symbolicMethodTypeArgs`](paramref), falling back to handle-backed `MetadataNullability.ApplyPositionSubstituted`
    /// when `MemberLookup.MapOpenClrTypeToSymbolic` leaves a handle-backed argument open because its `ClrType` is nil.
    internal func GetHandleBackedExtensionParameterPointeeTypeSymbol(
        openParameter ParameterInfo,
        openMethod MethodInfo,
        symbolicMethodTypeArgs ImmutableArray[TypeSymbol?]
    ) TypeSymbol {
        let projected = MemberLookup.GetClrOpenParameterPointeeTypeSymbol(
            openParameter,
            openDefinition: nil,
            typeArguments: ImmutableArray[TypeSymbol].Empty,
            openMethod: openMethod,
            methodTypeArguments: symbolicMethodTypeArgs
        )
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(projected, out var projClr) &&
            projClr.ContainsGenericParameters &&
            TryProjectExtensionParameterViaMetadataNullability(
                openParameter,
                openMethod,
                symbolicMethodTypeArgs,
                out var handleProjected
            ) &&
            handleProjected != nil {
            return handleProjected
        }
        return projected
    }

    private func TryProjectExtensionParameterViaMetadataNullability(
        openParameter ParameterInfo,
        openMethod MethodInfo,
        symbolicMethodTypeArgs ImmutableArray[TypeSymbol?],
        @NotNullWhen(true) out projected TypeSymbol?
    ) bool {
        projected = nil
        var imageSet ReferenceImageSet? = nil
        for sym in symbolicMethodTypeArgs {
            if sym != nil {
                let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(sym)
                if bare != nil && MetadataTypeSymbolQueries.TryGetOwnerImageSet(bare, out var foundSet) {
                    imageSet = foundSet
                    break
                }
            }
        }
        let declaringType = openMethod.DeclaringType
        if imageSet == nil || declaringType == nil {
            return false
        }
        if !TryFindMetadataDefinitionForClrType(imageSet, declaringType, out var ownerDef) || ownerDef == nil {
            return false
        }
        let targetToken = openMethod.MetadataToken
        var mdMethod MetadataMethodSymbol? = nil
        for m in ownerDef.Methods {
            if MetadataTokens.GetToken(m.Handle) == targetToken {
                mdMethod = m
                break
            }
        }
        let paramIndex = openParameter.Position
        if mdMethod == nil || paramIndex < 0 || paramIndex >= mdMethod.Signature.Parameters.Length {
            return false
        }
        let methodArgsBuilder = ImmutableArray.CreateBuilder[TypeSymbol](symbolicMethodTypeArgs.Length)
        for sym in symbolicMethodTypeArgs {
            if sym == nil {
                return false
            }
            methodArgsBuilder.Add(sym)
        }
        let module = ownerDef.Module
        let reader = module.Reader
        let methodDef = reader.GetMethodDefinition(mdMethod.Handle)
        let holders = MetadataNullability.ContextHolders(module, mdMethod.Handle, methodDef.GetDeclaringType())
        var paramRow = default(EntityHandle)
        for handle in methodDef.GetParameters() {
            if reader.GetParameter(handle).SequenceNumber == paramIndex + 1 {
                paramRow = handle
                break
            }
        }
        let flags = MetadataNullability.ReadFlags(module, paramRow, holders)
        var openStructure = mdMethod.Signature.Parameters[paramIndex].Type
        if openStructure is ByRefTypeSymbol openByRef {
            openStructure = openByRef.PointeeType
        }
        let typeMap = MetadataTypeMap(
            ImmutableArray[TypeParameterSymbol].Empty,
            ImmutableArray[TypeSymbol].Empty,
            ImmutableArray[TypeParameterSymbol].Empty,
            methodArgsBuilder.MoveToImmutable()
        )
        let context = CompilationImportContext(imageSet)
        projected = MetadataNullability.ApplyPositionSubstituted(
            imageSet,
            openStructure,
            flags,
            typeMap,
            liftNullDefault: false,
            context
        )
        return true
    }

    private func TryProjectClrConstraintToMetadataSymbol(
        imageSet ReferenceImageSet,
        clrType Type,
        typeParams []Type,
        symbolicTypeArgs ImmutableArray[TypeSymbol?],
        context CompilationImportContext,
        @NotNullWhen(true) out projected TypeSymbol?,
        preserveNullability bool = false
    ) bool {
        projected = nil
        if clrType.IsGenericParameter {
            for var p = 0; p < typeParams.Length; p++ {
                if object.ReferenceEquals(typeParams[p], clrType) ||
                    (
                        typeParams[p].GenericParameterPosition == clrType.GenericParameterPosition &&
                            (typeParams[p].DeclaringMethod != nil) == (clrType.DeclaringMethod != nil)
                    ) {
                    if symbolicTypeArgs[p] is {} sym {
                        projected = if preserveNullability {
                            UnwrapModifiersAndAnnotation(sym) ?? sym
                        } else {
                            MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(sym) ?? sym
                        }
                        return true
                    }
                    return false
                }
            }
            return false
        }
        if clrType.IsArray {
            let elemClr = clrType.GetElementType()
            if elemClr == nil ||
                !TryProjectClrConstraintToMetadataSymbol(
                    imageSet,
                    elemClr,
                    typeParams,
                    symbolicTypeArgs,
                    context,
                    out var elemSym,
                    preserveNullability
                ) ||
                elemSym == nil {
                return false
            }
            projected = if clrType.IsSZArray {
                imageSet.GetArray(elemSym)
            } else {
                imageSet.GetNonVectorArray(elemSym)
            }
            return true
        }
        if clrType.IsGenericType {
            let openClr = clrType.GetGenericTypeDefinition()
            if !TryFindMetadataDefinitionForClrType(imageSet, openClr, out var openDef) || openDef == nil {
                return false
            }
            let clrArgs = clrType.GetGenericArguments()
            let projectedArgs = ImmutableArray.CreateBuilder[TypeSymbol](clrArgs.Length)
            for arg in clrArgs {
                if !TryProjectClrConstraintToMetadataSymbol(
                    imageSet,
                    arg,
                    typeParams,
                    symbolicTypeArgs,
                    context,
                    out var argSym,
                    preserveNullability
                ) ||
                    argSym == nil {
                    return false
                }
                projectedArgs.Add(argSym)
            }
            return MetadataTypeSubstitution.TryConstruct(
                imageSet,
                openDef,
                projectedArgs.MoveToImmutable(),
                out projected
            ) &&
                projected != nil
        }
        if TryFindMetadataDefinitionForClrType(imageSet, clrType, out var nonGenericDef) && nonGenericDef != nil {
            projected = nonGenericDef
            return true
        }
        return false
    }

    private func TryFindMetadataDefinitionForClrType(
        imageSet ReferenceImageSet,
        clrType Type,
        @NotNullWhen(true) out definition MetadataTypeSymbol?
    ) bool {
        definition = nil
        let fullName = clrType.FullName
        if string.IsNullOrEmpty(fullName) {
            return false
        }
        for module in imageSet.Modules {
            if module.TryGetDefinition(fullName, out var handle) {
                let candidate = module.GetTypeSymbol(handle)
                if MetadataDefinitionMatchesReflection(candidate, clrType) {
                    definition = candidate
                    return true
                }
            }
        }
        let clrToken = clrType.Assembly.GetName().GetPublicKeyToken()
        if clrToken != nil && HasTrustedFrameworkPublicKeyToken(clrToken.AsSpan()) {
            if imageSet.TryResolveVisibleName(fullName, requireCoreLibrary: true) is {} coreResolved &&
                imageSet.GetTypeSymbol(coreResolved) is {} coreDef {
                definition = coreDef
                return true
            }
            if imageSet.TryResolveName(fullName) is {} anyResolved && imageSet.GetTypeSymbol(
                anyResolved
            ) is {} anyDef &&
                (
                    anyDef.Module.IsCoreLibrary ||
                        HasTrustedFrameworkPublicKeyToken(anyDef.Module.Identity.PublicKeyToken.AsSpan())
                ) {
                definition = anyDef
                return true
            }
        }
        return false
    }

    private func GetDeclaredGenericParameterNullability(param Type) ReferenceNullabilityKind {
        try {
            return ClrNullability.GetGenericParameterTypeSymbol(param).ReferenceNullability
        } catch (Exception) {
            return ReferenceNullabilityKind.Platform
        }
    }

    private func HasDeclaredNotNullConstraint(param Type) bool {
        try {
            return ClrNullability.HasNotNullConstraint(param)
        } catch (Exception) {
            return false
        }
    }

    private func HasDeclaredUnmanagedConstraint(param Type) bool {
        try {
            for attr in param.GetCustomAttributesData() {
                if string.Equals(
                    attr.AttributeType.FullName,
                    "System.Runtime.CompilerServices.IsUnmanagedAttribute",
                    StringComparison.Ordinal
                ) {
                    return true
                }
            }
        } catch (Exception) {
            return false
        }
        return false
    }

    private func IsNonNullConstraintRow(param Type, constraintIndex int32) bool {
        try {
            let metadataRows = ClrSignatureMetadata.Constraints(param)
            return uint32(constraintIndex) < uint32(metadataRows.Length) &&
                !metadataRows[constraintIndex].Flags.IsDefaultOrEmpty &&
                metadataRows[constraintIndex].Flags[0] == NullableFlagsBuilder.NotAnnotated
        } catch (Exception) {
            return false
        }
    }

    private func TryUnifyClrTypeWithHandleBackedSymbol(
        openClrType Type,
        actualType TypeSymbol,
        exactBounds []List[TypeSymbol],
        lowerBounds []List[TypeSymbol],
        upperBounds []List[TypeSymbol],
        variance GenericParameterAttributes,
        receiverImageSet ReferenceImageSet?,
        deferredChecks List[(Type, TypeSymbol, GenericParameterAttributes)]
    ) bool {
        var pattern = openClrType
        if pattern.IsByRef {
            pattern = pattern.GetElementType() ?? pattern
        }
        // Preserve nullable (`T?`), platform (`T!`), AND lazy annotation carriers (`NullabilityAnnotatedTypeSymbol`)
        // when recording inference bounds or deferred checks so annotated legacy elements (e.g. `List<string?>`)
        // keep their inner nullability contracts; unwrap carriers only when inspecting structural shape below.
        var boundActual = actualType
        while boundActual is MetadataModifiedTypeSymbol mod {
            boundActual = mod.Unmodified
        }
        let preservedActual = UnwrapModifiersAndAnnotation(boundActual)
        if preservedActual == nil {
            return false
        }
        if pattern.IsGenericParameter && pattern.DeclaringMethod != nil {
            let pos = pattern.GenericParameterPosition
            if pos < 0 || pos >= exactBounds.Length {
                return false
            }
            if variance == GenericParameterAttributes.Covariant {
                lowerBounds[pos].Add(boundActual)
            } else if variance == GenericParameterAttributes.Contravariant {
                upperBounds[pos].Add(boundActual)
            } else {
                exactBounds[pos].Add(boundActual)
            }
            return true
        }
        // Handle `Nullable<T>` pattern explicitly before structural unwrapping so `int?` matches `Nullable<!!0>`
        // with `!!0 = int` while bare `int` fails to match `Nullable<!!0>`.
        if pattern.IsGenericType && string.Equals(
            pattern.GetGenericTypeDefinition().FullName,
            "System.Nullable`1",
            StringComparison.Ordinal
        ) {
            if TryGetSymbolicValueNullableUnderlying(preservedActual, out var valueUnderlying) &&
                valueUnderlying != nil {
                return TryUnifyClrTypeWithHandleBackedSymbol(
                    pattern.GetGenericArguments()[0],
                    valueUnderlying,
                    exactBounds,
                    lowerBounds,
                    upperBounds,
                    GenericParameterAttributes.None,
                    receiverImageSet,
                    deferredChecks
                )
            }
            return false
        }
        let actual = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(preservedActual)
        if actual == nil {
            return false
        }
        if pattern.IsArray && pattern.GetElementType() is {} patternElem {
            if TryGetArrayShape(boundActual, out var actualElem, out var actualVec, out var actualRank) &&
                actualElem != nil &&
                actualRank == pattern.GetArrayRank() && actualVec == pattern.IsSZArray {
                let isValueElem = patternElem.IsValueType ||
                    (receiverImageSet != nil && MetadataAssignability.IsValueType(receiverImageSet, actualElem)) ||
                    (receiverImageSet == nil && MetadataTypeSymbolQueries.IsValueType(actualElem))
                let elemVariance = if isValueElem {
                    GenericParameterAttributes.None
                } else {
                    variance
                }
                return TryUnifyClrTypeWithHandleBackedSymbol(
                    patternElem,
                    actualElem,
                    exactBounds,
                    lowerBounds,
                    upperBounds,
                    elemVariance,
                    receiverImageSet,
                    deferredChecks
                )
            }
            if pattern.ContainsGenericParameters {
                if variance != GenericParameterAttributes.None {
                    deferredChecks.Add((pattern, boundActual, variance))
                    return true
                }
                return false
            }
        }
        if pattern.IsGenericType {
            let openDef = pattern.GetGenericTypeDefinition()
            let patternArgs = pattern.GetGenericArguments()
            let openDefParams = openDef.GetGenericArguments()
            if TryGetMatchingGenericArgumentsForClrOpenDef(
                actual,
                boundActual,
                openDef,
                receiverImageSet,
                out var actualArgs
            ) &&
                actualArgs.Length == patternArgs.Length {
                for var i = 0; i < patternArgs.Length; i++ {
                    let paramVar = if i < openDefParams.Length {
                        openDefParams[i].GenericParameterAttributes & GenericParameterAttributes.VarianceMask
                    } else {
                        GenericParameterAttributes.None
                    }
                    let childVariance = CombineInferenceVariance(variance, paramVar)
                    if !TryUnifyClrTypeWithHandleBackedSymbol(
                        patternArgs[i],
                        actualArgs[i],
                        exactBounds,
                        lowerBounds,
                        upperBounds,
                        childVariance,
                        receiverImageSet,
                        deferredChecks
                    ) {
                        return false
                    }
                }
                return true
            }
            if pattern.ContainsGenericParameters {
                if variance != GenericParameterAttributes.None {
                    deferredChecks.Add((pattern, boundActual, variance))
                    return true
                }
                return false
            }
        }
        if MatchesReflectionType(actual, pattern) {
            return true
        }
        if variance == GenericParameterAttributes.None {
            return false
        }
        // Apply directional reference compatibility at concrete leaves (e.g. `IGrouping<string, string>`
        // matching `IGrouping<T, object>` covariantly, or `Action<int, object>` matching `Action<T, string>`
        // contravariantly) while keeping invariant leaves strictly runtime-identical above.
        var effectiveSet = receiverImageSet
        if effectiveSet == nil && MetadataTypeSymbolQueries.TryGetOwnerImageSet(actual, out var actualSet) {
            effectiveSet = actualSet
        }
        if effectiveSet == nil ||
            !TryResolveConcreteReflectionTypeInImageSet(effectiveSet, pattern, out var patternSym) ||
            patternSym == nil {
            return false
        }
        let ctx = CreateImportContext(effectiveSet, actual)
        if variance == GenericParameterAttributes.Covariant {
            return MetadataAssignability.IsReferenceTypeForVariance(effectiveSet, actual, ctx) &&
                MetadataAssignability.IsAssignableTo(effectiveSet, actual, patternSym, ctx, allowNullableLift: false)
        }
        if variance == GenericParameterAttributes.Contravariant {
            return MetadataAssignability.IsReferenceTypeForVariance(effectiveSet, patternSym, ctx) &&
                MetadataAssignability.IsAssignableTo(effectiveSet, patternSym, actual, ctx, allowNullableLift: false)
        }
        return false
    }

    private func TryResolveConcreteReflectionTypeInImageSet(
        set ReferenceImageSet,
        clrType Type,
        @NotNullWhen(true) out symbol TypeSymbol?
    ) bool {
        symbol = nil
        if clrType.IsByRef || clrType.IsPointer || clrType.IsGenericParameter || clrType.ContainsGenericParameters {
            return false
        }
        if clrType.IsArray && clrType.GetElementType() is {} elemClr {
            if !TryResolveConcreteReflectionTypeInImageSet(set, elemClr, out var elemSym) || elemSym == nil {
                return false
            }
            if clrType.IsSZArray {
                symbol = MetadataArrayTypeSymbol(elemSym, isVector: true, ownerImageSet: set)
                return true
            }
            let rank = clrType.GetArrayRank()
            if rank == 1 {
                symbol = MetadataArrayTypeSymbol(elemSym, isVector: false, ownerImageSet: set)
                return true
            }
            symbol = RectangularArrayTypeSymbol.Get(elemSym, rank)
            return true
        }
        if clrType.IsGenericType {
            let openDef = clrType.GetGenericTypeDefinition()
            if !TryResolveOpenMetadataDefInImageSet(set, openDef, out var mdDef) || mdDef == nil {
                return false
            }
            let clrArgs = clrType.GetGenericArguments()
            let argBuilder = ImmutableArray.CreateBuilder[TypeSymbol](clrArgs.Length)
            for clrArg in clrArgs {
                if !TryResolveConcreteReflectionTypeInImageSet(set, clrArg, out var argSym) || argSym == nil {
                    return false
                }
                argBuilder.Add(argSym)
            }
            let ctx = CompilationImportContext(set)
            return MetadataTypeSubstitution.TryConstruct(set, mdDef, argBuilder.MoveToImmutable(), out symbol, ctx) &&
                symbol != nil
        }
        if TryResolveOpenMetadataDefInImageSet(set, clrType, out var nonGenDef) && nonGenDef != nil {
            symbol = nonGenDef
            return true
        }
        return false
    }

    private func TryResolveOpenMetadataDefInImageSet(
        set ReferenceImageSet,
        clrDef Type,
        @NotNullWhen(true) out mdDef MetadataTypeSymbol?
    ) bool {
        mdDef = nil
        let fullName = clrDef.FullName
        if string.IsNullOrEmpty(fullName) {
            return false
        }
        for mod in set.Modules {
            if mod.TryGetDefinition(fullName, out var handle) {
                let candidate = mod.GetTypeSymbol(handle)
                if MetadataDefinitionMatchesReflection(candidate, clrDef) {
                    mdDef = candidate
                    return true
                }
            }
        }
        return false
    }

    private func CombineInferenceVariance(
        outer GenericParameterAttributes,
        inner GenericParameterAttributes
    ) GenericParameterAttributes {
        if outer == GenericParameterAttributes.None || inner == GenericParameterAttributes.None {
            return GenericParameterAttributes.None
        }
        if inner == GenericParameterAttributes.Covariant {
            return outer
        }
        return if outer == GenericParameterAttributes.Covariant {
            GenericParameterAttributes.Contravariant
        } else {
            GenericParameterAttributes.Covariant
        }
    }

    /// Solves the collected exact, lower (covariant), and upper (contravariant) inference bounds for a single
    /// generic method type parameter, preserving strict invariance, source fixed-array lengths, and nested
    /// `#4321` / ADR-0186 nullability contracts while supporting mixed-variance receivers such as
    /// `IGrouping<Action<object>, List<string>>` (`T = string`) and `IGrouping<string, object>` (`T = object`).
    private func TryResolveInferredMethodTypeArgument(
        openMethod MethodInfo,
        typeParams []Type,
        genericParam Type,
        exactBounds List[TypeSymbol],
        lowerBounds List[TypeSymbol],
        upperBounds List[TypeSymbol],
        receiverImageSet ReferenceImageSet?,
        out resolved TypeSymbol?
    ) bool {
        resolved = nil
        if exactBounds.Count == 0 && lowerBounds.Count == 0 && upperBounds.Count == 0 {
            return false
        }
        if exactBounds.Count > 0 {
            var candidate = exactBounds[0]
            for var i = 1; i < exactBounds.Count; i++ {
                if !TryJoinSameRuntimeBound(candidate, exactBounds[i], out var joined) || joined == nil {
                    return false
                }
                candidate = joined
            }
            for lower in lowerBounds {
                if !SatisfiesDirectedBound(lower, candidate, receiverImageSet, allowLiftTargetNullability: false) {
                    return false
                }
            }
            for upper in upperBounds {
                if !SatisfiesDirectedBound(candidate, upper, receiverImageSet, allowLiftTargetNullability: false) {
                    return false
                }
            }
            resolved = candidate
            return true
        }
        // Search both lower and upper bounds as candidate solutions (mirroring `ClrOverloadResolution.TryFixClrInferenceBound`)
        // so receivers like `IGrouping<Action<object>, IGrouping<string, StringBuilder>>` find `T = object`,
        // while still validating every lower and upper bound and preserving nested nullability contracts.
        let candidates = List[TypeSymbol](lowerBounds.Count + upperBounds.Count)
        for b in lowerBounds {
            candidates.Add(b)
        }
        for b in upperBounds {
            candidates.Add(b)
        }
        var best TypeSymbol? = nil
        for var i = 0; i < candidates.Count; i++ {
            var proposed = candidates[i]
            var allSatisfied = true
            for lower in lowerBounds {
                if object.ReferenceEquals(lower, proposed) {
                    continue
                }
                if object.Equals(lower, proposed) || AreSameImportedRuntimeType(lower, proposed) {
                    if TryJoinSameRuntimeBound(proposed, lower, out var joined) && joined != nil {
                        proposed = joined
                    } else if SatisfiesDirectedBound(
                        lower,
                        proposed,
                        receiverImageSet,
                        allowLiftTargetNullability: true
                    ) {
                        proposed = JoinVariantBoundNullability(proposed, lower)
                    } else {
                        allSatisfied = false
                        break
                    }
                } else if SatisfiesDirectedBound(lower, proposed, receiverImageSet, allowLiftTargetNullability: true) {
                    proposed = JoinVariantBoundNullability(proposed, lower)
                } else {
                    allSatisfied = false
                    break
                }
            }
            if !allSatisfied {
                continue
            }
            for upper in upperBounds {
                if object.ReferenceEquals(upper, proposed) {
                    continue
                }
                if !SatisfiesDirectedBound(proposed, upper, receiverImageSet, allowLiftTargetNullability: false) {
                    allSatisfied = false
                    break
                }
            }
            if !allSatisfied {
                continue
            }
            if best is not{} currentBest {
                best = proposed
                continue
            }
            if object.Equals(currentBest, proposed) {
                continue
            }
            // Prefer constraint-satisfying candidates before widening using the same annotation-aware constraint
            // validator as final validation so candidate ranking and final checking never disagree.
            let bestSatisfies = SymbolicCandidateMaySatisfyParameterConstraints(
                openMethod,
                typeParams,
                genericParam,
                currentBest,
                receiverImageSet
            )
            let proposedSatisfies = SymbolicCandidateMaySatisfyParameterConstraints(
                openMethod,
                typeParams,
                genericParam,
                proposed,
                receiverImageSet
            )
            if bestSatisfies && !proposedSatisfies {
                continue
            }
            if proposedSatisfies && !bestSatisfies {
                best = proposed
                continue
            }
            let bestToProposed = SatisfiesDirectedBound(
                currentBest,
                proposed,
                receiverImageSet,
                allowLiftTargetNullability: false
            )
            let proposedToBest = SatisfiesDirectedBound(
                proposed,
                currentBest,
                receiverImageSet,
                allowLiftTargetNullability: false
            )
            if bestToProposed && !proposedToBest {
                best = proposed
            } else if proposedToBest && !bestToProposed {
                // `currentBest` already absorbs `proposed`; keep it.

            } else if bestToProposed && proposedToBest {
                // Mutually conforming candidates (e.g. `Action[string]` <-> `Action[string!]` at a delegate
                // conformance boundary): keep `currentBest`, or join outer nullability if needed.
                if TryJoinSameRuntimeBound(currentBest, proposed, out var joinedMutual) && joinedMutual != nil {
                    best = joinedMutual
                }
            } else if AreSameImportedRuntimeType(currentBest, proposed) {
                if TryJoinSameRuntimeBound(currentBest, proposed, out var joinedBest) && joinedBest != nil {
                    best = joinedBest
                } else {
                    return false
                }
            } else {
                return false
            }
        }
        if best == nil {
            return false
        }
        resolved = best
        return true
    }

    private func ValidateDeferredOpenPatternCheck(
        set ReferenceImageSet,
        openPattern Type,
        actual TypeSymbol,
        variance GenericParameterAttributes,
        bound []TypeSymbol?
    ) bool {
        if !TrySubstituteOpenPatternWithSymbolicArgs(set, openPattern, bound, out var substituted) ||
            substituted == nil {
            return false
        }
        var actualBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(actual)
        var subBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(substituted)
        if actualBare == nil || subBare == nil {
            return false
        }
        if TryNormalizeLegacyImportedToMetadata(set, actual, out var normActual) && normActual != nil {
            actualBare = normActual
        }
        if TryNormalizeLegacyImportedToMetadata(set, substituted, out var normSub) && normSub != nil {
            subBare = normSub
        }
        let ctx = CreateImportContext(set, actualBare)
        if variance == GenericParameterAttributes.Contravariant {
            return MetadataAssignability.IsReferenceTypeForVariance(set, subBare, ctx) &&
                MetadataAssignability.IsAssignableTo(set, subBare, actualBare, ctx, allowNullableLift: false) &&
                IsCovariantNullabilityCompatible(
                    substituted,
                    actual,
                    requireReferenceTypeForVariance: true,
                    fallbackImageSet: set
                )
        }
        if variance == GenericParameterAttributes.Covariant {
            return MetadataAssignability.IsReferenceTypeForVariance(set, actualBare, ctx) &&
                MetadataAssignability.IsAssignableTo(set, actualBare, subBare, ctx, allowNullableLift: false) &&
                IsCovariantNullabilityCompatible(
                    actual,
                    substituted,
                    requireReferenceTypeForVariance: true,
                    fallbackImageSet: set
                )
        }
        return false
    }

    private func TrySubstituteOpenPatternWithSymbolicArgs(
        set ReferenceImageSet,
        clrType Type,
        bound []TypeSymbol?,
        @NotNullWhen(true) out symbol TypeSymbol?
    ) bool {
        symbol = nil
        if clrType.IsByRef || clrType.IsPointer {
            return false
        }
        if clrType.IsGenericParameter && clrType.DeclaringMethod != nil {
            let pos = clrType.GenericParameterPosition
            if pos >= 0 && pos < bound.Length && bound[pos] is {} argSym {
                symbol = argSym
                return true
            }
            return false
        }
        if clrType.IsArray && clrType.GetElementType() is {} elemClr {
            if !TrySubstituteOpenPatternWithSymbolicArgs(set, elemClr, bound, out var elemSym) || elemSym == nil {
                return false
            }
            if clrType.IsSZArray {
                symbol = MetadataArrayTypeSymbol(elemSym, isVector: true, ownerImageSet: set)
                return true
            }
            let rank = clrType.GetArrayRank()
            if rank == 1 {
                symbol = MetadataArrayTypeSymbol(elemSym, isVector: false, ownerImageSet: set)
                return true
            }
            symbol = RectangularArrayTypeSymbol.Get(elemSym, rank)
            return true
        }
        if clrType.IsGenericType {
            let openDef = clrType.GetGenericTypeDefinition()
            if !TryResolveOpenMetadataDefInImageSet(set, openDef, out var mdDef) || mdDef == nil {
                return false
            }
            let clrArgs = clrType.GetGenericArguments()
            let argBuilder = ImmutableArray.CreateBuilder[TypeSymbol](clrArgs.Length)
            for clrArg in clrArgs {
                if !TrySubstituteOpenPatternWithSymbolicArgs(set, clrArg, bound, out var argSym) || argSym == nil {
                    return false
                }
                argBuilder.Add(argSym)
            }
            let ctx = CompilationImportContext(set)
            return MetadataTypeSubstitution.TryConstruct(set, mdDef, argBuilder.MoveToImmutable(), out symbol, ctx) &&
                symbol != nil
        }
        return TryResolveConcreteReflectionTypeInImageSet(set, clrType, out symbol)
    }

    private func SymbolicCandidateMaySatisfyParameterConstraints(
        openMethod MethodInfo,
        typeParams []Type,
        parameterType Type,
        candidate TypeSymbol,
        receiverImageSet ReferenceImageSet?
    ) bool {
        if !parameterType.IsGenericParameter {
            return true
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(candidate)
        if bare == nil {
            return false
        }
        var effectiveSet = receiverImageSet
        if effectiveSet == nil && MetadataTypeSymbolQueries.TryGetOwnerImageSet(bare, out var ownSet) {
            effectiveSet = ownSet
        }
        if effectiveSet == nil {
            return true
        }
        return SatisfiesHandleBackedTypeParameterConstraints(
            effectiveSet,
            openMethod,
            parameterType,
            typeParams,
            ImmutableArray[TypeSymbol?].Empty,
            candidate,
            skipDependentTypeConstraints: true
        )
    }

    private func TryJoinSameRuntimeBound(
        left TypeSymbol,
        right TypeSymbol,
        @NotNullWhen(true) out joined TypeSymbol?
    ) bool {
        joined = nil
        if left.IsValueTypeNullable != right.IsValueTypeNullable {
            return false
        }
        if !object.Equals(left, right) && !AreSameImportedRuntimeType(left, right) {
            return false
        }
        if !HaveSameInnerNullabilityContracts(left, right) {
            return false
        }
        if object.Equals(left, right) || left.ReferenceNullability == right.ReferenceNullability {
            joined = left
            return true
        }
        let common = left.StripReferenceNullability(deep: false)
        joined = TypeSymbol.JoinReferenceNullability(common, left, right)
        return true
    }

    private func SatisfiesDirectedBound(
        from TypeSymbol,
        to TypeSymbol,
        receiverImageSet ReferenceImageSet?,
        allowLiftTargetNullability bool
    ) bool {
        if object.Equals(from, to) || AreSameImportedRuntimeType(from, to) {
            let effectiveTo = if allowLiftTargetNullability {
                JoinVariantBoundNullability(to, from)
            } else {
                to
            }
            return IsCovariantNullabilityCompatible(
                from,
                effectiveTo,
                requireReferenceTypeForVariance: false,
                fallbackImageSet: receiverImageSet
            )
        }
        return IsVariantBoundCompatible(from, to, receiverImageSet, allowLiftTargetNullability)
    }

    private func IsVariantBoundCompatible(
        from TypeSymbol,
        to TypeSymbol,
        receiverImageSet ReferenceImageSet?,
        allowLiftTargetNullability bool
    ) bool {
        var fromBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(from)
        var toBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(to)
        if fromBare == nil || toBare == nil {
            return false
        }
        var imageSet ReferenceImageSet? = nil
        if MetadataTypeSymbolQueries.TryGetOwnerImageSet(fromBare, out var fSet) {
            imageSet = fSet
        } else if MetadataTypeSymbolQueries.TryGetOwnerImageSet(toBare, out var tSet) {
            imageSet = tSet
        } else {
            imageSet = receiverImageSet
        }
        if imageSet == nil {
            return false
        }
        // Normalize legacy `ImportedTypeSymbol` bounds into `imageSet` (preserving annotations and symbolic
        // type arguments) so mixed legacy/metadata bounds participate in variance and assignability checks.
        if TryNormalizeLegacyImportedToMetadata(imageSet, from, out var normFrom) && normFrom != nil {
            fromBare = normFrom
        }
        if TryNormalizeLegacyImportedToMetadata(imageSet, to, out var normTo) && normTo != nil {
            toBare = normTo
        }
        let context = CreateImportContext(imageSet, fromBare)
        if !MetadataAssignability.IsReferenceTypeForVariance(imageSet, fromBare, context) ||
            !MetadataAssignability.IsAssignableTo(imageSet, fromBare, toBare, context, allowNullableLift: false) {
            return false
        }
        let effectiveTo = if allowLiftTargetNullability {
            JoinVariantBoundNullability(to, from)
        } else {
            to
        }
        return IsCovariantNullabilityCompatible(
            from,
            effectiveTo,
            requireReferenceTypeForVariance: true,
            fallbackImageSet: imageSet
        )
    }

    /// Normalizes a legacy `ImportedTypeSymbol` (plain closed, symbolic, or wrapped in a lazy
    /// `NullabilityAnnotatedTypeSymbol`) into a canonical metadata symbol in [`set`](paramref),
    /// preferring annotation-aware element positions over raw symbolic arguments when both exist while
    /// preserving non-erased source type arguments.
    private func TryNormalizeLegacyImportedToMetadata(
        set ReferenceImageSet,
        type TypeSymbol,
        @NotNullWhen(true) out normalized TypeSymbol?
    ) bool {
        normalized = nil
        var annotated = type
        while annotated is MetadataModifiedTypeSymbol mod {
            annotated = mod.Unmodified
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(
            UnwrapModifiersAndAnnotation(annotated) ?? annotated
        )
        if bare is not ImportedTypeSymbol imp {
            return false
        }
        // Normalize legacy arrays (`ImportedTypeSymbol` with `imp.Type.IsArray`) while preserving
        // annotated/symbolic element types, rank, and vector identity instead of rebuilding from raw `imp.Type`.
        if imp.Type.IsArray &&
            TryGetArrayShape(annotated, out var arrElem, out var arrVec, out var arrRank) &&
            arrElem != nil {
            let finalElem = NormalizeLegacyElementPreservingOuterNullability(set, arrElem)
            if arrVec {
                normalized = MetadataArrayTypeSymbol(finalElem, isVector: true, ownerImageSet: set)
                return true
            }
            if arrRank == 1 {
                normalized = MetadataArrayTypeSymbol(finalElem, isVector: false, ownerImageSet: set)
                return true
            }
            normalized = RectangularArrayTypeSymbol.Get(finalElem, arrRank)
            return true
        }
        let openClr = imp.OpenDefinition ?? if imp.Type.IsGenericType {
            imp.Type.GetGenericTypeDefinition()
        } else {
            default(Type?)
        }
        if openClr != nil {
            let hasAnnot = TryGetAnnotatedElementPositionsThroughOuterNullability(annotated, out var annotElems)
            let hasSym = !imp.TypeArguments.IsDefaultOrEmpty
            if hasAnnot || hasSym {
                if TryResolveOpenMetadataDefInImageSet(set, openClr, out var mdDef) && mdDef != nil {
                    var args = ImmutableArray[TypeSymbol].Empty
                    if hasAnnot && hasSym && annotElems.Length == imp.TypeArguments.Length {
                        let merged = ImmutableArray.CreateBuilder[TypeSymbol](annotElems.Length)
                        for var i = 0; i < annotElems.Length; i++ {
                            let symArg = imp.TypeArguments[i]
                            let annotArg = annotElems[i]
                            if AreSameImportedRuntimeType(symArg, annotArg) {
                                merged.Add(annotArg)
                            } else if annotArg.ReferenceNullability == ReferenceNullabilityKind.Nullable &&
                                symArg.ReferenceNullability != ReferenceNullabilityKind.Nullable {
                                merged.Add(
                                    TypeSymbol.JoinReferenceNullability(
                                        symArg.StripReferenceNullability(deep: false),
                                        symArg,
                                        annotArg
                                    )
                                )
                            } else {
                                merged.Add(symArg)
                            }
                        }
                        args = merged.MoveToImmutable()
                    } else if hasAnnot {
                        args = annotElems
                    } else {
                        args = imp.TypeArguments
                    }
                    if args.Length == mdDef.GenericParameters.Length {
                        let ctx = CreateImportContext(set, annotated)
                        return MetadataTypeSubstitution.TryConstruct(set, mdDef, args, out normalized, ctx) &&
                            normalized != nil
                    }
                }
            }
        }
        return TryResolveConcreteReflectionTypeInImageSet(set, imp.Type, out normalized) && normalized != nil
    }

    private func NormalizeLegacyElementPreservingOuterNullability(
        set ReferenceImageSet,
        element TypeSymbol
    ) TypeSymbol {
        if TryNormalizeLegacyImportedToMetadata(set, element, out var normElem) && normElem != nil {
            return TypeSymbol.JoinReferenceNullability(normElem, element, element)
        }
        return element
    }

    private func JoinVariantBoundNullability(wider TypeSymbol, narrower TypeSymbol) TypeSymbol {
        let widerRef = wider.ReferenceNullability
        let narrowerRef = narrower.ReferenceNullability
        if widerRef == narrowerRef {
            return wider
        }
        if narrowerRef == ReferenceNullabilityKind.Nullable && widerRef == ReferenceNullabilityKind.NotNull {
            return TypeSymbol.JoinReferenceNullability(wider.StripReferenceNullability(deep: false), wider, narrower)
        }
        return wider
    }

    private func TryGetAnyArrayElementType(type TypeSymbol, @NotNullWhen(true) out elementType TypeSymbol?) bool {
        if type is MetadataArrayTypeSymbol mdArr {
            elementType = MetadataModifiers.Strip(mdArr.ElementType)
            return true
        }
        if type is ArrayTypeSymbol arr {
            elementType = arr.ElementType
            return true
        }
        if type is SliceTypeSymbol slice {
            elementType = slice.ElementType
            return true
        }
        if type is RectangularArrayTypeSymbol rect {
            elementType = rect.ElementType
            return true
        }
        return TryGetImportedArrayElementType(type, out elementType)
    }

    private func TryGetMatchingGenericArgumentsForClrOpenDef(
        actual TypeSymbol,
        annotatedActual TypeSymbol,
        openDef Type,
        receiverImageSet ReferenceImageSet?,
        out actualArgs ImmutableArray[TypeSymbol]
    ) bool {
        actualArgs = ImmutableArray[TypeSymbol].Empty
        // Project G# structural aliases (tuples including 8+ element rest nesting, function types,
        // sequences, maps, channels) onto their canonical metadata constructions first so nested
        // ValueTuple<T, U> / Func<...> / Action<...> extension inference works uniformly.
        var candidate = actual
        if receiverImageSet != nil &&
            candidate is FunctionTypeSymbol fnCand &&
            TryProjectFunctionAliasPreservingNullability(receiverImageSet, fnCand, out var projFn) &&
            projFn != nil {
            candidate = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(projFn) ?? projFn
        } else if receiverImageSet != nil &&
            (
                candidate is TupleTypeSymbol or
                    SequenceTypeSymbol or
                    AsyncSequenceTypeSymbol or
                    MapTypeSymbol or
                    ChannelTypeSymbol
            ) {
            let projCtx = CreateImportContext(receiverImageSet, candidate)
            if MetadataTypeSubstitution.TryProjectToMetadataShape(
                receiverImageSet,
                candidate,
                out var projected,
                projCtx
            ) &&
                projected != nil {
                candidate = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(projected) ?? projected
            }
        }
        // Normalize legacy `ImportedTypeSymbol` (plain closed, annotated, or symbolic with lazy annotations)
        // into `receiverImageSet` using the shared annotation-preserving normalizer.
        if receiverImageSet != nil &&
            TryNormalizeLegacyImportedToMetadata(receiverImageSet, annotatedActual, out var normLegacy) &&
            normLegacy != nil {
            candidate = normLegacy
        }
        // Resolve built-in special types (e.g. `TypeSymbol.String` -> `System.String` implementing
        // `IEnumerable<char>`, `TypeSymbol.Int32` -> `System.Int32` implementing `IComparable<int>`)
        // through `receiverImageSet` so nested interface/base matching inspects their metadata hierarchy.
        if receiverImageSet != nil && !TryGetMetadataDefinitionAndArgs(candidate, out _, out _, out _) {
            let special = MetadataTypeSubstitution.TryGetBuiltInSpecialType(candidate)
            if special != SpecialType.None {
                let resolvedSpecial = receiverImageSet.WellKnown.Get(special)
                if resolvedSpecial.IsResolved && receiverImageSet.GetTypeSymbol(resolvedSpecial) is {} specialDef {
                    candidate = specialDef
                }
            }
        }
        // 1. Direct handle-backed generic match, or interface/base-class projection.
        if TryGetMetadataDefinitionAndArgs(candidate, out var actualDef, out var directArgs, out var imageSet) {
            if MetadataDefinitionMatchesReflection(actualDef, openDef) {
                actualArgs = directArgs
                return true
            }
            let context = CreateImportContext(imageSet, candidate)
            if openDef.IsInterface {
                for iface in GetAnnotatedAllInterfaces(imageSet, candidate, context) {
                    if TryGetMetadataDefinitionAndArgs(iface, out var ifaceDef, out var ifaceArgs, out _) &&
                        MetadataDefinitionMatchesReflection(ifaceDef, openDef) {
                        actualArgs = ifaceArgs
                        return true
                    }
                }
            } else if openDef.IsClass {
                let baseTypes = GetAnnotatedBaseTypes(imageSet, candidate, context)
                for var i = 1; i < baseTypes.Count; i++ {
                    if TryGetMetadataDefinitionAndArgs(baseTypes[i], out var curDef, out var curArgs, out _) &&
                        MetadataDefinitionMatchesReflection(curDef, openDef) {
                        actualArgs = curArgs
                        return true
                    }
                }
            }
            return false
        }
        // 2. Vector arrays implementing generic collection interfaces (e.g. IEnumerable<T>).
        if openDef.IsInterface &&
            openDef.FullName is GenericIEnumerableFullName or
            "System.Collections.Generic.IReadOnlyList`1" or
            "System.Collections.Generic.IReadOnlyCollection`1" or
            "System.Collections.Generic.IList`1" or
            "System.Collections.Generic.ICollection`1" {
            if candidate is MetadataArrayTypeSymbol{IsVector: true} mdVec {
                actualArgs = ImmutableArray.Create(MetadataModifiers.Strip(mdVec.ElementType))
                return true
            }
            if candidate is ArrayTypeSymbol arr {
                actualArgs = ImmutableArray.Create(arr.ElementType)
                return true
            }
            if candidate is SliceTypeSymbol slice {
                actualArgs = ImmutableArray.Create(slice.ElementType)
                return true
            }
        }
        // 3. Built-in / legacy symbolic generic containers nested inside a handle-backed type.
        if candidate is SequenceTypeSymbol seq && openDef.FullName == GenericIEnumerableFullName {
            actualArgs = ImmutableArray.Create(seq.ElementType)
            return true
        }
        if candidate is AsyncSequenceTypeSymbol aseq && openDef.FullName == GenericIAsyncEnumerableFullName {
            actualArgs = ImmutableArray.Create(aseq.ElementType)
            return true
        }
        if candidate is MapTypeSymbol mapType &&
            openDef.FullName is GenericDictionaryFullName or
            GenericIDictionaryFullName or
            GenericIReadOnlyDictionaryFullName {
            actualArgs = ImmutableArray.Create(mapType.KeyType, mapType.ValueType)
            return true
        }
        if candidate is ImportedTypeSymbol imp && imp.OpenDefinition != nil && ClrTypeUtilities.AreSame(
            imp.OpenDefinition,
            openDef
        ) &&
            !imp.TypeArguments.IsDefaultOrEmpty {
            actualArgs = imp.TypeArguments
            return true
        }
        return false
    }

    private func MatchesSelectedMethodAccessibility(flags MethodAttributes, method MethodInfo) bool {
        let access = flags & MethodAttributes.MemberAccessMask
        if method.IsPublic {
            return access == MethodAttributes.Public
        }
        if method.IsAssembly {
            return access == MethodAttributes.Assembly
        }
        if method.IsFamilyOrAssembly {
            return access == MethodAttributes.FamORAssem
        }
        if method.IsFamily {
            return access == MethodAttributes.Family
        }
        if method.IsFamilyAndAssembly {
            return access == MethodAttributes.FamANDAssem
        }
        return access == MethodAttributes.Public
    }

    /// Resolves the substituted `out` parameter element type of an imported `Deconstruct` method for a
    /// handle-backed receiver (`MetadataTypeSymbol` or `ConstructedMetadataTypeSymbol`), preserving symbolic
    /// source-type arguments and declaration nullability (`CompilationImportContext` + `MetadataNullability`)
    /// instead of reading erased reflection signatures.
    internal func TryGetHandleBackedDeconstructOutParameterType(
        receiverType TypeSymbol?,
        method MethodInfo,
        receiverOffset int32,
        outIndex int32,
        outArity int32,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        elementType = nil
        if receiverType == nil || !IsHandleBacked(receiverType) {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(receiverType)
        if bare == nil {
            return false
        }
        // Instance Deconstruct (receiverOffset == 0): resolve directly across both class bases and
        // substituted interface bases, matching the selected void non-generic MethodInfo (including
        // friend-visible internal methods) by MetadataToken + MVID when available, and apply
        // MetadataNullability with CompilationImportContext.
        if receiverOffset == 0 {
            if !TryGetMetadataDefinitionAndArgs(bare, out _, out _, out var imageSet) {
                return false
            }
            if method.IsGenericMethod || outIndex >= outArity {
                return false
            }
            let context = CreateImportContext(imageSet, bare)
            let methodDecl = method.DeclaringType
            let openMethodDecl = if methodDecl != nil && methodDecl.IsGenericType {
                methodDecl.GetGenericTypeDefinition()
            } else {
                methodDecl
            }
            let selectedToken = TryGetMethodMetadataToken(method)
            let selectedMvid = TryReadMethodModuleMvid(method)

            // Collect receiver itself, its annotation-aware substituted base-class chain, and all
            // annotation-aware substituted interfaces (e.g. `IChild<T> : IParent<string?>`).
            let candidateTypes = List[TypeSymbol]()
            for baseLevel in GetAnnotatedBaseTypes(imageSet, bare, context) {
                candidateTypes.Add(baseLevel)
            }
            for iface in GetAnnotatedAllInterfaces(imageSet, bare, context) {
                candidateTypes.Add(iface)
            }

            for curBare in candidateTypes {
                if !TryGetMetadataDefinitionAndArgs(curBare, out var curDef, out var curArgs, out _) {
                    continue
                }
                if openMethodDecl == nil ||
                    (
                        MetadataDefinitionMatchesReflection(curDef, openMethodDecl) &&
                            (
                                methodDecl == nil ||
                                    methodDecl.IsGenericTypeDefinition ||
                                    TypeSymbol.ContainsSameCompilationUserType(curBare) ||
                                    TypeSymbol.ContainsTypeParameter(curBare) ||
                                    MetadataTypeMatchesReflection(curBare, methodDecl)
                            )
                    ) {
                    let curMvid = TryReadModuleMvid(curDef.Module)
                    let requireExactToken = selectedToken != 0 &&
                        selectedMvid != Guid.Empty &&
                        curMvid != Guid.Empty &&
                        curMvid == selectedMvid
                    var fallbackCandidate MetadataMethodSymbol? = nil
                    var fallbackAmbiguous = false
                    for candidate in curDef.GetMethods("Deconstruct") {
                        let flags = candidate.Flags
                        if (flags & MethodAttributes.Static) != 0 {
                            continue
                        }
                        if !candidate.GenericParameters.Parameters.IsEmpty {
                            continue
                        }
                        if !MetadataTypeSymbolQueries.IsVoidType(
                            MetadataModifiers.Strip(candidate.Signature.ReturnType)
                        ) {
                            continue
                        }
                        if candidate.Signature.Parameters.Length != outArity {
                            continue
                        }
                        var allOutByRef = true
                        for p in candidate.Signature.Parameters {
                            if (p.Attributes & ParameterAttributes.Out) == 0 || MetadataModifiers.Strip(
                                p.Type
                            ) is not ByRefTypeSymbol {
                                allOutByRef = false
                                break
                            }
                        }
                        if !allOutByRef {
                            continue
                        }
                        if requireExactToken {
                            if MetadataTokens.GetToken(candidate.Handle) == selectedToken {
                                elementType = ExtractDeconstructOutType(candidate, curArgs, outIndex, context)
                                return true
                            }
                            continue
                        }
                        if !MatchesSelectedMethodAccessibility(flags, method) {
                            continue
                        }
                        if fallbackCandidate == nil {
                            fallbackCandidate = candidate
                        } else {
                            fallbackAmbiguous = true
                        }
                    }
                    if fallbackCandidate != nil && !fallbackAmbiguous {
                        elementType = ExtractDeconstructOutType(fallbackCandidate, curArgs, outIndex, context)
                        return true
                    }
                }
            }
            return false
        }
        // Extension Deconstruct (receiverOffset == 1): recursively unify the open generic extension
        // method's receiver parameter against the handle-backed receiver and project through
        // MemberLookup.GetClrOpenParameterPointeeTypeSymbol to preserve declared nullability (e.g. out T?).
        if receiverOffset == 1 &&
            outIndex < outArity &&
            TryInferHandleBackedExtensionDeconstructTypeArguments(
                receiverType,
                method,
                outArity,
                out var openMethod,
                out var methodTypeArgs
            ) {
            let openParams = openMethod.GetParameters()
            elementType = MemberLookup.GetClrOpenParameterPointeeTypeSymbol(
                openParams[outIndex + 1],
                openDefinition: nil,
                typeArguments: ImmutableArray[TypeSymbol].Empty,
                openMethod: openMethod,
                methodTypeArguments: methodTypeArgs
            )
            return true
        }
        return false
    }

    private func ExtractDeconstructOutType(
        candidate MetadataMethodSymbol,
        curArgs ImmutableArray[TypeSymbol],
        outIndex int32,
        context CompilationImportContext
    ) TypeSymbol {
        let (_, substParams) = MetadataNullability.ApplyMethodSignature(candidate, curArgs, context)
        var outType = MetadataModifiers.Strip(substParams[outIndex].Type)
        if outType is ByRefTypeSymbol byRef {
            outType = MetadataModifiers.Strip(byRef.PointeeType)
        }
        return outType
    }

    private func TryGetMethodMetadataToken(method MethodInfo) int32 {
        try {
            return method.MetadataToken
        } catch (Exception) {
            return 0
        }
    }

    private func TryReadMethodModuleMvid(method MethodInfo) Guid {
        try {
            return method.Module.ModuleVersionId
        } catch (Exception) {
            return Guid.Empty
        }
    }

    /// Resolves a reflection (cref:Type) for `BoundScope.TryCreateSemanticAggregate`.
    internal func TryGetSemanticAggregateReflectionType(
        type TypeSymbol?,
        references ReferenceResolver?,
        @NotNullWhen(true) out clrType Type?
    ) bool {
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out clrType) {
            return true
        }
        return MetadataTypeSymbolQueries.TryGetReflectionType(type, references, out clrType, allowSymbolicErasure: true)
    }

    /// Tells whether an imported or built-in type is a plain non-generic class or scalar
    /// (for ADR-0208 by-reference alias non-overlap analysis).
    internal func IsImportedPlainClassOrScalar(type TypeSymbol) bool {
        if type is TypeParameterSymbol or InterfaceSymbol {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if TryGetMetadataDefinitionAndArgs(bare, out var def, out var args, out _) {
            let special = MetadataTypeSubstitution.TryGetSpecialType(def.Module.Set, bare)
            if IsCorePrimitiveStringOrObjectSpecialType(special) {
                return true
            }
            return bare is MetadataTypeSymbol && !def.Kinds.IsValueType && def.GenericParameters.IsEmpty && args.IsEmpty
        }
        if bare is MetadataArrayTypeSymbol or MetadataFunctionPointerTypeSymbol {
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) {
            if clr.IsPrimitive || ClrTypeInspector.IsSameAs(clr, typeof(string)) || ClrTypeInspector.IsSameAs(
                clr,
                typeof(object)
            ) {
                return true
            }
            return type is ImportedTypeSymbol &&
                !clr.IsValueType &&
                !clr.IsGenericType &&
                !clr.IsArray &&
                !clr.IsByRef &&
                !clr.IsPointer
        }
        return false
    }

    private func IsCorePrimitiveStringOrObjectSpecialType(special SpecialType) bool -> switch special {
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
        SpecialType.IntPtr,
        SpecialType.UIntPtr,
        SpecialType.String,
        SpecialType.Object: true
        default: false
    }

    private func IsCorePrimitiveSpecialType(special SpecialType) bool -> switch special {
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
        SpecialType.IntPtr,
        SpecialType.UIntPtr: true
        default: false
    }

    /// Tells whether [`type`](paramref) is an imported/built-in primitive, enum, or pointer type.
    internal func IsPrimitiveEnumOrPointer(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if bare is PointerTypeSymbol {
            return true
        }
        if TryGetMetadataDefinitionAndArgs(bare, out var def, out _, out _) {
            if def.Kinds.IsEnum {
                return true
            }
            return IsCorePrimitiveSpecialType(MetadataTypeSubstitution.TryGetSpecialType(def.Module.Set, bare))
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) &&
            (clr.IsPrimitive || clr.IsEnum || clr.IsPointer)
    }

    /// Tells whether [`type`](paramref) is an imported/built-in primitive, enum, or `System.Decimal`.
    internal func IsPrimitiveEnumOrDecimal(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare == nil {
            return false
        }
        if object.ReferenceEquals(bare, TypeSymbol.Decimal) {
            return true
        }
        if TryGetMetadataDefinitionAndArgs(bare, out var def, out _, out _) {
            if def.Kinds.IsEnum || IsCoreLibraryDefinition(def, DecimalFullName) {
                return true
            }
            return IsCorePrimitiveSpecialType(MetadataTypeSubstitution.TryGetSpecialType(def.Module.Set, bare))
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) &&
            (clr.IsPrimitive || clr.IsEnum || ClrTypeInspector.IsSameAs(clr, typeof(decimal)))
    }

    /// Tells whether [`type`](paramref) is core-library `System.Index` or `System.Range`.
    internal func IsCoreIndexOrRangeType(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            return IsCoreLibraryDefinition(md, IndexFullName) || IsCoreLibraryDefinition(md, RangeFullName)
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) &&
            (ClrTypeInspector.IsSameAs(clr, typeof(Index)) || ClrTypeInspector.IsSameAs(clr, typeof(Range)))
    }

    /// Tells whether [`type`](paramref) is core-library `System.Index`.
    internal func IsCoreIndexType(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            return IsCoreLibraryDefinition(md, IndexFullName)
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) && ClrTypeUtilities.AreSame(
            clr,
            typeof(Index)
        )
    }

    // -------------------------------------------------------------------------
    // StatementBinder.NarrowingLoops: ADR-0213 region analysis queries
    // -------------------------------------------------------------------------

    /// Tells whether [`type`](paramref) contains open generic parameters across source, handle-backed,
    /// and legacy reflection representations.
    internal func ContainsOpenGenericParameters(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        if TypeSymbol.ContainsTypeParameter(type) {
            return true
        }
        let bare = UnwrapModifiersAndPlatformKeepingStatedNullable(type)
        if bare == nil {
            return false
        }
        if bare.TryGetStatedNullableUnderlying(out var inner) {
            return ContainsOpenGenericParameters(inner)
        }
        if bare is MetadataTypeSymbol md {
            return !md.GenericParameters.IsEmpty
        }
        if bare is ConstructedMetadataTypeSymbol constructed {
            for arg in constructed.TypeArguments {
                if ContainsOpenGenericParameters(arg) {
                    return true
                }
            }
            return false
        }
        if bare is MetadataArrayTypeSymbol arr {
            return ContainsOpenGenericParameters(arr.ElementType)
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) && clr.ContainsGenericParameters
    }

    /// Tells whether [`type`](paramref) represents value-type `System.Nullable<V>`.
    internal func IsValueTypeNullable(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        if type.IsValueTypeNullable {
            return true
        }
        let stripped = UnwrapModifiersAndPlatformKeepingStatedNullable(type)
        if stripped != nil && MetadataTypeSymbolQueries.TryGetOwnerImageSet(stripped, out var imageSet) {
            return MetadataAssignability.TryGetValueNullableUnderlying(imageSet, stripped, out _)
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) &&
            NullableLifting.IsValueTypeNullableClr(clr)
    }

    /// Tells whether [`type`](paramref) is `System.Array`.
    internal func IsSystemArrayType(type TypeSymbol?) bool {
        if type == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataTypeSymbol md {
            return IsCoreLibraryDefinition(md, ArrayFullName)
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) && string.Equals(
            clr.FullName,
            ArrayFullName,
            StringComparison.Ordinal
        )
    }

    /// Extracts the open generic definition full name (when generic) or simple CLR full name.
    internal func TryGetOpenOrSimpleFullName(type TypeSymbol?, @NotNullWhen(true) out fullName string?) bool {
        if MetadataTypeSymbolQueries.TryGetGenericDefinitionFullName(type, out fullName) {
            return true
        }
        return MetadataTypeSymbolQueries.TryGetFullName(type, out fullName)
    }

    /// Extracts the element type of an imported CLR array symbol (handle-backed or legacy).
    internal func TryGetImportedArrayElementType(
        type TypeSymbol?,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        elementType = nil
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is MetadataArrayTypeSymbol mdArr {
            elementType = MetadataModifiers.Strip(mdArr.ElementType)
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(bare, out var clr) &&
            clr.IsArray &&
            clr.GetElementType() is {} elemClr {
            elementType = TypeSymbol.FromClrTypeWithoutNullability(elemClr, NullabilityFreeReason.ResolvedTypeName)
            return true
        }
        return false
    }

    /// Extracts the type arguments of a constructed imported generic type (handle-backed or legacy).
    internal func TryGetImportedGenericArguments(type TypeSymbol?, out typeArguments ImmutableArray[TypeSymbol]) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is ConstructedMetadataTypeSymbol constructed && !constructed.TypeArguments.IsDefaultOrEmpty {
            typeArguments = constructed.TypeArguments
            return true
        }
        if bare is ImportedTypeSymbol imp {
            if !imp.TypeArguments.IsDefaultOrEmpty {
                typeArguments = imp.TypeArguments
                return true
            }
            if MetadataTypeSymbolQueries.TryGetLegacyClrType(imp, out var closedClr) && closedClr.IsGenericType {
                let clrArgs = closedClr.GetGenericArguments()
                if clrArgs.Length > 0 {
                    let builder = ImmutableArray.CreateBuilder[TypeSymbol](clrArgs.Length)
                    for argClr in clrArgs {
                        builder.Add(
                            TypeSymbol.FromClrTypeWithoutNullability(argClr, NullabilityFreeReason.ResolvedTypeName)
                        )
                    }
                    typeArguments = builder.MoveToImmutable()
                    return true
                }
            }
        }
        typeArguments = ImmutableArray[TypeSymbol].Empty
        return false
    }

    /// Tells whether [`type`](paramref) is an imported interface or unsealed reference class
    /// (handle-backed or legacy).
    internal func IsImportedInterfaceOrUnsealedClass(type TypeSymbol?) bool {
        if TryGetMetadataDefinitionAndArgs(type, out var def, out _, out _) {
            return def.IsInterface || (!def.Kinds.IsSealed && !def.Kinds.IsValueType)
        }
        return type is ImportedTypeSymbol && MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) &&
            (clr.IsInterface || (!clr.IsSealed && !clr.IsValueType))
    }

    /// Tells whether [`type`](paramref) is a sealed non-interface imported type (handle-backed or legacy).
    internal func IsImportedSealedNonInterfaceType(type TypeSymbol?, reflectionType(Type) -> Type?) bool {
        if TryGetMetadataDefinitionAndArgs(type, out var def, out _, out _) {
            return def.Kinds.IsSealed && !def.IsInterface
        }
        return MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) &&
            reflectionType(clr) is {} reflected &&
            reflected.IsSealed &&
            !reflected.IsInterface
    }

    /// Extracts the ordinal of an imported method generic type parameter (handle-backed or legacy).
    internal func TryGetImportedMethodGenericParameterPosition(type TypeSymbol?, out position int32) bool {
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare is TypeParameterSymbol tp && tp.OwnerImageSet != nil && tp.IsMethodTypeParameter {
            position = tp.Ordinal
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) &&
            clr.IsGenericParameter &&
            clr.DeclaringMethod != nil {
            position = clr.GenericParameterPosition
            return true
        }
        position = -1
        return false
    }

    /// Constructs a generic imported type from [`baseType`](paramref) and [`args`](paramref).
    internal func TryConstructGenericImportedType(
        baseType TypeSymbol,
        args ImmutableArray[TypeSymbol],
        @NotNullWhen(true) out constructed TypeSymbol?
    ) bool {
        constructed = nil
        if TryGetMetadataDefinitionAndArgs(baseType, out var def, out _, out var imageSet) {
            if def.GenericParameters.Length == args.Length {
                var allIndependent = true
                for arg in args {
                    if !imageSet.IsConsumerIndependent(arg) {
                        allIndependent = false
                        break
                    }
                }
                let context = if allIndependent {
                    default(CompilationImportContext?)
                } else {
                    CompilationImportContext(imageSet)
                }
                return MetadataTypeSubstitution.TryConstruct(imageSet, def, args, out constructed, context)
            }
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(baseType, out var clr) {
            let openClr = if clr.IsGenericTypeDefinition {
                clr
            } else if clr.IsGenericType {
                clr.GetGenericTypeDefinition()
            } else {
                default(Type?)
            }
            if openClr != nil && openClr.GetGenericArguments().Length == args.Length {
                constructed = ImportedTypeSymbol.GetConstructed(openClr, openClr, args)
                return true
            }
        }
        return false
    }

    /// Tells whether a literal of CLR type [`literalTypeName`](paramref) is an instance of [`target`](paramref).
    internal func LiteralKeepsItsValue(literalTypeName string?, target TypeSymbol) bool {
        if literalTypeName == nil {
            return false
        }
        var targetFullName string? = nil
        if TryGetMetadataDefinitionAndArgs(target, out var def, out var args, out _) {
            if !def.GenericParameters.IsEmpty || !args.IsEmpty || !def.Module.IsCoreLibrary {
                return false
            }
            targetFullName = def.FullName
        } else if MetadataTypeSymbolQueries.TryGetLegacyClrType(target, out var targetClr) {
            if targetClr.IsGenericType {
                return false
            }
            targetFullName = targetClr.FullName
        } else {
            return false
        }
        if targetFullName == nil {
            return false
        }
        let literalType = Type.GetType(literalTypeName)
        if literalType == nil {
            return false
        }
        var current Type? = literalType
        while current != nil {
            if current.FullName == targetFullName {
                return true
            }
            current = current.BaseType
        }
        for contract in literalType.GetInterfaces() {
            if !contract.IsGenericType && contract.FullName == targetFullName {
                return true
            }
        }
        return false
    }

    /// Tells whether [`type`](paramref) is a modeled trusted framework type with no unmodeled callbacks
    /// or mutable public/family static fields (handle-backed or legacy).
    internal func IsModeledFrameworkTypeSymbol(
        type TypeSymbol?,
        references ReferenceResolver?,
        hasUnmodeledCallbacks(string) -> bool,
        legacyCheck(Type?, string) -> bool
    ) bool {
        if type == nil {
            return false
        }
        if TryGetMetadataDefinitionAndArgs(type, out var def, out _, out _) {
            var root = def
            while root.EnclosingType is {} enclosing {
                root = enclosing
            }
            if !IsTrustedMetadataModule(root.Module, references) {
                return false
            }
            let fullName = root.FullName
            if hasUnmodeledCallbacks(fullName) {
                return false
            }
            let ns = root.Namespace
            if ns != "System" && !ns.StartsWith("System.", StringComparison.Ordinal) {
                return false
            }
            for field in def.Fields {
                let attrs = field.Flags
                if (attrs & FieldAttributes.Static) == 0 {
                    continue
                }
                if (attrs & FieldAttributes.InitOnly) != 0 || (attrs & FieldAttributes.Literal) != 0 {
                    continue
                }
                let access = attrs & FieldAttributes.FieldAccessMask
                if access == FieldAttributes.Public ||
                    access == FieldAttributes.Family ||
                    access == FieldAttributes.FamORAssem {
                    return false
                }
            }
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) {
            return legacyCheck(clr, clr.FullName ?? "")
        }
        return false
    }

    private func IsTrustedMetadataModule(module MetadataModule, references ReferenceResolver?) bool {
        if references != nil {
            // Try bridging a type from this module to check the resolver's exact targeting-pack policy.
            let reader = module.Reader
            for handle in reader.TypeDefinitions {
                let def = module.GetTypeSymbol(handle)
                if def != nil && !string.IsNullOrEmpty(def.FullName) &&
                    def.FullName != "<Module>" &&
                    references.TryResolveMetadataType(def, out var resolved) && resolved != nil {
                    return references.IsTrustedEffectAssemblyForResolver(resolved.Assembly)
                }
            }
        }
        return module.IsCoreLibrary
    }

    /// Computes stored comparer contract bitmask for [`receiverType`](paramref) (handle-backed or legacy).
    internal func GetStoredComparerKindsForSymbol(
        receiverType TypeSymbol?,
        comparerContractKindByName(string) -> int32,
        legacyStoredComparerKinds(Type) -> int32
    ) int32 {
        if receiverType == nil {
            return 0
        }
        if TryGetMetadataDefinitionAndArgs(receiverType, out var rootDef, out _, out var imageSet) {
            var stored = 0
            let pending = Stack[MetadataTypeSymbol]()
            let seen = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
            pending.Push(rootDef)
            while pending.Count > 0 {
                let current = pending.Pop()
                if !seen.Add(current) {
                    continue
                }
                for field in current.Fields {
                    if (field.Flags & FieldAttributes.Static) != 0 {
                        continue
                    }
                    let fType = MetadataModifiers.Strip(field.FieldType)
                    if TryGetOpenOrSimpleFullName(fType, out var fieldFullName) {
                        stored |= comparerContractKindByName(fieldFullName)
                    }
                    if fType is not MetadataArrayTypeSymbol &&
                        TryGetMetadataDefinitionAndArgs(fType, out var fieldDef, out _, out _) &&
                        fieldDef.Namespace.StartsWith("System.Collections", StringComparison.Ordinal) {
                        pending.Push(fieldDef)
                    }
                }
            }
            return stored
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(receiverType, out var clr) {
            return legacyStoredComparerKinds(clr)
        }
        return 0
    }

    /// Extracts the definition, type arguments, and substituted instance field types of a handle-backed
    /// value struct (excluding primitives, enums, `Decimal`, `IntPtr`, `UIntPtr`) for `WrittenLocationMayHoldRoot`.
    internal func TryGetHandleBackedValueStructFields(
        type TypeSymbol?,
        @NotNullWhen(true) out definition MetadataTypeSymbol?,
        out typeArgs ImmutableArray[TypeSymbol],
        out fieldTypes List[TypeSymbol]?
    ) bool {
        definition = nil
        typeArgs = ImmutableArray[TypeSymbol].Empty
        fieldTypes = nil
        if !TryGetMetadataDefinitionAndArgs(type, out var def, out var args, out var imageSet) ||
            !def.Kinds.IsValueType {
            return false
        }
        definition = def
        typeArgs = args
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)!!
        if def.Kinds.IsEnum ||
            IsCorePrimitiveSpecialType(MetadataTypeSubstitution.TryGetSpecialType(imageSet, bare)) ||
            IsCoreLibraryDefinition(def, DecimalFullName) ||
            IsCoreLibraryDefinition(def, IntPtrFullName) ||
            IsCoreLibraryDefinition(def, UIntPtrFullName) {
            return true
        }
        let context = CreateImportContext(imageSet, bare)
        let list = List[TypeSymbol]()
        for field in def.Fields {
            if (field.Flags & FieldAttributes.Static) != 0 {
                continue
            }
            let rawFieldType = MetadataModifiers.Strip(field.FieldType)
            if TryGetMetadataDefinitionAndArgs(rawFieldType, out var rawDef, out _, out _) &&
                MetadataTypeSymbolQueries.AreSameDefinition(rawDef, def) {
                continue
            }
            list.Add(MetadataNullability.ApplyFieldType(field, args, context))
        }
        fieldTypes = list
        return true
    }

    /// Tells whether [`type`](paramref) matches or implements [`targetOpenInterface`](paramref).
    internal func TypeMatchesOrImplementsClrInterface(
        type TypeSymbol?,
        targetOpenInterface Type,
        legacyCheck(Type?, Type) -> bool
    ) bool {
        if type == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare != nil && MetadataTypeSymbolQueries.TryGetOwnerImageSet(bare, out var imageSet) {
            if TryGetMetadataDefinitionAndArgs(bare, out var def, out _, out _) &&
                MetadataDefinitionMatchesReflection(def, targetOpenInterface) {
                return true
            }
            let context = CreateImportContext(imageSet, bare)
            for iface in MetadataAssignability.GetAllInterfaces(imageSet, bare, context) {
                if TryGetMetadataDefinitionAndArgs(iface, out var ifaceDef, out _, out _) &&
                    MetadataDefinitionMatchesReflection(ifaceDef, targetOpenInterface) {
                    return true
                }
            }
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) {
            return legacyCheck(clr, targetOpenInterface)
        }
        return false
    }

    /// Tells whether [`type`](paramref) derives from [`targetOpenClass`](paramref).
    internal func TypeDerivesFromClrClass(
        type TypeSymbol?,
        targetOpenClass Type,
        legacyCheck(Type?, Type) -> bool
    ) bool {
        if type == nil {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if bare != nil && MetadataTypeSymbolQueries.TryGetOwnerImageSet(bare, out var imageSet) {
            let context = CreateImportContext(imageSet, bare)
            let visited = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
            var current TypeSymbol? = if bare is MetadataArrayTypeSymbol {
                imageSet.GetTypeSymbol(imageSet.WellKnown.Get(SpecialType.Array))
            } else {
                bare
            }
            while current != nil {
                let curBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(current)
                if curBare == nil || !visited.Add(curBare) ||
                    !TryGetMetadataDefinitionAndArgs(curBare, out var curDef, out _, out _) {
                    break
                }
                if MetadataDefinitionMatchesReflection(curDef, targetOpenClass) {
                    return true
                }
                current = MetadataTypeSubstitution.GetSubstitutedBaseType(imageSet, curBare, context)
            }
            return false
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(type, out var clr) {
            return legacyCheck(clr, targetOpenClass)
        }
        return false
    }

    /// Checks whether a handle-backed type declares or inherits any public member named [`member`](paramref).
    internal func TryDeclaresMetadataMember(type TypeSymbol?, member string, out declares bool) bool {
        declares = false
        if !TryGetMetadataDefinitionAndArgsIncludingValueNullable(type, out var firstDef, out _, out var imageSet) {
            return false
        }
        let context = CreateImportContext(imageSet, type)
        if firstDef.HasMemberNamed(member) {
            declares = true
            return true
        }
        var current TypeSymbol? = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)
        if !TryGetMetadataDefinitionAndArgs(current, out _, out _, out _) {
            current = firstDef.BaseType
        } else {
            current = MetadataTypeSubstitution.GetSubstitutedBaseType(imageSet, current!!, context)
        }
        let visited = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        while current != nil {
            let curBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(current)
            if curBare == nil || !visited.Add(curBare) ||
                !TryGetMetadataDefinitionAndArgs(curBare, out var curDef, out _, out _) {
                break
            }
            if curDef.HasMemberNamed(member) {
                declares = true
                return true
            }
            current = MetadataTypeSubstitution.GetSubstitutedBaseType(imageSet, curBare, context)
        }
        return true
    }

    /// Computes member-shape bitmask (`1` = method, `2` = value) directly from handle-backed metadata,
    /// preserving `ClrTypeShapeCore`'s delegate-invocation classification (`Invoke`/`BeginInvoke`/`DynamicInvoke` -> `2`).
    internal func TryGetMetadataMemberShape(type TypeSymbol?, member string, out shape int32) bool {
        shape = 0
        if !TryGetMetadataDefinitionAndArgsIncludingValueNullable(type, out var firstDef, out _, out var imageSet) {
            return false
        }
        if IsImportedDelegateType(type) && (member is "Invoke" or "BeginInvoke" or "DynamicInvoke") {
            shape = 2
            return true
        }
        let context = CreateImportContext(imageSet, type)
        let queue = Queue[TypeSymbol]()
        let seen = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(type)!!
        if TryGetMetadataDefinitionAndArgs(bare, out _, out _, out _) {
            queue.Enqueue(bare)
        } else {
            queue.Enqueue(firstDef)
        }
        if firstDef.IsInterface && imageSet.GetTypeSymbol(imageSet.WellKnown.Get(SpecialType.Object)) is {} objectDef {
            queue.Enqueue(objectDef)
        }
        while queue.Count > 0 {
            let cur = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(queue.Dequeue())
            if !TryGetMetadataDefinitionAndArgs(cur, out var curDef, out _, out _) || !seen.Add(curDef) {
                continue
            }
            if !curDef.GetMethods(member).IsEmpty {
                shape |= 1
            }
            if !curDef.GetFields(member).IsEmpty ||
                !curDef.GetProperties(member).IsEmpty ||
                !curDef.GetEvents(member).IsEmpty {
                shape |= 2
            }
            if MetadataTypeSubstitution.GetSubstitutedBaseType(imageSet, cur!!, context) is {} nextBase {
                queue.Enqueue(nextBase)
            }
            if curDef.IsInterface {
                for iface in MetadataTypeSubstitution.GetSubstitutedDirectInterfaces(imageSet, cur!!, context) {
                    queue.Enqueue(iface)
                }
            }
        }
        return true
    }

    /// Resolves a reflection (cref:Type) for ADR-0213 region analysis, taking the zero-allocation legacy
    /// fast path for legacy symbols and MVID-bridging handle-backed symbols through [`references`](paramref).
    internal func TryGetClrTypeForRegionAnalysis(
        symbol TypeSymbol?,
        references ReferenceResolver?,
        @NotNullWhen(true) out clrType Type?,
        preferOpenDefinition bool = false
    ) bool {
        clrType = nil
        if symbol == nil {
            return false
        }
        if preferOpenDefinition && symbol is ImportedTypeSymbol imported && imported.OpenDefinition is {} openDef {
            clrType = openDef
            return true
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(symbol, out var legacyClr) {
            clrType = legacyClr
            return true
        }
        if preferOpenDefinition && TryGetMetadataDefinitionAndArgs(symbol, out var def, out _, out _) {
            if MetadataTypeSymbolQueries.TryResolveMetadataDefinitionReflectionType(def, references, out var openClr) {
                clrType = openClr
                return true
            }
        }
        return MetadataTypeSymbolQueries.TryGetReflectionType(
            symbol,
            references,
            out clrType,
            allowSymbolicErasure: true
        )
    }

    /// Resolves a reflection (cref:Type) from a `TypeSymbol`, returning `nil` when unavailable.
    internal func GetClrTypeOrNull(
        symbol TypeSymbol?,
        references ReferenceResolver?,
        preferOpenDefinition bool = false
    ) Type? -> if TryGetClrTypeForRegionAnalysis(symbol, references, out var clrType, preferOpenDefinition) {
        clrType
    } else {
        nil
    }

    /// Resolves a handle-backed field or parameterless property type by name, if [`receiverType`](paramref)
    /// is handle-backed and declares/inherits it.
    internal func TryGetMetadataMemberType(
        receiverType TypeSymbol?,
        memberName string,
        @NotNullWhen(true) out memberType TypeSymbol?
    ) bool {
        memberType = nil
        if !TryGetMetadataDefinitionAndArgsIncludingValueNullable(
            receiverType,
            out var firstDef,
            out var firstArgs,
            out var imageSet
        ) {
            return false
        }
        let context = CreateImportContext(imageSet, receiverType)
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(receiverType)
        // Walk annotation-aware base types so inherited generic base annotations (e.g. `Derived : Base<string?>`
        // with inherited `T Value`) preserve `#4321` nullability.
        let levels = List[(MetadataTypeSymbol, ImmutableArray[TypeSymbol])]()
        if bare != nil && TryGetMetadataDefinitionAndArgs(bare, out _, out _, out _) {
            for level in GetAnnotatedBaseTypes(imageSet, bare, context) {
                if TryGetMetadataDefinitionAndArgs(level, out var levelDef, out var levelArgs, out _) {
                    levels.Add((levelDef, levelArgs))
                }
            }
        } else {
            levels.Add((firstDef, firstArgs))
            if firstDef.BaseType is {} firstBase {
                for level in GetAnnotatedBaseTypes(imageSet, firstBase, context) {
                    if TryGetMetadataDefinitionAndArgs(level, out var levelDef, out var levelArgs, out _) {
                        levels.Add((levelDef, levelArgs))
                    }
                }
            }
        }
        for var levelIndex = 0; levelIndex < levels.Count; levelIndex++ {
            let (curDef, curArgs) = levels[levelIndex]
            let isDirect = levelIndex == 0
            for field in curDef.GetFields(memberName) {
                if !isDirect && !IsInheritedFieldVisible(field) {
                    continue
                }
                memberType = MetadataNullability.ApplyFieldType(field, curArgs, context)
                return true
            }
            for prop in curDef.GetProperties(memberName) {
                if !prop.Signature.Parameters.IsEmpty {
                    continue
                }
                if !isDirect && !IsInheritedPropertyVisible(curDef, prop) {
                    continue
                }
                let pType = MetadataNullability.ApplyPropertyType(prop, curArgs, context)
                memberType = if pType is ByRefTypeSymbol byRef {
                    byRef.PointeeType
                } else {
                    pType
                }
                return true
            }
        }
        return false
    }

    private func IsInheritedFieldVisible(field MetadataFieldSymbol) bool {
        let access = field.Flags & FieldAttributes.FieldAccessMask
        return access != FieldAttributes.Private && access != FieldAttributes.PrivateScope
    }

    private func IsInheritedMethodVisible(def MetadataTypeSymbol, handle MethodDefinitionHandle) bool {
        if handle.IsNil {
            return false
        }
        let flags = def.Module.Reader.GetMethodDefinition(handle).Attributes
        let access = flags & MethodAttributes.MemberAccessMask
        return access != MethodAttributes.Private && access != MethodAttributes.PrivateScope
    }

    private func IsInheritedPropertyVisible(def MetadataTypeSymbol, prop MetadataPropertySymbol) bool ->
    IsInheritedMethodVisible(def, prop.Getter) || IsInheritedMethodVisible(def, prop.Setter)

    /// Resolves a handle-backed indexer element type when [`receiverType`](paramref) is handle-backed.
    /// Resolves the element type of well-known BCL generic collection/dictionary definitions using positional
    /// generic arguments. Arbitrary generic collections (such as `KeyedCollection<TKey, TItem>`) are NOT
    /// matched here so callers resolve their substituted indexer or enumerable element type instead.
    internal func TryGetKnownCollectionElementType(
        type TypeSymbol?,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        elementType = nil
        if type == nil || !TryGetImportedGenericArguments(type, out var genArgs) || genArgs.IsDefaultOrEmpty {
            return false
        }
        if !TryGetOpenOrSimpleFullName(type, out var openName) {
            return false
        }
        // Require trusted framework/corelib provenance for handle-backed symbols so non-BCL namesakes
        // fall through to indexer lookup.
        if TryGetMetadataDefinitionAndArgs(type, out var def, out _, out _) &&
            !def.Module.IsCoreLibrary &&
            !HasTrustedFrameworkPublicKeyToken(def.Module.Identity.PublicKeyToken.AsSpan()) {
            return false
        }
        switch openName {
            case "System.Collections.Generic.Dictionary`2" or
                "System.Collections.Generic.IDictionary`2" or
                "System.Collections.Generic.IReadOnlyDictionary`2" or
                "System.Collections.Generic.SortedDictionary`2" or
                "System.Collections.Generic.SortedList`2" or
                "System.Collections.Concurrent.ConcurrentDictionary`2" or
                "System.Collections.Immutable.ImmutableDictionary`2" or
                "System.Collections.Immutable.IImmutableDictionary`2" or
                "System.Collections.Immutable.ImmutableSortedDictionary`2" {
                if genArgs.Length >= 2 {
                    elementType = genArgs[1]
                    return true
                }
                return false
            }
            case "System.Collections.Generic.List`1" or
                "System.Collections.Generic.IList`1" or
                "System.Collections.Generic.IReadOnlyList`1" or
                "System.Collections.Generic.ICollection`1" or
                "System.Collections.Generic.IReadOnlyCollection`1" or
                "System.Collections.Generic.IEnumerable`1" or
                "System.Collections.ObjectModel.Collection`1" or
                "System.Collections.ObjectModel.ReadOnlyCollection`1" or
                "System.Collections.ObjectModel.ObservableCollection`1" or
                "System.Collections.Immutable.ImmutableArray`1" or
                "System.Collections.Immutable.ImmutableList`1" or
                "System.Collections.Immutable.IImmutableList`1" or
                "System.Span`1" or
                "System.ReadOnlySpan`1" or
                "System.Memory`1" or
                "System.ReadOnlyMemory`1" or
                "System.ArraySegment`1" {
                elementType = genArgs[0]
                return true
            }
            default {
                return false
            }
        }
    }

    internal func TryGetMetadataIndexerElementType(
        receiverType TypeSymbol?,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        elementType = nil
        if !TryGetMetadataDefinitionAndArgs(receiverType, out var rootDef, out var rootArgs, out var imageSet) {
            return false
        }
        let bare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(receiverType)!!
        let context = CreateImportContext(imageSet, bare)
        let candidateLevels = List[TypeSymbol]()
        for level in GetAnnotatedBaseTypes(imageSet, bare, context) {
            candidateLevels.Add(level)
        }
        for iface in GetAnnotatedAllInterfaces(imageSet, bare, context) {
            candidateLevels.Add(iface)
        }
        for curBare in candidateLevels {
            if !TryGetMetadataDefinitionAndArgs(curBare, out var curDef, out var curArgs, out _) {
                continue
            }
            for prop in curDef.Indexers {
                if prop.Signature.Parameters.IsEmpty {
                    continue
                }
                let getter = prop.Getter
                let setter = prop.Setter
                let reader = curDef.Module.Reader
                var isPublicInstance = false
                if !getter.IsNil {
                    let gFlags = reader.GetMethodDefinition(getter).Attributes
                    if (gFlags & MethodAttributes.Static) == 0 &&
                        (gFlags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public {
                        isPublicInstance = true
                    }
                }
                if !isPublicInstance && !setter.IsNil {
                    let sFlags = reader.GetMethodDefinition(setter).Attributes
                    if (sFlags & MethodAttributes.Static) == 0 &&
                        (sFlags & MethodAttributes.MemberAccessMask) == MethodAttributes.Public {
                        isPublicInstance = true
                    }
                }
                if !isPublicInstance {
                    continue
                }
                let pType = MetadataNullability.ApplyPropertyType(prop, curArgs, context)
                elementType = if pType is ByRefTypeSymbol byRef {
                    byRef.PointeeType
                } else {
                    pType
                }
                return true
            }
        }
        if TryGetCoreEnumerableElementType(imageSet, bare, rootDef, rootArgs, context, out var enumElem) {
            elementType = MetadataModifiers.Strip(enumElem)
            return true
        }
        if TryResolveHandleBackedForRangeShape(bare, out _, out _, out var patternElem) && patternElem != nil {
            elementType = patternElem
            return true
        }
        return false
    }

    /// Resolves a substituted, annotation-aware element type for a legacy imported enumerable without an indexer
    /// (such as `ImmutableHashSet[Item]`, `HashSet[Item]`, `Queue[Item]`, `Stack[Item]`, or pattern enumerables),
    /// preserving source type arguments and `#4321` nullability annotations.
    internal func TryGetLegacyEnumerableElementType(
        receiverType TypeSymbol?,
        @NotNullWhen(true) out elementType TypeSymbol?
    ) bool {
        elementType = nil
        if receiverType == nil {
            return false
        }
        var target = receiverType
        while target is MetadataModifiedTypeSymbol mod {
            target = mod.Unmodified
        }
        if target.TryGetPlatformUnderlying(out var platUnderlying) {
            target = platUnderlying
        }
        if target.TryGetReferenceNullableUnderlying(out var refNullUnderlying) {
            target = refNullUnderlying
        }
        if MemberLookup.GetProjectionReceiverImportedType(target) is ImportedTypeSymbol projected {
            let probeClr = projected.OpenDefinition ?? GetClrTypeOrNull(projected, nil)
            if probeClr != nil {
                if MemberLookup.TryGetClrDictionaryTypes(probeClr, out _, out var openDictVal) && openDictVal != nil {
                    elementType = MemberLookup.MapOpenClrTypeToSymbolicWithoutNullability(
                        openDictVal,
                        projected,
                        NullabilityFreeReason.TypeStructure
                    )
                    return true
                }
                if MemberLookup.TryGetClrEnumerableElementType(probeClr, out var openElemClr) && openElemClr != nil {
                    elementType = MemberLookup.MapOpenClrTypeToSymbolicWithoutNullability(
                        openElemClr,
                        projected,
                        NullabilityFreeReason.TypeStructure
                    )
                    return true
                }
                if MemberLookup.TryGetClrPatternEnumerableCurrentMember(probeClr, out var openCurrent) {
                    elementType = MemberLookup.DereferenceByRefElement(
                        MemberLookup.GetClrMemberValueTypeSymbol(
                            openCurrent,
                            projected.OpenDefinition,
                            projected.TypeArguments
                        )
                    )
                    return true
                }
            }
        }
        if MetadataTypeSymbolQueries.TryGetLegacyClrType(target, out var closedClr) {
            if MemberLookup.TryGetClrDictionaryTypes(closedClr, out _, out var dictVal) && dictVal != nil {
                elementType = TypeSymbol.FromClrTypeWithoutNullability(dictVal, NullabilityFreeReason.TypeStructure)
                return true
            }
            if MemberLookup.TryGetClrEnumerableElementType(closedClr, out var elemClr) && elemClr != nil {
                elementType = TypeSymbol.FromClrTypeWithoutNullability(elemClr, NullabilityFreeReason.TypeStructure)
                return true
            }
            if MemberLookup.TryGetClrPatternEnumerableCurrentMember(closedClr, out var patternCurrent) {
                elementType = MemberLookup.DereferenceByRefElement(
                    MemberLookup.GetClrMemberValueTypeSymbol(patternCurrent)
                )
                return true
            }
        }
        return false
    }

    /// Checks whether a handle-backed static field is a null literal constant.
    internal func TryIsMetadataNullConstantStaticField(owner TypeSymbol?, name string, out isNullConstant bool) bool {
        isNullConstant = false
        if !TryGetMetadataDefinitionAndArgs(owner, out _, out _, out var imageSet) {
            return false
        }
        let context = CreateImportContext(imageSet, owner)
        let visited = HashSet[TypeSymbol](ReferenceEqualityComparer.Instance)
        var current TypeSymbol? = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(owner)
        while current != nil {
            let curBare = MetadataTypeSymbolQueries.UnwrapModifiersAndPlatform(current)
            if curBare == nil || !visited.Add(curBare) ||
                !TryGetMetadataDefinitionAndArgs(curBare, out var curDef, out _, out _) {
                break
            }
            for field in curDef.GetFields(name) {
                let flags = field.Flags
                if (flags & FieldAttributes.Static) != 0 &&
                    (flags & FieldAttributes.FieldAccessMask) == FieldAttributes.Public {
                    if (flags & FieldAttributes.Literal) != 0 {
                        let reader = curDef.Module.Reader
                        let constHandle = reader.GetFieldDefinition(field.Handle).GetDefaultValue()
                        if !constHandle.IsNil {
                            let constant = reader.GetConstant(constHandle)
                            isNullConstant = constant.TypeCode == ConstantTypeCode.NullReference
                        }
                    }
                    return true
                }
            }
            current = MetadataTypeSubstitution.GetSubstitutedBaseType(imageSet, curBare, context)
        }
        return true
    }
}
