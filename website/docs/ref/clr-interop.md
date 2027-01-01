---
title: "CLR interop reference"
sidebar_position: 3
draft: false
description: "Reference G# interoperation with CLR types, members, generics, delegates, and native APIs."
---

# CLR interop reference

G# targets the CLR directly. Imported .NET types are first-class in binding, evaluation, and emit: constructors, methods, fields, properties, indexers, events, delegates, operators, conversions, attributes, and generic metadata are all represented in the bound model. P/Invoke is supported through the `@DllImport` attribute on a `;`-body `func` declaration; see [Unmanaged interop (P/Invoke)](#unmanaged-interop-pinvoke) below.

## Imports and type names

Use `import` to bring a namespace into scope, or use an alias to shorten or disambiguate a namespace.

```gsharp
package Example

import System
import Collections = System.Collections.Generic

var list = Collections.List[int32]()
Console.WriteLine(list.Count)
```

The compiler adds an implicit `System` import by default, so `Console.WriteLine(...)` can resolve without `import System`. Pass `/noimplicitimports` or `/no-implicit-imports` to disable that behavior. CLR primitive types map to G# built-in names where possible; other CLR types are imported type symbols.

## Constructing imported types

Imported constructors can be called with a simple type name when the type is imported, or with a qualified name when qualification is needed. Generic type arguments use G# bracket syntax.

An `out` parameter forwarded to an imported `base(...)` initializer becomes definitely assigned after the base call. Other initializer arguments cannot read it before that call.

```gsharp
import System.Collections.Generic

var list = List[int32]()
list.Add(42)

var dict = Dictionary[string, int32]()
dict["answer"] = 42
```

Constructor overload resolution uses the same imported member machinery as method calls, including numeric conversion ranking and optional/default argument support where metadata supplies defaults.

A matching generic constructor parameter shape with incompatible substituted type arguments is an argument error, not a checked cast. Use `cast[T](value)` to request a cast explicitly.

### Native CLR span aliases

`span[T]` denotes `System.Span[T]`.
`readonly span[T]` denotes `System.ReadOnlySpan[T]`.
These contextual aliases use the target core library and preserve CLR type identity.
They are not native slices, bytestrings, or new wrapper types.

```gsharp
func ShowSpan() {
    let bytes = []byte{65, 0, 195, 169}
    let writable = span[byte](bytes)
    writable[0] = 66
    let view readonly span[byte] = writable
    Console.WriteLine(view.Length) // 4
}
ShowSpan()
```

Declare span locals inside a function, not as top-level variables.

Use existing CLR constructors and conversions. In a `base(...)` initializer,
pass a managed address to a `ref` parameter. A compatible array passed to a
CLR `params` array parameter is forwarded without expanding it.
The aliases add no collection allocation syntax or implicit conversions.
A visible user type or callable named `span` keeps ordinary lookup precedence.
`$span` uses ordinary lookup.
If a user type shadows `span`, use `System.ReadOnlySpan[T]` rather than `readonly span[T]`.
Invalid native aliases report `GS0631`.

