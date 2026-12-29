// <copyright file="Adr0177CatchClauseParityTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import MetadataReference = Microsoft.CodeAnalysis.MetadataReference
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

    /// C# CS0155: the type of a clause must be an exception. Before GS0706,
    /// each of these rows compiled without a diagnostic. The program around the
    /// clause has no other mistake, so GS0706 at the type is its only
    /// diagnostic.
    @Theory
    @InlineData("(e int32)", "int32")
    @InlineData("(int32)", "int32")
    @InlineData("(e int32?)", "int32?")
    @InlineData("(e string)", "string")
    @InlineData("(object)", "object")
    @InlineData("(e Plain)", "Plain")
    @InlineData("(Named)", "Named")
    @InlineData("(e Point)", "Point")
    @InlineData("(e StringBuilder)", "StringBuilder")
    @InlineData("(IDisposable)", "IDisposable")
    @InlineData("(e TAny)", "TAny")
    @InlineData("(TDisposable)", "TDisposable")
    @InlineData("(e TFree)", "TFree")
    @InlineData("(e int32) when true", "int32")
    @InlineData("(Plain) when DateTime.Now.Year > 0", "Plain")
    func ClauseTypeThatIsNoException_ReportsOnlyGs0706AtTheType(clause string, type string) {
        let source = ClauseProgram(clause)
        let diagnostic = Assert.Single(Compile(source))
        Assert.Equal("GS0706", diagnostic.Id)
        Assert.Equal(source.IndexOf(type, source.IndexOf("} catch ")), diagnostic.Location.Span.Start)
        Assert.Equal(type.Length, diagnostic.Location.Span.Length)
    }

    /// The types that stay valid: `Exception`, imported exceptions, a class
    /// that derives from `Exception` in several steps, its nullable form, and
    /// a type parameter, also a nullable one, whose class constraint or
    /// dependent bound is one of them. C# and the CLR accept the type
    /// parameter, and G# accepted it before GS0706 too.
    @Theory
    @InlineData("(e Exception)")
    @InlineData("(IOException)")
    @InlineData("(e Deep)")
    @InlineData("(e Fault?)")
    @InlineData("(e Middle) when e.Message == \"m\"")
    @InlineData("(e T)")
    @InlineData("(e T?)")
    @InlineData("(TDeep)")
    @InlineData("(e TBound) when true")
    func ClauseTypeThatIsAnException_IsAccepted(clause string) {
        Assert.Empty(Compile(ClauseProgram(clause)))
    }

    /// A clause type that does not bind keeps its one error, at the part of
    /// the type that `text` names, and gets no GS0706 beside it.
    @Theory
    @InlineData("(e Missing) when true", "GS0113", "Missing")
    @InlineData("(e Missing[int32])", "GS0113", "Missing")
    @InlineData("(System.Missing)", "GS0113", "System.Missing")
    @InlineData("(e Missing?)", "GS0113", "Missing")
    @InlineData("(e []Missing)", "GS0113", "Missing")
    @InlineData("(e Exception[int32])", "GS0149", "Exception")
    func ClauseTypeThatDoesNotBind_ReportsOnlyItsOwnError(clause string, id string, text string) {
        let source = ClauseProgram(clause)
        let diagnostic = Assert.Single(Compile(source))
        Assert.Equal(id, diagnostic.Id)
        Assert.Equal(source.IndexOf(text, source.IndexOf("} catch ")), diagnostic.Location.Span.Start)
    }

    /// A type parameter whose constraint has an error keeps that one error at
    /// the constraint: GS0113 when the constraint does not bind, GS0153 when
    /// it binds to a type that cannot be a constraint, GS0581 when it closes a
    /// cycle. A clause of it, or of a
    /// parameter bound to it, gets no GS0706 beside it, because its bound is
    /// unknown and the constraint already has its error.
    @Theory
    @InlineData("[T Missing]", "(T)", "GS0113", "Missing")
    @InlineData("[T Missing]", "(e T) when true", "GS0113", "Missing")
    @InlineData("[T Missing, U T]", "(U)", "GS0113", "Missing")
    @InlineData("[T Point]", "(T)", "GS0153", "Point")
    @InlineData("[T int32]", "(e T)", "GS0153", "int32")
    @InlineData("[TA TB, TB TA]", "(TA)", "GS0581", "TB")
    @InlineData("[TA TB, TB TA]", "(TB)", "GS0581", "TB")
    func ClauseOfATypeParameterWhoseConstraintHasAnError_ReportsOnlyThatError(
        typeParameters string,
        clause string,
        id string,
        constraint string,
    ) {
        let source = ClauseProgram(clause, typeParameters)
        let diagnostic = Assert.Single(Compile(source))
        Assert.Equal(id, diagnostic.Id)
        // The search starts at the function: `Point` and `int32` also occur in the declarations before it.
        Assert.Equal(source.IndexOf(constraint, source.IndexOf("func Run")), diagnostic.Location.Span.Start)
    }

    /// A type parameter of an override has the bound of the overridden one, as
    /// in C#: directly, over several overrides, through a dependent bound in
    /// each order, from the type argument of a generic base class, and beside a
    /// constraint that the override states itself. The derived class may come
    /// first in the file.
    @Theory
    @InlineData("open class Base { open func Run[T Exception](action Action) { } }", "Base", "[T]")
    @InlineData("open class Base { open func Run[T Exception](action Action) { } }", "Base", "[T Exception]")
    @InlineData("open class Base { open func Run[T Exception](action Action) { } }", "Base", "[T IDisposable]")
    @InlineData(
        "open class Root { open func Run[T Exception](action Action) { } }\nopen class Base : Root { open override func Run[T](action Action) { } }",
        "Base",
        "[T]"
    )
    @InlineData("open class Base { open func Run[T U, U Exception](action Action) { } }", "Base", "[T, U]")
    @InlineData("open class Base { open func Run[U Exception, T U](action Action) { } }", "Base", "[U, T]")
    @InlineData("open class Base { open func Run[T U, U Exception](action Action) { } }", "Base", "[T, U T]")
    @InlineData("open class Base { open func Run[T Exception, U](action Action) { } }", "Base", "[T U, U]")
    @InlineData("open class Base[E] { open func Run[T E](action Action) { } }", "Base[Exception]", "[T]")
    @InlineData("open class Base[E Exception] { open func Run[T E](action Action) { } }", "Base[Exception]", "[T]")
    @InlineData(
        "open class Root[E] { open func Run[T E](action Action) { } }\nopen class Base[F] : Root[F] { }",
        "Base[Exception]",
        "[T]"
    )
    @InlineData(
        "open class Outer[E] { open class Base { open func Run[T E](action Action) { } } }",
        "Outer[Exception].Base",
        "[T]"
    )
    @InlineData(
        "open class Outer[E] { open class Base[F] { open func Run[T E, U F](action Action) { } } }",
        "Outer[Exception].Base[Plain]",
        "[T, U]"
    )
    @InlineData(
        "open class Outer[E] { open class A { } open class Base : Outer[string].A { open func Run[T E](action Action) { } } }",
        "Outer[Exception].Base",
        "[T]"
    )
    @InlineData(
        "open class Outer[E] { open class A { open func Run[T E](action Action) { } } open class Base : Outer[Exception].A { } }",
        "Outer[string].Base",
        "[T]"
    )
    @InlineData(
        "open class Outer[E] { open class A { open func Run[T E](action Action) { } } open class Base : A { } }",
        "Outer[Exception].Base",
        "[T]"
    )
    @InlineData(
        "open class Outer[X, Y] { open class A { open func Run[T X](action Action) { } } open class Base : Outer[Y, X].A { } }",
        "Outer[string, Exception].Base",
        "[T]"
    )
    func ClauseOfAnOverride_HasTheBoundOfTheOverriddenMethod(
        declarations string,
        baseClass string,
        typeParameters string,
    ) {
        let derived = DerivedClass(baseClass, "override func Run" + typeParameters)
        Assert.Empty(Compile(OverrideHead + declarations + "\n" + derived))
        Assert.Empty(Compile(OverrideHead + derived + declarations + "\n"))
    }

    /// Without a bound that is an exception there is nothing to inherit: the
    /// overridden method has none, or one of another type, also after the type
    /// argument of the base class replaces it, and in a cycle of bounds that
    /// neither list has alone. A type parameter of an interface implementation
    /// states its own constraint, as in C# (CS0425).
    @Theory
    @InlineData("open class Base { open func Run[T](action Action) { } }", "Base", "override func Run[T]")
    @InlineData("open class Base { open func Run[T IDisposable](action Action) { } }", "Base", "override func Run[T]")
    @InlineData("open class Base { open func Run[T Plain](action Action) { } }", "Base", "override func Run[T]")
    @InlineData("open class Base { open func Run[T U, U](action Action) { } }", "Base", "override func Run[T, U T]")
    @InlineData(
        "open class Base { open func Run[T, U Exception](action Action) { } }",
        "Base",
        "override func Run[T, U]"
    )
    @InlineData("open class Base[E] { open func Run[T E](action Action) { } }", "Base[Plain]", "override func Run[T]")
    @InlineData("interface Base { func Run[T Exception](action Action); }", "Base", "func Run[T]")
    @InlineData(
        "open class Outer[E] { open class A { open func Run[T E](action Action) { } } open class Base : Outer[Plain].A { } }",
        "Outer[Exception].Base",
        "override func Run[T]"
    )
    @InlineData(
        "open class Outer[E] { open class A[Z] { open func Run[T Z](action Action) { } } open class B[Z] : A[Z] { } open class Base : B[E] { } }",
        "Outer[Plain].Base",
        "override func Run[T]"
    )
    func ClauseOfAnImplementationWithoutAnExceptionBound_ReportsOnlyGs0706(
        declaration string,
        baseType string,
        header string,
    ) {
        let source = OverrideHead + declaration + "\n" + DerivedClass(baseType, header)
        let diagnostic = Assert.Single(Compile(source))
        Assert.Equal("GS0706", diagnostic.Id)
        Assert.Equal(source.IndexOf("(T) {") + 1, diagnostic.Location.Span.Start)
    }

    /// The derived class is nested in the generic class that also encloses its
    /// base with another argument. The bound is `E` of the derived class, which
    /// has no bound, and not the `Exception` that replaces `E` in the base.
    @Fact
    func ClauseOfAnOverrideNestedInTheClassOfItsBase_KeepsItsOwnTypeParameter() {
        let source = OverrideHead + `open class Outer[E] {
    open class A[Z] { open func Run[T Z](action Action) { } }
    open class B[Z] : A[Z] { }
    ` + DerivedClass("Outer[Exception].B[E]", "override func Run[T]") + "}\n"
        Assert.Equal("GS0706", Assert.Single(Compile(source)).Id)
    }

    /// The interface implementation is accepted with the constraint.
    @Fact
    func ClauseOfAnInterfaceImplementationWithTheConstraint_IsAccepted() {
        const declaration = "interface Base { func Run[T Exception](action Action); }\n"
        Assert.Empty(Compile(OverrideHead + declaration + DerivedClass("Base", "func Run[T Exception]")))
    }

    /// A constraint of the overridden method that has an error leaves the bound
    /// of the override unknown too, so the clause gets no GS0706 beside it.
    @Theory
    @InlineData("Missing", "GS0113")
    @InlineData("int32", "GS0153")
    func ClauseOfAnOverrideWhoseBaseConstraintHasAnError_ReportsOnlyThatError(constraint string, id string) {
        let declaration = "open class Base { open func Run[T " + constraint + "](action Action) { } }\n"
        let source = OverrideHead + declaration + DerivedClass("Base", "override func Run[T]")
        let diagnostic = Assert.Single(Compile(source))
        Assert.Equal(id, diagnostic.Id)
        Assert.Equal(source.IndexOf(constraint), diagnostic.Location.Span.Start)
    }

    /// An override of a C# method has the bound of that method: a class, a
    /// dependent bound, and the type argument of a generic base class.
    @Theory
    @InlineData("Direct", "[T]", true)
    @InlineData("Dependent", "[T, U]", true)
    @InlineData("Generic[Exception]", "[T]", true)
    @InlineData("Generic[Uri]", "[T]", false)
    @InlineData("Free", "[T]", false)
    func ClauseOfAnOverrideOfAnImportedMethod_HasTheBoundOfThatMethod(
        baseClass string,
        typeParameters string,
        accepted bool,
    ) {
        using let library = CSharpFixture(`using System;
namespace Bases {
    public class Direct { public virtual void Run<T>(Action action) where T : Exception { } }
    public class Dependent { public virtual void Run<T, U>(Action action) where T : U where U : Exception { } }
    public class Generic<E> { public virtual void Run<T>(Action action) where T : E { } }
    public class Free { public virtual void Run<T>(Action action) { } }
}`)
        using let references = ReferenceResolver.WithReferences([]string{library.AssemblyPath})
        let source = OverrideHead + "import Bases\n" + DerivedClass(baseClass, "override func Run" + typeParameters)
        let diagnostics = Compilation(references, SyntaxTree.Parse(SourceText.From(source))).GetDiagnostics()
        if accepted {
            Assert.Empty(diagnostics)
        } else {
            Assert.Equal("GS0706", Assert.Single(diagnostics).Id)
        }
    }

    /// The constraint of the overridden C# method is a class of an assembly
    /// that the compilation does not get, or a class whose base class has its
    /// own base class there, so the bound is unknown. The override
    /// compiles, with the clause and without one. It does not throw a value of
    /// the type parameter, because no call enforces the bound.
    @Theory
    @InlineData("override func Run[T](action Action) { try { action() } catch (T) { Console.WriteLine(1) } }", "")
    @InlineData("override func Run[T](action Action) { action() }", "")
    @InlineData("override func Run[T](action Action) { throw default(T) }", "GS0155")
    @InlineData("override func Far[T](action Action) { try { action() } catch (T) { Console.WriteLine(1) } }", "")
    @InlineData("override func Far[T](action Action) { throw default(T) }", "GS0155")
    func OverrideOfAnImportedMethodWhoseConstraintAssemblyIsMissing_OnlyCatches(method string, expected string) {
        using let library = CSharpFixture("namespace Faults { public class Fault : System.Exception { } }")
        let faults = MetadataReference.CreateFromFile(library.AssemblyPath)
        using let middle = CSharpFixture(
            "namespace Middles { public class Middle : Faults.Fault { } public class Deep : Middle { } }",
            []MetadataReference{faults}
        )
        using let host = CSharpFixture(
            "namespace Hosts { public class Host { public virtual void Run<T>(System.Action action) where T : Faults.Fault { } " +
                "public virtual void Far<T>(System.Action action) where T : Middles.Deep { } } }",
            []MetadataReference{faults, MetadataReference.CreateFromFile(middle.AssemblyPath)}
        )
        using let references = ReferenceResolver.WithReferences([]string{host.AssemblyPath, middle.AssemblyPath})
        let source = OverrideHead + "import Hosts\nclass Derived : Host { " + method + " }\n"
        Assert.Equal(expected, DiagnosticIds(references, source))
    }

    /// The metadata of a G# override does not repeat a constraint that its
    /// source leaves out. An override of it in another assembly has the bound
    /// of the method that introduced the slot, also through a type argument.
    @Theory
    @InlineData("Plain", true)
    @InlineData("Generic[Exception]", true)
    @InlineData("Generic[Uri]", false)
    func ClauseOfAnOverrideOfAnImportedOverride_HasTheBoundOfTheFirstMethod(baseClass string, accepted bool) {
        const source = `package Bases
import System
open class Root { open func Run[T Exception](action Action) { } }
open class Plain : Root { open override func Run[T](action Action) { } }
open class GenericRoot[E] { open func Run[T E](action Action) { } }
open class Generic[E] : GenericRoot[E] { open override func Run[T](action Action) { } }
`
        let folder = Directory.CreateTempSubdirectory("gsharp-catch-")
        try {
            let path = Path.Combine(folder.FullName, "Bases.dll")
            EmitLibrary(source, path)
            using let references = ReferenceResolver.WithReferences([]string{path})
            let derived = OverrideHead +
                "import Bases\n" +
                DerivedClass(baseClass, "override func Run[T]").Replace("class Plain { }\n", "")
            let diagnostics = Compilation(references, SyntaxTree.Parse(SourceText.From(derived))).GetDiagnostics()
            if accepted {
                Assert.Empty(diagnostics)
            } else {
                Assert.Equal("GS0706", Assert.Single(diagnostics).Id)
            }
        } finally {
            folder.Delete(recursive: true)
        }
    }

    /// An override that matches no method that it can override has its error,
    /// and no bound to inherit, so the clause gets no GS0706 beside it.
    @Theory
    @InlineData("open class Base { }", "Base", "GS0183")
    @InlineData("open class Base { func Run[T Exception](action Action) { } }", "Base", "GS0184")
    @InlineData("open class Base { open func Run[T Exception](action Action, n int32) { } }", "Base", "GS0185")
    func ClauseOfAnOverrideWithoutAMethodToOverride_ReportsOnlyTheErrorOfTheOverride(
        declaration string,
        baseClass string,
        id string,
    ) {
        let source = OverrideHead + declaration + "\n" + DerivedClass(baseClass, "override func Run[T]")
        Assert.Equal(id, Assert.Single(Compile(source)).Id)
    }

    /// The clause of an override that states no constraint catches by the type
    /// argument at run time.
    @Fact
    func ClauseOfAnOverride_CatchesByTheTypeArgument() {
        const source = `
package P
import System
import System.IO

open class Base {
    open func Run[T Exception](action Action) string {
        return "base"
    }
}
class Derived : Base {
    override func Run[T](action Action) string {
        try {
            action()
        } catch (T) {
            return "caught"
        }
        return "none"
    }
}

let runner Base = Derived()
Console.WriteLine(runner.Run[IOException](() -> { throw FileNotFoundException("f") }))
try {
    Console.WriteLine(runner.Run[IOException](() -> { throw FormatException("g") }))
} catch (e FormatException) {
    Console.WriteLine("passed ${e.Message}")
}
`
        Assert.Equal("caught\npassed g", CompileLoadRun(source, "L146-Override").Trim().ReplaceLineEndings("\n"))
    }

    /// The base class of `Middle` is in an assembly that the compilation does
    /// not get. Whether `Middle` is an exception is unknown then, so the clause
    /// is accepted, as an incomplete reference set is only a warning. `Plain`,
    /// whose bases are all known, is still rejected.
    @Fact
    func TypeWhoseBaseAssemblyIsMissing_IsAccepted() {
        using let library = CSharpFixture("namespace Faults { public class Fault : System.Exception { } }")
        using let middle = CSharpFixture(
            "namespace Middles { public class Middle : Faults.Fault { } public class Plain { } }",
            []MetadataReference{MetadataReference.CreateFromFile(library.AssemblyPath)}
        )
        using let references = ReferenceResolver.WithReferences([]string{middle.AssemblyPath})
        const source = `package P
import Middles
import System

func Run(action Action) {
    try {
        action()
    } catch (Middle) {
        Console.WriteLine("middle")
    } catch (Plain) {
        Console.WriteLine("plain")
    }
}
`
        let diagnostic = Assert.Single(
            Compilation(references, SyntaxTree.Parse(SourceText.From(source))).GetDiagnostics()
        )
        Assert.Equal("GS0706", diagnostic.Id)
        Assert.Equal(source.IndexOf("Plain"), diagnostic.Location.Span.Start)
    }

    /// `bytestring` without the runtime assembly that defines it binds to the
    /// error type, not to nil as an unknown name does. The clause keeps the
    /// one error GS0627, and gets no GS0706 for the error type.
    @Theory
    @InlineData("(bytestring)")
    @InlineData("(e bytestring?)")
    func ClauseOfATypeWhoseRuntimeIsMissing_ReportsOnlyThatError(clause string) {
        using let references = ReferenceResolver.WithReferences(
            []string{typeof(object).Assembly.Location, typeof(Console).Assembly.Location}
        )
        let source = ClauseProgram(clause, "")
        let diagnostic = Assert.Single(
            Compilation(references, SyntaxTree.Parse(SourceText.From(source))).GetDiagnostics()
        )
        Assert.Equal("GS0627", diagnostic.Id)
        Assert.Equal(source.IndexOf("bytestring"), diagnostic.Location.Span.Start)
    }

    /// Overload resolution binds the body of the lambda twice, and the second
    /// GS0627 is dropped as a repeated error. The clause gets no GS0706 then.
    @Fact
    func ClauseWithAnErrorInABodyThatIsBoundTwice_ReportsOnlyThatError() {
        using let references = ReferenceResolver.WithReferences(
            []string{typeof(object).Assembly.Location, typeof(Console).Assembly.Location}
        )
        const source = `package P
import System

func Take(f Func[Object]) { }
func Take(f Func[int32], n int32) { }
func Main() {
    Take(() -> {
        try {
            Console.WriteLine(1)
        } catch (e bytestring?) {
            Console.WriteLine(2)
        }
        return 5
    })
}
`
        let diagnostic = Assert.Single(
            Compilation(references, SyntaxTree.Parse(SourceText.From(source))).GetDiagnostics()
        )
        Assert.Equal("GS0627", diagnostic.Id)
    }

    /// Only a missing base class leaves open whether a type is an exception. An
    /// interface or a type argument of a base class in an assembly that the
    /// compilation does not get does not make one of a class or a struct, neither
    /// for `throw` nor for a clause.
    @Theory
    @InlineData("Middle", "")
    @InlineData("Marked", "GS0155 GS0706")
    @InlineData("Value", "GS0155 GS0706")
    @InlineData("Entries", "GS0155 GS0706")
    @InlineData("MarkedFault", "")
    @InlineData("Deep", "")
    @InlineData("Detailed", "")
    func TypeWithAMissingReference_IsAnExceptionByItsBaseOnly(name string, expected string) {
        using let library = CSharpFixture(
            "namespace Faults { public interface IMark { } public class Fault : System.Exception { } }"
        )
        using let middle = CSharpFixture(
            "namespace Middles { public class Middle : Faults.Fault { } public class Marked : Faults.IMark { } " +
                "public struct Value : Faults.IMark { } public class MarkedFault : System.Exception, Faults.IMark { } " +
                "public class Deep : Middle { } public class Entries : Listed { } " +
                "public class Listed : System.Collections.Generic.List<Faults.Fault> { } " +
                "public class DetailFault<T> : System.Exception { } " +
                "public class Detailed : DetailFault<Faults.Fault> { } }",
            []MetadataReference{MetadataReference.CreateFromFile(library.AssemblyPath)}
        )
        using let references = ReferenceResolver.WithReferences([]string{middle.AssemblyPath})
        let source = "package P\nimport Middles\nimport System\n" +
            "func Run(error ${name}) { try { throw error } catch (${name}) { Console.WriteLine(1) } }\n"
        Assert.Equal(expected, DiagnosticIds(references, source))
    }

    /// A clause with GS0706 already has its error, so it covers no later
    /// clause: `string` derives from `object`, and without this rule the
    /// second clause also got GS0573.
    @Fact
    func RejectedClause_CoversNoLaterClause() {
        const source = `
package P
import System

try {
    Console.WriteLine("x")
} catch (object) {
    Console.WriteLine("o")
} catch (string) {
    Console.WriteLine("s")
}
`
        let diagnostics = Compile(source)
        Assert.Equal(2, diagnostics.Length)
        Assert.All(diagnostics, (d Diagnostic) -> Assert.Equal("GS0706", d.Id))
        Assert.Equal(6, diagnostics[0].Location.StartLine)
        Assert.Equal(8, diagnostics[1].Location.StartLine)
    }

    /// A clause of the program's own exception class, with a base in several
    /// steps, catches a derived exception at run time, and so does a clause of
    /// a type parameter that such a class bounds. The generic clause binds no
    /// variable: a member of `Exception` is not found on such a `T` (GS0158),
    /// which is a separate defect.
    @Fact
    func ClauseOfAnOwnExceptionClass_CatchesADerivedException() {
        const source = `
package P
import System

open class Fault : Exception {
    init(message string) : base(message) { }
}
open class Middle : Fault {
    init(message string) : base(message) { }
}
class Deep : Middle {
    init(message string) : base(message) { }
}

func Catch[T Fault](action Action) string {
    try {
        action()
    } catch (T) {
        return "generic"
    }
    return "none"
}

try {
    throw Deep("deep")
} catch (e InvalidOperationException) {
    Console.WriteLine("wrong")
} catch (e Fault) {
    Console.WriteLine("caught ${e.Message}")
}
Console.WriteLine(Catch[Middle](() -> { throw Deep("d") }))
`
        Assert.Equal(
            "caught deep\ngeneric",
            CompileLoadRun(source, "L146-OwnException").Trim().ReplaceLineEndings("\n")
        )
    }

    shared {
        private const OverrideHead = "package P\nimport System\n"

        // DiagnosticIds returns the sorted IDs of all diagnostics of `source`.
        private func DiagnosticIds(references ReferenceResolver, source string) string {
            let diagnostics = Compilation(references, SyntaxTree.Parse(SourceText.From(source))).GetDiagnostics()
            return string.Join(" ", diagnostics.Select((diagnostic Diagnostic) -> diagnostic.Id).Order())
        }

        // DerivedClass returns a class with one method, whose only catch clause is `catch (T)`.
        private func DerivedClass(baseType string, header string) string -> "class Plain { }\nclass Derived : " +
            baseType +
            " {\n    " +
            header +
            `(action Action) {
        try {
            action()
        } catch (T) {
            Console.WriteLine("caught")
        }
    }
}
`

        // ClauseProgram returns a program whose only catch clause is `catch <clause>`,
        // in a function with the type parameters `typeParameters`. Every other name
        // in it, and in the default list, resolves, so each diagnostic of the default
        // program belongs to the clause.
        private func ClauseProgram(
            clause string,
            typeParameters string = "[T Exception, TDeep Deep, TBound T, TAny, TFree TAny, TDisposable IDisposable]",
        ) string {
            const head = `package P
import System
import System.IO
import System.Text

class Plain { }
interface Named {
    func Name() string;
}
struct Point(X int32)
open class Fault : Exception {
    init(message string) : base(message) { }
}
open class Middle : Fault {
    init(message string) : base(message) { }
}
class Deep : Middle {
    init(message string) : base(message) { }
}

func Run`
            const body = `(action Action) {
    try {
        action()
    } catch `
            const tail = ` {
        Console.WriteLine("caught")
    }
}
`
            return head + typeParameters + body + clause + tail
        }

        private func EmitLibrary(source string, path string) {
            let library = Compilation(SyntaxTree.Parse(SourceText.From(source))){IsLibrary = true}
            using let stream = File.Create(path)
            let result = library.Emit(
                stream,
                pdbStream: nil,
                refStream: nil,
                assemblyName: Path.GetFileNameWithoutExtension(path)
            )
            Assert.Empty(result.Diagnostics)
        }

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
                "compilation should succeed: " +
                    string.Join("; ", result.Diagnostics.Select((d Diagnostic) -> d.Message))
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
