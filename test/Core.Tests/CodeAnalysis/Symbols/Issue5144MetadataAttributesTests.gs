// <copyright file="Issue5144MetadataAttributesTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Symbols

import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Collections.Immutable
import System.ComponentModel
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.Metadata.Ecma335
import System.Reflection.PortableExecutable
import System.Runtime.InteropServices
import Xunit

/// ADR-0209 PR 2c-iii (#5144): handle-backed parameter flags and defaults (Q9), field literal and decimal constants
/// (Q19), type and field layout metadata (Q20), and well-known custom attributes decoded from blobs (Q16).
open class Issue5144MetadataAttributesTests {
    @Fact
    func ParameterFlagsAndDefaults_ReadConstantsAttributesAndParamArray() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "using System.Runtime.CompilerServices;",
                    "using System.Runtime.InteropServices;",
                    "namespace N5144P {",
                    "    public enum Color { Red = 1, Blue = 2 }",
                    "    public class Params {",
                    "        public void Flags(in int a, out int b, [Optional] string c, params string[] rest) { b = a; }",
                    "        public void Primitives(",
                    "            bool pBool = true,",
                    "            char pChar = 'Z',",
                    "            sbyte pI1 = -5,",
                    "            byte pU1 = 200,",
                    "            short pI2 = -1234,",
                    "            ushort pU2 = 54321,",
                    "            int pI4 = -99999,",
                    "            uint pU4 = 3000000000u,",
                    "            long pI8 = -9000000000000L,",
                    "            ulong pU8 = 18000000000000000000UL,",
                    "            float pR4 = 1.5f,",
                    "            double pR8 = -2.25,",
                    "            string pStr = \"hello\",",
                    "            string pNull = null",
                    "        ) { }",
                    "        public void AttrDefaults(",
                    "            [Optional, DateTimeConstant(638000000000000000L)] DateTime pDt,",
                    "            [Optional, DefaultParameterValue(42)] object pBoxInt,",
                    "            [Optional, DefaultParameterValue(\"tag\")] object pBoxStr,",
                    "            [Optional, DefaultParameterValue(null)] object pBoxNull,",
                    "            [Optional, DefaultParameterValue(Color.Blue)] object pBoxEnum,",
                    "            decimal pDec = -123.45m",
                    "        ) { }",
                    "        public void Required(string x) { }",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Params5144P"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let type = TypeOf(set.FindModule("Params5144P")!!, "N5144P.Params")

        let flags = MethodOf(type, "Flags").Signature.Parameters
        Assert.True(flags[0].IsIn)
        Assert.False(flags[0].IsOut)
        Assert.False(flags[0].IsOptional)
        Assert.False(flags[0].IsParams)
        Assert.True(flags[1].IsOut)
        Assert.True(flags[2].IsOptional)
        Assert.False(flags[2].HasDefaultValue)
        Assert.True(object.ReferenceEquals(flags[2].RawDefaultValue, Missing.Value))
        Assert.True(flags[2].IsNullDefault)
        Assert.True(flags[3].IsParams)

        let prims = MethodOf(type, "Primitives").Signature.Parameters
        Assert.Equal("bool:True", MetadataAttributes.FormatConstant(prims[0].RawDefaultValue))
        Assert.Equal("char:90", MetadataAttributes.FormatConstant(prims[1].RawDefaultValue))
        Assert.Equal("i1:-5", MetadataAttributes.FormatConstant(prims[2].RawDefaultValue))
        Assert.Equal("u1:200", MetadataAttributes.FormatConstant(prims[3].RawDefaultValue))
        Assert.Equal("i2:-1234", MetadataAttributes.FormatConstant(prims[4].RawDefaultValue))
        Assert.Equal("u2:54321", MetadataAttributes.FormatConstant(prims[5].RawDefaultValue))
        Assert.Equal("i4:-99999", MetadataAttributes.FormatConstant(prims[6].RawDefaultValue))
        Assert.Equal("u4:3000000000", MetadataAttributes.FormatConstant(prims[7].RawDefaultValue))
        Assert.Equal("i8:-9000000000000", MetadataAttributes.FormatConstant(prims[8].RawDefaultValue))
        Assert.Equal("u8:18000000000000000000", MetadataAttributes.FormatConstant(prims[9].RawDefaultValue))
        Assert.Equal(float32(1.5), prims[10].RawDefaultValue)
        Assert.Equal(-2.25, prims[11].RawDefaultValue)
        Assert.Equal("str:hello", MetadataAttributes.FormatConstant(prims[12].RawDefaultValue))
        Assert.Null(prims[13].RawDefaultValue)
        Assert.True(prims[13].HasDefaultValue)
        Assert.True(prims[13].IsNullDefault)

        let attrs = MethodOf(type, "AttrDefaults").Signature.Parameters
        Assert.True(attrs[0].HasDefaultValue)
        Assert.Equal(DateTime(638000000000000000), attrs[0].RawDefaultValue)
        Assert.False(attrs[0].IsNullDefault)
        Assert.True(attrs[1].HasDefaultValue)
        Assert.Equal(42, attrs[1].RawDefaultValue)
        Assert.False(attrs[1].IsNullDefault)
        Assert.True(attrs[2].HasDefaultValue)
        Assert.Equal("tag", attrs[2].RawDefaultValue)
        Assert.False(attrs[2].IsNullDefault)
        Assert.True(attrs[3].HasDefaultValue)
        Assert.Null(attrs[3].RawDefaultValue)
        Assert.True(attrs[3].IsNullDefault)
        Assert.True(attrs[4].HasDefaultValue)
        Assert.Equal(2, attrs[4].RawDefaultValue)
        Assert.False(attrs[4].IsNullDefault)
        Assert.True(attrs[5].HasDefaultValue)
        Assert.Equal(Decimal(12345, 0, 0, true, uint8(2)), attrs[5].RawDefaultValue)
        Assert.False(attrs[5].IsNullDefault)

