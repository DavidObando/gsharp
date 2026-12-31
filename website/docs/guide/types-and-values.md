---
title: "Types and values"
sidebar_position: 4
draft: false
description: "Understand how G# types describe values, collections, references, and nullability."
---

# Types and values

G# combines concise aggregate and collection syntax with CLR type identity. Use the [language specification](../ref/spec.md#types) for exact syntax.

## Nil and nullable values

`nil` is the null literal. Nullable types are written with `?`, such as `string?`. A non-null value converts to its nullable form, and `nil` converts to nullable types. `null` is not a literal in G#. Use `??` for null coalescing, `?.` for null-conditional access, and `!!` only when a failed assertion should throw immediately.

If you type the C# spelling `null` in a value position and no symbol named `null` exists in scope, the binder reports `GS0273` ("`'null'` is not a literal in G#. Did you mean `'nil'`?") and recovers by treating the identifier as `nil`, so target-type contexts (`let x string? = null`, `Foo(null)` where `Foo` takes `T?`, `x == null`) continue to typecheck. The diagnostic is suppressed when `null` resolves to a real symbol (a function, local, or field named `null` is legal because `null` is not a keyword).

## Native protocols

The bounded native protocol core is available in the published SDK.
`protocol` is contextual: ordinary identifiers with that name remain
legal. A protocol currently contains only nongeneric, synchronous, by-value
method signatures.

```gsharp
protocol Advance { func Next() int32; }
struct Counter : Advance {
    var Step int32
    func Next() int32 {
        Step += 1
        return Step
    }
}
var original = Counter{Step: 10}
let p Advance = original
let q = p
original.Step = 30
Console.WriteLine(q.Next()) // 11
Console.WriteLine(p.Next()) // 12
Console.WriteLine(original.Step) // 30
```

Owned class/struct colon claims are checked, not documentary. Exact public
instance witnesses take precedence over exact public ordinary by-value
extensions. Retroactive conformance is also checked at a concrete conversion or
probe. No nominal interface implementation is added to the original type.

Concrete insertion evaluates once. A struct is shallow-copied once into mutable
saved storage; a class retains the evaluated object even if its source variable
is reassigned. Assignment, arguments, returns and successful capability views
retain the **same entry**. Independent concrete insertion creates a different
saved struct. Ordinary extension witnesses still receive parameter zero by
value, so a scalar-incrementing extension can produce 11, 11 instead of 11, 12.

`value is OtherProtocol view` and `value as OtherProtocol` use the same recorded
decision; `as` returns `OtherProtocol?`. Known mismatch produces false/absence,
but unknown or invalid evidence diagnoses or fails an explicit runtime boundary.
Ordinary compatible concrete recovery uses the original payload: class recovery
retains its object, while struct recovery copies the current saved state.
Referenced fields still share normally; replacing a copied field stays local.
An `is var copy` capture retains the validated entry too. Native-discriminator
`switch` statements/expressions and compound total-capture/concrete-payload
patterns currently require an explicit `is`/`as` intermediate view; unsupported
forms diagnose instead of testing the entry's CLR type.
Native inputs nested in property/list patterns likewise need an intermediate
view. Recovery cannot hide native-bearing saved state behind an `object` or
nominal target. Overload applicability uses the finite positive conformance
records, not a guessed runtime shape.
The insertion closure includes later-bound factory bodies, so declaration/binding
order does not select an overload; imported calls use the same exact query.
Trying a rejected overload does not add insertion evidence. Imported parameters
retain their declared `P` versus `P?` presence requirements. Native compilations
currently rebind instead of reusing cached global/body state.

