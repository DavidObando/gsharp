// <copyright file="CompilerEventSource.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Compilation

import System
import System.Diagnostics.Tracing
import System.Runtime.CompilerServices

/// ADR-0238: the compiler's `GSharp-Compiler` event source. Callers guard every write with
/// (cref:EventSource.IsEnabled), so a process without a listener pays one field read per site.
/// `request` is the tool name of the active (cref:CompilationMeasurements) request, or empty.
@EventSource(Name = "GSharp-Compiler")
internal sealed class CompilerEventSource : EventSource {
    private init() { }

    @Event(1, Level = EventLevel.Informational)
    func PhaseStart(name string, request string) {
        WriteEvent(1, name, request)
    }

    @Event(2, Level = EventLevel.Informational)
    func PhaseStop(name string, request string) {
        WriteEvent(2, name, request)
    }

    @Event(3, Level = EventLevel.Verbose)
    func Counter(name string, amount int64, request string) {
        WriteEvent(3, name, amount, request)
    }

    @Event(4, Level = EventLevel.Verbose)
    func UseSiteAttributeRead(member string, request string) {
        WriteEvent(4, member, request)
    }

    /// Writes a counter event for a hot site that does not feed request measurements.
    @NonEvent
    @MethodImpl(MethodImplOptions.AggressiveInlining)
    func Count(name string, amount int64 = 1) {
        if IsEnabled() {
            Counter(name, amount, CompilationMeasurements.CurrentTool)
        }
    }

    shared {
        let Log CompilerEventSource = CompilerEventSource()
    }
}
