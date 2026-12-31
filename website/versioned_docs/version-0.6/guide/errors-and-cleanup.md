---
title: "Errors and cleanup"
sidebar_position: 7
draft: false
description: "Handle exceptions and release resources with try, using, and defer."
---

# Errors and cleanup

G# uses CLR exceptions, nullable values, `defer`, and `using` for error and lifetime management. This page focuses on the implemented language surface.

## Exceptions

Use `throw` to raise an exception and `try` with `catch` and/or `finally` to handle cleanup or recovery. A `try` statement must have at least one catch or finally semantically. `throw e` can also appear in value position, where it behaves as a bottom-typed expression that converts to the surrounding target type.

```gsharp title="samples/Exceptions.gs"
package GSharp.Example.Exceptions

import System

var trace = ""

try {
    trace = trace + "t"
} finally {
    trace = trace + "f"
}

Console.WriteLine(trace)

var caught = "before"
try {
    var n = Int32.Parse("not a number")
} catch (e Exception) {
    caught = "caught"
}

Console.WriteLine(caught)
```

A catch clause takes one of four forms: `catch (name Type)` binds the exception
to `name`, `catch (Type)` names the type it handles without binding anything,
`catch` alone is `catch (Exception)` with no binder, and any of them may carry a
`when` filter. Prefer specific exception types at library boundaries and reserve
broad catches for top-level reporting or cleanup.

```gsharp
// hide-start
import System.Net.Http
func process(request string) {}
func retryLater(request string) {}
let request = "GET /orders"
// hide-end
try {
    process(request)
} catch (e HttpRequestException) when e.StatusCode == System.Net.HttpStatusCode.TooManyRequests {
    retryLater(request)
} catch (OperationCanceledException) {
    // The type is all this handler needs; no local is bound.
    Console.WriteLine("cancelled")
} catch {
    Console.WriteLine("unexpected")
}
```

This excerpt assumes `process`, `request` and `retryLater` from the surrounding
program and imports `System` and `System.Net.Http`.

A `when` filter must be a `bool` expression, and it is emitted as a real CLR
filter region: it runs during the first pass — before any intervening `finally`
unwinds the stack — and when it is false the exception falls through to the next
clause exactly as it does in C#. A filter cannot `await` (`GS0572`) because there
is no suspension point in the first pass, and a clause that an earlier
*unfiltered* clause already covers can never run (`GS0573`).

This sequence shows a throw from inside a `try` that has a `finally`, caught by an outer clause with a `when` filter. The filter runs before the inner `finally`:

```mermaid
sequenceDiagram
    accTitle: Order of the filter, the inner finally block and the catch body
    participant Inner as inner try/finally
    participant Runtime as CLR runtime
    participant Filter as outer when filter
    participant Handler as outer catch body
    Inner->>Runtime: throw
    Note over Runtime: First pass: find a handler
    Runtime->>Filter: evaluate the condition
    alt filter is true
        Filter-->>Runtime: true
        Note over Runtime: Second pass: unwind the stack
        Runtime->>Inner: run finally
        Runtime->>Handler: run catch body
    else filter is false
        Filter-->>Runtime: false
        Note over Runtime: Try the next clause
    end
```

A pattern variable definitely assigned when the filter succeeds is visible
throughout the handler:

```gsharp
// hide-start
try {
    throw InvalidOperationException("outer", ArgumentException("bad", "count"))
}
// hide-end
catch (e InvalidOperationException)
    when e.InnerException is ArgumentException arg {
    Console.WriteLine(arg.ParamName)
}
```

```gsharp
func requireName(name string?) string {
    return name ?? throw ArgumentNullException("name")
}
```


## Rethrowing

Inside a `catch` handler, `rethrow` re-raises the exception being handled while
keeping its original throw site. Re-throwing the caught binder instead
(`throw e`) raises the same object but resets `StackTrace` to the line that
re-threw it, which loses the frames that actually failed.

```gsharp
// hide-start
import System.IO
func process(order string) {}
let order = "A-17"
// hide-end
try {
    process(order)
} catch (e IOException) {
    Console.WriteLine("retrying: " + e.Message)
    rethrow
}
```

`rethrow` is only valid lexically inside a `catch` body. Writing it anywhere
else is `GS0570`, and writing it in a `finally` nested inside that `catch` is
`GS0571` — by then the runtime has already left the handler. A `rethrow` inside
a nested `catch` re-raises that inner exception, not the outer one.

## Nullable absence is not an exception

Use nullable types and `nil` for expected absence. Use exceptions for failure paths that interrupt normal control flow. `??` is the null-coalescing operator, `?.` is null-conditional access, and `!!` asserts non-null.

```gsharp
// hide-start
class User {
    var Name string = ""
}
let user User? = nil
// hide-end
let display = user?.Name ?? "anonymous"
```

## Defer

`defer call` schedules a call to run when the current scope exits. The parser accepts an expression, but binding requires a call. Keep deferred calls short and side-effect focused, such as unlocking, closing, or logging.

```gsharp
// hide-next-line
let gate = System.Threading.Lock()
gate.Enter()
defer gate.Exit()
```

Here `gate` is a lock-like receiver supplied by the surrounding program; both operations are explicit calls.

## Using

`using` introduces a variable declaration whose value must be disposable. It is a resource-scope statement rather than an expression.

```gsharp
// hide-start
import System.IO
let path = Environment.ProcessPath!!
// hide-end
using let stream = File.OpenRead(path)
```

Use `using` when a value owns an unmanaged or disposable resource. Use `defer` when the cleanup operation is not itself represented by an `IDisposable` value.


## Finally and structured cleanup

`finally` always expresses exception-safe cleanup around a region. Prefer `using` for disposable resources, `defer` for small cleanup calls, and `finally` when cleanup depends on several statements or must coordinate with catch logic.
