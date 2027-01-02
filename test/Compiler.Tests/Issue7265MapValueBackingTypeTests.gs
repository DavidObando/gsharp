package GSharp.Compiler.Tests

import System
import Xunit

/// Issue #7265: an imported generic over a native map keeps its type arguments
/// when the map value is an array, a fixed array or a tuple.
class Issue7265MapValueBackingTypeTests {
    @Theory
    @InlineData("handles", "[]int32", "[]int32{4, 5}", "Int32[]", true)
    @InlineData("mlc", "[]int32", "[]int32{4, 5}", "Int32[]", true)
    // Control: host references were already correct.
    @InlineData("mlc", "[]int32", "[]int32{4, 5}", "Int32[]", false)
    @InlineData("handles", "[2]int32", "[2]int32{4, 5}", "Int32[]", true)
    @InlineData("handles", "(string, int32)", "(\"b\", 2)", "ValueTuple`2", true)
    func ExpressionTreeOverMapKeepsTheValueType(
        mode string,
        valueType string,
        value string,
        valueName string,
        explicitReferences bool
    ) {
        Check(`package P
import System
import System.Linq.Expressions

let m = map[string, ` + valueType + `]{"a": ` + value + `}
let count Expression[Func[map[string, ` + valueType + `], int32]] = (x) -> x.Count
Console.WriteLine(count.Compile()(m))
let read Expression[Func[map[string, ` + valueType + `], ` + valueType + `]] = (x) -> x["a"]
Console.WriteLine(read.Compile()(m).GetType().Name)
Console.WriteLine(count.Parameters[0].Type.GetGenericArguments()[1].Name)
let arrow Expression[(map[string, ` + valueType + `]) -> int32] = (x) -> x.Count
Console.WriteLine(arrow.Compile()(m))
`, "1\n" + valueName + "\n" + valueName + "\n1\n", explicitReferences, mode)
    }

    @Theory
    @InlineData("Func[map[string, []int32], int32]")
    @InlineData("KeyValuePair[map[string, []int32], int32]")
    @InlineData("(map[string, []int32]) -> int32")
    @InlineData("chan[[]int32]")
    func NestedImportedGenericKeepsTheTypeArgument(elementType string) {
        Check(`package P
import System
import System.Collections.Generic

let inner = List[` + elementType + `]()
let outer = List[List[` + elementType + `]]()
outer.Add(inner)
let boxed object = outer
Console.WriteLine((boxed as List[List[` + elementType + `]]) != nil)
Console.WriteLine(outer[0].Count)
`, "True\n0\n", true, "handles")
    }

    shared {
        private func Check(source string, expected string, explicitReferences bool, mode string) {
            let previous = Environment.GetEnvironmentVariable("GSHARP_METADATA_MODEL")
            try {
                Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", mode)
                CompileAndRun(source, expected, explicitReferences)
            } finally {
                Environment.SetEnvironmentVariable("GSHARP_METADATA_MODEL", previous)
            }
        }

        private func CompileAndRun(source string, expected string, explicitReferences bool) {
            using let fixture = NativeSliceLanguageTests.Fixture()
            let dll = fixture.Compile(
                source,
                "MapValueBacking",
                true,
                fixture.ReferencePackArguments(explicitReferences)
            )
            IlVerifier.Verify(dll)
            Assert.Equal(expected, fixture.Run(dll))
        }
    }
}
