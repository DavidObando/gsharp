// ADR-0241 experiment program: the four direct dataflow cases, an annotated
// source that satisfies its target.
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

// Issue #7199: gsc folds the constant `BindingFlags` argument, so ILLink requires only
// PublicConstructors. The build-time analysis does not read the flags yet (#7200).
func PublicInstanceConstructors(
    @DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicConstructors) t Type
) []ConstructorInfo -> t.GetConstructors(BindingFlags.Public | BindingFlags.Instance) // build-only: IL2070 #7200
