// <copyright file="Issue7199ConstantOperatorFoldEmitTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Tests
import System
import System.Diagnostics.CodeAnalysis
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import System.Runtime.Loader
import Xunit

/// Issue #7199: a predefined operator whose operands are constant emits one literal, as C# does
/// (ECMA-334 §12.23). ILLink reads only a constant `BindingFlags` argument. Before the fix,
/// `BindingFlags.Public | BindingFlags.Instance` emitted `ldc.i4.s 16; ldc.i4.4; or`, and ILLink
/// reported a false IL2070.
open class Issue7199ConstantOperatorFoldEmitTests {
    /// The issue repro: the `GetConstructors` argument is one `ldc.i4.s 20`, with no `or`.
    @Fact
    func BindingFlagsOr_AsCallArgument_EmitsOneConstant() {
        const Source = `package Fold7199

import System
import System.Diagnostics.CodeAnalysis
import System.Reflection

shared class Probe {
    func Inline(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicConstructors) t Type) int32 {
        return t.GetConstructors(BindingFlags.Public | BindingFlags.Instance).Length
    }
}
`
        let il = EmitLibraryAndGetMethodIl(Source, "Inline", nil)
        // ldarg.0; ldc.i4.s 20; callvirt <token>; ldlen; conv.i4; ret
        Assert.Equal(11, il.Length)
        Assert.Equal("021F146F", Convert.ToHexString(il, 0, 4))
        Assert.Equal("8E692A", Convert.ToHexString(il, 8, 3))
    }

    /// Each operator over enum and integral constants emits one literal of the result type and the
    /// enum storage type: `ldc.i4.s`, `ldc.i4`, or `ldc.i8`, then `ret`.
    @Theory
    @InlineData("BindingFlags", "BindingFlags.Public | BindingFlags.Instance", "1F142A")
    @InlineData("BindingFlags", "~BindingFlags.Public", "1FEF2A")
    @InlineData("BindingFlags", "BindingFlags.Public & BindingFlags.Instance", "162A")
    @InlineData("BindingFlags", "BindingFlags.Public ^ BindingFlags.NonPublic ^ BindingFlags.Public", "1F202A")
    @InlineData(
        "BindingFlags",
        "(BindingFlags.Public | BindingFlags.Instance | BindingFlags.Static) & ~BindingFlags.Instance ^ BindingFlags.NonPublic",
        "1F382A"
    )
    @InlineData("JsonTokenType", "JsonTokenType.StartObject | JsonTokenType.EndArray", "1B2A")
    @InlineData("JsonTokenType", "~JsonTokenType.StartObject", "20FE0000002A")
    @InlineData(
        "DllCharacteristics",
        "DllCharacteristics.NxCompatible | DllCharacteristics.TerminalServerAware",
        "20008100002A"
    )
    @InlineData("EventKeywords", "EventKeywords.AuditFailure | EventKeywords.Sqm", "2100000000000018002A")
    @InlineData("int32", "1 + 2 * 3", "1D2A")
    @InlineData("int32", "-(1 << 4)", "1FF02A")
    @InlineData("bool", "BindingFlags.Public < BindingFlags.NonPublic", "172A")
    @InlineData("bool", "!(1 == 2) && 3 > 2", "172A")
    @InlineData("uint8", "uint8(200) + uint8(100)", "1F2C2A")
    @InlineData("int64", "int64.MaxValue * 2", "21FEFFFFFFFFFFFFFF2A")
    @InlineData("int32", "int32(1.5) | 2", "192A")
    func ConstantOperator_EmitsOneLiteral(returnType string, expression string, expectedIl string) {
        let source = "package Fold7199\n\n" +
            "import System\nimport System.Diagnostics.Tracing\nimport System.Reflection\n" +
            "import System.Reflection.PortableExecutable\nimport System.Text.Json\n\n" +
            "shared class Probe {\n    func F() " +
            returnType +
            " {\n        return " +
            expression +
            "\n    }\n}\n"
        Assert.Equal(expectedIl, Convert.ToHexString(EmitLibraryAndGetMethodIl(source, "F", nil)))
    }

