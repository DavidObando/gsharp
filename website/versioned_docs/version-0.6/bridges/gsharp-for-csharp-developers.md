---
title: "G# for C# developers"
sidebar_position: 2
draft: false
description: "Bring your C# and .NET experience to G#: compare syntax, data models, and runtime conventions."
---

# G# for C# developers

G# is a modern .NET language with concise syntax influenced by Go, Kotlin, and Swift. It emits CLR assemblies, imports CLR namespaces, and interoperates with C#, while choosing packages, top-level functions, structural data types, channels, and explicit width-bearing primitives.

## At a glance: G# vs C#

<Tabs groupId="csharp-bridge-glance">
<TabItem value="gsharp" label="G#">

```gsharp title="Users.gs"
package Acme.Users

import System
import System.Collections.Generic
import System.Linq

data class User(Name string, Email string?)

func display(user User) string {
    if let email = user.Email {
        return "${user.Name} <${email}>"
    }
    return user.Name
}

let users = List[User]{
    User("Ada", "ada@example.com"),
    User("Lin", nil),
}

for line in users.Select(u -> display(u)) {
    Console.WriteLine(line)
}
```

</TabItem>
<TabItem value="csharp" label="C#">

```csharp title="Users.cs"
namespace Acme.Users;

using System;
using System.Collections.Generic;
using System.Linq;

record User(string Name, string? Email);

static class Program
{
    static string Display(User user)
    {
        if (user.Email is string email)
            return $"{user.Name} <{email}>";
        return user.Name;
    }

    static void Main()
    {
        var users = new List<User>
        {
            new("Ada", "ada@example.com"),
            new("Lin", null),
        };

        foreach (var line in users.Select(Display))
        {
            Console.WriteLine(line);
        }
    }
}
```

</TabItem>
</Tabs>

## Quick comparison

