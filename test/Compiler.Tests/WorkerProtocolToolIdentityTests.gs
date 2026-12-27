package GSharp.Compiler.Tests

import GSharp.Workers
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Threading
import System.Threading.Tasks
import Xunit

@CollectionDefinition("WorkerProtocolToolIdentity", DisableParallelization = true)
open class WorkerProtocolToolIdentityCollection { }

@Collection("WorkerProtocolToolIdentity")
open class WorkerProtocolToolIdentityTests : IDisposable {
    private let root string = Path.Combine(
        AppContext.BaseDirectory,
        "TestArtifacts",
        "worker-tool-identity-" + Guid.NewGuid().ToString("N")
    )

    init() {
        Directory.CreateDirectory(root)
        WorkerProtocol.ClearToolIdentityCache()
    }

    func Dispose() {
        WorkerProtocol.ClearToolIdentityCache()
        try {
            if Directory.Exists(root) {
                Directory.Delete(root, recursive: true)
            }
        } catch (IOException) {
            /* The test result does not depend on deleting its temporary directory. */
        }
        GC.SuppressFinalize(this)
    }

    @Fact
    func ToolIdentity_CacheHitSkipsRehashingUnchangedFilesAndMatchesUncached() {
        let dir = CreateSettledToolDirectory("hit")
        let toolPath = Path.Combine(dir, "gsc.dll")
        let expected = WorkerProtocol.ComputeToolIdentityUncached(toolPath)
        let settledNow = SettledClockTicks()

        let first = WorkerProtocol.ToolIdentity(toolPath, out var firstHashed, settledNow)
        Assert.Equal(expected, first)
        Assert.Equal(3, firstHashed)
        Assert.Equal(3, WorkerProtocol.CachedToolIdentityFileCount(dir))

        let second = WorkerProtocol.ToolIdentity(toolPath, out var secondHashed, settledNow)
        Assert.Equal(expected, second)
        Assert.Equal(0, secondHashed)
        Assert.Equal(3, WorkerProtocol.CachedToolIdentityFileCount(dir))
    }

    @Fact
    func ToolIdentity_ModifyingOneFileRehashesOnlyThatFileAndMatchesUncached() {
        let dir = CreateSettledToolDirectory("modify")
        let toolPath = Path.Combine(dir, "gsc.dll")
        let targetFile = Path.Combine(dir, "helper.dll")
        let settledNow = SettledClockTicks()

        let initial = WorkerProtocol.ToolIdentity(toolPath, out var initialHashed, settledNow)
        Assert.Equal(3, initialHashed)

        // Modify one file and backdate mtime; kernel ctime advances and invalidates only this entry.
        File.WriteAllText(targetFile, "helper-payload-v2-longer")
        File.SetLastWriteTimeUtc(targetFile, DateTime.UtcNow.AddSeconds(-10.0))
        let afterModifyNow = SettledClockTicks()

        let updated = WorkerProtocol.ToolIdentity(toolPath, out var updatedHashed, afterModifyNow)
        let expected = WorkerProtocol.ComputeToolIdentityUncached(toolPath)
        Assert.Equal(expected, updated)
        Assert.NotEqual(initial, updated)
        Assert.Equal(1, updatedHashed)

        // A subsequent call hits all three files with zero re-hashing.
        let cached = WorkerProtocol.ToolIdentity(toolPath, out var cachedHashed, afterModifyNow)
        Assert.Equal(expected, cached)
        Assert.Equal(0, cachedHashed)
    }

