// Generic sources: ILLink tracks generic parameters, which the build-time
// direct-operand analysis (ADR-0241) never classifies.
package Parity

import System

func CreateOf[T]() object? -> Activator.CreateInstance(typeof(T)) // illink: IL2087

func CreateGenericOf[T]() T -> Activator.CreateInstance[T]() // illink: IL2091
