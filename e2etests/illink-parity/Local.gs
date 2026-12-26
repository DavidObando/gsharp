// Indirect sources: locals, fields, conditionals and `??`. ILLink follows
// them; the build-time analysis classifies only direct operands (ADR-0241).
package Parity

import System

class Holder {
    var Kind Type = typeof(Widget)

    func CreateFromField() object? -> Activator.CreateInstance(Kind) // illink: IL2077
}

func CreateFromLocal(t Type) object? {
    let local = t
    return Activator.CreateInstance(local) // illink: IL2067
}

func CreateFromReturnLocal() object? {
    let local = Pick()
    return Activator.CreateInstance(local) // illink: IL2072
}

func CreateEither(a Type, b Type, first bool) object? {
    return Activator.CreateInstance(if first { a } else { b }) // illink: IL2067
}

func CreateOrDefault(t Type?) object? -> Activator.CreateInstance(t ?? typeof(Widget)) // illink: IL2067