    /// The fold keeps the storage type of an enum whose underlying type is `uint64`, `int8`, or
    /// `uint8`. Only an imported enum can have one of these underlying types.
    @Theory
    @InlineData("Big", "Big.High | Big.Low", "2101000000000000802A")
    @InlineData("Big", "~Big.Low", "21FEFFFFFFFFFFFFFF2A")
    @InlineData("Small", "~Small.One", "1FFE2A")
    @InlineData("Small", "Small.Min ^ Small.One", "1F812A")
    @InlineData("Tiny", "Tiny.A | Tiny.B", "20810000002A")
    @InlineData("Tiny", "~Tiny.B", "1F7F2A")
    func ConstantOperator_OverImportedEnumStorageTypes_EmitsOneLiteral(
        returnType string,
        expression string,
        expectedIl string
    ) {
        using let fixture = CSharpFixture(EnumFixtureSource)
        let source = "package Fold7199\n\nimport Fold7199Enums\n\nshared class Probe {\n    func F() " +
            returnType +
            " {\n        return " +
            expression +
            "\n    }\n}\n"
        Assert.Equal(expectedIl, Convert.ToHexString(EmitLibraryAndGetMethodIl(source, "F", fixture.AssemblyPath)))
    }

    /// The folded value is the value that the same operator gives at run time for operands that are
    /// not constant. `@L` and `@R` are the operands of the template.
    @Theory
    @InlineData("BindingFlags.Public", "BindingFlags.Instance", "@L | @R")
    @InlineData("BindingFlags.Public", "BindingFlags.Instance", "~@L & @R")
    @InlineData("BindingFlags.Public", "BindingFlags.NonPublic", "@L ^ @R")
    @InlineData("BindingFlags.Public", "BindingFlags.NonPublic", "@L < @R")
    @InlineData("JsonTokenType.StartObject", "JsonTokenType.EndArray", "~@L | @R")
    @InlineData("DllCharacteristics.NxCompatible", "DllCharacteristics.TerminalServerAware", "~@L ^ @R")
    @InlineData("EventKeywords.AuditFailure", "EventKeywords.Sqm", "~@L | @R")
    @InlineData("int8(100)", "int8(100)", "@L + @R")
    @InlineData("uint8(1)", "uint8(2)", "@L - @R")
    @InlineData("uint16(1)", "uint16(2)", "~@L * @R")
    @InlineData("'a'", "'b'", "@L + @R")
    @InlineData("1", "33", "@L << @R")
    @InlineData("-16", "2", "@L >> @R")
    @InlineData("uint32(2147483648)", "3", "@L >> @R")
    @InlineData("int64.MaxValue", "2", "@L * @R")
    @InlineData("uint64(0)", "1", "~@L + uint64(@R)")
    @InlineData("int32.MinValue", "-1", "-@L * @R")
    @InlineData("-7", "2", "(@L / @R) * 10 + @L % @R")
    @InlineData("true", "false", "!@L || @R")
    func ConstantOperator_FoldedValue_MatchesRuntimeValue(left string, right string, template string) {
        let folded = template.Replace("@L", "(" + left + ")").Replace("@R", "(" + right + ")")
        let runtime = template.Replace("@L", "l").Replace("@R", "r")
        let source = "import System.Diagnostics.Tracing\nimport System.Reflection\n" +
            "import System.Reflection.PortableExecutable\nimport System.Text.Json\n" +
            "let l = " +
            left +
            "\nlet r = " +
            right +
            "\nlet folded = " +
            folded +
            "\nlet runtime = " +
            runtime +
            "\nfolded.ToString() + \"|\" + runtime.ToString()\n"
        let result = EmittedOracle.Evaluate(source)
        Assert.DoesNotContain(result.Diagnostics, (d Diagnostic) -> d.IsError)
        let parts = (result.ValueText ?? string.Empty).Split('|')
        Assert.Equal(2, parts.Length)
        Assert.Equal(parts[1], parts[0])
    }

    /// The fold keeps run-time failures. A checked overflow and a division by zero keep their
    /// operators, so they throw at run time as before.
    @Theory
    @InlineData("checked(int32.MaxValue + 1)", "20FFFFFF7F17D62A")
    @InlineData("1 / 0", "17165B2A")
    @InlineData("int32.MinValue / -1", "2000000080155B2A")
    func ConstantOperator_ThatFailsToEvaluate_KeepsItsOperator(expression string, expectedIl string) {
        let source = "package Fold7199\n\nshared class Probe {\n    func F() int32 {\n        return " +
            expression +
            "\n    }\n}\n"
        Assert.Equal(expectedIl, Convert.ToHexString(EmitLibraryAndGetMethodIl(source, "F", nil)))
    }

    /// The fold covers only operators over integral, `char`, `bool`, and enum values. A `bool` operator
    /// whose operands compare constant references keeps each operator and loads each `nil` constant.
    @Fact
    func ReferenceComparison_UnderBoolOperator_KeepsItsOperators() {
        const Source = `package Fold7199

class C {}

shared class Probe {
    func F() bool {
        const A C? = nil
        return A == nil && A == nil
    }
}
`
        Assert.Equal(
            "1414FE01253905000000261414FE012A",
            Convert.ToHexString(EmitLibraryAndGetMethodIl(Source, "F", nil))
        )
    }

