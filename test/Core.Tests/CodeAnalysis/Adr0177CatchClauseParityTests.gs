// <copyright file="Adr0177CatchClauseParityTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import System
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Runtime.Loader
import Xunit

/// ADR-0177 / issue #3897 (family 1): `catch` clause parity with C#. A
/// clause may name a type without binding a variable, may omit both, and may
/// carry a `when` filter that the emitter lowers to a real CLR filter
/// region — so matching order, first-pass filter timing, fall-through on a
/// false filter, and stack-trace preservation are the runtime's behaviour and
/// not something the compiler reproduces by hand.
open class Adr0177CatchClauseParityTests {
    /// ADR-0177 §A, the bug that motivated the ADR: before this change
    /// `catch (InvalidOperationException)` parsed as a clause binding a
    /// variable *named* `InvalidOperationException` of the implicit
    /// exception type, so it caught everything. The witness of discrimination
    /// is the type thrown: it is unrelated to the type named, so the pre-change
    /// compiler printed `caught` and this test failed.
    @Fact
    func TypeOnlyCatch_CatchesOnlyThatType() {
        const source = `
package P
import System

func run() string {
    try {
        throw FormatException("boom")
    } catch (InvalidOperationException) {
        return "caught"
    }
}

try {
    Console.WriteLine(run())
} catch (e Exception) {
    Console.WriteLine("escaped:" + e.GetType().Name)
}
`
        Assert.Equal("escaped:FormatException", CompileLoadRun(source, "Adr0177-TypeOnly").Trim())
    }

    /// ADR-0177 §A: a bare `catch` is `catch (Exception)` with no
    /// binder — it handles anything and needs no synthetic name (#3897).
    @Fact
    func BareCatch_HandlesAnythingWithoutABinder() {
        const source = `
package P
import System

try {
    throw FormatException("boom")
} catch {
    Console.WriteLine("bare")
}
`
        Assert.Equal("bare", CompileLoadRun(source, "Adr0177-Bare").Trim())
    }

    /// ADR-0177 §C, verification item 2: a false filter declines, and the
    /// exception falls through to the next clause — the same clause type, so
    /// only the filter can be what distinguishes them. Pre-ADR-0177 cs2gs had
    /// to merge such siblings by hand precisely because this did not work
    /// (issues #1724, #2235).
    @Fact
    func FalseFilter_FallsThroughToTheNextSibling() {
        const source = `
package P
import System

try {
    throw FormatException("boom")
} catch (e FormatException) when e.Message == "other" {
    Console.WriteLine("first")
} catch (e FormatException) when e.Message == "boom" {
    Console.WriteLine("second")
} catch (e FormatException) {
    Console.WriteLine("third")
}
`
        Assert.Equal("second", CompileLoadRun(source, "Adr0177-FallThrough").Trim())
    }

    /// ADR-0177 §C, verification item 3 — the property that a hand-lowered
    /// filter can never have. A CLR filter runs in the <em>first pass</em>,
    /// before any intervening `finally` unwinds; a filter evaluated at the
    /// top of the handler necessarily runs after it. The log order is the
    /// witness: `filter` must precede `finally`.
    @Fact
    func Filter_RunsInTheFirstPassBeforeAnInterveningFinally() {
        const source = `
package P
import System

func note(text string) bool {
    Console.Write(text + ";")
    return true
}

try {
    try {
        throw FormatException("boom")
    } finally {
        note("finally")
    }
} catch (e FormatException) when note("filter") {
    Console.Write("handler")
}
`
        Assert.Equal("filter;finally;handler", CompileLoadRun(source, "Adr0177-FirstPass").Trim())
    }

    /// ADR-0177 §E follow-up: the handler runs only after its filter returned
    /// true, so a pattern variable definitely assigned on that path is visible
    /// throughout the handler. Before this change the body reported GS0532 for
    /// `arg`, which is the witness of discrimination.
    @Fact
    func FilterPatternBinding_IsVisibleInTheHandler() {
        const source = `
package P
import System

try {
    throw InvalidOperationException("outer", ArgumentException("inner", "value"))
} catch (e InvalidOperationException) when e.InnerException is ArgumentException arg {
    Console.WriteLine(arg.ParamName)
}
`
        Assert.Equal("value", CompileLoadRun(source, "Adr0177-FilterBinding").Trim())
    }

