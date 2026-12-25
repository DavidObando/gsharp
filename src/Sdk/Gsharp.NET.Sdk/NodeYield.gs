package Gsharp.NET.Sdk.Tools

import Microsoft.Build.Framework
import System

/// NodeYield lets the MSBuild node of a task build other projects until it is disposed.
/// MSBuild can change the current directory and the environment meanwhile, so the task reads both before.
internal class NodeYield : IDisposable {
    private let engine IBuildEngine3?
    private let cores WorkerCoreLease

    init(engine IBuildEngine?, cores WorkerCoreLease) {
        this.engine = engine as IBuildEngine3
        this.cores = cores
        this.engine?.Yield()
    }

    /// Returns the cores first, because MSBuild releases every core of a task that takes its node back.
    /// Then waits until the node is free, so the caller must not hold a lock that another task can wait for.
    func Dispose() {
        cores.Dispose()
        engine?.Reacquire()
    }
}