| C# construct | G# equivalent | Notes |
| --- | --- | --- |
| `namespace MyApp;` | `package MyApp` | A package becomes the emitted CLR namespace. |
| `using System;` | `import System` | Imports bring CLR namespaces and G# packages into scope. |
| `static void Main()` | top-level statements or `func Main()` | SDK projects synthesize an entry point; an explicit entry point is named `Main`. |
| `void M()` | `func M()` | Functions can be package-level or members. |
| method declaration in a class | class-body `func M()` (canonical) or `func (r Receiver) M()` for unowned types | A receiver clause on an owned type is always an extension, never an instance method — declare a real instance method inside the class body instead; there is no receiver-clause spelling for one. |
| `int` | `int32` (canonical) or `int` (alias) | The friendly `int` / `long` / `byte` / `float` aliases resolve to the canonical width-bearing names at the binder; canonical spellings are preferred in public APIs. |
| `long` | `int64` (canonical) or `long` (alias) | CLR signatures stay obvious in source. |
| `var x = ...;` | `let x = ...` or `var x = ...` | `let` is immutable; `var` is mutable. |
| object initializer `new T { F = v }` | brace initializer `T{F: v}` | Data structs also offer `.copy(F: v)` and `with` copy/update. |
| anonymous type `new { A = x }` | `object { let A = x }` | Field-only anonymous objects infer member types; rich anonymous objects can implement interfaces or extend a base class. |
| collection initializer `new List<int>{1,2}` | `List[int32]{1, 2}` | Dictionaries support `"k": v` and `[k] = v` entries. |
| structural value/reference aggregate | `data struct` / `data class` | Structural value or reference aggregates. |
| `readonly struct CustomerId` | `inline struct CustomerId(value string)` | Inline structs are nominal single-field wrappers. |
| partial type | `partial class` / `partial struct` / `partial interface` | Partial enums are not supported. |
| partial method | `partial func F() int32;` + `partial func F() int32 { … }` | Only inside a `partial class`/`partial struct`. Unlike C#, the implementing part is required — an unimplemented partial method is an error, never silently elided. Partial properties and partial interface members are not supported. |
| `Task<T>` | `Task[T]` | Generic type arguments use brackets. |
| `async Task<T>` | `async func ... T` | Await is available inside async functions. |
| `async void` | `async func ... void` | Intended for void delegate/event handlers; not awaitable. |
| `IEnumerable<T>` iterator | `sequence[T]` with `yield` | Async streams use `async sequence[T]`. |
| `lock` and tasks | `go`, `chan[T]`, `select`, `scope` | G# adds structured concurrency over .NET tasks and channels. |
| `using var` or `using (...)` | `using` and `defer` | Defer and using cleanup at block exit. |
| `void M(int x = 0)` | `func M(x int32 = 0)` | G# functions support optional parameters with constant defaults. |
| `void M(int x, int y); void M(int x);` | overloads of `M(int32, int32)` / `M(int32)` | G# functions support overloading on parameter shape; duplicates report `GS0264`. |
| `ref int M(int[] a, int i)` | `func M(a []int32, i int32) ref int32` paired with `return ref a[i]` | Ref returns. |
| `ref int local = ref arr[i]` | `let ref local = arr[i]` or `var ref local = arr[i]` | Ref-aliasing locals. |
| `out int n` parameter / `M(out var n)` | `out n int32` / `M(out var n)` | Ref-kind parameters and inline `out` declarations. |
| `delegate void Handler(object sender);` | `delegate Handler(sender Object);` | Named delegate types. |
| `cond ? a : b` | `cond ? a : b` | Ternary expression. |
| `if (x is Foo f && f.Ok)`, `if (x is var value)`, `if (x is not Foo f) return;` | `if x is Foo f && f.Ok`, `if x is var value`, `if !(x is Foo f) { return }` | Pattern variables are read-only and scoped to where the match is known to have happened. `var name` always matches and keeps the input's exact static type. `is not T name` is spelled `!(x is T name)`. `switch` arms accept both `case Foo f` and `case f is Foo`. |
| `a ?? b`, `a ??= b` | `a ?? b`, `a ??= b` | The old G# `?:` null-coalescing spelling is removed. |
| `using static System.Math;` | `import System.Math` | Static members are available as an unqualified fallback. |
| `unsafe`, pointers, `stackalloc`, `fixed` | `unsafe`, `*T`, `stackalloc [n]T`, `fixed p *T = source { ... }` | `*void` maps C# `void*`; raw-pointer operations require an unsafe context. |
| `/// <summary>…</summary>` XML doc | `/// summary text` Markdown doc | Markdown documentation comments round-trip to CLR XML. |
| lambda `x => x + 1` | `x -> x + 1` | Arrow lambdas with inferred parameter/return types are the canonical lambda form. |
| extension method | `func (r Receiver) M()` | A receiver clause always declares a CLR-visible extension method, for any receiver type — including one this package owns, or an enum. No marker is needed. |
| explicit interface implementation `void IFoo.M()` | `func (IFoo) M()` | The qualifier clause supports methods, properties, indexers, events, and static interface members. |
| collection spread `[..items]` | `[]T{ ...items }` / `List[T]{ ...items }` | Spread sources are evaluated once and enumerated in lexical order. |
| `"text"u8` UTF-8 literal | `u8"text"` | Produces `readonly span[byte]` (`System.ReadOnlySpan[byte]`) backed by static RVA storage. |
| immutable byte sequence | `bytestring` / `b"\xCA\xFE"` | Arbitrary immutable bytes (`Gsharp.Values.ByteString`), distinct from CLR UTF-16 `string`. |
| `Span<T>` / `ReadOnlySpan<T>` | `span[T]` / `readonly span[T]` | Native span aliases alongside `slice[T]` / `readonly slice[T]` and `managed[T]` / `readonly managed[T]` handles. |
| `where T : notnull` | `[T notnull]` | Contextual generic constraint requiring a non-nullable reference or value type. |
| `#define` / `#undef` / `#if` | `@DefineSymbol`, `@UndefineSymbol`, `@If` / `@file:If`, `@defined("NAME")` | Lexically scoped compile-time symbol state and semantic conditional inclusion; no textual preprocessor. |
| structural capabilities / adapters | `protocol` / `adapt[I](source)` | Native `protocol` provides type-preserving structural capabilities; `adapt[I](source)` wraps a compatible value in a nominal CLR interface. |
| C# 14/15 `extension(...)`, `[IsClosedType]`, `[Union]` | imported directly | Extension properties/indexers/statics, closed-hierarchy exhaustiveness, and union conversions/patterns interoperate directly. |