Required `P` storage must be initialized. `P?` permits outer absence, not a
present nullable payload. This core rejects typed-nil insertion, open/generic
payloads, enums, generic/rich/ref protocol slots, `managed[P]` projections,
equality/hash/object/delegate/generic escapes and general foreign export.
Public native contracts currently require accessible concrete payload types.
Native-bearing auto-properties (including data-primary properties) and imported
native constructors/base initializers are not yet admitted; use initialized
ordinary fields and explicit checked methods. Equality/hash operations on
aggregates containing native storage are blocked too.
Nominal interfaces with static native fields remain nominal interfaces; their
uninitialized fields have the same accessibility/storage checks as initialized fields.
Bodyless nominal methods and accessors also enforce native signature restrictions
before export; accessible supported optional contracts remain callable through
implementation and reference assemblies.
This includes equality/hash method groups and lifted operators. Safe casts and
capturing patterns cannot erase native-bearing storage to `object`; ordinary
noncapturing tests and outer nil checks remain available. Named/anonymous
delegates and generic containers are checked transitively. Fixed-array slot
positions diagnose until their reference contract preserves the length.
Method-group and function-literal captures of native-bearing values also require
a separately admitted delegate contract; ordinary checked calls remain available.
Throwing a native-bearing exception also requires a separately admitted
transport contract. A nested property/list native input needs an intermediate
view even when its protocol is the same as the outer input's protocol.
Existing nominal `interface`, `adapt`, concrete `as` restrictions and ordinary
pattern/flow rules are unchanged.