CLR ref-safety rules still apply.
Readonly element stores report `GS0226`.
Ordinary heap fields, closure capture, and locals live across an `await` remain restricted.
A local consumed before suspension is permitted.
The subsequent native literal slice adds [`u8"..."`](./spec.md#utf-8-span-literals)
and literal-only UTF-8 addition with the same CLR identity.
It does not make spans heap-storable or safe across suspension.
Later cs2gs adoption remains tracked by #5242 and #5218.

## Members and overloads

Imported instance members use ordinary member syntax. Static members are accessed through the imported type. Properties and indexers bind as property/index expressions or assignments.

An imported indexer's argument types use the nullability of the accessor parameters. When metadata omits a parameter annotation, the accessor's nullable context takes precedence over the declaring type's context.

In a class with an imported base, a bare call that has no applicable overload can use an inherited method. Normal lookup runs first at each call site. In a nested class, an inherited static method can take precedence over a static method of an enclosing class.

```gsharp
import System
import System.Collections.Generic

var text = "gsharp"
Console.WriteLine(text.Length)

var counts = Dictionary[string, int32]()
counts["g"] = 1
Console.WriteLine(counts.ContainsKey("g"))
```

Overload resolution considers imported methods, constructors, conversion operators, optional/default parameters (G# and CLR-supplied), ref-kind matching, numeric better-conversion tie breaking, and overload sets on user functions. Imported C# `params` arrays and supported `ParamCollectionAttribute` carriers accept normal and expanded calls. Supported carriers include spans, `List<T>`, the five generic collection interfaces, imported collection builders, and enumerable classes and structs constructed through `Add`. Expanded calls create arrays for read-only interfaces, lists for mutable interfaces, and array-backed spans. For other carriers, expanded calls invoke the builder or construct the collection and call `Add` for each element. Additional imported params overloads can make an otherwise ambiguous empty call report `GS0160`, as in C# 13. Named arguments are accepted at the call site (`F(timeout: 30)`) for free functions, user methods, user constructors, extension functions, and inherited CLR methods (including delegate `Invoke`); function-pointer calls, indirect calls through a function-typed variable, and variadic call sites do not accept names because the call target does not preserve parameter names. Diagnostics `GS0244`–`GS0247` and `GS0264`–`GS0267` cover the related failure modes.

## Extension methods

G# receiver functions are declared with `func (receiver T) Name(...) ...`. Imported CLR extension methods marked with `[Extension]` can also dispatch through instance syntax when their containing namespace is imported.

For an array receiver, an applicable extension method takes precedence over a method exposed only by an explicit interface implementation. A call through an interface-typed receiver can still select that interface method.

An erased generic interface signature does not make an array member applicable. A bare `nil` argument does not supply a span value.

If an implicit array-to-span conversion would keep a span live while a later argument suspends, overload resolution excludes that candidate when another applicable candidate avoids the problem. If no such alternative applies, the compiler reports the span lifetime error.

The same rule applies in bodies with inferred suspension and during evaluation of `go` arguments. For an array `IndexOf` call, the compiler can keep the array's `IList[T].IndexOf` overload instead of taking a span across a suspension.

For example, `items.Contains(await GetItem())` on an array uses `Enumerable.Contains`; the default equality comparer calls `Equals(object)` for ordinary types that do not implement `IEquatable[T]`.

```gsharp
import System
import System.Linq
import System.Collections.Generic

var list = List[int32]()
list.Add(1)
list.Add(2)
list.Add(3)

var oddsAndEvens = list.CountBy(func(x int32) int32 { return x % 2 })
for kv in oddsAndEvens {
    Console.WriteLine(kv.Value)
}
```

The sample above relies on an imported extension method whose trailing optional comparer argument is omitted.

### C# 14/15 extension properties, indexers, and static extensions

When a referenced C# 14 or C# 15 assembly defines `extension(...)` blocks in an imported namespace, `gsc` imports the lowered grouping-type metadata (`ExtensionMarkerAttribute`, `<G>$...` grouping types, `<M>$...` marker types, `<Extension>$` receiver markers, and `DefaultMemberAttribute`) and dispatches calls to the lowered static implementation methods on the enclosing static class:

- **Instance extension properties**: reads (`recv.Prop`), writes (`recv.Prop = v`), compound assignments (`recv.Prop += v`, `recv.Prop++`), null-conditional reads (`recv?.Prop`), `ref`-returning properties, generic extension blocks with type inference and constraint checking, `ref` and `in` value-type receivers, and receiver-aware nullability (`T?` and oblivious `T!`).
- **Instance extension indexers (C# 15)**: single- and multi-parameter reads (`recv[i]`, `recv[i, j]`), writes (`recv[i] = v`, `recv[i, j] = v`), compound assignments (`recv[i] += v`, `recv[i, j] += v`), null-conditional indexing (`recv?[i]`, `recv?[i, j]`), overloaded indexers, custom `[IndexerName(...)]` (`DefaultMemberAttribute`) names, and generic extension indexers coexisting with instance indexers on types such as `List[T]` and `Dictionary[K, V]`.
- **Static extension properties and methods**: static properties (`Type.Prop`, `Type.Prop = v`) and static methods (`Type.Method(...)`) declared inside C# 14 extension blocks, including generic receiver blocks (`List[int32].EmptyList`).

Precedence, accessibility, and diagnostics match normal CLR members:

- Instance members and instance indexers on the receiver type always take precedence over imported extension properties and indexers.
- Writing a read-only extension property reports `GS0127`; reading a write-only extension property reports `GS0158`; reading or writing an extension indexer without the required accessor reports `GS0116`.
- Ambiguous imported extension properties and indexers report `GS0160`.
- Compiler-synthesized grouping (`<G>$...`) and marker (`<M>$...`) nested types are hidden from user-visible type lookup and `SemanticModel.LookupMembers`.
- Internal extension holders and internal extension members require `[InternalsVisibleTo]` friendship with the consuming assembly.

## Native protocol contract boundary

Native protocols are distinct from nominal interfaces and `adapt`. The admitted
profile is metadata-aware G# to G# with finite, canonical conformance evidence.
It does not admit general foreign export, runtime shape discovery, plugins or
Go translation.

The first backend represents `P` as a marked public CLR interface when `P` is
public. Internal sealed typed entry classes implement the selected protocols
and retain mutable typed saved storage. Successful views preserve that entry;
ordinary concrete tests recover its payload rather than test the carrier.
Dispatch is typed forwarding, not reflection, an argument array or universal
invocation. The original concrete class/struct does not nominally implement `P`.

Public native signatures and public typed `Create`, `Matches` and `Recover`
support methods are real CLR ABI. Their generated support types, protocol and
payload signature types must be accessible. The support names are compiler
machinery, not a source packing API. Reference assemblies preserve their
signatures and assembly evidence; import never requires usable bodies or the
private entry layout.
Internal protocols, private payloads and private-capability support members do
not become public canonical records. Public native signatures cannot expose
inaccessible contract types.

`AssemblyMetadata("GSharp.NativeProtocols", ...)` contains schema
`6b105e95-6860-496a-9acb-d81bc250a275/1`, paired with
`GSharp.NativeProtocolFeature` and `CompilerFeatureRequired("GSharp.NativeProtocols.v1")`.
The canonical JSON records exact assembly-qualified source/protocol identities,
symbolic slot signatures including nullability/ref kinds, declaration revision,
public exact selected targets, receiver convention, retaining-entry storage,
typed support signatures, and finite positive/negative coverage. Metadata
tokens are binary-local lookup details, never persistent identities.

Imports validate required fields, schema, visibility/authority, signatures,
coverage, support methods and canonical origins. Identical reexports retain the
origin record. Conflicting origins and missing/stale/malformed/unsupported
evidence diagnose `GS0629`; a later extension cannot rebind an old target.
A new capability absent from an old producer's coverage is **unknown**, not a
known negative. Keep the origin and required contract assemblies referenced.

Reads and public entry parameters validate presence/evidence before native
access or dispatch, including unused parameters. Required foreign null/default
and unknown carrier implementations fail explicitly, rather than fabricating a
payload or yielding a capability mismatch. Typed factories reject null class
payloads; recovery checks entry identity before accessing saved storage.
Compiler markers are cooperative diagnostics, **not CLR security or universal
foreign-language enforcement** against arbitrary IL or reflection. Non-aware
tools can see the public CLR contracts; that visibility does not admit their
use as a general foreign API.
Calls carrying native arguments or returns require a nongeneric, feature-marked
method and validated assembly evidence. An assembly marker alone is not an
admitted method contract.
Imported conversion, unary and binary operators use this same member-level
admission check, including lifted operators. Native-bearing exception transport
is not admitted through either throw form.
The same admission check applies to imported property/indexer accessors.
Native-bearing field reads/writes also require a marked owning type and validated
assembly evidence; ordinary CLR fields cannot become an unmarked native export.
Native-bearing imported constructors and base initializers remain unproved and
diagnose explicitly. Source native-bearing auto-properties, including
synthesized data-primary properties, are rejected until their required
initialization and hostile setter/getter boundaries are implemented.
Public contract accessibility is checked recursively through containers and
property signatures. Slot metadata uses canonical structural shapes with
separate nullability flags, including same-assembly nullable types, tuples and
arrays; reference imports do not rely on their source-time CLR placeholders.
Fixed-length array slot positions are not admitted: the current CLR vector
signature does not carry their length. Public conformance also requires an
effectively public selected witness owner; internal-only conformance can use an
internal owner. When an unrelated public capability cannot export that internal
witness, that incidental capability remains unknown, not negative evidence.
Nominal interfaces with native-bearing static fields carry a storage marker too.
Annotated imported array elements retain native dependencies,
and named/anonymous delegate and generic-container checks include saved native
state rather than only direct protocol positions.
Native-bearing method-group/function captures are gated too: an ordinary
delegate's `Target` would erase that state to `object`. Checked direct calls do
not require that unproved delegate boundary.

## Explicit interface implementations

G# uses an interface qualifier clause to implement a CLR interface member
without exposing it as an ordinary class member:

```gsharp
// hide-start
interface IText {
    func Format() string;
}
interface IDebugText {
    func Format() string;
}
// hide-end
class Formatter : IText, IDebugText {
    func (IText) Format() string -> "text"
    func (IDebugText) Format() string -> "debug"
}
```

The forms are `func (IFace) M(...)`, `prop (IFace) P T`,
`prop (IFace) this[...] T`, and `event (IFace) E T`. A qualifier may be a
qualified or constructed generic interface type. Static interface methods and
properties use the same clause inside `shared`. Emission uses CLR `MethodImpl`
rows and private final virtual accessors, so calls dispatch through the selected
interface exactly as they do for C# explicit implementations.

## Delegates, function literals, and method groups

A G# function literal can convert to a compatible CLR delegate type, including named delegate types and the standard `Action[...]`, `Func[...]`, and `Predicate[...]` families. Method groups can convert to delegates when the target delegate signature is known. Delegate values and G# function values can also widen to `System.Delegate` and `System.MulticastDelegate`.

```gsharp
import System

var handler = func(sender object, e EventArgs) {
    Console.WriteLine("called")
}
```

Every driver uses emitted IL for these conversions.

Typed iteration over `Delegate.GetInvocationList()` casts each existing
delegate to the typed binding. An incompatible delegate instance throws
`InvalidCastException`; the iteration does not create an adapter.

## Events

CLR and G# events use `+=` to subscribe and `-=` to unsubscribe. The right-hand side must be convertible to the event delegate type.

```gsharp
import System

var domain = AppDomain.CurrentDomain
domain.ProcessExit += func(sender object, e EventArgs) {
    Console.WriteLine("process exiting")
}
```

Event accessors on user types are declared with the G# `event` member form; imported CLR events bind through reflection metadata. A closure in an instance member can subscribe to or unsubscribe from an accessible event using its captured `this`.

## Operator overloads and conversions

Implicit conversions between imported generic types compare the actual type
arguments, including open type parameters and nested generic arguments. Sharing
the same reflection representation does not make two type arguments compatible.

Imported CLR operator overloads and conversion operators participate in binding. User-defined G# operator declarations use receiver or in-body syntax and map to CLR `op_*` names for emit and interop. Compound-assignment operators (`operator +=`, `-=`, `*=`, and related forms) are void instance members with exactly one parameter; they mutate the receiver in place and interoperate with the corresponding C# operator metadata.

An applicable conversion from a non-nullable value `Token` to a reference
`Box` also accepts `Token?` by lifting: a nil operand produces `Box?` nil
without calling the operator, and a present operand calls it once. This
applies to explicit `Box(value)` / `Box?(value)` casts and contextual implicit
conversions into a nil-accepting target; a non-nullable `Box` destination still
requires a non-null result. The operand is evaluated once. A source-declared
G# or imported CLR operator accepting `Token?` itself is an ordinary
conversion, not this lift; it receives nil, controls its own result, and
takes precedence over the lift of an operator accepting `Token`. Imported nullable-value operands and results are matched using their actual
`Nullable<T>` signature, not erased to `T`. Their declared reference-result or
value-result nullability remains part of the conversion contract.

```gsharp
class Vec {
    var X int32
    var Y int32
}

func (v Vec) operator +(other Vec) Vec {
    return Vec{X: v.X + other.X, Y: v.Y + other.Y}
}
```

Built-in primitive operators remain table-driven and do not rely on imported operator metadata.

## Attributes and annotations

G# uses Kotlin-style annotation syntax for CLR attributes:

```gsharp
@Obsolete("use NewName")
func OldName() {
}

@Attribute
class Trace {
}
```

Annotation names resolve either to the exact type name or to the conventional `Attribute` suffix form. Use-site targets include `field`, `param`, `return`, `type`, `method`, `property`, `event`, `module`, `assembly`, and `genericparam`. Arguments must be compile-time constants supported by CLR attribute metadata. `@Attribute` is declaration sugar for attribute classes and implies a `System.Attribute` base class.

On a named delegate, annotations target the delegate type by default. Use `@return:` to annotate the return parameter of its CLR `Invoke` method. Parameter annotations remain on `Invoke` parameters. Attribute usage and constructor validation apply to each target. Delegate parameter and return `@MarshalAs` annotations are encoded on the corresponding `Invoke` parameter rows.

Compiler-synthesized attributes such as `CompilerGenerated`, `Extension`, `AsyncStateMachine`, `Nullable`, and `NullableContext` are reserved. `@DllImport` opts a function into P/Invoke (see [Unmanaged interop (P/Invoke)](#unmanaged-interop-pinvoke) below); the historical blanket-rejection at `GS0211` no longer fires.

Imported CLR types, constructors, and members decorated with a non-optional `System.Runtime.CompilerServices.CompilerFeatureRequiredAttribute` (`IsOptional == false`) are checked against the compiler features `gsc` enforces (`RefStructs`, `GSharp.NativeProtocols.v1`, and `GSharp.NativeStorage.v1`). Any unsupported required feature—such as C# 15 `ClosedClasses` on constructors, `RequiredMembers` on constructors without `[SetsRequiredMembers]`, or unknown future features—reports `GS0644`. When `CompilerFeatureRequiredAttribute` appears only on constructors (as in C# 15 closed classes), referencing the type and calling its unmarked methods remain allowed while instantiation and derivation are rejected.

### C# 15 closed hierarchies (`IsClosedTypeAttribute`)

`gsc` imports C# 15 closed class hierarchies marked with `System.Runtime.CompilerServices.IsClosedTypeAttribute` across both reflection and handle-backed metadata:

- Exhaustive `switch` expressions and statements over an imported closed class (or a type parameter constrained to one) do not require a `default` arm when every possible direct or transitive closed subtype in the defining assembly is covered. Missing variants report `GS0177` (switch expression) or `GS0178` (switch statement).
- Exhaustiveness obeys C# 15 closed-hierarchy semantics: closedness is non-transitive (an open intermediate subtype must be covered directly), inaccessible concrete subtypes prevent exhaustiveness without a `default` arm unless `[InternalsVisibleTo]` grants access, zero-subtype closed classes require covering the base or `default`, and generic closed hierarchies filter out impossible subtype instantiations while conservatively requiring coverage when an in-scope type parameter leaves a subtype unspeakable.
- Cross-assembly derivation from an imported `[IsClosedType]` class is rejected with `GS0181` even if its constructors do not carry `[CompilerFeatureRequired("ClosedClasses")]`.

When targeting a framework whose reference assemblies define `System.Runtime.CompilerServices.IsClosedTypeAttribute` (`net11.0+`), `gsc` emits `[IsClosedTypeAttribute(DerivedTypes = ...)]` on abstract `sealed class` bases and payload-bearing `enum` base classes (which are emitted `abstract`) and stamps `[CompilerFeatureRequired("ClosedClasses")]` on their constructors. C# 15 consumers receive exhaustive switch analysis and cross-assembly derivation rejection over G# closed hierarchies, while concrete (non-abstract) G# `sealed class` types remain directly constructible across assemblies.

### C# 15 union types (`UnionAttribute` / `IUnion`)

`gsc` imports C# 15 union types marked with `System.Runtime.CompilerServices.UnionAttribute` (including `union U(T1, T2);` declarations, custom `[Union]` structs/classes, generic unions, `IUnionMembers` member providers, and non-boxing `HasValue` / `TryGetValue` accessors) across both reflection and handle-backed metadata:

- **Implicit union conversions**: an expression implicitly converts to an imported union `U` (or `U?` for a struct union) when a standard implicit conversion reaches a unique best case parameter type via `U`'s single-parameter constructor (by-value or `in`) or `IUnionMembers.Create` factory method. Exact/standard conversions and user-defined conversion operators (`op_Implicit` / explicit `op_Explicit` casts) take precedence over union conversions, and ambiguous case conversions are rejected.
- **Pattern matching**: `is`, `switch` expressions, and `switch` statements unwrap imported union scrutinees (`U`, `U?`, `U!`) for type, declaration, typed property, constant, relational, and `nil` patterns while evaluating the scrutinee once. When accessible non-boxing `TryGetValue(out T)` or `HasValue` members exist on the union-defining type, `gsc` emits calls to them instead of boxing through `Value`. Patterns matching the union type itself (`case _ is U:`) and untyped property patterns (`{ Value: ... }`) match the union carrier directly.
- **Exhaustiveness**: `ExhaustivenessAnalyzer` treats imported union types as exhaustive discriminants (type parameters constrained to a union class are not treated as unions, per C# 15 rules). Covering every case type makes a `switch` exhaustive without `default`; nullable or platform discriminants (`U?`, `U!`) and unions with nullable or platform case types also require `case nil:`. Missing cases report `GS0177` (switch expression) or `GS0178` (switch statement).

### Scoped conditional symbols

`@DefineSymbol("NAME")`, `@UndefineSymbol("NAME")`, `@If(predicate)` / `@file:If(predicate)`, and `@defined("NAME")` control compile-time symbol state and semantic conditional inclusion without emitting CLR custom attributes or runtime variables. Calls to imported or source `@Conditional("NAME")` methods observe the effective symbol state at each call site.

Supply compilation-wide base symbols with repeatable `/define:DEBUG,TRACE` or `/d:FEATURE` compiler switches, or through MSBuild's `<DefineConstants>DEBUG;TRACE;FEATURE</DefineConstants>` property in `.gsproj` files. The raw compiler defines no symbols implicitly; symbol changes invalidate incremental compilation, and the language server reads the same response-file symbols. `cs2gs` preserves source-file conditional-call symbol state when migrating C# code.

See [Scoped conditional symbols and conditional inclusion](./spec.md#scoped-conditional-symbols-and-conditional-inclusion) for the normative specification and [Declarations and packages](../guide/declarations-and-packages.md#scoped-conditional-symbols-and-conditional-inclusion) for usage examples.

## By-ref pointers (`&` / `*` / `*T`)

G# has a managed by-ref surface that lets you call CLR methods with `ref`, `out`, and `in` parameters. It is implemented end-to-end in binding and emit: taking the address of a local and passing it to a `ref`/`out` parameter compiles to `ldloca` and runs.

| Surface | Meaning |
| --- | --- |
| `&x` | Address-of: produces a managed pointer to the lvalue `x`, used to pass `ref` / `out` / `in` arguments. |
| `*p` | Dereference: reads or writes through a managed pointer `p`. |
| `*T` | The managed-pointer (by-ref) type, equivalent to C#'s `ref T` at a parameter or local level. |

Taking an address with `&` requires an lvalue — a local, parameter, field, or array element. The address-of operand is what makes the argument flow by reference at the call site, so `&` is written explicitly at CLR `ref`/`out`/`in` call sites:

```gsharp
import System

var result = 0
var ok = Int32.TryParse("42", &result)
if ok {
    Console.WriteLine(result)
}
```

The same `&` form drives any `ref`/`out` BCL API, for example `Interlocked.CompareExchange`:

```gsharp
import System
import System.Threading

var counter = 0
Interlocked.CompareExchange(&counter, 1, 0)
Console.WriteLine(counter)
```

`out` variables need not be definitely assigned before the call: passing `&result` at an `out` position is allowed even when `result` was never written, and after the call the variable is considered definitely assigned. Variables passed at a `ref` (not `out`) position must already be definitely assigned.

A by-ref-like `out` result can borrow storage from a return-only input, including a temporary supplied to an `in` parameter. The result cannot outlive that storage. A return-only input can flow into a return value or an `out` result, but not into a value written through a `ref` parameter.

At the CLR metadata level, `*T` maps to `ELEMENT_TYPE_BYREF` — a managed reference, the same encoding as C#'s `ref T` — and not to `ELEMENT_TYPE_PTR` (an unmanaged pointer). No unmanaged-pointer semantics (arithmetic, pinning, `fixed`) are implied.

### Limitations

The by-ref surface is deliberately scoped to managed references for CLR interop. The following are out of scope today: unmanaged pointers, pointer arithmetic, and `unsafe` blocks. By-ref returns from G# functions (`func f(...) ref T`) use diagnostics `GS0248`–`GS0255`, and the `scoped` parameter modifier is wired up. The full Roslyn-style `ref-safe-to-escape` / `safe-to-escape` two-level escape analysis is not implemented. V1 uses a simpler rule: by-ref values cannot escape their declaring scope, and a `scoped` parameter cannot be returned.

### Diagnostics

| Diagnostic | Reported when |
| --- | --- |
| `GS9001` | `&` is applied to a non-lvalue expression. |
| `GS9002` | A `ref`/`out`/`in` argument is missing the required `&` at the call site. |
| `GS9003` | A variable is passed at a `ref` (not `out`) position before being definitely assigned. |
| `GS9004` | A by-ref value would escape its declaring scope (captured in a lambda, returned, or stored in a field). |
| `GS9005` | `&` is applied to a constant. |
| `GS9006` | A pointer (`*T`) type is used as a field type. |

## Spans and `ref struct` types

G# can consume CLR `ref struct` types — most importantly `System.Span[T]` and `System.ReadOnlySpan[T]` — as ordinary stack-only locals, parameters, and fields. This surface builds on the by-ref machinery above.

A by-ref-like (`ref struct`) value carries `System.Runtime.CompilerServices.IsByRefLikeAttribute` and is stack-only: the CLR forbids any use that would let it reach the heap. G# enforces this with **`GS0219`** — boxing or converting it to a reference type, storing it in a non-`ref struct` field, capturing it in a closure, hoisting it into an `async`/iterator state machine, using it as a generic type argument, or declaring it at top level in a library compilation are all rejected. In executable top-level statements, by-ref-like bindings live in entry-point local slots on `<Main>$` rather than `<Program>` static fields, so top-level span bindings work directly, while referencing them from declared functions or lambdas reports `GS9004` and stack-only REPL bindings never persist across submissions.

### Span element access

A `Span[T]` / `ReadOnlySpan[T]` indexer returns a managed pointer (`ref T` / `ref readonly T`). Reading an element in rvalue position **auto-dereferences** the ref return to the pointee `T` (you do not write `*`), and a `Span[T]` element write `s[i] = v` stores through the returned `ref T`:

```gsharp
import System

func sumSpan(values []int32) int32 {
    var s ReadOnlySpan[int32] = values   // []T -> ReadOnlySpan[T] implicit conversion
    var total = 0
    var i = 0
    for i < s.Length {
        total = total + s[i]             // read auto-dereferences ref readonly int32 -> int32
        i = i + 1
    }
    return total
}

func writeBack(values []int32) int32 {
    var s Span[int32] = values
    s[0] = 100                           // store through the ref int32 from get_Item
    s[2] = 300
    return s[0] + s[1] + s[2]
}
```

A `ReadOnlySpan[T]` element is `ref readonly T`, so writing through it is a hard error — **`GS0226`** (`s[0] = 1` on a `ReadOnlySpan[T]`); reading it is always allowed. Auto-dereference is the same general rule for every ref-returning CLR member (indexers, `ref` property getters, ref-returning methods): **ref returns auto-dereference in rvalue position; taking an address still requires `&`.**

An imported `ref` field on a CLR `ref struct` also auto-dereferences. If C# declares `public readonly ref int Value`, `box.Value = 42` changes the referenced integer, not the field's reference. A `ref readonly` field permits reads and readonly borrows, but not writes through the reference. G# cannot declare a `ref` field or replace the reference in an imported field. Property patterns on imported `ref` fields are not supported.

Evaluate a suspending value before selecting a borrowed assignment target or argument. A borrowed reference cannot stay live across an `await`, a suspending channel receive, or another suspension point.

### Slice-to-span conversion

A `[]T` slice converts implicitly to `Span[T]` / `ReadOnlySpan[T]` (via the BCL's `op_Implicit`) at local initialization **and** in argument position, so a slice flows straight into a span-typed BCL or user API without an explicit cast.

### Closed generic value-type fields

A user `ref struct` may embed a **closed** constructed generic value-type field, such as a span:

```gsharp
import System

ref struct Window {
    var data ReadOnlySpan[int32]
}

func firstLen(w Window) int32 {
    return w.data.Length
}
```

Such a field is emitted with its real layout (`valuetype ReadOnlySpan<int32>`, never as `System.Object`), and instance-member calls on the field receiver take its address correctly. Under the reified emit, all generic shapes — open and closed, value and reference — carry real metadata, so the value-type field path is the same path everything else takes.

### Limitations

`@UnscopedRef` (`System.Diagnostics.CodeAnalysis.UnscopedRefAttribute`) is supported on a struct instance member — a `func`, a `prop`, or an indexer — and lets that member return a reference into its own instance state. It requires `import System.Diagnostics.CodeAnalysis`, because it is a real attribute type and is emitted to CLR metadata, so a C# consumer of the assembly sees the same contract gsc enforced. Without it, `return ref this.<field>` reports `GS0589`.

Interface members may declare `@UnscopedRef`. An interface implementation may add it only when its matched slot also has the attribute; otherwise `GS0590` reports the mismatch, following C#'s one-way CS9102 contract. This applies to every interface slot, including ordinary by-value methods and property accessors; C# checks interface attribute compatibility independently of the scoped ref-safety relevance gate. Overrides use that narrower relevance gate, so an ordinary value-returning struct override such as `ToString` may carry the otherwise inert attribute. The reverse is legal in both cases: an implementation may omit the attribute from an annotated slot and keep its receiver scoped. Explicit implementations are checked against the slot they explicitly implement, so a same-signature plain member cannot mask their contract. Imported method, property, getter, and setter metadata participates in the same rule, including symbolic constructed generic interfaces. A default interface body makes a replacement optional, but any replacement that exists is still contract-checked.

`@UnscopedRef` on a class member, a `shared` member, a receiver-clause (extension) function, or a free function reports `GS0590`. On parameters, it is the escape hatch for the implicit ref scope of `out`, `ref`, and `in` parameters; it is invalid on a by-value or explicitly `scoped` parameter. For imported CLR signatures, gsc applies those implicit defaults only when the declaring module carries `RefSafetyRulesAttribute(11)`; markerless modules retain their legacy, unscoped by-reference contracts, while explicit `ScopedRef` and `UnscopedRef` metadata is preserved. G# does not yet emit `RefSafetyRulesAttribute`, so a C# consumer of G# output applies legacy ref-safety rules rather than treating the parameter annotation as the same updated cross-assembly contract. Parameter-level scoped-contract mismatches and interface-to-interface contract redeclarations remain unsupported.

The following remain out of scope: the full Roslyn data-flow precision beyond the implemented caller/function/return-only parameter scopes; open generic value-type `ref struct` fields (`ref struct Buffer[T] { data ReadOnlySpan[T] }`); `stackalloc` and other span-*creation* primitives; and a lowercase `span[T]` alias (spans are imported CLR types `Span[T]` / `ReadOnlySpan[T]`, requiring `import System`).

## Generics interop

Imported generic types and methods use G# bracket syntax:

```gsharp
import System.Collections.Generic

var xs = List[int32]()
```

G# emits **reified CLR generic metadata** end-to-end: constructed generic types and methods become honest `TypeSpec`/`MethodSpec` blobs, type-argument inference for imported open generic methods is supported, and variance markers and constraints in G#'s own type parameter model round-trip as `GenericParam` variance flags and `GenericParamConstraint` rows. User-declared generic types (`data struct Box[T]`, `class Pair[A, B]`, generic interfaces, generic delegates) carry the matching `GenericParam` rows on their `TypeDef`, signatures over `T` encode `Var(idx)`, generic-method signatures use `MVar(idx)`, and closed CLR generics that mention an in-scope type parameter (`List[T]`, `Dictionary[string, T]`) emit as real `GenericInstantiation` blobs. C# / F# consumers see `GetGenericArguments()` return the type parameters, `GetField` / `GetMethod` return the parameter type, and there is no `box`/`unbox.any` at the call/access boundary. Closed constructed generic *value* types (e.g. `ReadOnlySpan[int32]`, `Nullable[int32]`) in field position have always carried their real layout (see [Spans and `ref struct` types](#spans-and-ref-struct-types)) and continue to do so.

## Interpolated strings and formatting

Interpolated string literals are sigil-free in G# — holes (`$name`, `${expr}`, `${expr,alignment:format}`) live inside ordinary `"…"` strings — but their lowering is CLR formatting interop. The target type drives which formatting type is used:

- By default an interpolated string lowers to `System.Runtime.CompilerServices.DefaultInterpolatedStringHandler`. The handler is a `ref struct`, so value-typed holes are appended without boxing, and the result is materialized with `ToStringAndClear()`.
- When the contextual target type is `System.IFormattable` or `System.FormattableString`, the string lowers to `FormattableStringFactory.Create(format, args)` instead of an eager `string`. Formatting is deferred, so the caller chooses the culture via `ToString(IFormatProvider)`. This applies in `let`/`return`/cast contexts and when the interpolation is passed directly as an argument to a `FormattableString` parameter.
- A parameter annotated with `[InterpolatedStringHandler]` receives the handler value directly, and `[InterpolatedStringHandlerArgument]` forwarding is honored when the handler constructor requests additional arguments.

```gsharp title="samples/InterpolatedStringFormattable.gs"
import System
import System.Globalization

func renderInvariant(fs FormattableString) string {
    return fs.ToString(CultureInfo.InvariantCulture)
}

let total = 1234.5
let qty = 7
let fs FormattableString = "amount: ${total:N2} (x${qty,4})"

Console.WriteLine(fs.ToString(CultureInfo.InvariantCulture))
Console.WriteLine(fs.ToString(CultureInfo.GetCultureInfo("de-DE")))
```

Alignment (`,4`) and format (`:N2`) clauses are preserved in the synthesized composite format string, so the same `FormattableString` renders differently under different cultures. The grammar and diagnostics for holes are documented in the [language specification](./spec.md#string-literals).

## Unmanaged interop (P/Invoke)

A `;` at the place of the body marks a function as having no managed body; when the function carries an `@DllImport("libname", ...)` annotation, the binder treats it as a P/Invoke stub and the emitter produces a CLR `PinvokeImpl` MethodDef row, an `ImplMap` row pointing at the deduplicated `ModuleRef` for `libname`, and (when requested) the `SetLastError` / `ExactSpelling` / charset / calling-convention bits.

```gsharp
package P
import System
import System.Runtime.InteropServices

@DllImport("libc", EntryPoint: "strlen", CharSet: CharSet.Ansi)
func NativeStrLen(text string) nint;

@DllImport("libc", EntryPoint: "open", SetLastError: true)
func NativeOpen(path string, flags int32) int32;

Console.WriteLine(NativeStrLen("Hello, world!"))     // prints 13
var fd = NativeOpen("/no/such/file", 0)
Console.WriteLine(Marshal.GetLastWin32Error())      // POSIX errno propagated through the CLR
```

### Attribute knobs

| Name | Type | Default | Notes |
| --- | --- | --- | --- |
| Library name (positional) | `string` | required | The unmanaged library to resolve (passed to `dlopen` / `LoadLibrary`). |
| `EntryPoint` | `string` | function name | Native symbol to resolve. |
| `CharSet` | `System.Runtime.InteropServices.CharSet` | `Ansi` | Governs how `string` parameters and return values are marshalled. |
| `SetLastError` | `bool` | `false` | When `true`, the CLR captures `GetLastError` / `errno` and exposes it via `Marshal.GetLastWin32Error`. |
| `CallingConvention` | `CallingConvention` | `Winapi` | Maps to `MethodImportAttributes.CallingConvention*`. |
| `ExactSpelling` | `bool` | `CharSet == Auto` | When `false`, the CLR may probe for an `A`/`W` suffix. |
| `PreserveSig` | `bool` | `true` | When `false`, an HRESULT return becomes a thrown exception (COM-style). |
| `BestFitMapping` | `bool?` | unspecified | Tri-state best-fit mapping override. |
| `ThrowOnUnmappableChar` | `bool?` | unspecified | Tri-state unmappable-character behavior override. |

### Supported v1 marshalling types

Every primitive integer (`int8`/`16`/`32`/`64`, `uint8`/`16`/`32`/`64`), `nint`/`nuint`, `float32`/`float64`, `bool`, `char`, `string` (governed by `CharSet`), single-element `*T` byref-style pointers (where `T` is primitive), and slices of primitives. Anything outside this set is rejected at bind time with `GS0323`.

### Diagnostics

`GS0322`–`GS0329` cover every malformed P/Invoke shape — missing library name, body present, unsupported marshalling type, unsupported function shape (async / generic / extension / `shared` / ref-returning), bad `CharSet` / `CallingConvention` / `EntryPoint` values, and `;` body without `@DllImport`. The historical `GS0211` blanket-rejection is retired. See the [Diagnostics reference](./diagnostics.md) for the full table.

### Source-generator-shaped P/Invoke (`@LibraryImport`)

The modern `@LibraryImport(...)` attribute is the source-generator-shaped sibling of `@DllImport`. The syntax is identical (`;`-bodied `func`, attribute on the declaration), but the emitter generates an explicit managed marshalling stub (outer wrapper) that calls a hidden blittable inner P/Invoke. The runtime never auto-marshals at the unmanaged boundary, which makes the resulting assemblies AOT-friendly and verifiable under `ilverify`.

Unlike C#, G# does not use a Roslyn-generated partial method to implement `@LibraryImport`. Declare the `;`-bodied method **without** `partial`, including inside a `shared` block of a class. A C#-style `partial func` with no implementing part reports GS0609 and tells you to remove `partial`.

```gsharp
package P
import System
import System.Runtime.InteropServices

@LibraryImport("libc", EntryPoint: "getpid")
func GetPid() int32;

@LibraryImport("libc", EntryPoint: "strlen", StringMarshalling: StringMarshalling.Utf8)
func NativeStrLen(text string) nuint;

Console.WriteLine(GetPid())
Console.WriteLine(NativeStrLen("Hello, world!"))     // prints 13
```

| Name | Type | Default | Notes |
| --- | --- | --- | --- |
| Library name (positional) | `string` | required | Same `ModuleRef` cache as `@DllImport`. |
| `EntryPoint` | `string` | function name | Native symbol to resolve. |
| `SetLastError` | `bool` | `false` | Threaded through to the inner blittable P/Invoke. |
| `StringMarshalling` | `System.Runtime.InteropServices.StringMarshalling` | required when a `string` is present (GS0344) | `Utf8` or `Utf16`. `Custom` is rejected with GS0343 in v1. |
| `StringMarshallingCustomType` | `Type` | reserved | Accepted only with `Custom`, which v1 rejects. |

Knobs that exist on `@DllImport` but **not** on `@LibraryImport` (matching the BCL surface): `CharSet` (superseded by per-call `StringMarshalling`), `CallingConvention` (overridden via the separate `[UnmanagedCallConv]` attribute in C#; not exposed in v1), `PreserveSig`, `BestFitMapping`, `ThrowOnUnmappableChar`.

Method-level `@SuppressGCTransition` and
`@DefaultDllImportSearchPaths(...)` are emitted on the hidden inner P/Invoke,
where the runtime observes them, and not on the managed outer wrapper. Other
method attributes remain on the outer method.

The diagnostics unique to `@LibraryImport` are GS0342 (mixing with `@DllImport`), GS0343 (invalid `StringMarshalling`), and GS0344 (string surface — parameter or return — without `StringMarshalling`). A `string` return type is supported: the outer stub materializes the managed string via `Marshal.PtrToStringUTF8`/`PtrToStringUni` and treats the returned native buffer as non-owning. The existing GS0322–GS0329 codes continue to apply where relevant. See the [Diagnostics reference](./diagnostics.md) for the full table.

### Struct and class marshalling (`@StructLayout` / `@FieldOffset`)

A `struct` or `class` declaration carries an optional `@StructLayout(LayoutKind.Sequential)` or `@StructLayout(LayoutKind.Explicit)` annotation; an explicit-layout type's fields each carry an `@FieldOffset(N)` annotation. Both attributes are CLR *pseudo-custom attributes* — the runtime reconstructs them at reflection time from the `ClassLayout` and `FieldLayout` metadata-table rows, so the emitter writes those rows directly and skips the normal `CustomAttribute` encoding (decompilers therefore see exactly one `[StructLayout]` per type, not two).

```gs
// hide-next-line
import System.Runtime.InteropServices
@StructLayout(LayoutKind.Sequential)
struct Point {
    var X int32
    var Y int32
}

@StructLayout(LayoutKind.Explicit, Size: 8)
struct LargeInteger {
    @FieldOffset(0) var LowPart  uint32
    @FieldOffset(4) var HighPart int32
    @FieldOffset(0) var QuadPart int64
}

@DllImport("libc", EntryPoint: "some_native")
func AcceptPoint(p Point) int32;
```

Supported `LayoutKind` values: `Sequential` (default for blittable structs) and `Explicit`. `LayoutKind.Auto` is rejected (GS0346) because the CLR may reorder fields, which breaks the bit-for-bit ABI contract. `Pack` and `Size` are accepted as named arguments and forwarded to the `ClassLayout` row when present. `CharSet` selects the type's CLR string-format flags for both structs and classes. `Pack` must be 0, 1, 2, 4, 8, 16, 32, 64, or 128; `Size` must be non-negative (GS0649).

A struct or class appearing in a P/Invoke signature must be *blittable*: every field is a primitive integer/float, an `nint` / `nuint`, a pointer (`*T`), or a blittable nested struct. `bool`, `char`, `string`, `decimal`, slices, sequences, and unannotated classes are non-blittable in v1; the binder reports GS0349 with the offending type's name. Field marshalling metadata does not make a non-blittable type blittable.

Classes are special-cased: a `class` must carry an explicit `@StructLayout(LayoutKind.Sequential|Explicit)` annotation before it can appear in a P/Invoke signature (the default class layout is `Auto`), and even then it can only flow *by reference* — using a class as a P/Invoke return type is rejected with GS0351. Return a struct or `nint` instead.

The diagnostics introduced by this feature are GS0346 (invalid `LayoutKind`), GS0347 (missing `@FieldOffset` on an explicit-layout field), GS0348 (`@FieldOffset` on a non-explicit type), GS0349 (non-blittable type in a P/Invoke signature), GS0350 (invalid `@FieldOffset` value), and GS0351 (class as P/Invoke return type). See the [Diagnostics reference](./diagnostics.md) for the full table and worked examples.

### Byref parameters (`ref` / `out` / `in`)

The runtime marshals the byref slot as a managed pointer `T*` to the unmanaged callee — the canonical shape for libc APIs that write a result through an out-pointer (`time(time_t *)`, `clock_gettime(int, struct timespec *)`, `pipe(int [2])`, `posix_memalign(void **, size_t, size_t)`).

```gs
package P
import System
import System.Runtime.InteropServices

@DllImport("libc", EntryPoint: "time")
func native_time(ref t int64) int64;

var t = 0L
var rc = native_time(ref t)
Console.WriteLine(rc == t)   // True
```

The pointee type `T` must be blittable. Accepted pointees: the blittable primitives (`int8`–`int64`, `uint8`–`uint64`, `nint`, `nuint`, `float32`, `float64`) and `@StructLayout(LayoutKind.Sequential|Explicit)`-annotated structs whose fields are all blittable. Rejected pointees: `bool`, `char`, `string`, `object`, `decimal`, slices, sequences, classes (which already flow by reference), and nullable value types (`T?`) — each produces the new GS0352 diagnostic with a tailored message. Non-blittable struct pointees continue to use GS0349 because the remediation ("add `@StructLayout` / fix field blittability") is identical to the by-value struct case.

The `ref string` case in particular needs an explicit `ref nint` + `Marshal.PtrToStringUTF8` / `Marshal.StringToCoTaskMemUTF8` round trip — the runtime cannot infer the unmanaged encoding (or the buffer-ownership contract) for a byref string slot. `ref bool` / `ref char` likewise need an explicit `ref uint8` (POSIX) or `ref int32` (Windows) declaration plus user-side widening, because the unmanaged width of `BOOL` / `char` depends on the surrounding `@MarshalAs` — accepting a byref slot silently would produce inconsistent bit-widths across platforms.

Both `@DllImport` and `@LibraryImport` support byref parameters with no additional knobs. The `@LibraryImport` outer/inner stub pair forwards the byref slot through both halves — no allocation or free is required for byref-blittable parameters since the address is the caller's managed slot. Byref parameters mix freely with `string` parameters in `@LibraryImport`: the string still routes through the existing CoTaskMem allocate / free in the outer wrapper's `try / finally`, while the byref slot flows straight through.

The retired GS0326 ("ref/out/in parameter is not supported") no longer fires for ref-kind parameters; the diagnostic remains the umbrella for the other unsupported function shapes (async, generic, instance, extension, `shared`, ref-return).

### Function-pointer marshalling

P/Invoke supports passing managed callbacks and raw unmanaged function pointers across the P/Invoke boundary. Two complementary shapes are supported:

**Shape A — delegate types** annotated with `@UnmanagedFunctionPointer(CallingConvention.Cdecl)`. The G# delegate is passed by value; the runtime synthesizes a stable C-ABI thunk via `Marshal.GetFunctionPointerForDelegate`.

```gs
package P
import System
import System.Runtime.InteropServices

@UnmanagedFunctionPointer(CallingConvention.Cdecl)
delegate Int64Comparer(a nint, b nint) int32;

@DllImport("libc", EntryPoint: "qsort")
func native_qsort(base nint, nmemb nint, size nint, cmp Int64Comparer) void;
```

**Shape B — raw function pointers** spelled `unmanaged[Cdecl] (T1, T2, ...) -> R`. Encoded as `ELEMENT_TYPE_FNPTR` in the metadata blob; at runtime the value is an address-sized integer (interconvertible with `nint`). This is the right shape for declaring callbacks at the bare metal — e.g. a `dlsym` return slot, or a P/Invoke parameter that the caller already holds as a `nint`.

```gs
package P
import System
import System.Runtime.InteropServices

@DllImport("libc", EntryPoint: "dlsym")
func native_dlsym(handle nint, name string) unmanaged[Cdecl] () -> void;
```

Supported calling conventions are `Cdecl`, `Stdcall`, `Thiscall`, `Fastcall`, plus the open CLR model (`unmanaged[Cdecl, SuppressGCTransition] (T) -> R`). The bracketed slot after `unmanaged` is optional: bare `unmanaged (T) -> R` uses the platform-default unmanaged convention. Returning a managed delegate from a P/Invoke is rejected (GS0355) because the runtime cannot infer the lifetime contract; use Shape B or `nint` + `Marshal.GetDelegateForFunctionPointer` instead.

In an `unsafe` context, `&Method` obtains an unmanaged pointer to a static `@UnmanagedCallersOnly` method. The method and its containing type must be non-generic; `ref`, `in`, `out`, reference-type and non-blittable signature values are rejected (GS0648). Use raw pointers for reference-like arguments. The method's `CallConvs` specifies its convention; an omitted list uses the platform default. The pointer can be passed directly to a parameter with a matching signature and convention. A method without the attribute instead produces a managed function pointer. Do not call a managed callback through a pointer with `SuppressGCTransition`: the runtime must transition back to managed code.

Managed function pointers preserve imported `ref`, `in`, `out`, and `ref readonly` parameter contracts. These contracts must match when converting between pointer types. A call through a pointer with a `ref` or `ref readonly` return auto-dereferences the result, just like a ref-returning method; readonly and lifetime restrictions still apply.

Callback values are checked against the CLR's no-marshalling boundary, not the C# `unmanaged` constraint: for example, `bool`, `char`, and nullable values are rejected even though C# may accept them in a callback declaration. Nullable fields, including nullable enums, are rejected in callback structs. A `decimal` value is supported directly, but not as a field of a callback struct. Source and imported struct fields must have compatible marshalling metadata; a `char` field is supported when its layout or field metadata selects Unicode. Generic struct instances retain their definition fields' marshalling annotations and validate them against substituted field types. They also retain the definition's Unicode layout. Open generic field annotations are encoded on the definition; compatibility checks use substituted types at interop boundaries. A `char` field with `CharSet.Auto` and no explicit Unicode override is rejected because its behavior depends on the runtime platform.

To call through an address you obtain at run time (`NativeLibrary.GetExport`, `GetProcAddress`, `vkGetInstanceProcAddr`), convert it with `cast[T]` and call the result directly (the call emits `calli`):

```gs
import System
import System.Runtime.InteropServices

unsafe func Main() {
    let address = NativeLibrary.GetExport(NativeLibrary.Load("libc.so.6"), "getpid")
    let getpid = cast[unmanaged[Cdecl] () -> int32](address)
    Console.WriteLine(getpid() == Environment.ProcessId)
}
```

`cast[T](address)` is an unchecked reinterpretation of the address, and also accepts `nuint`, the fixed-size integers and pointers; `nint(fp)` converts back. `address as (unmanaged[Cdecl] () -> int32)?` is a type test rather than a conversion: a function pointer has no runtime type of its own, so it tests whether the value is a `System.IntPtr` (always true for a `nint` operand, false for a `nuint`). Prefer `cast[T]`.

**GC lifetime contract (Shape A).** The CLR keeps the delegate rooted only for the duration of `Marshal.GetFunctionPointerForDelegate` + the inner native call. The caller is responsible for holding an explicit reference to the delegate for as long as the native side might call back; the canonical pattern is to assign the delegate to a local or field and end the scope with `GC.KeepAlive(<delegate>)`.

The diagnostics introduced by this feature are GS0353 (missing `@UnmanagedFunctionPointer`), GS0354 (unknown calling convention) and GS0355 (delegate return). GS0356 (missing `[CC]` slot) is retired.

### Per-parameter `@MarshalAs` overrides

Per-parameter `@MarshalAs(UnmanagedType.…)` overrides on P/Invoke declarations. Without `@MarshalAs`, each parameter is marshalled using the implicit rule for its G# type (`string` ⇒ `LPSTR` per `CharSet`, `bool` ⇒ `BOOL`, `[]T` ⇒ `LPArray`, …). `@MarshalAs` lets you opt the parameter into a different unmanaged form — typically a Windows `…W` Unicode entry-point, a modern UTF-8 C API, or a C function that takes an `int`-sized boolean flag.

```gs
package P
import System.Runtime.InteropServices

@DllImport("user32", EntryPoint: "MessageBoxW")
func MessageBoxW(
    hWnd nint,
    @MarshalAs(UnmanagedType.LPWStr) lpText string,
    @MarshalAs(UnmanagedType.LPWStr) lpCaption string,
    uType uint32) int32;

@DllImport("libfoo", EntryPoint: "sum_buf")
func native_sum_buf(
    @MarshalAs(UnmanagedType.LPArray, SizeParamIndex: 1) buf []int32,
    count int32) int64;

@DllImport("libfoo", EntryPoint: "set_flag")
func native_set_flag(@MarshalAs(UnmanagedType.I4) on bool) int32;
```

The compiler encodes `UnmanagedType` values and their marshalling descriptors. `ByValArray` and `ByValTStr` are valid only on fields; `ByValTStr` requires `SizeConst`; `CustomMarshaler` requires `MarshalType` or `MarshalTypeRef`. Array size, array subtype, safe-array subtype, and interface IID parameter index settings are preserved. Invalid type combinations report GS0358.

String overrides require a string native representation or a custom marshaler. Numeric, interface, and function-pointer representations on `string` report GS0358. The reverse also reports GS0358: a string native representation (`LPStr`, `LPWStr`, `LPTStr`, `LPUTF8Str`, `BStr`, `ByValTStr`, `AnsiBStr`, `TBStr`, or `VBByRefStr`) on any type other than `string`.

`[]T`, `[N]T`, and rectangular arrays have CLR array signatures and support array descriptors. `ByValArray` with `SizeConst` gives an array field inline unmanaged storage. A `fixed name [N]T` buffer instead uses an inline value-type backing field; it needs no `ByValArray` annotation. Applying that array-only override to a fixed buffer reports GS0358.

The annotation is a CLR *pseudo-custom* attribute: the binder validates the combination, the emitter writes a `FieldMarshal` table row (ECMA-335 II.23.4) plus `HasFieldMarshal` on the Field or Param row, and no `CustomAttribute` row is added. This matches C#'s `[MarshalAs]` shape exactly and round-trips through `ildasm` / ILSpy.

Managed methods, local function literals, and arrow lambdas use the same parameter descriptor encoding. Use `@field:MarshalAs(...)` on an auto-property or field-like event to annotate its backing field. A field-targeted pseudo-attribute on a member without backing storage reports GS0201. Instance backing fields participate in callback and P/Invoke classification. P/Invoke classification also checks source and imported base-class layouts, including constructed generic bases. Constant-field annotations are validated after the compiler infers the constant type, including constants in shared blocks and interfaces.

Aggregate P/Invoke and unmanaged-callback signatures are validated in a single post-declaration pass, after all type bodies, backing fields, and inferred constant types are complete. Field marshalling descriptors are bound before recursive aggregate checks. Moving an interop declaration before its payload type, including across source files, does not change validation.

**Interaction with `@LibraryImport`.** `@MarshalAs` on a non-string `@LibraryImport` parameter is honoured by writing FieldMarshal rows on both the outer wrapper and the inner P/Invoke parameters. `@MarshalAs` on a `@LibraryImport` *string* parameter is rejected with GS0360 — the function-wide `StringMarshalling:` knob is the canonical per-call lever for string encoding under the source-generator-shaped P/Invoke.

### Return `@MarshalAs` overrides

Use `@return:MarshalAs(...)` to override a P/Invoke return representation.
For example, a native one-byte boolean return needs `U1`; an unannotated `bool` keeps the four-byte `BOOL` default.

```gs
// hide-next-line
import System.Runtime.InteropServices
@DllImport("native")
@return:MarshalAs(UnmanagedType.U1)
func IsReady() bool;
```

The compiler emits `HasFieldMarshal` and the descriptor on the return Param row, whose sequence is zero.
For `@LibraryImport`, both the managed wrapper and the hidden P/Invoke carry the override.
Non-string overrides use the inner P/Invoke's runtime marshaller.
Other return attributes remain on the public method.

Return overrides use the parameter compatibility rules and diagnostics GS0357–GS0360.
`ByValArray` and `ByValTStr` parameter and return forms are rejected with GS0360 because inline representations require fields.
`@LibraryImport` string returns also reject `@MarshalAs`; use the function-wide `StringMarshalling:` setting and its non-owning return policy.
Delegate parameters and returns also carry the declared marshalling descriptors.

The diagnostics introduced by this feature are GS0357 (unsupported `UnmanagedType`), GS0358 (type mismatch), GS0359 (missing required knob), and GS0360 (rejected combination).

## Unsupported interop surface

The following are not yet implemented as source features: source-generated custom string marshallers (`StringMarshalling.Custom`), fixed-size buffers inside marshalled structs, and C#-style `null` literals. Use `nil` for nullable values, import .NET APIs for library functionality, and wrap unsupported marshalling shapes behind a thin C# shim for now. (`string` return types under `@LibraryImport` are supported with a non-owning return policy.)
