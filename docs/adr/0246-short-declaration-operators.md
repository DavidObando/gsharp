# ADR-0246: Short declaration operators `:=` for `var` and `::` for `let`

- **Status**: Accepted on 2026-12-28 ([decision](https://github.com/DavidObando/gsharp/pull/6952#issuecomment-8158592892)); not implemented yet
- **Date**: 2026-12-26
- **Phase**: Phase 9 — language depth
- **Issue**: [#6502](https://github.com/DavidObando/gsharp/issues/6502)
- **Supersedes (partially)**: [ADR-0077](0077-drop-colon-equals-short-variable-declaration.md) §1 to §5, for declaration statements and the bindings in headers
- **Related**: [ADR-0008](0008-variable-bindings.md), [ADR-0015](0015-multi-target-assignment.md), [ADR-0031](0031-canonical-for-in.md), [ADR-0032](0032-data-struct-ergonomics.md), [ADR-0064](0064-if-expression-and-block-expression.md), [ADR-0071](0071-if-let-and-guard-let-bindings.md), [ADR-0163](0163-while-let-loop-condition-bindings.md), [ADR-0168](0168-mixed-deconstruction-and-discard-bindings.md), [ADR-0191](0191-go-to-gsharp-migration-tool.md), [ADR-0201](0201-align-if-let-statement-and-expression.md), [ADR-0210](0210-explicit-same-type-array-copy-operations.md), #6792

## Context

Go commonly declares a local variable with `x := e`. ADR-0008 kept this form in G#, and ADR-0077 removed it. A variable declaration with `=` now needs `let`, `var` or `const`.

Issue #6502 asks for the short form again, for three reasons:

- `:=` is one of the most recognizable elements of Go, and G# takes its style from Go.
- `let` has two meanings in widely used languages. A `let` variable can be reassigned in JavaScript and TypeScript, and cannot in Rust and Swift.
- `if let`, `guard let` and `while let` read awkwardly.

ADR-0077 gave two reasons that a short form must answer:

| Reason in ADR-0077 | Answer in this ADR |
| --- | --- |
| `:=` was the only short form, and it declared a mutable variable. The shortest spelling was the least safe one. | Each keyword has a short form. A read-only declaration needs no keyword either. Both operators have two characters, so the shortest spelling does not favor mutation. |
| A new meaning of `:=`, as `let`, would silently change existing code (alternative B). | For one name, `:=` has the meaning that it had before ADR-0077: `var x = e`. Several names and `case v := <-ch` differ, see §1 and §2. `::` is new. |

ADR-0077 also wanted one spelling for each declaration. This ADR gives that up. See [Consequences](#consequences).

## Decision

### 1. One rule

Wherever a statement such as a `for` loop can stand, a declaration with an initializer and no type can omit its keyword. This includes the bindings in the header of a statement. The declaration then has an operator in place of `=`:

- `:=` is equivalent to `var`.
- `::` is equivalent to `let`.

The first colon introduces a variable. A second colon fixes it, and an equals sign permits a later assignment.

`::` does not require a compile-time constant. Its initializer can run at run time. The variable cannot be reassigned, but the object that it refers to can change. `const` keeps its meaning.

The two forms are the same declaration. Scope, evaluation order, inference, narrowing, lowering and binding diagnostics are those of the keyword form. The keyword forms stay valid.

Each row shows the same code in the four spellings. A cross (✗) marks a form that is an error. The operator form is an error exactly where its keyword form is one today. If a later decision accepts such a keyword form, the operator form becomes valid with it.

| `var` | `:=` | `let` | `::` |
| --- | --- | --- | --- |
| `var x = Count()` | `x := Count()` | `let x = Count()` | `x :: Count()` |
| `var a, var b = Hi()` | `a, b := Hi()` | `let a, let b = Hi()` | `a, b :: Hi()` |
| `var (a, b) = Hi()` | `(a, b) := Hi()` | `let (a, b) = Hi()` | `(a, b) :: Hi()` |
| `var a, var b = 1, 2` | `a, b := 1, 2` | `let a, let b = 1, 2` | `a, b :: 1, 2` |
| `var (a, b) = point` | `(a, b) := point` | `let (a, b) = point` | `(a, b) :: point` |
| ✗ `var a, var b = point` | ✗ `a, b := point` | ✗ `let a, let b = point` | ✗ `a, b :: point` |
| ✗ `var { X = a, Y = b } = point` | ✗ `{ X = a, Y = b } := point` | `let { X = a, Y = b } = point` | `{ X = a, Y = b } :: point` |
| `var ref r = n` | `ref r := n` | `let ref r = n` | `ref r :: n` |
| `var scoped r = s` | `scoped r := s` | `let scoped r = s` | `scoped r :: s` |
| `using var r = MemoryStream()` | `using r := MemoryStream()` | `using let r = MemoryStream()` | `using r :: MemoryStream()` |
| ✗ `async var t = Work()` | ✗ `async t := Work()` | `async let t = Work()` | `async t :: Work()` |
| ✗ `var Id[T] = func (v T) T { return v }` | ✗ `Id[T] := func (v T) T { return v }` | `let Id[T] = func (v T) T { return v }` | `Id[T] :: func (v T) T { return v }` |
| `for var i = 0; i < n; n-- { }` | `for i := 0; i < n; n-- { }` | `for let i = 0; i < n; n-- { }` | `for i :: 0; i < n; n-- { }` |
| `for var (a, b) = Hi(); a < b; { }` | `for (a, b) := Hi(); a < b; { }` | `for let (a, b) = Hi(); a < b; { }` | `for (a, b) :: Hi(); a < b; { }` |
| ✗ `for var a, var b = Hi(); a < b; { }` | ✗ `for a, b := Hi(); a < b; { }` | ✗ `for let a, let b = Hi(); a < b; { }` | ✗ `for a, b :: Hi(); a < b; { }` |
| `if var x = Count(); x > 0 { }` | `if x := Count(); x > 0 { }` | ✗ `if let x = Count(); x > 0 { }` | ✗ `if x :: Count(); x > 0 { }` |
| `if var (a, b) = Hi(); a < b { }` | `if (a, b) := Hi(); a < b { }` | ✗ `if let (a, b) = Hi(); a < b { }` | ✗ `if (a, b) :: Hi(); a < b { }` |
| ✗ `if var a, var b = Hi(); a < b { }` | ✗ `if a, b := Hi(); a < b { }` | ✗ `if let a, let b = Hi(); a < b { }` | ✗ `if a, b :: Hi(); a < b { }` |
| ✗ `if var s = Find() { }` | ✗ `if s := Find() { }` | `if let s = Find() { }` | `if s :: Find() { }` |
| ✗ `guard var s = Find() else { return }` | ✗ `guard s := Find() else { return }` | `guard let s = Find() else { return }` | `guard s :: Find() else { return }` |
| ✗ `while var s = Find() { }` | ✗ `while s := Find() { }` | `while let s = Find() { }` | `while s :: Find() { }` |
| ✗ `case var v = <-ch { }` | ✗ `case v := <-ch { }` | `case let v = <-ch { }` | `case v :: <-ch { }` |

`Count` returns an `int32`, `Hi` a tuple, `Find` a `string?`, and `Work` is an `async` function. `point` is a data struct with the fields `X` and `Y`. `n` is a variable, `s` a `span[int32]`, and `ch` a channel.

The rule also applies to declarations with annotations (`@Obsolete x := 1`), to the `if let` expression, to `await using`, and to bindings with `,` and `&&` in one header: `if let s = Find(), let t = Find() && s == t { }` becomes `if s :: Find(), t :: Find() && s == t { }`.

A tuple needs no parentheses. `a, b := Hi()` and `a, b :: Hi()` are the preferred forms where both forms are valid. `(a, b) := Hi()` and `(a, b) :: Hi()` declare the same variables, and the compiler does not report them. As with the keywords, the parentheses are needed for a data struct or a type with a `Deconstruct` method, and for several names before the `;` of a header, where `if` accepts only `var` and `:=`. One value for each name, as in `a, b := 1, 2`, takes no parentheses.

`mergeSources` in [`samples/ConcurrencyPatterns/gsharp/FanIn.gs`](https://github.com/DavidObando/gsharp/blob/166221b672166140eaab7110294e7e60538bb2ff/samples/ConcurrencyPatterns/gsharp/FanIn.gs#L37-L50) uses both keywords today:

```gsharp
func mergeSources(count int32) int32 {
    let output = chan[int32](2)
    let seen = HashSet[int32]()
    var sum = 0
    scope {
        go fanSources(count, output)
        for value in output {
            verify(seen.Add(value), "fan-in duplicated a value")
            sum += value
        }
    }
    verify(seen.Count == count * 5, "fan-in lost a value")
    return sum
}
```

With the operators, `let` becomes `::`, and `var` becomes `:=`:

```gsharp
func mergeSources(count int32) int32 {
    output :: chan[int32](2)
    seen :: HashSet[int32]()
    sum := 0
    scope {
        go fanSources(count, output)
        for value in output {
            verify(seen.Add(value), "fan-in duplicated a value")
            sum += value
        }
    }
    verify(seen.Count == count * 5, "fan-in lost a value")
    return sum
}
```

### 2. Results of the rule

These points are not separate decisions. Each one follows from the keyword form.

- **Several names.** All names on the left are new. A name that the same scope already declares gives GS0102. The names enter scope after the statement (ADR-0168), so neither `a, b := 1, a` nor `a, b :: 1, a` reads the new `a`.
- **Assignment.** An assignment to a name that `::` declares gives GS0127.
- **Discard.** `_ := e` has the meaning of `var _ = e`, and `_ :: e` that of `let _ = e`: the value is discarded. `_ = e` does the same. ADR-0168 plans to warn on `let _` and `var _` without a type, and to reject them later. The operator forms follow.
- **Mixed targets.** `var a, b = Hi()` declares `a` and assigns `b`. `let a, var b = Hi()` declares two kinds of names. These statements keep their keywords, because one operator applies to every name.

### 3. Where the keyword stays

- **A type is written or required.** `var x int32` and `let s string? = nil` keep the keyword. An operator form never has a type.
- **Neither a declaration statement nor a binding in a header.** Fields and other members of a type, the members of `object { let A = 1 }`, the argument `out var x` and the pattern `case var x` keep the keyword.
- **An accessibility modifier is written.** `public let x = 1` keeps the keyword.
- **Constants.** `const` has no operator.

The place of the statement does not matter. The operators are valid in function bodies, directly at the top level of a file, and in every block, also one in a top-level variable, a field initializer or the argument of a base constructor. At the top level, `x := 1` declares the same variable as `var x = 1`, and `x :: 1` the same as `let x = 1`. The functions of the program can use it. Go accepts `:=` only inside functions.

### 4. Loops over collections and ranges do not change

These Go forms are not `var` or `let` declarations in G#. They stay removed and report GS0305, with the replacement that they have today:

- `for v := range c`
- `for k, v := range d`
- `await for v := range s`
- `for i := lo ... hi`

### 5. Syntax and compatibility

The lexer does not change. `:=` is already the token `ColonEqualsToken`. `::` is a pair of `ColonToken`s whose source spans touch. The parser recognizes the pair where a declaration can stand. Colons with whitespace or a comment between them are not the operator. `::` is not an operator of expressions.

The parser reads `name:` as a [label](https://github.com/DavidObando/gsharp/blob/660c87bbe7f5b720320fdc439af87f08386564bd/src/Core/CodeAnalysis/Syntax/Parser.Statements.gs#L277-L283) today. The new parser looks for the pair first, so `limit :: 100` is a declaration and `outer: for { }` stays a label.

A deconstruction in parentheses or braces starts with a bracket when its keyword is omitted. The parser could join that bracket to the code before it. With keywords, this code is valid today:

```gsharp
if ready var (a, b) = Hi()

let q = Point()
let { X = c, Y = d } = point
```

The same code with operators:

```gsharp
if ready (a, b) := Hi()          // without a rule: the call ready(a, b)

q :: Point()
{ X = c, Y = d } :: point        // without a rule: the initializer of Point()
```

Three rules define the syntax.

**Where a declaration starts.** The parser accepts an operator form only where it accepts the keyword form. There, `Targets` that are directly followed by `:=` or `::` are read as a declaration, before any other reading, such as a block or an expression. The targets have this grammar:

```ebnf
Targets = Target | name "," name { "," name } | Tuple | Fields
Target  = [ "scoped" ] [ "ref" [ "readonly" ] ] name [ TypeParameters ]
Tuple   = "(" name { "," name } ")"
Fields  = "{" [ name "=" name { "," name "=" name } [ "," ] ] "}"
```

`_` can stand in place of a name, as a discard. In a binding of `if`, `guard` or `while`, a comma separates bindings, so each binding has one name: `if s :: Find(), t :: Find() { }` has two bindings. `scoped` and `ref` are modifiers when another name follows them, as after a keyword today. Otherwise they are the declared name.

**Where the code before it ends.** The code before a declaration does not continue with `Targets` that are directly followed by `:=` or `::`. This holds for all code: an expression, a type, the head of a type declaration, and `break` and `continue`. In a binding of `if`, `guard` or `while`, a comma separates bindings, so a list of names does not count there. A `Target`, a `Tuple` and `Fields` do. The rule covers every way to continue, also in lookaheads. Examples are a call, a generic call after `q[i]`, the type of `default`, an initializer, a property pattern, the name after a pattern, the combinators `and` and `or`, the constructor list, the base arguments and the body of a type declaration, the return type of `func()`, and a label. The lookahead reads at most the targets and the token after them. It has no fixed limit.

**What a brace opens.** The parser reads neither colon of the pair as a single colon, also in lookaheads. Where a block can stand, a `{` that is directly followed by a declaration with an operator opens a block. Several lookaheads take a name and a colon, or [any colon or comma](https://github.com/DavidObando/gsharp/blob/660c87bbe7f5b720320fdc439af87f08386564bd/src/Core/CodeAnalysis/Syntax/Parser.Expressions.Creation.gs#L1547-L1549), as the sign of a literal, an initializer or a property pattern. Without this rule, the first brace in each of these examples would not open a block:

```gsharp
if flag { n :: 1 } { var y = 1 }  // without the rule: a literal of a type `flag`

q :: Point()
{ n :: 1 }                        // without the rule: the initializer of Point()
```

**Format clauses are an exception.** No declaration can stand directly in an interpolation hole. A `::` after the expression of the hole starts the format clause with its first colon, as today, and does not end the code before `Targets`. Without the exception, the second rule would end the code of the second hole after `f`, because `(x)` is a `Tuple` directly before `::`:

```gsharp
func f(a int32) int32 -> a + 1

let x = 5
Console.WriteLine("${x::00}")    // prints :05, the format is ":00"
Console.WriteLine("${f(x)::00}") // prints :06, the call f(x) with the same format
```

The parser finds the end of the expression by [parsing the hole together with its format clause](https://github.com/DavidObando/gsharp/blob/660c87bbe7f5b720320fdc439af87f08386564bd/src/Core/CodeAnalysis/Syntax/Parser.Expressions.Literals.gs#L1558-L1575), so the rules would otherwise apply to the pair. The rules hold in the header of an `if` expression and in the blocks inside a hole: `"${if s :: Find() { s } else { "none" }}"` is valid.

No valid program changes its meaning. Outside comments, strings and format clauses, no construct accepts a colon directly after another colon today, and the parser accepts `:=` in no position without an error.

### 6. Diagnostics

| Case | Diagnostic |
| --- | --- |
| The four loops in §4 | GS0305. Its text no longer says that the short declaration is removed. |
| An operator for a member of a type, or together with `var`, `let`, `const`, an accessibility modifier or a type | One new error that names the keyword form. |
| An operator where the parser does not accept the keyword | One new error. It names another form only where that form compiles and has the same meaning. |

Where the parser accepts the keyword form and the binder rejects it, the operator form gets the same diagnostic. An example is GS0167 for `a, b := point`.

The implementation assigns the new IDs. Each case in the table reports one error, without errors that follow from it.

### 7. Implementation

This design is not built. It has four parts:

1. The parser reads the operator and produces the syntax node of the keyword form. The node has no keyword token. It keeps the operator as it is written, which tells `var` from `let`. `gsfmt` preserves the spelling, and never separates the colons of `::`. The recovery path in [`ParseSingleShortVariableDeclaration`](https://github.com/DavidObando/gsharp/blob/166221b672166140eaab7110294e7e60538bb2ff/src/Core/CodeAnalysis/Syntax/Parser.Statements.gs#L277-L298) already builds a node without a keyword for one name. It replaces `:=` by a new `=` token, and the new parser must not do that.
2. One property of the declaration answers whether the variable is read-only. Every reader of the keyword uses this property: the binder, the code fix from `let` to `var`, which then changes `::` to `:=`, and the fix provider of the analyzers. A diagnostic that points at the keyword points at the operator.
3. Several names become the declaration targets of ADR-0168. The branch for `:=` in [`BindMultiAssignmentStatement`](https://github.com/DavidObando/gsharp/blob/166221b672166140eaab7110294e7e60538bb2ff/src/Core/CodeAnalysis/Binding/StatementBinder.Conditionals.gs#L1484-L1510) is removed. The parser does not reach it today. It declares each name before it binds the next value, unlike `var a, var b`. The test for `:=` in [`PrefixBindingContext`](https://github.com/DavidObando/gsharp/blob/166221b672166140eaab7110294e7e60538bb2ff/src/Core/CodeAnalysis/PrefixBindingContext.gs#L4406) is removed too.
4. Regression tests cover the format clauses, the `if` expression in a hole and the braces of §5, labels with one colon, separated colons, each valid and each invalid form of §1 and §3, and the spelling that `gsfmt` preserves.

## Other compilers

| Compiler | Short declaration | Names that exist in the scope |
| --- | --- | --- |
| Go `gc` | `:=`, mutable | Reused and assigned; at least one name must be new ([`shortVarDecl`](https://github.com/golang/go/blob/go1.27.5/src/cmd/compile/internal/types2/assignments.go#L558-L598)) |
| gccgo | `:=`, mutable | Reused and assigned ([`Parse::init_var`](https://github.com/golang/gofrontend/blob/d7cb797c46170ea43381064745514fd597cb8d7d/go/parse.cc#L2181-L2197)) |
| Lobster | `:=`, mutable, and `:==`, constant, [added in 2015](https://github.com/aardappel/lobster/commit/9c22a8ae7019084276735b6780fe4535ebc22bc5) and [removed in 2019](https://github.com/aardappel/lobster/commit/b84fcd948b839dedbddc1a2bee121260afdb2952) in favor of `var` and `let` | — |
| Swift | None. A condition takes `let` or `var` ([`ParseStmt.cpp`](https://github.com/swiftlang/swift/blob/b2ed7977494e75a59aa920dd999f8cb71738b045/lib/Parse/ParseStmt.cpp#L1615-L1619)) | — |

G# takes the operator from Go, and the pair of a mutable and a read-only declaration from Swift. It differs from Go for names that exist, because `:=` is equivalent to `var`.

## Consequences

Positive:

- A Go programmer recognizes `:=`, also in the header of a loop.
- Both operators have two characters, so the more frequent declaration is not the longer one. `src` and `samples` have 38,809 declarations with `let` and 8,113 with `var` in the forms that the search below finds.
- Scripts and the REPL gain the short form too.
- Headers need no keyword: `for var i = 0; i < n; i++ { }` becomes `for i := 0; i < n; i++ { }`, and `if let s = Find() { }` becomes `if s :: Find() { }`.
- One rule covers every position. The operator is valid exactly where the `var` or `let` form of a declaration statement with an initializer is valid without a type or an accessibility modifier. The same holds for a binding in a header. Mixed targets are the exception (§2).
- Each of the two keywords has a short form for the same kind of declaration: a statement or a binding in a header, with an initializer and no type.

Negative:

- Each declaration of this kind has two spellings. ADR-0077 removed `:=` to end this. A project that wants one spelling needs a style rule. `gsfmt` does not rewrite one form into the other.
- Several names have two operator forms, with and without parentheses. The form without them is preferred where both are valid.
- `:=` and `::` differ by one character. A reader can confuse them, and finds the difference after the name, not at the start of the line. If `:=` is written by mistake for `::`, the compiler reports nothing.
- `::` has other meanings elsewhere. Readers of C++ and Rust can expect scope resolution, and readers of Odin and Jai a compile-time constant.
- `::` is no longer free for another feature.
- `x := 1` or `x :: 1` at the top level declares a variable that functions can use, without a keyword that marks it. Go requires `var` there.
- Go code does not always port unchanged. These common Go forms are errors: `b, err := g()` when `err` exists in the scope, `v, ok := m[k]` for a map, `if v, ok := <-ch; ok`, `for i, j := 0, n; …`, `switch x := f(); x`, and `case v := <-ch`.
- Some differences from Go give no error, because `:=` has the meaning of `var` in G#:
  - `x := 1` declares an `int32`. In Go it declares an `int`, which has 64 bits on 64-bit platforms.
  - A parameter is in an outer scope of the function body, so a local variable can have its name. `b, err := g()` declares a new `err` when `err` is a parameter. In Go it assigns the parameter.
  - `b := a` shares an array today. In Go it copies the array. ADR-0210 plans the copy for fixed-size arrays of up to 32 elements.
  - All iterations of a `for` loop share its variable. Since Go 1.22, each iteration has its own. If closures capture `i` in `for i := 0; i < 2; i++ { }` and run after the loop, they read 2 and 2 in G#, and 0 and 1 in Go.

Neutral:

- The Go-to-G# migration tool cannot copy `:=` by its token. ADR-0191 already requires it to bind `:=` by declaration identity. It can keep `x := e` only where every name is new, the type that G# infers and its copy behavior match the Go declaration, and no loop variable is captured or has its address taken.
- The implementation changes these reference documents: the specification, the lexical reference, the diagnostics references, the feature matrix, the quick reference, and the guide for Go developers.
- It also changes the tests for GS0305, the public API baseline, the grammar of the VS Code extension, and the snippets of both editor extensions, which still contain `:=`.

The counts come from a text search at commit 166221b67, with `let` and then `var` for `KEYWORD`.

```sh
git grep -h -E '^\s*(using |await using |if |for |guard |while |async )?KEYWORD [A-Za-z_][A-Za-z0-9_]* = ' 166221b67 -- 'src/*.gs' 'samples/*.gs' | wc -l
```

## Alternatives considered

- **Keep ADR-0077.** Each declaration keeps one spelling, and nothing changes. This alternative does not answer the reasons in #6502.
- **`:==` as the short form of `let`.** This was the proposal in #6502. The more frequent declaration would have the longer operator, and the shortest spelling would favor mutation. `:==` also looks like a combination of a declaration and a comparison ([analysis of the maintainer](https://gist.github.com/DavidObando/637d2f9606add50086ae480421104370/044848ae0762899b08428e137f20a67ce263f5ff)).
- **`::` as one token of the lexer.** The label rule, the rule for separated colons and the lookaheads for a single colon would then need no check of the pair in the parser. The parser of interpolation holes, which ends an expression at a `ColonToken`, would have to accept the new token to keep `"${x::00}"`.
- **`:=` as the short form of `let`.** ADR-0077 rejected it (alternative B). The same characters would mean a mutable variable in Go and in earlier G# code, and a read-only one now. This holds also when `var` stays the only form of a mutable variable.
- **`:=` alone, without `::`,** in all declarations or only in the header of a loop. The short form would again exist only for the mutable declaration. This is the first objection of ADR-0077.
- **The rule of Go for names that exist.** `b, err := g()` would assign `err`. Go code would port with fewer changes. The operator would then not be equivalent to `var`, and a declaration could become an assignment without a sign of it. `var b, err = g()` already states the mixed case.
- **No parentheses with the operators.** The parser would need no rule for `(`, and several names would have one operator form. The operators would then not be equivalent to the keywords, a data struct could not be taken apart by position, and the initializer before `;` in a header could not declare several names with an operator.
- **Operators only in listed positions.** ADR-0077 rejected operators at statement level only (alternative C), because the headers would then have another spelling. A list also needs a new decision for each new declaration form.
- **Operators only inside functions.** This is the rule of Go. G# has statements at the top level of a file and blocks in initializers, which Go does not have. The keyword would then be required in some places where a `for` loop is valid, and code that moves between a function and the top level would need another spelling.
- **`if s := e { }` as a mutable binding with a nil test.** This is a decision about `if var s = e { }`, not about its spelling. It belongs in a separate proposal.