    /// The scope follows definite assignment, not mere syntax containment: a
    /// variable assigned only when the filter is false is unavailable in the
    /// handler, which is reached on the true path.
    @Fact
    func FilterPatternBinding_AssignedOnlyWhenFalse_IsNotVisible() {
        const source = `
package P
import System

try {
    throw InvalidOperationException("outer", ArgumentException("inner"))
} catch (e InvalidOperationException) when !(e.InnerException is ArgumentException arg) {
    Console.WriteLine(arg.Message)
}
`
        Assert.Contains(Compile(source), (d Diagnostic) -> d.Id == "GS0532")
    }

    /// ADR-0177 §C, verification item 4: an exception thrown out of a filter is
    /// swallowed by the runtime and the filter is treated as false — it neither
    /// propagates nor handles the original. The next sibling therefore runs.
    @Fact
    func ThrowingFilter_DeclinesWithoutPropagating() {
        const source = `
package P
import System

func boom() bool {
    throw InvalidOperationException("filter blew up")
}

try {
    throw FormatException("original")
} catch (e FormatException) when boom() {
    Console.WriteLine("first")
} catch (e Exception) {
    Console.WriteLine("second:" + e.Message)
}
`
        Assert.Equal("second:original", CompileLoadRun(source, "Adr0177-ThrowingFilter").Trim())
    }

    /// ADR-0177 §C, verification item 5: when every clause declines, the
    /// exception keeps travelling with its original throw site. The witness is
    /// the frame name in the stack trace — a `throw e`-style relowering
    /// would show the rethrow site instead.
    @Fact
    func DeclinedException_KeepsItsOriginalThrowSite() {
        const source = `
package P
import System

// Recursive so the JIT cannot inline the frame this test is about.
func thrower(depth int32) {
    if depth > 0 {
        thrower(depth - 1)
    }

    throw FormatException("boom")
}

func middle() {
    try {
        thrower(1)
    } catch (e InvalidOperationException) {
        Console.WriteLine("wrong")
    } catch (e FormatException) when false {
        Console.WriteLine("wrong")
    }
}

try {
    middle()
} catch (e Exception) {
    Console.WriteLine(e.StackTrace!!.Contains("thrower"))
}
`
        Assert.Equal("True", CompileLoadRun(source, "Adr0177-StackTrace").Trim())
    }

    /// ADR-0177 §C, verification item 6: filters survive async lowering. The
    /// handler awaits (so the clause is rewritten onto the state machine's
    /// trampoline), and a pattern variable introduced by the filter remains
    /// available after that suspension.
    @Fact
    func FilteredClause_SurvivesAsyncLowering() {
        const source = `
package P
import System
import System.Threading.Tasks

async func run() Task[string] {
    try {
        throw InvalidOperationException("outer", ArgumentException("inner"))
    } catch (e InvalidOperationException) when e.InnerException is ArgumentException arg {
        await Task.Yield()
        return arg.Message
    }
}

Console.WriteLine(run().GetAwaiter().GetResult())
`
        Assert.Equal("inner", CompileLoadRun(source, "Adr0177-Async").Trim())
    }

    /// ADR-0177 §C: a `rethrow` inside a filtered clause's handler behaves
    /// per ADR-0176 — the exception continues outward with its identity intact
    /// after the filter accepted it.
    @Fact
    func RethrowFromAFilteredHandler_PropagatesTheSameException() {
        const source = `
package P
import System

func inner() {
    try {
        throw FormatException("boom")
    } catch (e FormatException) when e.Message == "boom" {
        Console.Write("filtered;")
        rethrow
    }
}

try {
    inner()
} catch (e FormatException) {
    Console.Write("outer:" + e.Message)
}
`
        Assert.Equal("filtered;outer:boom", CompileLoadRun(source, "Adr0177-Rethrow").Trim())
    }

    /// ADR-0177 §D: GS0572. A filter runs in the first pass, on the throwing
    /// thread, before unwinding — there is no suspension point available, so
    /// `await` in one is rejected rather than mis-lowered.
    @Fact
    func AwaitInsideAFilter_ReportsGs0572() {
        const source = `
package P
import System
import System.Threading.Tasks

async func run() Task {
    try {
        throw FormatException("boom")
    } catch (e FormatException) when await Task.FromResult(true) {
        Console.WriteLine("x")
    }
}

run().GetAwaiter().GetResult()
`
        Assert.Contains(Compile(source), (d Diagnostic) -> d.Id == "GS0572")
    }