        let required = MethodOf(type, "Required").Signature.Parameters[0]
        Assert.False(required.HasDefaultValue)
        Assert.True(object.ReferenceEquals(required.RawDefaultValue, DBNull.Value))
        Assert.False(required.IsNullDefault)

        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func DefaultParameterValueAttributeBlob_DecodesSimpleNullAndComplexValues() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        let file = Path.Combine(dir, "DpvAttr5144D.dll")
        File.WriteAllBytes(file, BuildDefaultParameterValueAssembly())
        using let resolver = HandleResolver([]string{file})
        let set = resolver.ImageSet!!
        let type = TypeOf(set.FindModule("DpvAttr5144D")!!, "N5144D.Host")
        let parameters = MethodOf(type, "Call").Signature.Parameters
        Assert.True(parameters[0].HasDefaultValue)
        Assert.True(parameters[0].HasSimpleDefaultValue)
        Assert.Equal(77, parameters[0].RawDefaultValue)
        Assert.False(parameters[0].IsNullDefault)

        Assert.True(parameters[1].HasDefaultValue)
        Assert.True(parameters[1].HasSimpleDefaultValue)
        Assert.Null(parameters[1].RawDefaultValue)
        Assert.True(parameters[1].IsNullDefault)

        Assert.True(parameters[2].HasDefaultValue)
        Assert.True(parameters[2].HasSimpleDefaultValue)
        Assert.Null(parameters[2].RawDefaultValue)
        Assert.True(parameters[2].IsNullDefault)

        Assert.True(parameters[3].HasDefaultValue)
        Assert.False(parameters[3].HasSimpleDefaultValue)
        Assert.False(parameters[3].IsNullDefault)

        // Reflection resolves `DefaultParameterValueAttribute` from `System.Runtime.InteropServices` without skipping.
        let reflectedType = resolver.FindTypeForComparison("DpvAttr5144D", "N5144D.Host")!!
        let reflectedParams = reflectedType.GetMethod("Call")!!.GetParameters()
        Assert.Equal(4, reflectedParams.Length)
        for p in reflectedParams {
            let dpv = p
                .GetCustomAttributesData()
                .FirstOrDefault(
                    (ad CustomAttributeData) -> ad.AttributeType?.FullName ==
                    "System.Runtime.InteropServices.DefaultParameterValueAttribute"
                )
            Assert.NotNull(dpv)
            Assert.Equal(1, dpv!!.ConstructorArguments.Count)
            // MLC does not recognize attribute-only `DefaultParameterValueAttribute` defaults without `HasDefault`.
            Assert.False(p.HasDefaultValue)
            Assert.True(object.ReferenceEquals(p.RawDefaultValue, Missing.Value))
        }
        Assert.Equal(
            77,
            reflectedParams[0]
                .GetCustomAttributesData()
                .First(
                    (ad CustomAttributeData) -> ad.AttributeType?.FullName ==
                    "System.Runtime.InteropServices.DefaultParameterValueAttribute"
                )
                .ConstructorArguments[0]
                .Value
        )
        Assert.Null(
            reflectedParams[1]
                .GetCustomAttributesData()
                .First(
                    (ad CustomAttributeData) -> ad.AttributeType?.FullName ==
                    "System.Runtime.InteropServices.DefaultParameterValueAttribute"
                )
                .ConstructorArguments[0]
                .Value
        )
        Assert.Null(
            reflectedParams[2]
                .GetCustomAttributesData()
                .First(
                    (ad CustomAttributeData) -> ad.AttributeType?.FullName ==
                    "System.Runtime.InteropServices.DefaultParameterValueAttribute"
                )
                .ConstructorArguments[0]
                .Value
        )

