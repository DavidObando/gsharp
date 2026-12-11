// <copyright file="ImportedExtensionBlockMetadata.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable

/// Describes an imported C# 14/15 extension property discovered from an extension grouping type (#6335).
internal class ImportedExtensionProperty {
    internal init(
        name string,
        holderType Type,
        groupingType Type,
        skeletonProperty PropertyInfo,
        markerMethod MethodInfo,
        getter MethodInfo?,
        setter MethodInfo?,
        isStatic bool
    ) {
        Name = name
        HolderType = holderType
        GroupingType = groupingType
        SkeletonProperty = skeletonProperty
        MarkerMethod = markerMethod
        Getter = getter
        Setter = setter
        IsStatic = isStatic
        MetadataToken = skeletonProperty.MetadataToken
    }

    internal prop Name string
    internal prop HolderType Type
    internal prop GroupingType Type
    internal prop SkeletonProperty PropertyInfo
    internal prop MarkerMethod MethodInfo
    internal prop Getter MethodInfo?
    internal prop Setter MethodInfo?
    internal prop IsStatic bool
    internal prop MetadataToken int32
}

/// Describes an imported C# 15 extension indexer discovered from an extension grouping type (#6335).
internal class ImportedExtensionIndexer {
    internal init(
        name string,
        holderType Type,
        groupingType Type,
        skeletonProperty PropertyInfo,
        markerMethod MethodInfo,
        getter MethodInfo?,
        setter MethodInfo?,
        indexParameterCount int32
    ) {
        Name = name
        HolderType = holderType
        GroupingType = groupingType
        SkeletonProperty = skeletonProperty
        MarkerMethod = markerMethod
        Getter = getter
        Setter = setter
        IndexParameterCount = indexParameterCount
        MetadataToken = skeletonProperty.MetadataToken
    }

    internal prop Name string
    internal prop HolderType Type
    internal prop GroupingType Type
    internal prop SkeletonProperty PropertyInfo
    internal prop MarkerMethod MethodInfo
    internal prop Getter MethodInfo?
    internal prop Setter MethodInfo?
    internal prop IndexParameterCount int32
    internal prop MetadataToken int32
}

/// Describes an imported C# 14 static extension method discovered from an extension grouping type (#6335).
internal class ImportedStaticExtensionMethod {
    internal init(
        name string,
        holderType Type,
        groupingType Type,
        skeletonMethod MethodInfo,
        markerMethod MethodInfo,
        implementation MethodInfo
    ) {
        Name = name
        HolderType = holderType
        GroupingType = groupingType
        SkeletonMethod = skeletonMethod
        MarkerMethod = markerMethod
        Implementation = implementation
        MetadataToken = skeletonMethod.MetadataToken
    }

    internal prop Name string
    internal prop HolderType Type
    internal prop GroupingType Type
    internal prop SkeletonMethod MethodInfo
    internal prop MarkerMethod MethodInfo
    internal prop Implementation MethodInfo
    internal prop MetadataToken int32
}

/// Describes an unloadable C# 14/15 extension-block member whose skeleton metadata
/// references a missing assembly (#6425).
internal class ImportedUnavailableExtensionBlockMember {
    internal init(
        name string,
        holderType Type,
        groupingType Type,
        markerMethod MethodInfo,
        skeletonMember MemberInfo,
        isStatic bool,
        isProperty bool
    ) {
        Name = name
        HolderType = holderType
        GroupingType = groupingType
        MarkerMethod = markerMethod
        SkeletonMember = skeletonMember
        IsStatic = isStatic
        IsProperty = isProperty
        MetadataToken = skeletonMember.MetadataToken
    }

    internal prop Name string
    internal prop HolderType Type
    internal prop GroupingType Type
    internal prop MarkerMethod MethodInfo
    internal prop SkeletonMember MemberInfo
    internal prop IsStatic bool
    internal prop IsProperty bool
    internal prop MetadataToken int32
}

/// Holds the C# 14/15 extension-block members declared by one imported static class (#6335).
internal class ImportedExtensionBlockMembers {
    internal init(
        instanceProperties ImmutableDictionary[string, ImmutableArray[ImportedExtensionProperty]],
        allInstanceProperties ImmutableArray[ImportedExtensionProperty],
        staticProperties ImmutableDictionary[string, ImmutableArray[ImportedExtensionProperty]],
        allStaticProperties ImmutableArray[ImportedExtensionProperty],
        instanceIndexers ImmutableArray[ImportedExtensionIndexer],
        staticMethods ImmutableDictionary[string, ImmutableArray[ImportedStaticExtensionMethod]],
        allStaticMethods ImmutableArray[ImportedStaticExtensionMethod],
        extraInstanceMethods ImmutableArray[MethodInfo],
        unavailableMembers ImmutableArray[ImportedUnavailableExtensionBlockMember] = default(
            ImmutableArray[ImportedUnavailableExtensionBlockMember]
        )
    ) {
        InstanceProperties = instanceProperties
        AllInstanceProperties = allInstanceProperties
        StaticProperties = staticProperties
        AllStaticProperties = allStaticProperties
        InstanceIndexers = instanceIndexers
        StaticMethods = staticMethods
        AllStaticMethods = allStaticMethods
        ExtraInstanceMethods = extraInstanceMethods
        UnavailableMembers = if unavailableMembers.IsDefault {
            ImmutableArray[ImportedUnavailableExtensionBlockMember].Empty
        } else {
            unavailableMembers
        }
    }

    internal prop InstanceProperties ImmutableDictionary[string, ImmutableArray[ImportedExtensionProperty]]
    internal prop AllInstanceProperties ImmutableArray[ImportedExtensionProperty]
    internal prop StaticProperties ImmutableDictionary[string, ImmutableArray[ImportedExtensionProperty]]
    internal prop AllStaticProperties ImmutableArray[ImportedExtensionProperty]
    internal prop InstanceIndexers ImmutableArray[ImportedExtensionIndexer]
    internal prop StaticMethods ImmutableDictionary[string, ImmutableArray[ImportedStaticExtensionMethod]]
    internal prop AllStaticMethods ImmutableArray[ImportedStaticExtensionMethod]
    internal prop ExtraInstanceMethods ImmutableArray[MethodInfo]
    internal prop UnavailableMembers ImmutableArray[ImportedUnavailableExtensionBlockMember]

    internal prop IsEmpty bool -> AllInstanceProperties.IsEmpty &&
        AllStaticProperties.IsEmpty &&
        InstanceIndexers.IsEmpty &&
        AllStaticMethods.IsEmpty &&
        ExtraInstanceMethods.IsEmpty &&
        UnavailableMembers.IsEmpty

    shared {
        internal let Empty ImportedExtensionBlockMembers = ImportedExtensionBlockMembers(
            ImmutableDictionary[string, ImmutableArray[ImportedExtensionProperty]].Empty,
            ImmutableArray[ImportedExtensionProperty].Empty,
            ImmutableDictionary[string, ImmutableArray[ImportedExtensionProperty]].Empty,
            ImmutableArray[ImportedExtensionProperty].Empty,
            ImmutableArray[ImportedExtensionIndexer].Empty,
            ImmutableDictionary[string, ImmutableArray[ImportedStaticExtensionMethod]].Empty,
            ImmutableArray[ImportedStaticExtensionMethod].Empty,
            ImmutableArray[MethodInfo].Empty
        )
    }
}

/// Handle-backed descriptor for an imported C# 14/15 extension property (ADR-0209, #6335).
internal class MetadataExtensionProperty {
    internal init(
        name string,
        holder MetadataTypeSymbol,
        grouping MetadataTypeSymbol,
        skeletonProperty MetadataPropertySymbol,
        markerMethod MetadataMethodSymbol,
        getter MetadataMethodSymbol?,
        setter MetadataMethodSymbol?,
        isStatic bool
    ) {
        Name = name
        Holder = holder
        Grouping = grouping
        SkeletonProperty = skeletonProperty
        MarkerMethod = markerMethod
        Getter = getter
        Setter = setter
        IsStatic = isStatic
    }

    internal prop Name string
    internal prop Holder MetadataTypeSymbol
    internal prop Grouping MetadataTypeSymbol
    internal prop SkeletonProperty MetadataPropertySymbol
    internal prop MarkerMethod MetadataMethodSymbol
    internal prop Getter MetadataMethodSymbol?
    internal prop Setter MetadataMethodSymbol?
    internal prop IsStatic bool
}

