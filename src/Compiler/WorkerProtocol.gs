package GSharp.Workers

import System
import System.Collections.Generic
import System.IO
import System.Security.Cryptography
import System.Text
import SystemObject = System.Object

/// The private, versioned transport shared by the SDK and compiler worker.
internal shared class WorkerProtocol {
    internal const Version int32 = 3
    internal const MaxFrameBytes int32 = 16 * 1024 * 1024
    internal const MaxRequests int32 = 16
    internal const MaxRetainedBytes int64 = 256 * 1024 * 1024
    internal const MaxWorkingSetBytes int64 = 1024 * 1024 * 1024
    internal const IdleMilliseconds int32 = 60000
    internal const Accepted uint8 = 1
    internal const Stdout uint8 = 2
    internal const Stderr uint8 = 3
    internal const Completed uint8 = 4
    internal const Rejected uint8 = 5

    // Two-second guard skips caching recently modified files so rapid same-length
    // overwrites on coarse filesystem clocks always re-hash (issue #5134).
    internal const SafeCacheAgeTicks int64 = 2L * TimeSpan.TicksPerSecond
    internal const MaxCachedDirectories int32 = 64
    private const MaxCachedFilesPerDirectory int32 = 2048

    private struct CachedFileHash {
        internal let Path string
        internal let Length int64
        internal let LastWriteTimeUtcTicks int64
        internal let CreationTimeUtcTicks int64
        internal let Hash string

        internal init(path string, length int64, lastWriteTimeUtcTicks int64, creationTimeUtcTicks int64, hash string) {
            Path = path
            Length = length
            LastWriteTimeUtcTicks = lastWriteTimeUtcTicks
            CreationTimeUtcTicks = creationTimeUtcTicks
            Hash = hash
        }
    }

    private let ToolIdentityCacheGate object = SystemObject()
    private let ToolIdentityCache Dictionary[string, Dictionary[string, CachedFileHash]] = Dictionary[
        string,
        Dictionary[string, CachedFileHash]
    ](StringComparer.Ordinal)

    internal prop CachedToolIdentityDirectoryCount int32 {
        get {
            lock ToolIdentityCacheGate {
                return ToolIdentityCache.Count
            }
        }
    }

    internal func CachedToolIdentityFileCount(directory string) int32 {
        let fullDirectory = Path.GetFullPath(directory)
        lock ToolIdentityCacheGate {
            return if ToolIdentityCache.TryGetValue(fullDirectory, out var entries) {
                entries.Count
            } else {
                0
            }
        }
    }

    internal func ClearToolIdentityCache() {
        lock ToolIdentityCacheGate {
            ToolIdentityCache.Clear()
        }
    }

    internal func ToolIdentity(toolPath string) string -> ToolIdentity(toolPath, out _)

    internal func ToolIdentity(toolPath string, out hashedFileCount int32) string {
        let directory = Path.GetDirectoryName(Path.GetFullPath(toolPath)) ?? "."
        let parts = StringBuilder(Path.GetFileName(toolPath))
        var cachedFiles Dictionary[string, CachedFileHash]? = nil
        lock ToolIdentityCacheGate {
            let _ = ToolIdentityCache.TryGetValue(directory, out cachedFiles)
        }
        let files = Directory.GetFiles(directory)
        Array.Sort(files, StringComparer.Ordinal)
        let nowTicks = DateTime.UtcNow.Ticks
        var hashed = 0
        var matchedCached = 0
        var cacheChanged = false
        let settled = List[CachedFileHash]()
        using let hash = SHA256.Create()
        for path in files {
            if !IsToolIdentityFile(path) {
                continue
            }
            let info = FileInfo(path)
            let length = info.Length
            let lastWriteTicks = info.LastWriteTimeUtc.Ticks
            let creationTicks = info.CreationTimeUtc.Ticks
            let isReparsePoint = (info.Attributes & FileAttributes.ReparsePoint) != 0
            let isSettled = !isReparsePoint && lastWriteTicks <= nowTicks && (nowTicks - lastWriteTicks) >=
            SafeCacheAgeTicks
            var fileHash string
            if isSettled && cachedFiles != nil && cachedFiles.TryGetValue(path, out var existing) &&
                existing.Length == length &&
                existing.LastWriteTimeUtcTicks == lastWriteTicks &&
                existing.CreationTimeUtcTicks == creationTicks {
                fileHash = existing.Hash
                matchedCached++
                settled.Add(existing)
            } else {
                fileHash = ComputeFileHash(path, hash)
                hashed++
                cacheChanged = true
                if isSettled {
                    // Re-stat after hashing so a concurrent write during hashing never poisons the cache.
                    let after = FileInfo(path)
                    if after.Length == length &&
                        after.LastWriteTimeUtc.Ticks == lastWriteTicks &&
                        after.CreationTimeUtc.Ticks == creationTicks &&
                        (after.Attributes & FileAttributes.ReparsePoint) == 0 {
                        settled.Add(CachedFileHash(path, length, lastWriteTicks, creationTicks, fileHash))
                    }
                }
            }
            parts.Append(Path.GetFileName(path))
            parts.Append(fileHash)
        }
        if cacheChanged || (cachedFiles != nil && matchedCached != cachedFiles.Count) {
            PublishDirectoryCache(directory, settled)
        }
        hashedFileCount = hashed
        return Convert.ToBase64String(hash.ComputeHash(Encoding.UTF8.GetBytes(parts.ToString())))
    }

    internal func ComputeToolIdentityUncached(toolPath string) string {
        let directory = Path.GetDirectoryName(Path.GetFullPath(toolPath)) ?? "."
        let parts = StringBuilder(Path.GetFileName(toolPath))
        let files = Directory.GetFiles(directory)
        Array.Sort(files, StringComparer.Ordinal)
        using let hash = SHA256.Create()
        for path in files {
            if !IsToolIdentityFile(path) {
                continue
            }
            parts.Append(Path.GetFileName(path))
            parts.Append(ComputeFileHash(path, hash))
        }
        return Convert.ToBase64String(hash.ComputeHash(Encoding.UTF8.GetBytes(parts.ToString())))
    }

    private func IsToolIdentityFile(path string) bool -> path.EndsWith(".dll", StringComparison.OrdinalIgnoreCase) ||
        path.EndsWith(".json", StringComparison.OrdinalIgnoreCase)

    private func ComputeFileHash(path string, hash SHA256) string {
        using let stream = File.OpenRead(path)
        return Convert.ToBase64String(hash.ComputeHash(stream))
    }

    private func PublishDirectoryCache(directory string, settled List[CachedFileHash]) {
        if settled.Count == 0 || settled.Count > MaxCachedFilesPerDirectory {
            lock ToolIdentityCacheGate {
                let _ = ToolIdentityCache.Remove(directory)
            }
            return
        }
        let nextCache = Dictionary[string, CachedFileHash](settled.Count, StringComparer.Ordinal)
        for entry in settled {
            nextCache[entry.Path] = entry
        }
        lock ToolIdentityCacheGate {
            if !ToolIdentityCache.ContainsKey(directory) && ToolIdentityCache.Count >= MaxCachedDirectories {
                ToolIdentityCache.Clear()
            }
            ToolIdentityCache[directory] = nextCache
        }
    }

    internal func ReadFrame(reader BinaryReader)[]uint8 {
        let length = reader.ReadInt32()
        if length < 0 || length > MaxFrameBytes {
            throw InvalidDataException("Worker frame exceeds the protocol limit.")
        }
        let bytes = reader.ReadBytes(length)
        if bytes.Length != length {
            throw EndOfStreamException("Worker frame ended early.")
        }
        return bytes
    }

    internal func WriteFrame(writer BinaryWriter, payload[]uint8) {
        if payload.Length > MaxFrameBytes {
            throw InvalidDataException("Worker frame exceeds the protocol limit.")
        }
        writer.Write(payload.Length)
        writer.Write(payload)
        writer.Flush()
    }

    internal func WriteRequest(
        writer BinaryWriter,
        identity string,
        directory string,
        arguments[]string,
        environment Dictionary[string, string],
        workerGrant int32,
        diagnosticFence string
    ) {
        using let stream = MemoryStream()
        using let payload = BinaryWriter(stream, Encoding.UTF8, leaveOpen: true)
        payload.Write(Version)
        payload.Write(identity)
        payload.Write(directory)
        payload.Write(workerGrant)
        payload.Write(diagnosticFence)
        payload.Write(arguments.Length)
        for argument in arguments {
            payload.Write(argument)
        }
        payload.Write(environment.Count)
        for entry in environment {
            payload.Write(entry.Key)
            payload.Write(entry.Value)
        }
        payload.Flush()
        WriteFrame(writer, stream.ToArray())
    }

    internal func ReadCount(reader BinaryReader) int32 {
        let count = reader.ReadInt32()
        if count < 0 || count > 65536 {
            throw InvalidDataException("Worker collection exceeds the protocol limit.")
        }
        return count
    }
}
