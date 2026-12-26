// ADR-0241 experiment program: the four direct dataflow cases, an annotated
// source that satisfies its target, and the IL2057 intrinsic.
package Parity

import System
import System.Diagnostics.CodeAnalysis
import System.Reflection

class Widget {
    func Ping() string -> "ping"
}

func Pick() Type -> typeof(Widget)

func Create(t Type) object? -> Activator.CreateInstance(t) // illink: IL2067 build: IL2067

func Methods(t Type) []MethodInfo -> t.GetMethods() // illink: IL2070 build: IL2070

func CreatePicked() object? -> Activator.CreateInstance(Pick()) // illink: IL2072 build: IL2072

func PickedMethods() []MethodInfo -> Pick().GetMethods() // illink: IL2075 build: IL2075

func CreateAnnotated(
    @DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicParameterlessConstructor) t Type
) object? -> Activator.CreateInstance(t)

func CreateKnown() object? -> Activator.CreateInstance(typeof(Widget))

func ByName(name string) Type? -> Type.GetType(name) // illink: IL2057 build-only: IL2026 #6866
