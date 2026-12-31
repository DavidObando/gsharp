// <copyright file="Issue7200BindingFlagsIntrinsicTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Text
import Xunit

/// Issue #7200: ILLink derives the `this` requirement of a `System.Type` `BindingFlags` intrinsic from the flags
/// argument. The build-time IL2070 (ADR-0241) must use the same requirement.
open class Issue7200BindingFlagsIntrinsicTests {
    shared {
        private let AllPublic string = "DynamicallyAccessedMemberTypes.PublicConstructors | " +
            "DynamicallyAccessedMemberTypes.PublicMethods | DynamicallyAccessedMemberTypes.PublicFields | " +
            "DynamicallyAccessedMemberTypes.PublicNestedTypes | DynamicallyAccessedMemberTypes.PublicProperties | " +
            "DynamicallyAccessedMemberTypes.PublicEvents"

        // Each family is the receiver annotation, then the call with `{0}` for the flags argument.
        private let Families []string = []string{
            "DynamicallyAccessedMemberTypes.PublicConstructors;GetConstructors({0})",
            "DynamicallyAccessedMemberTypes.PublicMethods;GetMethods({0})",
            "DynamicallyAccessedMemberTypes.PublicFields;GetFields({0})",
            "DynamicallyAccessedMemberTypes.PublicProperties;GetProperties({0})",
            "DynamicallyAccessedMemberTypes.PublicEvents;GetEvents({0})",
            "DynamicallyAccessedMemberTypes.PublicNestedTypes;GetNestedTypes({0})",
            "${AllPublic};GetMembers({0})",
            "DynamicallyAccessedMemberTypes.PublicConstructors;GetConstructor({0}, []Type{typeof(int32)})",
            "DynamicallyAccessedMemberTypes.PublicMethods;GetMethod(\"M\", {0})",
            "DynamicallyAccessedMemberTypes.PublicFields;GetField(\"F\", {0})",
            "DynamicallyAccessedMemberTypes.PublicProperties;GetProperty(\"P\", {0})",
            "DynamicallyAccessedMemberTypes.PublicEvents;GetEvent(\"E\", {0})",
            "DynamicallyAccessedMemberTypes.PublicNestedTypes;GetNestedType(\"N\", {0})",
            "${AllPublic};GetMember(\"M\", {0})"
        }

        // Each flags operand, and whether ILLink and the build report IL2070 for it.
        private let FlagOperands []string = []string{
            "BindingFlags.Public;no",
            "BindingFlags.Public | BindingFlags.Instance;no",
            "BindingFlags.Public | BindingFlags.Static;no",
            "BindingFlags.NonPublic;yes",
            "flags;yes"
        }

        private let Header string = `import System
import System.Diagnostics.CodeAnalysis
import System.Reflection
`

        private func Il2070(source string, mode MetadataModelMode) ImmutableArray[Diagnostic] {
            using let _ = MetadataModel.Override(mode)
            let compilation = Compilation(SyntaxTree.Parse(source))
            compilation.EnableTrimAnalyzer = true
            let diagnostics = compilation.GetDiagnostics()
            Assert.DoesNotContain(diagnostics, (d Diagnostic) -> d.IsError)
            return diagnostics.Where((d Diagnostic) -> d.Id == "IL2070").ToImmutableArray()
        }

        private func Lines(diagnostics ImmutableArray[Diagnostic]) []int32 -> diagnostics
            .Select((d Diagnostic) -> d.Location.GetLineRange().StartLine) // 0-based
            .OrderBy((line int32) -> line).ToArray()
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func EveryFamily_UsesTheRequirementOfTheFlags(mode MetadataModelMode) {
        let source = StringBuilder(Header)
        let expected = List[int32]()
        var line = 3
        for family in Families {
            let parts = family.Split(';')
            for operand in FlagOperands {
                let flags = operand.Split(';')
                let call = parts[1].Replace("{0}", flags[0])
                source.Append(
                    "func F${line}(@DynamicallyAccessedMembers(${parts[0]}) t Type, flags BindingFlags) " +
                        "{ let _ = t.${call} }\n"
                )
                if flags[1] == "yes" {
                    expected.Add(line)
                }
                line++
            }
        }
        let sites = Il2070(source.ToString(), mode)
        Assert.Equal(expected.ToArray(), Lines(sites))
        // ILLink names only the missing non-public member types.
        Assert.StartsWith(
            "'this' argument does not satisfy 'DynamicallyAccessedMemberTypes.NonPublicConstructors' in call to " +
                "'System.Type.GetConstructors(BindingFlags)'.",
            sites[0].Message
        )
        Assert.StartsWith(
            "'this' argument does not satisfy 'DynamicallyAccessedMemberTypes.NonPublicMethods' in call to " +
                "'System.Type.GetMethod(String, BindingFlags)'.",
            sites.Single((d Diagnostic) -> d.Message.Contains("of method 'Default.<Program>.F46(")).Message
        )
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func ConstantQuery_FindsFoldedAndUnfoldedConstants(mode MetadataModelMode) {
        let source = Header + `const Flags BindingFlags = BindingFlags.Public | BindingFlags.Instance
shared class Names { public const Visible BindingFlags = BindingFlags.Public | BindingFlags.Static }
func Global(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) t Type) { let _ = t.GetMethods(Flags) }
func Field(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) t Type) { let _ = t.GetMethods(Names.Visible) }
func Local(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) t Type) {
    const flags = BindingFlags.Public | BindingFlags.DeclaredOnly
    let _ = t.GetMethods(flags)
}
func Complement(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) t Type) { let _ = t.GetMethods(~BindingFlags.NonPublic & (BindingFlags.Public | BindingFlags.Instance)) }
func Xor(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) t Type) { let _ = t.GetMethods(BindingFlags.Public ^ BindingFlags.Instance) }
func NoVisibility(t Type) { let _ = t.GetMethods(BindingFlags.Instance | BindingFlags.Static) }
func Unsupported(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) t Type) { let _ = t.GetMethods(BindingFlags.Public | BindingFlags.IgnoreCase) }
func Returned() BindingFlags -> BindingFlags.Public
func FromCall(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) t Type) { let _ = t.GetMethods(Returned()) }
func FromLocal(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) t Type) {
    let flags = BindingFlags.NonPublic
    let _ = t.GetMethods(flags)
}
func Overload(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) t Type) { let _ = t.GetMethod("M", 1, BindingFlags.Public, nil, []Type{}, nil) }
`
        // Unsupported bits require both halves. ILLink can know a local and the result of a method that returns
        // a constant, so the build reports nothing for them (under-report, ADR-0241).
        Assert.Equal([]int32{14}, Lines(Il2070(source, mode)))
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc)
    @InlineData(MetadataModelMode.Handles)
    func GetConstructor_RequiresOnlyTheParameterlessConstructorForAnEmptyArray(mode MetadataModelMode) {
        let source = Header + `func Empty(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicParameterlessConstructor) t Type) { let _ = t.GetConstructor([]Type{}) }
func EmptyWithFlags(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicParameterlessConstructor) t Type) { let _ = t.GetConstructor(BindingFlags.Public | BindingFlags.Instance, []Type{}) }
func Types(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicParameterlessConstructor) t Type) { let _ = t.GetConstructor([]Type{typeof(int32)}) }
func FromParameter(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicParameterlessConstructor) t Type, types []Type) { let _ = t.GetConstructor(types) }
`
        let sites = Il2070(source, mode)
        Assert.Equal([]int32{5, 6}, Lines(sites))
        Assert.All(
            sites,
            (d Diagnostic) -> Assert.StartsWith(
                "'this' argument does not satisfy 'DynamicallyAccessedMemberTypes.PublicConstructors' in call to ",
                d.Message
            )
        )
    }
}
