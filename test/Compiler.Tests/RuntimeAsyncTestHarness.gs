// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests

import System
import System.Reflection.Metadata

/// Test-harness helpers for running existing Compiler.Tests async conformance suites
/// under .NET 11 Runtime Async (`GSHARP_TEST_RUNTIME_ASYNC=1`, ADR-0232 Slice 3, #6400).
internal shared class RuntimeAsyncTestHarness {
    internal const EnvVarName string = "GSHARP_TEST_RUNTIME_ASYNC"
    private const MethodImplAsyncFlag int32 = 0x2000

    /// Gets a value indicating whether the opt-in Runtime Async conformance test mode is active.
    internal prop IsEnabled bool {
        get -> Environment.GetEnvironmentVariable(EnvVarName) == "1"
    }

    /// Returns `true` when [`methodName`](paramref) on [`typeName`](paramref) in [`reader`](paramref)
    /// carries `MethodImplAttributes.Async` (`0x2000`).
    internal func HasRuntimeAsyncFlag(reader MetadataReader, typeName string, methodName string) bool {
        for typeHandle in reader.TypeDefinitions {
            let typeDef = reader.GetTypeDefinition(typeHandle)
            if reader.GetString(typeDef.Name) != typeName {
                continue
            }
            for methodHandle in typeDef.GetMethods() {
                let methodDef = reader.GetMethodDefinition(methodHandle)
                if reader.GetString(methodDef.Name) == methodName {
                    return (int32(methodDef.ImplAttributes) & MethodImplAsyncFlag) != 0
                }
            }
        }
        return false
    }
}
