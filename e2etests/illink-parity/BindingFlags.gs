// Issue #7200: ILLink derives the `this` requirement of the System.Type reflection
// intrinsics from a constant BindingFlags argument. `Public` alone requires only the
// public member types. An unknown flags value requires the public and non-public types.
// ILLink does not fold `ldc; ldc; or`, so it reports the `|` cases until the compiler
// folds them (#7199); the build finds their constant value and reports nothing.
// The build uses the metadata annotation for a value that it cannot prove (#7218).
package Parity

import System
import System.Diagnostics.CodeAnalysis
import System.Reflection

func AnnotatedConstructors(
    @DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicConstructors) t Type,
    flags BindingFlags
) {
    let _ = t.GetConstructors(BindingFlags.Public)
    let _ = t.GetConstructors(BindingFlags.Public | BindingFlags.Instance) // illink: IL2070
    let _ = t.GetConstructors(BindingFlags.Public | BindingFlags.Static) // illink: IL2070
    let _ = t.GetConstructors(BindingFlags.NonPublic) // illink: IL2070 build: IL2070
    let _ = t.GetConstructors(flags) // illink: IL2070 build: IL2070
}

func AnnotatedMethods(
    @DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) t Type,
    flags BindingFlags
) {
    let _ = t.GetMethods(BindingFlags.Public)
    let _ = t.GetMethods(BindingFlags.Public | BindingFlags.Instance) // illink: IL2070
    let _ = t.GetMethods(BindingFlags.Public | BindingFlags.Static) // illink: IL2070
    let _ = t.GetMethods(BindingFlags.NonPublic) // illink: IL2070 build: IL2070
    let _ = t.GetMethods(flags) // illink: IL2070 build: IL2070
}

func AnnotatedFields(
    @DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicFields) t Type,
    flags BindingFlags
) {
    let _ = t.GetFields(BindingFlags.Public)
    let _ = t.GetFields(BindingFlags.Public | BindingFlags.Instance) // illink: IL2070
    let _ = t.GetFields(BindingFlags.Public | BindingFlags.Static) // illink: IL2070
    let _ = t.GetFields(BindingFlags.NonPublic) // illink: IL2070 build: IL2070
    let _ = t.GetFields(flags) // illink: IL2070 build: IL2070
}

func AnnotatedProperties(
    @DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicProperties) t Type,
    flags BindingFlags
) {
    let _ = t.GetProperties(BindingFlags.Public)
    let _ = t.GetProperties(BindingFlags.Public | BindingFlags.Instance) // illink: IL2070
    let _ = t.GetProperties(BindingFlags.Public | BindingFlags.Static) // illink: IL2070
    let _ = t.GetProperties(BindingFlags.NonPublic) // illink: IL2070 build: IL2070
    let _ = t.GetProperties(flags) // illink: IL2070 build: IL2070
}

func AnnotatedEvents(
    @DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicEvents) t Type,
    flags BindingFlags
) {
    let _ = t.GetEvents(BindingFlags.Public)
    let _ = t.GetEvents(BindingFlags.Public | BindingFlags.Instance) // illink: IL2070
    let _ = t.GetEvents(BindingFlags.Public | BindingFlags.Static) // illink: IL2070
    let _ = t.GetEvents(BindingFlags.NonPublic) // illink: IL2070 build: IL2070
    let _ = t.GetEvents(flags) // illink: IL2070 build: IL2070
}

func AnnotatedNestedTypes(
    @DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicNestedTypes) t Type,
    flags BindingFlags
) {
    let _ = t.GetNestedTypes(BindingFlags.Public)
    let _ = t.GetNestedTypes(BindingFlags.Public | BindingFlags.Instance) // illink: IL2070
    let _ = t.GetNestedTypes(BindingFlags.Public | BindingFlags.Static) // illink: IL2070
    let _ = t.GetNestedTypes(BindingFlags.NonPublic) // illink: IL2070 build: IL2070
    let _ = t.GetNestedTypes(flags) // illink: IL2070 build: IL2070
}

