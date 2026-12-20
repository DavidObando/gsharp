---
title: "Go-style built-ins (retired)"
sidebar_position: 2
draft: false
description: "Replace retired Go-style built-ins with the corresponding G# and .NET members."
---

# Go-style built-ins (retired)

:::note Archived
This page is archived. Its current facts are in the [specification](../ref/spec.md#retired-go-style-built-ins).
:::

Early G# 0.4 packages shipped the Go-style built-in functions `len`, `cap`, `append`, and
`delete` behind a per-file `import Gsharp.Extensions.Go`. Later releases
retired them, together with the import gate and the `Gsharp.Extensions.Go`
namespace itself: every receiver already carries the member, so a free
function that adds no syntax of its own only competed with it. A call to a
retired name reports
[`GS0566`](../ref/diagnostics.md#channel-operations-and-retired-spellings),
whose message names the replacement for that exact site (`xs.Length`,
`m.Count`, `m.Remove(k)`, …). The names are free for your own functions: a
user-defined `func len(...)` is an ordinary call.

<span id="length-and-capacity--len--cap"></span>
<span id="append--append"></span>
<span id="delete--delete"></span>

## Replacements

| Retired | Receiver | Write instead |
|---|---|---|
| `len(xs)` | array `[N]T` or `[]T`, slice `slice[T]`, string, rectangular array | `xs.Length` (rectangular arrays also have `.Rank` and `.GetLength(d)`) |
| `len(m)` | `map[K, V]` | `m.Count` |
| `len(ch)` | a channel you constructed (`Chan[T]`) | `ch.Length()` |
| `cap(xs)` | slice `slice[T]` | `xs.Capacity` |
| `cap(xs)` | array `[]T` | `xs.Length`; a CLR array's capacity **is** its length |
| `cap(ch)` | a channel you constructed | `ch.Capacity` |
| `append(xs, v)` | slice `slice[T]` | `xs = xs.Append(v)`; keep the result, because growth may allocate new storage |
| `append(xs, v)` | array `[]T` | keep a growable `List[T]` and call `.Add(v)`; `[]T` is a fixed CLR array |
| `delete(m, k)` | `map[K, V]` | `m.Remove(k)` |
| `close(ch)` | channel | `ch.Close()` |
| `make(chan T[, n])` | — | `chan[T]()` (rendezvous), `chan[T](n)`, `Chan.Unbounded[T]()` |

```gsharp
import System
import System.Collections.Generic

var nums = []int32{10, 20, 30}
Console.WriteLine(nums.Length)        // 3

var items = slice[int32]{1, 2}
items = items.Append(3)
Console.WriteLine(items.Length)       // 3
Console.WriteLine(items.Capacity)     // 4

var grown = List[int32]()
grown.Add(40)
Console.WriteLine(grown.Count)        // 1

var counts = map[string,int32]{"a": 1, "b": 2}
counts.Remove("a")
Console.WriteLine(counts.Count)       // 1

Console.WriteLine("hello".Length)     // 5
```

Because `[]T` **is** `T[]`, `slice[T]` already has `Append` and `Capacity`, and `map[K, V]` **is** `Dictionary[K, V]` (the same
type), no new API ships with this change; the members were always
there.

## See also

- [Go-flavored concurrency](go-concurrency) — `go`, `chan[T]`, `select`,
  `ch.Close()`, and channel construction.
- [Arrays, slices, and maps](../guide/types-and-values#arrays-slices-and-maps) — `[]T` and `slice[T]`.
- [Retired Go-style built-ins](../ref/spec.md#retired-go-style-built-ins) for the full
  built-in matrix.
