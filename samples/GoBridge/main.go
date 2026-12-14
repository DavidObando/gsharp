package main

import (
	"fmt"
	"math"
)

type Counter struct {
	hits int32
}

func (c *Counter) Add(n int32) {
	c.hits += n
}

func (c *Counter) Hits() int32 {
	return c.hits
}

func indexOf[T comparable](items []T, want T) int32 {
	for i, item := range items {
		if item == want {
			return int32(i)
		}
	}
	return -1
}

func report() {
	defer fmt.Println("report done")
	fmt.Println("report start")
}

func main() {
	names := []string{"ada", "gopher", "grace"}
	fmt.Println(indexOf(names, "gopher"))
	fmt.Println(indexOf([]int32{3, 5, 8}, 9))

	counter := &Counter{}
	for _, n := range []int32{1, 2, 3} {
		counter.Add(n)
	}
	fmt.Println(counter.Hits())

	var big int64 = math.MaxInt32
	big++
	fmt.Println(big)
	report()
}
