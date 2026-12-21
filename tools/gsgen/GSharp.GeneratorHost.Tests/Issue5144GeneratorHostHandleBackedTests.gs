// <copyright file="Issue5144GeneratorHostHandleBackedTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.GeneratorHost.Tests

import Cs2Gs.Translator.Loading
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.GeneratorHost
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Text.RegularExpressions
import Xunit

/// ADR-0209 PR 6b (#5144): verifies that `tools/gsgen/GSharp.GeneratorHost/` contains zero
/// `.ClrType`, `FromClrType`, or `System.Reflection` member queries, and that type spelling,
/// enum recognition, and copy-constructor detection work on handle-backed metadata symbols
/// whose `ClrType` is `nil`.
open class Issue5144GeneratorHostHandleBackedTests {
    private let ForbiddenPatterns []Regex = []Regex{
        Regex("\\.ClrType\\b"),
        Regex("\\bFromClrType\\b"),
        Regex("\\bClrTypeUtilities\\b"),
        Regex("\\bImportedTypeSymbol\\b"),
        Regex("\\bImportedFunctionSymbol\\b"),
        Regex("\\b(?:GetConstructors|GetMethods|GetProperties|GetFields|GetEvents|BindingFlags)\\b")
    }

    @Fact
    func GeneratorHostSource_ContainsZeroClrTypeOrReflectionMemberQueries() {
        let repoRoot = LocateRepoRoot()
        Assert.NotNull(repoRoot)
        let hostDir = Path.Combine(repoRoot!!, "tools", "gsgen", "GSharp.GeneratorHost")
        Assert.True(Directory.Exists(hostDir), "Expected GeneratorHost source directory at $hostDir")
        let files = Directory.GetFiles(hostDir, "*.gs", SearchOption.AllDirectories)
        Assert.NotEmpty(files)
        let violations = List[string]()
        for file in files {
            let relative = Path.GetRelativePath(repoRoot, file)
            let content = File.ReadAllText(file)
            for pattern in ForbiddenPatterns {
                for match in pattern.Matches(content) {
                    let line = content.Take(match.Index).Count((c char) -> c == '\n') + 1
                    violations.Add("$relative:$line matched ${pattern}: '${match.Value}'")
                }
            }
        }
        Assert.True(
            violations.Count == 0,
            "tools/gsgen/GSharp.GeneratorHost must not reference ClrType or reflection member APIs:\n" + string.Join(
                "\n",
                violations
            )
        )
    }