/// Handle-backed descriptor for an imported C# 15 extension indexer (ADR-0209, #6335).
internal class MetadataExtensionIndexer {
    internal init(
        name string,
        holder MetadataTypeSymbol,
        grouping MetadataTypeSymbol,
        skeletonProperty MetadataPropertySymbol,
        markerMethod MetadataMethodSymbol,
        getter MetadataMethodSymbol?,
        setter MetadataMethodSymbol?,
        indexParameterCount int32
    ) {
        Name = name
        Holder = holder
        Grouping = grouping
        SkeletonProperty = skeletonProperty
        MarkerMethod = markerMethod
        Getter = getter
        Setter = setter
        IndexParameterCount = indexParameterCount
    }

    internal prop Name string
    internal prop Holder MetadataTypeSymbol
    internal prop Grouping MetadataTypeSymbol
    internal prop SkeletonProperty MetadataPropertySymbol
    internal prop MarkerMethod MetadataMethodSymbol
    internal prop Getter MetadataMethodSymbol?
    internal prop Setter MetadataMethodSymbol?
    internal prop IndexParameterCount int32
}

/// Handle-backed descriptor for an imported C# 14 static extension method (ADR-0209, #6335).
internal class MetadataStaticExtensionMethod {
    internal init(
        name string,
        holder MetadataTypeSymbol,
        grouping MetadataTypeSymbol,
        skeletonMethod MetadataMethodSymbol,
        markerMethod MetadataMethodSymbol,
        implementation MetadataMethodSymbol
    ) {
        Name = name
        Holder = holder
        Grouping = grouping
        SkeletonMethod = skeletonMethod
        MarkerMethod = markerMethod
        Implementation = implementation
    }

    internal prop Name string
    internal prop Holder MetadataTypeSymbol
    internal prop Grouping MetadataTypeSymbol
    internal prop SkeletonMethod MetadataMethodSymbol
    internal prop MarkerMethod MetadataMethodSymbol
    internal prop Implementation MetadataMethodSymbol
}

/// Handle-backed collection of C# 14/15 extension-block members for one holder type (ADR-0209, #6335).
internal class MetadataExtensionBlockMembers {
    internal init(
        instanceProperties ImmutableArray[MetadataExtensionProperty],
        staticProperties ImmutableArray[MetadataExtensionProperty],
        instanceIndexers ImmutableArray[MetadataExtensionIndexer],
        staticMethods ImmutableArray[MetadataStaticExtensionMethod],
        extraInstanceMethods ImmutableArray[MetadataMethodSymbol] = default(ImmutableArray[MetadataMethodSymbol])
    ) {
        InstanceProperties = instanceProperties
        StaticProperties = staticProperties
        InstanceIndexers = instanceIndexers
        StaticMethods = staticMethods
        ExtraInstanceMethods = if extraInstanceMethods.IsDefault {
            ImmutableArray[MetadataMethodSymbol].Empty
        } else {
            extraInstanceMethods
        }
    }

    internal prop InstanceProperties ImmutableArray[MetadataExtensionProperty]
    internal prop StaticProperties ImmutableArray[MetadataExtensionProperty]
    internal prop InstanceIndexers ImmutableArray[MetadataExtensionIndexer]
    internal prop StaticMethods ImmutableArray[MetadataStaticExtensionMethod]
    internal prop ExtraInstanceMethods ImmutableArray[MetadataMethodSymbol]

    internal prop IsEmpty bool -> InstanceProperties.IsEmpty &&
        StaticProperties.IsEmpty &&
        InstanceIndexers.IsEmpty &&
        StaticMethods.IsEmpty &&
        ExtraInstanceMethods.IsEmpty

    shared {
        internal let Empty MetadataExtensionBlockMembers = MetadataExtensionBlockMembers(
            ImmutableArray[MetadataExtensionProperty].Empty,
            ImmutableArray[MetadataExtensionProperty].Empty,
            ImmutableArray[MetadataExtensionIndexer].Empty,
            ImmutableArray[MetadataStaticExtensionMethod].Empty
        )
    }
}

