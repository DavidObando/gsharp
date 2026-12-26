package GSharp.Sdk.Tests

import GSharp.Compiler
import Gsharp.NET.Sdk.Tools
import Microsoft.Build.Framework
import System
import System.Collections.Concurrent
import System.IO
import System.Linq
import System.Reflection
import System.Threading
import System.Threading.Tasks
import TaskItem = Microsoft.Build.Utilities.TaskItem
import Xunit

/// Runs apart from the parallel classes, because the tests change the environment and the current directory of the process.
@CollectionDefinition("Process state", DisableParallelization = true)
open class ProcessStateCollection { }

/// Runs the tool tasks of one MSBuild node, which one task at a time can hold, with one worker.
@Collection("Process state")
open class WorkerNodeYieldTests : IDisposable {
    open class NodeEngine : Issue5041CoreLeaseTests.RecordingEngine {
        var Node SemaphoreSlim = SemaphoreSlim(1)
        var Messages ConcurrentQueue[string] = ConcurrentQueue[string]()
        let Alerts ConcurrentQueue[string] = ConcurrentQueue[string]()
        var Client WorkerProcessClient?
        var AfterYield Action?
        var AfterAccept Action?

        protected override func Invoke(method MethodInfo?, args []?object?) object? {
            if method?.Name == "GetRegisteredTaskObject" {
                return Client
            }
            if method?.Name == "LogMessageEvent" {
                let logged = args!![0] as BuildMessageEventArgs
                let message = logged?.Message ?? ""
                Messages.Enqueue(message)
                if logged?.Importance == MessageImportance.High {
                    Alerts.Enqueue(message)
                }
                if message.Contains("accepted request") {
                    AfterAccept?.Invoke()
                }
            }
            if method?.Name == "Reacquire" {
                Node.Wait()
            }
            let result = base.Invoke(method, args)
            if method?.Name == "Yield" {
                Node.Release()
                AfterYield?.Invoke()
            }
            return result
        }
    }

    private let directory string = Path.Combine(AppContext.BaseDirectory, "node-yield-" + Guid.NewGuid().ToString("N"))
    private let startDirectory string = Environment.CurrentDirectory
    private let startHost string? = Environment.GetEnvironmentVariable("DOTNET_HOST_PATH")
    private let startTemporary string? = Environment.GetEnvironmentVariable("TMPDIR")
    private let startHooks string? = Environment.GetEnvironmentVariable("DOTNET_STARTUP_HOOKS")
    private let client WorkerProcessClient = WorkerProcessClient()
    private let node SemaphoreSlim = SemaphoreSlim(1)
    private let messages ConcurrentQueue[string] = ConcurrentQueue[string]()

    init() {
        Directory.CreateDirectory(directory)
        File.WriteAllText(Path.Combine(directory, "input.gs"), "open class Sample { }")
    }

    func Dispose() {
        RestoreProcess(startDirectory)
        client.Dispose()
        Directory.Delete(directory, recursive: true)
        GC.SuppressFinalize(this)
    }

    @Fact
    func TwoCompilesOfOneNodeDoNotWaitForEachOther() {
        let compiles = []Task{
            Task.Run(() -> Assert.True(Run(CreateTask("one")))),
            Task.Run(() -> Assert.True(Run(CreateTask("two"))))
        }
        let ended = Task.WaitAll(compiles, 60000)
        if !ended {
            node.Release()
            Task.WaitAll(compiles, 60000)
        }
        Assert.True(ended, "A compile holds the node and waits for the worker of the other one.")
    }

    /// The second compile runs from start to end while the worker still has the request of the first one.
    @Fact
    func ACompileThatFindsTheWorkerBusyUsesTheStandaloneTool() {
        let first = CreateTask("one")
        let waiting = CreateTask("two")
        var second Task[bool]? = nil
        var ended = false
        cast[NodeEngine](first.BuildEngine).AfterAccept = () -> {
            let compile = Task.Run(() -> Run(waiting))
            second = compile
            ended = compile.Wait(30000)
        }
        Assert.True(Run(first), string.Join('\n', messages))
        Assert.True(second!!.Result, string.Join('\n', messages))
        Assert.True(ended, "The second compile waits for the worker of the first one.")
        Assert.Single(messages.Where((line string) -> line.Contains("worker busy or stopping")))
        Assert.Empty(cast[NodeEngine](waiting.BuildEngine).Alerts)
        // Another thread, because the thread of the first compile could enter a gate that it did not leave.
        Assert.True(Task.Run(() -> Run(CreateTask("three"))).Result, string.Join('\n', messages))
        Assert.Equal(2, messages.Count((line string) -> line.Contains("accepted request")))
    }