    @Fact
    func ToolIdentity_AddingAndDeletingFilesUpdatesIdentityAndPrunesCache() {
        let dir = CreateSettledToolDirectory("add-delete")
        let toolPath = Path.Combine(dir, "gsc.dll")
        let settledNow = SettledClockTicks()

        let initial = WorkerProtocol.ToolIdentity(toolPath, out var initialHashed, settledNow)
        Assert.Equal(3, initialHashed)
        Assert.Equal(3, WorkerProtocol.CachedToolIdentityFileCount(dir))

        // Add one new .json file: only the new file is hashed.
        let added = Path.Combine(dir, "extra.json")
        File.WriteAllText(added, "{\"added\":true}")
        File.SetLastWriteTimeUtc(added, DateTime.UtcNow.AddSeconds(-10.0))
        let afterAddNow = SettledClockTicks()

        let afterAdd = WorkerProtocol.ToolIdentity(toolPath, out var addHashed, afterAddNow)
        Assert.Equal(WorkerProtocol.ComputeToolIdentityUncached(toolPath), afterAdd)
        Assert.NotEqual(initial, afterAdd)
        Assert.Equal(1, addHashed)
        Assert.Equal(4, WorkerProtocol.CachedToolIdentityFileCount(dir))

        // Non-.dll/.json files do not affect identity or cache count.
        File.WriteAllText(Path.Combine(dir, "notes.txt"), "ignored")
        let afterIgnored = WorkerProtocol.ToolIdentity(toolPath, out var ignoredHashed, afterAddNow)
        Assert.Equal(afterAdd, afterIgnored)
        Assert.Equal(0, ignoredHashed)
        Assert.Equal(4, WorkerProtocol.CachedToolIdentityFileCount(dir))

        // Delete the added file: zero files re-hashed and stale cache entry is pruned.
        File.Delete(added)
        let afterDelete = WorkerProtocol.ToolIdentity(toolPath, out var deleteHashed, afterAddNow)
        Assert.Equal(initial, afterDelete)
        Assert.Equal(WorkerProtocol.ComputeToolIdentityUncached(toolPath), afterDelete)
        Assert.Equal(0, deleteHashed)
        Assert.Equal(3, WorkerProtocol.CachedToolIdentityFileCount(dir))
    }

    @Fact
    func ToolIdentity_RapidSameLengthOverwriteWithinRacilyCleanWindowDetectsChange() {
        let dir = Path.Combine(root, "rapid-overwrite")
        Directory.CreateDirectory(dir)
        let toolPath = Path.Combine(dir, "gsc.dll")
        let marker = Path.Combine(dir, "marker.json")
        File.WriteAllText(toolPath, "gsc-binary")
        File.SetLastWriteTimeUtc(toolPath, DateTime.UtcNow.AddSeconds(-10.0))

        // Freshly written file with identical mtime and equal length after overwrite.
        let freshTimestamp = DateTime.UtcNow
        File.WriteAllText(marker, "{\"v\":1}")
        File.SetLastWriteTimeUtc(marker, freshTimestamp)

        let first = WorkerProtocol.ToolIdentity(toolPath, out var firstHashed)
        Assert.Equal(2, firstHashed)
        Assert.Equal(WorkerProtocol.ComputeToolIdentityUncached(toolPath), first)
        // Fresh files stay uncached until both mtime and kernel ctime/ChangeTime settle.
        Assert.Equal(0, WorkerProtocol.CachedToolIdentityFileCount(dir))

        // Overwrite with identical byte length and identical timestamp (simulating coarse FS tick).
        File.WriteAllText(marker, "{\"v\":2}")
        File.SetLastWriteTimeUtc(marker, freshTimestamp)

        let second = WorkerProtocol.ToolIdentity(toolPath, out var secondHashed)
        Assert.Equal(2, secondHashed)
        Assert.Equal(WorkerProtocol.ComputeToolIdentityUncached(toolPath), second)
        Assert.NotEqual(first, second)
    }

