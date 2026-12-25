// <copyright file="AssemblyIdentity.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Symbols

import System
import System.Collections.Immutable
import System.Reflection
import System.Reflection.Metadata
import System.Runtime.CompilerServices

/// The identity of an assembly in a (cref:ReferenceImageSet): name, version, culture and public key token.
/// @remarks Two identities are equal when the four parts are equal.
/// The comparison ignores the case of the name and the culture, as the runtime does.
/// ADR-0209 section 6, row "Assembly identity".
internal class AssemblyIdentity : IEquatable[AssemblyIdentity] {
    internal init(name string, version Version, cultureName string, publicKeyToken ImmutableArray[uint8]) {
        Name = name
        Version = version
        CultureName = cultureName
        PublicKeyToken = if publicKeyToken.IsDefault { ImmutableArray[uint8].Empty } else { publicKeyToken }
    }

    /// Gets the simple name.
    internal prop Name string

    /// Gets the version.
    internal prop Version Version

    /// Gets the culture name. The neutral culture is the empty string.
    internal prop CultureName string

    /// Gets the public key token. It is empty when the assembly has no strong name.
    internal prop PublicKeyToken ImmutableArray[uint8]

    /// Tells whether the assembly belongs to the shared framework (`Microsoft.NETCore.App`) or the
    /// `NETStandard.Library` reference set: `System.Private.CoreLib`, the `mscorlib`, `netstandard` and `System`
    /// facades, and the `System.*`, `Microsoft.CSharp`, `Microsoft.VisualBasic*`, `Microsoft.Win32.*` and
    /// `WindowsBase` assemblies, signed with a framework public key token.
    /// The runtime forwards a framework type from a reference or facade assembly to the assembly that implements it.
    /// @remarks Other assemblies signed by Microsoft, such as `Microsoft.Extensions.*` or `Microsoft.Build.*`,
    /// keep their own identity.
    internal prop IsSharedFramework bool {
        get {
            let token = PublicKeyToken.AsSpan()
            if !(
                token.SequenceEqual(EcmaToken.AsSpan()) ||
                    token.SequenceEqual(MicrosoftToken.AsSpan()) ||
                    token.SequenceEqual(SilverlightToken.AsSpan()) ||
                    token.SequenceEqual(NetstandardToken.AsSpan()) ||
                    token.SequenceEqual(PlatformExtensionsToken.AsSpan())
            ) {
                return false
            }
            return Name.Equals("mscorlib", StringComparison.OrdinalIgnoreCase) ||
                Name.Equals("netstandard", StringComparison.OrdinalIgnoreCase) ||
                Name.Equals("System", StringComparison.OrdinalIgnoreCase) ||
                Name.Equals("WindowsBase", StringComparison.OrdinalIgnoreCase) ||
                Name.Equals("Microsoft.CSharp", StringComparison.OrdinalIgnoreCase) ||
                Name.StartsWith("System.", StringComparison.OrdinalIgnoreCase) ||
                Name.StartsWith("Microsoft.VisualBasic", StringComparison.OrdinalIgnoreCase) ||
                Name.StartsWith("Microsoft.Win32.", StringComparison.OrdinalIgnoreCase)
        }
    }

    func Equals(other AssemblyIdentity?) bool {
        if other == nil {
            return false
        }
        return string.Equals(Name, other.Name, StringComparison.OrdinalIgnoreCase) &&
            Version == other.Version &&
            string.Equals(CultureName, other.CultureName, StringComparison.OrdinalIgnoreCase) &&
            PublicKeyToken.AsSpan().SequenceEqual(other.PublicKeyToken.AsSpan())
    }

    override func Equals(obj object?) bool -> obj is AssemblyIdentity other && Equals(other)

    override func GetHashCode() int32 -> HashCode.Combine(StringComparer.OrdinalIgnoreCase.GetHashCode(Name), Version)

