---
title: "G# for Go developers"
sidebar_position: 1
draft: false
description: "Bring your Go experience to G#: understand the familiar syntax and the .NET differences."
---

# G# for Go developers

G# brings Go-style ergonomics to the .NET runtime, alongside Kotlin- and Swift-style features. You will recognize packages, `func`, `defer`, `go`, channels, `select`, `for`, and slices, while the type system and runtime are intentionally CLR-shaped.

## At a glance: G# vs Go

<Tabs groupId="go-bridge-glance">
<TabItem value="gsharp" label="G#">

```gsharp title="Workers.gs"
package Acme.Workers

import System

func send(value int32, results chan[int32]) {
    results <- value
}

let results = chan[int32](2)

scope {
    go send(10, results)
    go send(32, results)
}

Console.WriteLine(<-results + <-results)
```

</TabItem>
<TabItem value="go" label="Go">

```go title="workers.go"
package main

import (
    "fmt"
    "sync"
)

func send(value int32, results chan int32) {
    results <- value
}

func main() {
    results := make(chan int32, 2)
    var wg sync.WaitGroup
    for _, v := range []int32{10, 32} {
        wg.Add(1)
        go func(n int32) {
            defer wg.Done()
            send(n, results)
        }(v)
    }
    wg.Wait()
    fmt.Println(<-results + <-results)
}
```

</TabItem>
</Tabs>

## Quick comparison

| Go construct | G# equivalent | Notes |
| --- | --- | --- |
| `package main` | `package MyApp.Cli` | Packages map to CLR namespaces rather than import paths. |
| `import "fmt"` | `import System` | Imports bind CLR namespaces, G# packages, and aliases. |
| `func main()` | top-level statements or `func Main()` | SDK projects synthesize an entry point from top-level statements. |
| `fmt.Println(x)` | `Console.WriteLine(x)` | Use .NET library types directly. |
| `var x int` | `var x int` (alias for `int32`) or `var x int32` | G#'s `int` is always an alias for 32-bit `int32` (unlike Go's 64-bit `int` on 64-bit platforms). Use `int64` for 64-bit integers or `nint` for native width. The alias resolves to `int32` at the binder, so diagnostics and IL print the width-bearing name. |
| `:=` | `let x = …` or `var x = …` | G# removed the Go-style `:=` short declaration; every binding site requires `let` (immutable) or `var` (mutable). For ranges, write `for i in lo ... hi` and `for v in xs`. |
| `[]T` | `slice[T]` / `readonly slice[T]` | Native value descriptors share storage on assignment/ranges. Retain `.Append(...)` results; growth may allocate. `.Clone()` copies elements. Readonly is shallow. `[]T` remains an exact CLR array (`T[]`), not a Go slice; `[]T?` has nullable elements and `[]?T` is a nullable array. |
| `[3]T` | `[3]T` | Fixed arrays carry the length in the type; the expression `[n]T` allocates a zero-initialized runtime-length `[]T`. |
| `map[K]V` | `map[K,V]` or `Dictionary[K, V]` | CLR generic syntax uses brackets. |
| `struct` | `struct`, `data struct`, `data class`, or `class` | G# also has CLR classes and structural data aggregates. |
| exported by `Name` | `Name` (public by default) | Capitalization does not affect visibility. A declaration without a modifier is `public`; `private`, `protected`, and `internal` restrict it. |
| goroutine `go f()` | `go f()` | Scoped `go` joins through `scope`. |
| channel `chan T` | `chan[T]` | A `chan[T]` **is** `System.Threading.Channels.Channel<T>`; `<-chan T` / `chan<- T` are `in chan[T]` / `out chan[T]`. |
| `make(chan T)` / `make(chan T, n)` | `chan[T]()` / `chan[T](n)` | `chan[T]()` is a rendezvous channel, exactly Go's unbuffered channel. |
| `close(ch)`, `len(ch)`, `cap(ch)` | `ch.Close()`, `ch.Length()`, `ch.Capacity` | Members, not built-ins; closing twice throws like Go's panic. |
| `v, ok := <-ch` | `let (v, ok) = <-ch` | `ok` is `false` once the channel is closed and drained. |
| `for v := range ch` | `for v in ch` (or `while let v = <-ch`) | Both loop until the channel is closed; a `nil` element of a `chan[T?]` is delivered, not mistaken for close. |
| `select` | `select` | Cases cover sends, receives, `default`, a `Task`, and cancellation. The ready arm is chosen uniformly at random, as in Go. |
| `case <-time.After(d)` | `case <-after(d)` | `after` and `tick` come from `Gsharp.Concurrency`, which is imported implicitly. |
| `case <-ctx.Done()` | `case cancelled` | The arm observes the enclosing `scope`'s context; without one the select unwinds on cancellation instead. |
| set a channel variable to `nil` to disable an arm | `case <-ch when enabled` | The guard is evaluated once when the select is entered; a false guard keeps the arm out entirely. |
| no equivalent | `case let v = await task` | A `Task` or `Task[T]` races the channels on the same waiter. |
| `len(xs)`, `append(xs, v)`, `delete(m, k)` | `xs.Length`, `xs = xs.Append(v)` for native slices, `m.Remove(k)` | The Go-style built-ins are retired (GS0566 names the member). |
| `defer cleanup()` | `defer cleanup()` | Defers run when the enclosing block exits, not when the function returns as in Go. A `defer` in a loop body runs at the end of each iteration. |
| `interface{}` | `object`, `interface`, `protocol`, or `adapt[I](x)` | Nominal CLR interfaces are declared with `interface`; native `protocol` provides structural, type-preserving capabilities; `adapt[I](x)` explicitly adapts a compatible value to a nominal CLR interface. |
| arbitrary byte `string` / `[]byte` views | `bytestring` (`b"..."`) and `u8"..."` (`readonly span[byte]`) | CLR `string` is UTF-16 text. Use `bytestring` for immutable arbitrary bytes with explicit UTF-8 boundaries, `u8"..."` for static UTF-8 `readonly span[byte]` views, and `span[T]` / `readonly span[T]` or `managed[T]` / `readonly managed[T]` for stack spans and heap-storable managed locations. |
| `//go:build` build tags | `@file:If(...)`, `@If(...)`, `@DefineSymbol`, `@UndefineSymbol`, `@defined("NAME")` | Lexically scoped compile-time symbols and semantic conditional inclusion controlled via `/define:` or MSBuild `<DefineConstants>`. |
| `error` returns | exceptions or result values | G# interoperates with .NET exceptions. |
| nil coalescing | `value ?? fallback` | The operator is `??`, not the old G# `?:` spelling. |
| generics `func F[T any]` | `func F[T](x T) T` | Type parameters use bracket syntax. `any` is optional, and `comparable`, `notnull`, `class`, `struct`, `unmanaged`, `init()`, and interface/base constraints are supported. Go type-set constraints such as `~int` or `int \| float64` are not. |
| automatic semicolons | none | G# has no semicolon insertion, and statements need no separator. A line that begins with a binary operator continues the previous expression; a `;` between statements is an error (GS0005). See [Semicolons and newlines](#semicolons-and-newlines). |

