package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis.Symbols
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.IO
import System.Linq
import System.Text
import Xunit

class Issue7119NullableArrayReferenceTests {
    @Theory
    @InlineData(MetadataModelMode.Mlc, false)
    @InlineData(MetadataModelMode.Mlc, true)
    @InlineData(MetadataModelMode.Handles, false)
    @InlineData(MetadataModelMode.Handles, true)
    func ImportedInferenceKeepsNullableArrayElementShapes(mode MetadataModelMode, explicitReferences bool) {
        using let metadata = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = Path.Combine(fixture.Directory, "NullableArrayInference.dll")
        let source = `#nullable enable
using System;
using System.Collections.Generic;
namespace NullableArrayInference {
    public struct ImportedValue { }
    public enum ImportedEnum { A }
    public static class Api {
        public static bool Select<T>(IEnumerable<T?> values) where T : struct => true;
        public static bool Select<T>(IEnumerable<T> values) => false;
        public static Type NullableElement<T>(IEnumerable<T?> values) where T : struct => typeof(T);
        public static Type NestedElement<T>(IEnumerable<IEnumerable<T>> values) => typeof(T);
        public static Type Item<T>(IEnumerable<T> values, T other) => typeof(T);
        public static TOut Map<T, TOut>(IEnumerable<T> values, Func<T, TOut> map) =>
            map(System.Linq.Enumerable.First(values));
    }
}
`
        let compilation = CSharpCompilation.Create(
            "NullableArrayInference",
            []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(source)},
            ReferenceClosure
                .RefPackAssemblies()
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path))),
            CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary)
        )
        let emitted = compilation.Emit(producer)
        Assert.True(emitted.Success, string.Join(Environment.NewLine, emitted.Diagnostics))
        let program = fixture.Compile(`import System
import System.Collections.Generic
import System.Linq
import NullableArrayInference
struct LocalValue { var Number int32 }
let dates = []DateTime?{nil}
let nested = [][]DateTime?{dates}
let pairs = [][]KeyValuePair[string, LocalValue]?{[]KeyValuePair[string, LocalValue]?{nil}}
let date = DateTime(2026, 1, 1)
Console.WriteLine(Api.Select(dates) && Api.Select([]Guid?{nil}) && Api.Select([]int32?{nil}))
Console.WriteLine(Api.Select([]ImportedValue?{nil}) && Api.Select([]ImportedEnum?{nil}))
Console.WriteLine(Api.NullableElement(dates) == typeof(DateTime))
Console.WriteLine(Api.NestedElement(nested) == typeof(DateTime?))
Console.WriteLine(Api.Item(nested, default) == typeof([]DateTime?))
Console.WriteLine(Api.Map(dates, x -> x == nil))
Console.WriteLine(pairs.Count())
Console.WriteLine(string.Join(",", []DateTime?{nil, date}) == "," + date.ToString())
Console.WriteLine(nested.LastOrDefault(x -> true) != nil)
`, "NullableArrayElementInference", true, fixture
            .ReferencePackArguments(explicitReferences)
            .Append("/r:" + producer)
            .ToArray())
        IlVerifier.Verify(program, []string{producer})
        Assert.Equal("True\nTrue\nTrue\nTrue\nTrue\nTrue\n1\nTrue\nTrue\n", fixture.Run(program))
    }

    @Theory
    @InlineData(MetadataModelMode.Mlc, false)
    @InlineData(MetadataModelMode.Mlc, true)
    @InlineData(MetadataModelMode.Handles, false)
    @InlineData(MetadataModelMode.Handles, true)
    func NullableArrayElementsBindThroughInterfacesAndBaseInitializers(
        mode MetadataModelMode,
        explicitReferences bool
    ) {
        using let metadata = MetadataModel.Override(mode)
        using let fixture = NativeSliceLanguageTests.Fixture()
        const source = `using System;
using System.Collections.Generic;
using System.Linq;
namespace VariadicReferenceInterop {
    public class BaseParams {
        public readonly int Count;
        public BaseParams(params int?[] values) { Count = values.Length; }
    }
    public class BaseSpan {
        public readonly int Count;
        public BaseSpan(ReadOnlySpan<int> values) { Count = values.Length; }
    }
    public static class Api {
        public static int Count<T>(IEnumerable<T> values) => values.Count();
    }
}`
        let producer = if explicitReferences {
            fixture.CompileCSharpAgainst(source, "VariadicReferenceInterop", ReferenceClosure.RefPackAssemblies())
        } else {
            fixture.CompileCSharp(source, "VariadicReferenceInterop")
        }
        let program = fixture.Compile(`import System
import System.Collections.Generic
import VariadicReferenceInterop
class Expanded : BaseParams { init() : base(7, nil) {} }
class Forward : BaseParams { init(values []int32?) : base(values) {} }
class Span : BaseSpan { init(values []int32) : base(values) {} }
struct S { var N int32 }
let dates = []DateTime?{nil, DateTime()}
let slices IEnumerable[[]DateTime?] = [][]DateTime?{dates}
let pairs IEnumerable[KeyValuePair[string, S]?] = []KeyValuePair[string, S]?{nil}
Console.WriteLine(slices != nil)
Console.WriteLine(pairs != nil)
Console.WriteLine(Api.Count[DateTime?](dates))
Console.WriteLine(Expanded().Count)
Console.WriteLine(Forward([]int32?{nil}).Count)
Console.WriteLine(Span([]int32{7}).Count)
`, "NullableArrayReferencePack", true, fixture
            .ReferencePackArguments(explicitReferences)
            .Append("/r:" + producer)
            .ToArray())
        IlVerifier.Verify(program, []string{producer})
        Assert.Equal(
            Encoding.UTF8.GetBytes("True\nTrue\n2\n2\n1\n1\n".ReplaceLineEndings(Environment.NewLine)),
            fixture.RunBytes(program)
        )
    }
}
