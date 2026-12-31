package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis.Symbols
import System
import System.Linq
import System.Text
import Xunit

class Issue7119NullableArrayReferenceTests {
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