## Packages are CLR namespaces

In Go, the package clause and module path determine import identity. In G#, a file starts with `package`, and that package becomes the emitted CLR namespace:

```gsharp
package Inventory.Cli

import System

Console.WriteLine("inventory")
```

A single `.gsproj` can contain several packages and emit one assembly. That makes `internal` visibility assembly-scoped, just like C#.

## Numbers name their width

Go's `int` has architecture-dependent width. G# makes width explicit in source: `int8`, `int16`, `int32`, `int64`, `uint32`, `float32`, `float64`, and friends. That keeps CLR signatures stable and avoids surprises when calling .NET APIs. G#'s `int` is an alias for `int32` on every platform. Use `int64` for a 64-bit integer, or `nint` for a native-width integer like Go's `int`.

## Visibility is not capitalization

Go exports identifiers by capitalization. In G#, declarations are `public` by default; `private`, `protected`, and `internal` restrict access:

```gsharp
public class Customer {
    private var id string
    internal func DebugId() string { return id }
}
```

This matches CLR metadata and lets `PascalCase` or `camelCase` be stylistic choices rather than access control.

## Control flow is familiar, but switches do not fall through

G# keeps compact `if`, `for`, `for in`, `switch`, and `select` forms. Switch cases do not fall through implicitly. A direct trailing `fallthrough` in a non-final arm enters the next arm's body without testing its pattern; that destination must not declare pattern bindings or have a guard. See the [runnable fallthrough example](../tour/control-flow.md#explicit-fallthrough).

## Semicolons and newlines

Go's lexer inserts a semicolon at the end of most lines, so a newline usually ends a statement. G# inserts no semicolons. Most newlines are whitespace, and statements need no separator: a `;` between statements, or at the end of a line, is an error (GS0005).