    /// MSBuild changes the environment and the current directory when it builds another project on the node.
    @Theory
    @InlineData(true, true)
    @InlineData(true, false)
    @InlineData(false, true)
    @InlineData(false, false)
    func AnotherProjectOfTheNodeDoesNotChangeTheTool(compiles bool, shared bool) {
        let other = Path.Combine(directory, "other")
        Directory.CreateDirectory(other)
        for name in[]string{"one", "two"} {
            RestoreProcess(directory)
            let task = CreateTool(compiles, name, shared, ".")
            cast[NodeEngine](task.BuildEngine).AfterYield = () -> {
                Environment.CurrentDirectory = other
                Environment.SetEnvironmentVariable("DOTNET_HOST_PATH", Path.Combine(other, "no-such-host"))
                Environment.SetEnvironmentVariable("TMPDIR", Path.Combine(other, "no-such-folder"))
                // A .NET program that starts with this value ends at once, because the file does not exist.
                Environment.SetEnvironmentVariable("DOTNET_STARTUP_HOOKS", Path.Combine(other, "no-such-hook.dll"))
            }
            Assert.True(Run(task), string.Join('\n', messages))
        }
        let workers = messages.Where((line string) -> line.Contains("accepted request")).Distinct().Count()
        Assert.True(
            workers == (if shared { 1 } else { 0 }),
            "The worker starts again only for another environment of its own project."
        )
    }

    @Theory
    @InlineData(true, true)
    @InlineData(true, false)
    @InlineData(false, true)
    @InlineData(false, false)
    func AnEmptyBasePathIsTheCurrentDirectory(compiles bool, shared bool) {
        Environment.CurrentDirectory = directory
        Assert.True(Run(CreateTool(compiles, "one", shared, "")), string.Join('\n', messages))
    }

    /// The standalone tool that follows a failed worker still runs with the granted cores, in the same yield.
    @Fact
    func AFallbackKeepsTheCoresAndTheYieldOfTheTask() {
        let task = CreateTask("one")
        task.GsharpCompilerFullPath = Path.Combine(directory, "missing.dll")
        File.WriteAllText(task.GsharpCompilerFullPath, "not a program")
        Assert.False(Run(task))
        Assert.Contains(messages, (line string) -> line.Contains("using standalone"))
        Assert.Equal(
            []string{"RequestCores", "Yield", "ReleaseCores", "Reacquire"},
            cast[NodeEngine](task.BuildEngine).Order
        )
    }

    private func RestoreProcess(currentDirectory string) {
        Environment.CurrentDirectory = currentDirectory
        Environment.SetEnvironmentVariable("DOTNET_HOST_PATH", startHost)
        Environment.SetEnvironmentVariable("TMPDIR", startTemporary)
        Environment.SetEnvironmentVariable("DOTNET_STARTUP_HOOKS", startHooks)
    }

    /// Holds the node as MSBuild does for a running task.
    private func Run(task ITask) bool {
        node.Wait()
        try {
            return task.Execute()
        } finally {
            node.Release()
        }
    }

    private func CreateEngine() IBuildEngine {
        let engine = DispatchProxy.Create[IBuildEngine9, NodeEngine]()
        let recording = cast[NodeEngine](engine)
        recording.Node = node
        recording.Messages = messages
        recording.Client = client
        return engine
    }

    private func CreateTool(compiles bool, name string, shared bool, basePath string) ITask {
        if compiles {
            return CreateTask(name, shared, basePath)
        }
        return CreateGenerator(name, shared, basePath)
    }

    private func CreateGenerator(name string, shared bool, basePath string) GsgenTask -> GsgenTask{
        BuildEngine: CreateEngine(),
        GsgenToolFullPath: Issue5041CoreLeaseTests.GeneratorPath(),
        Compile: []ITaskItem{TaskItem("input.gs")},
        BasePath: basePath,
        OutputDir: Path.Combine(directory, name),
        ManifestPath: Path.Combine(directory, name + ".manifest"),
        ResponseFilePath: Path.Combine(directory, name + ".rsp"),
        UseSharedCompilation: shared
    }

    private func CreateTask(name string, shared bool = true, basePath string? = nil) BuildTask {
        return BuildTask{
            BuildEngine: CreateEngine(),
            GsharpCompilerFullPath: typeof(Program).Assembly.Location,
            BasePath: basePath ?? directory,
            OutputPath: directory,
            OutputName: name,
            OutputType: "Library",
            TempOutputPath: directory,
            TargetFramework: "net10.0",
            ResponseFilePath: Path.Combine(directory, name + ".rsp"),
            Compile: []ITaskItem{TaskItem("input.gs")},
            References: []ITaskItem{TaskItem(typeof(object).Assembly.Location)},
            UseSharedCompilation: shared,
            MaxWorkers: 8,
            WorkerMemoryBudgetMiB: 1024
        }
    }
}
