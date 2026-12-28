# ADR-0168: Mixed deconstruction and discard bindings

- **Status**: Accepted
- **Date**: 2026-08-18
- **Phase**: Phase 9 — migration ergonomics
- **Related**: ADR-0015 (multi-target assignment), ADR-0032 (deconstruction), ADR-0115 (cs2gs), issue [#3423](https://github.com/DavidObando/gsharp/issues/3423)

## Context

G# supported immutable tuple declarations and assignment into existing storage:

```gs
let (a, b) = Pair()
a, b = Pair()
```

It lacked two C# deconstruction shapes needed by cs2gs:

```csharp
var (a, b) = Pair();
(existing, var fresh) = Pair();
```

The translator therefore introduced `__deconN` locals, then copied each value
into its final destination.

Expression-form C# `using (Open()) { ... }` also needed a resource slot. G#
already parsed `using let _ = Open()`, but `_` was bound as an ordinary local,
so repeated discard declarations collided in one scope.

## Decision

Tuple declarations accept `var` as well as `let`:

```gs
var (a, b) = Pair()
```

Multi-assignment targets may introduce inferred locals with `let` or `var`:

```gs
existing, let fresh = Pair()
var first, existing = 1, 2
```

Fresh targets have no storage components to capture. Existing targets are still
captured left-to-right, then all right-hand values are evaluated once, then
writes and declarations occur left-to-right. New locals enter scope after the
statement. `_` remains a discard.

An ordinary declaration named `_` receives unique hidden storage and never
enters name lookup. Repeated `let _ = ...` and `using let _ = ...` declarations
therefore coexist while preserving initializer evaluation and disposal.

### Reserved discard (issue #6792)

The lexer reserves bare `_`. It never names a variable or member. Use `$_`
to name or refer to an identifier whose semantic name is `_`. The
[language specification](../../website/docs/ref/spec.md#discard) lists the
positions that accept bare `_`.

`_ = expr` evaluates its right-hand side once and discards the result. It uses
the same initializer rules as `let _ = expr`. A type clause still supplies a
target type, and `using let _` still owns a resource.

Existing discard-only forms stay valid and introduce no name. These include
`set(_)`, `func (_ C) M()`, `nameof(List[_])`, typed `catch (_ T)` with or
without a filter, `if let _`, `guard let _`, `while let _`, and
`case let _ = <-channel` or `case let _ = await task`. Both `out var _` and `out let _` are discards.

This is a source break for bare `_` as a constant, fixed binding, tuple element,
label or `goto` target, import or type alias, type parameter, enum member,
property, event, object initializer member, named argument, type, function,
field, primary-constructor parameter that introduces a member, or value
reference. Use `$_` for a real name.
A named call cannot select a discard parameter. cs2gs escapes `_` on a
parameter when a body or named call refers to that parameter.

The inferred declaration spelling remains valid without a warning for now.
After a release supplies discard assignment and the repository pins it, migrate
the repository source. Then warn on inferred `let _` and `var _` declarations
and later make those warnings errors.

## Consequences

- cs2gs emits source-owned names for all-fresh and mixed deconstructions.
- Expression-form `using` emits `using let _` without a synthetic source name.
- Mutable tuple locals no longer require an immutable temp plus copy.
- Existing ADR-0015 ordering, conversion, discard, and storage-target rules stay
  unchanged.
- Nested target tuples and expression-valued deconstruction assignments retain
  their recursive lowering.
