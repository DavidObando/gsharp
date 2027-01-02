// <copyright file="HostRuntime.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Tests

import Microsoft.CodeAnalysis
import System
import System.Collections.Frozen
import System.IO
import System.Linq
import System.Reflection.PortableExecutable

/// The managed assemblies of the folder the test host runs from, the
/// reference closure most tests pass to gsc with `/reference:`. Native
/// libraries in that folder, such as `System.IO.Compression.Native.dll` on
/// Windows, carry no metadata, and gsc rejects them as references, so both
/// lists leave them out. Both are sorted by ordinal path, so every test
/// passes its references in the same order on every file system.
internal shared class HostRuntime {
    private let assemblies Lazy[[]string] = Lazy[[]string](ManagedAssemblies)
    private let systemAssemblies Lazy[[]string] = Lazy[[]string](() -> Assemblies().Where(IsSystemAssembly).ToArray())
    private let systemAssemblyNames FrozenSet[string] = FrozenSet.ToFrozenSet(
        []string{"mscorlib.dll", "netstandard.dll"},
        StringComparer.OrdinalIgnoreCase,
    )

    /// PathComparer compares paths as the file system of the host does. Case is
    /// folded only on Windows; elsewhere (including case-sensitive macOS
    /// volumes) two spellings may be two files.
    let PathComparer StringComparer = if OperatingSystem.IsWindows() {
        StringComparer.OrdinalIgnoreCase
    } else {
        StringComparer.Ordinal
    }

    /// Assemblies returns every managed assembly of the host runtime folder.
    /// O(f log f) time on the first call, f files in the folder (one PE
    /// header read each, then the sort); O(1) afterwards.
    /// @returns The managed runtime assemblies, sorted by ordinal path.
    func Assemblies() []string -> assemblies.Value

    /// SystemAssemblies returns the `System.*`, `mscorlib` and `netstandard`
    /// assemblies among (cref:Assemblies), for tests that leave out the
    /// `Microsoft.*` assemblies. O(1) after the first call.
    /// @returns The managed system assemblies of the host runtime folder.
    func SystemAssemblies() []string -> systemAssemblies.Value

    /// AssembliesWith returns (cref:Assemblies) and the additional assemblies,
    /// each file once (see (cref:PathComparer)). O(n) time for n assemblies
    /// after the first call of (cref:Assemblies).
    /// @param additional The paths of managed assemblies outside of that folder.
    /// @returns The paths; the additional ones are last, in their order.
    func AssembliesWith(additional ...string) []string -> Assemblies()
        .Concat(additional)
        .Distinct(PathComparer)
        .ToArray()

    /// MetadataReferences returns Roslyn references to (cref:AssembliesWith).
    /// Native libraries are not among them, because Roslyn rejects them with
    /// CS0009. O(n) time for n assemblies after the first call of
    /// (cref:Assemblies).
    /// @param additional The paths of managed assemblies outside of that folder.
    /// @returns The references, in the order of the paths.
    func MetadataReferences(additional ...string) []MetadataReference -> AssembliesWith(additional)
        .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
        .ToArray()

    /// ManagedAssembliesIn returns the managed assemblies of folder, such as a
    /// shared framework folder; native libraries, which carry no metadata, are
    /// left out. O(f log f) time, f files in the folder.
    /// @returns The managed assemblies of folder, sorted by ordinal path.
    func ManagedAssembliesIn(folder string) []string -> Directory
        .EnumerateFiles(folder, "*.dll", SearchOption.TopDirectoryOnly)
        .Where(HasMetadata)
        .Order(StringComparer.Ordinal)
        .ToArray()

    private func ManagedAssemblies() []string {
        let runtimeDir = Path.GetDirectoryName(typeof(object).Assembly.Location)!!
        let managed = ManagedAssembliesIn(runtimeDir)
        if managed.Length == 0 {
            throw InvalidOperationException("The host runtime folder '$runtimeDir' holds no managed assemblies.")
        }
        return managed
    }

    private func HasMetadata(path string) bool {
        using let stream = File.OpenRead(path)
        using let reader = PEReader(stream)
        return reader.HasMetadata
    }

    private func IsSystemAssembly(path string) bool {
        let name = Path.GetFileName(path)
        return name.StartsWith("System.", StringComparison.OrdinalIgnoreCase) || systemAssemblyNames.Contains(name)
    }
}
