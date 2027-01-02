# ADR-0237: Project invocations and honor generator interceptors

- **Status**: Accepted
- **Date**: 2026-12-18
- **Issues**: [#6605](https://github.com/DavidObando/gsharp/issues/6605), [#6607](https://github.com/DavidObando/gsharp/issues/6607), [#6631](https://github.com/DavidObando/gsharp/issues/6631)
- **Related**: [ADR-0145](0145-source-generator-host-native-gsharp.md)

## Context

Declaration-only projection does not expose call sites to invocation-driven source generators.
A generated C# interceptor refers to a projected C# location, not the original G# source.
The compiler must not silently use a stale or incompatible interceptor.

## Decision

The generator host adds projected invocation witnesses to its C# declaration projection.
It orders them by source identity and maps Roslyn interceptor locations back to the original G# call.
Witnesses keep the syntax shape of the G# call, because some generators classify calls by syntax: a call written with a receiver to an extension method stays in reduced form (`receiver.Name(...)`), and a function literal argument for a delegate parameter stays a lambda (#6722). Witnesses also carry the bound types without casts, so semantic generators resolve the same method that G# bound: a lambda is explicitly typed with an explicit return type from the bound delegate's `Invoke` (for example `void (int value) => throw null!`), and a reduced receiver keeps its static type before implicit conversions. Only a lambda receiver gets a delegate cast. The host checks each witness with Roslyn's semantic model before it emits the witness: the resolved method must have the documentation ID of the method that G# bound. If the preferred form resolves elsewhere or not at all (for example, `Action` and `ThreadStart` overloads with the same signature, or a reduced receiver that needs a numeric widening), the host tries more explicit forms in a fixed order: delegate casts around lambdas, then the receiver converted to the extension's parameter type, then both. If no form resolves to the bound method, the host emits no witness for that call and reports the informational diagnostic GS9211, so a generator can't intercept a different method.
A mapped identity contains the source file name, source checksum, and call position.
The compiler rejects ambiguous identities instead of selecting a call by hash iteration order.
The host translates generated C# as before, after it replaces projected location data with the mapped identity.

When all loaded generators are audited declaration-driven generators, the host skips invocation projection and still runs the Roslyn driver.
The same audited generator can come from an installed reference pack, a restored reference pack, or a library package.
The host requires a match on assembly name, Microsoft public key token, and generator type, and falls back to full projection if the assembly references a call-observing API not present in the audit.
Unknown generators, including the invocation-driven request-delegate and configuration binder generators, keep full projection even when mixed with audited generators.
The detailed MSBuild log reports the chosen projection. For diagnosis, set `GSHARP_FORCE_INVOCATION_WITNESSES=1` and rebuild to force full projection.

Before execution lowering, gsc validates mapped `System.Runtime.CompilerServices.InterceptsLocationAttribute` attributes.
It substitutes a compatible static interceptor for the original static call and preserves argument evaluation order.
Interceptor parameters must accept the original parameter contracts, and interceptor results must satisfy the original return contract; no extra platform nil check is inserted.
Methods with conditional nullability or other code-analysis flow-contract attributes are rejected because substitution does not yet preserve those contracts.
It reports GS0650 for duplicate, stale, unsupported, or incompatible mappings.
The host reports GS9210 when it cannot map an intercepted projected location.
The current implementation supports only the call and signature shapes that it validates; it does not claim general C# interceptor compatibility.
It omits delegate witnesses for method groups, open types, unrecoverable handlers, or handlers with parameter attributes, defaults, scoped or variadic parameters, or unsupported by-reference signatures.
Supported by-reference witnesses use the handler's parameter names and the target delegate's types and modifiers; ordinary variant delegate conversions preserve their declared target type.
It also omits pointer witnesses and types that cannot be safely spelled, accessed by the global helper, or parsed in the projected C#.
The original call remains unchanged in those cases.

Initializer trees hold user calls too, so projection, validation, and substitution reach every bound root through one enumeration, `BoundProgramOrder.VisitUserCode`, instead of a separate walk per caller.
That enumeration covers function bodies, the top-level statement, the program's initialization plans, and the initializer trees the symbols hold: instance and static field initializers, static initializer blocks, primary-constructor and explicit base-constructor initializer arguments, and interface static field initializers.
It visits the symbols in `BoundProgramOrder` order and the fields in `BoundProgramOrder.FieldInitializers` order, so the mapping order stays deterministic.
The emitter reads initializer trees from the symbols, not from the bound program, so substituting an interceptor in an initializer rewrites the symbol-held tree.
That rewrite runs only on the emit path, in `InvocationInterceptorLowerer.LowerSymbolInitializers`, and stores a tree back only when the interceptor pass produced a different node; `ConstantConversionFolder.RewriteTypeTrees` already rewrites the same trees at the same point.
`Compilation.Intercept`, which `GetDiagnostics` shares, stays non-mutating: it validates the same roots and records the initializer call sites it used, so a location in an initializer is no longer reported stale.

## Consequences

Invocation-driven generators can observe supported calls and replace them at execution, including calls in initializers.
Adding a new kind of bound root requires extending the shared enumeration once, which keeps projection, validation, and substitution in agreement.
Editing a source file invalidates its mapped locations and requires generator execution again.
Narrowing treats intercepted calls as opaque source calls: globals, reachable member and alias storage, and escaped captures can be changed.
Syntax-only loop and transitive summaries conservatively treat matching mapped locations as unknown.
Incremental binding records call-site dependencies on interceptor targets and rebinds callers when mappings or targets change.
When no interceptors exist, it avoids recording those dependencies and locates affected member bodies if an interceptor is later added.
The mapping order is deterministic for the same source inputs.
The prerequisites for ASP.NET request-delegate generator output, [#6623](https://github.com/DavidObando/gsharp/issues/6623) and [#6624](https://github.com/DavidObando/gsharp/issues/6624), have landed.
With [#6605](https://github.com/DavidObando/gsharp/issues/6605), a minimal API built with the generator publishes with NativeAOT without IL2026 or IL3050; `e2etests/gsgen-rdg-aot-e2e.sh` checks it.

## Alternatives considered

Declaration-only projection cannot serve invocation-driven generators.
ASP.NET-specific rewriting would couple the host to one generator and would not provide general call-site interception.
Silently ignoring stale or incompatible locations could emit incorrect behavior.
