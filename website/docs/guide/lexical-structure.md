---
title: "Lexical structure"
sidebar_position: 2
draft: false
description: "Understand G# source text, identifiers, comments, literals, and token boundaries."
---

# Lexical structure

This guide explains the tokens G# recognizes today. For the normative grammar, see the [language specification](../ref/spec.md).

## Source text and comments

G# source is Unicode text. Line terminators are LF, CR, or CRLF. Whitespace separates tokens but is otherwise insignificant outside literals. Use `//` for line comments and `/* ... */` for block comments; block comments do not nest, and an unterminated block comment is a lexical diagnostic. Documentation comments begin with `///`: consecutive `///` lines are concatenated and attached to the following declaration, where they are parsed as Markdown and lowered to CLR XML doc.

## Identifiers and keywords

Identifiers start with a Unicode letter or `_` and continue with Unicode letters, digits, or `_`. The lexer uses .NET Unicode classification, so non-ASCII letters are accepted.

Prefixing an identifier with `$` (immediately followed by a letter or `_`, with no whitespace) forms an **escaped identifier** such as `$defer` or `$class`. The lexer produces an ordinary identifier token whose semantic and metadata name is the text after `$`, never a keyword.

The reserved keywords may not be used as identifiers unless `$`-escaped. The complete set is:

- Declarations: `package`, `import`, `using`, `func`, `operator`, `var`, `let`, `const`
- Type and member kinds: `class`, `struct`, `interface`, `enum`, `map`, `sequence`, `chan`
- Control flow: `if`, `else`, `for`, `while`, `do`, `switch`, `case`, `default`, `fallthrough`, `break`, `continue`, `goto`, `guard`, `range`, `return`, `yield`
- Pattern and cast: `is`, `as`
- Concurrency: `go`, `select`, `scope`, `defer`, `async`, `await`, `lock`, `suspend`
- Exceptions: `try`, `catch`, `finally`, `throw`, `rethrow`
- Access and inheritance modifiers: `public`, `internal`, `protected`, `private`, `open`, `override`, `sealed`
- Literals: `true`, `false`, `nil`

Some words are contextual — they remain ordinary identifiers except in the specific grammar positions that give them special meaning:

- Declarations, types, and modifiers: `abstract`, `convenience`, `data`, `deinit`, `delegate`, `event`, `explicit`, `implicit`, `init`, `inline`, `partial`, `prop`, `protocol`, `readonly`, `shared`, `type`
- Accessors: `add`, `get`, `raise`, `remove`, `set`
- Generic constraints and native collection/reference spellings: `any`, `array`, `comparable`, `managed`, `notnull`, `slice`, `span`, `unmanaged`
- Parameters and receivers: `base`, `in`, `out`, `params`, `ref`, `scoped`, `this`
- Expressions, patterns, and low-level constructs: `adapt`, `and`, `cancelled`, `cast`, `checked`, `fixed`, `make`, `nameof`, `not`, `object`, `or`, `sizeof`, `stackalloc`, `typeof`, `unchecked`, `unsafe`, `when`, `with`

## Numeric literals

Use explicit prefixes for non-decimal integers: `0x` for hexadecimal, `0o` for octal, and `0b` for binary. Underscores can group digits, including immediately after a base prefix, but cannot be trailing.

Integer suffixes are case-insensitive: `L` for `int64`, `U` for `uint32`, and `UL` or `LU` for `uint64`. Unsuffixed decimal integers use the first type that can hold the value: `int32`, then `uint32`, then `int64`, then `uint64`; values beyond `uint64` are rejected. Unsuffixed non-decimal values fitting `uint32` are bit-cast to `int32` for compatibility, and wider non-decimal values follow the 64-bit lattice.

Floating literals are decimal only. Valid forms include `1.5`, `.5`, `1e10`, and `1.5e-3`. The current lexer does not treat `1.` as a float because the dot would conflict with member access; a digit must follow the dot. Unsuffixed floating literals are `float64`. Floating suffixes are case-insensitive: `F` for `float32`, `D` for `float64`, and `M` for `decimal`.


## Characters and strings

