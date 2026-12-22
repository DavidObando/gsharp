// <copyright file="CompilerEventRecorder.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Tests

import GSharp.Core.CodeAnalysis.Compilation
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Diagnostics.Tracing
import System.Threading.Tasks

/// ADR-0238: records the `GSharp-Compiler` events of one measurement request in process.
/// Tests assert these counts instead of elapsed time. The events of other requests, and of
/// work outside any request, are ignored, so tests that run in parallel do not interfere.
sealed class CompilerEventRecorder : EventListener {
    private let counters ConcurrentDictionary[string, int64] = ConcurrentDictionary[string, int64](
        StringComparer.Ordinal
    )
    private let phaseStarts ConcurrentDictionary[string, int64] = ConcurrentDictionary[string, int64](
        StringComparer.Ordinal
    )
    private let useSiteReads ConcurrentDictionary[string, int64] = ConcurrentDictionary[string, int64](
        StringComparer.Ordinal
    )
    private var request string? = nil
    private var measurements CompilationMeasurements? = nil

    /// Starts a measurement request with a unique tool name and records its events.
    /// @param name A readable prefix for the request name.
    init(name string) {
        request = name + "-" + Guid.NewGuid().ToString("N")
        measurements = CompilationMeasurements.Start(request!!)
    }

    /// Gets the summed amount of a counter event.
    func Counter(name string) int64 -> if counters.TryGetValue(name, out var value) {
        value
    } else {
        0
    }

    /// Gets the number of times a phase started.
    func PhaseStarts(name string) int64 -> if phaseStarts.TryGetValue(name, out var value) {
        value
    } else {
        0
    }

    /// Gets the measurement request whose events this recorder receives.
    prop Measurements CompilationMeasurements -> measurements!!

    /// Gets the summed amount of every counter event, by name.
    prop Counters IReadOnlyDictionary[string, int64] -> Dictionary[string, int64](counters)

    /// Gets the number of reads of each CLR member's use-site attributes, by member key.
    prop UseSiteReads IReadOnlyDictionary[string, int64] -> Dictionary[string, int64](useSiteReads)

    /// Clears the recorded events, for example after a warm-up.
    func Reset() {
        counters.Clear()
        phaseStarts.Clear()
        useSiteReads.Clear()
    }

    override func Dispose() {
        measurements?.Dispose()
        base.Dispose()
    }

    protected override func OnEventSourceCreated(source EventSource) {
        if source.Name == "GSharp-Compiler" {
            EnableEvents(source, EventLevel.Verbose, cast[EventKeywords](-1))
        }
    }

    protected override func OnEventWritten(data EventWrittenEventArgs) {
        // The base constructor can deliver events before this instance is initialized.
        if request == nil ||
            data.Payload is not{} payload ||
            payload.Count < 2 ||
            !Equals(payload[payload.Count - 1], request) {
            return
        }
        let name = payload[0] as string ?? string.Empty
        switch data.EventId {
            case 1 {
                phaseStarts.AddOrUpdate(name, 1, (key string, value int64) -> value + 1)
            }
            case 3 {
                let amount = Convert.ToInt64(payload[1])
                counters.AddOrUpdate(name, amount, (key string, value int64) -> value + amount)
            }
            case 4 {
                useSiteReads.AddOrUpdate(name, 1, (key string, value int64) -> value + 1)
            }
            default { }
        }
    }

    shared {
        /// Records the counter events of one piece of work.
        /// @param name A readable prefix for the request name.
        /// @param work The work to measure.
        /// @returns The summed counters, by name.
        func Measure(name string, work Action) IReadOnlyDictionary[string, int64] {
            using let recorder = CompilerEventRecorder(name)
            RunWithinHangGuard(name, work)
            return recorder.Counters
        }

        /// Runs work of size N and 2N and lists the counters that grew faster than linearly.
        /// @param name A readable prefix for the request names.
        /// @param work The work, given its size.
        /// @param size The smaller size N.
        /// @param maxRatio The largest allowed growth from N to 2N; 2.5 is linear plus setup work.
        /// @returns One line for each counter that grew too fast, or a line when nothing was recorded.
        func GrowthViolations(name string, work Action[int32], size int32, maxRatio float64 = 2.5) List[string] {
            let small = Measure(name, () -> work(size))
            let large = Measure(name, () -> work(size * 2))
            if large.Count == 0 {
                return List[string]{"no compiler events were recorded"}
            }
            return SuperlinearCounters(small, large, maxRatio)
        }

        /// Runs work that must finish, and stops the test process if it hangs. The guard is minutes
        /// long, so it never measures performance: it only stops runaway (for example exponential) work.
        /// Compiler work cannot be cancelled, so the guard ends the process: runaway work must not
        /// continue beside later tests or use resources that the caller has released.
        /// @param description What the work does, for the failure message.
        /// @param work The work to run.
        func RunWithinHangGuard(description string, work Action) {
            let task = Task.Run(work)
            WaitWithinHangGuard(task, description)
            task.GetAwaiter().GetResult()
        }

        /// Waits for started work to finish, and stops the test process if it hangs, as
        /// (cref:RunWithinHangGuard) does. A faulted or cancelled task returns; observe its result after.
        /// @param task The started work.
        /// @param description What the work does, for the failure message.
        func WaitWithinHangGuard(task Task, description string) {
            if !object.ReferenceEquals(
                Task.WhenAny(task, Task.Delay(TimeSpan.FromMinutes(5))).GetAwaiter().GetResult(),
                task
            ) {
                Environment.FailFast("$description did not finish within the 5-minute hang guard.")
            }
        }

        /// Lists the counters that grew too fast from a run of size N to a run of size 2N.
        /// A counter may grow by `maxRatio` plus a small constant, which allows fixed setup work.
        /// @param small The counters of the run of size N.
        /// @param large The counters of the run of size 2N.
        /// @param maxRatio The largest allowed growth; 2.5 is linear plus setup work.
        /// @returns One line for each counter that grew too fast.
        func SuperlinearCounters(
            small IReadOnlyDictionary[string, int64],
            large IReadOnlyDictionary[string, int64],
            maxRatio float64 = 2.5
        ) List[string] {
            let violations = List[string]()
            for entry in large {
                let before = if small.TryGetValue(entry.Key, out var value) {
                    value
                } else {
                    0
                }
                if float64(entry.Value) > float64(before) * maxRatio + 64.0 {
                    violations.Add("${entry.Key}: $before -> ${entry.Value}")
                }
            }
            violations.Sort(StringComparer.Ordinal)
            return violations
        }
    }
}
