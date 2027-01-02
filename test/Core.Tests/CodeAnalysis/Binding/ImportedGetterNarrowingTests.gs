// <copyright file="ImportedGetterNarrowingTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.Tests
import GSharp.Tests
import Microsoft.CodeAnalysis.CSharp
import Xunit

/// Checks that a nil check narrows an imported get-only property only when its getter is generated.
/// A getter with code can return another value at the second read, also when its field is `initonly`.
class ImportedGetterNarrowingTests {
    @Theory
    @InlineData("GeneratedClass")
    @InlineData("GeneratedStruct")
    @InlineData("GeneratedReadOnlyStruct")
    @InlineData("GeneratedGeneric[string]")
    @InlineData("GeneratedGeneric[Dog]")
    func GeneratedGetter_Narrows(typeName string) {
        for check in NilChecks {
            let result = Evaluate(typeName, "if ${check} { return pet.Name.Length }")

            Assert.Empty(result.Diagnostics)
            Assert.Equal(3, result.Value)
        }
    }

    @Theory
    @InlineData("CodeInClass")
    @InlineData("CodeInStruct")
    @InlineData("CodeInReadOnlyStruct")
    func GetterWithCode_DoesNotNarrow(typeName string) {
        for check in NilChecks {
            let result = Evaluate(typeName, "if ${check} { return pet.Name.Length }")

            Assert.Equal("GS0158", Assert.Single(result.Diagnostics).Id)
        }
    }

    @Theory
    @InlineData("CodeInClass")
    @InlineData("CodeInStruct")
    @InlineData("CodeInReadOnlyStruct")
    func GetterWithCode_LocalCopyNarrows(typeName string) {
        let result = Evaluate(typeName, "let name = pet.Name\n    if name != nil { return name.Length }")

        Assert.Empty(result.Diagnostics)
        Assert.Equal(3, result.Value)
    }

    shared {
        /// The two forms that prove the name: a comparison, and a method with `[MemberNotNullWhen]`.
        private let NilChecks []string = []string{"pet.Name != nil", "pet.HasName()"}

        /// The getters with code return the name at the first read, and nil at the second one.
        private const Contract string = `#nullable enable
using System.Diagnostics.CodeAnalysis;
namespace PetLibrary;
public class GeneratedClass(string? name)
{
    public string? Name { get; } = name;
    [MemberNotNullWhen(true, nameof(Name))] public bool HasName() => Name != null;
}
public struct GeneratedStruct(string? name)
{
    public string? Name { get; } = name;
    [MemberNotNullWhen(true, nameof(Name))] public readonly bool HasName() => Name != null;
}
public readonly struct GeneratedReadOnlyStruct(string? name)
{
    public string? Name { get; } = name;
    [MemberNotNullWhen(true, nameof(Name))] public bool HasName() => Name != null;
}
public class GeneratedGeneric<T>(string? name)
{
    public string? Name { get; } = name;
    [MemberNotNullWhen(true, nameof(Name))] public bool HasName() => Name != null;
}
public class CodeInClass(string? name)
{
    private static int reads;
    public string? Name { get => reads++ % 2 == 0 ? field : null; } = name;
    [MemberNotNullWhen(true, nameof(Name))] public bool HasName() => true;
}
public struct CodeInStruct(string? name)
{
    private static int reads;
    public readonly string? Name { get => reads++ % 2 == 0 ? field : null; } = name;
    [MemberNotNullWhen(true, nameof(Name))] public readonly bool HasName() => true;
}
public readonly struct CodeInReadOnlyStruct(string? name)
{
    private static int reads;
    public string? Name { get => reads++ % 2 == 0 ? field : null; } = name;
    [MemberNotNullWhen(true, nameof(Name))] public bool HasName() => true;
}
`

        private func Evaluate(typeName string, body string) EmittedOracleResult {
            using let fixture = CSharpFixture(Contract, parseOptions: CSharpParseOptions(LanguageVersion.Preview))
            return EmittedOracle.Evaluate(
                "import PetLibrary\n\nclass Dog {\n}\n\nfunc Length(pet ${typeName}) int32 {\n    ${body}\n    return 0\n}\n\nLength(${typeName}(\"abc\"))\n",
                []string{fixture.AssemblyPath}
            )
        }
    }
}
