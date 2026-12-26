// <copyright file="RelativePath.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.IO

import System
import System.IO

/// The path of a file or directory relative to a root directory, such as a
/// repository or a project. The text is separated by `/` on every platform, as
/// Git writes it. Each operation is O(n) in the path length.
internal struct RelativePath : IEquatable[RelativePath] {
    private let comparison StringComparison

    /// Initializes a path from its text.
    /// @param path The relative path, separated by `/` or by the separator of the platform.
    /// @param comparison How the path compares with others. Paths with different comparisons are not equal.
    init(path string, comparison StringComparison = StringComparison.Ordinal) {
        Value = path.Replace(Path.DirectorySeparatorChar, '/')
        this.comparison = comparison
    }

    /// Gets the path separated by `/`.
    prop Value string {
        get;
    }

    /// Gets whether the path leaves the root, through `..` or to another drive.
    prop IsOutside bool -> Value == ".." ||
        Value.StartsWith("../", StringComparison.Ordinal) ||
        Path.IsPathRooted(Value)

    /// Gets the containing directory. The root has an empty value.
    prop Directory RelativePath -> RelativePath(Value.Substring(0, Math.Max(Value.LastIndexOf('/'), 0)), comparison)

    /// Returns whether the path has an extension, ignoring case.
    /// @param extension The extension with its period.
    /// @returns `true` when the path ends with the extension.
    func HasExtension(extension string) bool -> Value.EndsWith(extension, StringComparison.OrdinalIgnoreCase)

    /// Returns the path with another extension.
    /// @param extension The new extension with its period.
    /// @returns The changed path.
    func WithExtension(extension string) RelativePath -> RelativePath(
        Path.ChangeExtension(Value, extension),
        comparison
    )

    /// Returns whether the path is below a directory. Every path is below the root.
    /// @param directory The directory.
    /// @returns `true` for a file or directory at any depth below it.
    func IsUnder(directory RelativePath) bool {
        return directory.Value.Length == 0 || Value.StartsWith(directory.Value + "/", comparison)
    }

    /// Returns where the file is below a root, with the separator of the platform.
    /// @param root The root directory.
    /// @returns The location in the file system.
    func LocationIn(root string) string -> Path.Combine(root, Value.Replace('/', Path.DirectorySeparatorChar))

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    func Equals(other RelativePath) bool -> comparison == other.comparison &&
        string.Equals(Value, other.Value, comparison)

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    override func Equals(obj object?) bool -> obj is RelativePath other && Equals(other)

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    override func GetHashCode() int32 -> Value.GetHashCode(comparison)

    /// ```xmldoc
    /// <inheritdoc />
    /// ```
    override func ToString() string -> Value

    shared {
        /// Returns the path of a location relative to a root.
        /// @param root The root directory.
        /// @param location The location of the file or directory.
        /// @param comparison How the path compares with others.
        /// @returns The relative path.
        func From(
            root string,
            location string,
            comparison StringComparison = StringComparison.Ordinal
        ) RelativePath -> RelativePath(Path.GetRelativePath(root, location), comparison)
    }
}
