package Examples.Go

import System

public class Counter {
    private var hits int32

    public func Add(n int32) {
        hits += n
    }

    public func Hits() int32 {
        return hits
    }
}

func indexOf[T comparable](items []T, want T) int32 {
    for i in 0 ... items.Length {
        if items[i] == want {
            return i
        }
    }
    return -1
}

func report() {
    defer Console.WriteLine("report done")
    Console.WriteLine("report start")
}

let names = []string{"ada", "gopher", "grace"}
Console.WriteLine(indexOf(names, "gopher"))
Console.WriteLine(indexOf([]int32{3, 5, 8}, 9))

let counter = Counter()
for n in []int32{1, 2, 3} {
    counter.Add(n)
}
Console.WriteLine(counter.Hits())

var big int64 = int32.MaxValue
big += 1
Console.WriteLine(big)
report()