    @Fact
    func ToolIdentity_EqualLengthOverwriteRestoringOldTimestampInvalidatesWarmCache() {
        let dir = Path.Combine(root, "restored-old-mtime")
        Directory.CreateDirectory(dir)
        let toolPath = Path.Combine(dir, "gsc.dll")
        let marker = Path.Combine(dir, "marker.json")
        let oldTimestamp = DateTime.UtcNow.AddSeconds(-10.0)
        File.WriteAllText(toolPath, "gsc-binary")
        File.WriteAllText(marker, "{\"v\":1}")
        File.SetCreationTimeUtc(toolPath, oldTimestamp)
        File.SetLastWriteTimeUtc(toolPath, oldTimestamp)
        File.SetCreationTimeUtc(marker, oldTimestamp)
        File.SetLastWriteTimeUtc(marker, oldTimestamp)

        // Wait past the two-second racily-clean guard so kernel ctime/ChangeTime settles.
        Thread.Sleep(2200)

        let first = WorkerProtocol.ToolIdentity(toolPath, out var firstHashed)
        Assert.Equal(2, firstHashed)
        Assert.Equal(WorkerProtocol.ComputeToolIdentityUncached(toolPath), first)

        let warm = WorkerProtocol.ToolIdentity(toolPath, out var warmHashed)
        Assert.Equal(first, warm)
        Assert.Equal(0, warmHashed)

        // Equal-length in-place overwrite that restores the old creation and modification timestamps.
        File.WriteAllText(marker, "{\"v\":2}")
        File.SetCreationTimeUtc(marker, oldTimestamp)
        File.SetLastWriteTimeUtc(marker, oldTimestamp)

        let updated = WorkerProtocol.ToolIdentity(toolPath, out var updatedHashed)
        let expected = WorkerProtocol.ComputeToolIdentityUncached(toolPath)
        Assert.Equal(1, updatedHashed)
        Assert.Equal(expected, updated)
        Assert.NotEqual(first, updated)
    }

    @Fact
    func ToolIdentity_CacheIsBoundedAcrossManyDirectories() {
        let limit = WorkerProtocol.MaxCachedDirectories
        for var i = 0; i < limit + 10; i++ {
            let dir = CreateSettledToolDirectory("bounded-$i")
            let toolPath = Path.Combine(dir, "gsc.dll")
            let _ = WorkerProtocol.ToolIdentity(toolPath, out _, SettledClockTicks())
            Assert.True(WorkerProtocol.CachedToolIdentityDirectoryCount <= limit)
        }
        Assert.True(WorkerProtocol.CachedToolIdentityDirectoryCount > 0)
        Assert.True(WorkerProtocol.CachedToolIdentityDirectoryCount <= limit)
    }

    @Fact
    async func ToolIdentity_ConcurrentCallsReturnDeterministicIdentity() {
        let dir = CreateSettledToolDirectory("concurrent")
        let toolPath = Path.Combine(dir, "gsc.dll")
        let expected = WorkerProtocol.ComputeToolIdentityUncached(toolPath)
        let results = ConcurrentBag[string]()

        let tasks = Enumerable
            .Range(0, 8)
            .Select(
                (_ int32) -> Task.Run(
                    () -> {
                        for var i = 0; i < 20; i++ {
                            results.Add(WorkerProtocol.ToolIdentity(toolPath))
                        }
                    }
                )
            )
            .ToArray()
        await Task.WhenAll(tasks)

        Assert.Equal(160, results.Count)
        Assert.All(results, (value string) -> Assert.Equal(expected, value))
    }

    private func CreateSettledToolDirectory(name string) string {
        let dir = Path.Combine(root, name)
        Directory.CreateDirectory(dir)
        let settledTime = DateTime.UtcNow.AddSeconds(-10.0)
        let files = [](Name string, Content string){
            ("gsc.dll", "compiler-binary-v1"),
            ("helper.dll", "helper-payload-v1"),
            ("gsc.runtimeconfig.json", "{\"runtimeOptions\":{}}")
        }
        for file in files {
            let path = Path.Combine(dir, file.Name)
            File.WriteAllText(path, file.Content)
            File.SetLastWriteTimeUtc(path, settledTime)
        }
        return dir
    }

    private func SettledClockTicks() int64 -> DateTime.UtcNow.Ticks +
        WorkerProtocol.SafeCacheAgeTicks +
        TimeSpan.TicksPerSecond
}
