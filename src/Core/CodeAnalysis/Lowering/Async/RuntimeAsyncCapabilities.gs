// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Core.CodeAnalysis.Lowering.Async

import GSharp.Core.CodeAnalysis.Symbols
import System
import System.IO
import System.Reflection
import System.Reflection.Metadata

/// Resolved .NET 11 Runtime Async corlib capabilities for a compilation's target references (ADR-0232 D1, #6340).
internal class RuntimeAsyncCapabilities {
    internal const MethodImplAsyncFlag int32 = 0x2000
    internal const AsyncHelpersFullName string = "System.Runtime.CompilerServices.AsyncHelpers"
    internal const MethodImplOptionsFullName string = "System.Runtime.CompilerServices.MethodImplOptions"

    internal init(
        asyncHelpersType Type,
        awaitTask MethodInfo,
        awaitGenericTask MethodInfo,
        awaitValueTask MethodInfo,
        awaitGenericValueTask MethodInfo,
        awaitConfiguredTaskAwaitable MethodInfo,
        awaitGenericConfiguredTaskAwaitable MethodInfo,
        awaitConfiguredValueTaskAwaitable MethodInfo,
        awaitGenericConfiguredValueTaskAwaitable MethodInfo,
        awaitAwaiter MethodInfo,
        unsafeAwaitAwaiter MethodInfo,
        handleAsyncEntryPointTask MethodInfo?,
        handleAsyncEntryPointTaskInt32 MethodInfo?
    ) {
        AsyncHelpersType = asyncHelpersType
        AwaitTask = awaitTask
        AwaitGenericTask = awaitGenericTask
        AwaitValueTask = awaitValueTask
        AwaitGenericValueTask = awaitGenericValueTask
        AwaitConfiguredTaskAwaitable = awaitConfiguredTaskAwaitable
        AwaitGenericConfiguredTaskAwaitable = awaitGenericConfiguredTaskAwaitable
        AwaitConfiguredValueTaskAwaitable = awaitConfiguredValueTaskAwaitable
        AwaitGenericConfiguredValueTaskAwaitable = awaitGenericConfiguredValueTaskAwaitable
        AwaitAwaiter = awaitAwaiter
        UnsafeAwaitAwaiter = unsafeAwaitAwaiter
        HandleAsyncEntryPointTask = handleAsyncEntryPointTask
        HandleAsyncEntryPointTaskInt32 = handleAsyncEntryPointTaskInt32
    }

    prop AsyncHelpersType Type {
        get;
    }

    prop AwaitTask MethodInfo {
        get;
    }

    prop AwaitGenericTask MethodInfo {
        get;
    }

    prop AwaitValueTask MethodInfo {
        get;
    }

    prop AwaitGenericValueTask MethodInfo {
        get;
    }

    prop AwaitConfiguredTaskAwaitable MethodInfo {
        get;
    }

    prop AwaitGenericConfiguredTaskAwaitable MethodInfo {
        get;
    }

    prop AwaitConfiguredValueTaskAwaitable MethodInfo {
        get;
    }

    prop AwaitGenericConfiguredValueTaskAwaitable MethodInfo {
        get;
    }

    prop AwaitAwaiter MethodInfo {
        get;
    }

    prop UnsafeAwaitAwaiter MethodInfo {
        get;
    }

    prop HandleAsyncEntryPointTask MethodInfo? {
        get;
    }

    prop HandleAsyncEntryPointTaskInt32 MethodInfo? {
        get;
    }