    /// ADR-0177 §D: GS0573. A clause after an unfiltered clause that already
    /// catches the same type can never run. The negative half is the witness:
    /// the identical shape with a `when` on the earlier clause is
    /// perfectly reachable and must NOT be reported.
    @Fact
    func ClauseShadowedByAnUnfilteredPredecessor_ReportsGs0573() {
        const shadowed = `
package P
import System

try {
    throw FormatException("boom")
} catch (e Exception) {
    Console.WriteLine("a")
} catch (e FormatException) {
    Console.WriteLine("b")
}
`
        Assert.Contains(Compile(shadowed), (d Diagnostic) -> d.Id == "GS0573")
        const reachable = `
package P
import System

try {
    throw FormatException("boom")
} catch (e Exception) when e.Message == "other" {
    Console.WriteLine("a")
} catch (e FormatException) {
    Console.WriteLine("b")
}
`
        Assert.DoesNotContain(Compile(reachable), (d Diagnostic) -> d.Id == "GS0573")
    }

    /// ADR-0177 §D / ADR-0176: a filter is not a handler, so `rethrow` in
    /// one has no exception in flight to resume and is rejected with GS0570.
    @Fact
    func RethrowInsideAFilter_ReportsGs0570() {
        const source = `
package P
import System

func check() bool {
    rethrow
}

try {
    throw FormatException("boom")
} catch (e FormatException) when check() {
    Console.WriteLine("x")
}
`
        Assert.Contains(Compile(source), (d Diagnostic) -> d.Id == "GS0570")
    }

    /// ADR-0177 §B: a filter must be a `bool`. Anything else is a type
    /// error, not an implicit truthiness conversion.
    @Fact
    func NonBooleanFilter_IsATypeError() {
        const source = `
package P
import System

try {
    throw FormatException("boom")
} catch (e FormatException) when e.Message {
    Console.WriteLine("x")
}
`
        Assert.NotEmpty(Compile(source))
    }

    /// Issue #5380: a local (`using let` or `let`/`var`), parameter, or catch
    /// variable captured by a lambda and also referenced in a `catch (...) when`
    /// filter must be rewritten to its boxed cell inside the filter expression.
    @Fact
    func CapturedVariableInExceptionFilter_BoxesFilterAndHandlerReads() {
        const source = `
package P
import System

class Resource : IDisposable {
    public var Id int32 = 17
    public var HasExited bool = true
    public func Dispose() { }
}

func run(allowCatch bool) string {
    using let process = Resource{}
    let readId = () -> process.Id
    let flipAllow = () -> allowCatch
    try {
        throw InvalidOperationException("stopped")
    } catch (ex InvalidOperationException) when process.HasExited && flipAllow() && ex.Message == "stopped" {
        let describe = () -> ex.Message + ":" + readId().ToString()
        return describe()
    }
    return "unhandled"
}

Console.WriteLine(run(true))
`
        Assert.Equal("stopped:17", CompileLoadRun(source, "Adr0177-CapturedFilter5380").Trim())
    }

    shared {
        private func Compile(source string) ImmutableArray[Diagnostic] {
            let tree = SyntaxTree.Parse(SourceText.From(source))
            let compilation = Compilation(tree)
            return compilation.Emit(MemoryStream()).Diagnostics
        }

        private func CompileLoadRun(source string, contextName string) string {
            let tree = SyntaxTree.Parse(SourceText.From(source))
            Assert.Empty(tree.Diagnostics)
            using let peStream = MemoryStream()
            let compilation = Compilation(tree)
            let result = compilation.Emit(peStream)
            Assert.True(
                result.Success,
                "compilation should succeed: " + string.Join(
                    "; ",
                    result.Diagnostics.Select((d Diagnostic) -> d.Message)
                )
            )
            peStream.Position = 0
            let loadContext = AssemblyLoadContext(contextName, isCollectible: true)
            try {
                let asm = loadContext.LoadFromStream(peStream)
                let programType Type? = asm.GetTypes().FirstOrDefault((t Type) -> t.Name == "<Program>")
                Assert.NotNull(programType)
                let entry MethodInfo? = programType!!.GetMethod(
                    "<Main>$$",
                    BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic
                )
                Assert.NotNull(entry)
                let stdout = Console.Out
                let captured = StringWriter()
                Console.SetOut(captured)
                try {
                    entry!!.Invoke(
                        nil,
                        if entry!!.GetParameters().Length == 0 {
                            default([]?object?)
                        } else {
                            []object? {Array.Empty[string]()}
                        }
                    )
                } finally {
                    Console.SetOut(stdout)
                }
                return captured.ToString()
            } finally {
                loadContext.Unload()
            }
        }
    }
}
