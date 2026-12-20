---
title: "Concept quick reference"
description: "High-signal G# syntax cheatsheet, common idioms, buffer types, and C#/Go pitfalls."
---

# Concept quick reference

Use this page to write compiling G# quickly, then follow the links for full rules and runnable examples.

## Declarations, visibility, and imports

Every source file begins with an optional `package` declaration (which maps to a CLR namespace) and `import` directives. Visibility modifiers are `public` (default for top-level types and members), `internal`, `protected`, and `private`. Static members live inside a `shared { ... }` block.

```gsharp
package MyApp.Domain

import System
import System.Collections.Generic
import Env = System.Environment

public class Counter {
    private var total int32 = 0
    public let Name string

    public init(name string) {
        Name = name
    }

    public prop Total int32 -> total

    public func Add(delta int32 = 1) {
        total += delta
    }

    shared {
        public func Zero(name string) Counter -> Counter(name)
    }
}
```

- `let` binds a read-only variable or field (it prevents rebinding; it does not deeply freeze mutable collections). `var` binds a mutable variable or field.
- Class and struct fields **must** start with `var` or `let`; omitting the keyword is a syntax error.
- There is no `new` keyword: call `Counter("hits")` or `List[int32]()` for constructors, and `Point{X: 1, Y: 2}` for struct/field initializers.
- Top-level statements synthesize an entry point, or declare `func Main()` (capital `M`).

