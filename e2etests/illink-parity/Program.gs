// The corpus assembly is a trimmer root, so ILLink analyzes every method,
// as the build-time analysis does, whether or not this entry point calls it.
package Parity

import System

Console.WriteLine("parity")

let picked = Activator.CreateInstance(Pick()) // illink: IL2072 build: IL2072