| Situation | Go | G# |
| --- | --- | --- |
| A line begins with a binary operator | It starts a new statement, which is usually an error (`-3 (untyped int constant) is not used`). End the previous line with the operator instead. | It continues the previous expression: `let b = a` followed by a line `- 3` sets `b` to `a - 3`. A line that begins with `*` is the exception: it starts a pointer dereference. |
| `{` on its own line after `if`, `for`, or `func` | A syntax error, because Go ends the line with a `;`. The exceptions are a bare `for` and a `for` header that ends in `;`, where Go adds no `;`. | Allowed. |
| `return` followed by a newline | Returns no value. | The same: the value must start on the same line as `return`. |
| A label after `break` or `continue` | Must be on the same line. | The same. |
| A line begins with `(` | It starts a new expression and does not call the previous line; Go reports the unused value. | It does not call the previous line either, but G# accepts it: `let r = f` followed by a line `(3)` sets `r` to the function `f`. |
| Two statements on one line | Separate them with `;`: `a := 1; b := 2`. | Put each statement on its own line. A `;` is an error. |

### Semicolons G# keeps

As in Go, a semicolon separates the clauses of a `for` header and the initializer of an `if`:

```gsharp
for var i = 0; i < 3; i++ {
    Console.WriteLine(i)
}

if var n = Environment.ProcessorCount; n > 1 {
    Console.WriteLine(n)
}
```

G#'s `switch` has no initializer. Declare the value before the `switch` instead of writing Go's `switch x := f(); x { ... }`.

### Semicolons G# adds

In G#, a declaration without a body ends with `;`. This applies to an interface method, a `@DllImport` or `@LibraryImport` function, and a `delegate` declaration. Because a newline does not end a declaration, the `;` tells the parser where the declaration stops; without it, a `delegate` with no return type would read the next declaration as its return type.

```gsharp
interface Shape {
    func Area() float64;
}

delegate Handler(message string);
```

The Go equivalents end at the newline:

```go
type Shape interface {
	Area() float64
}

type Handler func(message string)
```

## Generics and CLR interop use bracket syntax

Generic type and method arguments use brackets:

```gsharp
import System.Collections.Generic

let names = List[string]()
names.Add("gopher")
```

G# can construct CLR types, call methods and properties, subscribe to events, convert functions to delegates on the emit path, and use extension methods.

## Exceptions are part of the platform

Go code normally returns `error`. G# can still model results explicitly, but imported .NET APIs throw exceptions. Use `try`, `catch`, `finally`, or `using` when you are working with APIs that follow .NET conventions.

## A complete example

The G# program is `samples/WebsiteGo.gs`, checked with the advertised SDK:

```gsharp title="counter.gs"
package Examples.Go

import System

public class Counter {
    private var hits int32

    public func Add(n int32) {
        hits += n
    }

    public func Hits() int32 {
        return hits
    }
}

func indexOf[T comparable](items []T, want T) int32 {
    for i in 0 ... items.Length {
        if items[i] == want {
            return i
        }
    }
    return -1
}

func report() {
    defer Console.WriteLine("report done")
    Console.WriteLine("report start")
}

let names = []string{"ada", "gopher", "grace"}
Console.WriteLine(indexOf(names, "gopher"))
Console.WriteLine(indexOf([]int32{3, 5, 8}, 9))

let counter = Counter()
for n in[]int32{1, 2, 3} {
    counter.Add(n)
}
Console.WriteLine(counter.Hits())

var big int64 = int32.MaxValue
big += 1
Console.WriteLine(big)
report()
```

<CodeOutput>

```text
1
-1
6
2147483648
report start
report done
```

</CodeOutput>

The corresponding Go program is checked in at `samples/GoBridge/main.go`, and `website/tests/verify-go.py` checks that it prints the same output:

```go title="main.go"
package main

import (
	"fmt"
	"math"
)

type Counter struct {
	hits int32
}

func (c *Counter) Add(n int32) {
	c.hits += n
}

func (c *Counter) Hits() int32 {
	return c.hits
}

func indexOf[T comparable](items []T, want T) int32 {
	for i, item := range items {
		if item == want {
			return int32(i)
		}
	}
	return -1
}

func report() {
	defer fmt.Println("report done")
	fmt.Println("report start")
}

func main() {
	names := []string{"ada", "gopher", "grace"}
	fmt.Println(indexOf(names, "gopher"))
	fmt.Println(indexOf([]int32{3, 5, 8}, 9))

	counter := &Counter{}
	for _, n := range []int32{1, 2, 3} {
		counter.Add(n)
	}
	fmt.Println(counter.Hits())

	var big int64 = math.MaxInt32
	big++
	fmt.Println(big)
	report()
}
```

The pair shows the usual translations: pointer-receiver methods become class methods, `for i, item := range items` becomes `for i in 0 ... items.Length`, and `math.MaxInt32` becomes `int32.MaxValue`.

## Where to go next

- [Getting started](../tutorials/getting-started.md)
- [Data and types](../tutorials/data-and-types.md)
- [Concurrency](../tutorials/concurrency.md)
- [CLR interop reference](../ref/clr-interop.md)
