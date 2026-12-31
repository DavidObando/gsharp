# ADR-0141: lambda conversions to `Expression[TDelegate]`

- **Status**: Accepted
- **Date**: 2026-07-05
- **Phase**: Phase 9 — language depth / CLR interop
- **Related**: issue [#2130](https://github.com/DavidObando/gsharp/issues/2130)

## Context

G# already supported lambda/func literals targeting delegates and native
function types, but it treated `System.Linq.Expressions.Expression[TDelegate]`
like any other imported generic type. As a result, assignments and call-site
arguments such as:

```gsharp
let selector Expression[Func[Book, int32]] = (b Book) -> b.Id
```

failed with GS0155 / GS0154 instead of producing a runtime expression tree.
That blocked common .NET APIs whose surface is expression-tree based, including
Entity Framework Core fluent mapping APIs (issue #2130).

The compiler also had no expression-tree lowering path at all: no binder
recognition, no legality checks, and no emit-time construction of
`System.Linq.Expressions.Expression.*` nodes.

## Decision

Treat `Expression[TDelegate]` as a first-class lambda target when:

1. the outer type is `System.Linq.Expressions.Expression\`1`, and
2. `TDelegate` is delegate-like (native function type, imported CLR delegate,
   or user-declared named delegate).

The implementation has three parts:

### 1. Target recognition and conversion binding

`MemberLookup` now exposes a single “lambda target shape” probe that accepts:

- G# function types
- named delegates
- imported CLR delegates
- `Expression[TDelegate]`

`ConversionClassifier` uses that probe so a lambda may bind to an
expression-tree target anywhere ordinary implicit argument/assignment
conversions run: local declarations, assignments, returns, and call arguments.

Invalid `Expression[T]` targets report:

| Code   | Message summary |
| ------ | ---------------- |
| GS0474 | `Expression[T]` requires `T` to be a delegate type. |

### 2. Expression-tree restriction validation

Before lowering, the compiler walks the already-bound lambda body and rejects
constructs that do not have a safe `System.Linq.Expressions` representation in
this compiler/runtime surface.

The shared diagnostic is:

| Code   | Message summary |
| ------ | ---------------- |
| GS0473 | Unsupported construct inside an expression-tree lambda. |

The validator currently accepts the expression forms the lowerer can faithfully
materialize and rejects the rest explicitly instead of silently compiling the
wrong program.

Supported inside an expression-tree lambda:

- parameters and captured locals
- literal/default/`typeof`
- field and property access (instance/static)
- imported and user member calls
- array indexing, native map lookups with their normal defaults for missing keys, and CLR/user-defined indexers
- unary and binary operators with an expression-factory equivalent
- conditional `?:`
- null coalescing `??`
- reference / numeric conversions
- `is` type tests and `as`
- object construction, object-initializer member assignments, and array creation
- data copies and their member updates, represented by invocation-time tree
  locals: value types copy existing storage and source data classes call their
  exact virtual clone slot before ordered updates, without fresh construction
- nested lambdas as call arguments:
  - delegate-typed parameters capture a real runtime delegate via `Expression.Constant`
  - `Expression[TDelegate]`-typed parameters recursively lower to nested lambda trees

Explicitly rejected with GS0473:

- nested lambdas that capture an enclosing expression-tree parameter
- statement-bodied lambdas
- async / `await`
- assignment expressions
- imported data-class copy/update blocks (the existing GS0473 boundary is
  retained; source data-class copies carry the bound clone provenance used by
  the expression-tree lowerer)
- tuple literals / tuple assignment shapes
- switch expressions and unsupported pattern forms
- throw expressions
- null-propagation
- discards
- local functions
- `dynamic`
- unsupported by-ref / pointer / unsafe shapes
- collection/list initializer forms (including collection-member initializer
  subforms inside object initializers), map literals, and other constructs
  without a stable expression-tree lowering in this compiler

### 3. Emit-time lowering

A dedicated lowering pass rewrites lambda-to-`Expression[TDelegate]`
conversions into bound calls to `System.Linq.Expressions.Expression` factory
methods. The lowered shape is equivalent to:

1. allocate `ParameterExpression` locals for lambda parameters
2. translate the bound body into `Expression.*` nodes
3. call `Expression.Lambda(...)`
4. cast the resulting `LambdaExpression` to the exact target
   `Expression[TDelegate]`

The lowerer runs after closure boxing so captured locals reuse the existing
capture analysis. The tree reads a captured local from its box field, and
reads a mutable top-level variable from its static field. These reads observe
the current value on each invocation. The tree can embed a read-only top-level
variable as a constant.

Each method call uses the bound method token, including its declaring type and
method type arguments. Optional arguments and expanded variadic arrays use the
arguments supplied by binding. When a call expects an expression tree, its
nested lambda is quoted; a delegate constant uses the bound delegate type.
Arguments retain representation-changing conversions such as boxing. A `nil`
argument uses the parameter type of the selected method.
Call and indexer argument types use the instantiated signature, not the open
declaration or its reflection-time placeholders.

The tree uses the current generic instantiation for `this`. A delegate that
returns an expression tree binds its returned lambda to that tree type,
including when the type uses a parameter of the enclosing function.
This also applies through a nested delegate, tuple, or async result. A runtime
delegate value does not substitute for a tree at any of these positions.
The elements of a tuple literal use the selected parameter's element types.
A void-returning tree can discard the result of a call.

Field access uses the exact bound field, including its declaring type.
A complete struct literal uses `New` and `MemberInit` without calling an
authored parameterless constructor. A partial literal can use zero-initialized
storage; the tree does not assign to a read-only field outside `MemberInit`.
A positional data-class literal uses `New` when the constructor argument
order matches source evaluation order and no argument needs staging for a quote.

Compiler-generated copy/initializer captures use the existing
`Expression.Parameter`, `Expression.Assign`, and `Expression.Block` factories.
Their values are evaluated at invocation time in lexical order, including
spilled inputs immediately preceding a member update. These generated blocks do
not admit authored local declarations, statement-bodied lambdas, or standalone
assignment expressions.

Call-site conversions were also updated so a direct lambda argument can bind to
an `Expression[TDelegate]` parameter the same way a direct delegate argument
already could.

## Consequences

- Positive: G# lambdas can now flow into expression-tree APIs, including the
  direct call/assignment shapes needed by issue #2130.
- Positive: unsupported constructs fail early with dedicated diagnostics rather
  than later with GS0155 or, worse, a malformed tree.
- Positive: closure handling reuses the existing capture pipeline, so
  expression-tree lambdas observe the same captured values as delegate lambdas.
- Negative: the restriction set is intentionally conservative where the current
  runtime/lowering surface lacks a verified representation; unsupported syntax
  is rejected instead of partially lowered.

## Alternatives considered

- **Treat `Expression[TDelegate]` as just another imported generic and rely on
  user-written factory calls.** Rejected: it does not support idiomatic .NET
  APIs and leaves ordinary lambda syntax unusable for a large slice of the
  ecosystem.
- **Lower expression trees directly in the emitter without a dedicated pass.**
  Rejected: the conversion needs whole-expression rewriting, legality checks,
  and closure-aware synthesis before ordinary IL emission.
- **Invent separate capture analysis for expression-tree lambdas.** Rejected:
  the compiler already knows how to box and access captured locals; duplicating
  that logic would drift quickly and risk semantic mismatches.
