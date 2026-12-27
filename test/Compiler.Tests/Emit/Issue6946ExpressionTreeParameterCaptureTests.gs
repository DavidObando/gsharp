package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import System
import System.IO
import System.Linq
import System.Text
import Xunit

class Issue6946ExpressionTreeParameterCaptureTests {
    @Theory
    @InlineData(`let result = q.Select((l) -> l.Select((a) -> l.Count))`, "(a) -> l.Count")
    @InlineData(`let result = q.Select((l) -> l.Select((a) -> l.Select((n) -> Type.GetType(n))))`, "(a) -> l.Select")
    @InlineData(`let result = q.Select((l) -> l.Select((a) -> [1]int32{0}.Select((n) -> l.Count)))`, "(a) -> [1]")
    @InlineData(`let result = q.Select((l) -> q.Select((a) -> l.Count))`, "(a) -> l.Count")
    @InlineData(
        `let tree Expression[Func[List[string], IEnumerable[int32]]] = (l) -> l.Select((a) -> l.Count)`,
        "(a) -> l.Count"
    )
    func NestedLambdaCannotCaptureTreeParameter(statement string, offending string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let references = ReferenceClosure.RefPackAssemblies().Select((path string) -> "/r:" + path).ToArray()
        let (code, output) = fixture.TryCompile(`import System
import System.Collections.Generic
import System.Linq
import System.Linq.Expressions

func F(q IQueryable[List[string]]) {
` + statement + "\n}\n", "TreeParameterCapture", false, references)
        let column = statement.IndexOf(offending, StringComparison.Ordinal) + 1
        Assert.NotEqual(0, code)
        Assert.Matches("\\.gs\\(7,$column,7,\\d+\\): error GS0473: .*expression-tree parameter 'l'", output)
        Assert.DoesNotContain("GS9998", output)
    }

    @Fact
    func AssignedTreeAndQueryablePreserveHostCaptures() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let references = ReferenceClosure.RefPackAssemblies().Select((path string) -> "/r:" + path).ToArray()
        let program = fixture.Compile(`import System
import System.Linq
import System.Linq.Expressions

class Calls {
    shared {
        public func Apply(value int32, selector Func[int32, int32]) int32 -> selector(value)
    }
}

func Main() {
    let offset = 10
    var factor = 2
    let tree Expression[Func[int32, int32]] = (row) -> Calls.Apply(row, (value) -> Calls.Apply(value, (n) -> offset + factor * n + value))
    let run = tree.Compile()
    Console.WriteLine(run(1))
    factor = 3
    Console.WriteLine(run(1))
    let rows = [3]int32{ 1, 2, 3 }
    for row in rows.AsQueryable().Select(tree) {
        Console.WriteLine(row)
    }
}
`, "HostCaptures", true, references)
        let csharp = fixture.CompileCSharpExecutable(`using System;
using System.Linq;
using System.Linq.Expressions;
int offset = 10, factor = 2;
Expression<Func<int, int>> tree = row => Calls.Apply(row, value => Calls.Apply(value, n => offset + factor * n + value));
var run = tree.Compile();
Console.WriteLine(run(1));
factor = 3;
Console.WriteLine(run(1));
foreach (var row in new[] {1, 2, 3}.AsQueryable().Select(tree))
    Console.WriteLine(row);
static class Calls {
    public static int Apply(int value, Func<int, int> selector) => selector(value);
}
`, "HostCapturesCSharp")
        File.Copy(
            Path.ChangeExtension(program, ".runtimeconfig.json"),
            Path.ChangeExtension(csharp, ".runtimeconfig.json")
        )
        let expected = Encoding.UTF8.GetBytes("13\n14\n14\n18\n22\n".ReplaceLineEndings(Environment.NewLine))
        Assert.Equal(expected, fixture.RunBytes(csharp))
        Assert.Equal(expected, fixture.RunBytes(program))
    }
}
