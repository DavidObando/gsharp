# ADR-0238: Compiler event source for test measurements

- **Status**: Accepted
- **Date**: 2026-12-20
- **Phase**: Tooling
- **Related**: ADR-0186, #4659, #6678, #6697, #6703

## Context

Several CI tests asserted absolute elapsed-time budgets, for example "the LSP model builds in under 7 s" or "translation finishes within 10 s". CI runners are shared, oversubscribed virtual machines, so these assertions failed when the product was correct and could pass when the product was twice as slow. A performance test must measure work that does not depend on the machine.

## Decision

The compiler has one internal `System.Diagnostics.Tracing.EventSource` named `GSharp-Compiler` (`CompilerEventSource`). It has no keywords and four events:

| ID | Event | Level | Payload |
| --- | --- | --- | --- |
| 1 | `PhaseStart` | Informational | phase name, request tool |
| 2 | `PhaseStop` | Informational | phase name, request tool |
| 3 | `Counter` | Verbose | counter name, amount, request tool |
| 4 | `UseSiteAttributeRead` | Verbose | member, request tool |

`CompilationMeasurements` phases and counters write these events, so existing measurement names (`translation.*`, `lsp.model-build`) are also events. Hot sites that do not feed request measurements call `CompilerEventSource.Log.Count(name)`. The request tool is read from the `AsyncLocal` measurement request, so events written on worker tasks stay correlated with the request that started them.

Every write is guarded by `IsEnabled()`, and so is any work that exists only to produce an event (a counter field increment, an amount computation). Without a listener a site costs one branch and allocates nothing. `CompilationMeasurements.Count` returns after one branch when no request and no listener is active. The events change no compiler output, and the type is internal, so the public API baseline does not change. Counter names are diagnostics for tests, not a compatibility contract.

Tests observe the events with an in-process `EventListener` (`test/Shared/CompilerEventRecorder.gs`). They follow these rules:

- Scaling tests run the same work at size N and 2N and fail when a counter grows faster than linearly (`large * 2 > small * 5 + 128`).
- Bounded-work tests assert a constant or per-item bound on a named counter.
- A counter must count the exact unit of work whose growth the test guards (for example, the entries a snapshot copies), not a proxy that a regression could leave unchanged. Each conversion records a mutant witness: the regression applied as a product mutant makes the test fail.
- Process, pipe and synchronization tests assert the observable result (the timeout exception, the reaped child, the captured bytes), not how long it took.
- A wait remains only as a hang guard of minutes. Compiler work cannot be cancelled, so an expired guard ends the test process with `Environment.FailFast` (`RunWithinHangGuard`, or `WaitWithinHangGuard` for started work); runaway work never continues beside later tests. Elapsed times may be written to the test output, never asserted.
- Allocation-byte growth curves and ratios are as noisy as elapsed time on shared runners, so tests assert event counts instead. An absolute allocation limit on a small fixed workload stays allowed.

Built-in CLR attribute reads on shared host types are outside this event set; #6703 tracks them.

## Consequences

Performance regressions such as #6678 fail deterministically on any runner, and the failure message names the counters that grew. Adding a measurement means adding one guarded `Count` call. Tests that measure runtime semantics whose input is time itself, such as timer resolution, keep their time windows; they assert counts of timer ticks rather than compiler budgets.

## Alternatives considered

### Raise the time budgets

Rejected: a budget generous enough for every runner does not detect a 2× regression.

### Allocation-byte assertions only

Rejected as the general rule: allocation totals change with runtime versions and caching, and do not say which work grew. Existing allocation assertions stay.

### Public counters or a metrics API

Rejected: it adds public surface for a test concern. `EventSource` is the platform mechanism and costs nothing when no listener is attached.
