// <copyright file="MetadataStructLayoutComparison.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Binding
import System
import System.Collections.Generic
import System.Reflection
import System.Reflection.Metadata
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

/// Differential compare-mode harness for handle-backed Q30 symbolic struct layout and blittability
/// against `BlittableDetector`, `LayoutHostTypes`, `StructLayoutBinder`, and CoreCLR `Unsafe.SizeOf` /
/// `Marshal.SizeOf` / `Marshal.OffsetOf` (ADR-0209 sections 7, 8, and 10, row Q30).
/// @remarks Runs only under `GSHARP_METADATA_MODEL=compare`; zero overhead in default `mlc` mode.
internal shared class MetadataStructLayoutComparison {
    private let ManagedSizeOfMethod MethodInfo? = typeof(MetadataStructLayoutComparison).GetMethod(
        "ManagedSizeOf",
        BindingFlags.Static | BindingFlags.NonPublic
    )

    private func ManagedSizeOf[T]() int32 -> Unsafe.SizeOf[T]()

    /// Compares Q30 symbolic layout and blittability across built-ins and every searched value type.
    internal func Compare(
        resolver ReferenceResolver,
        set ReferenceImageSet,
        result List[ModelDisagreement],
        skipHostFallback bool
    ) {
        CompareBuiltInPrimitives(result)
        let detector = BlittableDetector()
        for var m = 0; m < set.SearchedCount; m++ {
            let module = set.Modules[m]
            if !MetadataModelComparison.Includes(resolver, module, skipHostFallback) {
                continue
            }
            let moduleMvid = module.Reader.GetGuid(module.Reader.GetModuleDefinition().Mvid)
            for fullName in module.DefinedNames {
                module.TryGetDefinition(fullName, out var handle)
                let symbol = module.GetTypeSymbol(handle)
                if !symbol.Kinds.IsValueType {
                    continue
                }
                let clrType = resolver.FindTypeForComparison(module.Identity.Name, fullName)
                if clrType == nil {
                    continue
                }
                let subject = module.Identity.Name + "!" + fullName
                CompareBlittability(detector, subject, symbol, clrType, result)
                if symbol.Kinds.IsEnum {
                    CompareEnumLayout(subject, symbol, result)
                    continue
                }
                if symbol.GenericParameters.Length > 0 || symbol.IsByRefLike {
                    continue
                }
                CompareHostRuntimeLayout(subject, symbol, moduleMvid, result)
            }
        }
    }

    private func CompareBuiltInPrimitives(result List[ModelDisagreement]) {
        let primitives = []TypeSymbol{
            TypeSymbol.Bool,
            TypeSymbol.Char,
            TypeSymbol.Int8,
            TypeSymbol.UInt8,
            TypeSymbol.Int16,
            TypeSymbol.UInt16,
            TypeSymbol.Int32,
            TypeSymbol.UInt32,
            TypeSymbol.Int64,
            TypeSymbol.UInt64,
            TypeSymbol.NInt,
            TypeSymbol.NUInt,
            TypeSymbol.Float32,
            TypeSymbol.Float64,
            TypeSymbol.Decimal
        }
        for primitive in primitives {
            let hasHost = LayoutHostTypes.TryGetBuiltInStorageSize(primitive, out var hostSize)
            let hasBinder = StructLayoutBinder.TryGetStorageSize(primitive, out var binderSize)
            let hasSymbolic = MetadataStructLayout.TryComputeUnmanagedLayout(
                primitive,
                out var computed,
                pointerSize: LayoutPointerSize.Host
            )
            let expected = if hasHost && hasBinder && hostSize == binderSize {
                hostSize.ToString()
            } else {
                "mismatch:${hasHost}:${hostSize}:${hasBinder}:${binderSize}"
            }
            let actual = if hasSymbolic && computed != nil { computed.Size.ToString() } else { "none" }
            if expected != actual {
                result.Add(ModelDisagreement("Q30.primitive-size", primitive.Name, expected, actual))
            }
        }
    }

    private func CompareBlittability(
        detector BlittableDetector,
        subject string,
        symbol MetadataTypeSymbol,
        clrType Type,
        result List[ModelDisagreement]
    ) {
        // Under MetadataLoadContext, raw `Type.IsValueType` returns false for types in a secondary core
        // library (e.g. host fallback `System.Private.CoreLib` when `System.Runtime` is the core assembly,
        // ADR-0209 section 7 Q3 / #3764). Legacy `BlittableDetector` reads raw `IsValueType`, so skip
        // comparing against it on those secondary-core-library types.
        if !clrType.IsValueType {
            return
        }
        let oracleSymbol = TypeSymbol.FromClrTypeWithoutNullability(clrType, NullabilityFreeReason.TypeStructure)
        let expectedBlittable = detector.IsBlittable(oracleSymbol)
        let actualBlittable = MetadataStructLayout.IsBlittable(symbol)
        if expectedBlittable != actualBlittable {
            result.Add(
                ModelDisagreement("Q30.blittable", subject, expectedBlittable.ToString(), actualBlittable.ToString())
            )
        }
        let expectedUnmanaged = detector.IsUnmanaged(oracleSymbol)
        let actualUnmanaged = MetadataStructLayout.IsUnmanaged(symbol)
        if expectedUnmanaged != actualUnmanaged {
            result.Add(
                ModelDisagreement("Q30.unmanaged", subject, expectedUnmanaged.ToString(), actualUnmanaged.ToString())
            )
        }
        let expectedValueStruct = BlittableDetector.IsValueStruct(oracleSymbol)
        let actualValueStruct = MetadataStructLayout.IsValueStruct(symbol)
        if expectedValueStruct != actualValueStruct {
            result.Add(
                ModelDisagreement(
                    "Q30.value-struct",
                    subject,
                    expectedValueStruct.ToString(),
                    actualValueStruct.ToString()
                )
            )
        }
    }

    private func CompareEnumLayout(subject string, symbol MetadataTypeSymbol, result List[ModelDisagreement]) {
        if !LayoutHostTypes.TryGetEnumUnderlyingType(symbol, out var underlying) || underlying == nil {
            return
        }
        if !LayoutHostTypes.TryGetBuiltInStorageSize(underlying, out var expectedSize) {
            return
        }
        let actualSize = if MetadataStructLayout.TryComputeUnmanagedLayout(
            symbol,
            out var computed,
            LayoutPointerSize.Host
        ) &&
            computed != nil {
            computed.Size
        } else {
            -1
        }
        if expectedSize != actualSize {
            result.Add(ModelDisagreement("Q30.enum-size", subject, expectedSize.ToString(), actualSize.ToString()))
        }
    }

    private func CompareHostRuntimeLayout(
        subject string,
        symbol MetadataTypeSymbol,
        moduleMvid Guid,
        result List[ModelDisagreement]
    ) {
        if !MetadataStructLayout.TryComputeUnmanagedLayout(
            symbol,
            out var computed,
            pointerSize: LayoutPointerSize.Host
        ) ||
            computed == nil {
            return
        }
        let hostType = LayoutHostTypes.TryResolveHostType(symbol)
        if hostType == nil ||
            hostType.IsGenericTypeDefinition ||
            hostType.ContainsGenericParameters ||
            hostType.IsByRefLike ||
            ClrTypeUtilities.AreSame(hostType, typeof(Void)) {
            return
        }
        // Only compare against CoreCLR runtime sizing when the struct and every nested field type come
        // from implementation assemblies (same MVID as host, never reference-pack stubs whose private
        // fields were replaced by `_dummyPrimitive`).
        if hostType.Assembly.ManifestModule.ModuleVersionId != moduleMvid || HasReferenceAssemblyDependency(symbol) {
            return
        }
        if TryGetUnsafeSize(hostType, out var unsafeSize) && unsafeSize != computed.Size {
            result.Add(ModelDisagreement("Q30.unsafe-size", subject, unsafeSize.ToString(), computed.Size.ToString()))
        }
        if !MetadataStructLayout.IsBlittable(symbol) || computed.IsInlineArray || HasAnyFieldMarshal(symbol) {
            return
        }
        if TryGetMarshalSize(hostType, out var marshalSize) && marshalSize != computed.Size {
            result.Add(ModelDisagreement("Q30.marshal-size", subject, marshalSize.ToString(), computed.Size.ToString()))
        }
        for field in computed.Fields {
            if TryGetMarshalOffset(hostType, field.Name, out var marshalOffset) && marshalOffset != field.Offset {
                result.Add(
                    ModelDisagreement(
                        "Q30.field-offset",
                        subject + "." + field.Name,
                        marshalOffset.ToString(),
                        field.Offset.ToString()
                    )
                )
            }
        }
    }

    private func HasReferenceAssemblyDependency(symbol MetadataTypeSymbol) bool {
        let visiting = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
        return HasReferenceAssemblyDependencyCore(symbol, visiting)
    }

    private func HasReferenceAssemblyDependencyCore(
        symbol MetadataTypeSymbol,
        visiting HashSet[MetadataTypeSymbol]
    ) bool {
        if !visiting.Add(symbol) {
            return false
        }
        if MetadataAttributes.HasAttribute(
            symbol.Module.Reader,
            EntityHandle.AssemblyDefinition,
            MetadataAttributes.CompilerServicesNamespace,
            "ReferenceAssemblyAttribute"
        ) {
            return true
        }
        for field in symbol.Fields {
            if (field.Flags & FieldAttributes.Static) != 0 {
                continue
            }
            if FieldTypeHasReferenceAssemblyDependency(field.FieldType, visiting) {
                return true
            }
        }
        return false
    }

    private func FieldTypeHasReferenceAssemblyDependency(type TypeSymbol, visiting HashSet[MetadataTypeSymbol]) bool {
        let stripped = MetadataModifiers.Strip(type)
        if stripped is MetadataTypeSymbol nested {
            return HasReferenceAssemblyDependencyCore(nested, visiting)
        }
        if stripped is ConstructedMetadataTypeSymbol constructed {
            if HasReferenceAssemblyDependencyCore(constructed.Definition, visiting) {
                return true
            }
            for arg in constructed.TypeArguments {
                if FieldTypeHasReferenceAssemblyDependency(arg, visiting) {
                    return true
                }
            }
            return false
        }
        if stripped.TryGetStatedNullableUnderlying(out var underlying) {
            return FieldTypeHasReferenceAssemblyDependency(underlying, visiting)
        }
        return false
    }

    private func HasAnyFieldMarshal(symbol MetadataTypeSymbol) bool {
        let visiting = HashSet[MetadataTypeSymbol](ReferenceEqualityComparer.Instance)
        return HasAnyFieldMarshalCore(symbol, visiting)
    }

    private func HasAnyFieldMarshalCore(symbol MetadataTypeSymbol, visiting HashSet[MetadataTypeSymbol]) bool {
        if !visiting.Add(symbol) {
            return false
        }
        for field in symbol.Fields {
            if (field.Flags & FieldAttributes.Static) != 0 {
                continue
            }
            if (field.Flags & FieldAttributes.HasFieldMarshal) != 0 {
                return true
            }
            let fieldType = MetadataModifiers.Strip(field.FieldType)
            if fieldType is MetadataTypeSymbol nested && HasAnyFieldMarshalCore(nested, visiting) {
                return true
            }
            if fieldType is ConstructedMetadataTypeSymbol constructed &&
                HasAnyFieldMarshalCore(constructed.Definition, visiting) {
                return true
            }
        }
        return false
    }

    private func TryGetUnsafeSize(hostType Type, out size int32) bool {
        size = 0
        let method = ManagedSizeOfMethod
        if method == nil {
            return false
        }
        try {
            size = int32(method.MakeGenericMethod(hostType).Invoke(nil, nil)!!)
            return true
        } catch (ArgumentException) {
            return false
        } catch (TargetInvocationException) {
            return false
        } catch (TypeLoadException) {
            return false
        }
    }

    private func TryGetMarshalSize(hostType Type, out size int32) bool {
        size = 0
        try {
            size = Marshal.SizeOf(hostType)
            return true
        } catch (ArgumentException) {
            return false
        } catch (TypeLoadException) {
            return false
        }
    }

    private func TryGetMarshalOffset(hostType Type, fieldName string, out offset int32) bool {
        offset = 0
        try {
            offset = Marshal.OffsetOf(hostType, fieldName).ToInt32()
            return true
        } catch (ArgumentException) {
            return false
        } catch (TypeLoadException) {
            return false
        }
    }
}