A character literal is one UTF-16 code unit or escape in single quotes. Supported escapes are the C-style escapes (`\'`, `\"`, `\\`, `\0`, `\a`, `\b`, `\f`, `\n`, `\r`, `\t`, `\v`), hex escapes (`\x` with one to four hex digits), and Unicode escapes (`\u` with exactly four hex digits, `\U` with exactly eight hex digits constrained to a single code unit).
Normal strings are double-quoted and interpret the same backslash escapes as character literals, so a literal double quote is written `\"`. There is no doubled-quote (`""`) escaping. Raw strings are backtick-delimited, can span lines, normalize CR and CRLF to LF, cannot contain a backtick, and do not process escapes or interpolation.
Interpolated strings are sigil-free: holes live inside ordinary double-quoted strings rather than behind a C#-style `$"…"` prefix. A hole is `$name` (a single identifier) or a braced `${expression}`, optionally with an alignment and format clause, `${expr,alignment:format}`. Use `$$` for a literal dollar sign; there is no `{{`/`}}` brace escaping. The braced-hole scanner is delimiter-aware — it balances brackets, skips nested string and char literals and comments, and allows the expression to span lines — so `${dict["k"]}`, `${cond ? "a" : "b"}`, and multiline holes all work. Holes are real code: hover, go-to-definition, find-references, completion, and signature help all work inside `${…}`.

```gsharp title="samples/InterpolatedString.gs"
package InterpolatedString

let name = "world"
let n = 6
Console.WriteLine("Hello, $name!")
Console.WriteLine("answer = ${n * 7}")
Console.WriteLine("$$ stays literal")
```

### UTF-8 span literals (`u8"..."`) and byte-string literals (`b"..."`)

Two prefixed double-quoted literal forms produce non-`string` byte representations without interpolation (dollar signs stay literal, and physical newlines or raw backtick delimiters are rejected):

- **UTF-8 span literals (`u8"..."`):** An adjacent lowercase `u8"` produces a `readonly span[byte]` (`System.ReadOnlySpan[byte]`) backed by deterministic static RVA storage with a hidden trailing zero terminator. Standard text escapes (`\0`, `\n`, `\xH`..`\xHHHH`, `\uHHHH`, `\UHHHHHHHH`, etc.) decode to Unicode scalars and encode to UTF-8 without normalization or a BOM. Literal-only `+` folds at compile time (`u8"A" + u8"é"`). See [UTF-8 span literals](../ref/spec.md#utf-8-span-literals-next).
- **Byte-string literals (`b"..."`):** An adjacent unescaped `b"` produces an immutable `bytestring` (`Gsharp.Values.ByteString`) holding arbitrary bytes. `\xHH` (exact two hex digits) inserts a single raw byte, `\0`, `\n`, `\r`, `\t`, `\\`, and `\"` insert their byte values, and Unicode scalars or `\uHHHH`/`\UHHHHHHHH` escapes encode to UTF-8. See [Byte-string literals](../ref/spec.md#byte-string-literals).

```gsharp
let header readonly span[byte] = u8"HTTP/1.1\r\n"
let magic bytestring = b"\xCA\xFE\x00"
```

## Operators and punctuation

G# includes compact operators plus CLR-oriented additions: bitwise complement `~`, bit-clear `&^`, unsigned (logical) right shift `>>>`, non-null assertion `!!`, null-conditional access `?.`, null-conditional indexing `?[`, null coalescing `??`, null-coalescing compound assignment `??=`, from-end indexing `^`, ranges `..`, ellipsis/variadic/spread `...`, postfix and prefix `++` / `--`, channel receive and send `<-`, the lambda, function-type, and expression-bodied-member arrow `->`, and annotations introduced by `@`. The `->` arrow introduces a lambda body (`(x int32) -> x * 2`, or the bare single-parameter `x -> x * 2`), a function-type clause (`(T1, T2) -> R`), or a one-expression member body; switch-expression and switch-statement arms use a colon `:`. Compound assignment exists for arithmetic, bitwise, bit-clear (`&^=`), and shift (`<<=`, `>>=`, `>>>=`) operators.

`null`, `nameof`, `typeof`, `sizeof`, and `make` are not all keywords. `null` is not a keyword at all: it is an ordinary identifier, and the null literal is `nil`. `nameof`, `typeof`, `sizeof`, and `make` are contextual identifiers.
