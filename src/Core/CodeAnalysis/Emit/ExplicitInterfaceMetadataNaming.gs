// <copyright file="ExplicitInterfaceMetadataNaming.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis.Symbols
import System.Collections.Immutable

/// ADR-0149: an explicit-interface qualifier clause (`func (IFoo) M(...)`
/// / `prop (IFoo) P T`) keeps its declared, source-visible name plain —
/// diagnostics, reflection `Name` lookups by the ordinary member name,
/// and hand-authored G# source never see anything but `M` / `P`.
/// But the CLR metadata name of the emitted MethodDef/PropertyDef row (and,
/// for a property, its `get_`/`set_` accessor MethodDefs) DOES need
/// to be collision-free: two explicit implementations of DIFFERENT interfaces
/// that share a member name (the entire point of the feature) would otherwise
/// emit two MethodDefs with the identical name and signature in the same
/// type — legal at the raw metadata level, but indistinguishable to
/// reflection APIs that look a member up by name (and needlessly fragile).
/// This helper synthesizes a qualified, C#-explicit-impl-style metadata name
/// (`Interface.Member`, or `Package.Interface.Member` when the
/// interface has a package/namespace). Non-overloaded slots are unique by
/// `(interface, member)` (enforced by GS0495); overloaded explicit interface
/// members such as overloaded indexers share this metadata name and are
/// disambiguated by their CLR parameter signatures, matching C#. Since the
/// synthesized name contains at least one `.`, it never collides with any
/// ordinary member name.
internal shared class ExplicitInterfaceMetadataNaming {
    /// Returns the collision-free CLR metadata name for a member explicitly
    /// implementing [`target`](paramref)'s [`memberName`](paramref)
    /// member, or [`memberName`](paramref) itself unchanged when
    /// [`target`](paramref) is `null` (not an explicit
    /// implementation, or not yet resolved — the latter only for a program
    /// that already has a GS0492/GS0493 error and will not reach emit).
    /// @param memberName The declared (plain, source-visible) member name.
    /// @param target The resolved explicit-interface clause target, or `null`.
    /// @returns A collision-free metadata name, or [`memberName`](paramref) unchanged.
    internal func GetMetadataName(memberName string, target TypeSymbol?) string {
        if target == nil {
            return memberName
        }
        if target is InterfaceSymbol sourceInterface {
            let qualifiedInterfaceName = FormatSourceInterfaceName(sourceInterface)
            return if string.IsNullOrEmpty(sourceInterface.PackageName) {
                "$qualifiedInterfaceName.$memberName"
            } else {
                "${sourceInterface.PackageName}.$qualifiedInterfaceName.$memberName"
            }
        }
        let interfaceName string? = if target is ConstructedMetadataTypeSymbol constructedMeta {
            FormatConstructedMetadataInterfaceName(constructedMeta)
        } else if target is MetadataTypeSymbol metadataType {
            metadataType.FullName
        } else if target is ImportedTypeSymbol imported && !imported.TypeArguments.IsDefaultOrEmpty {
            FormatTypeArgument(imported)
        } else if target is ImportedTypeSymbol importedOpen && importedOpen.OpenDefinition != nil {
            importedOpen.OpenDefinition.FullName
        } else {
            target.ClrType?.FullName
        }
        return "${interfaceName ?? target.Name}.$memberName"
    }

    internal func GetBackingFieldMetadataName(structSym StructSymbol, field FieldSymbol) string {
        let def = structSym.Definition ?? structSym
        for prop in def.StaticProperties {
            if object.ReferenceEquals(prop.BackingField, field) {
                return if prop.HasExplicitInterfaceClause && prop.ExplicitInterfaceClauseTarget != nil {
                    "<" + GetMetadataName(prop.Name, prop.ExplicitInterfaceClauseTarget!!) + ">k__BackingField"
                } else {
                    "<${prop.Name}>k__BackingField"
                }
            }
        }
        for ev in def.StaticEvents {
            if object.ReferenceEquals(ev.BackingField, field) {
                return if ev.HasExplicitInterfaceClause && ev.ExplicitInterfaceClauseTarget != nil {
                    GetMetadataName(ev.Name, ev.ExplicitInterfaceClauseTarget!!)
                } else {
                    field.Name
                }
            }
        }
        return field.Name
    }

    private func FormatSourceInterfaceName(sourceInterface InterfaceSymbol) string -> FormatUserAggregateName(
        sourceInterface.Definition ?? sourceInterface,
        sourceInterface.EnclosingTypeArguments,
        sourceInterface.TypeArguments,
        includePackage: false
    )

    private func FormatUserAggregateName(
        definition TypeSymbol,
        enclosingArgs ImmutableArray[TypeSymbol],
        ownArgs ImmutableArray[TypeSymbol],
        includePackage bool,
        ownerSet ReferenceImageSet? = nil
    ) string {
        let ownSegment = if !ownArgs.IsDefaultOrEmpty {
            let ownParts = [ownArgs.Length]string
            for var i = 0; i < ownArgs.Length; i++ {
                ownParts[i] = FormatTypeArgument(ownArgs[i], ownerSet)
            }
            "${definition.Name}[${string.Join(", ", ownParts)}]"
        } else {
            definition.Name
        }
        let containers = System.Collections.Generic.List[TypeSymbol]()
        var current = definition.ContainingType
        while current != nil {
            containers.Add(current)
            current = current.ContainingType
        }
        var body string
        if containers.Count == 0 {
            if !enclosingArgs.IsDefaultOrEmpty {
                let argParts = [enclosingArgs.Length]string
                for var i = 0; i < enclosingArgs.Length; i++ {
                    argParts[i] = FormatTypeArgument(enclosingArgs[i], ownerSet)
                }
                body = "${ownSegment}[${string.Join(", ", argParts)}]"
            } else {
                body = ownSegment
            }
        } else {
            containers.Reverse()
            let parts = [containers.Count + 1]string
            var offset = 0
            for var i = 0; i < containers.Count; i++ {
                let containerDef = (containers[i] as StructSymbol)?.Definition ?? containers[i]
                let arity = if containerDef is StructSymbol structDef {
                    structDef.DeclaredTypeParameters.Length
                } else {
                    0
                }
                if arity > 0 && !enclosingArgs.IsDefaultOrEmpty && offset + arity <= enclosingArgs.Length {
                    let argParts = [arity]string
                    for var j = 0; j < arity; j++ {
                        argParts[j] = FormatTypeArgument(enclosingArgs[offset + j], ownerSet)
                    }
                    parts[i] = "${containerDef.Name}[${string.Join(", ", argParts)}]"
                    offset += arity
                } else {
                    parts[i] = containerDef.Name
                }
            }
            parts[containers.Count] = ownSegment
            body = string.Join(".", parts)
        }
        if !includePackage {
            return body
        }
        let packageName = switch definition {
            case s is StructSymbol: s.PackageName
            case i is InterfaceSymbol: i.PackageName
            case e is EnumSymbol: e.PackageName
            case d is DelegateTypeSymbol: d.PackageName
            default: string.Empty
        }
        return if string.IsNullOrEmpty(packageName) {
            body
        } else {
            "$packageName.$body"
        }
    }

    private func FormatTypeArgument(type TypeSymbol, ownerSet ReferenceImageSet? = nil) string {
        if type.TryGetNullabilityAnnotationBase(out var annotatedBase) {
            return FormatTypeArgument(annotatedBase, ownerSet)
        }
        if type.TryGetPlatformUnderlying(out var platformUnderlying) {
            return FormatTypeArgument(platformUnderlying, ownerSet)
        }
        if type.TryGetStatedNullableUnderlying(out var nullableUnderlying) {
            return "${FormatTypeArgument(nullableUnderlying, ownerSet)}?"
        }
        switch type {
            case slice is SliceTypeSymbol {
                return "[]${FormatTypeArgument(slice.ElementType, ownerSet)}"
            }
            case array is ArrayTypeSymbol {
                return "[${array.Length}]${FormatTypeArgument(array.ElementType, ownerSet)}"
            }
            case rect is RectangularArrayTypeSymbol {
                return "[${System.String(',', rect.Rank - 1)}]${FormatTypeArgument(rect.ElementType, ownerSet)}"
            }
            case byRef is ByRefTypeSymbol {
                return "${FormatTypeArgument(byRef.PointeeType, ownerSet)}&"
            }
            case ptr is PointerTypeSymbol {
                return "*${FormatTypeArgument(ptr.PointeeType, ownerSet)}"
            }
            case tuple is TupleTypeSymbol {
                let elemParts = [tuple.ElementTypes.Length]string
                for var i = 0; i < tuple.ElementTypes.Length; i++ {
                    elemParts[i] = FormatTypeArgument(tuple.ElementTypes[i], ownerSet)
                }
                return "(${string.Join(", ", elemParts)})"
            }
            case mapType is MapTypeSymbol {
                return "map[${FormatTypeArgument(mapType.KeyType, ownerSet)}, ${FormatTypeArgument(mapType.ValueType, ownerSet)}]"
            }
            case seq is SequenceTypeSymbol {
                return "sequence[${FormatTypeArgument(seq.ElementType, ownerSet)}]"
            }
            case aseq is AsyncSequenceTypeSymbol {
                return "async sequence[${FormatTypeArgument(aseq.ElementType, ownerSet)}]"
            }
            case ch is ChannelTypeSymbol {
                return ChannelTypeSymbol.FormatName(FormatTypeArgument(ch.ElementType, ownerSet), ch.Direction)
            }
            case fn is FunctionTypeSymbol {
                let hasVariadicFlags = !fn.IsVariadic.IsDefaultOrEmpty
                let paramParts = [fn.ParameterTypes.Length]string
                for var i = 0; i < fn.ParameterTypes.Length; i++ {
                    if hasVariadicFlags && fn.IsVariadic[i] {
                        let variadicParam = if fn.ParameterTypes[i] is SliceTypeSymbol slice {
                            FormatTypeArgument(slice.ElementType, ownerSet)
                        } else {
                            FormatTypeArgument(fn.ParameterTypes[i], ownerSet)
                        }
                        paramParts[i] = "...$variadicParam"
                    } else {
                        paramParts[i] = FormatTypeArgument(fn.ParameterTypes[i], ownerSet)
                    }
                }
                let retPart = if fn.ReturnType != nil && !object.ReferenceEquals(fn.ReturnType, TypeSymbol.Void) {
                    FormatTypeArgument(fn.ReturnType, ownerSet)
                } else {
                    "void"
                }
                return "(${string.Join(", ", paramParts)}) -> $retPart"
            }
            case fnPtr is FunctionPointerTypeSymbol {
                let paramParts = [fnPtr.ParameterTypes.Length]string
                for var i = 0; i < fnPtr.ParameterTypes.Length; i++ {
                    paramParts[i] = FormatTypeArgument(fnPtr.ParameterTypes[i], ownerSet)
                }
                if fnPtr.IsManaged {
                    return if !object.ReferenceEquals(fnPtr.ReturnType, TypeSymbol.Void) {
                        "*func(${string.Join(", ", paramParts)}) ${FormatTypeArgument(fnPtr.ReturnType, ownerSet)}"
                    } else {
                        "*func(${string.Join(", ", paramParts)})"
                    }
                }
                let retPart = if !object.ReferenceEquals(fnPtr.ReturnType, TypeSymbol.Void) {
                    FormatTypeArgument(fnPtr.ReturnType, ownerSet)
                } else {
                    "void"
                }
                if fnPtr.IsUnmanagedExtended {
                    let convSuffix = if !fnPtr.UnmanagedConventions.IsDefaultOrEmpty {
                        "[${string.Join(", ", fnPtr.UnmanagedConventions)}]"
                    } else {
                        string.Empty
                    }
                    return "unmanaged$convSuffix (${string.Join(", ", paramParts)}) -> $retPart"
                }
                let convLabel = switch fnPtr.CallingConvention {
                    case System.Runtime.InteropServices.CallingConvention.StdCall: "Stdcall"
                    case System.Runtime.InteropServices.CallingConvention.ThisCall: "Thiscall"
                    case System.Runtime.InteropServices.CallingConvention.FastCall: "Fastcall"
                    default: fnPtr.CallingConvention.ToString()
                }
                return "unmanaged[$convLabel] (${string.Join(", ", paramParts)}) -> $retPart"
            }
            case s is StructSymbol {
                return FormatUserAggregateName(
                    s.Definition ?? s,
                    s.EnclosingTypeArguments,
                    s.TypeArguments,
                    includePackage: true,
                    ownerSet: ownerSet
                )
            }
            case i is InterfaceSymbol {
                return FormatUserAggregateName(
                    i.Definition ?? i,
                    i.EnclosingTypeArguments,
                    i.TypeArguments,
                    includePackage: true,
                    ownerSet: ownerSet
                )
            }
            case e is EnumSymbol {
                return FormatUserAggregateName(
                    e.Definition ?? e,
                    e.EnclosingTypeArguments,
                    ImmutableArray[TypeSymbol].Empty,
                    includePackage: true,
                    ownerSet: ownerSet
                )
            }
            case d is DelegateTypeSymbol {
                return FormatUserAggregateName(
                    d.Definition ?? d,
                    ImmutableArray[TypeSymbol].Empty,
                    d.TypeArguments,
                    includePackage: true,
                    ownerSet: ownerSet
                )
            }
            case imp is ImportedTypeSymbol when !imp.TypeArguments.IsDefaultOrEmpty {
                let argParts = [imp.TypeArguments.Length]string
                for var i = 0; i < imp.TypeArguments.Length; i++ {
                    argParts[i] = FormatTypeArgument(imp.TypeArguments[i], ownerSet)
                }
                let baseName = imp.OpenDefinition?.FullName ?? imp.ClrType?.FullName ?? imp.Name
                return "$baseName[${string.Join(", ", argParts)}]"
            }
            case impPlain is ImportedTypeSymbol when impPlain.ClrType?.FullName is {} fullName {
                return fullName
            }
            case modified is MetadataModifiedTypeSymbol {
                return FormatTypeArgument(modified.Unmodified, ownerSet)
            }
            case mdArray is MetadataArrayTypeSymbol {
                // Legacy TypeSymbol.FromClrType wraps imported 1D arrays (`int[]`, `int[*]`) as
                // ImportedTypeSymbol unless they contain a function pointer or a compilation-owned/
                // source type (where MemberLookup.MapOpenClrTypeToSymbolic produces SliceTypeSymbol
                // -> `[]...`). Preserve that exact spelling so `IEnumerable<Local<int32>[]>` and
                // `IEnumerable<Local<string>[]>` stay distinct and match legacy SliceTypeSymbol.
                if mdArray.IsVector &&
                    (
                    mdArray.IsCompilationOwned ||
                        ContainsMetadataFunctionPointer(mdArray.ElementType) ||
                        ContainsSourceType(mdArray.ElementType)
                ) {
                    return "[]${FormatTypeArgument(mdArray.ElementType, ownerSet)}"
                }
                let effectiveSet = ownerSet ?? TryFindOwnerImageSet(mdArray)
                return FormatClrArrayFullName(mdArray, effectiveSet)
            }
            case mdFnPtr is MetadataFunctionPointerTypeSymbol {
                return FormatMetadataFunctionPointer(mdFnPtr, ownerSet)
            }
            case constructed is ConstructedMetadataTypeSymbol {
                let effectiveSet = constructed.OwnerImageSet ?? constructed.Definition.Module.Set
                let tupleElements = ImmutableArray.CreateBuilder[TypeSymbol]()
                if TryCollectMetadataTupleElements(constructed, tupleElements, allowSingleElementRest: false) {
                    let elemParts = [tupleElements.Count]string
                    for var i = 0; i < tupleElements.Count; i++ {
                        elemParts[i] = FormatTypeArgument(tupleElements[i], effectiveSet)
                    }
                    return "(${string.Join(", ", elemParts)})"
                }
                // Pure imported nested generic arguments (`!IsCompilationOwned`, no function pointer,
                // no source type) correspond to legacy plain `ImportedTypeSymbol(clrType)` whose
                // spelling is `ClrType.FullName` with assembly-qualified `[[...]]` arguments.
                if !constructed.IsCompilationOwned &&
                    !ContainsMetadataFunctionPointer(constructed) &&
                    !ContainsSourceType(constructed) {
                    return FormatClrElementFullName(constructed, effectiveSet)
                }
                return FormatConstructedMetadataInterfaceName(constructed)
            }
            case mdType is MetadataTypeSymbol {
                if mdType.Module.IsCoreLibrary && TryGetBuiltInPrimitiveName(mdType.FullName, out var builtInName) {
                    return builtInName
                }
                return mdType.FullName
            }
            default {
                return type.Name
            }
        }
    }

    private func ContainsMetadataFunctionPointer(type TypeSymbol) bool {
        if type is FunctionPointerTypeSymbol || type is MetadataFunctionPointerTypeSymbol {
            return true
        }
        for part in MetadataTypeKeys.Parts(type) {
            if ContainsMetadataFunctionPointer(part) {
                return true
            }
        }
        return false
    }

    private func ContainsSourceType(type TypeSymbol) bool {
        if type is StructSymbol || type is InterfaceSymbol || type is EnumSymbol || type is DelegateTypeSymbol {
            return true
        }
        for part in MetadataTypeKeys.Parts(type) {
            if ContainsSourceType(part) {
                return true
            }
        }
        return false
    }

    private func FormatConstructedMetadataInterfaceName(constructed ConstructedMetadataTypeSymbol) string {
        let effectiveSet = constructed.OwnerImageSet ?? constructed.Definition.Module.Set
        let argParts = [constructed.TypeArguments.Length]string
        for var i = 0; i < constructed.TypeArguments.Length; i++ {
            argParts[i] = FormatTypeArgument(constructed.TypeArguments[i], effectiveSet)
        }
        return "${constructed.Definition.FullName}[${string.Join(", ", argParts)}]"
    }

    private func TryFindOwnerImageSet(type TypeSymbol) ReferenceImageSet? {
        if type is MetadataTypeSymbol md {
            return md.Module.Set
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            return constructed.OwnerImageSet ?? constructed.Definition.Module.Set
        }
        if type is MetadataArrayTypeSymbol mdArray && mdArray.OwnerImageSet is {} arrSet {
            return arrSet
        }
        if type is MetadataModifiedTypeSymbol mdMod && mdMod.OwnerImageSet is {} modSet {
            return modSet
        }
        if type is MetadataFunctionPointerTypeSymbol mdFnPtr && mdFnPtr.OwnerImageSet is {} fnSet {
            return fnSet
        }
        for part in MetadataTypeKeys.Parts(type) {
            if TryFindOwnerImageSet(part) is {} found {
                return found
            }
        }
        return nil
    }

    private func FormatClrArrayFullName(array TypeSymbol, ownerSet ReferenceImageSet?) string {
        let suffixes = System.Collections.Generic.List[string]()
        var current = array
        while true {
            if current.TryGetNullabilityAnnotationBase(out var annotatedBase) {
                current = annotatedBase
                continue
            }
            if current.TryGetPlatformUnderlying(out var platformUnderlying) {
                current = platformUnderlying
                continue
            }
            if current is MetadataModifiedTypeSymbol modified {
                current = modified.Unmodified
                continue
            }
            if current.TryGetReferenceNullableUnderlying(out var refUnderlying) {
                current = refUnderlying
                continue
            }
            if current is MetadataArrayTypeSymbol mdArr {
                suffixes.Add(
                    if mdArr.IsVector {
                        "[]"
                    } else {
                        "[*]"
                    }
                )
                current = mdArr.ElementType
                continue
            }
            if current is SliceTypeSymbol slice {
                suffixes.Add("[]")
                current = slice.ElementType
                continue
            }
            if current is ArrayTypeSymbol fixedArr {
                suffixes.Add("[]")
                current = fixedArr.ElementType
                continue
            }
            if current is RectangularArrayTypeSymbol rect {
                suffixes.Add("[" + System.String(',', System.Math.Max(rect.Rank - 1, 0)) + "]")
                current = rect.ElementType
                continue
            }
            if current is PointerTypeSymbol ptr {
                suffixes.Add("*")
                current = ptr.PointeeType
                continue
            }
            if current is ByRefTypeSymbol byRef {
                suffixes.Add("&")
                current = byRef.PointeeType
                continue
            }
            break
        }
        var result = FormatClrElementFullName(current, ownerSet)
        for var i = suffixes.Count - 1; i >= 0; i-- {
            result += suffixes[i]
        }
        return result
    }

    private func FormatClrElementFullName(type TypeSymbol, ownerSet ReferenceImageSet?) string {
        if type.TryGetNullabilityAnnotationBase(out var annotatedBase) {
            return FormatClrElementFullName(annotatedBase, ownerSet)
        }
        if type.TryGetPlatformUnderlying(out var platformUnderlying) {
            return FormatClrElementFullName(platformUnderlying, ownerSet)
        }
        if type is MetadataModifiedTypeSymbol modified {
            return FormatClrElementFullName(modified.Unmodified, ownerSet)
        }
        if type.TryGetValueNullableUnderlying(out var valUnderlying) {
            let (innerName, innerAsm) = FormatClrElementParts(valUnderlying, ownerSet)
            return if string.IsNullOrEmpty(innerAsm) {
                "System.Nullable`1[[" + innerName + "]]"
            } else {
                "System.Nullable`1[[" + innerName + ", " + innerAsm + "]]"
            }
        }
        if type.TryGetReferenceNullableUnderlying(out var refUnderlying) {
            return FormatClrElementFullName(refUnderlying, ownerSet)
        }
        if TryGetBuiltInClrFullName(type, out var builtInFullName) {
            return builtInFullName
        }
        if type is MetadataTypeSymbol md {
            return md.FullName
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            let effectiveSet = constructed.Definition.Module.Set
            let argParts = [constructed.TypeArguments.Length]string
            for var i = 0; i < constructed.TypeArguments.Length; i++ {
                let (argName, argAsm) = FormatClrElementParts(constructed.TypeArguments[i], effectiveSet)
                argParts[i] = if string.IsNullOrEmpty(argAsm) {
                    "[" + argName + "]"
                } else {
                    "[" + argName + ", " + argAsm + "]"
                }
            }
            return constructed.Definition.FullName + "[" + string.Join(",", argParts) + "]"
        }
        if type is ImportedTypeSymbol imported && imported.ClrType?.FullName is {} clrFull {
            return clrFull
        }
        if type is StructSymbol || type is InterfaceSymbol || type is EnumSymbol || type is DelegateTypeSymbol {
            return FormatTypeArgument(type, ownerSet)
        }
        return CustomAttributeEncoder.GetMetadataTypeName(type)
    }

    private func FormatClrElementParts(type TypeSymbol, ownerSet ReferenceImageSet?)(Name string, Assembly string) {
        if type.TryGetNullabilityAnnotationBase(out var annotatedBase) {
            return FormatClrElementParts(annotatedBase, ownerSet)
        }
        if type.TryGetPlatformUnderlying(out var platformUnderlying) {
            return FormatClrElementParts(platformUnderlying, ownerSet)
        }
        if type is MetadataModifiedTypeSymbol modified {
            return FormatClrElementParts(modified.Unmodified, ownerSet)
        }
        // Preserve symbolic value-type Nullable<V> BEFORE inspecting ClrType (which erases int32? to Int32).
        if type.TryGetValueNullableUnderlying(out var valUnderlying) {
            let (innerName, innerAsm) = FormatClrElementParts(valUnderlying, ownerSet)
            let nullableAsm = if ownerSet != nil && ownerSet.GetTypeSymbol(
                ownerSet.WellKnown.Get(SpecialType.Nullable)
            ) is {} nullableDef {
                nullableDef.Module.Identity.ToString()
            } else {
                innerAsm
            }
            let nullableName = if string.IsNullOrEmpty(innerAsm) {
                "System.Nullable`1[[" + innerName + "]]"
            } else {
                "System.Nullable`1[[" + innerName + ", " + innerAsm + "]]"
            }
            return (nullableName, nullableAsm)
        }
        if type.TryGetReferenceNullableUnderlying(out var refUnderlying) {
            return FormatClrElementParts(refUnderlying, ownerSet)
        }
        // Resolve built-in primitives against the owning target ReferenceImageSet rather than host ClrType.
        let builtInSpecial = MetadataTypeSubstitution.TryGetBuiltInSpecialType(type)
        if builtInSpecial != SpecialType.None && ownerSet != nil && ownerSet.GetTypeSymbol(
            ownerSet.WellKnown.Get(builtInSpecial)
        ) is {} wellKnownDef {
            return (wellKnownDef.FullName, wellKnownDef.Module.Identity.ToString())
        }
        if type is MetadataTypeSymbol md {
            return (md.FullName, md.Module.Identity.ToString())
        }
        if type is ConstructedMetadataTypeSymbol constructed {
            let effectiveSet = constructed.Definition.Module.Set
            return (
                FormatClrElementFullName(constructed, effectiveSet),
                constructed.Definition.Module.Identity.ToString()
            )
        }
        if type is MetadataArrayTypeSymbol mdArr {
            let effectiveSet = ownerSet ?? TryFindOwnerImageSet(mdArr)
            let (_, elemAsm) = FormatClrElementParts(mdArr.ElementType, effectiveSet)
            return (FormatClrArrayFullName(mdArr, effectiveSet), elemAsm)
        }
        if type is SliceTypeSymbol slice {
            let (innerName, innerAsm) = FormatClrElementParts(slice.ElementType, ownerSet)
            return (innerName + "[]", innerAsm)
        }
        if type is ArrayTypeSymbol fixedArr {
            let (innerName, innerAsm) = FormatClrElementParts(fixedArr.ElementType, ownerSet)
            return (innerName + "[]", innerAsm)
        }
        if type is RectangularArrayTypeSymbol rect {
            let (innerName, innerAsm) = FormatClrElementParts(rect.ElementType, ownerSet)
            return (innerName + "[" + System.String(',', System.Math.Max(rect.Rank - 1, 0)) + "]", innerAsm)
        }
        if type is PointerTypeSymbol ptr {
            let (innerName, innerAsm) = FormatClrElementParts(ptr.PointeeType, ownerSet)
            return (innerName + "*", innerAsm)
        }
        if type.ClrType is {} clrType {
            return (
                clrType.FullName ?? clrType.Name,
                clrType.Assembly.FullName ?? clrType.Assembly.GetName().Name ?? string.Empty
            )
        }
        return (FormatClrElementFullName(type, ownerSet), string.Empty)
    }

    private func TryGetBuiltInClrFullName(type TypeSymbol, out fullName string) bool {
        fullName = if object.ReferenceEquals(type, TypeSymbol.Bool) {
            "System.Boolean"
        } else if object.ReferenceEquals(type, TypeSymbol.UInt8) {
            "System.Byte"
        } else if object.ReferenceEquals(type, TypeSymbol.Int8) {
            "System.SByte"
        } else if object.ReferenceEquals(type, TypeSymbol.Int16) {
            "System.Int16"
        } else if object.ReferenceEquals(type, TypeSymbol.UInt16) {
            "System.UInt16"
        } else if object.ReferenceEquals(type, TypeSymbol.Int32) {
            "System.Int32"
        } else if object.ReferenceEquals(type, TypeSymbol.UInt32) {
            "System.UInt32"
        } else if object.ReferenceEquals(type, TypeSymbol.Int64) {
            "System.Int64"
        } else if object.ReferenceEquals(type, TypeSymbol.UInt64) {
            "System.UInt64"
        } else if object.ReferenceEquals(type, TypeSymbol.NInt) {
            "System.IntPtr"
        } else if object.ReferenceEquals(type, TypeSymbol.NUInt) {
            "System.UIntPtr"
        } else if object.ReferenceEquals(type, TypeSymbol.Float32) {
            "System.Single"
        } else if object.ReferenceEquals(type, TypeSymbol.Float64) {
            "System.Double"
        } else if object.ReferenceEquals(type, TypeSymbol.Decimal) {
            "System.Decimal"
        } else if object.ReferenceEquals(type, TypeSymbol.Char) {
            "System.Char"
        } else if object.ReferenceEquals(type, TypeSymbol.String) {
            "System.String"
        } else if object.ReferenceEquals(type, TypeSymbol.Object) {
            "System.Object"
        } else if object.ReferenceEquals(type, TypeSymbol.Void) {
            "System.Void"
        } else {
            string.Empty
        }
        return fullName.Length > 0
    }

    private func TryGetBuiltInPrimitiveName(fullName string, out builtInName string) bool {
        builtInName = switch fullName {
            case "System.Boolean": TypeSymbol.Bool.Name
            case "System.Byte": TypeSymbol.UInt8.Name
            case "System.SByte": TypeSymbol.Int8.Name
            case "System.Int16": TypeSymbol.Int16.Name
            case "System.UInt16": TypeSymbol.UInt16.Name
            case "System.Int32": TypeSymbol.Int32.Name
            case "System.UInt32": TypeSymbol.UInt32.Name
            case "System.Int64": TypeSymbol.Int64.Name
            case "System.UInt64": TypeSymbol.UInt64.Name
            case "System.IntPtr": TypeSymbol.NInt.Name
            case "System.UIntPtr": TypeSymbol.NUInt.Name
            case "System.Single": TypeSymbol.Float32.Name
            case "System.Double": TypeSymbol.Float64.Name
            case "System.Decimal": TypeSymbol.Decimal.Name
            case "System.Char": TypeSymbol.Char.Name
            case "System.String": TypeSymbol.String.Name
            case "System.Object": TypeSymbol.Object.Name
            case "System.Void": TypeSymbol.Void.Name
            default: string.Empty
        }
        return builtInName.Length > 0
    }

    private func TryCollectMetadataTupleElements(
        type TypeSymbol,
        elementTypes ImmutableArray[TypeSymbol].Builder,
        allowSingleElementRest bool
    ) bool {
        if type is not ConstructedMetadataTypeSymbol constructed {
            return false
        }
        let defName = constructed.Definition.FullName
        if !defName.StartsWith("System.ValueTuple`", System.StringComparison.Ordinal) {
            return false
        }
        let args = constructed.TypeArguments
        if args.Length == 1 {
            if !allowSingleElementRest {
                return false
            }
            elementTypes.Add(args[0])
            return true
        }
        if args.Length < 2 || args.Length > 8 {
            return false
        }
        let directCount = if args.Length == 8 {
            7
        } else {
            args.Length
        }
        for var i = 0; i < directCount; i++ {
            elementTypes.Add(args[i])
        }
        return args.Length != 8 || TryCollectMetadataTupleElements(args[7], elementTypes, allowSingleElementRest: true)
    }

    private func FormatMetadataFunctionPointerSlot(slot TypeSymbol, ownerSet ReferenceImageSet?) string {
        var current = slot
        while current is MetadataModifiedTypeSymbol mod {
            current = mod.Unmodified
        }
        if current is ByRefTypeSymbol byRef {
            // Legacy TypeSymbol.FromClrType wraps CLR IsByRef types as ImportedTypeSymbol(clrType),
            // whose ExplicitInterfaceMetadataNaming spelling is ClrType.FullName (e.g. `System.Int32&`).
            let effectiveSet = ownerSet ?? TryFindOwnerImageSet(byRef)
            return FormatClrArrayFullName(byRef, effectiveSet)
        }
        return FormatTypeArgument(slot, ownerSet)
    }

    private func FormatMetadataFunctionPointer(
        fnPtr MetadataFunctionPointerTypeSymbol,
        ownerSet ReferenceImageSet?
    ) string {
        let paramParts = [fnPtr.ParameterTypes.Length]string
        for var i = 0; i < fnPtr.ParameterTypes.Length; i++ {
            paramParts[i] = FormatMetadataFunctionPointerSlot(fnPtr.ParameterTypes[i], ownerSet)
        }
        var unwrappedReturn = fnPtr.ReturnType
        while unwrappedReturn is MetadataModifiedTypeSymbol mod {
            unwrappedReturn = mod.Unmodified
        }
        let retIsVoid = object.ReferenceEquals(unwrappedReturn, TypeSymbol.Void) ||
            (
            unwrappedReturn is MetadataTypeSymbol retMd && retMd.Module.IsCoreLibrary && retMd.FullName == "System.Void"
        )
        if fnPtr.Header.CallingConvention == System.Reflection.Metadata.SignatureCallingConvention.Default {
            return if !retIsVoid {
                "*func(${string.Join(", ", paramParts)}) ${FormatMetadataFunctionPointerSlot(fnPtr.ReturnType, ownerSet)}"
            } else {
                "*func(${string.Join(", ", paramParts)})"
            }
        }
        let retPart = if !retIsVoid {
            FormatMetadataFunctionPointerSlot(fnPtr.ReturnType, ownerSet)
        } else {
            "void"
        }
        if fnPtr.Header.CallingConvention == System.Reflection.Metadata.SignatureCallingConvention.Unmanaged {
            let convSuffix = if !fnPtr.UnmanagedConventions.IsEmpty {
                let convNames = [fnPtr.UnmanagedConventions.Length]string
                for var i = 0; i < fnPtr.UnmanagedConventions.Length; i++ {
                    let modName = fnPtr.UnmanagedConventions[i].Name
                    convNames[i] = if modName.StartsWith("CallConv", System.StringComparison.Ordinal) {
                        modName.Substring("CallConv".Length)
                    } else {
                        modName
                    }
                }
                "[${string.Join(", ", convNames)}]"
            } else {
                string.Empty
            }
            return "unmanaged$convSuffix (${string.Join(", ", paramParts)}) -> $retPart"
        }
        let convLabel = switch fnPtr.Header.CallingConvention {
            case System.Reflection.Metadata.SignatureCallingConvention.CDecl: "Cdecl"
            case System.Reflection.Metadata.SignatureCallingConvention.StdCall: "Stdcall"
            case System.Reflection.Metadata.SignatureCallingConvention.ThisCall: "Thiscall"
            case System.Reflection.Metadata.SignatureCallingConvention.FastCall: "Fastcall"
            default: fnPtr.Header.CallingConvention.ToString()
        }
        return "unmanaged[$convLabel] (${string.Join(", ", paramParts)}) -> $retPart"
    }
}