func AnnotatedMembers(
    @DynamicallyAccessedMembers(
        DynamicallyAccessedMemberTypes.PublicConstructors | DynamicallyAccessedMemberTypes.PublicMethods | DynamicallyAccessedMemberTypes.PublicFields | DynamicallyAccessedMemberTypes.PublicNestedTypes | DynamicallyAccessedMemberTypes.PublicProperties | DynamicallyAccessedMemberTypes.PublicEvents
    ) t Type,
    flags BindingFlags
) {
    let _ = t.GetMembers(BindingFlags.Public)
    let _ = t.GetMembers(BindingFlags.Public | BindingFlags.Instance) // illink: IL2070
    let _ = t.GetMembers(BindingFlags.Public | BindingFlags.Static) // illink: IL2070
    let _ = t.GetMembers(BindingFlags.NonPublic) // illink: IL2070 build: IL2070
    let _ = t.GetMembers(flags) // illink: IL2070 build: IL2070
}

func AnnotatedConstructor(
    @DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicConstructors) t Type,
    flags BindingFlags
) {
    let _ = t.GetConstructor(BindingFlags.Public, []Type{typeof(int32)})
    let _ = t.GetConstructor(BindingFlags.Public | BindingFlags.Instance, []Type{typeof(int32)}) // illink: IL2070
    let _ = t.GetConstructor(BindingFlags.Public | BindingFlags.Static, []Type{typeof(int32)}) // illink: IL2070
    let _ = t.GetConstructor(BindingFlags.NonPublic, []Type{typeof(int32)}) // illink: IL2070 build: IL2070
    let _ = t.GetConstructor(flags, []Type{typeof(int32)}) // illink: IL2070 build: IL2070
}

func AnnotatedMethod(
    @DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) t Type,
    flags BindingFlags
) {
    let _ = t.GetMethod("Ping", BindingFlags.Public)
    let _ = t.GetMethod("Ping", BindingFlags.Public | BindingFlags.Instance) // illink: IL2070
    let _ = t.GetMethod("Ping", BindingFlags.Public | BindingFlags.Static) // illink: IL2070
    let _ = t.GetMethod("Ping", BindingFlags.NonPublic) // illink: IL2070 build: IL2070
    let _ = t.GetMethod("Ping", flags) // illink: IL2070 build: IL2070
}

func AnnotatedField(
    @DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicFields) t Type,
    flags BindingFlags
) {
    let _ = t.GetField("Count", BindingFlags.Public)
    let _ = t.GetField("Count", BindingFlags.Public | BindingFlags.Instance) // illink: IL2070
    let _ = t.GetField("Count", BindingFlags.Public | BindingFlags.Static) // illink: IL2070
    let _ = t.GetField("Count", BindingFlags.NonPublic) // illink: IL2070 build: IL2070
    let _ = t.GetField("Count", flags) // illink: IL2070 build: IL2070
}

func AnnotatedProperty(
    @DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicProperties) t Type,
    flags BindingFlags
) {
    let _ = t.GetProperty("Name", BindingFlags.Public)
    let _ = t.GetProperty("Name", BindingFlags.Public | BindingFlags.Instance) // illink: IL2070
    let _ = t.GetProperty("Name", BindingFlags.Public | BindingFlags.Static) // illink: IL2070
    let _ = t.GetProperty("Name", BindingFlags.NonPublic) // illink: IL2070 build: IL2070
    let _ = t.GetProperty("Name", flags) // illink: IL2070 build: IL2070
}

func AnnotatedEvent(
    @DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicEvents) t Type,
    flags BindingFlags
) {
    let _ = t.GetEvent("Changed", BindingFlags.Public)
    let _ = t.GetEvent("Changed", BindingFlags.Public | BindingFlags.Instance) // illink: IL2070
    let _ = t.GetEvent("Changed", BindingFlags.Public | BindingFlags.Static) // illink: IL2070
    let _ = t.GetEvent("Changed", BindingFlags.NonPublic) // illink: IL2070 build: IL2070
    let _ = t.GetEvent("Changed", flags) // illink: IL2070 build: IL2070
}

func AnnotatedNestedType(
    @DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicNestedTypes) t Type,
    flags BindingFlags
) {
    let _ = t.GetNestedType("Inner", BindingFlags.Public)
    let _ = t.GetNestedType("Inner", BindingFlags.Public | BindingFlags.Instance) // illink: IL2070
    let _ = t.GetNestedType("Inner", BindingFlags.Public | BindingFlags.Static) // illink: IL2070
    let _ = t.GetNestedType("Inner", BindingFlags.NonPublic) // illink: IL2070 build: IL2070
    let _ = t.GetNestedType("Inner", flags) // illink: IL2070 build: IL2070
}