    /// Spells the identity as an assembly display name.
    override func ToString() string {
        let culture = if CultureName.Length == 0 { "neutral" } else { CultureName }
        let token = if PublicKeyToken.IsEmpty {
            "null"
        } else {
            Convert.ToHexString(PublicKeyToken.AsSpan()).ToLowerInvariant()
        }
        return "${Name}, Version=${Version}, Culture=${culture}, PublicKeyToken=${token}"
    }

    shared {
        private let EcmaToken []uint8 = []uint8{0xb7, 0x7a, 0x5c, 0x56, 0x19, 0x34, 0xe0, 0x89}
        private let MicrosoftToken []uint8 = []uint8{0xb0, 0x3f, 0x5f, 0x7f, 0x11, 0xd5, 0x0a, 0x3a}
        private let SilverlightToken []uint8 = []uint8{0x7c, 0xec, 0x85, 0xd7, 0xbe, 0xa7, 0x79, 0x8e}
        private let NetstandardToken []uint8 = []uint8{0xcc, 0x7b, 0x13, 0xff, 0xcd, 0x2d, 0xdd, 0x51}
        private let PlatformExtensionsToken []uint8 = []uint8{0x31, 0xbf, 0x38, 0x56, 0xad, 0x36, 0x4e, 0x35}
        private let Loaded ConditionalWeakTable[Assembly, AssemblyIdentity] = ConditionalWeakTable[
            Assembly,
            AssemblyIdentity
        ]()

        /// Tells whether two assemblies define the same runtime types: a type full name names one runtime type in both.
        /// @remarks Issue #6411: this is the one rule for the defining assembly of an imported type. Reflection types
        /// and handle-backed definitions both use it. The simple names (ignoring case), cultures and public key tokens
        /// are equal, or both assemblies are in the shared framework ((cref:IsSharedFramework)). The version is not
        /// compared: a load context binds one assembly for each simple name, so references to different versions of
        /// one assembly name one runtime assembly. A framework reference or facade assembly and the host
        /// implementation assembly are one runtime domain, because the runtime forwards their types. A type that a
        /// facade forwards is already its destination type: a load context resolves the forward.
        internal func DefineSameRuntimeTypes(left AssemblyIdentity, right AssemblyIdentity) bool -> (
            string.Equals(left.Name, right.Name, StringComparison.OrdinalIgnoreCase) &&
                string.Equals(left.CultureName, right.CultureName, StringComparison.OrdinalIgnoreCase) &&
                left.PublicKeyToken.AsSpan().SequenceEqual(right.PublicKeyToken.AsSpan())
        ) ||
            (left.IsSharedFramework && right.IsSharedFramework)

        /// Applies (cref:DefineSameRuntimeTypes(AssemblyIdentity,AssemblyIdentity)) to two loaded assemblies.
        internal func DefineSameRuntimeTypes(left Assembly, right Assembly) bool -> object.ReferenceEquals(
            left,
            right
        ) ||
            DefineSameRuntimeTypes(Of(left), Of(right))

        /// Reads the identity of a loaded assembly. The identity is cached for each assembly instance.
        internal func Of(assembly Assembly) AssemblyIdentity -> Loaded.GetValue(
            assembly,
            (a Assembly) -> FromName(a.GetName())
        )

        /// Reads the identity from the assembly definition row of a reader.
        /// @exception InvalidOperationException The metadata has no assembly definition.
        internal func FromDefinition(reader MetadataReader) AssemblyIdentity -> FromName(
            reader.GetAssemblyDefinition().GetAssemblyName()
        )

        /// Reads the identity from an assembly reference row.
        internal func FromReference(reference AssemblyReference) AssemblyIdentity -> FromName(
            reference.GetAssemblyName()
        )

        internal func FromName(name AssemblyName) AssemblyIdentity {
            let token = name.GetPublicKeyToken()
            return AssemblyIdentity(
                name.Name ?? string.Empty,
                name.Version ?? Version(0, 0, 0, 0),
                name.CultureName ?? string.Empty,
                if token == nil { ImmutableArray[uint8].Empty } else { ImmutableArray.Create(token) }
            )
        }
    }
}
