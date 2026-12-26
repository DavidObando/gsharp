// <copyright file="GitBash.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import System
import System.Diagnostics
import System.IO
import System.Text

/// Names the bash that a test starts.
internal shared class GitBash {
    /// The bash of Git for Windows, or plain `bash` on other systems and where the folder of Git has none.
    /// Where WSL is installed, the bare name starts its launcher in `System32`, whatever the PATH says, and that
    /// launcher expands `$` in the arguments before bash reads them, and cannot open a script by its Windows path.
    /// Git, which has to be on the PATH, is asked for its folder, because its installer by default adds only
    /// `Git\cmd`, which holds no bash.
    let FileName string = if OperatingSystem.IsWindows() { FindOnWindows() } else { "bash" }

    private func FindOnWindows() string {
        // Git writes UTF-8, and .NET would decode it with the code page of the console.
        let start = ProcessStartInfo("git", "--exec-path"){
            UseShellExecute = false,
            RedirectStandardOutput = true,
            StandardOutputEncoding = Encoding.UTF8
        }
        using let git = Process.Start(start) ?? throw InvalidOperationException("Could not start git.")
        // The answer is ROOT/ENVIRONMENT/libexec/git-core.
        let gitCore = git.StandardOutput.ReadToEnd().Trim()
        let bash = Path.GetFullPath(Path.Combine(gitCore, "..", "..", "..", "bin", "bash.exe"))
        return if File.Exists(bash) { bash } else { "bash" }
    }
}
