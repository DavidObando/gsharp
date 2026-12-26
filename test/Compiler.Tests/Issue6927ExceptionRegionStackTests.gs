package GSharp.Compiler.Tests

import System.Text
import Xunit

open class Issue6927ExceptionRegionStackTests {
    @Fact
    func ExceptionRegionsAtFunctionAndLambdaTails_VerifyAndRun() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let assembly = fixture.Compile(`import System
import System.IO
import System.Threading.Tasks

delegate Compute[T any]() T;
func Run(action Action) { action() }
func Read(value Func[int32]) int32 -> value()
func ReadGeneric(value Compute[int32]) int32 -> value()
func Empty() { try { } catch { } }
suspend func Pause() { await Task.Delay(1) }

class ProtectedMembers {
    init() { try { } catch { } }

    prop Value int32 {
        get {
            try { return 7 } finally { }
        }
    }
}

func Capturing(captured string) {
    Run(() -> {
        try { throw Exception() }
        catch { Console.WriteLine(captured) }
        finally { Console.WriteLine("finally") }
    })
    Run(() -> { lock captured { } })
    Run(() -> if captured.Length > 0 { try { } catch { } })
    Run(() -> {
        if captured.Length > 0 {
            try { } catch { }
        } else {
            try { } finally { }
        }
    })
    Run(() -> {
        switch captured.Length {
        case 7 { try { } catch { } }
        default { try { } finally { } }
        }
    })
}

Run(() -> { try { } catch { } })
Empty()
Run(() -> Empty())
Console.WriteLine(Read(() -> 1))
Console.WriteLine(Read(() -> { try { return 2 } catch { return 3 } finally { } }))
Console.WriteLine(ReadGeneric(func() int32 {
    try {
        try { throw Exception() } catch { return 4 }
    } catch { return 5 }
}))
Capturing("capture")
Run(() -> {
    try {
        try { throw Exception("filter") }
        catch (e Exception) when e.Message == "filter" {
            Console.WriteLine(e.Message)
            rethrow
        }
    } catch (e Exception) {
        Console.WriteLine("rethrown: " + e.Message)
    }
})
Console.WriteLine(ProtectedMembers().Value)
Run(() -> { using let stream = MemoryStream() })
Run(() -> { defer Console.WriteLine("defer") })
let work () -> Task = async () -> {
    try { Pause() } finally { Console.WriteLine("async") }
}
work().GetAwaiter().GetResult()
let values = func() sequence[int32] {
    try { yield 6 } finally { Console.WriteLine("iterator") }
}
for value in values() {
    Console.WriteLine(value)
}
`, "exception-region-stack", true)
        IlVerifier.Verify(assembly)
        Assert.Equal(
            Encoding.UTF8.GetBytes(
                "1\n2\n4\ncapture\nfinally\nfilter\nrethrown: filter\n7\ndefer\nasync\n6\niterator\n".ReplaceLineEndings()
            ),
            fixture.RunBytes(assembly)
        )
    }
}