    shared {
        /// Probes the target reference set for AsyncHelpers and MethodImplOptions.Async (ADR-0232 D1, ADR-0209).
        /// Rejects types resolved only through host-runtime fallback assemblies.
        /// @param references The target compilation reference resolver.
        /// @param consumerAssemblyName Optional consumer assembly name for visibility checks.
        /// @returns The resolved capabilities, or `null` when the target corlib lacks Runtime Async support.
        internal func TryProbe(
            references ReferenceResolver?,
            consumerAssemblyName string? = nil
        ) RuntimeAsyncCapabilities? {
            if references == nil {
                return nil
            }
            // Resolve the target core library (the assembly defining root System.Object with no base).
            // Ordinary user assemblies defining namesake AsyncHelpers / MethodImplOptions must never satisfy the probe.
            if !references.TryResolveType(
                "System.Object",
                requireExternalVisibility: true,
                consumerAssemblyName,
                out var objectType
            ) ||
                objectType == nil ||
                objectType.BaseType != nil ||
                references.IsHostFallback(objectType) {
                return nil
            }
            let coreAssembly = objectType.Assembly
            let asyncHelpersType = ResolvePublicCoreLibraryType(coreAssembly, AsyncHelpersFullName, references)
            if asyncHelpersType == nil ||
                !asyncHelpersType.IsAbstract ||
                !asyncHelpersType.IsSealed ||
                HasExperimentalAttribute(asyncHelpersType) {
                return nil
            }
            let methodImplOptionsType = ResolvePublicCoreLibraryType(
                coreAssembly,
                MethodImplOptionsFullName,
                references
            )
            if methodImplOptionsType == nil || !HasMethodImplAsyncField(methodImplOptionsType) {
                return nil
            }
            if references.ImageSet is {} imageSet && !VerifyHandleBackedCapabilities(imageSet, references) {
                return nil
            }
            var awaitTask MethodInfo? = nil
            var awaitGenericTask MethodInfo? = nil
            var awaitValueTask MethodInfo? = nil
            var awaitGenericValueTask MethodInfo? = nil
            var awaitConfiguredTask MethodInfo? = nil
            var awaitGenericConfiguredTask MethodInfo? = nil
            var awaitConfiguredValueTask MethodInfo? = nil
            var awaitGenericConfiguredValueTask MethodInfo? = nil
            var awaitAwaiter MethodInfo? = nil
            var unsafeAwaitAwaiter MethodInfo? = nil
            var handleEntryPointTask MethodInfo? = nil
            var handleEntryPointTaskInt32 MethodInfo? = nil
            let methods = asyncHelpersType.GetMethods(
                BindingFlags.Public | BindingFlags.Static | BindingFlags.DeclaredOnly
            )
            for method in methods {
                let parameters = method.GetParameters()
                if parameters.Length != 1 {
                    continue
                }
                let paramType = parameters[0].ParameterType
                if paramType.IsByRef {
                    continue
                }
                let arity = if method.IsGenericMethodDefinition {
                    method.GetGenericArguments().Length
                } else {
                    0
                }
                switch method.Name {
                    case "Await" {
                        if arity == 0 && IsVoid(method.ReturnType) {
                            switch paramType.FullName {
                                case "System.Threading.Tasks.Task" {
                                    awaitTask = method
                                }
                                case "System.Threading.Tasks.ValueTask" {
                                    awaitValueTask = method
                                }
                                case "System.Runtime.CompilerServices.ConfiguredTaskAwaitable" {
                                    awaitConfiguredTask = method
                                }
                                case "System.Runtime.CompilerServices.ConfiguredValueTaskAwaitable" {
                                    awaitConfiguredValueTask = method
                                }
                            }
                        } else if arity == 1 && paramType.IsGenericType && method.ReturnType.IsGenericMethodParameter {
                            let paramDefName = paramType.GetGenericTypeDefinition().FullName
                            let paramArgs = paramType.GetGenericArguments()
                            if paramArgs.Length == 1 && paramArgs[0].IsGenericMethodParameter {
                                switch paramDefName {
                                    case "System.Threading.Tasks.Task`1" {
                                        awaitGenericTask = method
                                    }
                                    case "System.Threading.Tasks.ValueTask`1" {
                                        awaitGenericValueTask = method
                                    }
                                    case "System.Runtime.CompilerServices.ConfiguredTaskAwaitable`1" {
                                        awaitGenericConfiguredTask = method
                                    }
                                    case "System.Runtime.CompilerServices.ConfiguredValueTaskAwaitable`1" {
                                        awaitGenericConfiguredValueTask = method
                                    }
                                }
                            }
                        }
                    }
                    case "AwaitAwaiter" {
                        if arity == 1 && paramType.IsGenericMethodParameter && IsVoid(method.ReturnType) {
                            awaitAwaiter = method
                        }
                    }
                    case "UnsafeAwaitAwaiter" {
                        if arity == 1 && paramType.IsGenericMethodParameter && IsVoid(method.ReturnType) {
                            unsafeAwaitAwaiter = method
                        }
                    }
                    case "HandleAsyncEntryPoint" {
                        if arity == 0 {
                            if paramType.FullName == "System.Threading.Tasks.Task" && IsVoid(method.ReturnType) {
                                handleEntryPointTask = method
                            } else if paramType.IsGenericType && paramType.GetGenericTypeDefinition()
                                .FullName == "System.Threading.Tasks.Task`1" &&
                                paramType.GetGenericArguments().Length == 1 &&
                                paramType.GetGenericArguments()[0].FullName == "System.Int32" &&
                                method.ReturnType.FullName == "System.Int32" {
                                handleEntryPointTaskInt32 = method
                            }
                        }
                    }
                }
            }
            if awaitTask == nil ||
                awaitGenericTask == nil ||
                awaitValueTask == nil ||
                awaitGenericValueTask == nil ||
                awaitConfiguredTask == nil ||
                awaitGenericConfiguredTask == nil ||
                awaitConfiguredValueTask == nil ||
                awaitGenericConfiguredValueTask == nil ||
                awaitAwaiter == nil ||
                unsafeAwaitAwaiter == nil {
                return nil
            }
            return RuntimeAsyncCapabilities(
                asyncHelpersType,
                awaitTask,
                awaitGenericTask,
                awaitValueTask,
                awaitGenericValueTask,
                awaitConfiguredTask,
                awaitGenericConfiguredTask,
                awaitConfiguredValueTask,
                awaitGenericConfiguredValueTask,
                awaitAwaiter,
                unsafeAwaitAwaiter,
                handleEntryPointTask,
                handleEntryPointTaskInt32
            )
        }

        private func ResolvePublicCoreLibraryType(
            coreAssembly Assembly,
            fullName string,
            references ReferenceResolver
        ) Type? {
            var resolved Type? = nil
            try {
                resolved = coreAssembly.GetType(fullName, throwOnError: false)
            } catch (FileNotFoundException) {
                return nil
            } catch (BadImageFormatException) {
                return nil
            }
            if resolved == nil || !resolved.IsPublic || references.IsHostFallback(resolved) {
                return nil
            }
            if !object.ReferenceEquals(resolved.Assembly, coreAssembly) {
                return nil
            }
            return resolved
        }

        private func IsVoid(type Type?) bool -> type?.FullName == "System.Void"

        // .NET 10 ships AsyncHelpers decorated with [Experimental("SYSLIB5007")] for opt-in preview only;
        // .NET 11 GA removes [Experimental] (ADR-0232 D1, #6340).
        private func HasExperimentalAttribute(type Type) bool {
            for attr in type.GetCustomAttributesData() {
                if attr.AttributeType.FullName == "System.Diagnostics.CodeAnalysis.ExperimentalAttribute" {
                    return true
                }
            }
            return false
        }

        private func HasExperimentalAttribute(reader MetadataReader, typeDef TypeDefinition) bool {
            for attrHandle in typeDef.GetCustomAttributes() {
                let attr = reader.GetCustomAttribute(attrHandle)
                var ns = string.Empty
                var name = string.Empty
                if attr.Constructor.Kind == HandleKind.MethodDefinition {
                    let ctor = reader.GetMethodDefinition(cast[MethodDefinitionHandle](attr.Constructor))
                    let declaring = reader.GetTypeDefinition(ctor.GetDeclaringType())
                    ns = reader.GetString(declaring.Namespace)
                    name = reader.GetString(declaring.Name)
                } else if attr.Constructor.Kind == HandleKind.MemberReference {
                    let memberRef = reader.GetMemberReference(cast[MemberReferenceHandle](attr.Constructor))
                    if memberRef.Parent.Kind == HandleKind.TypeReference {
                        let typeRef = reader.GetTypeReference(cast[TypeReferenceHandle](memberRef.Parent))
                        ns = reader.GetString(typeRef.Namespace)
                        name = reader.GetString(typeRef.Name)
                    }
                }
                if ns == "System.Diagnostics.CodeAnalysis" && name == "ExperimentalAttribute" {
                    return true
                }
            }
            return false
        }

        private func HasMethodImplAsyncField(methodImplOptionsType Type) bool {
            let field FieldInfo? = methodImplOptionsType.GetField("Async", BindingFlags.Public | BindingFlags.Static)
            if field == nil || !field.IsLiteral {
                return false
            }
            return TryConvertConstantToInt32(field.GetRawConstantValue(), out var value) && value == MethodImplAsyncFlag
        }

        private func TryConvertConstantToInt32(raw object?, out value int32) bool {
            switch raw {
                case i is int32 {
                    value = i
                    return true
                }
                case s is int16 {
                    value = s
                    return true
                }
                case us is uint16 {
                    value = us
                    return true
                }
                case ui is uint32 {
                    value = int32(ui)
                    return true
                }
                case b is uint8 {
                    value = b
                    return true
                }
                default {
                    value = 0
                    return false
                }
            }
        }

        /// Corroborates AsyncHelpers and MethodImplOptions.Async in handle-backed target-corlib metadata (ADR-0209).
        private func VerifyHandleBackedCapabilities(imageSet ReferenceImageSet, references ReferenceResolver) bool {
            let objectRef = imageSet.TryResolveVisibleName("System.Object", requireCoreLibrary: true)
            if objectRef == nil || !objectRef.IsResolved || objectRef.Module == nil {
                return false
            }
            let coreModule = objectRef.Module!!
            if references.IsHostFallbackName(coreModule.Identity.Name) || !coreModule.IsExternallyVisible(
                objectRef.Handle
            ) {
                return false
            }
            let helpersRef = imageSet.TryResolveVisibleName(AsyncHelpersFullName, requireCoreLibrary: true)
            if helpersRef == nil || !helpersRef.IsResolved || helpersRef.Module == nil {
                return false
            }
            let helpersModule = helpersRef.Module!!
            if !object.ReferenceEquals(helpersModule, coreModule) || references.IsHostFallbackName(
                helpersModule.Identity.Name
            ) ||
                !helpersModule.IsExternallyVisible(helpersRef.Handle) {
                return false
            }
            let helpersReader = helpersModule.Reader
            let helpersDef = helpersReader.GetTypeDefinition(helpersRef.Handle)
            let staticFlags = TypeAttributes.Abstract | TypeAttributes.Sealed
            if (helpersDef.Attributes & staticFlags) != staticFlags ||
                HasExperimentalAttribute(helpersReader, helpersDef) {
                return false
            }
            var awaitCount = 0
            var hasAwaitAwaiter = false
            var hasUnsafeAwaitAwaiter = false
            for methodHandle in helpersDef.GetMethods() {
                let methodDef = helpersReader.GetMethodDefinition(methodHandle)
                let req = MethodAttributes.Public | MethodAttributes.Static
                if (methodDef.Attributes & req) != req {
                    continue
                }
                let name = helpersReader.GetString(methodDef.Name)
                if name == "Await" {
                    awaitCount++
                } else if name == "AwaitAwaiter" {
                    hasAwaitAwaiter = true
                } else if name == "UnsafeAwaitAwaiter" {
                    hasUnsafeAwaitAwaiter = true
                }
            }
            if awaitCount < 8 || !hasAwaitAwaiter || !hasUnsafeAwaitAwaiter {
                return false
            }
            let mioRef = imageSet.TryResolveVisibleName(MethodImplOptionsFullName, requireCoreLibrary: true)
            if mioRef == nil || !mioRef.IsResolved || mioRef.Module == nil {
                return false
            }
            let mioModule = mioRef.Module!!
            if !object.ReferenceEquals(mioModule, coreModule) || references.IsHostFallbackName(
                mioModule.Identity.Name
            ) ||
                !mioModule.IsExternallyVisible(mioRef.Handle) {
                return false
            }
            let mioReader = mioModule.Reader
            let mioDef = mioReader.GetTypeDefinition(mioRef.Handle)
            for fieldHandle in mioDef.GetFields() {
                let fieldDef = mioReader.GetFieldDefinition(fieldHandle)
                if (fieldDef.Attributes & FieldAttributes.Literal) == 0 {
                    continue
                }
                if mioReader.GetString(fieldDef.Name) != "Async" {
                    continue
                }
                let constantHandle = fieldDef.GetDefaultValue()
                if constantHandle.IsNil {
                    return false
                }
                let constant = mioReader.GetConstant(constantHandle)
                var blob = mioReader.GetBlobReader(constant.Value)
                let constantValue = switch constant.TypeCode {
                    case ConstantTypeCode.Int32: blob.ReadInt32()
                    case ConstantTypeCode.UInt32: int32(blob.ReadUInt32())
                    case ConstantTypeCode.Int16: int32(blob.ReadInt16())
                    case ConstantTypeCode.UInt16: int32(blob.ReadUInt16())
                    default: -1
                }
                return constantValue == MethodImplAsyncFlag
            }
            return false
        }
    }
}
