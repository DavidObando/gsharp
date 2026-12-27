package Parity

import System
import System.Linq.Expressions
import System.Reflection
import System.Runtime.CompilerServices
import System.Runtime.InteropServices

func TypeByName(name string) Type? -> Type.GetType(name) // illink: IL2057
func TypeByNameOrThrow(name string) Type? -> Type.GetType(name, true) // illink: IL2057
func TypeIgnoringCase(name string) Type? -> Type.GetType(name, false, true) // illink: IL2096
func TypeWithResolvers(name string) Type? -> Type.GetType(name, nil, nil) // illink: IL2057
func TypeWithResolversOrThrow(name string) Type? -> Type.GetType(name, nil, nil, true) // illink: IL2057
func TypeWithResolversIgnoringCase(name string) Type? -> Type.GetType(name, nil, nil, false, true) // illink: IL2096
func KnownTypeName() Type? -> Type.GetType("System.String")

func TypeMethodGroup() Func[string, Type?] -> Type.GetType // illink: IL2026 build: IL2026
func TypeTree(n string) Expression[Func[Type?]] -> () -> Type.GetType(n) // illink: IL2026 build: IL2026
func TypeInAssembly(assembly Assembly, name string) Type? -> assembly.GetType(name) // illink: IL2026 build: IL2026

func Activate(name string) object? -> Activator.CreateInstance(name, "Widget") // illink: IL2032
func ActivateFrom(file string) object? -> Activator.CreateInstanceFrom(file, "Widget") // illink: IL2032
func DomainActivate(domain AppDomain, name string) object? -> domain.CreateInstance(name, "Widget") // illink: IL2032
func DomainActivateFrom(d AppDomain, f string) object? -> d.CreateInstanceFrom(f, "Widget") // illink: IL2032
func DomainUnwrap(d AppDomain, n string) object? -> d.CreateInstanceAndUnwrap(n, "Widget") // illink: IL2032
func DomainUnwrapFrom(d AppDomain, f string) object? -> d.CreateInstanceFromAndUnwrap(f, "Widget") // illink: IL2032
func AssemblyActivate(assembly Assembly, name string) object? -> assembly.CreateInstance(name) // illink: IL2058

func CloseType(t Type, args []Type) Type -> t.MakeGenericType(args) // illink: IL2055
func CloseMaybe(t Type?, args []Type) Type? -> t?.MakeGenericType(args) // illink: IL2055
func CloseMethod(m MethodInfo, args []Type) MethodInfo -> m.MakeGenericMethod(args) // illink: IL2060
func RunClassConstructor(handle RuntimeTypeHandle) {
    RuntimeHelpers.RunClassConstructor(handle) // illink: IL2059
}

func CallExpression(t Type, name string, args []Type) MethodCallExpression {
    return Expression.Call(t, name, args, []Expression{}) // illink: IL2060, IL2067 build: IL2067
}

func PropertyExpression(accessor MethodInfo) MemberExpression -> Expression.Property(nil, accessor) // illink: IL2103
func CallInstanceExpression(e Expression, name string, args []Type) MethodCallExpression {
    return Expression.Call(e, name, args, []Expression{}) // illink: IL2026 build: IL2026
}

func PropertyByName(e Expression, name string) MemberExpression {
    return Expression.Property(e, name) // illink: IL2026 build: IL2026
}

func ExternalTypeMap() object -> TypeMapping.GetOrCreateExternalTypeMapping[Widget]()

func ProxyTypeMap() object -> TypeMapping.GetOrCreateProxyTypeMapping[Widget]()
