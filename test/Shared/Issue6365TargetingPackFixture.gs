// <copyright file="Issue6365TargetingPackFixture.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Tests

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Security

/// Issue #6365: a targeting pack in the layout that NuGet restores, whose images no host install contains.
/// @remarks The fixture copies the host runtime's core assemblies into
/// `microsoft.netcore.app.ref/<version>/ref/<tfm>` and writes `data/FrameworkList.xml`. It changes the PE
/// checksum field of each copy. The metadata stays the same, but the image fingerprint differs from every
/// image of the host .NET install. Host discovery therefore does not trust the copies.
internal class Issue6365TargetingPackFixture : IDisposable {
    shared {
        /// The simple names of the host assemblies that the fixture copies.
        internal prop CopiedNames IReadOnlyList[string] -> []string{"System.Private.CoreLib", "System.Runtime"}

        /// Writes `data/FrameworkList.xml` under [`packRoot`](paramref), with a `Managed` entry for each name.
        /// @param packRoot The pack root.
        /// @param names The simple names to list.
        /// @param folder The pack-relative folder that each entry's `Path` names.
        internal func WriteManifest(packRoot string, names IEnumerable[string], folder string) {
            Directory.CreateDirectory(Path.Combine(packRoot, "data"))
            let listed = names.Select(
                (name string) -> "  <File Type=\"Managed\" Path=\"" +
                    SecurityElement.Escape(folder) +
                    "/" +
                    SecurityElement.Escape(name) +
                    ".dll\" AssemblyName=\"" +
                    SecurityElement.Escape(name) +
                    "\" />"
            )
            File.WriteAllText(
                Path.Combine(packRoot, "data", "FrameworkList.xml"),
                "<FileList TargetFrameworkIdentifier=\".NETCoreApp\" FrameworkName=\"Microsoft.NETCore.App\">\n" +
                    string.Join("\n", listed) +
                    "\n</FileList>\n"
            )
        }

        // The PE checksum is not part of the metadata, and the loader does not verify it for managed images.
        private func ChangeChecksum(image []uint8) []uint8 {
            let peHeader = BitConverter.ToInt32(image, 0x3C)
            let checksumOffset = peHeader + 4 + 20 + 64
            let checksum = BitConverter.ToUInt32(image, checksumOffset)
            let changed = BitConverter.GetBytes(checksum ^ uint32(0x5A5A5A5A))
            Array.Copy(changed, 0, image, checksumOffset, 4)
            return image
        }
    }

    /// Source that keeps an out parameter narrowed across `object.ReferenceEquals` only when the framework
    /// effect model applies. Line 17 dereferences the narrowed parameter.
    internal const Source string = `package Repro6365

import System.Diagnostics.CodeAnalysis

class Node {
    var Name string = ""
}

class Probe {
    shared {
        func TryGet(@NotNullWhen(true) out node Node?) bool {
            node = Node()
            return true
        }
        func Narrowed(other Node, @NotNullWhen(true) out node Node?) bool {
            if TryGet(out node) {
                return !object.ReferenceEquals(node, other) && node.Name == ""
            }
            return false
        }
    }
}
`

    /// The one-based line of the dereference in (cref:Source).
    internal const DereferenceLine int32 = 17

    /// Creates the pack.
    /// @param listedNames The simple names that `FrameworkList.xml` lists, or `null` to list every copy.
    /// @param listedFolder The pack-relative folder that the manifest entries name, or `null` for the folder
    /// that holds the copies.
    init(listedNames IEnumerable[string]? = nil, listedFolder string? = nil) {
        Root = Path.Combine(Path.GetTempPath(), "gs6365-" + Guid.NewGuid().ToString("N"))
        PackRoot = Path.Combine(Root, "packages", "microsoft.netcore.app.ref", "${Environment.Version.Major}.0.0")
        let refDirectory = Path.Combine(PackRoot, "ref", "net${Environment.Version.Major}.0")
        Directory.CreateDirectory(refDirectory)
        let runtimeDirectory = Path.GetDirectoryName(typeof(object).Assembly.Location) ??
            throw InvalidOperationException("The host runtime has no directory.")
        let copies = List[string]()
        let originals = List[string]()
        for name in CopiedNames {
            let original = Path.Combine(runtimeDirectory, name + ".dll")
            let copy = Path.Combine(refDirectory, name + ".dll")
            File.WriteAllBytes(copy, ChangeChecksum(File.ReadAllBytes(original)))
            originals.Add(original)
            copies.Add(copy)
        }
        ReferencePaths = copies
        HostReferencePaths = originals
        WriteManifest(PackRoot, listedNames ?? CopiedNames, listedFolder ?? "ref/net${Environment.Version.Major}.0")
    }

    /// Gets the temporary folder that holds the pack.
    prop Root string {
        get;
    }

    /// Gets the pack root, the folder that holds `data` and `ref`.
    prop PackRoot string {
        get;
    }

    /// Gets the changed copies in the pack, in (cref:CopiedNames) order.
    prop ReferencePaths IReadOnlyList[string] {
        get;
    }

    /// Gets the host runtime images that the copies came from, in (cref:CopiedNames) order.
    prop HostReferencePaths IReadOnlyList[string] {
        get;
    }

    func Dispose() {
        try {
            Directory.Delete(Root, recursive: true)
        } catch (error IOException) {
            /* The test result does not depend on removing the fixture files. */
        } catch (error UnauthorizedAccessException) {
            /* Keep the test result if permissions prevent removing its files. */
        }
    }
}
