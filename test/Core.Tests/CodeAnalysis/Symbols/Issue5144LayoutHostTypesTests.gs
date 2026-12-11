// <copyright file="Issue5144LayoutHostTypesTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable
import System.Linq
import System.Runtime.CompilerServices
import System.Runtime.InteropServices
import Xunit

/// ADR-0209 PR 2d (#5144): `LayoutHostTypes` bridge parity (section 8, row Q30).
/// Verifies built-in primitives, source and imported enums, nested source structs, host-present
/// imported value types (`Guid`, `DateTime`, `TimeSpan`), and non-host imported value types.
open class Issue5144LayoutHostTypesTests {
    @Fact
    func BuiltInPrimitives_ResolveToHostTypesAndExactSizes_WithoutReadingClrType() {
        let pairs = [](TypeSymbol, Type, int32){
            (TypeSymbol.Bool, typeof(bool), 1),
            (TypeSymbol.Char, typeof(char), 2),
            (TypeSymbol.Int8, typeof(int8), 1),
            (TypeSymbol.UInt8, typeof(uint8), 1),
            (TypeSymbol.Int16, typeof(int16), 2),
            (TypeSymbol.UInt16, typeof(uint16), 2),
            (TypeSymbol.Int32, typeof(int32), 4),
            (TypeSymbol.UInt32, typeof(uint32), 4),
            (TypeSymbol.Int64, typeof(int64), 8),
            (TypeSymbol.UInt64, typeof(uint64), 8),
            (TypeSymbol.NInt, typeof(nint), nint.Size),
            (TypeSymbol.NUInt, typeof(nuint), nint.Size),
            (TypeSymbol.Float32, typeof(float32), 4),
            (TypeSymbol.Float64, typeof(float64), 8),
            (TypeSymbol.Decimal, typeof(decimal), 16)
        }
        Assert.NotEmpty(pairs)
        for (symbol, expectedHost, expectedSize) in pairs {
            Assert.True(LayoutHostTypes.TryGetBuiltInHostType(symbol, out var builtIn))
            Assert.Equal(expectedHost, builtIn)
            Assert.Equal(expectedHost, LayoutHostTypes.ResolveFieldHostType(symbol))
            Assert.True(LayoutHostTypes.TryGetBuiltInStorageSize(symbol, out var builtInSize))
            Assert.Equal(expectedSize, builtInSize)
            Assert.True(StructLayoutBinder.TryGetStorageSize(symbol, out var binderSize))
            Assert.Equal(expectedSize, binderSize)
        }
        Assert.Equal(typeof(string), LayoutHostTypes.ResolveFieldHostType(TypeSymbol.String))
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(TypeSymbol.Object))
        Assert.Equal(
            typeof(Nullable[int32]),
            LayoutHostTypes.ResolveFieldHostType(NullableTypeSymbol.Get(TypeSymbol.Int32))
        )
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(NullableTypeSymbol.Get(TypeSymbol.String)))
        Assert.Equal(typeof(string), LayoutHostTypes.ResolveFieldHostType(PlatformTypeSymbol.Get(TypeSymbol.String)))
    }

    @Fact
    func SourceEnumsAndNestedSourceStructs_ComputeExactLayoutSizes() {
        const source = `
package P
import System.Runtime.InteropServices

enum Kind {
    Zero,
    One
}

@StructLayout(LayoutKind.Sequential, Pack: 1)
struct Inner {
    var Flag uint8
    var Tag Kind
}

@StructLayout(LayoutKind.Sequential, Pack: 1)
struct Outer {
    var Nested Inner
    var Wide int64
}
`
        let tree = SyntaxTree.Parse(SourceText.From(source))
        let scope_ = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
        Assert.Empty(scope_.Diagnostics)
        let kind = scope_.Enums.Single((e EnumSymbol) -> e.Name == "Kind")
        let inner = scope_.Structs.Single((s StructSymbol) -> s.Name == "Inner")
        let outer = scope_.Structs.Single((s StructSymbol) -> s.Name == "Outer")

        Assert.Equal(typeof(int32), LayoutHostTypes.ResolveFieldHostType(kind))
        Assert.True(StructLayoutBinder.TryGetStorageSize(kind, out var kindSize))
        Assert.Equal(4, kindSize)

        Assert.True(StructValue.TryGetStorageSize(inner, out var innerSize))
        Assert.Equal(5, innerSize)
        Assert.True(StructValue.TryGetStorageSize(outer, out var outerSize))
        Assert.Equal(13, outerSize)
        Assert.True(StructLayoutBinder.TryGetStorageSize(outer, out var binderOuterSize))
        Assert.Equal(13, binderOuterSize)
    }

    @Fact
    func ImportedValueTypes_ResolveHostTypesWhenPresent_AndFallbackToObjectWhenNotInHost() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "using System.Runtime.InteropServices;",
                    "namespace N5144Layout {",
                    "    public enum ImportedByteEnum : byte { A = 1, B = 2 }",
                    "    public enum ImportedLongEnum : long { Big = 10 }",
                    "    [StructLayout(LayoutKind.Sequential, Size = 24)]",
                    "    public struct NonHostStruct { public long A; public long B; public long C; }",
                    "    public class ReferenceHolder { public int X; }",
                    "}"
                }
            ),
            assemblyName: "LayoutHost5144"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let customModule = set.FindModule("LayoutHost5144")!!

        let guidSymbol = TypeOf(coreLib, "System.Guid")
        let dateTimeSymbol = TypeOf(coreLib, "System.DateTime")
        let timeSpanSymbol = TypeOf(coreLib, "System.TimeSpan")
        let dayOfWeekSymbol = TypeOf(coreLib, "System.DayOfWeek")
        let byteEnumSymbol = TypeOf(customModule, "N5144Layout.ImportedByteEnum")
        let longEnumSymbol = TypeOf(customModule, "N5144Layout.ImportedLongEnum")
        let nonHostSymbol = TypeOf(customModule, "N5144Layout.NonHostStruct")
        let refHolderSymbol = TypeOf(customModule, "N5144Layout.ReferenceHolder")

        // Handle-backed symbols have ClrType == nil, yet LayoutHostTypes resolves host types directly.
        Assert.Null(guidSymbol.ClrType)
        Assert.Null(dateTimeSymbol.ClrType)
        Assert.Null(timeSpanSymbol.ClrType)
        Assert.Null(nonHostSymbol.ClrType)

        Assert.Equal(typeof(Guid), LayoutHostTypes.ResolveFieldHostType(guidSymbol))
        Assert.Equal(typeof(DateTime), LayoutHostTypes.ResolveFieldHostType(dateTimeSymbol))
        Assert.Equal(typeof(TimeSpan), LayoutHostTypes.ResolveFieldHostType(timeSpanSymbol))
        Assert.Equal(typeof(Nullable[Guid]), LayoutHostTypes.ResolveFieldHostType(NullableTypeSymbol.Get(guidSymbol)))

        // Imported enums map to their underlying primitive host type.
        Assert.Equal(typeof(int32), LayoutHostTypes.ResolveFieldHostType(dayOfWeekSymbol))
        Assert.Equal(typeof(uint8), LayoutHostTypes.ResolveFieldHostType(byteEnumSymbol))
        Assert.Equal(typeof(int64), LayoutHostTypes.ResolveFieldHostType(longEnumSymbol))

        // Non-host imported value types and imported reference types fall back to typeof(object) (ADR-0209 section 8).
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(nonHostSymbol))
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(refHolderSymbol))

        // ADR-0209 sections 8 and 15: direct Marshal.SizeOf on imported value types keeps returning false.
        Assert.False(StructLayoutBinder.TryGetStorageSize(guidSymbol, out _))
        Assert.False(StructLayoutBinder.TryGetStorageSize(dateTimeSymbol, out _))
        Assert.False(StructLayoutBinder.TryGetStorageSize(timeSpanSymbol, out _))
        Assert.False(StructLayoutBinder.TryGetStorageSize(nonHostSymbol, out _))

        // MLC-backed ImportedTypeSymbols match the exact same LayoutHostTypes answers.
        let mlcGuid = ImportedTypeSymbol.GetWithoutNullability(
            resolver.FindTypeForComparison("System.Private.CoreLib", "System.Guid")!!,
            NullabilityFreeReason.TypeStructure
        )
        let mlcDateTime = ImportedTypeSymbol.GetWithoutNullability(
            resolver.FindTypeForComparison("System.Private.CoreLib", "System.DateTime")!!,
            NullabilityFreeReason.TypeStructure
        )
        let mlcTimeSpan = ImportedTypeSymbol.GetWithoutNullability(
            resolver.FindTypeForComparison("System.Private.CoreLib", "System.TimeSpan")!!,
            NullabilityFreeReason.TypeStructure
        )
        let mlcNonHost = ImportedTypeSymbol.GetWithoutNullability(
            resolver.FindTypeForComparison("LayoutHost5144", "N5144Layout.NonHostStruct")!!,
            NullabilityFreeReason.TypeStructure
        )
        Assert.Equal(typeof(Guid), LayoutHostTypes.ResolveFieldHostType(mlcGuid))
        Assert.Equal(typeof(DateTime), LayoutHostTypes.ResolveFieldHostType(mlcDateTime))
        Assert.Equal(typeof(TimeSpan), LayoutHostTypes.ResolveFieldHostType(mlcTimeSpan))
        Assert.Equal(typeof(object), LayoutHostTypes.ResolveFieldHostType(mlcNonHost))
        Assert.False(StructLayoutBinder.TryGetStorageSize(mlcGuid, out _))
        Assert.False(StructLayoutBinder.TryGetStorageSize(mlcNonHost, out _))

        // StructValue.TryGetStorageSize on source structs containing handle-backed imported fields.
        let hostFieldsStruct = MakePackedStruct(
            "HostFields",
            ImmutableArray.Create(
                FieldSymbol("Id", guidSymbol, Accessibility.Public),
                FieldSymbol("Stamp", dateTimeSymbol, Accessibility.Public),
                FieldSymbol("Elapsed", timeSpanSymbol, Accessibility.Public),
                FieldSymbol("Tag", byteEnumSymbol, Accessibility.Public)
            )
        )
        Assert.True(StructValue.TryGetStorageSize(hostFieldsStruct, out var hostFieldsSize))
        Assert.Equal(Unsafe.SizeOf[Guid]() + Unsafe.SizeOf[DateTime]() + Unsafe.SizeOf[TimeSpan]() + 1, hostFieldsSize)

        let nonHostFieldsStruct = MakePackedStruct(
            "NonHostFields",
            ImmutableArray.Create(FieldSymbol("Foreign", nonHostSymbol, Accessibility.Public))
        )
        Assert.True(StructValue.TryGetStorageSize(nonHostFieldsStruct, out var nonHostFieldsSize))
        Assert.Equal(nint.Size, nonHostFieldsSize)
    }

    shared {
        private func HandleResolver(paths[]string) ReferenceResolver {
            using let _ = MetadataModel.Override(MetadataModelMode.Handles)
            return ReferenceResolver.WithReferences(paths)
        }

        private func TypeOf(module MetadataModule, fullName string) MetadataTypeSymbol {
            Assert.True(module.TryGetDefinition(fullName, out var handle), fullName)
            return module.GetTypeSymbol(handle)
        }

        private func MakePackedStruct(name string, fields ImmutableArray[FieldSymbol]) StructSymbol {
            let tree = SyntaxTree.Parse(SourceText.From("package P\nstruct ${name} {}\n"))
            let scope_ = Binder.BindGlobalScope(previous: nil, ImmutableArray.Create(tree))
            let symbol = scope_.Structs.Single((s StructSymbol) -> s.Name == name)
            symbol.SetLayoutMetadata(StructLayoutMetadata(LayoutKind.Sequential, pack: 1, size: nil))
            symbol.SetInstanceFieldsAndPrimaryConstructorParameters(fields, ImmutableArray[ParameterSymbol].Empty)
            return symbol
        }
    }
}