    @Fact
    func TypeSpellerAndSymbolQueries_HandleMetadataSymbolsWithNilClrType() {
        let fixtureBytes = CompileFixtureAssembly(`namespace Demo
{
    public enum Color { Red = 1, Blue = 2 }

    public class Widget { }

    public class Outer
    {
        public class Inner { }
    }

    public class GenericOuter<T>
    {
        public class GenericInner<U> { }
        public class PlainNested { }
    }

    public class CopyableBase
    {
        protected CopyableBase(CopyableBase original) { }
    }

    public class PlainBase
    {
        public PlainBase() { }
    }

    public class GenericCopyableBase<T>
    {
        protected GenericCopyableBase(GenericCopyableBase<T> original) { }
    }
}
`)
        let coreLibPath = typeof(object).Assembly.Location
        let set = ReferenceImageSet(
            ImmutableArray.Create(
                ReferenceImage(fixtureBytes, path: nil, isSearched: true),
                ReferenceImage(File.ReadAllBytes(coreLibPath), path: coreLibPath, isSearched: true)
            )
        )

        let intMeta = ResolveMetadataType(set, "System.Int32")
        let stringMeta = ResolveMetadataType(set, "System.String")
        let objectMeta = ResolveMetadataType(set, "System.Object")
        let listDefMeta = ResolveMetadataType(set, "System.Collections.Generic.List`1")
        let widgetMeta = ResolveMetadataType(set, "Demo.Widget")
        let nestedMeta = ResolveMetadataType(set, "Demo.Outer+Inner")
        let genericNestedInnerDef = ResolveMetadataType(set, "Demo.GenericOuter`1+GenericInner`1")
        let genericNestedPlainDef = ResolveMetadataType(set, "Demo.GenericOuter`1+PlainNested")
        let colorMeta = ResolveMetadataType(set, "Demo.Color")
        let copyableMeta = ResolveMetadataType(set, "Demo.CopyableBase")
        let plainMeta = ResolveMetadataType(set, "Demo.PlainBase")
        let genericCopyableDef = ResolveMetadataType(set, "Demo.GenericCopyableBase`1")

        let constructedList = ConstructedMetadataTypeSymbol(listDefMeta, ImmutableArray.Create[TypeSymbol](widgetMeta))
        Assert.Null(constructedList.ClrType)
        let widgetArray = set.GetArray(widgetMeta)
        Assert.Null(widgetArray.ClrType)
        let widgetRect2 = RectangularArrayTypeSymbol.Get(widgetMeta, 2)
        let widgetRect3 = RectangularArrayTypeSymbol.Get(widgetMeta, 3)
        let constructedNestedGeneric = ConstructedMetadataTypeSymbol(
            genericNestedInnerDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32, TypeSymbol.String)
        )
        let constructedNestedPlain = ConstructedMetadataTypeSymbol(
            genericNestedPlainDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32)
        )
        let constructedGenericCopyable = ConstructedMetadataTypeSymbol(
            genericCopyableDef,
            ImmutableArray.Create[TypeSymbol](TypeSymbol.String)
        )
        Assert.Null(constructedGenericCopyable.ClrType)

        let speller = GsToCSharpTypeSpeller()
        Assert.Equal("int", speller.Spell(intMeta))
        Assert.Equal("string", speller.Spell(stringMeta))
        Assert.Equal("global::Demo.Widget", speller.Spell(widgetMeta))
        Assert.Equal("global::Demo.Outer.Inner", speller.Spell(nestedMeta))
        Assert.Equal("global::System.Collections.Generic.List<global::Demo.Widget>", speller.Spell(constructedList))
        Assert.Equal("global::Demo.Widget[]", speller.Spell(widgetArray))
        Assert.Equal("global::Demo.Widget[,]", speller.Spell(widgetRect2))
        Assert.Equal("global::Demo.Widget[,,]", speller.Spell(widgetRect3))
        Assert.Equal("global::Demo.GenericOuter<int>.GenericInner<string>", speller.Spell(constructedNestedGeneric))
        Assert.Equal("global::Demo.GenericOuter<int>.PlainNested", speller.Spell(constructedNestedPlain))
        Assert.Equal("global::Demo.Widget?", speller.Spell(NullableTypeSymbol.Get(widgetMeta)))
        Assert.Empty(speller.Fallbacks)

        // Enum recognition on ClrType == nil MetadataTypeSymbol.
        Assert.True(ImportedSymbolQueries.IsEnumType(colorMeta))
        Assert.False(ImportedSymbolQueries.IsEnumType(widgetMeta))

        // Copy-constructor detection on ClrType == nil MetadataTypeSymbol and ConstructedMetadataTypeSymbol.
        Assert.True(ImportedSymbolQueries.HasAccessibleCopyConstructor(copyableMeta))
        Assert.False(ImportedSymbolQueries.HasAccessibleCopyConstructor(plainMeta))
        Assert.True(ImportedSymbolQueries.HasAccessibleCopyConstructor(constructedGenericCopyable))
        Assert.False(ImportedSymbolQueries.HasAccessibleCopyConstructor(objectMeta))
    }

    private func ResolveMetadataType(set ReferenceImageSet, fullName string) MetadataTypeSymbol {
        let resolved = set.TryResolveName(fullName)
        Assert.NotNull(resolved)
        let symbol = set.GetTypeSymbol(resolved!!)
        Assert.NotNull(symbol)
        Assert.Null(symbol!!.ClrType)
        return symbol!!
    }

    private func CompileFixtureAssembly(csharpSource string) []uint8 {
        let compilation = CSharpCompilation.Create(
            "Issue5144Fixture",
            []SyntaxTree{CSharpSyntaxTree.ParseText(csharpSource)},
            CSharpProjectLoader.RuntimeReferences(),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        using let pe = MemoryStream()
        let result = compilation.Emit(pe)
        Assert.True(result.Success, string.Join(Environment.NewLine, result.Diagnostics))
        return pe.ToArray()
    }

    private func LocateRepoRoot() string? {
        var directory string? = AppContext.BaseDirectory
        while !string.IsNullOrEmpty(directory) {
            if File.Exists(Path.Combine(directory, "Directory.Build.props")) && Directory.Exists(
                Path.Combine(directory, "tools", "gsgen", "GSharp.GeneratorHost")
            ) {
                return directory
            }
            directory = Path.GetDirectoryName(directory)
        }
        return nil
    }
}