## Packages replace namespaces in source

A G# file may begin with a package declaration. It is optional; without it, declarations belong to the global namespace:

```gsharp
package Acme.Tools

import System

Console.WriteLine("tools")
```

The emitted namespace is `Acme.Tools`. A `.gsproj` can contain many packages, and all files compile into the same assembly unless you split them into separate projects.

## Functions are central

Package-level `func` declarations are ordinary static-like entry points. Classes and structs can still have members, constructors, properties, events, inheritance, and operator interop, but G# does not require everything to live on a class.

```gsharp
func add(a int32, b int32) int32 {
    return a + b
}
```

## Primitive names make CLR widths explicit

C# source uses aliases such as `int` and `long`. G# canonical spellings are the width-bearing `int32`, `int64`, `uint32`, `float64`, and so on — that makes interop signatures visually match CLR metadata. G# also accepts the C#-style aliases `int`, `uint`, `long`, `ulong`, `short`, `ushort`, `byte`, `sbyte`, `float`, and `double` as a strict superset; they resolve at the binder to the canonical type, so diagnostics and IL always print the width-bearing name. Prefer the canonical spellings in public library APIs and reach for the friendly aliases inside function bodies and local code where brevity helps reading.

## Defaults, named arguments, and overloading

G# user functions support optional parameters with compile-time-constant defaults, named arguments at the call site, and overload sets:

```gsharp
func greet(name string = "world", excited bool = false) string {
    return excited ? "hi, $name!" : "hi, $name"
}

// Default values: both optional.
let a = greet()                    // "hi, world"
let b = greet("Ada")                 // "hi, Ada"

// Named arguments: arrive in any order, skip leading defaults.
let c = greet(excited: true)         // "hi, world!"
let d = greet(name: "Ada", excited: true)

// Overloading by parameter shape.
func area(width int32, height int32) int32 { return width * height }
func area(side int32) int32                { return side * side }
```

Imported CLR methods that expose `[Optional]` arguments work the same way G# defaults do, and CLR overload sets resolve identically. Use the `name: value` spelling for named arguments, including `.copy(...)` calls and attribute argument lists. In argument position, `=` is an ordinary assignment; parenthesize it when assignment is intentional.

## Data shapes are richer than plain classes

Use `class` for reference identity and inheritance. Use `struct` for value aggregates. Use `data class` or `data struct` for structural equality, copy/update, and deconstruction. Use `inline struct` when you want a nominal wrapper over one value. Use `sealed class` for a Kotlin-style closed hierarchy, and a payload-bearing `enum` for a discriminated union.

```gsharp
data struct Point {
    var X int32
    var Y int32
}

let p = Point{X: 1, Y: 2}
let q = p with { X = 3 }
let moved = p.copy(X: 3)
let (px, py) = p
```

## Concurrency is structured and .NET-backed

G# adds `go`, `chan[T]`, `select`, and `scope`. The lowering targets .NET tasks and channels, so code can coordinate with CLR async APIs while retaining concise channel syntax.

```gsharp
let ch = chan[string](1)
ch <- "ready"
select {
case let msg = <-ch {
    Console.WriteLine(msg)
}
default {
    Console.WriteLine("idle")
}
}
```

## Lambdas use arrow syntax

Lambdas use arrow syntax with delegate conversions on the emit path. Parameter and return types are inferred from the target delegate (the canonical form); they can also be written explicitly:

```gsharp
// hide-start
import System.Linq
let nums = []int32{1, 2, 3, 4}
// hide-end
let evens = nums.Where(x -> x % 2 == 0)   // canonical: inferred, bare single param
let twice = func (x int32) int32 { return x * 2 }   // explicit alternative
```