func AnnotatedMember(
    @DynamicallyAccessedMembers(
        DynamicallyAccessedMemberTypes.PublicConstructors | DynamicallyAccessedMemberTypes.PublicMethods | DynamicallyAccessedMemberTypes.PublicFields | DynamicallyAccessedMemberTypes.PublicNestedTypes | DynamicallyAccessedMemberTypes.PublicProperties | DynamicallyAccessedMemberTypes.PublicEvents
    ) t Type,
    flags BindingFlags
) {
    let _ = t.GetMember("Ping", BindingFlags.Public)
    let _ = t.GetMember("Ping", BindingFlags.Public | BindingFlags.Instance) // illink: IL2070
    let _ = t.GetMember("Ping", BindingFlags.Public | BindingFlags.Static) // illink: IL2070
    let _ = t.GetMember("Ping", BindingFlags.NonPublic) // illink: IL2070 build: IL2070
    let _ = t.GetMember("Ping", flags) // illink: IL2070 build: IL2070
}

shared class ParityFlags {
    public const Visible BindingFlags = BindingFlags.Public | BindingFlags.Instance
}

func AnnotatedConstants(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) t Type) {
    const flags = BindingFlags.Public | BindingFlags.DeclaredOnly
    let _ = t.GetMethods(flags)
    let _ = t.GetMethods(ParityFlags.Visible)
    let _ = t.GetMethods(BindingFlags.Instance) // no visibility flag: no requirement
    let _ = t.GetMethods(BindingFlags.Public | BindingFlags.IgnoreCase) // illink: IL2070 build: IL2070
    let _ = t.GetMethods(BindingFlags.Instance | BindingFlags.NonPublic) // illink: IL2070 build: IL2070
    // next: illink: IL2070 build: IL2070
    let _ = t.GetMethods(~BindingFlags.Public & (BindingFlags.NonPublic | BindingFlags.Instance))
}

func ReturnedFlags() BindingFlags -> BindingFlags.Public

func AnnotatedLocals(@DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicMethods) t Type) {
    let visible = BindingFlags.Public
    let _ = t.GetMethods(visible)
    let hidden = BindingFlags.NonPublic
    let _ = t.GetMethods(hidden) // illink: IL2070 build: IL2070
    let _ = t.GetMethods(ReturnedFlags()) // build-only: IL2070 #7218
    var mutable = BindingFlags.Public
    let _ = t.GetMethods(mutable) // build-only: IL2070 #7218
}

func AnnotatedNamedArguments(
    @DynamicallyAccessedMembers(
        DynamicallyAccessedMemberTypes.PublicConstructors | DynamicallyAccessedMemberTypes.PublicMethods | DynamicallyAccessedMemberTypes.PublicFields | DynamicallyAccessedMemberTypes.PublicNestedTypes | DynamicallyAccessedMemberTypes.PublicProperties | DynamicallyAccessedMemberTypes.PublicEvents
    ) t Type
) {
    let _ = t.GetMethod(bindingAttr: BindingFlags.NonPublic, name: "Ping") // illink: IL2070 build: IL2070
    let _ = t.GetMethod(bindingAttr: BindingFlags.Public, name: "Ping")
    let _ = t.GetField(bindingAttr: BindingFlags.NonPublic, name: "Ping") // illink: IL2070 build: IL2070
    let _ = t.GetField(bindingAttr: BindingFlags.Public, name: "Ping")
    // next: illink: IL2070 build: IL2070
    let _ = t.GetMember(bindingAttr: BindingFlags.NonPublic, type: MemberTypes.All, name: "Ping")
    let _ = t.GetMember(bindingAttr: BindingFlags.Public, type: MemberTypes.All, name: "Ping")
    let _ = t.GetConstructor(types: []Type{}, bindingAttr: BindingFlags.NonPublic) // illink: IL2070 build: IL2070
    let _ = t.GetConstructor(types: []Type{}, bindingAttr: BindingFlags.Public)
}

func AnnotatedParameterless(
    @DynamicallyAccessedMembers(DynamicallyAccessedMemberTypes.PublicParameterlessConstructor) t Type,
    types []Type
) {
    let _ = t.GetConstructor([]Type{})
    let _ = t.GetConstructor([]Type{typeof(int32)}) // illink: IL2070 build: IL2070
    let _ = t.GetConstructor(types) // illink: IL2070 build: IL2070
    let _ = t.GetConstructor(Type.EmptyTypes)
}
