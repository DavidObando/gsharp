import heroSource from '@site/../samples/WebsiteHero.gs';
import heroOutput from '@site/../samples/WebsiteHero.golden';
import dataSource from '@site/../samples/WebsiteData.gs';
import dataOutput from '@site/../samples/WebsiteData.golden';
import nullableSource from '@site/../samples/WebsiteNullable.gs';
import nullableOutput from '@site/../samples/WebsiteNullable.golden';
import concurrencySource from '@site/../samples/WebsiteConcurrency.gs';
import concurrencyOutput from '@site/../samples/WebsiteConcurrency.golden';
import interopSource from '@site/../samples/WebsiteInterop.gs';
import interopOutput from '@site/../samples/WebsiteInterop.golden';

export type LanguageComparison = {
  label: string;
  language: 'csharp' | 'go';
  file: string;
  source: string;
};

export type LanguageExample = {
  id: string;
  label: string;
  title: string;
  description: string;
  file: string;
  source: string;
  output: string;
  to: string;
  link: string;
  comparisons: {
    csharp: LanguageComparison;
    go: LanguageComparison;
  };
};

export const heroExample = {
  file: 'release.gs',
  source: heroSource,
  output: heroOutput,
};

export const examples: Record<'data' | 'nullable' | 'concurrency' | 'interop', LanguageExample> = {
  data: {
    id: 'data',
    label: 'Useful data',
    title: 'Model the idea. Skip the boilerplate.',
    description:
      'A data class gives you structural equality and copy-with-update. Describe your data once, then work with values that say what they mean.',
    file: 'point.gs',
    source: dataSource,
    output: dataOutput,
    to: '/docs/tour/types',
    link: 'Explore data types',
    comparisons: {
      csharp: {
        label: 'C#',
        language: 'csharp',
        file: 'Point.cs',
        source: `using System;

var origin = new Point(0, 0);
var moved = origin with { X = 3 };

Console.WriteLine($"({moved.X}, {moved.Y})");
Console.WriteLine(origin == new Point(0, 0));

record Point(int X, int Y);`,
      },
      go: {
        label: 'Go',
        language: 'go',
        file: 'point.go',
        source: `package main

import "fmt"

type Point struct {
    X int32
    Y int32
}

func main() {
    origin := Point{X: 0, Y: 0}
    moved := origin
    moved.X = 3

    fmt.Printf("(%d, %d)\\n", moved.X, moved.Y)
    fmt.Println(origin == Point{0, 0})
}`,
      },
    },
  },
  nullable: {
    id: 'nullable',
    label: 'Explicit nullability',
    title: 'Make room for the missing case.',
    description:
      'A nullable type makes absence visible. Use if let to work with a present value, or handle the alternative explicitly.',
    file: 'greeting.gs',
    source: nullableSource,
    output: nullableOutput,
    to: '/docs/tour/control-flow',
    link: 'Learn nullable flow',
    comparisons: {
      csharp: {
        label: 'C#',
        language: 'csharp',
        file: 'Greeting.cs',
        source: `using System;

static string Greet(string? name)
{
    if (name is string person)
        return $"Hello, {person}!";
    return "Hello, world!";
}

Console.WriteLine(Greet("Ada"));
Console.WriteLine(Greet(null));`,
      },
      go: {
        label: 'Go',
        language: 'go',
        file: 'greeting.go',
        source: `package main

import "fmt"

func greet(name *string) string {
    if name != nil {
        return fmt.Sprintf("Hello, %s!", *name)
    }
    return "Hello, world!"
}

func main() {
    ada := "Ada"
    fmt.Println(greet(&ada))
    fmt.Println(greet(nil))
}`,
      },
    },
  },
  concurrency: {
    id: 'concurrency',
    label: 'Structured concurrency',
    title: 'Start together. Finish together.',
    description:
      'Channels carry values between concurrent work. A scope joins its child tasks before control moves on, and observes their failures.',
    file: 'workers.gs',
    source: concurrencySource,
    output: concurrencyOutput,
    to: '/docs/extensions/go-concurrency',
    link: 'Explore channels and scope',
    comparisons: {
      csharp: {
        label: 'C#',
        language: 'csharp',
        file: 'Workers.cs',
        source: `using System;
using System.Threading.Channels;
using System.Threading.Tasks;

var results = Channel.CreateBounded<int>(2);

await Task.WhenAll(
    results.Writer.WriteAsync(10).AsTask(),
    results.Writer.WriteAsync(32).AsTask());

var total = await results.Reader.ReadAsync()
          + await results.Reader.ReadAsync();
Console.WriteLine(total);`,
      },
      go: {
        label: 'Go',
        language: 'go',
        file: 'workers.go',
        source: `package main

import (
    "fmt"
    "sync"
)

func main() {
    results := make(chan int32, 2)
    var wg sync.WaitGroup
    for _, v := range []int32{10, 32} {
        wg.Add(1)
        go func(value int32) {
            defer wg.Done()
            results <- value
        }(v)
    }
    wg.Wait()
    fmt.Println(<-results + <-results)
}`,
      },
    },
  },
  interop: {
    id: 'interop',
    label: '.NET libraries',
    title: 'A new language. Familiar libraries.',
    description:
      'Import .NET namespaces and use familiar collections and LINQ. G# produces ordinary managed assemblies, not a separate platform.',
    file: 'collections.gs',
    source: interopSource,
    output: interopOutput,
    to: '/docs/tour/dotnet-interop',
    link: 'Explore .NET interop',
    comparisons: {
      csharp: {
        label: 'C#',
        language: 'csharp',
        file: 'Collections.cs',
        source: `using System;
using System.Collections.Generic;
using System.Linq;

var numbers = new List<int> { 1, 2, 3, 4 };
var total = numbers
    .Where(n => n % 2 == 0)
    .Select(n => n * 10)
    .Sum();

Console.WriteLine(total);`,
      },
      go: {
        label: 'Go',
        language: 'go',
        file: 'collections.go',
        source: `package main

import "fmt"

func main() {
    numbers := []int32{1, 2, 3, 4}
    var total int32
    for _, n := range numbers {
        if n%2 == 0 {
            total += n * 10
        }
    }
    fmt.Println(total)
}`,
      },
    },
  },
};

export const languageExamples = [
  examples.concurrency,
  examples.data,
  examples.nullable,
  examples.interop,
];