Passing G# lambdas to imported CLR methods works in every file mode: bare `gsc`, `gsc /out`, and `gsi file.gs`. `/out` is not required for the conversion.

## Low-level interop syntax is G#-shaped

Unsafe code keeps the C# concepts but uses G# grammar:

```gsharp
unsafe func fill(dest []uint8) {
    fixed p *uint8 = dest {
        p[0] = 42
    }
}

unsafe func scratch() {
    var span = stackalloc [4]uint8{1, 2, 3, 4}
}
```

Use `unmanaged` constraints and `sizeof(T)` for generic pointer code. Pointer member access supports `p->Field` as sugar for `(*p).Field`.

## Array and container nullability invariance

In C#, `string[]` converts to `string?[]` without a nullable warning even though writing `null` through the `string?[]` alias corrupts the underlying `string[]`. G# intentionally rejects `[]T` → `[]T?`, `[N]T` → `[N]T?`, `List[T]` → `List[T?]`, and `map[K, V]` → `map[K, V?]` (and the reverse directions) with `GS0154`/`GS0155`.

For read-only consumption, take a covariant read-only view (`IReadOnlyList[T?]` or `IEnumerable[T?]`):

```gsharp
import System.Collections.Generic

// Rejected (GS0154): []string does not convert to []string?
// func Count(items []string?) int32 -> items.Length

// Accepted: IReadOnlyList[out T] and IEnumerable[out T] are covariant.
func Count(items IReadOnlyList[string?]) int32 -> items.Count

let arr = []string{"a", "b"}
let n = Count(arr)
```

When the target must be mutable, declare the source with matching element nullability (`[]string?`) or copy the elements into a new container.

## Anonymous and partial types

C# anonymous types translate to `object { ... }` literals. Field-only literals infer member types; `data object` adds value semantics and `with` copy/update. Rich anonymous objects can implement an interface or extend a base class, but rich object fields need explicit types.

Use `partial` on every split declaration of a class, struct, or interface. The compiler merges parts into one emitted CLR type. A `func` member of a `partial class`/`partial struct` may also be `partial`, split into a signature-only declaring part (which carries the annotations) and one implementing part with the body; both parts carry `partial`, and the compiler merges them into one emitted method. Unlike C#, G# requires the implementing part: there is no silent elision of an unimplemented partial method. Partial properties, partial interface members, and partial enums are not part of the surface.

## C# 14 and C# 15 interop

G# imports modern C# 14 and C# 15 metadata shapes directly from referenced assemblies:

- **C# 14/15 extension members:** Extension properties, extension indexers, and static extension methods or properties defined inside C# `extension(...)` blocks are imported through their lowered grouping-type metadata and resolve cleanly when their namespace is imported.
- **C# 15 closed hierarchies (`IsClosedTypeAttribute`):** `switch` expressions and statements over imported `[IsClosedType]` classes use full closed-hierarchy exhaustiveness without requiring `default`, and cross-assembly derivation is rejected (`GS0181`). When targeting `net11.0+`, G# also emits `[IsClosedTypeAttribute]` on abstract `sealed class` and payload-bearing `enum` base types and `[CompilerFeatureRequired("ClosedClasses")]` on their constructors so C# 15 consumers get the same guarantees.
- **C# 15 union types (`UnionAttribute` / `IUnion`):** Expressions implicitly convert to imported C# 15 union types when a unique best case matches; `is` and `switch` unwrap union scrutinees once using non-boxing `HasValue` / `TryGetValue` accessors when available and enforce exhaustive case coverage.

See [CLR interop](../ref/clr-interop.md) for the complete metadata and diagnostic rules.

## Where to go next

- [Getting started](../tutorials/getting-started.md)
- [Projects and packages](../tutorials/project-and-packages.md)
- [.NET interop](../tutorials/dotnet-interop.md)
- [SDK projects](../tooling/sdk-projects.md)
