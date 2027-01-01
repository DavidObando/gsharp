package GSharp.Compiler.Tests

import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.IO
import System.Linq
import Xunit

class Issue7274NestedPredicateLambdaTests {
    @Theory
    @InlineData("Array.Exists(values, PARAM -> BODY)")
    @InlineData("Array.FindAll(values, PARAM -> BODY).Length > 0")
    @InlineData("Array.FindIndex(values, PARAM -> BODY) >= 0")
    @InlineData("values.Count(PARAM -> BODY) > 0")
    func NestedImportedPredicatesBindEachBodyABoundedNumberOfTimes(pattern string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        const depth = 10
        var expression = "true"
        for var level = 0; level < depth; level++ {
            let parameter = "x$level"
            expression = pattern.Replace("PARAM", parameter).Replace("BODY", "$parameter == wanted && ($expression)")
        }
        let path = Path.Combine(fixture.Directory, "NestedPredicates.gs")
        var binds = 0
        LambdaBinder.LiteralBodyBound = (lambda LambdaExpressionSyntax) -> {
            if lambda.Location.FileName == path {
                binds++
            }
        }
        try {
            let program = fixture.Compile(
                "import System\nimport System.Linq\nlet values = []int32{1}\nlet wanted = 1\n" +
                    "Console.WriteLine($expression)\n",
                "NestedPredicates",
                true,
                fixture.ReferencePackArguments(true)
            )
            IlVerifier.Verify(program)
            Assert.Equal("True\n", fixture.Run(program))
        } finally {
            LambdaBinder.LiteralBodyBound = nil
        }
        Assert.InRange(binds, depth, depth * 4)
    }

    @Fact
    func ImportedPredicateKeepsCapturedMutationAndNestedLiteralState() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let program = fixture.Compile(`import System
import System.Linq
import System.Threading.Tasks
var total = 0
let values = []int32{1, 2}
func Apply[T, R](value T, callback Func[T, R]) R -> callback(value)
let found = Array.Exists(values, x -> {
    total += x
    return values.Count(y -> {
        let expected = Apply(x, z -> z + y)
        let wait Func[Task[int32]] = async () -> await Task.FromResult(expected)
        return int32.TryParse("4", out var parsed) && wait().Result == parsed
    }) > 0
})
Console.WriteLine(found)
Console.WriteLine(total)
`, "PredicateState", true, fixture.ReferencePackArguments(true))
        IlVerifier.Verify(program)
        Assert.Equal("True\n3\n", fixture.Run(program))
    }

    @Fact
    func ErrorInsideImportedPredicateIsReportedOnce() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let (exit, output) = fixture.TryCompile(`import System
import System.Linq
let values = []int32{1}
Console.WriteLine(Array.Exists(values, x -> values.Count(y -> missingName == x + y) > 0))
`, "PredicateError", true, fixture.ReferencePackArguments(true))
        Assert.NotEqual(0, exit)
        Assert.Single(
            output
                .Split('\n')
                .Where(
                    (line string) -> line.Contains("error GS0125:", StringComparison.Ordinal) &&
                        line.Contains("missingName", StringComparison.Ordinal)
                )
        )
    }
}