        // Because MLC ignores attribute-only `DefaultParameterValue` defaults, comparison reports exactly the 4
        // `Q9.parameter` default differences and the 1 `Q6.member` nullability lift difference on `Call`.
        let disagreements = MetadataModelComparison.CompareFixture(resolver, set)
        Assert.Equal(5, disagreements.Count)
        Assert.Equal(1, disagreements.Count((d ModelDisagreement) -> d.Question == "Q6.member"))
        Assert.Equal(4, disagreements.Count((d ModelDisagreement) -> d.Question == "Q9.parameter"))
    }

    @Fact
    func MalformedConstants_AreRejected_AndNeverInventNullDefaults() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)

        // Positive control: valid 4-byte zero `NullReference` constant succeeds.
        let validFile = Path.Combine(dir, "ConstValid5144.dll")
        File.WriteAllBytes(validFile, BuildConstantAssembly("ConstValid5144", ConstantMutation.None))
        using let validResolver = HandleResolver([]string{validFile})
        let validType = TypeOf(validResolver.ImageSet!!.FindModule("ConstValid5144")!!, "N5144C.Host")
        let validParam = MethodOf(validType, "TakeNull").Signature.Parameters[0]
        Assert.True(validParam.HasDefaultValue)
        Assert.Null(validParam.RawDefaultValue)
        Assert.True(validParam.IsNullDefault)
        Assert.True(FieldOf(validType, "NullField").TryGetRawConstantValue(out var validFieldVal))
        Assert.Null(validFieldVal)

        // Missing Constant row on a `HasDefault` parameter must throw instead of inventing `IsNullDefault = true`.
        let missingFile = Path.Combine(dir, "ConstMissing5144.dll")
        File.WriteAllBytes(missingFile, BuildConstantAssembly("ConstMissing5144", ConstantMutation.MissingRow))
        using let missingResolver = HandleResolver([]string{missingFile})
        let missingType = TypeOf(missingResolver.ImageSet!!.FindModule("ConstMissing5144")!!, "N5144C.Host")
        let missingMethod = MethodOf(missingType, "TakeNull")
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = missingMethod.Signature.Parameters[0].DefaultInfo
            }
        )
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = missingMethod.NullableSignature
            }
        )

        // Empty `NullReference` payload must fail `TryReadConstant` and throw on `HasDefault` parameter.
        let emptyFile = Path.Combine(dir, "ConstEmptyNull5144.dll")
        File.WriteAllBytes(emptyFile, BuildConstantAssembly("ConstEmptyNull5144", ConstantMutation.EmptyNullRef))
        using let emptyResolver = HandleResolver([]string{emptyFile})
        let emptyType = TypeOf(emptyResolver.ImageSet!!.FindModule("ConstEmptyNull5144")!!, "N5144C.Host")
        let emptyMethod = MethodOf(emptyType, "TakeNull")
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = emptyMethod.Signature.Parameters[0].DefaultInfo
            }
        )
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = emptyMethod.NullableSignature
            }
        )
        Assert.False(FieldOf(emptyType, "NullField").TryGetRawConstantValue(out _))

        // Nonzero 4-byte `NullReference` payload must fail `TryReadConstant` and throw on `HasDefault` parameter.
        let nonZeroFile = Path.Combine(dir, "ConstNonZeroNull5144.dll")
        File.WriteAllBytes(nonZeroFile, BuildConstantAssembly("ConstNonZeroNull5144", ConstantMutation.NonZeroNullRef))
        using let nonZeroResolver = HandleResolver([]string{nonZeroFile})
        let nonZeroType = TypeOf(nonZeroResolver.ImageSet!!.FindModule("ConstNonZeroNull5144")!!, "N5144C.Host")
        let nonZeroMethod = MethodOf(nonZeroType, "TakeNull")
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = nonZeroMethod.Signature.Parameters[0].DefaultInfo
            }
        )
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = nonZeroMethod.NullableSignature
            }
        )
        Assert.False(FieldOf(nonZeroType, "NullField").TryGetRawConstantValue(out _))

        // Truncated `Int32` payload (< 4 bytes) must throw on `HasDefault` parameter.
        let truncFile = Path.Combine(dir, "ConstTruncInt5144.dll")
        File.WriteAllBytes(truncFile, BuildConstantAssembly("ConstTruncInt5144", ConstantMutation.TruncatedInt32))
        using let truncResolver = HandleResolver([]string{truncFile})
        let truncType = TypeOf(truncResolver.ImageSet!!.FindModule("ConstTruncInt5144")!!, "N5144C.Host")
        let truncMethod = MethodOf(truncType, "TakeInt")
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = truncMethod.Signature.Parameters[0].DefaultInfo
            }
        )
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = truncMethod.NullableSignature
            }
        )
    }

    @Fact
    func MalformedDefaultAttributes_ThrowBadImageFormatException() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        let file = Path.Combine(dir, "BadDefAttr5144.dll")
        File.WriteAllBytes(file, BuildMalformedDefaultAttributeAssembly())
        using let resolver = HandleResolver([]string{file})
        let type = TypeOf(resolver.ImageSet!!.FindModule("BadDefAttr5144")!!, "N5144B.Host")

        // Truncated `[DecimalConstantAttribute]` on an optional reference parameter must throw, not fall back to Missing.Value.
        let badDec = MethodOf(type, "BadDecimal")
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = badDec.Signature.Parameters[0].DefaultInfo
            }
        )
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = badDec.NullableSignature
            }
        )

        // Truncated `[DateTimeConstantAttribute]` on an optional reference parameter must throw, not fall back to Missing.Value.
        let badDt = MethodOf(type, "BadDateTime")
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = badDt.Signature.Parameters[0].DefaultInfo
            }
        )
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = badDt.NullableSignature
            }
        )

        // Truncated boxed Int32 in `[DefaultParameterValueAttribute]` must throw instead of reporting a default with no value.
        let badDpv = MethodOf(type, "BadDefaultParamValue")
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = badDpv.Signature.Parameters[0].DefaultInfo
            }
        )
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = badDpv.NullableSignature
            }
        )

        // Truncated `[DecimalConstantAttribute]` on a field must also throw.
        Assert.Throws[BadImageFormatException](
            () -> {
                let _ = FieldOf(type, "BadDecimalField").TryGetDecimalConstantValue(out _)
            }
        )

        // Positive control: valid `[DecimalConstantAttribute]`, `[DateTimeConstantAttribute]`, and `[DefaultParameterValueAttribute]` decode cleanly.
        let good = MethodOf(type, "Good")
        let goodParams = good.Signature.Parameters
        Assert.Equal(Decimal(125, 0, 0, false, uint8(2)), goodParams[0].RawDefaultValue)
        Assert.Equal(DateTime(1000), goodParams[1].RawDefaultValue)
        Assert.Equal(77, goodParams[2].RawDefaultValue)
    }

    @Fact
    func RowlessParameter_ReportsNoDefault_AndMatchesComparisonOracle() {
        let dir = Path.Combine(AppContext.BaseDirectory, "csharp-fixtures", Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir)
        let file = Path.Combine(dir, "Rowless5144R.dll")
        File.WriteAllBytes(file, BuildRowlessParameterAssembly())
        using let resolver = HandleResolver([]string{file})
        let set = resolver.ImageSet!!
        let type = TypeOf(set.FindModule("Rowless5144R")!!, "N5144R.Host")
        let param = MethodOf(type, "Take").Signature.Parameters[0]
        Assert.True(param.Handle.IsNil)
        Assert.Equal("", param.Name)
        Assert.False(param.HasDefaultValue)
        Assert.False(param.IsNullDefault)
        Assert.True(object.ReferenceEquals(param.RawDefaultValue, DBNull.Value))
        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func FieldConstantsAndDecimalConstants_MatchReflection() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "namespace N5144F {",
                    "    public enum Kind : short { First = 7 }",
                    "    public class Constants {",
                    "        public const bool FBool = true;",
                    "        public const char FChar = 'A';",
                    "        public const sbyte FI1 = -8;",
                    "        public const byte FU1 = 250;",
                    "        public const short FI2 = -300;",
                    "        public const ushort FU2 = 60000;",
                    "        public const int FI4 = 123456;",
                    "        public const uint FU4 = 4000000000u;",
                    "        public const long FI8 = -700000000000L;",
                    "        public const ulong FU8 = 9000000000000000000UL;",
                    "        public const float FR4 = 3.25f;",
                    "        public const double FR8 = 6.5;",
                    "        public const string FStr = \"text\";",
                    "        public const string FNull = null;",
                    "        public const Kind FEnum = Kind.First;",
                    "        public const decimal FDec = 98765.4321m;",
                    "        public int Mutable;",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Fields5144F"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let type = TypeOf(set.FindModule("Fields5144F")!!, "N5144F.Constants")

        Assert.Equal("bool:True", RawFieldConstant(type, "FBool"))
        Assert.Equal("char:65", RawFieldConstant(type, "FChar"))
        Assert.Equal("i1:-8", RawFieldConstant(type, "FI1"))
        Assert.Equal("u1:250", RawFieldConstant(type, "FU1"))
        Assert.Equal("i2:-300", RawFieldConstant(type, "FI2"))
        Assert.Equal("u2:60000", RawFieldConstant(type, "FU2"))
        Assert.Equal("i4:123456", RawFieldConstant(type, "FI4"))
        Assert.Equal("u4:4000000000", RawFieldConstant(type, "FU4"))
        Assert.Equal("i8:-700000000000", RawFieldConstant(type, "FI8"))
        Assert.Equal("u8:9000000000000000000", RawFieldConstant(type, "FU8"))
        Assert.True(FieldOf(type, "FR4").TryGetRawConstantValue(out var r4))
        Assert.Equal(float32(3.25), r4)
        Assert.True(FieldOf(type, "FR8").TryGetRawConstantValue(out var r8))
        Assert.Equal(6.5, r8)
        Assert.Equal("str:text", RawFieldConstant(type, "FStr"))
        Assert.Equal("null", RawFieldConstant(type, "FNull"))
        Assert.Equal("i2:7", RawFieldConstant(type, "FEnum"))

        let decField = FieldOf(type, "FDec")
        Assert.False(decField.HasDefault)
        Assert.True(decField.TryGetDecimalConstantValue(out var decValue))
        Assert.Equal(Decimal(987654321, 0, 0, false, uint8(4)), decValue)

        let mutableField = FieldOf(type, "Mutable")
        Assert.False(mutableField.IsLiteral)
        Assert.False(mutableField.HasDefault)
        Assert.False(mutableField.TryGetRawConstantValue(out _))
        Assert.False(mutableField.TryGetDecimalConstantValue(out _))

        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func TypeAndFieldLayout_ReadAutoSequentialExplicitAndInterface() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System.Runtime.InteropServices;",
                    "namespace N5144L {",
                    "    public interface IShape { }",
                    "    public class AutoClass { public int Value; }",
                    "    [StructLayout(LayoutKind.Sequential, Pack = 4, Size = 32)]",
                    "    public struct SeqStruct { public int A; public long B; }",
                    "    [StructLayout(LayoutKind.Explicit, Size = 16)]",
                    "    public struct ExplicitStruct {",
                    "        [FieldOffset(0)] public int Low;",
                    "        [FieldOffset(8)] public long High;",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Layout5144L"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("Layout5144L")!!

        Assert.Null(TypeOf(module, "N5144L.IShape").Layout)

        let autoType = TypeOf(module, "N5144L.AutoClass")
        let autoLayout = autoType.Layout!!
        Assert.Equal(LayoutKind.Auto, autoLayout.Kind)
        Assert.Equal(0, autoLayout.PackingSize)
        Assert.Equal(0, autoLayout.Size)
        Assert.Equal(-1, FieldOf(autoType, "Value").FieldOffset)

        let seqLayout = TypeOf(module, "N5144L.SeqStruct").Layout!!
        Assert.Equal(LayoutKind.Sequential, seqLayout.Kind)
        Assert.Equal(4, seqLayout.PackingSize)
        Assert.Equal(32, seqLayout.Size)

        let explicitType = TypeOf(module, "N5144L.ExplicitStruct")
        let explicitLayout = explicitType.Layout!!
        Assert.Equal(LayoutKind.Explicit, explicitLayout.Kind)
        Assert.Equal(0, explicitLayout.PackingSize)
        Assert.Equal(16, explicitLayout.Size)
        Assert.Equal(0, FieldOf(explicitType, "Low").FieldOffset)
        Assert.Equal(8, FieldOf(explicitType, "High").FieldOffset)

        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func CustomAttributes_ReadTypeAndMemberMetadataFromBlobs() {
        using let fixture = CSharpFixture(
            string.Join(
                "\n",
                []string{
                    "using System;",
                    "using System.ComponentModel;",
                    "using System.Diagnostics.CodeAnalysis;",
                    "namespace N5144A {",
                    "    [Obsolete(\"old type\", true, DiagnosticId = \"OBS001\", UrlFormat = \"https://example.invalid/{0}\")]",
                    "    [EditorBrowsable(EditorBrowsableState.Never)]",
                    "    public readonly ref struct SpanBox {",
                    "        public int Read() => 1;",
                    "    }",
                    "    public struct MutableBox {",
                    "        public int Count;",
                    "        public readonly int Peek() => Count;",
                    "    }",
                    "    public static class ExtHolder {",
                    "        public static int Double(this int value) => value * 2;",
                    "    }",
                    "    public class Members {",
                    "        [DoesNotReturn]",
                    "        [Obsolete(\"stop\", false)]",
                    "        [EditorBrowsable(EditorBrowsableState.Advanced)]",
                    "        public void Fail() => throw new InvalidOperationException();",
                    "        [Obsolete]",
                    "        public int OldField;",
                    "        [Obsolete(\"use NewProp\")]",
                    "        [EditorBrowsable(EditorBrowsableState.Always)]",
                    "        public int OldProp => 0;",
                    "        [Obsolete(\"old event\", true, DiagnosticId = \"OBS002\")]",
                    "        [EditorBrowsable(EditorBrowsableState.Never)]",
                    "        public event EventHandler OldEvent;",
                    "    }",
                    "}"
                }
            ),
            assemblyName: "Attrs5144A"
        )
        using let resolver = HandleResolver([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let module = set.FindModule("Attrs5144A")!!

        let spanBox = TypeOf(module, "N5144A.SpanBox")
        Assert.True(spanBox.IsByRefLike)
        Assert.True(spanBox.IsReadOnly)
        Assert.False(spanBox.IsExtension)
        let boxObs = spanBox.Obsolete!!
        Assert.Equal("old type", boxObs.Message)
        Assert.True(boxObs.IsError)
        Assert.Equal("OBS001", boxObs.DiagnosticId)
        Assert.Equal("https://example.invalid/{0}", boxObs.UrlFormat)
        Assert.Equal(EditorBrowsableState.Never, spanBox.EditorBrowsable)

        let mutableBox = TypeOf(module, "N5144A.MutableBox")
        Assert.False(mutableBox.IsReadOnly)
        Assert.True(MethodOf(mutableBox, "Peek").IsReadOnly)

        let extHolder = TypeOf(module, "N5144A.ExtHolder")
        Assert.True(extHolder.IsExtension)
        Assert.False(extHolder.IsByRefLike)
        let extMethod = MethodOf(extHolder, "Double")
        Assert.True(extMethod.IsExtension)

        let members = TypeOf(module, "N5144A.Members")
        let fail = MethodOf(members, "Fail")
        Assert.True(fail.IsDoesNotReturn)
        let failObs = fail.Obsolete!!
        Assert.Equal("stop", failObs.Message)
        Assert.False(failObs.IsError)
        Assert.Equal(EditorBrowsableState.Advanced, fail.EditorBrowsable)

        let fieldObs = FieldOf(members, "OldField").Obsolete!!
        Assert.Null(fieldObs.Message)
        Assert.False(fieldObs.IsError)

        let prop = members.Properties.First((p MetadataPropertySymbol) -> p.Name == "OldProp")
        let propObs = prop.Obsolete!!
        Assert.Equal("use NewProp", propObs.Message)
        Assert.False(propObs.IsError)
        Assert.Equal(EditorBrowsableState.Always, prop.EditorBrowsable)

        let ev = members.Events.First((e MetadataEventSymbol) -> e.Name == "OldEvent")
        let evObs = ev.Obsolete!!
        Assert.Equal("old event", evObs.Message)
        Assert.True(evObs.IsError)
        Assert.Equal("OBS002", evObs.DiagnosticId)
        Assert.Equal(EditorBrowsableState.Never, ev.EditorBrowsable)

        Assert.Empty(MetadataModelComparison.CompareFixture(resolver, set))
    }

    @Fact
    func AnUnreadableEditorBrowsableOracle_ExcusesOnlyTheEditorBrowsableField() {
        let unread = "ref:False|ro:True|ext:False|obs:none|eb:n/a|cfr:"
        let read = "ref:False|ro:True|ext:False|obs:none|eb:1|cfr:"
        Assert.True(MetadataMemberComparison.SameAttributesWhereOracleCannotRead(unread, read))
        // The handle model must still have decoded a present EditorBrowsable attribute.
        Assert.False(
            MetadataMemberComparison.SameAttributesWhereOracleCannotRead(
                unread,
                "ref:False|ro:True|ext:False|obs:none|eb:none|cfr:"
            )
        )
        // Any difference in another attribute field still disagrees.
        Assert.False(
            MetadataMemberComparison.SameAttributesWhereOracleCannotRead(
                unread,
                "ref:True|ro:True|ext:False|obs:none|eb:1|cfr:"
            )
        )
        // A readable oracle is never excused.
        Assert.False(
            MetadataMemberComparison.SameAttributesWhereOracleCannotRead(
                read,
                "ref:False|ro:True|ext:False|obs:none|eb:2|cfr:"
            )
        )
    }

    private enum ConstantMutation {
        None,
        MissingRow,
        EmptyNullRef,
        NonZeroNullRef,
        TruncatedInt32
    }

    shared {
        private func HandleResolver(paths []string) ReferenceResolver {
            using let override_ = MetadataModel.Override(MetadataModelMode.Handles)
            return ReferenceResolver.WithReferences(paths)
        }

        private func TypeOf(module MetadataModule, name string) MetadataTypeSymbol {
            module.TryGetDefinition(name, out var handle)
            return module.GetTypeSymbol(handle)
        }

        private func MethodOf(type MetadataTypeSymbol, name string) MetadataMethodSymbol -> type.Methods.First(
            (m MetadataMethodSymbol) -> m.Name == name
        )

        private func FieldOf(type MetadataTypeSymbol, name string) MetadataFieldSymbol -> type.Fields.First(
            (f MetadataFieldSymbol) -> f.Name == name
        )

        private func RawFieldConstant(type MetadataTypeSymbol, name string) string {
            let field = FieldOf(type, name)
            Assert.True(field.IsLiteral)
            Assert.True(field.HasDefault)
            Assert.True(field.TryGetRawConstantValue(out var value))
            return MetadataAttributes.FormatConstant(value)
        }

        // Builds a minimal PE image containing a method with one parameter in its signature and zero `Param` rows.
        private func BuildRowlessParameterAssembly() []uint8 {
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("Rowless5144R.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                default(GuidHandle),
                default(GuidHandle)
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("Rowless5144R"),
                Version(1, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                cast[AssemblyFlags](0),
                AssemblyHashAlgorithm.None
            )
            let coreRef = metadata.AddAssemblyReference(
                metadata.GetOrAddString("System.Runtime"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
                cast[AssemblyFlags](0),
                default(BlobHandle)
            )
            let objectRef = metadata.AddTypeReference(
                coreRef,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )
            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                default(StringHandle),
                metadata.GetOrAddString("<Module>"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                metadata.GetOrAddString("N5144R"),
                metadata.GetOrAddString("Host"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            // static void Take(string) with no Param table rows at all.
            metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("Take"),
                metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x01, 0x0E}),
                -1,
                MetadataTokens.ParameterHandle(1)
            )
            let pe = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            )
            let blob = BlobBuilder()
            pe.Serialize(blob)
            return blob.ToArray()
        }

        // Builds a minimal PE image with `[DefaultParameterValueAttribute]` custom attributes and no `HasDefault` flag.
        private func BuildDefaultParameterValueAssembly() []uint8 {
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("DpvAttr5144D.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                default(GuidHandle),
                default(GuidHandle)
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("DpvAttr5144D"),
                Version(1, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                cast[AssemblyFlags](0),
                AssemblyHashAlgorithm.None
            )
            let coreRef = metadata.AddAssemblyReference(
                metadata.GetOrAddString("System.Runtime"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
                cast[AssemblyFlags](0),
                default(BlobHandle)
            )
            let interopName = typeof(DefaultParameterValueAttribute).Assembly.GetName()
            let interopRef = metadata.AddAssemblyReference(
                metadata.GetOrAddString(interopName.Name!!),
                interopName.Version ?? Version(10, 0, 0, 0),
                default(StringHandle),
                metadata.GetOrAddBlob(interopName.GetPublicKeyToken() ?? Array.Empty[uint8]()),
                cast[AssemblyFlags](0),
                default(BlobHandle)
            )
            let objectRef = metadata.AddTypeReference(
                coreRef,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )
            let dpvRef = metadata.AddTypeReference(
                interopRef,
                metadata.GetOrAddString("System.Runtime.InteropServices"),
                metadata.GetOrAddString("DefaultParameterValueAttribute")
            )
            let dpvCtor = metadata.AddMemberReference(
                dpvRef,
                metadata.GetOrAddString(".ctor"),
                // instance void .ctor(object)
                metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x01, 0x1C})
            )
            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                default(StringHandle),
                metadata.GetOrAddString("<Module>"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                metadata.GetOrAddString("N5144D"),
                metadata.GetOrAddString("Host"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let p0 = metadata.AddParameter(ParameterAttributes.Optional, metadata.GetOrAddString("num"), 1)
            let p1 = metadata.AddParameter(ParameterAttributes.Optional, metadata.GetOrAddString("nullStr"), 2)
            let p2 = metadata.AddParameter(ParameterAttributes.Optional, metadata.GetOrAddString("nullArr"), 3)
            let p3 = metadata.AddParameter(ParameterAttributes.Optional, metadata.GetOrAddString("nonNullArr"), 4)
            // static void Call(object, object, object, object)
            metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("Call"),
                metadata.GetOrAddBlob([]uint8{0x00, 0x04, 0x01, 0x1C, 0x1C, 0x1C, 0x1C}),
                -1,
                p0
            )
            // Prolog 1,0 + tag 0x08 (Int32) + 77 + 0 named args.
            metadata.AddCustomAttribute(p0, dpvCtor, metadata.GetOrAddBlob([]uint8{1, 0, 0x08, 77, 0, 0, 0, 0, 0}))
            // Prolog 1,0 + tag 0x0E (String) + 0xFF (null) + 0 named args.
            metadata.AddCustomAttribute(p1, dpvCtor, metadata.GetOrAddBlob([]uint8{1, 0, 0x0E, 0xFF, 0, 0}))
            // Prolog 1,0 + tag 0x1D (SZArray) + elem 0x08 (Int32) + length -1 (null) + 0 named args.
            metadata.AddCustomAttribute(
                p2,
                dpvCtor,
                metadata.GetOrAddBlob([]uint8{1, 0, 0x1D, 0x08, 0xFF, 0xFF, 0xFF, 0xFF, 0, 0})
            )
            // Prolog 1,0 + tag 0x1D (SZArray) + elem 0x08 (Int32) + length 1 + elem 5 + 0 named args.
            metadata.AddCustomAttribute(
                p3,
                dpvCtor,
                metadata.GetOrAddBlob([]uint8{1, 0, 0x1D, 0x08, 1, 0, 0, 0, 5, 0, 0, 0, 0, 0})
            )
            let pe = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            )
            let blob = BlobBuilder()
            pe.Serialize(blob)
            return blob.ToArray()
        }

        // Builds a minimal PE image with `HasDefault` parameter and field constants, optionally patching a Constant
        // `#Blob` entry in-place to test malformed payloads deterministically.
        private func BuildConstantAssembly(assemblyName string, mutation ConstantMutation) []uint8 {
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString(assemblyName + ".dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                default(GuidHandle),
                default(GuidHandle)
            )
            metadata.AddAssembly(
                metadata.GetOrAddString(assemblyName),
                Version(1, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                cast[AssemblyFlags](0),
                AssemblyHashAlgorithm.None
            )
            let coreRef = metadata.AddAssemblyReference(
                metadata.GetOrAddString("System.Runtime"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
                cast[AssemblyFlags](0),
                default(BlobHandle)
            )
            let objectRef = metadata.AddTypeReference(
                coreRef,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )
            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                default(StringHandle),
                metadata.GetOrAddString("<Module>"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                metadata.GetOrAddString("N5144C"),
                metadata.GetOrAddString("Host"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let nullField = metadata.AddFieldDefinition(
                FieldAttributes.Public | FieldAttributes.Static | FieldAttributes.Literal | FieldAttributes.HasDefault,
                metadata.GetOrAddString("NullField"),
                metadata.GetOrAddBlob([]uint8{0x06, 0x0E})
            )
            let pNull = metadata.AddParameter(
                ParameterAttributes.Optional | ParameterAttributes.HasDefault,
                metadata.GetOrAddString("text"),
                1
            )
            let pInt = metadata.AddParameter(
                ParameterAttributes.Optional | ParameterAttributes.HasDefault,
                metadata.GetOrAddString("count"),
                1
            )
            // static void TakeNull(string)
            metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("TakeNull"),
                metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x01, 0x0E}),
                -1,
                pNull
            )
            // static void TakeInt(int)
            metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("TakeInt"),
                metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x01, 0x08}),
                -1,
                pInt
            )
            var nullParamConstant = default(ConstantHandle)
            var nullFieldConstant = default(ConstantHandle)
            if mutation != ConstantMutation.MissingRow {
                nullFieldConstant = metadata.AddConstant(nullField, nil)
                nullParamConstant = metadata.AddConstant(pNull, nil)
            }
            let intParamConstant = metadata.AddConstant(pInt, 42)

            let pe = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            )
            let blob = BlobBuilder()
            pe.Serialize(blob)
            let bytes = blob.ToArray()
            if mutation == ConstantMutation.None || mutation == ConstantMutation.MissingRow {
                return bytes
            }

            using let stream = MemoryStream(bytes)
            using let peReader = PEReader(stream)
            let reader = peReader.GetMetadataReader()
            let metadataStart = peReader.PEHeaders.MetadataStartOffset
            let blobStreamStart = metadataStart + FindMetadataStreamOffset(bytes, metadataStart, "#Blob")
            if mutation == ConstantMutation.EmptyNullRef {
                let offset = blobStreamStart + MetadataTokens.GetHeapOffset(reader.GetConstant(nullParamConstant).Value)
                bytes[offset] = uint8(0)
                let fieldOffset = blobStreamStart + MetadataTokens.GetHeapOffset(
                    reader.GetConstant(nullFieldConstant).Value
                )
                bytes[fieldOffset] = uint8(0)
            } else if mutation == ConstantMutation.NonZeroNullRef {
                let offset = blobStreamStart + MetadataTokens.GetHeapOffset(reader.GetConstant(nullParamConstant).Value)
                bytes[offset + 1] = uint8(1)
                let fieldOffset = blobStreamStart + MetadataTokens.GetHeapOffset(
                    reader.GetConstant(nullFieldConstant).Value
                )
                bytes[fieldOffset + 1] = uint8(1)
            } else if mutation == ConstantMutation.TruncatedInt32 {
                let offset = blobStreamStart + MetadataTokens.GetHeapOffset(reader.GetConstant(intParamConstant).Value)
                bytes[offset] = uint8(2)
            }
            return bytes
        }

        // Locates a named metadata stream's relative offset from the `BSJB` metadata root header (ECMA-335 II.24.2.1).
        private func FindMetadataStreamOffset(peBytes []uint8, metadataStart int32, targetName string) int32 {
            let versionLength = BitConverter.ToInt32(peBytes, metadataStart + 12)
            var cursor = metadataStart + 16 + versionLength + 2
            let streamCount = int32(BitConverter.ToUInt16(peBytes, cursor))
            cursor += 2
            for var i = 0; i < streamCount; i++ {
                let offset = BitConverter.ToInt32(peBytes, cursor)
                cursor += 8
                let nameStart = cursor
                while peBytes[cursor] != 0 {
                    cursor++
                }
                let name = System.Text.Encoding.ASCII.GetString(peBytes, nameStart, cursor - nameStart)
                // Stream names are null-terminated and padded to a 4-byte boundary.
                cursor = ((cursor + 1 - metadataStart + 3) & ~3) + metadataStart
                if name == targetName {
                    return offset
                }
            }
            throw InvalidOperationException("Metadata stream not found: " + targetName)
        }

        // Builds a minimal PE image with truncated `[DecimalConstantAttribute]`, `[DateTimeConstantAttribute]`, and
        // `[DefaultParameterValueAttribute]` blobs alongside valid positive controls.
        private func BuildMalformedDefaultAttributeAssembly() []uint8 {
            let metadata = MetadataBuilder()
            metadata.AddModule(
                0,
                metadata.GetOrAddString("BadDefAttr5144.dll"),
                metadata.GetOrAddGuid(Guid.NewGuid()),
                default(GuidHandle),
                default(GuidHandle)
            )
            metadata.AddAssembly(
                metadata.GetOrAddString("BadDefAttr5144"),
                Version(1, 0, 0, 0),
                default(StringHandle),
                default(BlobHandle),
                cast[AssemblyFlags](0),
                AssemblyHashAlgorithm.None
            )
            let coreRef = metadata.AddAssemblyReference(
                metadata.GetOrAddString("System.Runtime"),
                Version(10, 0, 0, 0),
                default(StringHandle),
                metadata.GetOrAddBlob([]uint8{0xB0, 0x3F, 0x5F, 0x7F, 0x11, 0xD5, 0x0A, 0x3A}),
                cast[AssemblyFlags](0),
                default(BlobHandle)
            )
            let interopName = typeof(DefaultParameterValueAttribute).Assembly.GetName()
            let interopRef = metadata.AddAssemblyReference(
                metadata.GetOrAddString(interopName.Name!!),
                interopName.Version ?? Version(10, 0, 0, 0),
                default(StringHandle),
                metadata.GetOrAddBlob(interopName.GetPublicKeyToken() ?? Array.Empty[uint8]()),
                cast[AssemblyFlags](0),
                default(BlobHandle)
            )
            let objectRef = metadata.AddTypeReference(
                coreRef,
                metadata.GetOrAddString("System"),
                metadata.GetOrAddString("Object")
            )
            let decRef = metadata.AddTypeReference(
                coreRef,
                metadata.GetOrAddString("System.Runtime.CompilerServices"),
                metadata.GetOrAddString("DecimalConstantAttribute")
            )
            // instance void .ctor(byte, byte, uint32, uint32, uint32)
            let decCtor = metadata.AddMemberReference(
                decRef,
                metadata.GetOrAddString(".ctor"),
                metadata.GetOrAddBlob([]uint8{0x20, 0x05, 0x01, 0x05, 0x05, 0x09, 0x09, 0x09})
            )
            let dtRef = metadata.AddTypeReference(
                coreRef,
                metadata.GetOrAddString("System.Runtime.CompilerServices"),
                metadata.GetOrAddString("DateTimeConstantAttribute")
            )
            // instance void .ctor(int64)
            let dtCtor = metadata.AddMemberReference(
                dtRef,
                metadata.GetOrAddString(".ctor"),
                metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x01, 0x0A})
            )
            let dpvRef = metadata.AddTypeReference(
                interopRef,
                metadata.GetOrAddString("System.Runtime.InteropServices"),
                metadata.GetOrAddString("DefaultParameterValueAttribute")
            )
            // instance void .ctor(object)
            let dpvCtor = metadata.AddMemberReference(
                dpvRef,
                metadata.GetOrAddString(".ctor"),
                metadata.GetOrAddBlob([]uint8{0x20, 0x01, 0x01, 0x1C})
            )
            metadata.AddTypeDefinition(
                cast[TypeAttributes](0),
                default(StringHandle),
                metadata.GetOrAddString("<Module>"),
                default(EntityHandle),
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            metadata.AddTypeDefinition(
                TypeAttributes.Public | TypeAttributes.Class,
                metadata.GetOrAddString("N5144B"),
                metadata.GetOrAddString("Host"),
                objectRef,
                MetadataTokens.FieldDefinitionHandle(1),
                MetadataTokens.MethodDefinitionHandle(1)
            )
            let badDecField = metadata.AddFieldDefinition(
                FieldAttributes.Public | FieldAttributes.Static | FieldAttributes.InitOnly,
                metadata.GetOrAddString("BadDecimalField"),
                metadata.GetOrAddBlob([]uint8{0x06, 0x1C})
            )
            let pBadDec = metadata.AddParameter(ParameterAttributes.Optional, metadata.GetOrAddString("s"), 1)
            let pBadDt = metadata.AddParameter(ParameterAttributes.Optional, metadata.GetOrAddString("s"), 1)
            let pBadDpv = metadata.AddParameter(ParameterAttributes.Optional, metadata.GetOrAddString("o"), 1)
            let pGoodDec = metadata.AddParameter(ParameterAttributes.Optional, metadata.GetOrAddString("d"), 1)
            let pGoodDt = metadata.AddParameter(ParameterAttributes.Optional, metadata.GetOrAddString("t"), 2)
            let pGoodDpv = metadata.AddParameter(ParameterAttributes.Optional, metadata.GetOrAddString("n"), 3)

            metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("BadDecimal"),
                metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x01, 0x0E}),
                -1,
                pBadDec
            )
            metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("BadDateTime"),
                metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x01, 0x0E}),
                -1,
                pBadDt
            )
            metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("BadDefaultParamValue"),
                metadata.GetOrAddBlob([]uint8{0x00, 0x01, 0x01, 0x1C}),
                -1,
                pBadDpv
            )
            metadata.AddMethodDefinition(
                MethodAttributes.Public | MethodAttributes.Static,
                MethodImplAttributes.IL,
                metadata.GetOrAddString("Good"),
                metadata.GetOrAddBlob([]uint8{0x00, 0x03, 0x01, 0x1C, 0x1C, 0x1C}),
                -1,
                pGoodDec
            )

            // Truncated payloads (< 16 bytes for DecimalConstant, < 10 for DateTimeConstant, < 4 bytes for boxed Int32).
            let truncDecBlob = metadata.GetOrAddBlob([]uint8{1, 0, 2, 0})
            metadata.AddCustomAttribute(pBadDec, decCtor, truncDecBlob)
            metadata.AddCustomAttribute(badDecField, decCtor, truncDecBlob)
            metadata.AddCustomAttribute(pBadDt, dtCtor, metadata.GetOrAddBlob([]uint8{1, 0, 5, 0}))
            metadata.AddCustomAttribute(pBadDpv, dpvCtor, metadata.GetOrAddBlob([]uint8{1, 0, 0x08, 1, 2}))

            // Valid positive controls: 1.25m, ticks=1000, boxed Int32(77).
            metadata.AddCustomAttribute(
                pGoodDec,
                decCtor,
                metadata.GetOrAddBlob([]uint8{1, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 125, 0, 0, 0, 0, 0})
            )
            metadata.AddCustomAttribute(
                pGoodDt,
                dtCtor,
                metadata.GetOrAddBlob([]uint8{1, 0, 0xE8, 0x03, 0, 0, 0, 0, 0, 0, 0, 0})
            )
            metadata.AddCustomAttribute(
                pGoodDpv,
                dpvCtor,
                metadata.GetOrAddBlob([]uint8{1, 0, 0x08, 77, 0, 0, 0, 0, 0})
            )

            let pe = ManagedPEBuilder(
                PEHeaderBuilder.CreateLibraryHeader(),
                MetadataRootBuilder(metadata),
                BlobBuilder()
            )
            let blob = BlobBuilder()
            pe.Serialize(blob)
            return blob.ToArray()
        }
    }
}
