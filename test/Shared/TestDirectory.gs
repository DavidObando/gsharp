// <copyright file="TestDirectory.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Tests

import System
import System.IO

/// The one rule tests use to delete a temporary directory tree (issues #6723, #6660).
/// Windows refuses to delete a read-only file, and git marks its object files read-only, so
/// the attributes are reset before the recursive delete. Reparse points are not followed.
/// Failures are not swallowed: a file that is still open or mapped is a test defect, and the
/// caller must release its owner (stream, MetadataLoadContext, AssemblyLoadContext) first.
internal shared class TestDirectory {
    internal func Delete(path string) {
        if !Directory.Exists(path) {
            return
        }
        let options = EnumerationOptions{RecurseSubdirectories: true, AttributesToSkip: FileAttributes.ReparsePoint}
        for entry in DirectoryInfo(path).EnumerateFileSystemInfos("*", options) {
            entry.Attributes = if entry is DirectoryInfo {
                FileAttributes.Directory
            } else {
                FileAttributes.Normal
            }
        }
        Directory.Delete(path, recursive: true)
    }
}
