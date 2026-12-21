package GSharp.Workers

import System
import System.Collections.Generic
import System.IO
import System.Runtime.InteropServices
import System.Security.Cryptography
import System.Text
import SystemObject = System.Object

/// The private, versioned transport shared by the SDK and compiler worker.
internal shared class WorkerProtocol {
    internal const Version int32 = 3
    internal const MaxFrameBytes int32 = 16 * 1024 * 1024
    internal const MaxRequests int32 = 64
    internal const MaxRetainedBytes int64 = 256 * 1024 * 1024
    internal const MaxWorkingSetBytes int64 = 1024 * 1024 * 1024
    internal const IdleMilliseconds int32 = 60000
    internal const Accepted uint8 = 1
    internal const Stdout uint8 = 2
    internal const Stderr uint8 = 3
    internal const Completed uint8 = 4
    internal const Rejected uint8 = 5

    // Two-second guard applies to both mtime and kernel ctime/ChangeTime so rapid
    // overwrites on coarse filesystem clocks always re-hash (issue #5134).
    internal const SafeCacheAgeTicks int64 = 2L * TimeSpan.TicksPerSecond
    internal const MaxCachedDirectories int32 = 64
    private const MaxCachedFilesPerDirectory int32 = 2048
    private const UnixEpochTicks int64 = 621355968000000000L
    private const MaxUnixSeconds int64 = 253402300799L
    private const MinUnixSeconds int64 = -62135596800L

    private struct FileIdentityStamp {
        internal let Length int64
        internal let LastWriteTimeUtcTicks int64
        internal let CreationTimeUtcTicks int64
        internal let ChangeTimeUtcTicks int64
        internal let ChangeTimeSubTickNanos int32
        internal let DeviceId uint64
        internal let FileId uint64

        internal init(
            length int64,
            lastWriteTimeUtcTicks int64,
            creationTimeUtcTicks int64,
            changeTimeUtcTicks int64,
            changeTimeSubTickNanos int32,
            deviceId uint64,
            fileId uint64
        ) {
            Length = length
            LastWriteTimeUtcTicks = lastWriteTimeUtcTicks
            CreationTimeUtcTicks = creationTimeUtcTicks
            ChangeTimeUtcTicks = changeTimeUtcTicks
            ChangeTimeSubTickNanos = changeTimeSubTickNanos
            DeviceId = deviceId
            FileId = fileId
        }

        internal func Matches(other FileIdentityStamp) bool -> Length == other.Length &&
            LastWriteTimeUtcTicks == other.LastWriteTimeUtcTicks &&
            CreationTimeUtcTicks == other.CreationTimeUtcTicks &&
            ChangeTimeUtcTicks == other.ChangeTimeUtcTicks &&
            ChangeTimeSubTickNanos == other.ChangeTimeSubTickNanos &&
            DeviceId == other.DeviceId &&
            FileId == other.FileId
    }

    private struct CachedFileHash {
        internal let Path string
        internal let Stamp FileIdentityStamp
        internal let Hash string

        internal init(path string, stamp FileIdentityStamp, hash string) {
            Path = path
            Stamp = stamp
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

    internal func ToolIdentity(toolPath string) string -> ToolIdentity(toolPath, out _, DateTime.UtcNow.Ticks)

    internal func ToolIdentity(toolPath string, out hashedFileCount int32) string -> ToolIdentity(
        toolPath,
        out hashedFileCount,
        DateTime.UtcNow.Ticks
    )

    internal func ToolIdentity(toolPath string, out hashedFileCount int32, nowUtcTicks int64) string {
        let directory = Path.GetDirectoryName(Path.GetFullPath(toolPath)) ?? "."
        let parts = StringBuilder(Path.GetFileName(toolPath))
        var cachedFiles Dictionary[string, CachedFileHash]? = nil
        lock ToolIdentityCacheGate {
            let _ = ToolIdentityCache.TryGetValue(directory, out cachedFiles)
        }
        let files = Directory.GetFiles(directory)
        Array.Sort(files, StringComparer.Ordinal)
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
            let hasStamp = TryReadKernelFileStamp(path, info, out var stamp)
            let isSettled = hasStamp && IsSettledStamp(stamp, nowUtcTicks)
            var fileHash string
            if isSettled &&
                cachedFiles != nil &&
                cachedFiles.TryGetValue(path, out var existing) &&
                existing.Stamp.Matches(stamp) {
                fileHash = existing.Hash
                matchedCached++
                settled.Add(existing)
            } else {
                fileHash = ComputeFileHash(path, hash)
                hashed++
                cacheChanged = true
                if isSettled {
                    // Re-stat after hashing so a concurrent write during hashing never poisons the cache.
                    let afterInfo = FileInfo(path)
                    if TryReadKernelFileStamp(path, afterInfo, out var afterStamp) && afterStamp.Matches(stamp) {
                        settled.Add(CachedFileHash(path, stamp, fileHash))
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

    private func IsSettledStamp(stamp FileIdentityStamp, nowUtcTicks int64) bool -> stamp.LastWriteTimeUtcTicks <=
    nowUtcTicks &&
        (nowUtcTicks - stamp.LastWriteTimeUtcTicks) >= SafeCacheAgeTicks &&
        stamp.ChangeTimeUtcTicks <= nowUtcTicks &&
        (nowUtcTicks - stamp.ChangeTimeUtcTicks) >= SafeCacheAgeTicks

    private func TryReadKernelFileStamp(path string, info FileInfo, out stamp FileIdentityStamp) bool {
        stamp = default(FileIdentityStamp)
        if !BitConverter.IsLittleEndian || (info.Attributes & FileAttributes.ReparsePoint) != 0 {
            return false
        }
        try {
            if RuntimeInformation.IsOSPlatform(OSPlatform.OSX) {
                return TryReadMacOsStamp(path, info, out stamp)
            }
            if RuntimeInformation.IsOSPlatform(OSPlatform.Linux) {
                return TryReadLinuxStamp(path, info, out stamp)
            }
            if RuntimeInformation.IsOSPlatform(OSPlatform.Windows) {
                return TryReadWindowsStamp(path, info, out stamp)
            }
        } catch (DllNotFoundException) {
            return false
        } catch (EntryPointNotFoundException) {
            return false
        }
        return false
    }

    // Darwin 64-bit struct stat (144 bytes on arm64 via lstat and on x64 via lstat$INODE64):
    // st_dev@0(u32), st_mode@4(u16), st_ino@8(u64), st_mtimespec@48(i64,i64),
    // st_ctimespec@64(i64,i64), st_size@96(i64).
    private func TryReadMacOsStamp(path string, info FileInfo, out stamp FileIdentityStamp) bool {
        stamp = default(FileIdentityStamp)
        let arch = RuntimeInformation.ProcessArchitecture
        if arch != Architecture.Arm64 && arch != Architecture.X64 {
            return false
        }
        let pathBytes = EncodeNullTerminatedUtf8(path)
        let buf = [144]uint8
        var rc = -1
        let pinnedPath = GCHandle.Alloc(pathBytes, GCHandleType.Pinned)
        let pinnedBuf = GCHandle.Alloc(buf, GCHandleType.Pinned)
        try {
            rc = if arch == Architecture.Arm64 {
                LstatMacArm64(pinnedPath.AddrOfPinnedObject(), pinnedBuf.AddrOfPinnedObject())
            } else {
                LstatMacX64(pinnedPath.AddrOfPinnedObject(), pinnedBuf.AddrOfPinnedObject())
            }
        } finally {
            pinnedBuf.Free()
            pinnedPath.Free()
        }
        if rc != 0 {
            return false
        }
        let mode = BitConverter.ToUInt16(buf, 4)
        if (mode & uint16(0xF000)) != uint16(0x8000) {
            return false
        }
        let dev = uint64(BitConverter.ToUInt32(buf, 0))
        let ino = BitConverter.ToUInt64(buf, 8)
        let mtimeSec = BitConverter.ToInt64(buf, 48)
        let mtimeNsec = BitConverter.ToInt64(buf, 56)
        let ctimeSec = BitConverter.ToInt64(buf, 64)
        let ctimeNsec = BitConverter.ToInt64(buf, 72)
        let size = BitConverter.ToInt64(buf, 96)
        if !TryUnixTimestampToUtcTicks(mtimeSec, mtimeNsec, out var mtimeTicks, out _) ||
            !TryUnixTimestampToUtcTicks(ctimeSec, ctimeNsec, out var ctimeTicks, out var ctimeSubTickNanos) {
            return false
        }
        // Fail closed if the native stat layout disagrees with FileInfo.
        if size != info.Length || mtimeTicks != info.LastWriteTimeUtc.Ticks {
            return false
        }
        stamp = FileIdentityStamp(size, mtimeTicks, info.CreationTimeUtc.Ticks, ctimeTicks, ctimeSubTickNanos, dev, ino)
        return true
    }

    // Linux uapi struct statx (256 bytes, architecture-independent):
    // stx_mask@0(u32), stx_mode@28(u16), stx_ino@32(u64), stx_size@40(u64),
    // stx_ctime@96(i64,u32), stx_mtime@112(i64,u32), stx_dev_major@136(u32), stx_dev_minor@140(u32).
    private func TryReadLinuxStamp(path string, info FileInfo, out stamp FileIdentityStamp) bool {
        stamp = default(FileIdentityStamp)
        let pathBytes = EncodeNullTerminatedUtf8(path)
        let buf = [256]uint8
        var rc = -1
        let pinnedPath = GCHandle.Alloc(pathBytes, GCHandleType.Pinned)
        let pinnedBuf = GCHandle.Alloc(buf, GCHandleType.Pinned)
        try {
            // AT_FDCWD = -100, AT_SYMLINK_NOFOLLOW = 0x100, STATX_BASIC_STATS = 0x07FF.
            rc = StatxLinux(
                -100,
                pinnedPath.AddrOfPinnedObject(),
                0x100,
                uint32(0x07FF),
                pinnedBuf.AddrOfPinnedObject()
            )
        } finally {
            pinnedBuf.Free()
            pinnedPath.Free()
        }
        if rc != 0 {
            return false
        }
        const requiredMask uint32 = uint32(0x0001) | uint32(0x0040) | uint32(0x0080) | uint32(0x0100) | uint32(0x0200)
        let mask = BitConverter.ToUInt32(buf, 0)
        if (mask & requiredMask) != requiredMask {
            return false
        }
        let mode = BitConverter.ToUInt16(buf, 28)
        if (mode & uint16(0xF000)) != uint16(0x8000) {
            return false
        }
        let ino = BitConverter.ToUInt64(buf, 32)
        let rawSize = BitConverter.ToUInt64(buf, 40)
        if rawSize > uint64(int64.MaxValue) {
            return false
        }
        let size = int64(rawSize)
        let ctimeSec = BitConverter.ToInt64(buf, 96)
        let ctimeNsec = int64(BitConverter.ToUInt32(buf, 104))
        let mtimeSec = BitConverter.ToInt64(buf, 112)
        let mtimeNsec = int64(BitConverter.ToUInt32(buf, 120))
        let dev = (uint64(BitConverter.ToUInt32(buf, 136)) << 32) | uint64(BitConverter.ToUInt32(buf, 140))
        if !TryUnixTimestampToUtcTicks(mtimeSec, mtimeNsec, out var mtimeTicks, out _) ||
            !TryUnixTimestampToUtcTicks(ctimeSec, ctimeNsec, out var ctimeTicks, out var ctimeSubTickNanos) {
            return false
        }
        if size != info.Length || mtimeTicks != info.LastWriteTimeUtc.Ticks {
            return false
        }
        stamp = FileIdentityStamp(size, mtimeTicks, info.CreationTimeUtc.Ticks, ctimeTicks, ctimeSubTickNanos, dev, ino)
        return true
    }

    // Windows FILE_BASIC_INFO (40 bytes) + BY_HANDLE_FILE_INFORMATION (52 bytes).
    // NTFS synchronously advances ChangeTime on data writes and SetLastWriteTimeUtc;
    // filesystems without ChangeTime (e.g. FAT32) report 0 and fail closed to rehash.
    private func TryReadWindowsStamp(path string, info FileInfo, out stamp FileIdentityStamp) bool {
        stamp = default(FileIdentityStamp)
        // FILE_READ_ATTRIBUTES (0x80), FILE_SHARE_READ|WRITE|DELETE (0x7),
        // OPEN_EXISTING (3), FILE_FLAG_OPEN_REPARSE_POINT (0x00200000).
        let handle = CreateFileW(
            path,
            uint32(0x0080),
            uint32(0x00000007),
            IntPtr.Zero,
            uint32(3),
            uint32(0x00200000),
            IntPtr.Zero
        )
        if handle == IntPtr.Zero || handle == IntPtr(-1) {
            return false
        }
        try {
            let basicBuf = [40]uint8
            let byHandleBuf = [52]uint8
            var okBasic = 0
            var okByHandle = 0
            let pinnedBasic = GCHandle.Alloc(basicBuf, GCHandleType.Pinned)
            let pinnedByHandle = GCHandle.Alloc(byHandleBuf, GCHandleType.Pinned)
            try {
                okBasic = GetFileInformationByHandleEx(handle, 0, pinnedBasic.AddrOfPinnedObject(), uint32(40))
                if okBasic != 0 {
                    okByHandle = GetFileInformationByHandle(handle, pinnedByHandle.AddrOfPinnedObject())
                }
            } finally {
                pinnedByHandle.Free()
                pinnedBasic.Free()
            }
            if okBasic == 0 || okByHandle == 0 {
                return false
            }
            let lastWriteFileTime = BitConverter.ToInt64(basicBuf, 16)
            let changeFileTime = BitConverter.ToInt64(basicBuf, 24)
            let attrs = BitConverter.ToUInt32(basicBuf, 32)
            // Reject reparse points (0x400) and directories (0x10), and fail closed when ChangeTime is absent.
            if (attrs & uint32(0x0410)) != uint32(0) || lastWriteFileTime <= 0L || changeFileTime <= 0L {
                return false
            }
            let volumeSerial = uint64(BitConverter.ToUInt32(byHandleBuf, 28))
            let rawSize = (uint64(BitConverter.ToUInt32(byHandleBuf, 32)) << 32) | uint64(
                BitConverter.ToUInt32(byHandleBuf, 36)
            )
            if rawSize > uint64(int64.MaxValue) {
                return false
            }
            let size = int64(rawSize)
            let fileId = (uint64(BitConverter.ToUInt32(byHandleBuf, 44)) << 32) | uint64(
                BitConverter.ToUInt32(byHandleBuf, 48)
            )
            var mtimeTicks int64 = 0L
            var ctimeTicks int64 = 0L
            try {
                mtimeTicks = DateTime.FromFileTimeUtc(lastWriteFileTime).Ticks
                ctimeTicks = DateTime.FromFileTimeUtc(changeFileTime).Ticks
            } catch (ArgumentOutOfRangeException) {
                return false
            }
            if size != info.Length || mtimeTicks != info.LastWriteTimeUtc.Ticks {
                return false
            }
            stamp = FileIdentityStamp(size, mtimeTicks, info.CreationTimeUtc.Ticks, ctimeTicks, 0, volumeSerial, fileId)
            return true
        } finally {
            let _ = CloseHandle(handle)
        }
    }

    private func EncodeNullTerminatedUtf8(path string) []uint8 {
        let count = Encoding.UTF8.GetByteCount(path)
        let bytes = [count + 1]uint8
        let _ = Encoding.UTF8.GetBytes(path, 0, path.Length, bytes, 0)
        return bytes
    }

    private func TryUnixTimestampToUtcTicks(
        seconds int64,
        nanoseconds int64,
        out utcTicks int64,
        out subTickNanos int32
    ) bool {
        utcTicks = 0L
        subTickNanos = 0
        if nanoseconds < 0L || nanoseconds >= 1000000000L || seconds < MinUnixSeconds || seconds > MaxUnixSeconds {
            return false
        }
        utcTicks = UnixEpochTicks + seconds * TimeSpan.TicksPerSecond + nanoseconds / 100L
        subTickNanos = int32(nanoseconds % 100L)
        return true
    }

    @DllImport("libSystem.B.dylib", EntryPoint: "lstat", SetLastError: true)
    private func LstatMacArm64(path IntPtr, statBuf IntPtr) int32;

    @DllImport("libSystem.B.dylib", EntryPoint: `lstat$INODE64`, SetLastError: true)
    private func LstatMacX64(path IntPtr, statBuf IntPtr) int32;

    @DllImport("libc", EntryPoint: "statx", SetLastError: true)
    private func StatxLinux(dirfd int32, path IntPtr, flags int32, mask uint32, statxBuf IntPtr) int32;

    @DllImport("kernel32.dll", EntryPoint: "CreateFileW", CharSet: CharSet.Unicode, SetLastError: true)
    private func CreateFileW(
        fileName string,
        desiredAccess uint32,
        shareMode uint32,
        securityAttributes IntPtr,
        creationDisposition uint32,
        flagsAndAttributes uint32,
        templateFile IntPtr
    ) IntPtr;

    @DllImport("kernel32.dll", EntryPoint: "GetFileInformationByHandleEx", SetLastError: true)
    private func GetFileInformationByHandleEx(
        fileHandle IntPtr,
        fileInformationClass int32,
        fileInformation IntPtr,
        bufferSize uint32
    ) int32;

    @DllImport("kernel32.dll", EntryPoint: "GetFileInformationByHandle", SetLastError: true)
    private func GetFileInformationByHandle(fileHandle IntPtr, fileInformation IntPtr) int32;

    @DllImport("kernel32.dll", EntryPoint: "CloseHandle", SetLastError: true)
    private func CloseHandle(handle IntPtr) int32;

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

    internal func ReadFrame(reader BinaryReader) []uint8 {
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

    internal func WriteFrame(writer BinaryWriter, payload []uint8) {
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
        arguments []string,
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