See the [native contract boundary](../ref/clr-interop.md#native-protocol-contract-boundary)
before exposing native signatures across assemblies.

## Primitive values

The built-in primitive names are explicit and CLR-backed: `bool`, signed and unsigned width-bearing integers, native integers, `float32`, `float64`, `decimal`, `char`, `string`, `object`, and `void`. `object` is the universal upper bound, so values can widen or box to it. Friendly numeric aliases (`int`, `uint`, `long`, `ulong`, `short`, `ushort`, `byte`, `sbyte`, `float`, `double`) are accepted everywhere a type name is accepted and resolve to the canonical width-bearing names at the binder; the canonical names remain the preferred spelling for documentation and public library APIs.

Numeric operators are defined for matching primitive types; G# does not silently promote arbitrary mixed numeric operands. Use explicit conversions when crossing type families. Constant integer literals are target-typed like C#: an in-range literal can initialize or assign to a narrower integer type without a cast (`var b uint8 = 42`), while out-of-range constants and non-constant narrowing still require an explicit conversion and may be rejected.

## Arrays, slices, and maps

Both `[N]T` and `[]T` are exact CLR arrays (`T[]`), not value-semantic fixed buffers or native slice descriptors. `[N]T{...}` checks the initializer count; `[]T{...}` infers it. Arrays have `.Length` but no independent capacity. Native `slice[T]` and `readonly slice[T]` are value descriptors over managed storage with length and capacity. Maps use `map[K,V]` and are backed by `Dictionary<K,V>`.

```gsharp
let numbers = []int32{1, 2, 3}
let triple = [3]int32{1, 2, 3}
let zeros = [10]int32          // runtime/zero-initialized []int32
let names = map[int32,string]{1: "one", 2: "two"}
```

The `[n]T` expression allocates a fresh zero-initialized slice of runtime length `n`; `[n]T{...}` keeps the fixed-count initializer check, and `[]T{...}` infers the length from the initializer. Nullability position matters for arrays and slices: `[]T?` means a non-nil slice whose elements are nullable, `[]?T` means the slice itself is nullable, and `[]?T?` means both. The same rule applies to `[N]T`.

Arrays (`[]T`, `[N]T`) and invariant mutable containers (`List[T]`, `IList[T]`, `map[K, V]`, `Dictionary[K, V]`) are **invariant in element reference nullability**: `[]string` does not convert to `[]string?`, and `List[string]` does not convert to `List[string?]`. This is an intentional soundness difference from C# (where `string?[] b = a` compiles without a nullable warning even though `b[0] = null` would corrupt the non-null `string[]`). For read-only access, accept a covariant interface such as `IReadOnlyList[string?]` or `IEnumerable[string?]`; otherwise declare the source with matching element nullability (`[]string?`) or copy the elements.

Native slice assignment and ranges share storage; element writes are visible through aliases. `Append` returns a new descriptor: retain its result, because growth may allocate new storage. `Clone()` copies elements into independent storage. A readonly slice prevents slot writes, not mutation of referenced objects. Use explicit `slice[T].FromArray(array)` (shares an exact CLR array) / `ToArray()` (copies) boundaries; there is no implicit array/slice conversion. See the [native slice contract](../ref/spec.md#native-shared-storage-slices) and [Tour example](../tour/types.md#arrays-and-slices).

A slice descriptor holds its storage, an offset, a length and a capacity. When `Append` fits within the capacity, the new descriptor uses the same storage. When it does not, `Append` allocates a larger array and copies the elements, so the old and new slices no longer share writes:

```mermaid
flowchart LR
    accTitle: Storage that slices share, and storage that Append and ToArray allocate
    arr["CLR array T[]"]
    a["slice[T] a"] -- shares --> arr
    b["slice[T] b = a"] -- shares --> arr
    a -- "Append within capacity" --> c["new descriptor, same storage"]
    c -- shares --> arr
    a -- "Append past capacity" --> d["new descriptor"]
    d -- owns --> arr2["new larger array"]
    a -- "ToArray() copies" --> arr3["independent T[]"]
```

Unsafe code can use raw pointers (`*T`) inside an `unsafe` context. Generic low-level code can constrain `T` with `unmanaged` and use `sizeof(T)`:

```gsharp
unsafe func bytesFor[T unmanaged](count int32) int32 {
    return count * sizeof(T)
}
```

## Collection initializers

Any CLR collection type can be constructed and populated in a single expression with a brace-enclosed element list after the construction target. This is G#'s equivalent of C# collection initializers (`new List<int>{1, 2, 3}`) and the named-type counterpart to Swift's `[…]` literals.

```gsharp
// hide-start
import System.Collections.Generic
// hide-end
let xs = List[int32]{ 1, 2, 3 }                              // sequence
let hs = HashSet[int32]{ 1, 2, 2, 3 }                        // set — duplicates collapse
let scores = Dictionary[string, int32]{ "alice": 90, "bob": 85 }   // key: value pairs
let ages = Dictionary[string, int32]{ ["carol"] = 31 }       // [key] = value entries
```

The no-parentheses form `List[T]{…}` is shorthand for `List[T](){…}`. To pass constructor arguments — for example a comparer — use the explicit form, mirroring C#'s `new(StringComparer.OrdinalIgnoreCase){ … }`:

```gsharp
// hide-start
import System.Collections.Generic
// hide-end
let headers = Dictionary[string, int32](StringComparer.OrdinalIgnoreCase){ "Content-Length": 42 }
Console.WriteLine(headers["content-length"])   // case-insensitive: prints 42
```

Each element lowers to a method call on the freshly constructed collection: a bare element `e` becomes `Add(e)`, a `key: value` pair becomes `Add(key, value)`, and an `[key] = value` entry becomes an indexer set (`coll[key] = value`, last write wins). Initializers nest, so `List[List[int32]]{ List[int32]{1, 2} }` and `Dictionary[string, List[int32]]{ "evens": List[int32]{2, 4} }` both work. Because dictionary `{ x: y }` with an identifier key is reserved for struct-literal field initialization, use the `["x"] = y` form when the key is an identifier or other expression. A type with no accessible `Add` reports diagnostic `GS0369` instead of failing internally.


## Structs, data classes/structs, and inline structs

Use plain `struct` for value-like aggregates, `data struct` for value-typed structural aggregates with equality and copy/update ergonomics, `data class` for the reference-typed counterpart, and `inline struct` for a single-field value wrapper.

```gsharp title="samples/DataStruct.gs"
package GSharp.Example.DataStruct

import System

data struct Point {
    var X int32
    var Y int32
}

var p = Point{X: 3, Y: 4}
var q = Point{X: 3, Y: 4}
Console.WriteLine(p == q)
```

### C# record ABI synthesis

Every declared `data class` and `data struct` synthesizes the C# `record` / `record struct` CLR ABI so G# data types and C# records present the same binary surface:

- **`ToString()` and `PrintMembers(StringBuilder)`:** `ToString()` formats in C# record style (`Point { X = 3, Y = 4 }`, or `Empty { }` when no members print) using the current culture, printing public instance fields and readable non-indexer public instance properties in declaration order (with any data base's `PrintMembers` first). A compatible user-declared `ToString()` or `PrintMembers(StringBuilder)` replaces the synthesized slot.
- **Equality and `IEquatable<Self>`:** Every data type implements `IEquatable<Self>`, synthesizes structural `Equals(Self)`, `Equals(object)`, `GetHashCode()`, `==`, and `!=` (with `left`/`right` parameters). A `data class` additionally synthesizes `EqualityContract`, a copy constructor `.ctor(T original)`, and `<Clone>$()` (used by `with` / `.copy(...)`); a `data struct` copies by value and omits those three members.
- **Deconstruction:** Positional data types deconstruct their primary-constructor components; body-only data types deconstruct fields in declaration order followed by auto-properties in declaration order (skipped when empty).

### Constructor-owned `data struct` construction

Fresh `data struct` brace construction (`T{...}`) uses the same constructor-owned three-phase model for both source and imported types:

1. Evaluate explicit primary-constructor arguments once in written order.
2. Invoke the selected ordinary instance constructor once (running required sound-zero setup, primary storage assignment, declaration initializers in declaration order, and any authored constructor body). Body-only data structs emit a public parameterless `.ctor()` when none is authored; empty primary lists (`data struct S()`) use their `.ctor()`.
3. Evaluate and assign remaining post-construction body-member entries once in written order.

Omitted primary entries in `T{...}` receive legal zero or sound collection-zero values rather than optional-call defaults (ordinary `T(...)` calls still use declared optional defaults). Readonly `let` fields remain CLR `InitOnly` fields: a constructor may initialize them, while external post-construction brace writes report `GS0127`. Plain `struct` literals keep their existing inline-omitted initialization model, and `default(T)` / `with` / `.copy(...)` do not invoke constructors or replay declaration initializers.

### `data class` primary collection shape

When an imported or source `data class` brace literal or structural spread omits a non-nullable primary collection parameter (`[]T`, `[N]T`, `map[K,V]`, or `sequence[T]`), the compiler synthesizes that declaration's distinct sound zero value rather than `nil` — an empty slice, map, or sequence for `[]T`, `map[K,V]`, and `sequence[T]`, or a fresh zero-initialized array of declared length `N` for `[N]T` (for example, an omitted `[3]int32` has three zero elements) — by reading the `GSharp.MagicCollectionFields` metadata recorded for the data class's own primary storage (including primary auto-property backing fields). If an older compiled library lacks the required collection-shape metadata for an omitted non-nullable primary collection, the compiler reports `GS0267` instead of guessing between slice and fixed-array shapes. Explicit arguments and nullable omissions remain accepted.


## Classes and interfaces

Classes are reference-like and support primary constructors, explicit `init` constructors, fields, methods, properties, events, inheritance, and `shared` members. Classes are sealed by default for inheritance unless marked `open`. Methods that can be overridden are marked `open`; overriding methods use `override`. 
Interfaces define method, property, and event signatures. Interface methods may carry a body — a **default-interface method** (DIM). Classes implementing the interface inherit the default unless they declare their own override. A body-less (abstract) interface method is terminated by `;` — the universal no-body marker for `func` declarations (matching P/Invoke); a method with a `{ … }` body takes no `;`.

```gsharp
interface IGreeter {
    func Hello() string { return "hi (default)" }
    func Required(name string) string;
}

class Quiet : IGreeter {
    func Required(name string) string { return "(quiet) $name" }
}

class Loud : IGreeter {
    func Hello() string { return "LOUD" }
    func Required(name string) string { return "(loud) $name" }
}
```

In this class diagram, `Hello` has a default body in `IGreeter` and `Required` is abstract. `Quiet` declares only `Required`; `Loud` declares both:

```mermaid
classDiagram
    accTitle: Classes that use or replace a default interface method
    class IGreeter {
        <<interface>>
        +Hello() string
        +Required(name string) string*
    }
    class Quiet {
        +Required(name string) string
    }
    class Loud {
        +Hello() string
        +Required(name string) string
    }
    IGreeter <|.. Quiet
    IGreeter <|.. Loud
    note for IGreeter "Hello() has a default body"
```

`Quiet` inherits `Hello`; `Loud` overrides it. Dispatch through either a class-typed or interface-typed receiver lands on the correct body. When two unrelated interfaces both supply a default for the same signature, the implementing class MUST declare its own override — the binder reports `GS0318` ("conflicting default implementations") otherwise. Private interface helper methods are supported when they carry a body. The `open`, `override`, and `sealed override` interface-member modifiers remain reserved and report `GS0321`.

### Static-virtual interface members

Interfaces may also expose **static-virtual** members. These members live inside a `shared { … }` block on the interface — the same `shared { … }` block that hosts static members on classes and structs. A body-less `func` inside that block is an abstract static-virtual slot ("static abstract"), terminated by `;`; a `func` with a body is a default static-virtual member ("static virtual") that implementers may override but don't have to. Implementers supply the static via their own `shared { … }` block, and generic methods constrained by the interface can dispatch through `T.M(...)`. The implementer's static method is paired to the interface slot via a CLR `MethodImpl` row (ECMA-335 II.22.27); the call site lowers to `constrained. !!T  call <iface>::<method>`.

```gsharp
sealed interface IAdd {
    shared {
        func Add(a int32, b int32) int32;           // abstract
        func Zero() int32 { return 0 }              // default
    }
}

class Plus : IAdd {
    shared {
        func Add(a int32, b int32) int32 { return a + b }
    }
}

func Apply[T IAdd](w T, a int32, b int32) int32 {
    return T.Add(a, b)
}

Console.WriteLine(Apply(Plus{}, 3, 4))              // 7
```

The witness-T parameter `w T` lets the type-argument-inference pipeline pick `T` from the call site; explicit type arguments (`Apply[Plus](Plus{}, 3, 4)`) work too. Static-virtual members map directly onto the .NET runtime's "static abstract / static virtual" support (e.g. `INumber<T>`, `IParsable<T>`, `IAdditionOperators<TL, TR, TR>`), so G# generic-math code interoperates with C# 11+ assemblies on either side. Diagnostics `GS0330`–`GS0333` flag the common failure modes (an unsupported member inside the interface's `shared { }` block, missing implementation, instance method for a static slot, dispatch on the wrong type) — see the [diagnostics reference](../ref/diagnostics.md#static-virtual-interface-member-diagnostics-gs0330gs0333-gs0396gs0397).

### Private interface helper methods

Interfaces may also declare `private` helper methods that participate in the interface's own implementation but are NOT part of its public contract. **Instance** helpers are written as `private func` directly inside the interface body; **static** helpers are written as `private func` inside the interface's `shared { … }` block. A sibling default method on the same interface may call the helper (via implicit `this` or implicit static-self); implementers cannot see it and cannot override it. The helper carries an IL body on the interface TypeDef with `MethodAttributes.Private | HideBySig` (plus `Static` when declared inside the `shared { … }` block) — it is non-virtual and never participates in the v-table.

```gsharp
interface ICalculator {
    func Double(x int32) int32 { return Helper(x) + Helper(x) }
    func Triple(x int32) int32 { return Helper(x) + Helper(x) + Helper(x) }

    // Visible only to sibling default methods on ICalculator.
    private func Helper(x int32) int32 { return x }
}

class Calc : ICalculator {
}                       // inherits Double / Triple; cannot see Helper

var c = Calc{}
Console.WriteLine(c.Double(5))    // 10
Console.WriteLine(c.Triple(5))    // 15
```

A `private` interface method MUST carry a body (`GS0335` otherwise — abstract private helpers do not make sense because no implementer can supply them). External code calling the helper through an interface receiver triggers `GS0334`. An implementer attempting to declare a same-signature method clashing with the helper triggers `GS0336`. Static private helpers are written as `private func` inside the interface's `shared { … }` block, the same block that hosts static-virtual members. See the [diagnostics reference](../ref/diagnostics.md#private-interface-helper-diagnostics-gs0334gs0337) for the full GS0334–GS0337 family.

### Explicit-base interface calls

When two unrelated interfaces both supply a default body for the same signature, the implementing class must declare its own override and choose. The **explicit-base interface call** syntax lets the override delegate to one — or both — of the inherited defaults via `base[IFoo].Method(args)`. The emit shape is a non-virtual `call instance R IFoo::Method(...)` so the inherited body is invoked directly rather than re-dispatched through the v-table (which would re-enter the override and recurse).

```gsharp
interface ILeft {
    func Tag() string { return "L" }
}

interface IRight {
    func Tag() string { return "R" }
}

class Combined : ILeft, IRight {
    func Tag() string {
        // Diamond disambiguation: combine both inherited defaults.
        return base[ILeft].Tag() + base[IRight].Tag()
    }
}
```

`Combined` implements both interfaces, overrides `Tag`, and calls each inherited default directly:

```mermaid
classDiagram
    accTitle: A class that implements two interfaces with the same default method
    class ILeft {
        <<interface>>
        +Tag() string
    }
    class IRight {
        <<interface>>
        +Tag() string
    }
    class Combined {
        +Tag() string
    }
    ILeft <|.. Combined
    IRight <|.. Combined
    Combined ..> ILeft : calls base[ILeft].Tag()
    Combined ..> IRight : calls base[IRight].Tag()
```

`base[IFoo]` may be used inside any instance member of a class that implements `IFoo` — including private members and non-conflicting overrides ("default + extra logic"). Private interface helpers remain unreachable across the implementer / interface boundary by design (`GS0341`). The full GS0338–GS0341 diagnostic family is documented in the [diagnostics reference](../ref/diagnostics.md#explicit-base-interface-call-diagnostics-gs0338gs0341).

## Enums

Enums are closed sets of named values. They cannot be generic and must contain at least one member. Equality and switch exhaustiveness diagnostics understand enum members.

```gsharp
enum Status { Pending, Complete, Failed }
```

## Sequences and channels

`sequence[T]` maps to `IEnumerable<T>` and is produced with iterator functions that use `yield`. `async sequence[T]` maps to asynchronous enumeration and is consumed with `await for`. `chan[T]` is a channel (`System.Threading.Channels.Channel<T>`), constructed with `chan[T]()` (rendezvous), `chan[T](capacity)`, or `Chan.Unbounded[T]()`; `in chan[T]` / `out chan[T]` are its receive-only / send-only handles.

## Function types and delegates

Function types use the arrow form `(T1, T2, ...) -> R`. Async function type clauses use `async (T) -> R` and represent task-returning functions (lowered to `(T) -> Task[R]`, or `(T) -> Task` for void). Function values can convert to compatible CLR delegate types, including named delegates and common `Action` or `Func` shapes.

A **named delegate type** uses the standalone `delegate Name(parameters) ReturnType;` declaration and emits as a real CLR `MulticastDelegate`-derived type. Neither `type` nor `func` is part of this declaration. Omit the return type for a void delegate, but keep the required trailing semicolon. Use a named delegate when you want a stable, C#-visible handler type (for example, as the type of a G# `event`):

```gsharp
delegate Handler(sender Object, e EventArgs);

class Button {
    event Click Handler
}
```

## Generics and variance

G# uses bracketed generics: declarations such as `class Box[T any] { ... }` and instantiations such as `Box[int32]`. Type parameters can use `in` and `out` variance markers and named constraints. The implementation supports metadata specs and inference, but some open or partially constructed generic shapes are erased to `object` in emit paths. 