    /// A `case` label folds too, so the switch compares with one constant.
    @Fact
    func BindingFlagsOr_InCaseLabel_EmitsOneConstant() {
        const Source = `package Fold7199

import System.Reflection

shared class Probe {
    func Pick(f BindingFlags) int32 {
        switch f {
            case BindingFlags.Public | BindingFlags.Instance {
                return 1
            }
            default {
                return 0
            }
        }
    }
}
`
        let il = Convert.ToHexString(EmitLibraryAndGetMethodIl(Source, "Pick", nil))
        Assert.StartsWith("020A061F14FE01", il)
    }

    /// Each constant context gives the same value for the same expression: a method body, a `const`
    /// local, a default parameter value, and an attribute argument.
    @Fact
    func BindingFlagsOr_InEachConstantContext_HasTheSameValue() {
        const Source = `package Fold7199

import System
import System.Diagnostics.CodeAnalysis
import System.Reflection

shared class Probe {
    func Body() BindingFlags {
        return BindingFlags.Public | BindingFlags.Instance
    }

    func ConstLocal() BindingFlags {
        const f = BindingFlags.Public | BindingFlags.Instance
        return f
    }

    func Default(f BindingFlags = BindingFlags.Public | BindingFlags.Instance) BindingFlags {
        return f
    }

    func Attribute(
        @DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicConstructors | DynamicallyAccessedMemberTypes.PublicMethods) t Type
    ) Type {
        return t
    }
}
`
        let image = EmitLibrary(Source, nil)
        Assert.Equal("1F142A", Convert.ToHexString(GetMethodIl(image, "Body")))
        Assert.Equal("1F142A", Convert.ToHexString(GetMethodIl(image, "ConstLocal")))
        let loadContext = AssemblyLoadContext("Issue7199Contexts", isCollectible: true)
        try {
            let probe = loadContext.LoadFromStream(MemoryStream(image)).GetType("Fold7199.Probe", throwOnError: true)!!
            let defaultParameter = probe.GetMethod("Default")!!.GetParameters()[0]
            // BindingFlags.Public (16) | BindingFlags.Instance (4)
            Assert.Equal(20, Convert.ToInt32(defaultParameter.RawDefaultValue))
            let attribute = probe
                .GetMethod("Attribute")!!
                .GetParameters()[0]
                .GetCustomAttribute[DynamicallyAccessedMembersAttribute]()
            Assert.Equal(
                DynamicallyAccessedMemberTypes.PublicConstructors | DynamicallyAccessedMemberTypes.PublicMethods,
                attribute.MemberTypes
            )
        } finally {
            loadContext.Unload()
        }
    }

    shared {
        private let EnumFixtureSource string = `namespace Fold7199Enums {
    [System.Flags] public enum Big : ulong { Low = 1, High = 0x8000000000000000 }
    public enum Small : sbyte { Min = -128, One = 1 }
    [System.Flags] public enum Tiny : byte { A = 1, B = 0x80 }
}
`

        private func EmitLibraryAndGetMethodIl(source string, methodName string, reference string?) []uint8 ->
        GetMethodIl(EmitLibrary(source, reference), methodName)

        private func EmitLibrary(source string, reference string?) []uint8 {
            using let peStream = MemoryStream()
            let tree = SyntaxTree.Parse(SourceText.From(source))
            using let resolver = if reference == nil {
                ReferenceResolver.Default()
            } else {
                ReferenceResolver.WithReferences([]string{reference})
            }
            let compilation = Compilation(resolver, tree){IsLibrary = true}
            let result = compilation.Emit(peStream)
            Assert.True(
                result.Success,
                "compilation should succeed: " +
                    string.Join("; ", result.Diagnostics.Select((d Diagnostic) -> d.Message))
            )
            return peStream.ToArray()
        }

        private func GetMethodIl(image []uint8, methodName string) []uint8 {
            using let pe = PEReader(MemoryStream(image))
            let md = pe.GetMetadataReader()
            for th in md.TypeDefinitions {
                for mh in md.GetTypeDefinition(th).GetMethods() {
                    let method = md.GetMethodDefinition(mh)
                    if md.GetString(method.Name) != methodName || method.RelativeVirtualAddress == 0 {
                        continue
                    }
                    return pe.GetMethodBody(method.RelativeVirtualAddress).GetILBytes() ?? Array.Empty[uint8]()
                }
            }
            Assert.Fail("method '" + methodName + "' not found in emitted assembly")
            return Array.Empty[uint8]()
        }
    }
}