/// Reads C# 14/15 extension-block metadata across both reflection and handle-backed models (ADR-0209, #6335).
internal shared class ImportedExtensionBlockMetadata {
    internal const ExtensionAttributeFullName string = "System.Runtime.CompilerServices.ExtensionAttribute"
    internal const ExtensionMarkerAttributeFullName string = "System.Runtime.CompilerServices.ExtensionMarkerAttribute"
    internal const DefaultMemberAttributeFullName string = "System.Reflection.DefaultMemberAttribute"
    internal const ExtensionMarkerMethodName string = "<Extension>$"

    private const ExtensionAttributeNamespace string = "System.Runtime.CompilerServices"
    private const ExtensionAttributeName string = "ExtensionAttribute"
    private const ExtensionMarkerAttributeName string = "ExtensionMarkerAttribute"
    private const DefaultMemberAttributeNamespace string = "System.Reflection"
    private const DefaultMemberAttributeName string = "DefaultMemberAttribute"
    private const AllDeclared BindingFlags = BindingFlags.Public |
    BindingFlags.NonPublic |
    BindingFlags.Instance |
    BindingFlags.Static |
    BindingFlags.DeclaredOnly

    /// Returns true when [`type`](paramref) is a compiler-synthesized C# 14/15 grouping or marker type.
    /// User-visible type lookup hides these nested types (#6335).
    internal func IsSyntheticExtensionType(type Type?) bool {
        if type == nil || !type.IsNested || !type.IsSpecialName {
            return false
        }
        try {
            if IsExtensionGroupingType(type) {
                return true
            }
            if type.DeclaringType is {} enclosing && IsExtensionGroupingType(enclosing) && IsExtensionMarkerType(type) {
                return true
            }
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return false
        }
        return false
    }

    /// Returns true when [`symbol`](paramref) is a handle-backed C# 14/15 grouping or marker type (ADR-0209).
    internal func IsSyntheticExtensionType(symbol MetadataTypeSymbol?) bool {
        if symbol == nil || symbol.EnclosingType == nil || (symbol.Attributes & TypeAttributes.SpecialName) == 0 {
            return false
        }
        if IsMetadataExtensionGroupingType(symbol) {
            return true
        }
        return symbol.EnclosingType is {} enclosing &&
            IsMetadataExtensionGroupingType(enclosing) &&
            IsMetadataExtensionMarkerType(symbol)
    }

    /// Reads all C# 14/15 extension-block members declared by [`holderType`](paramref) through reflection.
    /// Ordering follows metadata token order so output is deterministic.
    internal func Read(holderType Type) ImportedExtensionBlockMembers {
        if holderType.IsNested || !holderType.IsAbstract || !holderType.IsSealed || holderType.IsGenericTypeDefinition {
            return ImportedExtensionBlockMembers.Empty
        }
        var nestedTypes[]Type
        try {
            nestedTypes = holderType.GetNestedTypes(BindingFlags.Public | BindingFlags.NonPublic)
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return ImportedExtensionBlockMembers.Empty
        }
        if nestedTypes.Length == 0 {
            return ImportedExtensionBlockMembers.Empty
        }
        let groupingTypes = List[Type]()
        for nested in nestedTypes {
            try {
                if IsExtensionGroupingType(nested) {
                    groupingTypes.Add(nested)
                }
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                continue
            }
        }
        if groupingTypes.Count == 0 {
            return ImportedExtensionBlockMembers.Empty
        }
        groupingTypes.Sort((left Type, right Type) -> left.MetadataToken.CompareTo(right.MetadataToken))
        let staticMethods = ClrTypeUtilities
            .SafeGetMethods(
            holderType,
            BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly
        )
            .OrderBy((m MethodInfo) -> m.MetadataToken)
            .ToArray()
        let instancePropsByName = Dictionary[string, List[ImportedExtensionProperty]](StringComparer.Ordinal)
        let allInstanceProps = ImmutableArray.CreateBuilder[ImportedExtensionProperty]()
        let staticPropsByName = Dictionary[string, List[ImportedExtensionProperty]](StringComparer.Ordinal)
        let allStaticProps = ImmutableArray.CreateBuilder[ImportedExtensionProperty]()
        let instanceIndexers = ImmutableArray.CreateBuilder[ImportedExtensionIndexer]()
        let staticMethodsByName = Dictionary[string, List[ImportedStaticExtensionMethod]](StringComparer.Ordinal)
        let allStaticMethods = ImmutableArray.CreateBuilder[ImportedStaticExtensionMethod]()
        let extraInstanceMethods = ImmutableArray.CreateBuilder[MethodInfo]()
        let unavailableMembers = ImmutableArray.CreateBuilder[ImportedUnavailableExtensionBlockMember]()
        let seenExtraTokens = HashSet[int32]()
        for grouping in groupingTypes {
            try {
                let markerMethods = ReadMarkerMethods(grouping)
                if markerMethods.Count == 0 {
                    continue
                }
                let defaultMemberName = TryReadStringAttribute(grouping, DefaultMemberAttributeFullName)
                let groupingArity = if grouping.IsGenericTypeDefinition {
                    grouping.GetGenericArguments().Length
                } else {
                    0
                }
                let properties = ClrTypeUtilities
                    .SafeGetProperties(grouping, AllDeclared)
                    .OrderBy((p PropertyInfo) -> p.MetadataToken)
                    .ToArray()
                for prop in properties {
                    let skeletonGetter MethodInfo? = prop.GetGetMethod(nonPublic: true)
                    let skeletonSetter MethodInfo? = prop.GetSetMethod(nonPublic: true)
                    let primaryAccessor MethodInfo? = skeletonGetter ?? skeletonSetter
                    if primaryAccessor == nil {
                        continue
                    }
                    let markerName = TryReadStringAttribute(prop, ExtensionMarkerAttributeFullName) ??
                        TryReadStringAttribute(primaryAccessor, ExtensionMarkerAttributeFullName)
                    if markerName == nil || !markerMethods.TryGetValue(markerName, out var markerMethod) {
                        continue
                    }
                    let isStatic = primaryAccessor.IsStatic
                    let implGetter = if skeletonGetter != nil {
                        FindLoweredImplementation(staticMethods, groupingArity, markerMethod, skeletonGetter, isStatic)
                    } else {
                        default(MethodInfo?)
                    }
                    let implSetter = if skeletonSetter != nil {
                        FindLoweredImplementation(staticMethods, groupingArity, markerMethod, skeletonSetter, isStatic)
                    } else {
                        default(MethodInfo?)
                    }
                    if implGetter == nil && implSetter == nil {
                        continue
                    }
                    let indexParamCount = prop.GetIndexParameters().Length
                    if !isStatic && indexParamCount > 0 && defaultMemberName != nil && string.Equals(
                        prop.Name,
                        defaultMemberName,
                        StringComparison.Ordinal
                    ) {
                        instanceIndexers.Add(
                            ImportedExtensionIndexer(
                                prop.Name,
                                holderType,
                                grouping,
                                prop,
                                markerMethod,
                                implGetter,
                                implSetter,
                                indexParamCount
                            )
                        )
                    } else if indexParamCount == 0 {
                        let entry = ImportedExtensionProperty(
                            prop.Name,
                            holderType,
                            grouping,
                            prop,
                            markerMethod,
                            implGetter,
                            implSetter,
                            isStatic
                        )
                        if isStatic {
                            allStaticProps.Add(entry)
                            AddPropertyCandidate(staticPropsByName, prop.Name, entry)
                        } else {
                            allInstanceProps.Add(entry)
                            AddPropertyCandidate(instancePropsByName, prop.Name, entry)
                        }
                    }
                }
                let methods = ClrTypeUtilities
                    .SafeGetMethods(grouping, AllDeclared)
                    .OrderBy((m MethodInfo) -> m.MetadataToken)
                    .ToArray()
                for method in methods {
                    if method.IsSpecialName {
                        continue
                    }
                    let markerName = TryReadStringAttribute(method, ExtensionMarkerAttributeFullName)
                    if markerName == nil || !markerMethods.TryGetValue(markerName, out var markerMethod) {
                        continue
                    }
                    let impl = FindLoweredImplementation(
                        staticMethods,
                        groupingArity,
                        markerMethod,
                        method,
                        method.IsStatic
                    )
                    if impl == nil {
                        continue
                    }
                    if method.IsStatic {
                        let staticEntry = ImportedStaticExtensionMethod(
                            method.Name,
                            holderType,
                            grouping,
                            method,
                            markerMethod,
                            impl
                        )
                        allStaticMethods.Add(staticEntry)
                        AddStaticMethodCandidate(staticMethodsByName, method.Name, staticEntry)
                    } else if !HasCustomAttribute(impl, ExtensionAttributeFullName) && seenExtraTokens.Add(
                        impl.MetadataToken
                    ) {
                        extraInstanceMethods.Add(impl)
                    }
                }
                for unavailableMethod in ClrTypeUtilities.GetUnavailableDeclaredMethods(grouping, AllDeclared).OrderBy(
                    (m MethodInfo) -> m.MetadataToken
                ) {
                    if unavailableMethod.IsSpecialName {
                        continue
                    }
                    let markerName = TryReadStringAttribute(unavailableMethod, ExtensionMarkerAttributeFullName)
                    if markerName == nil || !markerMethods.TryGetValue(markerName, out var markerMethod) {
                        continue
                    }
                    unavailableMembers.Add(
                        ImportedUnavailableExtensionBlockMember(
                            unavailableMethod.Name,
                            holderType,
                            grouping,
                            markerMethod,
                            unavailableMethod,
                            isStatic: unavailableMethod.IsStatic,
                            isProperty: false
                        )
                    )
                }
                for unavailableProp in ClrTypeUtilities.GetUnavailableDeclaredProperties(grouping, AllDeclared).OrderBy(
                    (p PropertyInfo) -> p.MetadataToken
                ) {
                    let skelGet MethodInfo? = unavailableProp.GetGetMethod(nonPublic: true)
                    let skelSet MethodInfo? = unavailableProp.GetSetMethod(nonPublic: true)
                    let primaryAccessor MethodInfo? = skelGet ?? skelSet
                    if primaryAccessor == nil {
                        continue
                    }
                    let markerName = TryReadStringAttribute(unavailableProp, ExtensionMarkerAttributeFullName) ??
                        TryReadStringAttribute(primaryAccessor, ExtensionMarkerAttributeFullName)
                    if markerName == nil || !markerMethods.TryGetValue(markerName, out var markerMethod) {
                        continue
                    }
                    unavailableMembers.Add(
                        ImportedUnavailableExtensionBlockMember(
                            unavailableProp.Name,
                            holderType,
                            grouping,
                            markerMethod,
                            unavailableProp,
                            isStatic: primaryAccessor.IsStatic,
                            isProperty: true
                        )
                    )
                }
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                continue
            }
        }
        return ImportedExtensionBlockMembers(
            FreezePropertyMap(instancePropsByName),
            allInstanceProps.ToImmutable(),
            FreezePropertyMap(staticPropsByName),
            allStaticProps.ToImmutable(),
            instanceIndexers.ToImmutable(),
            FreezeStaticMethodMap(staticMethodsByName),
            allStaticMethods.ToImmutable(),
            extraInstanceMethods.ToImmutable(),
            unavailableMembers.ToImmutable()
        )
    }

    /// Reads all C# 14/15 extension-block members declared by [`holder`](paramref) via metadata handles (ADR-0209).
    internal func Read(holder MetadataTypeSymbol) MetadataExtensionBlockMembers {
        if holder.EnclosingType != nil ||
            (holder.Attributes & TypeAttributes.Abstract) == 0 ||
            (holder.Attributes & TypeAttributes.Sealed) == 0 ||
            !holder.GenericParameters.IsEmpty {
            return MetadataExtensionBlockMembers.Empty
        }
        let module = holder.Module
        let reader = module.Reader
        let nestedHandles = reader.GetTypeDefinition(holder.Handle).GetNestedTypes()
        if nestedHandles.IsEmpty {
            return MetadataExtensionBlockMembers.Empty
        }
        let groupingTypes = List[MetadataTypeSymbol]()
        for nestedHandle in nestedHandles {
            let nested = module.GetTypeSymbol(nestedHandle)
            if IsMetadataExtensionGroupingType(nested) {
                groupingTypes.Add(nested)
            }
        }
        if groupingTypes.Count == 0 {
            return MetadataExtensionBlockMembers.Empty
        }
        let staticMethods = List[MetadataMethodSymbol]()
        for method in holder.Methods {
            if (method.Flags & MethodAttributes.Static) != 0 {
                staticMethods.Add(method)
            }
        }
        let instanceProps = ImmutableArray.CreateBuilder[MetadataExtensionProperty]()
        let staticProps = ImmutableArray.CreateBuilder[MetadataExtensionProperty]()
        let instanceIndexers = ImmutableArray.CreateBuilder[MetadataExtensionIndexer]()
        let staticExtensionMethods = ImmutableArray.CreateBuilder[MetadataStaticExtensionMethod]()
        let extraInstanceMethods = ImmutableArray.CreateBuilder[MetadataMethodSymbol]()
        let seenExtraHandles = HashSet[MethodDefinitionHandle]()
        for grouping in groupingTypes {
            let markerMethods = ReadMetadataMarkerMethods(grouping)
            if markerMethods.Count == 0 {
                continue
            }
            let defaultMemberName = TryReadMetadataStringAttribute(
                module,
                grouping.Handle,
                DefaultMemberAttributeNamespace,
                DefaultMemberAttributeName
            )
            let groupingArity = grouping.GenericParameters.Length
            for prop in grouping.Properties {
                let skeletonGetter = if prop.Getter.IsNil {
                    default(MetadataMethodSymbol?)
                } else {
                    module.GetMethodSymbol(prop.Getter)
                }
                let skeletonSetter = if prop.Setter.IsNil {
                    default(MetadataMethodSymbol?)
                } else {
                    module.GetMethodSymbol(prop.Setter)
                }
                let primaryAccessor = skeletonGetter ?? skeletonSetter
                if primaryAccessor == nil {
                    continue
                }
                let markerName = TryReadMetadataStringAttribute(
                    module,
                    prop.Handle,
                    ExtensionAttributeNamespace,
                    ExtensionMarkerAttributeName
                ) ??
                    TryReadMetadataStringAttribute(
                    module,
                    primaryAccessor.Handle,
                    ExtensionAttributeNamespace,
                    ExtensionMarkerAttributeName
                )
                if markerName == nil || !markerMethods.TryGetValue(markerName, out var markerMethod) {
                    continue
                }
                let isStatic = (primaryAccessor.Flags & MethodAttributes.Static) != 0
                let implGetter = if skeletonGetter != nil {
                    FindMetadataLoweredImplementation(
                        staticMethods,
                        groupingArity,
                        markerMethod,
                        skeletonGetter,
                        isStatic
                    )
                } else {
                    default(MetadataMethodSymbol?)
                }
                let implSetter = if skeletonSetter != nil {
                    FindMetadataLoweredImplementation(
                        staticMethods,
                        groupingArity,
                        markerMethod,
                        skeletonSetter,
                        isStatic
                    )
                } else {
                    default(MetadataMethodSymbol?)
                }
                if implGetter == nil && implSetter == nil {
                    continue
                }
                if !MetadataMemberLookup.HasCompleteReadableSignature(prop) {
                    continue
                }
                let indexParamCount = prop.Signature.Parameters.Length
                if !isStatic && indexParamCount > 0 && defaultMemberName != nil && string.Equals(
                    prop.Name,
                    defaultMemberName,
                    StringComparison.Ordinal
                ) {
                    instanceIndexers.Add(
                        MetadataExtensionIndexer(
                            prop.Name,
                            holder,
                            grouping,
                            prop,
                            markerMethod,
                            implGetter,
                            implSetter,
                            indexParamCount
                        )
                    )
                } else if indexParamCount == 0 {
                    let entry = MetadataExtensionProperty(
                        prop.Name,
                        holder,
                        grouping,
                        prop,
                        markerMethod,
                        implGetter,
                        implSetter,
                        isStatic
                    )
                    if isStatic {
                        staticProps.Add(entry)
                    } else {
                        instanceProps.Add(entry)
                    }
                }
            }
            for method in grouping.Methods {
                if (method.Flags & MethodAttributes.SpecialName) != 0 {
                    continue
                }
                let markerName = TryReadMetadataStringAttribute(
                    module,
                    method.Handle,
                    ExtensionAttributeNamespace,
                    ExtensionMarkerAttributeName
                )
                if markerName == nil || !markerMethods.TryGetValue(markerName, out var markerMethod) {
                    continue
                }
                let isStatic = (method.Flags & MethodAttributes.Static) != 0
                let impl = FindMetadataLoweredImplementation(
                    staticMethods,
                    groupingArity,
                    markerMethod,
                    method,
                    isStatic: isStatic
                )
                if impl == nil {
                    continue
                }
                if isStatic {
                    staticExtensionMethods.Add(
                        MetadataStaticExtensionMethod(method.Name, holder, grouping, method, markerMethod, impl)
                    )
                } else if !MetadataMemberLookup.HasResolvedExtensionAttribute(holder.Module, impl.Handle) &&
                    MetadataMemberLookup.HasCompleteReadableSignature(impl) &&
                    MetadataMemberLookup.HasCompleteReadableSignature(method) && seenExtraHandles.Add(impl.Handle) {
                    extraInstanceMethods.Add(impl)
                }
            }
        }
        return MetadataExtensionBlockMembers(
            instanceProps.ToImmutable(),
            staticProps.ToImmutable(),
            instanceIndexers.ToImmutable(),
            staticExtensionMethods.ToImmutable(),
            extraInstanceMethods.ToImmutable()
        )
    }

    /// Formats reflection-discovered extension-block members for ADR-0209 parity comparison.
    internal func Describe(members ImportedExtensionBlockMembers) List[string] {
        let lines = List[string]()
        for prop in members.AllInstanceProperties {
            lines.Add(
                "inst-prop|" +
                    prop.Name +
                    "|" +
                    FormatToken(prop.Getter?.MetadataToken ?? 0) +
                    "|" +
                    FormatToken(prop.Setter?.MetadataToken ?? 0) +
                    "|" +
                    FormatToken(prop.MarkerMethod.MetadataToken)
            )
        }
        for prop in members.AllStaticProperties {
            lines.Add(
                "stat-prop|" +
                    prop.Name +
                    "|" +
                    FormatToken(prop.Getter?.MetadataToken ?? 0) +
                    "|" +
                    FormatToken(prop.Setter?.MetadataToken ?? 0) +
                    "|" +
                    FormatToken(prop.MarkerMethod.MetadataToken)
            )
        }
        for idx in members.InstanceIndexers {
            lines.Add(
                "inst-idx|" + idx.Name + "|" + idx.IndexParameterCount.ToString() +
                    "|" +
                    FormatToken(idx.Getter?.MetadataToken ?? 0) +
                    "|" +
                    FormatToken(idx.Setter?.MetadataToken ?? 0) +
                    "|" +
                    FormatToken(idx.MarkerMethod.MetadataToken)
            )
        }
        for method in members.AllStaticMethods {
            lines.Add(
                "stat-meth|" +
                    method.Name +
                    "|" +
                    FormatToken(method.Implementation.MetadataToken) +
                    "|" +
                    FormatToken(method.MarkerMethod.MetadataToken)
            )
        }
        return lines
    }

    /// Formats handle-discovered extension-block members for ADR-0209 parity comparison.
    internal func Describe(members MetadataExtensionBlockMembers) List[string] {
        let lines = List[string]()
        for prop in members.InstanceProperties {
            lines.Add(
                "inst-prop|" +
                    prop.Name +
                    "|" +
                    FormatHandleToken(prop.Getter?.Handle) +
                    "|" +
                    FormatHandleToken(prop.Setter?.Handle) +
                    "|" +
                    FormatHandleToken(prop.MarkerMethod.Handle)
            )
        }
        for prop in members.StaticProperties {
            lines.Add(
                "stat-prop|" +
                    prop.Name +
                    "|" +
                    FormatHandleToken(prop.Getter?.Handle) +
                    "|" +
                    FormatHandleToken(prop.Setter?.Handle) +
                    "|" +
                    FormatHandleToken(prop.MarkerMethod.Handle)
            )
        }
        for idx in members.InstanceIndexers {
            lines.Add(
                "inst-idx|" + idx.Name + "|" + idx.IndexParameterCount.ToString() +
                    "|" +
                    FormatHandleToken(idx.Getter?.Handle) +
                    "|" +
                    FormatHandleToken(idx.Setter?.Handle) +
                    "|" +
                    FormatHandleToken(idx.MarkerMethod.Handle)
            )
        }
        for method in members.StaticMethods {
            lines.Add(
                "stat-meth|" +
                    method.Name +
                    "|" +
                    FormatHandleToken(method.Implementation.Handle) +
                    "|" +
                    FormatHandleToken(method.MarkerMethod.Handle)
            )
        }
        return lines
    }

    private func FormatToken(token int32) string -> token.ToString("x8")

    private func FormatHandleToken(handle MethodDefinitionHandle?) string -> if handle is {} h {
        MetadataTokens.GetToken(h).ToString("x8")
    } else {
        "00000000"
    }

    private func IsExtensionGroupingType(type Type) bool -> type.IsNested &&
        type.IsSpecialName &&
        type.IsSealed &&
        !type.IsAbstract &&
        HasCustomAttribute(type, ExtensionAttributeFullName)

    private func IsExtensionMarkerType(type Type) bool {
        if !type.IsNested || !type.IsSpecialName || !type.IsAbstract || !type.IsSealed {
            return false
        }
        return FindMarkerMethod(type) != nil
    }

    private func FindMarkerMethod(markerType Type) MethodInfo? {
        for method in ClrTypeUtilities.SafeGetMethods(
            markerType,
            BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly
        ) {
            if method.IsSpecialName && string.Equals(
                method.Name,
                ExtensionMarkerMethodName,
                StringComparison.Ordinal
            ) &&
                method.GetParameters().Length == 1 {
                return method
            }
        }
        return nil
    }

    private func ReadMarkerMethods(groupingType Type) Dictionary[string, MethodInfo] {
        let markers = Dictionary[string, MethodInfo](StringComparer.Ordinal)
        var nested[]Type
        try {
            nested = groupingType.GetNestedTypes(BindingFlags.Public | BindingFlags.NonPublic)
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return markers
        }
        for candidate in nested {
            if !candidate.IsSpecialName || !candidate.IsAbstract || !candidate.IsSealed {
                continue
            }
            let markerMethod = FindMarkerMethod(candidate)
            if markerMethod != nil {
                markers[candidate.Name] = markerMethod
            }
        }
        return markers
    }

    private func FindLoweredImplementation(
        staticMethods[]MethodInfo,
        groupingArity int32,
        markerMethod MethodInfo,
        skeletonMethod MethodInfo,
        isStatic bool
    ) MethodInfo? {
        let skeletonMethodArity = if skeletonMethod.IsGenericMethod {
            skeletonMethod.GetGenericArguments().Length
        } else {
            0
        }
        let expectedGenericArity = groupingArity + skeletonMethodArity
        let skeletonParams = skeletonMethod.GetParameters()
        let receiverOffset = if isStatic {
            0
        } else {
            1
        }
        let expectedParamCount = receiverOffset + skeletonParams.Length
        let markerParams = markerMethod.GetParameters()
        if !isStatic && markerParams.Length != 1 {
            return nil
        }
        let useRawMetadataForFnPtr = MethodContainsFunctionPointer(skeletonMethod) ||
            (!isStatic && MethodContainsFunctionPointer(markerMethod))
        for candidate in staticMethods {
            if !string.Equals(candidate.Name, skeletonMethod.Name, StringComparison.Ordinal) {
                continue
            }
            let candidateArity = if candidate.IsGenericMethod {
                candidate.GetGenericArguments().Length
            } else {
                0
            }
            if candidateArity != expectedGenericArity {
                continue
            }
            var candidateParams[]ParameterInfo
            try {
                candidateParams = candidate.GetParameters()
            } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
                continue
            }
            if candidateParams.Length != expectedParamCount {
                continue
            }
            if !isStatic {
                let markerParam = markerParams[0]
                let implReceiver = candidateParams[0]
                if markerParam.IsIn != implReceiver.IsIn || markerParam.IsOut != implReceiver.IsOut {
                    continue
                }
            }
            var flagsMatch = true
            for var i = 0; i < skeletonParams.Length; i++ {
                let sp = skeletonParams[i]
                let cp = candidateParams[receiverOffset + i]
                if sp.IsIn != cp.IsIn || sp.IsOut != cp.IsOut {
                    flagsMatch = false
                    break
                }
            }
            if !flagsMatch {
                continue
            }
            if useRawMetadataForFnPtr &&
                TryMatchReflectionMetadataSignature(
                skeletonMethod,
                markerMethod,
                candidate,
                groupingArity,
                isStatic,
                out var rawMatched
            ) {
                if rawMatched {
                    return candidate
                }
                continue
            }
            if !isStatic &&
                !ReflectionSignatureTypesMatch(
                ClrNullability.GetSignatureType(markerParams[0]),
                ClrNullability.GetSignatureType(candidateParams[0]),
                groupingArity
            ) {
                continue
            }
            var paramsMatch = true
            for var i = 0; i < skeletonParams.Length; i++ {
                if !ReflectionSignatureTypesMatch(
                    ClrNullability.GetSignatureType(skeletonParams[i]),
                    ClrNullability.GetSignatureType(candidateParams[receiverOffset + i]),
                    groupingArity
                ) {
                    paramsMatch = false
                    break
                }
            }
            if !paramsMatch {
                continue
            }
            if !ReflectionSignatureTypesMatch(
                ClrNullability.GetSignatureType(skeletonMethod.ReturnParameter),
                ClrNullability.GetSignatureType(candidate.ReturnParameter),
                groupingArity
            ) {
                continue
            }
            return candidate
        }
        return nil
    }

    private func MethodContainsFunctionPointer(method MethodInfo) bool {
        if ClrNullability.ContainsFunctionPointer(method.ReturnType) {
            return true
        }
        for param in method.GetParameters() {
            if ClrNullability.ContainsFunctionPointer(param.ParameterType) {
                return true
            }
        }
        return false
    }

    /// Compares raw ECMA-335 method signatures from the assembly image when function pointers are present,
    /// because `MetadataLoadContext` can conflate modified function-pointer calling conventions under
    /// compound wrappers on generic type definitions (#6335).
    private func TryMatchReflectionMetadataSignature(
        skeletonMethod MethodInfo,
        markerMethod MethodInfo,
        candidate MethodInfo,
        groupingArity int32,
        isStatic bool,
        out matched bool
    ) bool {
        matched = false
        using let image = ReferenceResolver.OpenAssemblyImage(skeletonMethod.Module.Assembly)
        if image == nil {
            return false
        }
        try {
            using let pe = PEReader(image)
            let reader = pe.GetMetadataReader()
            let skelHandle = MetadataTokens.MethodDefinitionHandle(skeletonMethod.MetadataToken & 0xffffff)
            let candHandle = MetadataTokens.MethodDefinitionHandle(candidate.MetadataToken & 0xffffff)
            let skelDef = reader.GetMethodDefinition(skelHandle)
            let candDef = reader.GetMethodDefinition(candHandle)
            let provider = RawExtensionSignatureProvider.Instance
            let skelSig = skelDef.DecodeSignature(provider, (IsSkeleton: true, GroupingArity: groupingArity))
            let candSig = candDef.DecodeSignature(provider, (IsSkeleton: false, GroupingArity: 0))
            let receiverOffset = if isStatic {
                0
            } else {
                1
            }
            if candSig.ParameterTypes.Length != receiverOffset + skelSig.ParameterTypes.Length {
                return true
            }
            if !isStatic {
                let markerHandle = MetadataTokens.MethodDefinitionHandle(markerMethod.MetadataToken & 0xffffff)
                let markerSig = reader.GetMethodDefinition(markerHandle).DecodeSignature(
                    provider,
                    (IsSkeleton: true, GroupingArity: groupingArity)
                )
                if markerSig.ParameterTypes.Length != 1 || !string.Equals(
                    markerSig.ParameterTypes[0],
                    candSig.ParameterTypes[0],
                    StringComparison.Ordinal
                ) {
                    return true
                }
            }
            if !string.Equals(skelSig.ReturnType, candSig.ReturnType, StringComparison.Ordinal) {
                return true
            }
            for var i = 0; i < skelSig.ParameterTypes.Length; i++ {
                if !string.Equals(
                    skelSig.ParameterTypes[i],
                    candSig.ParameterTypes[receiverOffset + i],
                    StringComparison.Ordinal
                ) {
                    return true
                }
            }
            matched = true
            return true
        } catch (ex Exception) when !(ex is OutOfMemoryException) {
            return false
        }
    }

    private class RawExtensionSignatureProvider : ISignatureTypeProvider[
        string,
        (IsSkeleton bool, GroupingArity int32)
    ] {
        shared {
            internal let Instance RawExtensionSignatureProvider = RawExtensionSignatureProvider()
        }

        func GetPrimitiveType(typeCode PrimitiveTypeCode) string -> "p:" + typeCode.ToString()

        func GetTypeFromDefinition(reader MetadataReader, handle TypeDefinitionHandle, rawTypeKind uint8) string ->
        "def:" + MetadataTokens.GetToken(handle).ToString()

        func GetTypeFromReference(reader MetadataReader, handle TypeReferenceHandle, rawTypeKind uint8) string ->
        "ref:" + MetadataTokens.GetToken(handle).ToString()

        func GetTypeFromSpecification(
            reader MetadataReader,
            genericContext(IsSkeleton bool, GroupingArity int32),
            handle TypeSpecificationHandle,
            rawTypeKind uint8
        ) string -> reader
            .GetTypeSpecification(handle).DecodeSignature(this, genericContext)

        func GetSZArrayType(elementType string) string -> elementType + "[]"

        func GetArrayType(elementType string, shape ArrayShape) string -> elementType + "[r" + shape.Rank.ToString() +
            "]"

        func GetByReferenceType(elementType string) string -> elementType + "&"

        func GetPointerType(elementType string) string -> elementType + "*"

        func GetPinnedType(elementType string) string -> elementType

        func GetGenericInstantiation(genericType string, typeArguments ImmutableArray[string]) string -> genericType +
            "<" +
            string.Join(",", typeArguments) + ">"

        func GetGenericTypeParameter(
            genericContext(IsSkeleton bool, GroupingArity int32),
            index int32
        ) string -> if genericContext.IsSkeleton {
            "!!" + index.ToString()
        } else {
            "!" + index.ToString()
        }

        func GetGenericMethodParameter(
            genericContext(IsSkeleton bool, GroupingArity int32),
            index int32
        ) string -> if genericContext.IsSkeleton {
            "!!" + (genericContext.GroupingArity + index).ToString()
        } else {
            "!!" + index.ToString()
        }

        func GetModifiedType(modifier string, unmodifiedType string, isRequired bool) string -> if isRequired {
            "modreq(" + modifier + ") " + unmodifiedType
        } else {
            "modopt(" + modifier + ") " + unmodifiedType
        }

        func GetFunctionPointerType(signature MethodSignature[string]) string -> "fnptr(" +
            signature.Header.RawValue.ToString() +
            ":" +
            signature.RequiredParameterCount.ToString() + ":" + signature.ReturnType + ":" + string.Join(
            ",",
            signature.ParameterTypes
        ) +
            ")"
    }

    internal func ReflectionSignatureTypesMatch(
        skeletonType Type,
        implType Type,
        groupingArity int32,
        compareModifiers bool = false
    ) bool {
        if compareModifiers && !ReflectionCustomModifiersMatch(skeletonType, implType) {
            return false
        }
        // Preserve modified compound wrappers (ByRef, Pointer, Array, GenericType, FunctionPointer)
        // so element/argument types keep function-pointer calling conventions and custom modifiers (#6335).
        if skeletonType.IsByRef || implType.IsByRef {
            return skeletonType.IsByRef && implType.IsByRef && skeletonType.GetElementType() is {} se &&
                implType.GetElementType() is {} ie &&
                ReflectionSignatureTypesMatch(se, ie, groupingArity, compareModifiers)
        }
        if skeletonType.IsPointer || implType.IsPointer {
            return skeletonType.IsPointer && implType.IsPointer && skeletonType.GetElementType() is {} se &&
                implType.GetElementType() is {} ie &&
                ReflectionSignatureTypesMatch(se, ie, groupingArity, compareModifiers)
        }
        if skeletonType.IsFunctionPointer || implType.IsFunctionPointer {
            if !skeletonType.IsFunctionPointer || !implType.IsFunctionPointer {
                return false
            }
            if skeletonType.IsUnmanagedFunctionPointer != implType.IsUnmanagedFunctionPointer {
                return false
            }
            let sModified = !object.ReferenceEquals(skeletonType, skeletonType.UnderlyingSystemType)
            let iModified = !object.ReferenceEquals(implType, implType.UnderlyingSystemType)
            if sModified && iModified {
                let sConvs = SafeGetFunctionPointerCallingConventions(skeletonType)
                let iConvs = SafeGetFunctionPointerCallingConventions(implType)
                if sConvs.Length != iConvs.Length {
                    return false
                }
                for var c = 0; c < sConvs.Length; c++ {
                    if !ClrTypeUtilities.AreSame(sConvs[c], iConvs[c]) {
                        return false
                    }
                }
            }
            let sRet = skeletonType.GetFunctionPointerReturnType()
            let iRet = implType.GetFunctionPointerReturnType()
            if !ReflectionSignatureTypesMatch(sRet, iRet, groupingArity, compareModifiers: true) {
                return false
            }
            let sParams = skeletonType.GetFunctionPointerParameterTypes()
            let iParams = implType.GetFunctionPointerParameterTypes()
            if sParams.Length != iParams.Length {
                return false
            }
            for var k = 0; k < sParams.Length; k++ {
                if !ReflectionSignatureTypesMatch(sParams[k], iParams[k], groupingArity, compareModifiers: true) {
                    return false
                }
            }
            return true
        }
        if skeletonType.IsArray || implType.IsArray {
            return skeletonType.IsArray && implType.IsArray && skeletonType.GetArrayRank() == implType.GetArrayRank() &&
                skeletonType.IsSZArray == implType.IsSZArray &&
                skeletonType.GetElementType() is {} se && implType.GetElementType() is {} ie &&
                ReflectionSignatureTypesMatch(se, ie, groupingArity, compareModifiers)
        }
        let sLeaf = skeletonType.UnderlyingSystemType
        let iLeaf = implType.UnderlyingSystemType
        if sLeaf.IsGenericParameter {
            if !iLeaf.IsGenericParameter || iLeaf.DeclaringMethod == nil {
                return false
            }
            let expectedPosition = if sLeaf.DeclaringMethod == nil {
                sLeaf.GenericParameterPosition
            } else {
                groupingArity + sLeaf.GenericParameterPosition
            }
            return iLeaf.GenericParameterPosition == expectedPosition
        }
        if iLeaf.IsGenericParameter {
            return false
        }
        if skeletonType.IsGenericType || implType.IsGenericType {
            if !skeletonType.IsGenericType || !implType.IsGenericType {
                return false
            }
            let sDef = if sLeaf.IsGenericTypeDefinition {
                sLeaf
            } else {
                sLeaf.GetGenericTypeDefinition()
            }
            let iDef = if iLeaf.IsGenericTypeDefinition {
                iLeaf
            } else {
                iLeaf.GetGenericTypeDefinition()
            }
            if !ClrTypeUtilities.AreSame(sDef, iDef) {
                return false
            }
            let sArgs = skeletonType.GetGenericArguments()
            let iArgs = implType.GetGenericArguments()
            if sArgs.Length != iArgs.Length {
                return false
            }
            for var i = 0; i < sArgs.Length; i++ {
                if !ReflectionSignatureTypesMatch(sArgs[i], iArgs[i], groupingArity, compareModifiers) {
                    return false
                }
            }
            return true
        }
        return ClrTypeUtilities.AreSame(sLeaf, iLeaf)
    }

    private func SafeGetFunctionPointerCallingConventions(type Type)[]Type {
        try {
            return type.GetFunctionPointerCallingConventions()
        } catch (ex Exception) when ex is InvalidOperationException or NotSupportedException {
            return Array.Empty[Type]()
        }
    }

    private func ReflectionCustomModifiersMatch(s Type, i Type) bool {
        let sModified = !object.ReferenceEquals(s, s.UnderlyingSystemType)
        let iModified = !object.ReferenceEquals(i, i.UnderlyingSystemType)
        if !sModified && !iModified {
            return true
        }
        let sOpt = if sModified {
            s.GetOptionalCustomModifiers()
        } else {
            Array.Empty[Type]()
        }
        let iOpt = if iModified {
            i.GetOptionalCustomModifiers()
        } else {
            Array.Empty[Type]()
        }
        if sOpt.Length != iOpt.Length {
            return false
        }
        for var m = 0; m < sOpt.Length; m++ {
            if !ClrTypeUtilities.AreSame(sOpt[m], iOpt[m]) {
                return false
            }
        }
        let sReq = if sModified {
            s.GetRequiredCustomModifiers()
        } else {
            Array.Empty[Type]()
        }
        let iReq = if iModified {
            i.GetRequiredCustomModifiers()
        } else {
            Array.Empty[Type]()
        }
        if sReq.Length != iReq.Length {
            return false
        }
        for var m = 0; m < sReq.Length; m++ {
            if !ClrTypeUtilities.AreSame(sReq[m], iReq[m]) {
                return false
            }
        }
        return true
    }

    private func HasCustomAttribute(member MemberInfo, fullName string) bool {
        try {
            for attr in member.GetCustomAttributesData() {
                if string.Equals(attr.AttributeType.FullName, fullName, StringComparison.Ordinal) {
                    return true
                }
            }
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return false
        }
        return false
    }

    private func TryReadStringAttribute(member MemberInfo, fullName string) string? {
        try {
            for attr in member.GetCustomAttributesData() {
                if !string.Equals(attr.AttributeType.FullName, fullName, StringComparison.Ordinal) {
                    continue
                }
                if attr.ConstructorArguments.Count == 1 && attr.ConstructorArguments[0].Value is string text {
                    return text
                }
            }
        } catch (ex Exception) when ClrTypeUtilities.IsMetadataLoadFailure(ex) {
            return nil
        }
        return nil
    }

    private func AddPropertyCandidate(
        entries Dictionary[string, List[ImportedExtensionProperty]],
        name string,
        entry ImportedExtensionProperty
    ) {
        if !entries.TryGetValue(name, out var bucket) {
            bucket = List[ImportedExtensionProperty]()
            entries.Add(name, bucket)
        }
        bucket.Add(entry)
    }

    private func AddStaticMethodCandidate(
        entries Dictionary[string, List[ImportedStaticExtensionMethod]],
        name string,
        entry ImportedStaticExtensionMethod
    ) {
        if !entries.TryGetValue(name, out var bucket) {
            bucket = List[ImportedStaticExtensionMethod]()
            entries.Add(name, bucket)
        }
        bucket.Add(entry)
    }

    private func FreezePropertyMap(entries Dictionary[string, List[ImportedExtensionProperty]]) ImmutableDictionary[
        string,
        ImmutableArray[ImportedExtensionProperty]
    ] {
        if entries.Count == 0 {
            return ImmutableDictionary[string, ImmutableArray[ImportedExtensionProperty]].Empty
        }
        let builder = ImmutableDictionary.CreateBuilder[string, ImmutableArray[ImportedExtensionProperty]](
            StringComparer.Ordinal
        )
        for pair in entries {
            builder.Add(pair.Key, pair.Value.ToImmutableArray())
        }
        return builder.ToImmutable()
    }

    private func FreezeStaticMethodMap(
        entries Dictionary[string, List[ImportedStaticExtensionMethod]]
    ) ImmutableDictionary[string, ImmutableArray[ImportedStaticExtensionMethod]] {
        if entries.Count == 0 {
            return ImmutableDictionary[string, ImmutableArray[ImportedStaticExtensionMethod]].Empty
        }
        let builder = ImmutableDictionary.CreateBuilder[string, ImmutableArray[ImportedStaticExtensionMethod]](
            StringComparer.Ordinal
        )
        for pair in entries {
            builder.Add(pair.Key, pair.Value.ToImmutableArray())
        }
        return builder.ToImmutable()
    }

    // Handle-backed (ADR-0209) helpers.

    private func IsMetadataExtensionGroupingType(symbol MetadataTypeSymbol) bool -> symbol.EnclosingType != nil &&
        (symbol.Attributes & TypeAttributes.SpecialName) != 0 &&
        (symbol.Attributes & TypeAttributes.Sealed) != 0 &&
        (symbol.Attributes & TypeAttributes.Abstract) == 0 &&
        HasMetadataCustomAttribute(symbol.Module, symbol.Handle, ExtensionAttributeNamespace, ExtensionAttributeName)

    private func IsMetadataExtensionMarkerType(symbol MetadataTypeSymbol) bool {
        if symbol.EnclosingType == nil ||
            (symbol.Attributes & TypeAttributes.SpecialName) == 0 ||
            (symbol.Attributes & TypeAttributes.Abstract) == 0 ||
            (symbol.Attributes & TypeAttributes.Sealed) == 0 {
            return false
        }
        return FindMetadataMarkerMethod(symbol) != nil
    }

    private func FindMetadataMarkerMethod(marker MetadataTypeSymbol) MetadataMethodSymbol? {
        for method in marker.Methods {
            if (method.Flags & MethodAttributes.Static) != 0 &&
                (method.Flags & MethodAttributes.SpecialName) != 0 &&
                string.Equals(method.Name, ExtensionMarkerMethodName, StringComparison.Ordinal) &&
                MetadataMemberLookup.HasCompleteReadableSignature(method) && method.Signature.Parameters.Length == 1 {
                return method
            }
        }
        return nil
    }

    private func ReadMetadataMarkerMethods(grouping MetadataTypeSymbol) Dictionary[string, MetadataMethodSymbol] {
        let markers = Dictionary[string, MetadataMethodSymbol](StringComparer.Ordinal)
        let module = grouping.Module
        let nestedHandles = module.Reader.GetTypeDefinition(grouping.Handle).GetNestedTypes()
        for nestedHandle in nestedHandles {
            let nested = module.GetTypeSymbol(nestedHandle)
            if (nested.Attributes & TypeAttributes.SpecialName) == 0 ||
                (nested.Attributes & TypeAttributes.Abstract) == 0 ||
                (nested.Attributes & TypeAttributes.Sealed) == 0 {
                continue
            }
            let markerMethod = FindMetadataMarkerMethod(nested)
            if markerMethod != nil {
                markers[nested.Name] = markerMethod
            }
        }
        return markers
    }

    private func FindMetadataLoweredImplementation(
        staticMethods List[MetadataMethodSymbol],
        groupingArity int32,
        markerMethod MetadataMethodSymbol,
        skeletonMethod MetadataMethodSymbol,
        isStatic bool
    ) MetadataMethodSymbol? {
        if !MetadataMemberLookup.HasCompleteReadableSignature(skeletonMethod) ||
            !MetadataMemberLookup.HasCompleteReadableSignature(markerMethod) {
            return nil
        }
        let expectedGenericArity = groupingArity + skeletonMethod.GenericParameters.Parameters.Length
        let skeletonSig = skeletonMethod.Signature
        let markerSig = markerMethod.Signature
        let receiverOffset = if isStatic {
            0
        } else {
            1
        }
        let expectedParamCount = receiverOffset + skeletonSig.Parameters.Length
        if !isStatic && markerSig.Parameters.Length != 1 {
            return nil
        }
        for candidate in staticMethods {
            if !string.Equals(candidate.Name, skeletonMethod.Name, StringComparison.Ordinal) {
                continue
            }
            if candidate.GenericParameters.Parameters.Length != expectedGenericArity {
                continue
            }
            if !MetadataMemberLookup.HasCompleteReadableSignature(candidate) {
                continue
            }
            let candidateSig = candidate.Signature
            if candidateSig.Parameters.Length != expectedParamCount {
                continue
            }
            if !isStatic {
                let markerParam = markerSig.Parameters[0]
                let implReceiver = candidateSig.Parameters[0]
                if ((markerParam.Attributes & ParameterAttributes.In) != 0) !=
                ((implReceiver.Attributes & ParameterAttributes.In) != 0) ||
                    ((markerParam.Attributes & ParameterAttributes.Out) != 0) !=
                ((implReceiver.Attributes & ParameterAttributes.Out) != 0) ||
                    !MetadataSignatureTypesMatch(markerParam.Type, implReceiver.Type, groupingArity) {
                    continue
                }
            }
            var paramsMatch = true
            for var i = 0; i < skeletonSig.Parameters.Length; i++ {
                let sp = skeletonSig.Parameters[i]
                let cp = candidateSig.Parameters[receiverOffset + i]
                if ((sp.Attributes & ParameterAttributes.In) != 0) !=
                ((cp.Attributes & ParameterAttributes.In) != 0) || ((sp.Attributes & ParameterAttributes.Out) != 0) !=
                ((cp.Attributes & ParameterAttributes.Out) != 0) ||
                    !MetadataSignatureTypesMatch(sp.Type, cp.Type, groupingArity) {
                    paramsMatch = false
                    break
                }
            }
            if !paramsMatch {
                continue
            }
            if !MetadataSignatureTypesMatch(skeletonSig.ReturnType, candidateSig.ReturnType, groupingArity) {
                continue
            }
            return candidate
        }
        return nil
    }

    internal func MetadataSignatureTypesMatch(
        skeletonType TypeSymbol,
        implType TypeSymbol,
        groupingArity int32,
        compareModifiers bool = false
    ) bool {
        if compareModifiers && !MetadataCustomModifiersMatch(skeletonType, implType, groupingArity) {
            return false
        }
        let s = MetadataModifiers.Strip(skeletonType)
        let i = MetadataModifiers.Strip(implType)
        if s is ByRefTypeSymbol || i is ByRefTypeSymbol {
            return s is ByRefTypeSymbol sbr &&
                i is ByRefTypeSymbol ibr &&
                MetadataSignatureTypesMatch(sbr.PointeeType, ibr.PointeeType, groupingArity, compareModifiers)
        }
        if s is PointerTypeSymbol || i is PointerTypeSymbol {
            return s is PointerTypeSymbol spt &&
                i is PointerTypeSymbol ipt &&
                MetadataSignatureTypesMatch(spt.PointeeType, ipt.PointeeType, groupingArity, compareModifiers)
        }
        if s is MetadataFunctionPointerTypeSymbol || i is MetadataFunctionPointerTypeSymbol {
            if s is not MetadataFunctionPointerTypeSymbol sfp || i is not MetadataFunctionPointerTypeSymbol ifp {
                return false
            }
            if sfp.Header.RawValue != ifp.Header.RawValue || sfp.RequiredParameterCount != ifp.RequiredParameterCount {
                return false
            }
            let sConvs = sfp.UnmanagedConventions
            let iConvs = ifp.UnmanagedConventions
            if sConvs.Length != iConvs.Length {
                return false
            }
            for var c = 0; c < sConvs.Length; c++ {
                if !MetadataSignatureTypesMatch(sConvs[c], iConvs[c], groupingArity) {
                    return false
                }
            }
            if !MetadataSignatureTypesMatch(sfp.ReturnType, ifp.ReturnType, groupingArity, compareModifiers: true) {
                return false
            }
            if sfp.ParameterTypes.Length != ifp.ParameterTypes.Length {
                return false
            }
            for var k = 0; k < sfp.ParameterTypes.Length; k++ {
                if !MetadataSignatureTypesMatch(
                    sfp.ParameterTypes[k],
                    ifp.ParameterTypes[k],
                    groupingArity,
                    compareModifiers: true
                ) {
                    return false
                }
            }
            return true
        }
        if s is MetadataArrayTypeSymbol || i is MetadataArrayTypeSymbol {
            return s is MetadataArrayTypeSymbol sar &&
                i is MetadataArrayTypeSymbol iar &&
                sar.IsVector == iar.IsVector &&
                MetadataSignatureTypesMatch(sar.ElementType, iar.ElementType, groupingArity, compareModifiers)
        }
        if s is RectangularArrayTypeSymbol || i is RectangularArrayTypeSymbol {
            return s is RectangularArrayTypeSymbol sra &&
                i is RectangularArrayTypeSymbol ira &&
                sra.Rank == ira.Rank &&
                MetadataSignatureTypesMatch(sra.ElementType, ira.ElementType, groupingArity, compareModifiers)
        }
        if s is TypeParameterSymbol stp {
            if i is not TypeParameterSymbol itp || !itp.IsMethodTypeParameter {
                return false
            }
            let expectedOrdinal = if !stp.IsMethodTypeParameter {
                stp.Ordinal
            } else {
                groupingArity + stp.Ordinal
            }
            return itp.Ordinal == expectedOrdinal
        }
        if i is TypeParameterSymbol {
            return false
        }
        if s is ConstructedMetadataTypeSymbol || i is ConstructedMetadataTypeSymbol {
            if s is not ConstructedMetadataTypeSymbol sct || i is not ConstructedMetadataTypeSymbol ict {
                return false
            }
            if !object.ReferenceEquals(sct.Definition, ict.Definition) ||
                sct.TypeArguments.Length != ict.TypeArguments.Length {
                return false
            }
            for var k = 0; k < sct.TypeArguments.Length; k++ {
                if !MetadataSignatureTypesMatch(
                    sct.TypeArguments[k],
                    ict.TypeArguments[k],
                    groupingArity,
                    compareModifiers
                ) {
                    return false
                }
            }
            return true
        }
        if s.IsStatedNullable || i.IsStatedNullable {
            return s.TryGetStatedNullableUnderlying(out var sn) && i.TryGetStatedNullableUnderlying(out var in_) &&
                MetadataSignatureTypesMatch(sn, in_, groupingArity, compareModifiers)
        }
        return object.ReferenceEquals(s, i)
    }

    private func MetadataCustomModifiersMatch(skeletonType TypeSymbol, implType TypeSymbol, groupingArity int32) bool {
        let sMods = if skeletonType is MetadataModifiedTypeSymbol sm {
            sm.Modifiers
        } else {
            ImmutableArray[MetadataCustomModifier].Empty
        }
        let iMods = if implType is MetadataModifiedTypeSymbol im {
            im.Modifiers
        } else {
            ImmutableArray[MetadataCustomModifier].Empty
        }
        if sMods.Length != iMods.Length {
            return false
        }
        for var m = 0; m < sMods.Length; m++ {
            if sMods[m].IsRequired != iMods[m].IsRequired ||
                !MetadataSignatureTypesMatch(sMods[m].Type, iMods[m].Type, groupingArity) {
                return false
            }
        }
        return true
    }

    private func HasMetadataCustomAttribute(
        module MetadataModule,
        target EntityHandle,
        attributeNamespace string,
        attributeName string
    ) bool {
        let reader = module.Reader
        for handle in reader.GetCustomAttributes(target) {
            if IsMetadataCustomAttribute(reader, handle, attributeNamespace, attributeName) {
                return true
            }
        }
        return false
    }

    private func TryReadMetadataStringAttribute(
        module MetadataModule,
        target EntityHandle,
        attributeNamespace string,
        attributeName string
    ) string? {
        let reader = module.Reader
        for handle in reader.GetCustomAttributes(target) {
            if !IsMetadataCustomAttribute(reader, handle, attributeNamespace, attributeName) {
                continue
            }
            let attr = reader.GetCustomAttribute(handle)
            var blob = reader.GetBlobReader(attr.Value)
            if blob.RemainingBytes < 3 {
                continue
            }
            if blob.ReadUInt16() != 0x0001 {
                continue
            }
            let text = blob.ReadSerializedString()
            if text != nil {
                return text
            }
        }
        return nil
    }

    private func IsMetadataCustomAttribute(
        reader MetadataReader,
        handle CustomAttributeHandle,
        expectedNamespace string,
        expectedName string
    ) bool {
        let ctor = reader.GetCustomAttribute(handle).Constructor
        var parent EntityHandle
        if ctor.Kind == HandleKind.MemberReference {
            parent = reader.GetMemberReference(cast[MemberReferenceHandle](ctor)).Parent
        } else if ctor.Kind == HandleKind.MethodDefinition {
            parent = reader.GetMethodDefinition(cast[MethodDefinitionHandle](ctor)).GetDeclaringType()
        } else {
            return false
        }
        if parent.Kind == HandleKind.TypeReference {
            let typeRef = reader.GetTypeReference(cast[TypeReferenceHandle](parent))
            return string.Equals(reader.GetString(typeRef.Namespace), expectedNamespace, StringComparison.Ordinal) &&
                string.Equals(reader.GetString(typeRef.Name), expectedName, StringComparison.Ordinal)
        }
        if parent.Kind == HandleKind.TypeDefinition {
            let typeDef = reader.GetTypeDefinition(cast[TypeDefinitionHandle](parent))
            return string.Equals(reader.GetString(typeDef.Namespace), expectedNamespace, StringComparison.Ordinal) &&
                string.Equals(reader.GetString(typeDef.Name), expectedName, StringComparison.Ordinal)
        }
        return false
    }
}