Read [declarations and packages](../guide/declarations-and-packages.md) and [effective G#](../guide/effective-gsharp.md).

## Functions, lambdas, and named arguments

G# uses `->` (never `=>`) for lambdas, function types, and expression-bodied functions and properties. Switch-expression arms use `:` (for example `case 1: "one"`), and named arguments use `name: value`.

```gsharp
func Square(x int32) int32 -> x * x

let double = (x int32) -> x * 2
let add = (a int32, b int32) -> a + b

func Connect(host string, port int32 = 443, tls bool = true) string -> "${host}:${port} (tls=${tls})"

let endpoint = Connect(host: "api.example.com", port: 8443)
```

Read [expressions and statements](../guide/expressions-and-statements.md).

## Generics and constraints

Generic declarations and instantiations use square brackets `[T]` instead of angle brackets. Constraints appear inside the same brackets — G# has no `where` keyword.

```gsharp
func Identity[T any](value T) T -> value
func FirstNonNull[T notnull](items[]T) T -> items[0]
func Make[T class init()]() T -> T()
func Max[T IComparable[T]](a T, b T) T -> if a.CompareTo(b) >= 0 { a } else { b }
```

| Constraint | Meaning |
| --- | --- |
| `any` | Unconstrained type parameter (optional; `[T]` is equivalent). |
| `notnull` | Any non-nullable reference or value type. |
| `class` / `class?` | Non-nullable reference type / reference type allowing nullable arguments. |
| `struct` / `unmanaged` | Non-nullable value type / unmanaged value type. |
| `init()` | Parameterless constructor constraint; allows `T()` inside the generic body. |
| `comparable` | Equality-comparable constraint. |
| `Interface` / `BaseClass` / `U` | Interface, base class, or another type parameter (`?` admits nullable reference arguments). |

Read [generics in the language specification](spec.md#generics).

## Nullable values

`T?` can hold `nil`. `T` and `T?` are distinct types; use nullable flow rather than assuming a value is present.

Imported .NET positions follow nullable metadata: `T` is annotated non-null, `T?` is annotated nullable, and an oblivious reference is a platform type displayed as `T!`. The default platform mode permits nullable and non-null use of `T!` without a runtime guarantee. `T!` is not source syntax; `value!!` is a runtime nil check. See [imported references](../tour/dotnet-interop.md#nullable-imported-references).

### Null conditional access

`?.` and `?[` access members or elements only when the receiver is present:

```gsharp
// hide-start
let name string? = "Ada"
// hide-end
let length = name?.Length ?? 0
```

Here `name` is a `string?` supplied by the surrounding program. The result is zero when the name is absent.

### Null coalescing

`??` supplies a fallback. `!!` asserts presence and throws `NullReferenceException` for reference types or `InvalidOperationException` for nullable value types when `nil`; prefer `?.`, `??`, or nullable bindings.

### `if let`, `guard let`, and `while let`

```gsharp
func Greet(name string?) {
    if let n = name && n.Length > 0 {
        Console.WriteLine("Hello, $n")
    }
}

func LengthOrDefault(text string?) int32 {
    guard let value = text else {
        return -1
    }
    return value.Length
}

func Drain(reader System.IO.TextReader) {
    while let line = reader.ReadLine() {
        Console.WriteLine(line)
    }
}
```

Read [nullable control flow](../tour/control-flow.md) or the complete program in [the Kotlin bridge](../bridges/gsharp-for-kotlin-developers.md).

## Data models

| Choice | Use it for |
| --- | --- |
| `struct` | Value-typed aggregates. |
| `class` | Reference-typed objects and their identity or behavior. |
| `data struct` | Value-typed structural data with equality and `with{Field = value}` copy/update. |
| `data class` | Reference-typed structural data with equality and `with{Field = value}` copy/update. |
| `inline struct` | A nominal one-field value wrapper. |

```gsharp
data class Point(X int32, Y int32)

let origin = Point(0, 0)
let moved = origin with{X = 3}
```

`let` prevents rebinding; it does not recursively freeze a collection or object graph. A counter that changes needs `var`. Copy/update does not imply a deep copy of nested mutable state.

Read [types and values](../guide/types-and-values.md), [binding conventions](../guide/effective-gsharp.md), or build the [data-model tutorial](../tutorials/getting-started.md).

## Buffers, collections, and bytes

| Type | Backing representation | Notes |
| --- | --- | --- |
| `[]T` / `array[T]` | CLR `T[]` | Fixed-length managed array (`[]int32{1, 2, 3}`). |
| `slice[T]` / `readonly slice[T]` | Native slice (`Gsharp.Runtime.Values`) | Growable, sliceable descriptor with `Length`, `Capacity`, `Append`, and slicing `s[a..b]`. |
| `span[T]` / `readonly span[T]` | CLR `Span[T]` / `ReadOnlySpan[T]` | Stack-only ref struct aliases for zero-allocation slicing and interop. |
| `bytestring` / `b"..."` | Immutable bytes (`Gsharp.Runtime.Values`) | Arbitrary immutable byte sequence (not required to be valid UTF-8); `b"..."` never interpolates. |
| `u8"..."` | `readonly span[uint8]` | Non-interpolating UTF-8 byte span literal (`let header readonly span[uint8] = u8"GET "`). |
| `map[K, V]` | CLR `Dictionary[K, V]` | Map literal `map[string, int32]{"a": 1}`. |

Read [types and values](../guide/types-and-values.md) and [standard library](standard-library.md).

## Extension functions

Declare extension functions with a receiver clause before the function name (at top level or inside a package):

```gsharp
func (text string) WordCount() int32 {
    return text.Split(' ', StringSplitOptions.RemoveEmptyEntries).Length
}

func (value int32) Echo[T](item T) T -> item
```

## Conditional compilation

Use `@If(...)` with `@defined("NAME")` on files, declarations, or blocks, and define symbols via `<DefineConstants>` in `.gsproj`, `/define:<names>` on `gsc`, or `@file:DefineSymbol("NAME")`:

```gsharp
@If(@defined("DEBUG"))
func DebugLabel() string -> "debug"

@If(!@defined("DEBUG"))
func DebugLabel() string -> "release"
```

Read [SDK and project files](../tooling/sdk-projects.md#conditional-compilation-symbols) and [scoped conditional symbols](clr-interop.md#scoped-conditional-symbols).

## Concurrency

Start owned child work with `go call(...)` inside `scope`. The scope joins its children and observes failures. Merely constructing an unrelated .NET task inside the block is not a lifetime guarantee.

Channels carry values. `in chan[T]` can receive, `out chan[T]` can send, and `chan[T]` is bidirectional. An empty-capacity channel is a rendezvous; a buffered channel has a bounded number of queued values, not an automatic worker-count limit.

These are language features, not an opt-in `Gsharp.Extensions.Go` namespace. `async func` and `await` provide task-based interoperability, while `async sequence[T]` supports asynchronous iteration.

Read [the concurrency guide](../guide/concurrency.md), [channel operations](../extensions/go-concurrency.md), or the [complete Trail pipeline](../tutorials/trail.md#4-coordinate-a-bounded-worker-pool).

## .NET interop

Import CLR namespaces, reference .NET libraries through your project, and call their members. Generic arguments use brackets, such as `List[int32]`. G# emits ordinary managed assemblies.

The runtime and library contracts still matter: collection mutability, nullable annotations, disposal, exception behavior, and overload resolution do not disappear behind a new syntax.

Read [the interop Tour](../tour/dotnet-interop.md) for examples and [CLR interop](clr-interop.md) for boundaries. Check the [feature matrix](feature-matrix.md) before relying on an advanced capability.

## Common C# and Go pitfalls

| Don't assume (C# / Go) | Write this in G# |
| --- | --- |
| `null` (C#) | `nil` (`null` is rejected with `GS0273`). |
| `int count = 0;` on a class field (C#) | `var count int32 = 0` or `let count int32 = 0` (`var`/`let` is required on fields). |
| `x := 1` short variable declaration (Go) | `let x = 1` (immutable binding) or `var x = 1` (mutable). |
| `x => x + 1` fat arrow (C#) | `x -> x + 1` (G# uses `->`, not `=>`). |
| `new List<int>()` (C#) | `List[int32]()` (square brackets for generics; no `new` keyword). |
| `where T : new()` (C#) | `[T init()]` (inline bracketed constraints; `init()` replaces `new()`). |
| `^mask` bitwise NOT (Go) | `~mask` is bitwise complement; `^` is binary bitwise XOR. |
| `value!!` as a safe cast | `value!!` throws `NullReferenceException` (reference types) or `InvalidOperationException` (nullable value types) when `nil`; use `?.`, `??`, `if let`, or `guard let`. |
| `func main()` (Go) | `func Main()` (capital `M`) or top-level statements (`GS0634`). |
| `prop X int32 = 1` property initializer (C#) | Declare a field (`var x int32 = 1`) or assign the property inside `init` (`GS0640`). |

## Find a diagnostic

Search an exact `GSxxxx` code or use the [diagnostics reference](diagnostics.md). Check the documentation version before applying a remedy: retired diagnostics and current diagnostics have different meanings.
