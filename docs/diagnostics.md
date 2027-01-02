# GSharp Diagnostic Reference

Every diagnostic emitted by `gsc` carries a stable `GS####` identifier, a severity level, a human-readable message, and a source location (file, line, column). This document enumerates all identifiers so that project files can suppress or promote them using standard MSBuild properties.

## Discards and empty control blocks

| ID | Severity | Meaning | Remedy |
| --- | --- | --- | --- |
| GS0702 | Warning | An `if`, `else`, `for`, `while`, `catch`, or `finally` statement block contains neither code nor a comment. | Add the missing code, or put a comment inside the braces that explains why the block does nothing. |
| GS0703 | Error | Bare `_` is used as a name or a value outside a discard position. | Use `$_` for an identifier named `_`. |

## Imported attribute support gaps

Attributes on referenced CLR types and members do not necessarily receive the same treatment as attributes on G# source declarations. Imported symbols do not populate the source-bound `Symbol.Attributes` collection, so separate metadata readers provide selected attribute support. G# now enforces source and imported `Obsolete`, `Experimental`, `RequiresUnreferencedCode`, `RequiresDynamicCode`, and `RequiresAssemblyFiles` use sites through that shared query path.

The following inventory accounts for the twelve families in [#5177](https://github.com/DavidObando/gsharp/issues/5177). These are acknowledged gaps, intentionally deferred during imported-metadata parity work, not new compatibility decisions. [ADR-0209 §15 and §20 decision Q4](adr/0209-handle-backed-imported-symbols.md#15-pre-existing-gaps-the-parity-stages-must-not-change-silently) defer behavior changes until after stage 7, in separate PRs. This documentation does not enable them.

Attribute names below omit the `Attribute` suffix.

| Imported attribute | Current support and gap |
| --- | --- |
| `Obsolete` | Source and imported obsolete-use diagnostics are supported, including the attribute's error form. The compiler-generated compatibility marker on imported by-ref-like types is not a deprecation. |
| `RequiredMember` | Imported required fields and properties do not cause missing-initialization diagnostics when constructing their type. |
| `SetsRequiredMembers` | Imported constructor annotations do not participate in required-member validation; that imported validation is itself missing. |
| `CompilerFeatureRequired` | Enforced across imported CLR types, constructors, and members: non-optional unsupported features (such as C# 15 `ClosedClasses`) report GS0644; attributes with `IsOptional = true` are ignored. Imported required-member construction is checked separately (GS0651). |
| `Dynamic` | The imported marker does not enable C# dynamic binding; the underlying CLR signature remains available. |
| `ParamCollection` | Partial: an overload-check guard recognizes the imported marker, but CLR variadic expansion still requires a one-dimensional array marked `ParamArray`. Imported non-array params collections do not gain element expansion. |
| `InlineArray` | The imported marker does not supply C# inline-array indexing or conversions. Ordinary CLR member access is separate. |
| `Experimental` | Source and imported use sites report the attribute `DiagnosticId`. A matching declaration annotation suppresses the use site. |
| `OverloadResolutionPriority` | The imported priority does not affect overload selection. Other overload rules still apply. |
| `CallerMemberName`, `CallerFilePath`, `CallerLineNumber`, `CallerArgumentExpression` | Omitting an optional imported argument uses its declared default, not the caller's member, path, line, or argument expression. |
| `CollectionBuilder` | The imported marker does not select a custom collection builder. Other collection construction paths are separate. |
| `DefaultMember` | The imported name does not select indexers. Indexed CLR properties are discovered separately, so imported indexers are not generally unsupported. |

Source variadic collection carriers can emit `ParamCollection`; their source-call packing support does not establish imported params-collection support. Likewise, importing an attribute class for use in a source annotation does not establish support for its semantics on imported declarations. This table does not mean that all CLR attributes are ignored.

Implementation boundaries: [`KnownAttributes.TryGetUseSiteAttribute`](../src/Core/CodeAnalysis/Binding/KnownAttributes.gs) reads bound attributes; [`ClrOverloadResolution.IsParamsArrayParameter`](../src/Core/CodeAnalysis/Binding/OverloadResolution/ClrOverloadResolution.gs) handles imported array params; [`StatementBinder`](../src/Core/CodeAnalysis/Binding/StatementBinder.NarrowingLoops.gs) contains the `ParamCollection` overload guard; [`NativeProtocolMetadata`](../src/Core/CodeAnalysis/Symbols/NativeProtocolMetadata.gs) reads G# feature markers; [`MemberLookup`](../src/Core/CodeAnalysis/Binding/MemberLookup.gs) discovers indexed properties.

## Attribute-driven use-site diagnostics

| ID | Severity | Meaning | Remedy |
| --- | --- | --- | --- |
| Attribute `DiagnosticId` | Error | Use of a source or imported declaration marked `ExperimentalAttribute`. | Replace the experimental API, or use it only from a declaration with the same experimental `DiagnosticId`; `NoWarn`, editorconfig, and scoped suppression also apply. |
| IL2026 | Warning | A `RequiresUnreferencedCodeAttribute` member was used while trim analysis is enabled. | Avoid the member or place the call in a similarly annotated or `UnconditionalSuppressMessage`-suppressed scope. |
| IL2067 | Warning | A parameter of the current function is passed to a `DynamicallyAccessedMembers`-annotated parameter whose requirements its own annotation does not cover, while trim analysis is enabled. | Annotate the source parameter with at least the target's member types, or suppress with `UnconditionalSuppressMessage`. |
| IL2070 | Warning | A parameter of the current function is the receiver of a `DynamicallyAccessedMembers`-annotated method (for example `Type.GetMethods`) and its annotation does not cover the requirements. | Annotate the source parameter with at least the required member types, or suppress with `UnconditionalSuppressMessage`. |
| IL2072 | Warning | The return value of a call is passed directly to a `DynamicallyAccessedMembers`-annotated parameter and the called method's return annotation does not cover the requirements. | Annotate the source method's return with `@return:DynamicallyAccessedMembers(...)`, or suppress with `UnconditionalSuppressMessage`. |
| IL2075 | Warning | The return value of a call is the direct receiver of a `DynamicallyAccessedMembers`-annotated method (for example `Pick().GetMethods()`) and the called method's return annotation does not cover the requirements. | Annotate the source method's return with at least the required member types, or suppress with `UnconditionalSuppressMessage`. |
| IL3050 | Warning | A `RequiresDynamicCodeAttribute` member was used while AOT analysis is enabled. | Avoid the member or place the call in a similarly annotated or suppressed scope. |
| IL3002 | Warning | A `RequiresAssemblyFilesAttribute` member was used while single-file analysis is enabled. | Avoid the member or place the call in a similarly annotated or suppressed scope. |

The attribute-driven IDs use normal diagnostic configuration. `EnableTrimAnalyzer`, `EnableAotAnalyzer`, and `EnableSingleFileAnalyzer` control the IL warnings and infer the same defaults as C# from `PublishTrimmed`, `PublishAot`, `IsTrimmable`, `IsAotCompatible`, and `PublishSingleFile`. IL2067, IL2070, IL2072 and IL2075 are advisory (ADR-0241): the build reports them only when the source is a bare parameter of the current function or the return value of a call written directly as the argument or receiver (methods declared under `System`, which include the ILLink intrinsics, and generic source methods are not classified), so a clean build does not mean a clean trimmed publish. For the `System.Type` reflection methods that take `BindingFlags` (for example `GetConstructors(BindingFlags)` and `GetMethod(string, BindingFlags)`), the `this` requirement comes from a constant flags argument, as in ILLink: `BindingFlags.Public` requires only the public member types. When the build cannot prove the flags value, it uses the metadata annotation, which can report a warning that ILLink does not report. ILLink remains authoritative. `@SuppressDiagnostic`, `/nowarn`, `.editorconfig` and `/gsdiag` silence only the build copy; a `RequiresUnreferencedCode` scope or `UnconditionalSuppressMessage` silences both.

## Fixed-array ABI imports (ADR-0210 F1)

| Code | Severity | Meaning | Remedy |
| --- | --- | --- | --- |
| GS0630 | Error | A marked fixed-array contract has an unsupported revision/unsafe boundary, missing/incompatible canonical owner, malformed shape, unreadable/ambiguous relationship metadata or contradictory element nullability. | Reference the matching SDK-owned V1 definitions and correct producer metadata. Lengths must be 0-32 with canonical balanced children and identical element positions. Interface/base clauses, type/method constraints and inherited public signatures retain receiver-projected annotations. Resolve contradictory paths to one fixed-bearing interface; do not substitute arrays or lookalike carriers. |

This validates explicitly marked CLR contracts; it does not enable the planned
value lowering of ordinary source `[N]T`.

## Native CLR span aliases (ADR-0211)

| Code | Severity | Meaning | Remedy |
| --- | --- | --- | --- |
| GS0631 | Error | Invalid native CLR span alias: wrong arity or element type, a shadowed readonly form, unavailable core-library span types, a nullable constructor target, or an unsupported allocation literal. | Use one heap-storable element type and a target core library providing CLR spans. If `span` is shadowed, use `System.ReadOnlySpan[T]` explicitly. Construct a non-nullable CLR span; use existing CLR span constructors, not native collection allocation syntax. |
| GS0632 | Error | Invalid UTF-8 span literal, unsupported literal form, invalid decoded Unicode scalar, lossy source decoding, unavailable target span helpers, or a constant initializer. | Use adjacent lowercase `u8"..."`, valid text escapes, and a target core library with `RuntimeHelpers.CreateSpan` and readonly span slicing. Use literal-only `+` explicitly; the span value is not a metadata constant. |
| GS0633 | Error | `'ref'` or `'out'` modifier on an indexer parameter. | Use `'in'` for a readonly-by-reference indexer parameter, or pass the parameter by value; `'ref'` and `'out'` are not valid on indexer parameters. |

## Native protocols (ADR-0205)

| Code | Severity | Meaning | Remedy |
| --- | --- | --- | --- |
| GS0629 | Error | Unsupported native protocol declaration, payload/signature/escape, absent required initialization, or unknown/invalid/incompatible canonical evidence. | Use the admitted nongeneric synchronous by-value core and exact accessible witnesses; initialize required storage, reference the canonical origin/contracts and matching implementation/ref metadata. Unknown evidence is not negative conformance. |

## Immutable byte strings (ADR-0204)

| Code | Severity | Meaning | Remedy |
| --- | --- | --- | --- |
| GS0627 | Error | Native byte strings require a matching immutable `Gsharp.Runtime.Values` runtime. | Reference the matching SDK runtime; CLR text and mutable arrays are never fallback representations. |
| GS0628 | Error | A byte literal has a malformed escape/scalar, or its source file was decoded with replacement. | Use exact `\xHH` byte escapes or valid scalar escapes and save source in a valid BOM-selected Unicode encoding. |

## Native slices (ADR-0190)

| Code | Severity | Meaning | Remedy |
| --- | --- | --- | --- |
| GS0600 | Error | Native slices require compatible `Gsharp.Runtime.Values` support and the .NET 10 target. | Use the matching SDK runtime reference; no fallback to arrays occurs. |
| GS0601 | Error | Invalid native-buffer type, element, sharing conversion or literal shape. | Supply one heap-storable element type, preserve element nullability when sharing, and use positional literal elements (`AppendRange` for ranges). |
| GS0602 | Retired | Selected native slice elements can be reconstructed across suspension. | Use GS0604 and reference-liveness diagnostics for borrows that cannot cross suspension. |
| GS0603 | Error | A store requires writable elements but its descriptor is `readonly slice[T]`. | Use a writable alias or explicitly clone; readonly views are not deep immutable copies. |

## Persistent managed references (ADR-0188)

| Code | Severity | Meaning | Remedy |
| --- | --- | --- | --- |
| GS0604 | Error | Invalid persistent-reference type, origin, permission, initialization, scoped escape, or suspension of a temporary borrow. | Use an admitted GC-owned location and compatible runtime; initialize non-null handles on every path, weaken permissions explicitly, and evaluate suspending values before borrowing. Unknown borrowed storage is never copied into a replacement location. |

## Capturing rich objects and structural adaptation (ADR-0189)

| Code | Severity | Meaning | Remedy |
| --- | --- | --- | --- |
| GS0605 | Error | A rich anonymous field with an omitted type has no unambiguous heap-storable inferred type. | Add an explicit field type; `nil`, untyped lambdas/method groups, cycles, and ref-like values are not widened to `object`. |
| GS0606 | Error | `adapt[I](source)` cannot produce a complete exact forwarding plan. | Supply an interface target and a non-null admitted source whose accessible public instance members exactly match every required slot. Static abstract/virtual members and operators require a separate design. |

## Severity levels

| Level | Meaning |
|-------|---------|
| **Error** | Compilation cannot succeed; `gsc` exits with code 1. |
| **Warning** | Compilation succeeds; `gsc` exits with code 0 unless `/warnaserror` is in effect. |
| **Info** | Informational; never affects the exit code. |

## Suppressing and promoting diagnostics

`gsc` accepts the following command-line flags (all also available via the `Gsharp.NET.Sdk` MSBuild SDK through the matching MSBuild properties):

| Flag | MSBuild property | Effect |
|------|-----------------|--------|
| `/nowarn:<ids>` | `<NoWarn>` | Suppress the listed IDs. Ordinary compiler errors cannot be suppressed; attribute-driven error IDs such as Experimental diagnostics can be disabled. |
| `/warnaserror` | `<TreatWarningsAsErrors>true</TreatWarningsAsErrors>` | Promote every warning to an error. |
| `/warnaserror+:<ids>` | `<WarningsAsErrors>` | Promote only the listed IDs to errors. |
| `/warnaserror-:<ids>` | — | Exempt the listed IDs from a global `/warnaserror`. |

IDs may be given as `GS0001`, `0001`, or the bare integer `1`; all three forms are equivalent.

### Source-level, scoped suppression (ADR-0175)

The flags above are whole-compilation. To turn an analyzer diagnostic, or a
compiler **warning**, off for one declaration or one range of statements,
annotate the source with `@SuppressDiagnostic`:

```
@SuppressDiagnostic("GSA0005")
func RewriteFieldAssignmentExpression(node BoundFieldAssignmentExpression) BoundExpression {
    // GSA0005 is suppressed here, and nowhere else.
}

func Elsewhere() {
    @SuppressDiagnostic("GSA0005", "GSA0007") {
        // suppressed only inside these braces
    }

    // still reported here
}
```

The annotation is compiler-intrinsic: it names no type, needs no assembly
reference, and is never written to metadata. Its scope is the span of the
declaration or block it precedes; nesting adds identifiers and never removes
them. An argument that is not a constant string shaped like a diagnostic ID is
reported as [GS9305](#analyzer-host-diagnostics-gs9300gs9319-reserved).

Since issue #4422 the same scopes also filter the compiler's own `GS####`
diagnostics, in gsc, the language server and every `EmitResult`, but only
warnings: as with C#'s `#pragma warning disable`, a compiler error cannot be
suppressed. The check uses the diagnostic's own severity before `/warnaserror`
promotion, so a suppressed warning stays suppressed under
`<TreatWarningsAsErrors>`. cs2gs emits `@SuppressDiagnostic("GS0612")` where it
drops a C# `!` from a by-reference argument (`ref x!`), and for a
`#pragma warning disable CS8600`/`CS8601`/`CS8604`/`CS8620` region that covers a whole
declaration.

**Example `.gsproj` snippet:**
```xml
<PropertyGroup>
  <!-- suppress a noisy warning -->
  <NoWarn>GS0168</NoWarn>
  <!-- treat a specific warning as an error -->
  <WarningsAsErrors>GS0176</WarningsAsErrors>
</PropertyGroup>
```

> **`GS####` vs `GSA####`.** The `GS####`/`CS2GS####` identifiers in this
> document are emitted by `gsc`/`cs2gs` about **user** G# code. They are
> distinct from the internal `GSA####` Roslyn analyzers that police the
> compiler's own C# source (field-token resolution, imported-type identity,
> reflection-cache lifetime). Those are a build-time developer gate on this
> repository, not user-facing language diagnostics — see
> [internal-analyzers.md](./internal-analyzers.md).

## Structured diagnostic properties (`DiagnosticPropertyKeys`)

Selected binding diagnostics populate `Diagnostic.Properties` with stable string keys defined on `GSharp.Core.CodeAnalysis.DiagnosticPropertyKeys` so tooling can inspect binding facts without parsing message text. Diagnostics without structured payloads keep an empty, non-null `Properties` bag.

| Key constant | Property key | Diagnostic IDs | Value |
| --- | --- | --- | --- |
| `DiagnosticPropertyKeys.MissingName` | `MissingName` | `GS0125`, `GS0130`, `GS0158`, `GS0159` | Unresolved variable, function, or member name. |
| `DiagnosticPropertyKeys.ReceiverSpanStart` | `ReceiverSpanStart` | `GS0158`, `GS0159`, `GS0154` | Zero-based start offset of the receiver expression in source text (invariant decimal integer), when a receiver expression exists. |
| `DiagnosticPropertyKeys.ReceiverSpanLength` | `ReceiverSpanLength` | `GS0158`, `GS0159`, `GS0154` | Character length of the receiver expression in source text (invariant decimal integer), when a receiver expression exists. |
| `DiagnosticPropertyKeys.ReceiverType` | `ReceiverType` | `GS0158`, `GS0159`, `GS0154` | Source-compatible display string of the receiver type (for example `Widget`, `Widget?`, `string`, `System.Collections.Generic.List[int32]`). |
| `DiagnosticPropertyKeys.ReceiverTypeId` | `ReceiverTypeId` | `GS0158`, `GS0159`, `GS0154` | Documentation ID (`T:...`) of the receiver type when available. |
| `DiagnosticPropertyKeys.CalleeName` | `CalleeName` | `GS0154` | Simple name of the target function, method, constructor, or indexer. |
| `DiagnosticPropertyKeys.CalleeDisplay` | `CalleeDisplay` | `GS0154` | Formatted display signature of the target callee (for example `Inner.Format(int32)` or `Point.init(int32, int32)`). |
| `DiagnosticPropertyKeys.CalleeSymbolId` | `CalleeSymbolId` | `GS0154` | Documentation ID (`M:...`, `P:...`, or `T:...`) of the target callee when available. |
| `DiagnosticPropertyKeys.CandidateOverloads` | `CandidateOverloads` | `GS0154` | Newline-separated candidate overload signatures in deterministic ordinal order when candidates are known. |
| `DiagnosticPropertyKeys.ParameterName` | `ParameterName` | `GS0154` | Target parameter name. |
| `DiagnosticPropertyKeys.ExpectedType` | `ExpectedType` | `GS0154` | Expected parameter type display string. |
| `DiagnosticPropertyKeys.ActualType` | `ActualType` | `GS0154` | Actual argument type display string. |
| `DiagnosticPropertyKeys.LookupPosition` | `LookupPosition` | `GS0125`, `GS0130` | Zero-based source offset where name lookup failed (invariant decimal integer), suitable for `SemanticModel.LookupSymbols(position)`. |
| `DiagnosticPropertyKeys.ScopeKind` | `ScopeKind` | `GS0125`, `GS0130` | Enclosing lexical scope kind: `Function`, `Method`, `Constructor`, `Type`, `Package`, or `Global`. |
| `DiagnosticPropertyKeys.EnclosingScope` | `EnclosingScope` | `GS0125`, `GS0130` | Display name of the enclosing function, method, constructor, type, or package when available. |
| `DiagnosticPropertyKeys.EnclosingScopeId` | `EnclosingScopeId` | `GS0125`, `GS0130` | Documentation ID (`M:...`, `T:...`, or `N:...`) of the enclosing scope symbol or package when available. |

## Diagnostic catalogue

### Lexer diagnostics (GS0001–GS0005)

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0001 | Error | Bad character input. | Source contains a character that is not part of the GSharp alphabet (e.g. `` ` ``). |
| GS0002 | Error | Unterminated comment. | A `/*` that has no matching `*/`. |
| GS0003 | Error | Unterminated string literal. | A `"` that has no closing `"` before end-of-line or end-of-file. |
| GS0004 | Error | Invalid number literal. | `9999999999999999999` is out of range for `int`. |
| GS0005 | Error | Unexpected token. | Parser expected one token kind but found another (e.g. missing `)` or `;`). |

### Binder / semantic diagnostics (GS0100–GS0189)

> **Enum exhaustiveness.** Enum switches cover named constants only.
> `[Flags]` does not add unnamed bit combinations as required switch arms.
> This rule is identical for imported CLR enums and source-declared enums.
> If a switch expression receives a value that matches no arm, compiled and interpreted execution fail with `Unmatched switch expression value.` instead of producing a default value.

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0100 | Error | Not all code paths return a value. | A non-void function is missing a `return` on some branch. |
| GS0101 | Error | Parameter already declared. | Two parameters share the same name. |
| GS0102 | Error | Symbol already declared. | A variable or function name is used twice in the same scope. |
| GS0103 | _Retired_ | Previously: a same-package receiver clause on a non-aggregate type (enum, interface, non-struct alias) was rejected. Every receiver clause is now an extension regardless of the receiver's owning package or kind, so any receiver type is now valid; this diagnostic is no longer emitted. | — |
| GS0104 | Error | Reserved; not currently emitted. Zero-field `data class`/`data struct` declarations are supported with trivial equality/hash/ToString/copy semantics and no synthesized `Deconstruct`. | — |
| GS0105 | Error | `inline struct` requires exactly one field. | `inline struct Foo { a int; b int }` has two fields. |
| GS0106 | Error | `inline` cannot be combined with `data`. | `inline data struct Foo { … }` is not legal. (Historical: the `record` keyword was removed by; pre-removal this diagnostic also covered `inline record`.) |
| GS0107 | Error | `inline struct` cannot be combined with `open`. | `open inline struct Foo { … }` is not legal. |
| GS0108 | Error | Inline struct synthesised member conflicts with an explicit declaration. | An `inline struct` auto-generates certain member names that cannot be re-declared. |
| GS0109 | Error | `record` was an alias for `data struct` and could not be combined with `data`. GS0307 replaces this on legacy sources. | `data record Foo { … }` — use `data struct Foo` or `data class Foo`. |
| GS0110 | Error | Empty enum declaration. | `enum Color {}` — an enum must have at least one member. |
| GS0111 | Error | Duplicate enum member. | Two members in the same `enum` share a name. |
| GS0112 | Error | Undefined enum member. | `Color.Purple` where `Purple` is not a declared member of `Color`. |
| GS0113 | Error | Undefined type. | A type name referenced in code does not exist. |
| GS0114 | Error | Invalid array length. | Array length must be a non-negative integer literal. |
| GS0115 | Error | Array literal length mismatch. | `[3]int{1, 2}` — literal has 2 elements but length is 3. |
| GS0116 | Error | Type is not indexable. | `x[0]` where `x` is `bool` or another type with no array/slice/map element access and no CLR indexer. Arrays, slices, maps, CLR indexers, and `Span[T]` / `ReadOnlySpan[T]` are all indexable. |
| GS0117 | Error | Invalid argument type for a built-in function. | `len(42)` — `len` cannot be applied to an `int`. |
| GS0118 | Error | A `try` statement requires at least one `catch` or `finally` clause. | `try { f() }` with no `catch` or `finally`. |
| GS0119 | Error | Type is not disposable. | `using x = Foo()` where `Foo` provides no public `Dispose()` method. |
| GS0120 | Error | Invalid `break` or `continue`. | `break` used outside of a loop. |
| GS0121 | Error | Invalid `return`. | `return` used outside of a function. |
| GS0122 | Error | Void function cannot return an expression. | `return 42` inside a function declared without a return type. |
| GS0123 | Error | Missing return expression. | `return` with no value inside a function that returns `int`. |
| GS0124 | Error | Expression must have a value. | A void call used in a value position (e.g. `x = fmt.Println()`), or an untyped local whose initializer never produces a value (`let a = throw e`, `let a = if c { return 1 } else { return 2 }`). |
| GS0125 | Error | Variable not defined. | `x` referenced before being declared. |
| GS0126 | Error | Name is not a variable. | `len = 5` — `len` is a function, not a variable. |
| GS0127 | Error | Variable is read-only. | Assignment to a `const` or `let`-bound name. |
| GS0128 | Error | Unary operator not defined for type. | `!42` — `!` is not defined for `int`. |
| GS0129 | Error | Binary operator not defined for types. | `true + 1` — `+` is not defined for `(bool, int)`. |
| GS0130 | Error | Undefined function. | A call to a function name that was never declared. |
| GS0131 | Error | Name is not a function. | `x()` where `x` is an `int` variable. |
| GS0132 | Error | `await` has no enclosing function to make suspending. | `await someTask` where no enclosing function exists. A plain `func` may await: the await is a suspension point that colours the awaiting function — see GS0574/GS0575/GS0576 for the positions that reject it. |
| GS0133 | Error | Expression is not awaitable. | `await 42` — `int` is not a `Task` or `Task[T]`. |
| GS0134 | Error | Expression is not async-enumerable. | `await for x in 42` — `int` does not implement `IAsyncEnumerable[T]`. |
| GS0135 | Error | `async` modifier in a type clause is only valid before `sequence[T]`, `(T) -> R`, or `func(...)`. | `async int` in a type position. |
| GS0136 | Error | `yield` outside an iterator function. | `yield return 1` in a function that returns `int`, not `sequence[int]`. |
| GS0137 | Error | `go` operand is not a call expression. | `go x + 1` — only function calls may follow `go`. |
| GS0138 | Error | `defer` operand is not a call expression. | `defer x + 1`. |
| GS0139 | Error | Receive operator `<-` requires a channel. | `<-42`. |
| GS0140 | Error | Send operator `<-` requires a channel on the left. | `42 <- x`. |
| GS0141 | Error | `close` requires a channel operand. | `close(42)`. |
| GS0142 | Error | `select` with no cases. | `select {}` is unreachable. |
| GS0143 | Error | `select` has more than one `default` arm. | Two `default:` arms inside one `select`. |
| GS0144 | Error | Wrong number of arguments to function. | `f(1, 2)` when `f` requires three arguments. |
| GS0145 | Error | Variadic parameter is not the last parameter. | `func f(a ...int, b string)`. |
| GS0146 | Error | Variadic parameter only allowed on top-level function declarations. | Variadic parameter on a closure or method. |
| GS0147 | Error | Too few arguments for variadic function. | Calling a variadic function with fewer than the minimum required arguments. |
| GS0148 | Error | Generic function or type has the wrong number of type arguments. A non-generic type in a type position reports GS0149; a non-generic function, method, function value, or type in a call, construction, or conversion position reports GS0643. | `f[int, string]()` when `f` takes only one type parameter, or `Op[int32, int32]()` when `Op` and `Op[T]` coexist. |
| GS0149 | Error | Type is not generic (type positions). Reported wherever type arguments appear on a non-generic type reference: type annotations and clauses (`var p Plain[int32]`), `typeof`, `default`, `cast`, base types, generic constraints, type aliases, and static-member type receivers (`Plain[int32].Make()`, `System.String[int32].Empty`). Call, construction, and conversion positions report GS0643 instead. | `int[string]`, `var p Plain[int32]`, `Plain[int32].Make()` — type accepts no type arguments. |
| GS0150 | Error | Type-parameter variance position violation. | A covariant type parameter used in a contravariant position. |
| GS0151 | Error | Type argument inference failed. | The compiler could not infer a type argument from the call arguments. |
| GS0152 | Error | Type argument does not satisfy constraint. | `f[MyStruct]()` where `MyStruct` does not implement the required interface constraint. |
| GS0153 | Error | Constraint is neither an interface, a class, nor a type parameter. | A generic type-parameter constraint must be an interface (any interface — sealed or not, generic or not;), a base class, or another type parameter (`[TBase, TDerived TBase]`, C#'s `where TDerived : TBase`); a value type such as a struct or enum is rejected. |
| GS0154 | Error | Wrong argument type. | A free, instance, extension, or shared call argument has no permitted conversion to its parameter type. When the only mismatch is inner reference nullability on an array (`[]T` vs `[]T?`, `[N]T` vs `[N]T?`) or an invariant generic container (`List[T]` vs `List[T?]`, `map[K, V]` vs `map[K, V?]`), GS0154 explains the invariance rule (an intentional soundness difference from C#, where `string[]` converts to `string?[]` without a warning) and suggests a covariant read-only view (`IReadOnlyList[T?]` / `IEnumerable[T?]`), matching element nullability, or copying. |
| GS0155 | Error | Cannot convert type. | Outside call-argument matching, no built-in or user-defined conversion exists; use a compatible value or an API that performs the transformation (for example, `Parse`/`TryParse` for text). When the only mismatch is inner reference nullability on an array or invariant generic container (for example `let xs []string? = nonNullStrings` or `let ys List[string?] = listOfStrings`), GS0155 explains why mutable containers are invariant in element nullability (unlike C#) and suggests `IReadOnlyList[T?]` / `IEnumerable[T?]`, declaring the source with matching element nullability, or copying. |
| GS0156 | Error | Cannot convert implicitly; explicit conversion exists. | `var x int32 = 3.14` — write `var x int32 = int32(3.14)` to apply the available explicit conversion. |
| GS0157 | Error | Cannot find type (possibly missing import). | A package-qualified type name that resolves to nothing. |
| GS0158 | Error | Cannot resolve member access. | A field, property, or event access does not resolve, or its nullable receiver lacks valid non-null narrowing. |
| GS0159 | Error | Cannot resolve function call. | A function name does not resolve, or its nullable receiver lacks valid non-null narrowing. |
| GS0160 | Error | Ambiguous overload. | A call that matches more than one overload equally well, whether the candidates are source (user-written) or imported overloads (Roslyn CS0121; #6807 retired the source-only GS0266). Generic candidates are filtered against their `where`-constraints; the constraint-disjoint case usually resolves to one candidate, but two candidates with mutually-incomparable constraint specificity remain ambiguous and report this code. |
| GS0161 | Error | `copy`/`with` receiver is not a `data struct`. | `.copy(…)` used on a plain `struct`. |
| GS0162 | Error | Named arguments only supported for `data struct` `.copy(…)`. | Named arguments passed to a regular function. |
| GS0163 | Error | Deconstruction field count mismatch. | `let (a, b) = p` where `p` is a `data struct` with three fields. |
| GS0164 | Error | Deconstruction requires a tuple, `data struct`, or accessible `Deconstruct` method. | Deconstruction attempted on a type without a supported deconstruction shape. |
| GS0165 | Error | Top-level statements may appear in at most one package per compilation. | Two or more `package` declarations in a single compilation each contain top-level statements. |
| GS0166 | Warning | Top-level statements conflict with an explicit `Main` function. | Both top-level statements and a `func Main()` are present; TLS wins and the explicit `Main` is shadowed. |
| GS0167 | Error | Multi-assignment target/value count mismatch. | `a, b = 1, 2, 3` — three values for two targets. |
| GS0168 | Error | `fallthrough` must be the last statement of a `switch` case body. | `fallthrough` followed by more statements in the same case body (a trailing `fallthrough` is legal Go-style control flow). |
| GS0169 | Error | Duplicate `default` arm in `switch`. | Two `default:` arms inside one `switch` statement. |
| GS0170 | Error | Switch case value is not a constant expression. | `case x:` where `x` is a mutable variable. |
| GS0171 | Error | Switch case type is incompatible with the switch expression. | `switch (s) { case 42: }` where `s` is `string`. |
| GS0172 | Error | Property pattern requires a struct or class value. | A property pattern `{ Field: value }` applied to a non-struct/class type. |
| GS0173 | Error | Undefined field on type. | Accessing a struct field that was never declared. |
| GS0174 | Error | Relational pattern operator not defined for type. | `case > 5:` where the switched type doesn't support `>`. |
| GS0175 | Error | List pattern requires an array or slice. | List pattern `[a, b]` applied to a non-array/slice value. |
| GS0176 | Error | Switch expression is missing a `default` arm. | A `switch` expression that cannot be proven exhaustive and has no `default`. |
| GS0177 | Error | Switch expression on enum is not exhaustive. | One or more named enum constants not covered and no `default` arm. |
| GS0178 | Error | Switch statement on enum is not exhaustive. | One or more named enum constants not covered and no `default` arm. |
| GS0179 | Error | Switch expression arm type mismatch. | Different arms of a `switch` expression produce incompatible types. |
| GS0180 | Error | Accessibility modifier not allowed here. | `pub` or `priv` used on a local variable or inside a function body. |
| GS0181 | Error | Base class is not open. | Inheriting from a class that was not declared `open`. |
| GS0182 | Error | Method is overridable; `override` required. | Redefining an `open` method without the `override` keyword. |
| GS0183 | Error | No matching open base method for `override`. | `override` keyword present but no base class defines a matching open method. |
| GS0184 | Error | Cannot override a non-open base method. | `override` targets a method that was not declared `open`. |
| GS0185 | Error | Override signature mismatch. | An `override` method has different parameter types or return type than the base. Also an `override` property whose by-ref return does not match the base slot's: `ref` may only override `ref`, and by-value only by-value. |
| GS0186 | Error | _(historical — removed)_ Interface method may not have a body. | Default-interface methods are now supported (see GS0318–GS0321). |
| GS0187 | Error | Class or struct does not implement interface method. | A class or struct claims to implement an interface but a required method is absent. |
| GS0188 | Error | Class or struct cannot implement a sealed interface from a different package. | A class or struct implements a `sealed interface` defined outside its package. |
| GS0189 | Error | The return type of an `async func(...)` type clause is implicitly wrapped in `Task`; do not write `Task[…]` explicitly. | `async func(int) Task[int]` in a type position. |

### Async state-machine diagnostics (GS0190)

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0190 | Error | Async state machine unavailable for this function. | State-machine synthesis failed for an `async` or `suspend` function — for example, the awaitable's method-builder type could not be resolved. (Ordinary `await` inside `try`, `catch`, and `finally` blocks is supported.) |

### Character literal diagnostics (GS0191–GS0195)

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0191 | Error | Unterminated character literal. | A `'` that has no closing `'` before end-of-line. |
| GS0192 | Error | Empty character literal; a character literal must contain exactly one code unit or escape. | `''` with nothing inside. |
| GS0193 | Error | Character literal contains more than one code unit; use a string literal instead. | `'ab'`. |
| GS0194 | Error | Unrecognised escape sequence in character literal. | `'\q'`. |
| GS0195 | Error | Malformed Unicode escape in character literal. | `'\u00G0'`. |

### Attribute / annotation diagnostics (GS0196–GS0211)

ADR-0047 introduces Kotlin-style attribute syntax (`@Foo(...)`) and the `@Attribute` declaration sugar. The following diagnostics cover parsing, resolution, use-site validation, and the compiler-recognised attribute set.

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0196 | Error | Annotation name expected after `@`. | `@ func Foo() {}` — bare `@` with no identifier. |
| GS0197 | Error | Annotation target is not a recognized use-site kind. | `@bogus:Foo func Bar() {}` — must be one of `field`, `param`, `return`, `type`, `method`, `property`, `event`, `module`, `assembly`, `genericparam`. |
| GS0198 | Error | Attribute type could not be found. | `@DoesNotExist func Foo() {}` — neither `DoesNotExist` nor `DoesNotExistAttribute` resolves to a type. |
| GS0199 | Error | Attribute name is ambiguous between `Foo` and `FooAttribute`. | Both types are in scope; qualify to disambiguate. |
| GS0200 | Error | Type is not an attribute class (it does not derive from `System.Attribute`). | `@int func Foo() {}`. |
| GS0201 | Error | Attribute target is not valid at this position. | `@field:Obsolete func Foo() {}` — `field` is not allowed on a function. |
| GS0202 | Error | Attribute arguments must be compile-time constants. | `@Trace(myVar)` — argument is not a primitive, string, `typeof`, enum, or 1-D array thereof. |
| GS0203 | Error | Class tagged `@Attribute` cannot also declare an explicit base class. | `@Attribute class Trace : Other {}` — the `@Attribute` sugar implies `: System.Attribute`. |
| GS0204 | **Warning** (Error if `IsError=true`) | Reference to a symbol marked `[Obsolete]`. | Calling a function, instantiating a class (`Old(5)`), writing a struct literal (`Old{}`), naming a struct/class/interface/enum in a type clause, reading an obsolete parameter, reading/writing an obsolete `var`/`let`/`const`, reading an obsolete enum member (`Color.Red`), or reading/writing an obsolete struct/class field (`p.Old`) — all declared with `@Obsolete("use Bar")`. Severity is promoted to error when the attribute's second argument is `true`. Source and imported attributes honor custom `DiagnosticId` and `UrlFormat` values. |
| GS0205 | Error | Attribute is reserved for compiler synthesis. | `@CompilerGenerated`, `@Extension`, `@AsyncStateMachine`, `@Nullable`, or `@NullableContext` written in user source. |
| GS0206 | Error | An annotation appears on an unsupported statement or accessor. | `@Obsolete\nreturn` inside a function body. Ordinary annotations on property/event accessors are also rejected rather than silently discarded; compiler-only scoped symbol annotations remain supported. |
| GS0207 | Error | Parameter `{name}` is annotated `@EnumeratorCancellation` but has type `{type}`; only `System.Threading.CancellationToken` parameters can carry this annotation. | `@EnumeratorCancellation` placed on a `string` parameter. |
| GS0208 | Error | Parameter `{name}` is annotated `@EnumeratorCancellation` but its enclosing function is not an async sequence (does not return `IAsyncEnumerable[T]`). | `@EnumeratorCancellation` on a sync function or a non-sequence async function. |
| GS0209 | Error | Attribute `{name}` is not valid on this position; its `[AttributeUsage]` permits only: `{targets}`. | Applying a `@field`-targeted attribute to a method. |
| GS0210 | Error | Duplicate attribute `{name}`; this attribute type does not allow multiple applications (`AllowMultiple = false`). | Two `@Trace(...)` annotations on the same declaration. |
| GS0211 | Error | _(repurposed)_ Attribute `[DllImport]` was historically rejected wholesale; well-formed `@DllImport`-annotated P/Invoke declarations are now accepted (see GS0322–GS0329 for shape-specific diagnostics). The slot is reserved for any future blanket-rejection use. | n/a — no longer fired. |
| GS0212 | Error | Function `{name}` is marked `@Conditional` but does not return `void`; conditional methods must return `void` because calls may be elided at the call site. | `@Conditional("DEBUG") func Probe() int32 { return 0 }`. |

### Class / constructor diagnostics (GS0213–GS0217)

Issue #306 covers user class constructor flow — explicit `init(...)` constructors, primary constructors, and `base(...)` initializers.

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0213 | Error | A base-constructor argument list requires an explicit base class. | `init() : base(1) { }` written on a class with no `: BaseType` clause, or arguments on a part of a partial class that does not name the base class. |
| GS0214 | Error | Class `{base}` has no accessible constructor that takes `{N}` argument(s). | `init() : base(1, 2)` when the base only declares `init()`. |
| GS0215 | Error | Class `{name}` cannot declare both a primary constructor and an explicit `init` constructor. | `class Customer(id int32) { init(name string) { } }`. |
| GS0216 | Error | Class `{name}` declares multiple `init` constructors; only a single explicit constructor is supported. | Two `init(...)` declarations in the same class body. |
| GS0217 | _Retired_ | Previously: generic class with an explicit `init` constructor cannot be constructed. Generic classes with explicit `init(...)` constructors are now supported; this diagnostic is no longer emitted. | — |

### Delegate conversion diagnostics (GS0218)

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0218 | Error | Cannot convert method group `{name}` to `{type}`. No overload matches the target delegate signature. | `var a Action = SomeOverloaded` where no overload of `SomeOverloaded` has signature `() -> void`. |

### String interpolation diagnostics (GS0220–GS0225)

ADR-0055 interpolation holes (`${expr,alignment:format}`) and the issue #368 interpolated-string-handler pattern report the following.

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0220 | Error | Interpolation alignment clause is not a constant integer. | `"${x,abc}"` — the value after the `,` in `${expr,alignment[:format]}` must be a constant integer (e.g. `${x,5}` or `${x,-8:X4}`). |
| GS0221 | Error | An interpolated string passed to an `[InterpolatedStringHandler]` parameter could not satisfy `[InterpolatedStringHandlerArgument]` forwarding. | The forwarded argument names an unknown parameter, the receiver cannot be forwarded, or no handler constructor matches `(int, int, …forwarded[, out bool])`. |
| GS0222 | Error | Unterminated interpolation hole; expected a closing `}`. | `"v=${a + b"` — the `${` opens a hole that the delimiter-aware scanner never closes before end of file. |
| GS0223 | Error | Empty interpolation hole; expected an expression between `${` and `}`. | `"x=${}"` — a hole must contain an expression. |
| GS0224 | Error | Empty format specifier; expected a format string after `:`. | `"${n:}"` — a `:` clause must be followed by a non-empty format string. |
| GS0225 | Error | Newline in the literal portion of an interpolated string; only `${ … }` holes may span lines. | A raw newline appears outside a hole, e.g. a `"…` opened on one line with no closing `"` before the line break. (Multiline holes themselves are legal.) |

> Note: ADR-0055 originally proposed GS0212–GS0216 for the malformed-hole diagnostics, but those codes were already taken; the implemented codes are **GS0222–GS0225**.

### By-ref-like (`ref struct`) diagnostics (GS0219)

A by-ref-like type — a CLR `ref struct` carrying `System.Runtime.CompilerServices.IsByRefLikeAttribute`, such as `System.Span[T]`, `System.ReadOnlySpan[T]`, or `System.Runtime.CompilerServices.DefaultInterpolatedStringHandler` — is stack-only (issue #367). G# permits declaring and using such a value as an ordinary local, but the CLR forbids any use that would let it reach the heap. Those escapes are rejected with GS0219.

G# can also **declare** its own by-ref-like value types with a `ref` modifier on a `struct` declaration:

```gsharp
ref struct Window {
    var Items ReadOnlySpan[int32]   // a ref struct may hold by-ref-like fields
    var Label string
}
```

Such a type is emitted with `System.Runtime.CompilerServices.IsByRefLikeAttribute` (and the C# compiler's `[Obsolete]` guard marker), so the CLR treats it as stack-only. The same escape rules below apply to user-declared `ref struct` types exactly as they do to imported ones. The only relaxation is that a `ref struct` may itself hold by-ref-like fields (it is stack-only too); a static field of a `ref struct` is still rejected.

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0219 | Error | A by-ref-like (`ref struct`) value is used in a position that would let it escape the stack: boxing or converting it to a reference type (`object`, an interface, a delegate base), storing it in a field of a non-ref-struct (including an auto-property's backing field) or a static field, capturing it in a closure, storing it as a parameter or receiver in an async or iterator state machine, declaring a local in a synchronous iterator, keeping a local live across suspension in an async function or async iterator, using it as a generic type argument, returning it when its value is explicitly or implicitly `scoped`, or storing a borrow of an inner local slot in an outer local. A `ref` parameter of ref-struct type is implicitly value-scoped; use `@UnscopedRef` only when its value may intentionally escape. | `var o object = span`; a `Span[int32]` field or auto-property in an ordinary struct; `ref struct X { shared { prop Values Span[int32] } }`; capturing a `ReadOnlySpan[char]` local in a lambda; an async state-machine method with a `Span[int32]` parameter; `List[ReadOnlySpan[int32]]`; `func f(ref s Span[int32]) Span[int32] { return s }`. |

A **computed** property of a by-ref-like type is fine — it has no backing field, so nothing reaches the heap — and so is an *instance* auto-property inside a `ref struct`. Indexers cannot reach this rule at all: G# has no auto-indexer form (a bodiless indexer is GS0371), so an indexer never synthesizes a backing field.

The `scoped` modifier can be placed on a parameter to indicate that the `ref struct` (or managed-pointer) value must not be returned or stored beyond the call site:

```gsharp
import System
// `scoped` means `s` cannot be returned or escape.
func firstElement(scoped s ReadOnlySpan[int32]) int32 {
    return s[0]
}
```

### Span element access diagnostics (GS0226)

ADR-0056 §1/§2 makes spans indexable: a `Span[T]` / `ReadOnlySpan[T]` indexer returns a managed pointer (`ref T` / `ref readonly T`), and a read in rvalue position auto-dereferences to the pointee `T` (§1). A `Span[T]` element write `span[i] = v` stores through the `ref T`. A `ReadOnlySpan[T]` element is `ref readonly T`, so writing through it is a hard error (GS0226); reading it is always permitted.

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0226 | Error | Cannot assign through a read-only span element (`ReadOnlySpan[T]` is read-only). | `var s ReadOnlySpan[int32] = arr` then `s[0] = 1` — a `ReadOnlySpan[T]` indexer is `ref readonly T`; use `Span[T]` to write. |

Issue #1655: the ref-kind-on-async/iterator ban was previously misfiled under this ID; it now ships as **GS0422** — see [Reassigned diagnostics (GS0419–GS0424)](#reassigned-diagnostics-gs0419gs0424).

### Nested-type resolution diagnostics (GS0268)

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0268 | Error | Type does not contain a nested type of the requested name. | `Outer.Missing` when `Outer` exists but declares no nested type named `Missing`. |

### Reassigned diagnostics (GS0419–GS0424)

Issue #1655: the IDs below used to collide with earlier, unrelated diagnostics (GS0189, GS0190, GS0226, GS0241, GS0268 respectively). Each collision has been resolved by keeping the earliest-established meaning on the original ID and moving the newer, unrelated meaning to a fresh ID.

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0419 | Reserved | Former auto-property-in-`data struct` diagnostic; auto-properties are now supported in data aggregates. | Reserved for compatibility. |
| GS0420 | Error | The argument to `nameof` must be a name reference: an identifier, member access, or type. | `nameof(123)` or `nameof(Console.WriteLine("hi"))`. Previously misfiled under GS0190. |
| GS0421 | Error | Member is marked `open` but the enclosing class is not open. | `class C { open func M() {} }` where `C` is not declared `open`. Previously misfiled under GS0190. |
| GS0422 | Error | A ref-kind parameter (`ref`/`out`/`in`) cannot appear on an `async`, `sequence`, or `async sequence` function. | `async func f(ref x int32) { }` — the state-machine rewriter cannot hoist a managed pointer into a field. Previously misfiled under GS0226. |
| GS0423 | Error | Type does not implement a usable `GetEnumerator()` method and cannot be iterated with `for ... in`. | `for x in 42 { }` where `42`'s type has no usable `GetEnumerator()`. Previously misfiled under GS0268. |
| GS0424 | Error | A ref-kind modifier (`ref`/`out`/`in`) is not legal on a primary-constructor parameter. | `class Vec(ref x int32) { }` — primary-constructor parameters materialize fields, and the CLR cannot store a managed pointer in a field. Previously misfiled under GS0241. |

### Pointer / by-ref diagnostics (GS9001–GS9012)

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0586 | Error | Generic local function requires a lexical owner whose direct generic-local hosting is unsupported. | A generic local inside a generic class takes a closed private method group or creates a nested literal requiring that class's generic access domain. Use a named member or an owner-independent helper. |
| GS0587 | Error | The `extension` keyword before a receiver clause is retired; every receiver clause now declares an extension. Remove `extension`. | `func extension (c Color) Rank() int32 { ... }` — drop `extension`: `func (c Color) Rank() int32 { ... }` means exactly the same thing. |
| GS0588 | Error | A `ref`-returning function cannot be converted to a delegate or function-type value; call it directly instead. A ref-returning function LITERAL is only supported as `let name = func (...) ref T { ... }`, a directly-callable local function. | `let at = func(xs []int32, i int32) ref int32 { return ref xs[i] }` followed by `let cb = at` (bare-name delegate conversion), or passing a `func (...) ref T { ... }` literal as an argument, or `var at = func (...) ref T { ... }` (only a `let` local-function declaration is the direct-call shape). |
| GS0589 | Error | A struct member cannot return a reference to its own instance state; `this` is implicitly `scoped`. Mark the member `@UnscopedRef` (import System.Diagnostics.CodeAnalysis) to allow it (the CS8170 analogue). | `struct Acc { var Total int32; func slot() ref int32 { return ref this.Total } }` — add `import System.Diagnostics.CodeAnalysis` and `@UnscopedRef` above `func slot`. |
| GS0590 | Error | `@UnscopedRef` is invalid where no ref-scope contract exists. An interface implementation may not add it unless its selected slot has it; an override is checked only when its signature is ref-safety-relevant. | `@UnscopedRef` on a receiver-clause func, free function, class member, `shared` member, private interface helper, by-value parameter, or explicitly `scoped` parameter; on any annotated implementation of an unannotated interface slot; or on an annotated ref-safety-relevant override of an unannotated slot. |
| GS0591 | Error | Cannot return a reference obtained through a read-only receiver (an `in` parameter, a `ref readonly` alias, or a `ref readonly` result): the receiver is defensively copied into function-local storage before the call, so the returned reference would point into that copy (the CS8156 analogue). | `func fromIn(in a Acc) ref readonly int32 { return ref a.Slot() }` where `Slot` is `@UnscopedRef` — take the receiver by `ref` instead of `in`, or return the value. |
| GS0592 | Error | A tuple-destructuring arrow-lambda parameter pattern requires at least two elements — G# has no 1-tuples. | `let f = ((x int32)) -> x` — add a second element, or use an ordinary parameter (`(x int32) -> x`) instead. |
| GS0607 | Error | `partial` is not valid here; only a `func` member of a `partial class` or `partial struct` (including a `data class` or `data struct`) may be partial. | `partial prop P int32 { … }`, `partial func F()` at top level, `partial func` on an interface member, or a partial method with a receiver clause or explicit-interface qualifier (`partial func (IFoo) Bar()`) — all out of scope. |
| GS0608 | Error | A partial method must be declared inside a `partial class` or `partial struct`, including a `data class` or `data struct` (the C# CS0751 analogue). | `class A { partial func F() int32; … }` — mark the enclosing type `partial`. |
| GS0609 | Error | A partial method has no implementing part; every partial method declared in G# must be implemented by exactly one part with a body. G# deliberately diverges from C#, which silently elides an unimplemented `void` partial method and its call sites. | `partial class A { partial func F() int32; }` with no second part — add the implementing part, or drop `partial` and give the declaration a body. For `@LibraryImport`, remove `partial` and keep the `;` body marker: G# generates the native stub directly. |
| GS0610 | Error | A partial method must have exactly one signature-only declaring part and one implementing part with a body. | Two parts that both have bodies, two parts that are both signature-only, or an implementing part with no declaring part (the C# CS0759 analogue). |
| GS0611 | Error | The declaring and implementing parts of a partial method disagree on some aspect of the signature — return type, parameter names/modifiers, accessibility, `open`/`override`, `async`/`suspend`, `ref` return, or type parameters; also a return or parameter type whose IDENTICAL spelling resolves to two different types across the two files' imports. A textually *different* parameter type never reaches GS0611: the grouping key treats it as a distinct, unmatched overload and reports GS0609/GS0610 instead. | `partial func F(x int32) int32;` paired with `partial func F(y int32) int32 { … }` — the parameter names differ. |
| GS0612 | Warning | A by-reference argument's storage type differs from the parameter type only in reference nullability (the C# CS8620/CS8601 analogue). The storage is shared, so a nil can flow through it: the warning fires for any difference at a `ref` parameter, for nullable storage at a non-null `in` parameter, for a nullable `out` parameter over non-null storage, and for any nested difference (`List[string?]` against `List[string]`). A platform (`T!`) position never warns. GS0612 reads declared types, not C#'s flow state, so it can fire where csc is silent (a `string?` local that holds a non-nil value). A value-type `int32?` is a different runtime type and is GS0154, not GS0612. Suppressible with `@SuppressDiagnostic("GS0612")`. | `var s string? = nil` then `f(&s)` where `f(ref s string)` — give the storage the parameter's type, or narrow into a non-null local first. |
| GS0613 | Error | A named attribute argument selects neither a constructor parameter nor a writable public property or field. | Correct the name; use `name: value` for a constructor parameter or `Name = value` for a property/field. |
| GS0614 | Error | A named attribute argument's constant value is not assignable to the selected property or field type. | Supply a constant of the member's declared type. |
| GS0615 | Error | A selected named attribute property or field has a type that cannot be encoded in a CLR custom-attribute blob. | Change the attribute member to a primitive, string, `System.Type`, object, enum, or one-dimensional array thereof. |
| GS0616 | Error | An attribute constructor argument appears after a property or field assignment. | Move every positional or `name: value` constructor argument before all `Name = value` member assignments. |
| GS0617 | Error | A `shared` class declares an `init(…)` constructor, a primary constructor, a `deinit`, a `shared { }` block, or an `open` or `override` method, property or event. | A shared class has only shared members, declared directly in its body, and a shared member is never virtual; remove the declaration or modifier, or drop `shared`. |
| GS0618 | Error | `shared` is combined with `open`, `sealed`, `abstract` or `data`. | A shared class is neither inheritable nor instantiable; remove the conflicting modifier. |
| GS0619 | Error | A `shared` class lists a base class or an interface. | Remove the base-type clause, or drop `shared`. |
| GS0620 | Error | An explicit abstract property has a non-abstract owner, a private required accessor, a body or bare auto-property form, or a conflicting `open` or explicit-interface modifier. | Declare an abstract class and a non-private, bodyless accessor list; use `abstract override prop` to reabstract a base slot. |
| GS0621 | Error | A property that replaces a positional data member has no getter. | Add a getter so the positional value remains readable. |
| GS0622 | Error | A positional member follows a braced or content initializer in a composite literal. | Move positional members before composite elements so constructor arguments keep source evaluation order. |
| GS0623 | Error | A data class or struct declares `PrintMembers(StringBuilder)` with a shape other than an instance, non-generic, synchronous (neither `async` nor `suspend`) method returning `bool` whose accessibility is `private` (a sealed type that starts the slot) or `protected`, marked `override` exactly when the type has an inherited slot. | A compatible `PrintMembers` replaces the synthesized one; remove it to use the synthesized print members, or fix its shape. |
| GS0624 | Error | A guard leaves a `bool` initializer, or assignment/coalescing/ternary conversion hides the boolean in a nullable result. | Parenthesize the entire initializer to make the boundary explicit: `if let v = (a && b ? x : y)` or `if let v = (cached = a && b)`. |
| GS0625 | _Retired_ | Previously: a `guard let` or `while let` had a `&&` guard after its bindings. | Both forms now accept an optional `&&` guard (#4968); this diagnostic is no longer emitted. |
| GS0626 | Error | A top-level `\|\|` follows the bindings of an `if let`, `guard let` or `while let`. | Only `&&` introduces a guard. Parenthesize the initializer if the `\|\|` belongs to it. |
| GS9001 | Error | Cannot take the address of a non-lvalue. | `&(1 + 2)` — the operand is a temporary expression. |
| GS9002 | Error | Argument must be passed by `ref`. | A `ref` parameter called without the `ref` modifier. |
| GS9003 | Error | Variable not definitely assigned before `ref` use. | `ref x` where `x` has not been assigned. |
| GS9004 | Error | By-ref value cannot escape its declaration scope. | Returning a `*T` (managed-pointer) value from a function, capturing a `*T` local in a closure, storing a by-ref parameter or a `*T` local in an async or iterator state machine, referencing an entry-point-local top-level `*T` or `ref struct` variable from a function or lambda, or using a `*T` return type in a function literal. |
| GS9005 | Error | Cannot take the address of a constant. | `&myConst` where `myConst` is declared `const`. |
| GS9006 | Error | Pointer type cannot be a field type. | A struct or class field (including static `shared` fields and top-level globals) declared with a `*T` (managed-pointer) type **outside an `unsafe` context**. Inside an `unsafe` context `*T` is an unmanaged pointer and IS legal as a field type. |
| GS9007 | Error | A type may contain at most one `shared` block. | A class or struct with two `shared { ... }` blocks; merge them into one. |
| GS9008 | Error | A pointer bound by `fixed` cannot be captured by a closure because the closure may outlive the pin. | A lambda inside `fixed p *int32 = xs` captures `p`. |
| GS9009 | Error | Readonly storage cannot be passed to a writable `ref` or `out` parameter. | An imported `ref`/`out` parameter receives the readonly address `in view`. |
| GS9010 | Error | A `ref`/`out`/`in` parameter of the enclosing function cannot be captured by a closure because the closure may outlive the caller's argument. | `func Foo(ref x int32) { let Bad = func(a int32) int32 { x = x + 1; return a } }` — `Bad` captures the `ref` parameter `x`. |
| GS9011 | Error | A `ref`/`var ref` LOCAL alias of the enclosing function cannot be captured by a closure because the closure may outlive the storage it aliases. | `func Foo() { var arr = []int32{1}; var ref alias = arr[0]; var f = func() { alias = alias + 1 } }` — `f` captures the ref-alias local `alias`. |
| GS9012 | Error | A closure in a struct method changes the struct, but it works on a copy of `this`, so the change is lost. | `let f = () -> { n += 1 }` inside a struct method |

### Reference closure diagnostics (GS9100)

`GS9100` remains advisory under global `/warnaserror` and SDK `TreatWarningsAsErrors`.
Explicit `/warnaserror:GS9100` or `/gsdiag:GS9100=error` still rejects incomplete reference closure.
Using unavailable types or members still produces ordinary binding errors.

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS9100 | **Warning** | One or more assemblies supplied via `/r:` depend (transitively) on assemblies that were not also supplied, so the reference set is not a complete transitive closure. The compiler degrades gracefully — members whose signatures live in the missing assemblies are skipped rather than aborting the build — but the affected members become invisible. The message names the missing assemblies. The SDK supplies selected compile references, resolved loose dependencies, and available runtime assets. Add the missing package/project reference when the program needs its metadata. Suppress with `/nowarn:GS9100`. | `gsc /r:LibAsmA.dll app.gs` where `LibAsmA.dll` references `DepAsmB.dll` and `DepAsmB.dll` is not also passed. |

### Source-generator host diagnostics (GS9200–GS9219)

The GS9200–GS9219 block belongs to `gsgen`, the Roslyn source-generator host
([ADR-0145](adr/0145-source-generator-host-native-gsharp.md)). `gsgen` runs before `gsc`, and the SDK relays its diagnostics
into the build; an error fails the build. A generator's own diagnostics keep
the generator's IDs (for example `SYSLIB1043`).

| ID | Severity | Description |
|----|----------|-------------|
| GS9200 | Error | `gsgen` failed outright: an invalid response file, a missing input file, or an unexpected exception. The message carries the reason. |
| GS9201 | Reserved | Reserved: parse-fatal G# input. |
| GS9202 | Reserved | Reserved: the C# stub rendered from the G# declarations did not re-parse (a host bug). |
| GS9203 | Warning | A generator threw, or its assembly could not be loaded. That generator's output is skipped and the others still run. Analyzer load failures include the Roslyn failure code and exception detail when available. |
| GS9204 | Info | A G# type in a declaration signature has no C# spelling in the stub, so generators see it as `object`. |
| GS9205 | Reserved | Reserved: analyzer assembly load failure (reported as GS9203 today). |
| GS9206 | Reserved | Reserved: a generator matched nothing although its trigger attribute appears in user code. |
| GS9207 | Info | A note about the `gsgen` invocation, such as an unrecognized or malformed argument that was ignored. |
| GS9208 | Error | A generated implementing part of a partial method could not take its declaring part's header. It is reported at the declaring part in two cases. First, the generated implementation names a parameter differently: its body uses the generated names, so the header is left as generated and `gsc` reports the two parts as mismatched. Second, an alias the header needs is already bound to a different target in the generated file: either by the generated code, or by another file's declaring part whose header went into the same file. Give the alias one meaning across the partial class's files, or spell the type without it. |
| GS9209 | Error | A generator declared a positional parameter list on a G# `data class` or `data struct` that already has one (partial data types). Only one part of a data type may state it, so the generated part keeps its list and `gsc` also reports the two parts (`GS0482`). It is reported at your positional list. Remove your list if the generator is meant to supply it. |
| GS9210 | Error | A generator interceptor targets a call without a mapped G# location. Use a typed delegate and a supported static or extension call. |
| GS9211 | Info | No C# form of a G# call resolves to the method that G# bound, so the generator host gives generators no interception witness for that call. The call compiles and runs without interception. |

### Analyzer host diagnostics (GS9300–GS9319, reserved)

The GS9300–GS9319 block is reserved for the G# analyzer framework host
([ADR-0169](adr/0169-gsharp-analyzer-framework.md)): `gsc` loading and running
`GSharpDiagnosticAnalyzer` assemblies passed via `/gsanalyzer:`. (The adjacent
GS92xx block belongs to the gsgen source-generator host.) Compiler-intrinsic
validation also uses GS9309–GS9313 in this block.

| ID | Severity | Description |
|----|----------|-------------|
| GS9300 | Warning | An analyzer threw an exception; it is disabled for the remainder of the compilation. The message names the analyzer type and the exception. |
| GS9301 | Error | An analyzer assembly passed via `/gsanalyzer:` failed to load or contains no analyzers. |
| GS9302 | Info | An analyzer exceeded its time budget in an interactive host and was disabled for subsequent runs. |
| GS9303 | Warning | An analyzer was built against a different `GSharp.Core` version than the host; the load is attempted anyway. |
| GS9304 | Warning | An analyzer reported a diagnostic whose ID is not declared in its `SupportedDiagnostics`; the diagnostic is suppressed. |
| GS9305 | Error | `@SuppressDiagnostic` was given an argument that is not a constant string shaped like a diagnostic ID, or no argument at all. |
| GS9306 | Error | `@ExtensionOwner`, synthesized by cs2gs to preserve a migrated C# static extension class's CLR owner-type identity, was used outside the one shape it supports: a top-level extension function carrying a single `typeof(T)` argument naming a non-generic class declared in the same package. |
| GS9307 | Error | `@Oblivious` / `@NullabilityEnabled` was written in a shape it does not support: with arguments, with a target specifier, or both annotations on the same declaration. Neither takes arguments; the nearest annotation decides whether the unadorned reference types written inside it are oblivious (`T!`). |
| GS9308 | Warning | A code-fix provider threw while it registered fixes for a diagnostic. The provider gives no fix for that diagnostic; other providers are not affected. |
| GS9309 | Error | A scoped `@DefineSymbol` or `@UndefineSymbol` annotation has an invalid target, arguments, symbol name, or contradictory same-owner definitions. |
| GS9310 | Error | An `@If` annotation has an invalid target or predicate, or more than one `@If` applies to the same owner. Predicates accept only `@defined("NAME")`, Boolean literals, `!`, `&&`, `\|\|`, and parentheses. |
| GS9311 | Error | An `@defined` expression does not have exactly one literal string containing a valid conditional symbol name. |
| GS9312 | Error | An invalid conditional symbol name was supplied. The compiler descriptor defaults to Error; command-line `/define:` validation reports it as Warning and ignores that entry. A missing overall `/define:` value remains an error. |
| GS9313 | Error | Invalid `@ObliviousMetadata` annotation. Use it once, without arguments or a target specifier, on a by-value, statically non-null reference property or indexer. Do not combine it with `@Oblivious` on the same declaration. |

### Internal diagnostics (GS9996–GS9999)

These diagnostics indicate a fatal compiler or runtime execution failure. If you encounter them, please file an issue.

| ID | Severity | Description |
|----|----------|-------------|
| GS9996 | Error | Source generator execution failure. `gsc` could not locate or launch `gsgen`, `gsgen` timed out, or it exited nonzero without producing its own diagnostics. |
| GS9997 | Error | Fatal compiler I/O error. An unrecoverable file-system error occurred (permission denied, disk full, etc.) before or during assembly writing. |
| GS9998 | Error | Internal compiler error (emit-time failure). The emit pipeline encountered an unexpected state and could not produce valid IL. The diagnostic message includes the exception type and a brief description of the failure. |
| GS9999 | Error | Historical: an unexpected exception caught by the tree-walking evaluator. No product driver produces it; the emitted test oracle synthesizes it as the assertion surface for uncaught runtime exceptions. |

#### Interpreter compiled-only boundaries (retired)

[ADR-0153](adr/0153-interpreter-compiled-only-storage-boundary.md) defined
storage-dependent unsafe constructs as compiled-only in the tree evaluator
(`GS0513` for unmanaged `&`/`*`, plus legacy `GS9999` guards tracked by
[#3199](https://github.com/DavidObando/gsharp/issues/3199)). The evaluator —
and with it the boundary and its diagnostics — was deleted in
[ADR-0156](adr/0156-gsi-emit-to-memory-execution.md) Phase 3c: every driver
executes emitted code, where these constructs run natively.

## Documentation diagnostics (GS0227–GS0231)

| Code | Severity | Message |
|------|----------|---------|
| GS0227 | Warning | Documentation comment is not attached to a declaration. |
| GS0228 | Warning | Missing documentation comment on public member `{name}`. (opt-in) |
| GS0229 | Warning | Documentation @param `{name}` does not match any parameter of `{symbol}`. |
| GS0230 | Warning | Unsupported documentation Markdown: `{detail}`. |
| GS0231 | Warning | Unknown documentation tag `{tag}`. Valid tags are: @param, @typeparam, @returns, @remarks, @value, @exception, @seealso. |

## Data struct diagnostics (GS0232)

ADR-0029 / Issue #410: every `data struct` synthesizes a fixed contract of value-semantics members — `Equals(object)`, `Equals(Name)`, `GetHashCode()`, `ToString()`, `op_Equality(Name, Name)`, `op_Inequality(Name, Name)`, and `Deconstruct(out T1, out T2, …)`. Hand-written versions are rejected so the contract stays predictable and so consumers (G# and external .NET) can rely on the synthesized IL.

| Code | Severity | Message |
|------|----------|---------|
| GS0232 | Error | Data struct `{type}` synthesizes member `{member}`; it cannot be declared explicitly. |

## Named delegate type diagnostics (GS0233)

Issue #3510 (originally ADR-0059 / issue #255): `delegate Name(params) ReturnType;` declares a real CLR `MulticastDelegate`-derived named delegate type so C# consumers see a conventional handler type (and so G# events can carry first-class custom delegate types). GS0233 now fires only on the retired `type Name = delegate …` recovery path when `func` is missing. Issue #1503 lifted the v1 restriction on generic delegate declarations: `type Predicate[T any] = delegate func(value T) bool` now binds and emits a verifiable generic delegate `TypeDef` (one `GenericParam` row per type parameter, threaded through the `Invoke`/`.ctor` signatures), so GS0234 is no longer reported and has been retired.

| Code | Severity | Message |
|------|----------|---------|
| GS0233 | Error | Named delegate declaration requires 'func(...)' after 'delegate' (retired `type Name = delegate …` recovery form only; the canonical spelling is `delegate Name(params) ReturnType;` — see GS0535). |

## Ref-kind parameter diagnostics (GS0235–GS0243)

ADR-0060 introduces explicit `ref`, `out`, and `in` parameter passing modes at both call sites and method-definition sites. The ADR (§8) originally enumerated diagnostics GS0230–GS0238, but those codes were already in use by ADR-0029 / ADR-0030 / ADR-0056 / ADR-0059; the ADR-0060 diagnostics ship at the next free range, GS0235–GS0243, with a 1:1 mapping (GS0230→GS0235, GS0231→GS0236, …, GS0238→GS0243). The async/iterator ban (§10) is reported as **GS0422** and the primary-constructor ban (ADR-0060 + ADR-0029) as **GS0424** — see [Reassigned diagnostics (GS0419–GS0424)](#reassigned-diagnostics-gs0419gs0424).

| Code | Severity | Message |
|------|----------|---------|
| GS0235 | Error | Argument `{index}` (parameter `{name}`) passes with ref-kind `{actual}` but the parameter is declared `{expected}`. |
| GS0236 | Error | An 'out var/let/_' inline declaration is only valid on an 'out' argument. |
| GS0237 | Error | Cannot assign to 'in' parameter `{name}` — it is read-only. |
| GS0238 | Error | The 'out' parameter `{name}` must be assigned on every path before the function returns. |
| GS0239 | Error | The variable `{name}` must be definitely assigned before it can be passed by 'ref'. |
| GS0240 | Error | Override of `{name}` must match the base ref-kind on parameter `{parameter}` (`{baseKind}` vs `{overrideKind}`). |
| GS0241 | Error | A variadic parameter cannot carry a ref-kind modifier ('ref'/'out'/'in'). |
| GS0242 | _Retired_ | Previously: an argument written without `in` at an `in` parameter was rejected. It is now passed by readonly reference, as in C# — the address of an lvalue of the parameter type, otherwise the address of a readonly temp holding the (implicitly converted) value; this diagnostic is no longer emitted. |
| GS0243 | Error | A pointer type '*T' is not a valid parameter type; use the appropriate ref-kind modifier instead (e.g. 'ref T', 'out T', 'in T'). |

Cause/fix examples:

- **GS0235** — fire when the call-site modifier doesn't match the declaration: `f(x)` where `f(ref x int32)` requires `f(&x)` or `f(ref x)`. Fix: add the matching modifier; if the parameter is by-value, drop any unwanted `ref`/`out`/`in`.
- **GS0236** — `out var n` outside an `out` argument: e.g. `func g(int32) {}` then `g(out var n)`. Fix: only use the inline declaration when the parameter is declared `out`.
- **GS0237** — assignment to an `in` parameter inside the body: `func h(in p int32) { p = 0 }`. Fix: copy to a local for any mutation, or change the parameter to `ref`.
- **GS0238** — a missing write before return on an `out` parameter: `func k(out r int32) bool { if cond { r = 1; return true } return false }` — the `false` branch fails to assign `r`. Fix: assign on every path.
- **GS0239** — passing an uninitialized variable by `ref`: `var x int32; f(ref x)` with no prior assignment. Fix: assign before the call (e.g. `var x = 0`).
- **GS0240** — override changes the ref-kind of an inherited parameter: `func override f(in p int32) { … }` when the base declares `f(ref p int32)`. Fix: match the base declaration.
- **GS0241** — variadic combined with ref-kind: `func g(ref values ...int32) {}`. Fix: remove the modifier or remove the variadic decoration.
- **GS0242** (retired) — `f(x)` where `f(in x int32)` used to be rejected. It now binds like C#: `f(x)` passes `x` itself, and `f(x + 1)` or `f(someInt32)` at an `in int64` parameter passes a readonly temp holding the converted value. An argument with no implicit conversion to the parameter type reports the ordinary GS0154, and `ref`/`out` parameters still require their modifier (GS0235).
- **GS0243** — declaring a parameter whose type is the raw pointer `*T`: `func f(p *int32)`. Fix: use a ref-kind modifier instead — `func f(ref p int32)` (or `in`/`out`).

## Named-argument diagnostics (GS0244–GS0247)

Issue #343 introduces named arguments at call sites — `Foo(timeout: 30, retries: 3)` — for free functions, user methods, user constructors, user extension functions, imported CLR methods and constructors, imported extension methods, and inherited CLR instance methods (including delegate `Invoke`). Indirect calls through a function-typed or delegate-typed variable, and variadic call sites, intentionally do not accept named arguments because the call target does not preserve parameter names. The diagnostics below flag malformed or unresolvable named-argument call sites.

| Code | Severity | Message |
|------|----------|---------|
| GS0244 | Error | Positional argument cannot follow a named argument. |
| GS0245 | Error | Named argument `{name}` is specified more than once. |
| GS0246 | Error | The best overload of `{callee}` does not have a parameter named `{name}`. |
| GS0247 | Error | Named argument `{name}` specifies a parameter for which a positional argument has already been given. |

Cause/fix examples:

- **GS0244** — `Foo(1, name: "a", 2)`. Fix: move every named argument to the trailing positions, or pass the named one positionally.
- **GS0245** — `Foo(timeout: 1, timeout: 2)`. Fix: remove the duplicate.
- **GS0246** — `Foo(qty: 3)` when `Foo` has no parameter named `qty`. Fix: use the correct parameter name. Also fires when calling through a function-typed/delegate variable, or when targeting a variadic parameter list (parameter names are not addressable in those cases).
- **GS0247** — `Foo(1, x: 2)` when `Foo(x int32, y int32)` is bound — the positional `1` already filled `x`. Fix: drop one or the other.

## Ref-aliasing local diagnostics (GS0256–GS0258)

Issue #491 (ADR-0060 follow-up) introduces `let ref` / `var ref` aliasing locals — a local whose IL slot is a managed pointer `T&` and that aliases another lvalue (`let ref m = arr[i]`, `var ref v = c.Field`). The diagnostics below flag malformed or illegal ref-alias declarations.

| Code | Severity | Message |
|------|----------|---------|
| GS0256 | Error | The right-hand side of a 'ref' local declaration must be an lvalue (variable, field, indexer, or dereference). |
| GS0257 | Error | A managed reference to a local slot cannot be stored in a reference local declared in an outer block. |
| GS0258 | Error | A 'ref' local cannot be declared here — only inside non-async, non-iterator function bodies (no top-level, no `const`). |

Cause/fix examples:

- **GS0256** — `let ref m = 1 + 2` or `let ref m = foo()`. The RHS must denote storage you can take the address of. Fix: alias an addressable expression (`let ref m = arr[0]`, `let ref m = c.Value`, `let ref m = *p`), or drop `ref` and copy the value.
- **GS0257** — Reserved for the full ref-safety analysis. Will fire when the RHS storage cannot live as long as the alias (e.g. a `ref` returned from a callee that captured a shorter-lived local). V1 has no ref returns, so this code is defined for forward compatibility and currently does not fire.
- **GS0258** — `let ref m = n` at top level, inside `async func`, inside an iterator (yield-returning) function, or written as `const ref`. Fix: move the declaration into a synchronous, non-iterator function body and use `let ref` / `var ref` (not `const ref`). Top-level `ref` locals would require a static field of `T&`, which the CLR forbids; async / iterator bodies would lift the slot onto a state-machine field, which the CLR likewise forbids.


## Conditional expression diagnostics (GS0259–GS0263)

ADR-0061 introduced a narrow ref-only ternary form (`cond ? a : b` only inside `ref`/`out`/`in` argument payloads and `&` operands) with diagnostics GS0259–GS0262. ADR-0062 generalises the ternary into a normal expression form. A value-context `cond ? a : b` is legal; GS0259 now applies only when a branch uses an inner ref-kind modifier outside a reference position. The other ADR-0061 diagnostics apply in byref contexts. GS0263 covers the value-context "no common type" failure.

| Code | Severity | Message |
|------|----------|---------|
| GS0259 | Error | Conditional lvalue expression (`cond ? a : b`) is only legal as the payload of a 'ref'/'out'/'in' argument modifier or as the operand of '&'. Only fires for the legacy inner-ref-modifier shape outside ref context. |
| GS0260 | Error | Both branches of a conditional ref-argument must produce lvalues of the same type, but the true branch is `{trueType}` and the false branch is `{falseType}`. |
| GS0261 | Error | An 'out var'/'out let'/'out _' inline declaration cannot appear inside a branch of a conditional ref-argument (the new local would only conditionally exist). Declare the local before the call instead. |
| GS0262 | Error | Inner ref-kind modifier `{innerModifier}` on a conditional ref-argument branch must match the outer modifier `{outerModifier}`. |
| GS0263 | Error | Conditional expression branches have no common result type — the true branch is `{trueType}` and the false branch is `{falseType}`. Add an explicit conversion to align the two arms. |

Cause/fix examples:

- **GS0260** — `bump(ref true ? a32 : b64)` where `a32 int32` and `b64 int64`. Fix: align the branch types (e.g. introduce a local of the wider type or use a value ternary outside the `ref`).
- **GS0261** — `produce(out true ? a : out var n)` — the inline `out var n` would declare a local that only exists on one branch. Fix: declare `var n int32` before the call.
- **GS0262** — `bump(ref true ? in a : ref b)` — the inner `in` does not match the outer `ref`. Fix: use `bump(ref true ? a : b)` (the generalized ADR-0062 form requires no inner modifiers).
- **GS0263** — `var x = pick ? true : "no"` — `bool` and `string` have no common type. Fix: explicitly convert one arm (e.g. `pick ? "yes" : "no"`).

## Ref-return diagnostics (GS0248–GS0255)

Issue #490 (ADR-0060 follow-up) introduces `ref`-returning functions — declarations of the form `func f(...) ref T { ... }` that return a managed pointer `T&` rather than a copied value, paired with the `return ref <expr>` statement form. The diagnostics below guard the declaration and return-site rules.

| Code | Severity | Message |
|------|----------|---------|
| GS0248 | Error | A 'ref' return modifier requires an explicit return type clause (e.g. 'ref int32'). |
| GS0249 | Error | 'ref' return is not legal on an `{async/iterator}` function; the state-machine rewriter cannot hoist a managed pointer. |
| GS0250 | Error | 'ref' return modifier is redundant when the declared return type is already a managed pointer ('*T'); write 'ref T' instead. |
| GS0251 | Error | 'return ref' is not allowed in `{functionName}` because its declaration does not specify a 'ref' return type. |
| GS0252 | Error | Function `{functionName}` returns by reference; use `return ref <expr>` instead of a plain 'return'. |
| GS0253 | Error | The operand of 'return ref' must be an lvalue (variable, field, array element, or '*p'). |
| GS0254 | Error | Cannot return a managed pointer to function-local storage or through a scoped parameter; the reference would escape its permitted scope. |
| GS0255 | Error | Override of `{memberName}` must match the base return ref-kind: base returns `{expected}`, this declaration returns `{actual}`. |

Cause/fix examples:

- **GS0248** — `func f(x int32) ref { return ref x }` — `ref` requires the element type. Fix: `func f(x int32) ref int32`.
- **GS0249** — `async func f() ref int32 { ... }` or a yield-iterator body. Fix: drop `ref` from the return — `async` / iterator state-machine fields cannot hold managed pointers.
- **GS0250** — `func f(p *int32) ref *int32 { return p }`. Fix: write `ref int32` (or drop `ref` and return the pointer).
- **GS0251** — a `return ref x` statement in a function whose declaration is `func f() int32`. Fix: add `ref` to the return type, or drop `ref` from the return statement.
- **GS0252** — a plain `return x` in a `ref`-returning function. Fix: write `return ref x`.
- **GS0253** — `return ref (a + b)` or `return ref Foo()`. Fix: alias an addressable expression first (`let ref t = arr[i]; return ref t`) or restructure to return a pointer to durable storage.
- **GS0254** — `func f() ref int32 { var x = 0; return ref x }`, or `func f(out x int32) ref int32 { x = 0; return ref x }`. Fix: do not return references to function locals; for an implicitly scoped `out` parameter, add `@UnscopedRef` only when the API contract intentionally permits the reference to escape. Also reported for `return ref this.n` inside a function literal declared in a struct member (issue [#4580](https://github.com/DavidObando/gsharp/issues/4580)): the literal captures `this` by value, so the reference would alias the closure's copy rather than the caller's struct, and `@UnscopedRef` cannot change that. Fix: return a reference into heap storage (an array element or a class field), or make the literal a member function.
- **GS0255** — overriding a base method declared `int32` with a `ref int32` override (or vice versa). Fix: match the base return ref-kind exactly.

## Ref-returning property / indexer diagnostics (GS0578-GS0579)

Issue #3879 (the ADR-0060 amendment) extends the by-ref return from `func` to `prop`: `prop Value ref int32 { get { return ref this.slot } }`, its arrow sugar `prop Value ref int32 -> this.slot`, and the indexer form `prop this[i int32] ref int32 -> this.items[i]`. The getter returns a managed pointer, so a CLR consumer can alias the storage (`ref int slot = ref holder.Value`).

The form is restricted to the **computed, read-only** shapes, and the two diagnostics below enforce that. Everything else about a ref-returning getter -- `return ref <lvalue>` vs a plain `return`, the lvalue rule, and the escape rule -- is the existing GS0248-GS0255 surface above, because the accessor body is bound with the getter as its enclosing function.

| Code | Severity | Message |
|------|----------|---------|
| GS0578 | Error | Property `{name}` cannot return by reference here: a 'ref' return needs a concrete getter with a body to name the storage it aliases. |
| GS0579 | Error | Property `{name}` returns by reference, so it cannot declare a `{set/init}` accessor: a caller writes through the returned reference instead of calling a setter. |

Cause/fix examples:

- **GS0578** -- `prop Slot ref int32` (an auto-property), `prop Slot ref int32 { get }` (a bodiless slot), or the same requirement inside an `interface`. An auto-property's getter only copies out of its compiler-synthesized backing field, and an abstract or interface slot names no storage at all. Fix: give the getter a body on a concrete `class`, `struct`, or `shared` block -- `prop Slot ref int32 { get { return ref this.storage } }` or `prop Slot ref int32 -> this.storage`.
- **GS0579** -- `prop Value ref int32 { get { return ref slot } set(v) { slot = v } }`. The returned reference already *is* the write path, so a setter is a second, contradictory one (C# spells the same rule CS8147). Fix: drop the `set`/`init` accessor, or drop the `ref` from the declaration.

## Method-overloading and optional-parameter diagnostics (GS0264–GS0267)

ADR-0063 lifts the v0 "one declaration per name" rule, so G# user functions can carry overload sets (differing by parameter types or ref-kinds) and optional parameters with default values. The diagnostics below cover overload-set construction and overload resolution.

| Code | Severity | Message |
|------|----------|---------|
| GS0264 | Error | An overload of `{name}` with signature `{signature}` is already declared. Two overloads must differ by parameter types or ref-kinds. |
| GS0265 | Error | Optional parameter `{parameterName}` is invalid: `{reason}`. |
| GS0266 | _Retired_ | Previously: a call to `{name}` over source (user-written) overloads was ambiguous. Since #6807 every ambiguous call reports GS0160, whether the candidates come from source or imported metadata; this diagnostic is no longer emitted. |
| GS0267 | Error | No overload of `{name}` is applicable to the given argument list. |

Cause/fix examples:

- **GS0264** — two `func F(x int32) {}` declarations, or two declarations that differ only in return type. Fix: change the parameter list (different types, arity, or ref-kinds); return type alone is not a distinguishing signature.
- **GS0265** — a default-value expression that is not constant, a parameter whose default depends on another parameter, an optional parameter preceding a required one without all trailing parameters also optional, or an optional ref/out parameter. Fix: use a compile-time-constant default, place optional parameters at the end of the list, and avoid combining `ref`/`out` with defaults. A value-type `default(T)` (and the zero-value `T()` form) is accepted and materializes the type's all-zero value at omitted call sites, matching C#.
- **GS0160** (formerly GS0266) — `Greet("ada")` when both `Greet(string)` and `Greet(name string)` are visible via different paths. Fix: rename one, change one signature, or use a named argument that only one overload accepts.
- **GS0267** — `Greet(42)` when only `Greet(string)` is declared. Fix: pass a value of the expected type, or add an overload covering the new argument shape.

## String escape diagnostics (GS0269)

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0269 | Error | Unrecognised escape sequence `\X` in string literal. | `"\q"` — `\q` is not a valid escape. Use `\\` for a literal backslash. |

## Async disposable diagnostics (GS0271–GS0272)

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0271 | Error | `await using let` outside an async function. | `func f() { await using let x = ... }` — `await using let` requires `async func`. |
| GS0272 | Error | Type is not async-disposable. | `await using let x = Foo()` where `Foo` provides no public `DisposeAsync()` method returning `ValueTask`. |

## `null` identifier "did you mean nil?" diagnostic (GS0273)

See [ADR-0081](adr/0081-null-identifier-did-you-mean-nil.md). `null` is not a keyword in G#; the canonical null literal is `nil` (ADR-0001). When the identifier `null` is used in a value-expression position and no symbol named `null` is in scope, the binder emits `GS0273` and recovers by synthesising a `nil` literal so target-type contexts continue to typecheck. The diagnostic is suppressed when a symbol named `null` (variable, function, field) is in scope — those declarations remain legal and identifier resolution wins over the recovery.

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0273 | Error | `'null' is not a literal in G#. Did you mean 'nil'?` | `let x string? = null` — replace `null` with `nil`. Also fires for `Foo(null)` where `Foo` takes `T?`, `x == null`, and inside lambda bodies. Does not fire when `null` resolves to a real symbol in scope. |

## If-expression diagnostics (GS0276–GS0277)

See [ADR-0064](adr/0064-if-expression-and-block-expression.md). `if` used as a value-producing expression (`let x = if cond { a } else { b }`) requires both branches to produce a value of a common type. The diagnostics below guard the two binder rejection paths that are unique to the expression form; the branch-type-mismatch case reuses GS0263 (shared with the ADR-0062 ternary).

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0276 | Error | An if-expression in value position must have an `else` branch so that all code paths produce a value. | `let x = if cond { 1 }` — the if has no `else`, so when `cond` is false there is no value to bind. Add a terminal `else { … }`, or use the statement form (`if cond { x = 1 }`). Applies to chained `else if` shapes too: every chain must end in a terminal `else`. |
| GS0277 | Error | A block expression in value position must end with a value-producing expression. | `let x = { let y = 1 }` or `let x = if cond { } else { 1 }`. Add a trailing value (`{ let y = 1 y }`). Also fires when the last item is a non-expression form (`for`, `while`, etc.). Does not fire when the block ends in `return`, `throw`, `rethrow`, `break`, `continue` or `goto` (its type is then `never`), or where the value is discarded (a void lambda or arrow body). |

Both codes apply verbatim to the ADR-0151 [`if let` expression](adr/0151-if-let-expressions.md) (`let x = if let v = maybe { v } else { fallback }`), as does GS0263 for non-unifying branch tails; a non-nullable binding initializer additionally reports GS0296.

## Top-level statement diagnostics (GS0285–GS0287)

These complement the existing top-level statement diagnostics in the main table (GS0165 multi-package, GS0166 conflict-with-Main) and round out ADR-0066's contract. See [ADR-0066](adr/0066-top-level-statement-mechanics.md) for the full rule set.

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0285 | Error | Top-level statements are not allowed in a library project. | A `.gsproj` with `<OutputType>Library</OutputType>` whose `.gs` source contains statements at the file root. Set `<OutputType>Exe</OutputType>` or move the statements into an explicit `func Main()`. Mirrors C# CS8805. |
| GS0286 | Warning | Top-level statements should form a single contiguous block within a file. | A `.gs` file that interleaves declarations between top-level statements, e.g. `var x = 1; func helper() {}; var y = 2`. Both the C# style (TLS first, then decls) and the Go style (decls first, then TLS) are accepted; only interleaved layouts trigger the warning. |
| GS0287 | Error | Top-level statements mix bare `return;` and `return <expr>;`. | TLS that contains both `return` (no value) and `return 0` — the synthesized `<Main>$` must have a single return type, so choose one shape. |

## Entry-point diagnostics (GS0634)

`gsc` reports this error only when it writes an executable with `/out:` and no other error stops the output. A `/gsdiag` severity override changes only the display; gsc still writes no executable. The language server does not know the project output type, so it does not report it. See issue #5623.

| Code | Severity | Meaning | Remedy |
| --- | --- | --- | --- |
| GS0634 | Error | An executable (`/target:exe`, `<OutputType>Exe</OutputType>`) has no entry point: no `Main` function and no top-level statements. Mirrors C# CS5001. When a function differs from `Main` only in case, such as Go-style `func main()`, the message adds "Did you mean 'Main'?" and the diagnostic is on that function. | Rename `func main()` to `func Main()`, write top-level statements, or set `<OutputType>Library</OutputType>`. A test project gets an empty generated entry point from the SDK; set `<GenerateProgramFile>false</GenerateProgramFile>` if it declares its own. |

## Constant floating-point conversion diagnostics (GS0635)

gsc folds a constant `float32` or `float64` value that converts to an integer type, `char`, or an enum of one of these types. A value in range truncates toward zero. Run-time conversions of a value that is NaN or out of range give different results on .NET 10 and .NET 11, so such a constant needs an explicit `unchecked` context. See [ADR-0219](adr/0219-floating-constant-integer-conversions.md) and issue #5767.

| Code | Severity | Meaning | Remedy |
| --- | --- | --- | --- |
| GS0635 | Error | A constant floating-point value that is NaN or out of the range of the target integer type converts outside an explicit `unchecked(...)` expression or `unchecked { }` block, for example `const a int8 = int8(300.5)`. The default context and `checked` both report it. Mirrors C# CS0221. | Correct the value, or write `unchecked(int8(300.5))` to accept the saturated value: the nearest bound of the type (`127` here), or `0` for NaN. |
| GS0637 | Error | An `as` expression tests a target type that the operand's static type can never convert to via a reference, boxing, unboxing, wrapping, or null conversion (for example `42 as string` or `nuint(1) as int64?`). Mirrors C# CS0039. | Use a compatible operand or target type, or apply an explicit value conversion with `cast[T](x)` or `T(x)` when one exists. |

## Field declaration diagnostics (GS0288)

See [ADR-0067](adr/0067-fields-require-var-keyword.md). Field declarations inside class/struct bodies must use `var` or `let`.

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0288 | Error | Field declarations require a `var` (mutable), `let` (read-only), or `const` (compile-time constant) keyword. | `struct Point { X int32 }` — must be written as `var X int32` (mutable), `let X int32` (read-only), or `const X int32 = …` (constant). |

## Class destructor diagnostics (GS0289–GS0292)

See [ADR-0068](adr/0068-deinit-destructor-support.md). The Swift-style `deinit { … }` form on a class is the source-level analog of a C# `~Type()` finalizer. Each diagnostic in this block guards the surface against shapes the destructor cannot legally have.

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0289 | Error | `deinit` is only valid on class types (not structs, ref-structs, interfaces, or enums). | `struct Point { var X int32 deinit { … } }` — value types do not have finalizers in the CLR. |
| GS0290 | Error | Only one `deinit` declaration is allowed per class. | A class body that declares `deinit { … }` twice — the C# finalizer surface only supports a single `~Type()` per type. |
| GS0291 | Error | `deinit` may not declare parameters. | `deinit(x int32) { … }` — a CLR finalizer is parameter-less. |
| GS0292 | Error | `deinit` may not declare a return type. | `deinit int32 { … }` — a CLR finalizer is `void`. |

## Null-coalescing compound assignment diagnostics (GS0298–GS0299)

See ADR-0072. `??=` (`a ??= b`) writes `b` into `a` only when the current value of `a` is `nil`. The diagnostics below guard the two binder rejection paths for misuse of the operator.

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0298 | Error | The left-hand side of `??=` must be of nullable type. | `var s = "hi"; s ??= "x"` — `s` has type `string` (non-nullable), so the operator can never fire. Either declare `s string?` or use a plain `=`. |
| GS0299 | Error | The left-hand side of `??=` must be assignable: a variable, parameter, field, property, or indexer. | `compute() ??= "v"` — the result of a method call is not an lvalue. Store the value first and `??=` into the variable. |

A read-only lvalue (`let x string? = nil; x ??= "v"`) reports the existing `GS0127` for parity with the simple assignment path.

## Arrow lambda and switch-arm `:` diagnostics (GS0302)

See [ADR-0074](adr/0074-arrow-lambda-and-colon-switch-arms.md). The lambda operator is now `->`; switch-expression arms separate pattern from result with `:`. The pre-existing `->` form on switch arms still parses for one release with a warning.

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0302 | Warning | `'->' in a switch-expression arm is deprecated; use ':' instead.` | `case 0 -> "zero"` — rewrite as `case 0: "zero"`. |

## Arrow function-type clause diagnostics (GS0303)

See [ADR-0075](adr/0075-arrow-function-type-clause.md). The canonical function-type clause is `(T1, T2, ...) -> R`; the legacy `func(T) R` spelling continues to parse for one release with a warning. The managed function-pointer form `*func(T) R` is a distinct ADR-0122 construct and is not deprecated.

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0303 | Warning | `'func(...)' as a type clause is deprecated; use the arrow form '(...) -> R' instead. The managed function-pointer form '*func(...) R' is a distinct construct and is not deprecated.` | `var f func(int32) int32 = …` — rewrite as `var f (int32) -> int32 = …`. Async variant: `async func(T) R` → `async (T) -> R`. |

GS0303 fires once per occurrence of the legacy `func` keyword in a *type-clause* position. It does **not** fire on function *declarations* (`func name(...) R { … }`), function *literals* (`func(...) R { … }` expressions), `delegate func(...)` named-delegate type declarations, or `*func(...) R` managed function-pointer types — all four keep `func`. Rewriting a function pointer as `*((...) -> R)` changes its meaning to a pointer to a managed delegate and produces GS0398.

## Lambda binding type-inference diagnostics (GS0304)

See [ADR-0076](adr/0076-lambda-binding-type-inference.md). When a `let` / `var` binding has neither an explicit function-type clause nor a lambda initializer whose parameter types are all spelled, the binder has no way to resolve the binding's type.

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0304 | Error | `Cannot infer the type of '<name>' from a lambda with untyped parameters; supply a function-type clause on the binding or annotate the lambda parameters.` | `let f = (x) -> x + 1` — fix by spelling either side, e.g. `let f = (x int32) -> x + 1` or `let f (int32) -> int32 = (x) -> x + 1`. |

GS0304 fires only when *both* sides of the binding are open. If the binding spells the function type, parameter types may be omitted on the lambda (the existing target-typing path). If the lambda's parameters are fully typed, the binding's type is inferred to the lambda's `(T1, ...) -> R` signature with the return type computed bottom-up from the body (single-expression: the expression's type; block body: the common type of every value-producing return path; if no `return` produces a value, `void`). Generic method calls that receive a lambda argument (`xs.Where(x -> x > 0)`) still go through the method-type-inference path and are unaffected.

## `:=` short variable declaration removal (GS0305)

See [ADR-0077](adr/0077-drop-colon-equals-short-variable-declaration.md). The Go-style `:=` short variable declaration was removed from the language; every binding site requires `let` (immutable) or `var` (mutable). The lexer keeps tokenising `:=` as `ColonEqualsToken` so the parser can emit a span-accurate diagnostic with a context-sensitive migration suggestion instead of cascading parse errors.

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0305 | Error | `':=' short variable declaration has been removed; use 'let' (immutable) or 'var' (mutable) instead (e.g. '<migration>').` | `x := 1` → `let x = 1` (or `var x = 1`). `for i := 0 ... 10` → `for i in 0 ... 10`. `for v := range xs` → `for v in xs`. `for k, v := range dict` → `for k, v in dict`. `await for x := range seq` → `await for x in seq`. `case v := <-ch` → `case let v = <-ch`. `for i := 0; i < n; i++` → `for var i = 0; i < n; i++`. `if x := init; cond` → `if var x = init; cond`. |

GS0305 fires at every parse position that previously accepted `:=` — statement scope, multi-target assignment, `for` and `await for` range and ellipsis loops, `for` / `if` simple-statement initialisers, and `select` case bindings — and recovers by synthesising the corresponding canonical token (`=` for declarations / multi-target assignment, `in` for the for-range and for-ellipsis and await-for-range forms) so subsequent binding, lowering, and emit see a well-formed tree and no cascade diagnostics fire on the same statement. The diagnostic's `Location` covers the `:=` token itself.

## Owned-receiver method warning, retired (GS0314)

See [ADR-0182](adr/0182-receiver-clause-is-always-extension.md), which supersedes [ADR-0079](adr/0079-restrict-receiver-clauses-to-non-owned-types.md). The Go-style receiver-clause form (`func (r T) M() { ... }`) is now unconditionally an extension, whether or not the current package owns `T`. There is no longer an owned-type meaning to warn about: a same-package instance method is declared inside the type body, full stop, with no receiver-clause alternative. Operator overloads (`func (a T) operator +(b T) T`) remain the one receiver-clause form that still attaches to an owned type, unchanged from ADR-0079.

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0314 | _Retired_ | Previously: a receiver-clause method on an owned class/struct warned that it should move into the type body. The owned-instance-method meaning of the receiver-clause form no longer exists (it is always an extension now), so there is nothing left to warn about; this diagnostic is no longer emitted. | — |

Migration note: a receiver-clause method on an owned class/struct that used to trigger this warning now binds as an extension instead of an instance method — see [ADR-0182](adr/0182-receiver-clause-is-always-extension.md)'s migration section for the compile-time and (for struct field mutation) silent-behavior consequences.

## Named-argument `=` separator retired (GS0524)

See [ADR-0161](adr/0161-retire-equals-named-argument-separator.md), which supersedes
[ADR-0080](adr/0080-deprecate-equals-named-arguments.md). Named arguments are written
`name: value` (issue #343). The legacy `name = value` spelling — deprecated by ADR-0080 with the
one-release `GS0315` warning — is **retired**: `=` after an identifier in argument position is no
longer a separator and parses as an ordinary assignment expression, exactly as `=` does in every
other expression position. `GS0315` no longer exists.

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0524 | Warning | `Argument '<name> = …' is an assignment to '<name>', not a named argument — the '=' named-argument separator was retired. Write '<name>: value' for a named argument, or '(<name> = value)' to assign deliberately.` | `Foo(timeout = 30)` — write `Foo(timeout: 30)` for a named argument, or `Foo((timeout = 30))` to assign. |

The warning exists because the two readings can differ **silently**: where `name` is both an
assignable variable in scope and a parameter of the callee, the old spelling now assigns and passes
the value positionally instead of binding by name. Where `name` is not in scope, the change is a
loud binder error (`GS0125`) instead.

Only a **bare** assignment argument warns. Parenthesising (`Foo((timeout = 30))`) states the
assignment intent unambiguously and is warning-free — it is the spelling cs2gs emits for a
value-position assignment. Parameter default values (`func f(x int32 = 0)`) and `with`-expression
field initializers (`p with { x = 10 }`) parse on separate paths and are unaffected.

## Pattern binding in boolean `is` expression (GS0525)

| ID | Severity | Summary | Example |
| --- | --- | --- | --- |
| GS0525 | Error | A boolean `is` pattern uses the switch binding spelling `name is Type`, which reads as an incoherent double test in expression position. Write the designation after the type (`is Type name`) to introduce a pattern variable, or use `if let` / `guard let` / `while let`. | `if value is text is string { }` |

## Invalid multi-assignment target (GS0526)

| ID | Severity | Summary | Example |
| --- | --- | --- | --- |
| GS0526 | Error | A multi-assignment target is not writable storage. Use a variable, field, property, array element, indexer, or pointer dereference. | `GetValue(), x = 1, 2` |

## Rectangular arrays (GS0527–GS0530)

| ID | Severity | Message | Example |
|---|---|---|---|
| GS0527 | Error | `Rectangular array rank is <rank>, but <count> index expression(s) were supplied.` | `let a = [2, 3]int32; let x = a[0]` |
| GS0528 | Error | `Rectangular array rank <rank> exceeds CLR maximum rank 32.` | A type or allocation with 33 dimensions. |
| GS0529 | Error | `Rectangular array initializer dimensions must be non-negative int32 constants.` | `let n = 2; let a = [n, 2]int32{1, 2, 3, 4}` |
| GS0530 | Error | `Rectangular array initializer requires <expected> element(s), but <actual> were supplied.` | `let a = [2, 3]int32{1, 2, 3}` |

## Constructor initializer instance access (GS0531)

| ID | Severity | Message | Example |
|---|---|---|---|
| GS0531 | Error | `Constructor initializer arguments cannot reference instance member '<name>' before the delegated or base constructor has run.` | `init() : base({ let self = this 1 }) { }` |

## `fallthrough` placement (GS0533–GS0534)

Issue #3501 A3: `fallthrough` gained Go semantics — legal only as the LAST
statement of a non-final `switch` arm, transferring into the next arm's body
without evaluating its pattern or guard. GS0168 (above) reports a misplaced
`fallthrough`; these report the two structural misuses.

| ID | Severity | Message | Example |
|---|---|---|---|
| GS0533 | Error | `'fallthrough' cannot be used in the final arm of a 'switch' statement.` | `switch x { case 1 { fallthrough } }` |
| GS0534 | Error | `'fallthrough' cannot target a 'switch' arm whose pattern declares bindings or that has a 'when' guard — the jump would skip their assignment.` | `case 1 { fallthrough } case string s { ... }` |

## Retired delegate-declaration spelling (GS0535)

Issue #3510: named delegates are declared with the standalone
`delegate Name(parameters) ReturnType;` form (trailing semicolon required —
it terminates the optional return-type clause the way extern natives and
interface bodiless members do, so a void delegate can no longer consume the
declaration that follows it). The ADR-0059 `type Name = delegate func(...)`
spelling reports this error and recovers, and `type` itself is no longer a
reserved keyword (erased aliases `type Name = Target` parse contextually).

| ID | Severity | Message | Example |
|---|---|---|---|
| GS0535 | Error | `The 'type <Name> = delegate func(...)' spelling is retired. Declare the delegate as 'delegate <Name>(parameters) ReturnType;' (trailing semicolon required; omit the return type for void).` | `type Greeter = delegate func(name string)` |

## Redundant null assertion (GS0536)

Issue #3501 (`!!` noise reduction): a user-written `!!` whose operand is
already non-nullable — statically, or through ADR-0069 smart-cast narrowing
— performs no useful work. The warning marks exactly the operator token so
the assertion can be deleted; cs2gs's migrate pipeline consumes it to strip
redundant assertions from translated output automatically.

| ID | Severity | Message | Example |
|---|---|---|---|
| GS0536 | Warning | `Redundant '!!': the value is already non-null here.` | `if s != nil { return s!! }` |

## Method-generic operator declarations (GS0537)

G# user-defined operators cannot declare method type parameters. Put generic
parameters on the containing type; operators on open generic containing types
remain supported.

| ID | Severity | Message | Example |
|---|---|---|---|
| GS0537 | Error | `Operator '<name>' cannot declare method type parameters; put generic parameters on the containing type instead.` | `func (left Value) op_Addition[T](right Value) Value` |

## Native-width emitted constants (GS0538)

CLR constant metadata has no architecture-independent `nint`/`nuint`
representation. Use `int64`/`uint64` for a compile-time package constant, or
`let` when runtime native width is required.

| ID | Severity | Message | Example |
|---|---|---|---|
| GS0538 | Error | `Constant '<name>' cannot use native-width type '<type>' when emitted as a field because CLR constant metadata has no native-width representation; use 'int64'/'uint64' or an immutable runtime 'let' binding.` | `const PageSize nint = 4096` |

## Tuple equality arity mismatch (GS0539)

[ADR-0171](adr/0171-tuple-equality-operators.md) / issue #3501: tuple
`==` / `!=` compares element-wise and is only defined between tuple operands
of the same arity. Comparing tuples of different arities is an error rather
than a constant `false`, matching C#.

| ID | Severity | Message | Example |
|---|---|---|---|
| GS0539 | Error | `Tuple equality requires operands of equal arity: '<left>' has arity <n> but '<right>' has arity <m>.` | `(1, 2) == (1, 2, 3)` |

## Named tuple elements (GS0540, GS0541, GS0542, GS0543)

[ADR-0172](adr/0172-named-tuple-elements.md): tuple types may name elements
name-first — `(line int32, column int32)` — and tuple literals may label
them — `(line: 1, column: 2)`. Names are metadata over the positional shape:
same-shape tuples differing only in names are identity-convertible. GS0541
warns only when an explicit tuple-literal label is renamed by the target
type (the C# CS8123 analog, issue #3643); converting a named-tuple-typed
value to a differently-named same-shape target is silent. `ItemN` at the wrong position and
`Rest` (used by the CLR ValueTuple encoding) are reserved; a name on a
parenthesized single element is an error because `(T)` is grouping, not a
1-tuple (issue #3315).

| ID | Severity | Message | Example |
|---|---|---|---|
| GS0540 | Error | `Tuple element name '<name>' is used more than once.` | `(line int32, line int32)` |
| GS0541 | Warning | `Tuple element name '<name>' is ignored because the target type names this position '<target>'.` | `let r (row int32, col int32) = (line: 1, column: 2)` (literal labels only; a named-value conversion is silent) |
| GS0542 | Error | `Tuple element name '<name>' is reserved<detail>.` | `(Item2 int32, x int32)`; `(Rest: 1, x: 2)` |
| GS0543 | Error | `An element name is only valid inside a tuple of two or more elements; a parenthesized single element is grouping.` | `(line: 1)`; `let x (line int32) = 1` |

## Variadic carrier construction (GS0544)

[ADR-0173](adr/0173-generalized-variadic-carriers.md) / issue #3627: a
variadic COLLECTION carrier (`...List[T]`, `...ReadOnlySpan[T]`) packs its
expanded call-site arguments via the carrier's CLR construction form
(`new List<T>(T[])`, the span's `T[]` constructor). Source-declared elements
and generic type parameters use symbolic constructor emission.
GS0544 reports an unavailable carrier representation, constructor, or collection builder.
For a source variadic declaration, use an array carrier (`...T`). For an imported API, pass an existing collection directly.

| ID | Severity | Message | Example |
|---|---|---|---|
| GS0544 | Error | `Variadic carrier '<carrier>' cannot be constructed over element type '<element>' at this call site; use an array carrier ('...T') or pass the collection directly.` | Expanded carrier without a supported constructor, or an inaccessible imported collection builder |

## Interpolated-string handler missing from the target framework (GS0545)

Issue #3730: interpolated strings lower to the C# 10 handler pattern
(`System.Runtime.CompilerServices.DefaultInterpolatedStringHandler`, ADR-0055).
The handler type and the `AppendFormatted<T>` overload each hole needs are
resolved from the compilation's **reference closure**, so they describe the
framework being compiled against rather than the SDK hosting `gsc`. When the
referenced framework does not declare the required member — a `netstandard2.x`
target, for example — the compile stops here instead of emitting a call the
target's runtime cannot resolve.

| ID | Severity | Message | Example |
|---|---|---|---|
| GS0545 | Error | `Interpolated strings require '<member>', which the referenced target framework does not provide. Reference a framework that declares it, or build the string explicitly.` | `let s = "v=$x"` compiled with a `netstandard2.1` reference closure |

## Emit-time well-known member missing from the target framework (GS0546)

Issue #3755 (issue #3705, family 3): the `fixed` / pointer lowering emits calls
to two well-known members — `System.Runtime.CompilerServices.Unsafe.AsPointer<T>`
for every pin, and `System.String.GetPinnableReference()` for the string-pin
form. Both are resolved from the compilation's **reference closure**, so they
describe the framework being compiled against rather than the SDK hosting `gsc`.

Neither is universally available. `Unsafe` is absent from `netstandard2.x`
altogether (it ships there as a NuGet package), and `String.GetPinnableReference()`
is absent from `netstandard2.1` even though `System.String` is present. Before
#3755 the probes read off the host, so a `fixed` statement compiled against such
a target reported success and emitted either a `TypeRef` scoped to the host's
`System.Private.CoreLib` or a `MemberRef` naming a method the target does not
declare — a `MissingMethodException` at the target's runtime. The compile now
stops here instead.

| ID | Severity | Message | Example |
|---|---|---|---|
| GS0546 | Error | `This construct lowers onto '<member>', which the referenced target framework does not provide. Reference a framework or package that declares it.` | `fixed p *int32 = values { }` compiled with a `netstandard2.1` reference closure |
## Ambiguous imported type reference (GS0547)

Issue #3734: a bare type name that two or more explicitly written `import`s
each resolve to a **different** CLR type in referenced metadata. Before #3734
the first import that resolved the name won silently, so the reference bound a
type chosen by the order of the import list rather than by anything the author
wrote — and when the two homonyms had compatible members the program compiled
and ran against the wrong type with no diagnostic at all. It is now an error,
matching C#'s `CS0104` and the two collisions gsc already rejected: GS0496 (the
same collision between two same-named **source** types) and GS0471 (the
`typeof(Name[_])` open-generic form).

Two imports that resolve the **same** type are not a collision (the choice does
not matter), and neither the compiler-synthesized `System` import nor an alias
import can make a name ambiguous: the first applies to every file and cannot be
removed by the author, and the second already names its target.

Silence it by saying which type you mean, using the spellings G# already has:

```gs
import Probe.Alpha
import Probe.Beta

// ambiguous — binds Probe.Alpha.Thing because that import comes first
Console.WriteLine(Thing.Name())

// either qualify the reference...
Console.WriteLine(Probe.Beta.Thing.Name())

// ...or alias it (issue #2273)
import Thing = Probe.Beta.Thing
```

In *construction* position (`Thing()`) the alias import is the escape hatch: a
package-qualified construction of an imported CLR type (`Probe.Beta.Thing()`)
is not a spelling gsc accepts today (GS0157).

| ID | Severity | Message | Example |
|---|---|---|---|
| GS0547 | Error | `Type '<name>' is ambiguous between imported '<first>' and imported '<second>'; it would bind '<chosen>' only because that import comes first. Spell the name qualified, or add an 'import Alias = Namespace.Type', to say which one you mean.` | `import Probe.Alpha` + `import Probe.Beta`, both exporting `Thing`, then a bare `Thing` |
| GS0548 | Warning | `'chan[<T>]()' constructs a rendezvous channel (capacity 0): a send completes only when a receiver takes the value. Pass a capacity for a buffered channel, or use 'Chan.Unbounded[<T>]()' if an unbounded buffer was intended.` | `let ch = chan[int32]()` |
| GS0549 | Error | `Cannot send on the receive-only channel type '<type>'; only a 'chan[T]' or 'out chan[T]' handle can send.` | `func f(ch in chan[int32]) { ch <- 1 }` |
| GS0550 | Error | `Cannot receive from the send-only channel type '<type>'; only a 'chan[T]' or 'in chan[T]' handle can receive.` | `func f(ch out chan[int32]) { let v = <-ch }` |
| GS0554 | Error | `'<form>' binds exactly <count>, not <actual>: a channel receive yields the element and an 'ok' flag.` | `let (v, ok, extra) = <-ch`; `for k, v in ch` |
| GS0555 | Error | `'while let <name> = <expr>' binds the channel itself; receive from it with 'while let <name> = <-<expr>' to loop until the channel is closed.` | `while let v = ch { }` where `ch` is a `chan[int32]` |
| GS0551 | Error | `'async let' starts a child of the enclosing 'scope', and there is none here; put it inside a 'scope' block.` | `async let user = fetch(id)` written outside any `scope` |
| GS0559 | Warning | `'<name>' is never awaited, so its work is started and then cancelled at the end of the scope.` | `scope { async let user = fetch(id) }` with no `await user` |
| GS0562 | Warning | `'<name>' is a rendezvous channel (capacity 0), so a batch operation on it degenerates to that many sequential transfers; give it a capacity to make batching pay.` | `let ch = chan[int32]()` then `await ch.ReceiveBatch(buffer, 1)` |
| GS0569 | Error | `'<name>' is an 'async let' binding; read it with 'await <name>' so the suspension is visible.` | `async let user = fetch(id)` then `let copy = user` |
| GS0574 | Error | `'await' makes '<name>' suspending, but its signature is fixed — inference stops at an entry point, an 'open'/'override'/interface member, an accessor, a constructor, an operator, an iterator, a function literal, and an 'unsafe' or 'fixed' body. Move the awaited work into a 'suspend func' or an 'async func' and call that from here; where the form allows it, declaring this one that way works too.` | `open func read() int32 { return await answer() }` |
| GS0575 | Error | `Cannot 'await' in the body of a 'lock' statement: the monitor is thread-affine and reentrant, so a continuation that resumes on another thread would exit a lock it does not hold. Move the awaited work outside the 'lock' (C# spells the same rule CS1996).` | `lock o { v = await answer() }` |
| GS0576 | Error | `Cannot 'await' inside a 'go' operand: the spawn takes the call, and an await nested in its arguments has no place to suspend. Bind the awaited value to a local first, then 'go' the call that uses it.` | `go consume(await fetch())` |
| GS0577 | Error | `Type '<type>' has no member '<member>' of its own. '<member>' is declared by the interface '<interface>', which '<type>' implements explicitly, so it is not part of the type's own surface. Reach it through an interface-typed receiver instead.` | `map[string, int32]{}.Contains("k")` — `Contains` on `Dictionary<K, V>` is an explicit `ICollection<KeyValuePair<K, V>>` / `IDictionary` implementation |
| GS0580 | Error | `Type parameter '<name>' does not carry the '<constraint>' constraint that type parameter '<parameter>' requires, so this instantiation is not valid for every '<name>'. Forward the constraint onto the declaration of '<name>' (C# spells the same rule CS0314).` | `class Unforwarded[T] : Handler[T]` where the imported `Handler<TOptions>` declares `where TOptions : SchemeOptions` |
| GS0581 | Error | `Circular constraint dependency involving '<type-parameter>' and '<type-parameter>'. A type parameter cannot, directly or through a chain of type-parameter constraints, be constrained by itself.` | `class Cyc[A B, B A]` — `A` is constrained by `B`, which is constrained by `A` (C# spells the same rule CS0454) |
| GS0582 | Error | `The <method-group-kind> '<name>' cannot be used as a value without a target delegate type. Invoke it with '(...)' or convert it to a delegate.` The kind distinguishes user/imported and instance/static/extension method groups. | `items.Add.ToString()` — `Add` is an imported instance method group, not a value |
| GS0583 | Error | `Attribute '<name>' has no constructor that accepts the argument list (<argument types>). Change the arguments to match one of its constructors (C# spells the same rule CS1729 and CS1503).` | `@Many([]object{1})` where `ManyAttribute` declares only `ManyAttribute(Type[] values)` — before #4097 the whole attribute was dropped from the assembly with no diagnostic |
| GS0584 | Error | `Constructor parameter '<name>' of user-defined attribute '<attribute>' has type '<type>', which is not a valid attribute parameter type. An attribute constructor parameter must be a primitive, string, System.Type, object, an enum, or a 1-D array thereof (C# spells the same rule CS0181, and reports it on the attribute's declaration rather than on each use).` | `class BadAttribute(Value Widget) : Attribute` applied as `@Bad(nil)`, where `Widget` is a class — `csc` reports CS0181 on the same shape. Unreachable for this shape as of #4143: GS0585 now rejects the declaration before any use exists |
| GS0585 | Error | `Attribute constructor parameter '<name>' has type '<type>', which is not a valid attribute parameter type. An attribute constructor parameter must be a primitive, string, System.Type, object, an enum, or a 1-D array thereof (C# spells the same rule CS0181).` | `class BoxedAttribute(Value Holder) : Attribute` where `Holder` is an ordinary class — reported on the class's own declaration, even if the attribute is never applied anywhere |
| GS0558 | Warning | `'<name>' is a suspending function; called from a function that neither suspends nor is 'async', it blocks the calling thread until it completes. Make the caller a 'suspend func' or an 'async func', or accept the block at a root such as the entry point.` | `defer Clean()` in an `open func` when `Clean` is suspending. The caller blocks at block exit. |
| GS0556 | Error | `A select arm's 'when' guard must be a 'bool'; '<type>' is not.` | `select { case <-ch when 1 { } }` |
| GS0557 | Error | `'case cancelled' observes the ambient context, and there is none here; put the select inside a 'scope', or take a 'ctx Context' parameter.` | `select { case cancelled { } case <-ch { } }` written outside any `scope` |
| GS0564 | Warning | `'<name>' is both sent to and received from by this select, so it can complete by talking to itself.` | `select { case ch <- 1 { } case <-ch { } }` |
| GS0566 | Error | `'<retired form>' has been retired; <guidance naming the replacement>` | `make(chan int32, 3)` (use `chan[int32](3)`), `close(ch)` (use `ch.Close()`) |
| GS0567 | Error | `The 'chan T' type-clause spelling has been removed; use 'chan[<T>]' instead.` | `var ch chan int32` |

## Pattern variable outside its definitely-assigned region (GS0532)

[ADR-0166](adr/0166-is-pattern-variables.md): a designation in a boolean `is`
pattern (`value is string text`, `value is { Length: > 0 } text`,
`values is [..rest]`) introduces a read-only pattern variable that is in scope
exactly where C# would consider it definitely assigned — the right operand of
`&&` (or of `||` after a negated test), the branches selected by the
condition, the loop body, the guarded switch arm, and the statements after an
`if` whose other branch always exits. Reading it anywhere else is a
definite-assignment error rather than an unknown name.

| ID | Severity | Message | Example |
|---|---|---|---|
| GS0532 | Error | `Pattern variable '<name>' is not definitely assigned here; it is only usable where its pattern is known to have matched — the right operand of '&&' (or of '\|\|' after a negated test), the branches selected by the condition, and the statements after an 'if' whose other branch always exits.` | `if value is string s { }` followed by `s.Length`; `value is string s \|\| s.Length > 0` |

## Default-interface-method diagnostics (GS0318–GS0321)

See [ADR-0085](adr/0085-default-interface-methods-implementation.md) (which supersedes the deferral in ADR-0018). Interfaces may now expose default-method bodies; classes that implement the interface inherit the default unless they declare their own override. The four diagnostics below cover the conflict, dropped-default, missing-implementer, and deferred-modifier cases.

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0318 | Error | `<Kind> '<C>' inherits conflicting default implementations of '<Name>' from interfaces '<IA>' and '<IB>'. Declare '<C>.<Name>' explicitly to disambiguate.` | Two unrelated interfaces both supply a default body for the same signature; the class or struct fails to override. |
| GS0319 | Error | `<Kind> '<C>' relied on a default implementation of '<I>.<Name>' that was removed. Declare an explicit override on '<C>'.` | Reserved for a class or struct that relied on a removed default-interface implementation. |
| GS0320 | Error | `<Kind> '<C>' does not implement interface method '<I>.<Name>' and the interface does not provide a default.` | Replaces the historical GS0187 path when a class or struct omits a method that has no default. |
| GS0321 | Error | `Modifier '<modifier>' on interface method '<Name>' is not yet supported; 'open', 'override', and 'sealed override' interface members are deferred.` | Fires when an interface method body carries a deferred modifier such as `open`, `override`, or `sealed override` — the parser accepts the shape so the binder can report a precise diagnostic. `private` is supported and no longer fires GS0321. `static` is not a modifier on interface methods; static-virtual members are declared inside the interface's `shared { … }` block. |
| GS0368 | Error | `Interface method '<Name>' has no body and must be terminated with ';'; a bodyless 'func' uses ';' as its no-body marker, mirroring P/Invoke.` | A body-less interface method (abstract instance method, or an abstract static slot inside the interface's `shared { … }` block) must end with `;`. A method with a `{ … }` body takes no `;`. |

The historical `GS0186` ("Interface method may not have a body.") is no longer emitted; ADR-0085 explicitly unblocks default-interface methods. The diagnostic code is retained as a reserved slot for backwards compatibility but the binder no longer fires it.

## P/Invoke diagnostics (GS0322–GS0329)

ADR-0086 / issue #727 introduces `@DllImport`-annotated function declarations whose body is a single `;` token (no managed body). The compiler emits CLR `PinvokeImpl` metadata for these declarations. The following diagnostics flag malformed P/Invoke shapes — every check is performed by `PInvokeBinder`, and an unannotated `;` body is rejected by GS0325. The historical blanket-rejection at GS0211 no longer fires.

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0322 | Error | `@DllImport` requires a non-empty library name as its first positional argument. | `@DllImport func F() int32;` — missing the library name. |
| GS0323 | Error | P/Invoke parameter or return type `{type}` is not in the supported marshalling table. | `@DllImport("libc") func F(o Object) int32;` — `Object` needs an explicit supported runtime-marshalling descriptor. |
| GS0324 | Error | Function `{name}` is annotated `@DllImport` but has a managed body; P/Invoke declarations must use a `;` body. | `@DllImport("libc") func F() int32 { return 0 }`. |
| GS0325 | Error | Function `{name}` has no body; only functions annotated with `@DllImport`, `@LibraryImport`, or `@UnsafeAccessor` may use a `;` body marker. | `func F() int32;` with none of these attributes. |
| GS0326 | Error | `@DllImport`, `@LibraryImport`, or `@UnsafeAccessor` (the attribute actually used) is not supported on this function shape (`{reason}`). For `@UnsafeAccessor` the function must be static, non-async, body-less, not an interface member, and not also a P/Invoke. | `@DllImport("libc") async func F() int32;` — async functions, generic functions, instance/extension methods, members of generic types, and ref-returning functions are all disallowed. A static member in a class or struct `shared { … }` block is supported. |
| GS0327 | Error | `@DllImport` or `@StructLayout` `CharSet` value `{value}` is not recognised; valid values are `CharSet.Ansi`, `CharSet.Unicode`, `CharSet.Auto`, and `CharSet.None`. | `@DllImport("libc", CharSet: "Utf8")`. |
| GS0328 | Error | `@DllImport` `CallingConvention` value `{value}` is not recognised; valid values are `CallingConvention.Winapi`, `Cdecl`, `StdCall`, `ThisCall`, and `FastCall`. | `@DllImport("libc", CallingConvention: "MyCall")`. |
| GS0329 | Error | `@DllImport` `EntryPoint` must be a non-empty string. | `@DllImport("libc", EntryPoint: "")`. |

See ADR-0086 for the complete attribute-knob table, supported marshalling types, and a worked example.

## `@LibraryImport` P/Invoke diagnostics (GS0342–GS0344)

ADR-0092 / issue #758 adds the modern source-generator-shaped `@LibraryImport`
attribute. The compiler emits an explicit managed marshalling stub that calls
a hidden blittable inner P/Invoke, so the runtime never auto-marshals at the
unmanaged boundary. The attribute reuses the body-shape, library-name, and
unsupported-type checks above (GS0322–GS0329); the codes below cover the
surface unique to `@LibraryImport`.

| ID | Severity | Description |
|----|----------|-------------|
| GS0342 | Error | Function `{name}` is annotated with both `@DllImport` and `@LibraryImport`; choose one. |
| GS0343 | Error | `StringMarshalling` value `{value}` is not a valid `StringMarshalling` member; use `Utf8` or `Utf16`. |
| GS0344 | Error | `@LibraryImport` function `{name}` has a `string` surface (parameter or return) and must specify `StringMarshalling: StringMarshalling.Utf8` or `StringMarshalling.Utf16`. |

`string` return types are supported (issue #1504): the inner P/Invoke returns
the raw native pointer and the outer stub materializes the managed string via
`Marshal.PtrToStringUTF8`/`PtrToStringUni`. The returned native buffer is
treated as non-owning (it is not freed). The retired GS0345 code (which used to
reject a `string` return) is no longer emitted and is not reused.

See ADR-0092 for the full design rationale.

## Struct / class P/Invoke marshalling diagnostics (GS0346–GS0351)

ADR-0093 / issue #759 adds `@StructLayout(LayoutKind.…)` on `struct` / `class`
declarations and `@FieldOffset(N)` on the fields of `Explicit`-layout types.
Both are CLR *pseudo-custom attributes* — the runtime reconstructs them at
reflection time from the `ClassLayout` / `FieldLayout` metadata-table rows,
so the emitter writes those rows directly and skips the normal
`CustomAttribute` encoding.

| ID | Severity | Description |
|----|----------|-------------|
| GS0346 | Error | `@StructLayout(LayoutKind.{value})` is not supported; v1 accepts only `LayoutKind.Sequential` and `LayoutKind.Explicit`. `LayoutKind.Auto` is rejected because the CLR may reorder fields, breaking ABI. |
| GS0347 | Error | Field `{field}` of explicit-layout struct `{type}` is missing a `@FieldOffset(N)` annotation; every field of an `Explicit`-layout type must carry one. |
| GS0348 | Error | `@FieldOffset` on field `{field}` of `{type}` is only valid inside an `Explicit`-layout type; declare `@StructLayout(LayoutKind.Explicit)` on the enclosing struct or drop the annotation. |
| GS0349 | Error | Type `{type}` does not have a supported P/Invoke layout. Use a blittable layout or a formatted value type with supported field representations for this signature position. |
| GS0350 | Error | `@FieldOffset({value})` value is not a valid non-negative `int32`. |
| GS0351 | Error | Class `{type}` cannot be used as the return type of a P/Invoke function; return a struct or `nint` instead. |
| GS0710 | Warning | `DisableRuntimeMarshalling` ignores the indicated field's `@MarshalAs` descriptor. The call uses the unmanaged layout of the field. |

See ADR-0093 for the full blittability rules, interaction with ADR-0086 /
ADR-0092, and the class-by-reference policy.

## P/Invoke `ref` / `out` / `in` parameter diagnostic (GS0352)

With assembly-level `@assembly: DisableRuntimeMarshalling`, P/Invoke cannot
use any `ref`, `out`, or `in` parameter (GS0352), even with a blittable
pointee. The compiler also rejects signatures that require managed
marshalling (GS0323), options such as `SetLastError: true` (GS0326), and
parameter or return `@MarshalAs` conversions (GS0360). For `@LibraryImport`,
the existing UTF-8 and UTF-16 wrappers pass native pointers, so their
string parameters and returns do not require CLR runtime marshalling.

ADR-0094 / issue #760 lifts the v1 blanket rejection of `ref`/`out`/`in`
parameters on a P/Invoke declaration (the old GS0326 path) and routes
unsupported pointee types through the tailored GS0352 diagnostic. The
rule is "the pointee must be blittable": blittable primitives
(`int8`…`int64`, `nint`/`nuint`, `float32`/`float64`) and
`@StructLayout`-annotated structs are accepted; `bool`, `char`,
`string`, `object`, decimal, slices, sequences, classes, and nullable
value types are rejected.

| ID | Severity | Description |
|----|----------|-------------|
| GS0352 | Error | `'ref'/'out'/'in'` parameter `<name>` requires a blittable pointee; `<T>` is not blittable. Use a blittable primitive (`int8`…`int64`, `nint`/`nuint`, `float32`/`float64`), or a struct annotated with `@StructLayout(LayoutKind.Sequential)`. |

The struct-pointee path continues to use GS0349 (same remediation as the
by-value struct case). GS0326 still fires for the remaining function-shape
constraints (async / generic / instance / extension / `shared` / ref-return).
See ADR-0094 for the full pointee table and worked examples.

## P/Invoke `@MarshalAs` parameter override diagnostics (GS0357 – GS0360)

`@MarshalAs(UnmanagedType.…)` is encoded on fields, parameters and returns as CLR `FieldMarshal` metadata. The binder validates supported type and marshaller combinations.

| ID | Severity | Description |
|----|----------|-------------|
| GS0357 | Error | The `@MarshalAs` unmanaged type is not a defined `UnmanagedType` value. |
| GS0358 | Error | `@MarshalAs(UnmanagedType.{X})` is not valid on parameter `{name}` of type `{T}`. The per-UnmanagedType type-compatibility table defines which G# types each marshaller accepts. |
| GS0359 | Error | `@MarshalAs(UnmanagedType.{X})` requires `{arg}`. `ByValTStr` requires `SizeConst`; `CustomMarshaler` requires `MarshalType` or `MarshalTypeRef`. |
| GS0360 | Error | `@MarshalAs` is not supported for this combination, such as a `@LibraryImport` string override or inline-field marshalling on a parameter or return. |

See ADR-0096 for the original marshalling design, ECMA-335 II.23.4 for descriptor encoding,
and the interaction with ADR-0086 (`@DllImport`), ADR-0092
(`@LibraryImport`), ADR-0093 (struct marshalling), ADR-0094 (ref/out/in),
and ADR-0095 (function pointers).

## Inline field initializer diagnostics (GS0375–GS0377)

Issue #948 added inline `const`/`let`/`var` field initializers (`= expr` on a
field declaration in a type body). The following diagnostics enforce their
constraints.

| ID | Severity | Summary |
| --- | --- | --- |
| GS0375 | Error | A `const` field requires an initializer (e.g. `const X int32 = 10`). |
| GS0376 | Error | A `const` field initializer must be a compile-time constant expression. |
| GS0377 | Error | A field initializer cannot reference the instance member or constructor parameter `{name}` (field initializers run before the constructor body, so `this` is not available). Assign it in an `init(...)` constructor instead. |

## Self-inheritance diagnostic (GS0378)

Issue #949: a class may name itself as a generic type *argument* in its own
base/implements clause (the common `class Shape : IEquatable[Shape]` pattern is
legal). However, naming itself directly as its own base class is an illegal
self-inheritance cycle and is reported here.

| ID | Severity | Summary |
| --- | --- | --- |
| GS0378 | Error | Class `{name}` cannot inherit from itself (e.g. `class A : A` or the generic `class A[T] : A[T]`). Naming the enclosing type merely as a type argument of a base/interface type — `class Shape : IEquatable[Shape]` — is legal.  | |

## Struct base-clause diagnostic (GS0382)

Issue #976: a `struct` (CLR value type) may declare an implemented-interface
clause (`struct Money : IEquatable[Money] { … }`), mirroring a `class`. Because
every value type always derives from `System.ValueType`, a struct's clause may
list **interfaces only** — naming a class or another struct as a base type is
rejected here.

| ID | Severity | Summary |
| --- | --- | --- |
| GS0382 | Error | Struct `{structName}` cannot declare base type `{baseTypeName}`; a struct may only implement interfaces.  | |

## Abstract member diagnostics (GS0386–GS0388)

Issue #987: a no-body `open func F() R;` inside an `open class` is the
canonical G# spelling of a C# `abstract` method. The declaring type is
abstract (emitted with `TypeAttributes.Abstract`) and cannot be instantiated;
a concrete (non-`open`) subclass must override every inherited abstract member.

| ID | Severity | Summary |
| --- | --- | --- |
| GS0386 | Error | Cannot create an instance of the abstract type `{typeName}`. |
| GS0387 | Error | `{className}` does not implement inherited abstract member `{declaringType}.{member}`. |
| GS0388 | Error | Abstract method `{methodName}` must be declared `open` inside an `open class`; `{className}` is not open or the method omits `open`. |

## `init()` constraint construction diagnostic (GS0389)

Issue #988: a type parameter that carries an `init()` default-constructor
constraint (`[T init()]`) may be constructed inside the generic body with the
call-like spelling `T()`. The construction lowers to a reified
`System.Activator.CreateInstance<T>()` (ADR-0087), which works for both
reference types with a public parameterless constructor and value types.
(The constraint keyword was renamed from `new()` to `init()` by issue #997.)

| ID | Severity | Summary |
| --- | --- | --- |
| GS0389 | Error | `Cannot construct '<T>()' because type parameter '<T>' has no 'init()' constraint; add an 'init()' constraint (e.g. '[<T> init()]') to allow construction.` |

GS0389 fires when the body constructs a type parameter (`T()`) that does not
declare an `init()` constraint. A type **argument** that cannot satisfy the
`init()` constraint at the instantiation site is reported separately as GS0152.
Mirrors C# CS0304.

## `and`/`or`/`not` pattern combinator diagnostic (GS0390)

Issue #992: switch patterns may be combined with the contextual keywords `and`,
`or`, and `not` (precedence: `not` > `and` > `or`; parentheses override). A type
pattern that introduces a binding variable (`<ident> is T`) is not allowed under
`or`, nested `not`, or switch-pattern `not`, because the variable would not be
definitely assigned when the arm runs (mirrors C# CS8780). The boolean
is-expression form `value is not T name` is the exception: `name` is assigned
on the false edge.

| ID | Severity | Summary |
| --- | --- | --- |
| GS0390 | Error | `A pattern variable ('<name>') may not be declared under an 'or' or 'not' pattern; it would not be definitely assigned. Use '_' instead.` |

GS0390 fires when a binding type pattern appears under `or`, nested `not`, or
switch-pattern `not`. Use the discard `_` (e.g. `_ is Dog or _ is Cat`) or move
the binding to a definitely assigned position.

## Interface base-clause diagnostic (GS0391)

Issue #1006: an interface may extend one or more base interfaces via a `: A, B`
clause (mirroring C# `interface B : A`). Every entry in the clause must resolve
to an interface — a G# interface or an imported CLR interface. Naming a class or
struct as a base type is rejected.

| ID | Severity | Summary |
| --- | --- | --- |
| GS0391 | Error | `Interface '<interfaceName>' cannot declare base type '<baseTypeName>'; an interface may only extend other interfaces.` |

GS0391 fires when an interface's base clause names a class or struct. Remove the
offending entry (an interface may only extend interfaces).

## User-defined conversion operator diagnostics (GS0393–GS0395)

| ID | Severity | Summary |
| --- | --- | --- |
| GS0393 | Error | `A user-defined '<implicit/explicit>' conversion operator must take exactly one by-value parameter (the source operand).` |
| GS0394 | Error | `A user-defined conversion operator must convert to or from a user type declared in the same package, and its source and target types must differ.` |
| GS0395 | Error | `Duplicate user-defined conversion operator: a conversion from '<source>' to '<target>' is already declared on this type.` |

These fire on conversion operators declared with `func operator implicit (x T) U`
or `func operator explicit (x T) U` (issue #1017). `GS0393` requires exactly one
parameter; `GS0394` requires that at least one of the source or target type is an
owned struct and that the two types differ; `GS0395` rejects a second conversion
(implicit or explicit) with the same source/target pair.

## Standalone range from-end marker diagnostic (GS0410, retired)

| ID | Severity | Description |
|----|----------|-------------|
| GS0410 | _Retired_ | Previously: a standalone range could not start with a from-end `^` marker. Prefix `^x` is now a first-class `System.Index` expression and one's-complement is `~x`, so `^a..^b` is valid; this diagnostic is no longer emitted. | — |

GS0410 was reported for a standalone range that began with `^` while prefix
`^` still meant one's-complement. ADR-0187 retired it: `^x` is a
`System.Index` expression in every position and `~x` is one's-complement.

## Stackalloc initializer diagnostics (GS0411–GS0412)

| ID | Severity | Description | Example trigger |
|----|----------|------------------------------|-----------------|
| GS0411 | Error | A count-inferred `stackalloc []T` requires an initializer. | A count-inferred `stackalloc []T` written without a brace-delimited initializer, so its length is undeterminable (e.g. `stackalloc []int32`). Supply an initializer (`stackalloc []int32{1, 2, 3}`) or spell the count explicitly (`stackalloc [n]T`). |
| GS0412 | Error | A `stackalloc [n]T{…}` initializer length must match the explicit count. | A `stackalloc [n]T{…}` whose explicit constant count `n` disagrees with the number of initializer elements (e.g. `stackalloc [2]int32{1, 2, 3}`). As in C#, the two must match; use the count-inferred `stackalloc []T{…}` to avoid repeating the length. |

GS0411 and GS0412 cover the `stackalloc [n]T` initializer forms added in issue
#1041 (G#-style array grammar, ADR-0124 / issue #1057). The count-inferred
shape `stackalloc []T{…}` takes its length from the initializer, so an empty
`[]` with no initializer (GS0411) cannot be sized. When an explicit count is
spelled alongside an initializer (`stackalloc [n]T{…}`), the two must agree
exactly, mirroring C# (GS0412); use the count-inferred shape to avoid repeating
the length.

## Ambiguous imported static member diagnostic (GS0414)

| ID | Severity | Description |
|----|----------|-------------|
| GS0414 | Error | An unqualified reference to a `shared` member is ambiguous between two or more imported types (the G# form of C# `using static`). Qualify it with the owning type name.  | |

GS0414 supports the static-import feature (issue #1201): a non-alias type
import (`import Ns.Type`) brings that type's `shared` members into scope for
unqualified reference. When the same bare name is exposed by `shared` members of
two or more imported types, the reference cannot be resolved unambiguously and
GS0414 fires — but only at the use site, mirroring C# `using static`
ambiguity. Qualify the call or identifier with the owning type
(`EnumUtil.GetValues()`) to disambiguate. See ADR-0134.

## `sizeof` operand diagnostic (GS0415)

| ID | Severity | Description |
|----|----------|-------------|
| GS0415 | Error | The operand of `sizeof(T)` must be an unmanaged type — a blittable primitive, an enum, a value struct whose fields are all unmanaged, a pointer, or a generic type parameter constrained `unmanaged`.  | |

GS0415 supports the user-facing `sizeof(T)` expression (issue #1336, ADR-0135).
`sizeof` yields the size in bytes of an unmanaged type and lowers to the CIL
`sizeof` opcode, which accepts a generic type token. A reference type
(`sizeof(string)`), or a generic type parameter that is *not* constrained
`unmanaged` (`func F[T any]() int32 { return sizeof(T) }`), has no statically
known unmanaged size and is rejected with GS0415. Constrain the type parameter
`unmanaged` (`[T unmanaged]`) to make `sizeof(T)` legal.

## Nesting-too-deep diagnostic (GS0417)

| ID | Severity | Description |
|----|----------|-------------|
| GS0417 | Error | The source nests expressions, types, statements, patterns, or string-interpolation holes more deeply than the compiler's recursion limit. Simplify or flatten the nesting.  | |

GS0417 supports the parser/lexer recursion-depth guard (issue #1602). The
recursive-descent parser enforces a hard recursion limit at every self-nesting
parse family (expressions, type clauses, statements, patterns, nested type
declarations, and the speculative type-clause lookahead), and the lexer bounds
the nesting of string-interpolation holes (`"${"${…}"}"`). Without the guard,
a few kilobytes of deeply nested input — e.g. thousands of unbalanced
`a[a[a[…` or `((((…`, exactly what an editor buffer looks like mid-edit —
terminate the whole process with an uncatchable `StackOverflowException`.
Past the limit the parser reports GS0417 once, recovers with a placeholder
node, and finishes the parse normally, mirroring Roslyn's CS8078 ("an
expression is too long or complex to compile"). Realistic programs never
approach the limit; generated code that does should be restructured to reduce
nesting depth.

## Additional language diagnostics (GS0270–GS0418)

| ID | Severity | Description | Example trigger |
|----|----------|------------------------------|-----------------|
| GS0270 | Error | The `as` operator targets a non-nullable value type; use a reference type or nullable value type instead.  | |
| GS0274 | Error | `nil` is supplied to a non-nullable parameter of an attribute constructor.  | |
| GS0275 | Warning | `.GetAwaiter().GetResult()` is called directly on a `ValueTask` or `ValueTask[T]`; convert it to `Task` with `.AsTask()` first.  | |
| GS0278 | Error | A convenience initializer does not delegate to another initializer with `init(args)` before any other statement.  | |
| GS0279 | Error | A convenience initializer declares `: base(args)` instead of delegating to another initializer with `init(args)`.  | |
| GS0280 | Error | An `init(args)` constructor self-delegation appears outside a class constructor body.  | |
| GS0281 | Error | A designated initializer delegates to a sibling `init(args)` overload instead of chaining to its base class.  | |
| GS0282 | Error | A convenience initializer delegates to itself.  | |
| GS0283 | Error | No sibling initializer overload matches an `init(args)` self-delegation call.  | |
| GS0284 | Error | An explicit `init(...)` duplicates the constructor synthesized from the type's primary-constructor parameters.  | |
| GS0293 | Error | No enclosing loop is labeled `<label>` (in `break <label>` / `continue <label>`). |
| GS0294 | _Retired_ | Previously: labels could only be applied to loop statements. Non-loop labels are now valid `goto` targets; this diagnostic is no longer emitted. |
| GS0295 | Warning | Label `<label>` shadows an enclosing loop label of the same name; the inner label wins for nested `break` / `continue`. |
| GS0296 | Error | The right-hand side of an `if let` / `guard let` / `while let` binding must be of nullable type; non-nullable initializers have nothing to strip. |
| GS0297 | Error | A `guard let` else block can fall through instead of unconditionally exiting with `return`, `throw`, `break`, or `continue`. |
| GS0300 | Warning | A null-conditional index access uses a non-nullable receiver; use ordinary indexing instead. |
| GS0301 | Error | Null-conditional indexing `?[]` is not allowed on the left-hand side of an assignment. Use a plain `[]` after a nil-check, an `if let` binding, or the `??=` compound assignment instead. |
| GS0306 | Error | A declaration uses the removed `type Name <kind>` form instead of putting the aggregate-kind keyword first. |
| GS0307 | Error | The `record` keyword has been removed; use `data struct Name` (value-typed) or `data class Name` (reference-typed). |
| GS0308 | Error | `inline` is applied to an aggregate kind other than `struct`. |
| GS0309 | Error | `open` is applied to an aggregate kind other than `class`. |
| GS0310 | Error | `sealed` is applied to an aggregate kind other than `class` or `interface`. |
| GS0311 | Error | `data` and `inline` are combined on the same declaration. |
| GS0312 | Error | `open` and `sealed` are combined on the same declaration. |
| GS0313 | Warning | Non-exhaustive `switch` over a sealed-hierarchy base or discriminated-union enum. |
| GS0316 | Retired | Retired: the concurrency syntax (`go`, `chan[T]`, `<-`, `select`) is part of the language and no longer gated behind `import Gsharp.Extensions.Go`. |
| GS0317 | Retired | Retired: `len`, `cap`, `append`, and `delete` are no longer built-ins, so there is no import gate to miss; a call to one reports GS0566 naming the member replacement. |
| GS0330 | Error | An unsupported member (such as an `init` block or `event`) is declared inside an interface `shared` block; only `func`, `prop`, `var`, `let`, and `const` members are allowed. |
| GS0331 | Error | `<Kind> '<C>' does not implement static-virtual interface method '<I>.<Name>', and the interface provides no default body.` |
| GS0332 | Error | `<Kind> '<C>' declares instance method '<Name>' but interface '<I>.<Name>' is static-virtual; declare it inside a 'shared { … }' block.` |
| GS0333 | Error | A constrained static access through a type parameter either is not a member name or names no static-virtual member on any interface constraint. |
| GS0334 | Error | `Private interface member '<I>.<Name>' is not accessible from this context; private helpers are visible only to sibling members of the same interface.` |
| GS0335 | Error | `Private interface method '<I>.<Name>' must declare a body; abstract private helpers are not allowed.` |
| GS0336 | Error | `<Kind> '<C>' declares method '<Name>' that clashes with private interface helper '<I>.<Name>'; private interface helpers are interface-internal and cannot be overridden by implementers.` |
| GS0337 | Error | `Modifier 'private' on interface member '<Name>' of kind '<Kind>' is not supported. The v1 surface accepts 'private' only on instance / static methods.` |
| GS0338 | Error | `base[IFoo]` names an interface not implemented by the enclosing type, or appears outside an instance member. |
| GS0339 | Error | `Interface '<I>' does not declare a member named '<Name>' reachable via 'base[<I>]'.` |
| GS0340 | Error | `Interface member '<I>.<Name>' is abstract; there is no default implementation to delegate to via 'base[<I>]'.` |
| GS0341 | Error | `Interface member '<I>.<Name>' is a private helper and is not reachable via 'base[<I>]'.` |
| GS0353 | Error | Delegate-typed P/Invoke parameter `<name>` of type `<T>` requires the delegate declaration to be annotated with `@UnmanagedFunctionPointer(CallingConvention.Cdecl)` (or a matching calling convention). |
| GS0354 | Error | Unknown calling convention `<name>` on an `unmanaged` function-pointer type clause: no `System.Runtime.CompilerServices.CallConv<name>` type is available in the compilation's references. Use one of the legacy conventions (`Cdecl`, `Stdcall`, `Thiscall`, `Fastcall`) or a name with a matching CallConv type. |
| GS0355 | Error | Returning a managed delegate `<T>` from a P/Invoke declaration is not supported. Declare the return as `unmanaged[CC] (...) -> R` (a raw function pointer) or `nint` and wrap manually with `Marshal.GetDelegateForFunctionPointer`. |
| GS0356 | _Retired_ | Previously: raw function-pointer type clause is missing its calling-convention slot. The slot is now optional — bare `unmanaged (...) -> R` is the platform-default unmanaged calling convention; this diagnostic is no longer emitted. |
| GS0361 | Error | Type parameter `<T>` carries the mutually exclusive constraints `<first>` and `<second>`. The two combinations that fire today are `class struct` (a type cannot simultaneously be a reference type and a value type) and `struct init()` (the `init()` flag is redundant because the CLR's `NotNullableValueTypeConstraint` already implies `DefaultConstructorConstraint` per ECMA-335 II.10.1.7). |
| GS0362 | Error | A value needs a type from context. For a bare `default` literal, write `default(T)` or supply a target type. For a lambda that returns only `nil`, supply a function or delegate type, or give a result an explicit type. |
| GS0363 | Error | The C# `params` keyword is not supported in G#. Use the canonical variadic spelling `name ...T` (Go-style); inside the function body the parameter has type `[]T`. |
| GS0364 | Error | A function signature may declare at most one variadic parameter. |
| GS0365 | Error | A variadic parameter slot in an anonymous function-type clause must use the slice form `[]T`; got `<typeName>`. |
| GS0366 | Error | The `map[K]V` type-clause spelling has been removed; use `map[{key},{value}]` instead. |
| GS0367 | Error | A `yield` appears inside a `try` block that has a `catch` clause.  | |
| GS0369 | Error | A collection initializer targets a type with no accessible `Add` method or settable indexer.  | |
| GS0370 | Error | An indexer declaration has no index parameters.  | |
| GS0371 | Error | An indexer declaration has no `get` or `set` accessor body.  | |
| GS0372 | Error | An init-only property is assigned outside a constructor, object initializer, or `init` accessor for the same instance.  | |
| GS0373 | Error | A property declares both `set` and `init` accessors.  | |
| GS0374 | Error | A static property declares an `init` accessor.  | |
| GS0379 | Error | `'{Type}.{member}' is inaccessible due to its protection level: a 'protected' member is only accessible within '{Type}' and types derived from it, and an instance member only through a receiver of the accessing type or a type derived from it.` |
| GS0380 | Error | `'protected' is only allowed on members of an 'open class' (a type that can be inherited). Mark the enclosing class 'open', or use a different accessibility.` |
| GS0381 | Error | A class participates in a direct or transitive inheritance cycle.  | |
| GS0383 | Error | `'base' is not valid here: '<T>' must be an instance member of a class that has a base class to use 'base.Member(...)'.` |
| GS0384 | Error | `Base class '<Base>' does not declare an accessible method named '<Name>' to call via 'base'.` |
| GS0385 | Error | `'base[<Type>]' is not valid: '<Type>' is not a base class of '<T>'. Use the immediate base class name, or the plain 'base.Member(...)' form.` |
| GS0392 | Error | A range expression slices a type that has no supported array, slice, string, span-like, or `System.Range` indexer shape.  | |
| GS0396 | Error | **Retired.** Default-bodied static-virtual interface properties (`prop Name T { get { … } }`) are now supported, so this diagnostic is no longer raised. |
| GS0397 | Error | `Type '<C>' does not implement static-virtual interface property '<I>.<Name>' (<detail>).` Not raised for a fully default-bodied static property (the interface supplies the body). |
| GS0398 | Error | Unmanaged pointer to a non-blittable pointee. | An `unsafe`-context `*T` whose pointee `T` is a managed reference type or otherwise non-blittable (e.g. `*string`, or a struct with a managed field); only blittable primitives, pointers-to-pointers, and blittable user/value structs are legal pointees. |
| GS0399 | Error | `stackalloc` element type must be a blittable (unmanaged) type. | A `stackalloc [n]T` whose element type `T` is a managed reference type or otherwise non-blittable (e.g. `stackalloc [4]string`); only blittable primitives and pointers are legal `stackalloc` element types. |
| GS0400 | Error | A `fixed` statement requires an `unsafe` context. | A `fixed <name> *T = <source> {... }` statement used outside an `unsafe` context (function, `unsafe {... }` block, or unsafe type). Because it binds a raw unmanaged pointer, `fixed` is legal only inside `unsafe`, consistent with `*T` pointer gating. |
| GS0401 | Error | A `fixed` statement source is not pinnable, or the pointer's element type does not match. | The source of a `fixed` statement must be a managed array/slice (`[]T`), a `string`, a span-like type exposing a public instance `ref T GetPinnableReference()` (e.g. `System.Span[T]` / `System.ReadOnlySpan[T]`), or a fixed-size buffer field of a variable, and the bound pointer's pointee type must match the buffer's element type (`uint16`/`char` interchangeable for `string`). Reported for a non-pinnable source (e.g. a scalar, a type without `GetPinnableReference`, or a fixed-size buffer of a call result) or a pointee/element-type mismatch. A fixed-size buffer reached through an already-fixed variable reports GS0507 instead. |
| GS0402 | Error | The operand of an increment/decrement operator must be writable storage or a writable ref-returning call. | A prefix or postfix `++`/`--` applied to something that is not writable storage, e.g. `5++`, `(a + b)--`, or a by-value function-call result. Mutable variables, fields, properties, indexed elements, pointers, and writable `ref`-returning calls are valid targets. |
| GS0403 | Error | Cannot dereference, index, or perform arithmetic on a void pointer `*void`. | A true void-element pointer `*void` (C# `void*`) carries no element type, so `*p`, `p[i]`, `p + i`, `p - i`, and `p - q` are rejected; cast it to a typed pointer `*T` (e.g. `*int32(p)`) first. Casts to/from typed pointers and `nint`, and comparison/equality, are allowed. |
| GS0404 | Error | A managed function-pointer type `*func(...) R` requires an `unsafe` context. | A managed function-pointer type clause `*func(T1, T2) R` used outside an `unsafe` context; like the raw pointer `*T`, a function pointer is only legal inside `unsafe`. |
| GS0405 | Error | Cannot take the address of this method as a function pointer. | `&Method` where the operand is not a single static/free, non-generic, non-abstract method (e.g. an instance method, an overloaded method group, an abstract or virtual interface member, a generic method, or a CLR varargs method), is async task-returning or suspending, or is used outside an `unsafe` context. Also reported for imported `@UnmanagedCallersOnly` methods with invalid callback signatures and when taking or invoking a function pointer with unsupported signature modifiers. |
| GS0406 | Error | A fixed-size buffer field `fixed name [N]T` requires an `unsafe` context. | A `fixed name [N]T` buffer field declared in a non-`unsafe` struct; declare it inside an `unsafe struct`. |
| GS0407 | Error | A fixed-size buffer field must have a fixed-length array element type `[N]T`. | A `fixed name <T>` field whose type clause is not a fixed-length array `[N]T`. |
| GS0408 | Error | A fixed-size buffer field must have a positive length. | A `fixed name [N]T` field with `N <= 0`. |
| GS0409 | Error | Fixed-size buffer element type is not supported. | A `fixed name [N]T` field whose element type is not a blittable primitive (`bool`, `int8…int64`, `uint8…uint64`, `char`, `float32`, `float64`). |
| GS0413 | Error | `Cannot call the abstract base member '<Base>.<Name>' via 'base'; it has no base implementation to delegate to.` |
| GS0416 | Error | A list pattern contains more than one slice (`..`) subpattern.  | |
| GS0418 | Error | A `using` or `await using` statement uses tuple or named deconstruction instead of one variable declaration.  | |

## Deferred or concurrent calls with by-reference arguments (GS0460)

| ID | Severity | Description | Fix |
|----|----------|-------------|-----|
| GS0460 | Error | The operand of a `defer` or `go` statement is a call with one or more `ref`, `out`, or `in` arguments, including implicit `in`. | Pass values instead, or create and use the reference inside a `go` block. |

`defer` and `go` capture argument values before invoking the call (issues #1635 and #5708).
A by-reference argument carries an address, not a value snapshot.
A goroutine work item cannot store that managed reference in a field.
Both statements reject these arguments, including an omitted `in` modifier.
Pass a value instead, or create and use a local reference inside a `go` block.

## Non-constant explicit enum member value (GS0467)

| ID | Severity | Description |
|----|----------|-------------|
| GS0467 | Error | An enum member's explicit `= expr` value isn't a constant int32 expression.  | |

Issue #1912 adds explicit enum-member values (`Banana = 2`, `Unknown = -1`,
`ReadWrite = Read | Write`, or an alias `DefaultError = ServerError`), constant-
folded at bind time since G# has no general enum-member initializer semantics
(a member's runtime value must be knowable without executing any code). The
folder accepts int literals; unary `+`/`-`/`~` (ones-complement); the binary
operators `+ - | & ^ << >>`; parenthesized sub-expressions; and references to
already-declared sibling members by bare name. Anything else (a function call,
a non-sibling identifier, a floating-point literal, …) is rejected with GS0467.

## Explicit-interface qualifier clause (GS0492–GS0495)

| ID | Severity | Description |
|----|----------|-------------|
| GS0492 | Error | An explicit-interface qualifier clause (`func (X) M(...)` / `prop (X) P T` / `event (X) E T`) references a type that is not an interface.  | |
| GS0493 | Error | An explicit-interface qualifier clause references an interface the containing type does not implement.  | |
| GS0494 | Error | An explicit-interface qualifier clause's interface is implemented, but no member on it matches the declared name, signature, or accessor shape.  | |
| GS0495 | Error | Two members of the same containing type both carry an explicit-interface qualifier clause that resolves to the same interface member.  | |

ADR-0149 adds a dedicated qualifier clause for explicit interface implementations: `func (IFoo) M(...) T { ... }`, `prop (IFoo) P T { ... }`, `prop (IFoo) this[i int32] T { ... }`, and the analogous `event (IFoo) E T` form. Unlike an ordinary member, the qualifier's interface type must be one of the containing type's implemented interfaces (GS0493) and must be an interface at all (GS0492), and the declared member must exactly match one of that interface's members by name, parameter/accessor shape (GS0494). Two clauses on the same containing type that resolve to the *same* interface member are rejected as a duplicate implementation (GS0495) — this is distinct from two *different* explicit implementations (of different interface members, or the same simple name under different interfaces) sharing a plain source name, which is the entire point of the feature and is explicitly permitted.

## Additional compiler diagnostics (GS0461–GS0501)

| ID | Severity | Description |
|----|----------|-------------|
| GS0461 | Error | A `lock` statement's operand is not a reference type.  | |
| GS0462 | Error | A generic local function is not declared as a `let`-bound function literal.  | |
| GS0463 | Error | A generic local function captures a variable from its enclosing scope.  | |
| GS0465 | Error | `@assembly:InternalsVisibleTo(...)` does not contain exactly one string literal naming the friend assembly.  | |
| GS0466 | Error | A named argument is used on an attribute type declared in the same compilation; use a constructor argument instead.  | |
| GS0468 | Error | A local function references a type parameter belonging to an enclosing method or class that its emitted method cannot close over.  | |
| GS0469 | Error | A `goto` names no label in the enclosing function.  | |
| GS0470 | Error | Two `goto` labels in the same function have the same name.  | |
| GS0471 | Error | An explicit-arity open-generic `typeof` name resolves to different CLR types from multiple imported namespaces.  | |
| GS0472 | Error | Code outside the declaring top-level type accesses one of its private members.  | |
| GS0473 | Error | An expression-tree lambda contains an unsupported construct, such as a nested lambda that captures a parameter of the tree. | |
| GS0474 | Error | A lambda targets `Expression[T]` where `T` is not a delegate type.  | |
| GS0475 | Error | One declaration in a partial-type group omits `partial`.  | |
| GS0476 | Error | Partial declarations disagree on whether the type is a class, struct, or interface.  | |
| GS0477 | Error | Partial declarations specify conflicting accessibility modifiers.  | |
| GS0478 | Error | Partial declarations specify conflicting `open` or `sealed` modifiers.  | |
| GS0479 | Error | A `data`, `inline`, or `ref` modifier appears on only some declarations of a partial type.  | |
| GS0480 | Error | Partial declarations have different type-parameter names, arity, order, or constraints.  | |
| GS0481 | Error | Partial declarations have conflicting base clauses or more than one base-constructor argument list.  | |
| GS0482 | Error | More than one partial declaration supplies a primary constructor.  | |
| GS0483 | Error | A partial type contains more than one `deinit`.  | |
| GS0484 | Error | `partial` is applied to an aggregate kind other than class, struct, or interface.  | |
| GS0485 | Error | An anonymous object declares an `init` or `deinit` member.  | |
| GS0486 | Error | A field in an anonymous object with a base type, method, or event omits its explicit type.  | |
| GS0487 | Error | A data class or struct declares `ToString` with a shape other than public, instance, non-generic, synchronous, parameterless, and returning `string`.  | |
| GS0490 | Error | A requested structural projection is unsafe or incomplete; the diagnostic explains the incompatible member or shape.  | |
| GS0496 | Error | A bare source type name is ambiguous between same-named types declared by multiple imported packages.  | |
| GS0497 | Error | A function literal is an async iterator; declare a named async iterator and reference it instead.  | |
| GS0498 | Error | A `goto` enters a `catch` or `finally` handler from outside that handler.  | |
| GS0636 | Error | A `goto` enters a nested block from outside that block.  | |
| GS0638 | Error | Cannot take the pointer value of a fixed-size buffer in movable storage outside a `fixed` statement; pin it with `fixed` or index an element directly (`name[i]`).  | |
| GS0639 | Error | Lazy declaration dependencies exceed the available execution stack. | Reduce or split cross-declaration attribute dependencies. The compiler reports this error instead of terminating the process. |
| GS0640 | Error | A property declaration has an initializer (`prop X T = value`). The `PropertyDecl` grammar has no initializer. | Declare a field (`var X T = value`) or assign the property in `init`. |
| GS0641 | Error | A source annotation or nullable-producing operator requires `T?`, but `T` has no proven reference or nonnullable value kind. | Constrain the actual domain with `class`, `class?`, a sufficient reference-class bound, `struct`, or `unmanaged`. `notnull`, interface-only bounds, and a dependent parameter's bare class bound are insufficient. Use bare `T` for a complete nullable type argument. |
| GS0642 | Error | A constructor initializer uses a target other than `base` after `:`. | Use `: base(args)` for a superclass constructor, or `convenience init() { init(args) }` for same-class chaining. |
| GS0643 | Error | Call, construction, or conversion position gives type arguments to a function, method, function value, delegate `Invoke`, or type that is not generic (`Use[int32](x)`, `c.M[int32](x)`, `Plain[int32]()`, `Pt[int32]{X: 1}`, `D[int32](Id)`, `Color[int32](0)`). Type positions — including type clauses (`var p Plain[int32]`), `typeof`, `default`, `cast`, base types, constraints, aliases, and static-member type receivers (`Plain[int32].Make()`) — report GS0149 instead. | Remove the type arguments, or call, construct, or convert with a generic function or type. |
| GS0644 | Error | An imported CLR type, constructor, or member carries a non-optional `System.Runtime.CompilerServices.CompilerFeatureRequiredAttribute` naming a compiler feature that `gsc` does not support (for example `ClosedClasses` or an unknown feature). Attributes with `IsOptional = true`, `RefStructs`, `GSharp.NativeProtocols.v1`, and `GSharp.NativeStorage.v1` are allowed. A constructor's `RequiredMembers` marker is recognized only where its required-member contract is checked. | Use an API or constructor that does not require the unsupported compiler feature (for example, do not instantiate or derive from an imported C# 15 closed class, or use a factory method or `[SetsRequiredMembers]` constructor). |
| GS0645 | Error | Runtime Async emission (`/runtime-async+`, `<GSharpRuntimeAsync>true</GSharpRuntimeAsync>`, or `<Features>runtime-async=on</Features>`) was explicitly enabled against a target framework whose core libraries do not expose `System.Runtime.CompilerServices.AsyncHelpers` (with all 10 required suspension entry points) and `MethodImplOptions.Async` (`0x2000`), such as `net10.0` or earlier. | Target `.NET 11` (`net11.0`) or newer, or disable `/runtime-async+`. |
| GS0646 | Error | User source manually applied `@MethodImpl(MethodImplOptions.Async)` (or raw bit `0x2000`). Only the compiler's Runtime Async emitter may set `MethodImplAttributes.Async` (`0x2000`). | Remove `MethodImplOptions.Async` (and bit `0x2000`) from `@MethodImpl`; opt into Runtime Async emission with `/runtime-async+` or `<GSharpRuntimeAsync>true</GSharpRuntimeAsync>` instead. |
| GS0647 | Error | An imported type, base class, interface, constraint, or member signature depends on a type defined in an assembly that is not referenced by the compilation (C# spells the same rule CS0012). | Add a reference (`/r:`, `<Reference>`, or `<PackageReference>`) to the assembly named in the diagnostic. |
| GS0648 | Error | An `@UnmanagedCallersOnly` method is instance, virtual, generic, declared in a generic type, async task-returning or suspending, or uses by-reference or non-blittable signature values. | Use a synchronous non-generic static method in a non-generic type and pass supported values by value; use raw pointers for reference-like arguments. |
| GS0649 | Error | `@StructLayout` specifies an invalid `Pack` or `Size` value. | Use a pack of 0, 1, 2, 4, 8, 16, 32, 64, or 128 and a non-negative size. |
| GS0650 | Error | An interceptor location is stale, unsupported, duplicated, or has an incompatible signature, nullability, flow, or escape contract. | Regenerate the source and use a supported static interceptor. |
| GS0651 | Error | An imported object's required field or property was not assigned in its initializer, and the selected constructor does not have `SetsRequiredMembersAttribute`. | Assign the named member in the initializer or select a constructor marked `SetsRequiredMembers`. |
| GS0652 | Error | A parameter has `@In` on `out`, `@Out` on `in`, or `@Out` without `@In` on `ref`. | Remove the conflicting direction annotation, or add `@In` to the `ref` parameter. |
| GS0653 | Error | A `@ComImport` class declares an instance constructor or needs instance field initialization. | Remove the constructor or instance initializer. |
| GS0654 | Error | A `@ComImport` type declares a member with a managed body. | Remove the managed body or use an abstract or external member. |
| GS0655 | Error | A `@ComImport` class or interface lacks `@Guid`. | Add a `@Guid` annotation to the declaration. |
| GS0656 | Error | A `@ComImport` class declares an explicit base class. | Remove the base class; interfaces may still be implemented. |
| GS0657 | Warning | An argument to a `ref readonly` parameter is passed without an `in` or `ref` modifier. | Pass an addressable variable with `in` or `ref`, or accept the temporary. |
| GS0658 | Error | The visible surface of a used library requires `System.Private.CoreLib`, but the compilation supplies only a reference core library. | Compile the library against the reference pack or pass the implementation assemblies to the compilation. |
| GS0699 | Error | An interface event has an explicit interface qualifier, or an accessor list that does not contain exactly one `add` and one `remove`, each with a body (for example a missing body, a duplicate `add`, or a `raise` accessor). | Remove the explicit interface qualifier. Declare exactly one `add` and one `remove`, each with a body, or omit the accessor list. |
| GS0700 | Error | A parameter has a compiler-reserved `@RequiresLocation`, `@IsReadOnly`, or `@ScopedRef` attribute. | Remove the attribute and use the appropriate parameter modifier. |
| GS0701 | Error | A `stackalloc` appears in a `catch` filter, a `catch` body or a `finally` body of the same function. The CLR does not allow `localloc` in a filter or handler block (C# CS0255). | Allocate before the `try`, or move the work into a separate function or lambda. |
| GS0704 | Error | An imported struct has a collection field that needs a compiler-generated zero constructor. | Use `var x = T{}` when `T` has no `init()` of its own, or initialize the value explicitly. If the library was built with an older compiler, rebuild it. |
| GS0499 | Error | A member assignment or nested initializer targets a struct value without writable storage. This includes a setter on an unwrapped nullable struct. | Copy the value to a `var`, change it, and assign it back. |
| GS0707 | Warning | A member may change a struct stored in a `let` receiver. The change is lost in a copy today, or a later version will run the member on a copy. | Use `var` to keep changes. |
| GS0500 | Error | A user-defined compound-assignment operator is not an instance method with exactly one parameter and no return value.  | |
| GS0501 | Error | Imported metadata exposes multiple public parameterless members with the same name, so reflection lookup is ambiguous.  | |

## Interface property setter-kind mismatch (GS0502)

| ID | Severity | Description |
|----|----------|-------------|
| GS0502 | Error | A property implementation uses `init` where its interface requires `set`, or vice versa. |

An `init` accessor has a different CLR signature from `set` because its return
type carries `modreq(IsExternalInit)`. The accessor kinds must match in either
direction. A positional `data class` or `data struct` member is init-only, so
it can satisfy a get-only interface property but not a settable one. Declare
the property explicitly with a `set` accessor. An init-only interface property
must instead be implemented with a matching `init` accessor. Static interface
properties cannot declare `init` accessors.

## Nullable delegate invocation diagnostics (GS0503)

| ID | Severity | Description | Example trigger |
|----|----------|-------------|-----------------|
| GS0503 | Error | A nullable delegate receiver cannot be called directly without a valid non-null narrowing. | `func Run(d System.Action[int32]?) { d(1) }` |

Use `?(...)` for null-safe invocation of any delegate receiver. Alternatively,
bind the delegate with `if let`, or assert non-null with `!!` before calling.

## Interface property type mismatch (GS0504)

| ID | Severity | Description |
|----|----------|-------------|
| GS0504 | Error | An ordinary property has a different type from the interface property it would implement. |

The diagnostic names the implementing type and property, the interface
property, and both the required and actual types. Get-only properties may
erase reference nullability covariantly: a `string` implementation can satisfy
a `string?` contract. A declared unconstrained `T?` slot erases to `T`, so
`I[int32]` requires an `int32` implementation, not `int32?`. Settable
properties remain source-nullability invariant, and their emitted slot type
must also match. The same erasure rule applies recursively inside slices,
arrays, and generic constructions. Declared value-type nullability is never
erased: `int32` cannot implement a get-only `int32?` property because the CLR
types are `System.Int32` and `System.Nullable<System.Int32>`.

## Unconstrained nullable iterator call (GS0505)

| ID | Severity | Description |
|----|----------|-------------|
| GS0505 | Error | Historical nullable-iterator specialization diagnostic. Unsupported source annotations now report GS0641. |

Add a `struct`, `class`, or base-class constraint to the named type parameter.
Ordinary user-written overload ambiguities report GS0160.

## Suspension inside fixed statement (GS0506)

| ID | Severity | Description |
|----|----------|-------------|
| GS0506 | Error | An `await`, `await for`, `await using`, or `yield` suspension point appears inside a `fixed` statement. |

A pinned region cannot survive an async or iterator suspension because the
generated state machine would have to resume by branching into the protected
region. Move the suspension point outside the `fixed` statement. Suspension in
a lambda declared inside `fixed` remains valid because the lambda runs in a
different method.

## Fixed statement over an already-fixed buffer (GS0507)

| ID | Severity | Description |
|----|----------|-------------|
| GS0507 | Error | A `fixed` statement pins a fixed-size buffer field reached through an already-fixed variable. |

A `fixed` statement may pin a fixed-size buffer field (`fixed p *int8 = h.B.Name { … }`,
ADR-0125 amendment, issue #4378) only when the buffer lives in *movable*
storage: a field of a class instance, an array or slice element, a `ref`/`out`/`in`
parameter, or the receiver `this` of a struct method. When the buffer is reached
through storage that cannot move — a local variable, a by-value parameter, or a
pointer dereference (`p->Name`), or a struct field of one of those — there is
nothing to pin; use the buffer directly as a `*T` pointer instead
(`var q = local.Name`). This mirrors C#'s CS0213.

## Unconstrained nullable sequence element (GS0508)

| ID | Severity | Description |
|----|----------|-------------|
| GS0508 | Error | Historical iterator-only diagnostic; source nullable type parameters now use GS0641. |

`sequence[T?]` needs one stable CLR element representation.
ADR-0224 applies the same source eligibility rule as other `T?` positions.
The compiler no longer generates implicit reference/value iterator variants.
Declare the appropriate constrained families explicitly.
Use different names when their CLR signatures would otherwise collide.
Source overloads differentiated only by constraints still report GS0264.

## P/Invoke interpreter boundary (GS0514, retired)

GS0514 marked P/Invoke declarations as unrunnable under the tree-walking
interpreter ([ADR-0152](adr/0152-interpreter-native-call-boundary.md)). The
evaluator — and with it this diagnostic — was deleted in
[ADR-0156](adr/0156-gsi-emit-to-memory-execution.md) Phase 3c; every driver
executes emitted code, where P/Invoke runs natively.

## Explicit-layout reference storage (GS0518)

| ID | Severity | Description |
|----|----------|-------------|
| GS0518 | Error | An explicit-layout type places a reference-typed field at a misaligned offset or overlaps it with non-reference storage. The CLR rejects both layouts; pointer-align the reference and keep non-reference fields outside its storage. |

## ByRefLike interpolation on emitted paths (GS0519)

| ID | Severity | Description |
|----|----------|-------------|
| GS0519 | Error | A ByRefLike value without a usable parameterless `ToString()` method cannot be used as an interpolation hole on emitted execution paths. |

Emitted interpolation routes ByRefLike holes through their user-declared or
CLR `ToString()` method because
`DefaultInterpolatedStringHandler.AppendFormatted<T>` rejects ByRefLike
generic arguments. GS0519 is the source-anchored fallback when no usable
parameterless method is available, preventing a GS9998 reflection exception.

## Channel declaration requires an initializer (GS0520)

| ID | Severity | Description |
|----|----------|-------------|
| GS0520 | Error | A `chan[T]` global or field is declared without an initializer. An auto-created channel has no sensible default (buffer size, ownership), so channels are carved out of the empty-instance zero values; initialize with `chan[T]()` (rendezvous) or `chan[T](capacity)`, or declare the slot as `chan[T]?` if the channel is genuinely optional. A **local** channel declaration is legal without an initializer: locals are flow-checked instead, and only an unassigned **use** is an error (GS0522 below). |

The other magic collection types (`map[K, V]`, `[]T`, `[N]T`, `sequence[T]`)
bind a sound empty instance when declared without an initializer
([ADR-0159](adr/0159-magic-collection-zero-values-and-nil-comparison.md)); a
channel cannot, because bounded-versus-unbounded and capacity are semantic
decisions `make` exists to force. Globals and fields are readable from any
function (they are emitted as static or instance fields), so they must
initialize at the declaration. A genuinely optional channel is spelled with
the parenthesized nullable form `(chan T)?` (issue #3315): the slot zero
value is `nil`, nil comparison and `?`-flow narrowing apply, and
`make(chan T)` assigns into it. A trailing `?` without parens binds to the
element type — `chan int32?` is a channel of nullable `int32` — consistent
with `[]T?` and `(T) -> R?`.

## Channel local possibly used before assignment (GS0522)

| ID | Severity | Description |
|----|----------|-------------|
| GS0522 | Error | A use of a channel-typed local is reachable by a control-flow path with no preceding assignment. A bare `chan T` slot has no zero value, so every path from the declaration to a use must assign it first — e.g. `c = make(chan T)` or via an `out` argument position. |

This is the definite-assignment relaxation recorded as follow-up (a) in
ADR-0159 (issue #3316): declaring an uninitialized `chan T` local is free,
and the C# CS0165 model applies at use sites — an assignment in only one
`if` arm, only inside a loop body (which may run zero times), or only in a
`try` body (which an exception may skip) does not count; an assignment in
every `switch`/`select` arm, in a `finally`, or before the use on every path
does. A function literal checks captured channel locals against the
assignment state at the capture point. Locals whose types **have** sound
zero values (ints, strings, structs, and the ADR-0159 magic collections)
keep G#'s documented zero-value initialization and are never flow-checked —
this analysis applies only to kinds with no usable zero value.

## Pointer generic type arguments (GS0521)

| ID | Severity | Description |
|----|----------|-------------|
| GS0521 | Error | Pointer and function-pointer types cannot be used as generic type arguments because the CLR cannot instantiate generic types with them. The called `cast[T](x)` intrinsic is not a generic instantiation, so `cast[*uint8](address)` and `cast[unmanaged[Cdecl] () -> int32](address)` do not report it. |

## Nil comparison against a bare collection type is statically constant (GS0523)

| ID | Severity | Description |
|----|----------|-------------|
| GS0523 | Warning | A `== nil` / `!= nil` comparison whose non-nil operand's static type is a bare (non-`?`) `map[K, V]`, `[]T`, `[N]T`, `[,]T`, or `chan[T]`. With sound empty-instance zero values (and GS0520's mandatory channel initializer) such a value can never be nil, so the comparison is always false (`==`) or always true (`!=`) — typically a Go porting artifact. Remove the dead check, or declare the slot with the `?` spelling (`map[K, V]?`, `[]?T`, `[,]?T`, `(chan T)?`) if it is genuinely optional. |

The warning is static-type based and fires for both operand orders. It does
NOT fire for `?`-typed operands (including interop values surfaced as `T?`,
which are the comparison's real use case), nor for a smart-cast-narrowed read
of a `?`-declared slot — v1 keys on the declared type, leaving a
"redundant re-check" nuance as a possible future refinement. `sequence[T]` is
excluded from v1: its nil comparison predates ADR-0159 (#796) and bare
sequence values commonly cross interop boundaries. Known accepted corners
(warning severity, suppressible via `/nowarn:GS0523`): an explicit
`= default` initializer can reintroduce nil into a bare slot (issue #3319
closed the other former corner — a bare struct-typed local's own
magic-collection fields — so it no longer applies).

## Stack-only CLR values in the interpreter (GS0511, retired)

GS0511 marked stack-only (`ByRefLike`) CLR values the boxed-storage
interpreter could not represent. The evaluator — and with it this diagnostic —
was deleted in [ADR-0156](adr/0156-gsi-emit-to-memory-execution.md) Phase 3c;
every driver executes emitted code, where ByRefLike values work natively.

## Interpreter deinitializer boundary (GS0510, retired)

GS0510 warned that a `deinit` finalizer would not run under interpreted
execution ([ADR-0068](adr/0068-deinit-destructor-support.md)). The evaluator —
and with it this warning — was deleted in
[ADR-0156](adr/0156-gsi-emit-to-memory-execution.md) Phase 3c; deinitializers
run as real CLR finalizers on every driver.

## Rethrow outside a catch handler (GS0570, GS0571)

| ID | Severity | Meaning | Example |
| --- | --- | --- | --- |
| GS0570 | Error | A `rethrow` appears where no exception is being handled — outside any `catch`, or inside a lambda / local function declared in one (the nested body is emitted as its own method, so at run time it is not inside the handler). Use `throw <expr>` to raise a new exception. | `func f() { rethrow }` |
| GS0571 | Error | A `rethrow` appears in a `finally` clause nested inside the enclosing `catch` handler. By the time that `finally` runs the CLR has left the handler, so `ILOpCode.Rethrow` there is unverifiable. Move the `rethrow` into the `catch` body, or `throw` a captured exception. | `catch (e Exception) { try { … } finally { rethrow } }` |

`rethrow` ([ADR-0176](adr/0176-rethrow-statement.md), issue #3897) re-raises the
exception the lexically innermost enclosing `catch` is handling, emitting
`ILOpCode.Rethrow`. Unlike `throw <expr>`, which emits `ILOpCode.Throw` and
resets `StackTrace` to the throw site, a `rethrow` preserves the original throw
site. G# spells it with a dedicated keyword rather than C#'s bare `throw;`
because G# statements are not newline-terminated: a bare `throw` followed by a
statement on the next line would parse as `throw <that expression>`.

## Catch clause types, filters and reachability (GS0572, GS0573, GS0706)

| ID | Severity | Meaning | Example |
| --- | --- | --- | --- |
| GS0572 | Error | An `await` appears in a `catch` clause's `when` filter. A filter runs during the CLR's *first pass*, on the throwing thread, before any unwinding — there is no suspension point available there, so the filter cannot be asynchronous. Move the `await` into the handler body, or compute the value before the `try`. | `catch (e Exception) when await IsTransient(e) { … }` |
| GS0573 | Error | A `catch` clause can never run because an earlier, unfiltered clause already catches its exception type. Reorder the clauses so the more specific type comes first, or delete the shadowed clause. | `catch (e Exception) { … } catch (e FormatException) { … }` |
| GS0706 | Error | A `catch` clause names a type that is not an exception: neither `System.Exception`, a class that derives from it, nor a type parameter whose class constraint or bound is one of them (C# spells the same rule CS0155). Catch `Exception`, or the exception type that the code throws. | `catch (e int32) { … }` |

GS0706 follows C#'s CS0155. GS0572 and GS0573 come from
[ADR-0177](adr/0177-catch-clause-parity.md) (issue #3897). A
`when` filter is emitted as a real CLR filter region, so it is evaluated before
any intervening `finally` and a false filter falls through to the next clause —
the same ordering C# gives you. GS0573 only fires when the earlier clause is
*unfiltered*: an earlier clause that carries a `when` may decline, so a later
clause of the same type is genuinely reachable and is not reported.

## Internal compiler error details (GS9998)

`GS9998` is the *silent emit failure* diagnostic. When the compiler can recover
the responsible expression or statement, it reports that source file and span.
When no trustworthy source anchor exists, it reports `error GS9998: ...`
without a file or coordinates. A `GS9998` anchored at `(1,1,1,1)` against
`gsc.dll` or an arbitrary source file is itself a bug — please file an issue.

The message format is `<ExceptionType>: <description>`, for example `InvalidOperationException: Variable 'x' has no local slot`. This tells you what the compiler was trying to do when it failed, even though the underlying bug may not be your fault.

Suppressing or `WarnAsError`-ing `GS9998` follows the same MSBuild plumbing as any other diagnostic (`/nowarn:GS9998` or `<NoWarn>GS9998</NoWarn>`), though suppressing it is not recommended since it masks genuine compiler bugs.
