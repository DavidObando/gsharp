// <copyright file="ProgramOutput.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Tests

import System
import System.Text

/// The output of a program or a compiler run, as tests compare it. A
/// program writes `Environment.NewLine`, which is "\r\n" on Windows and
/// "\n" elsewhere, so tests turn every newline into "\n" and write their
/// expectations in "\n" on every platform (issue #6659).
internal shared class ProgramOutput {
    /// Text returns the output with every newline as "\n". O(n) time in the output.
    func Text(output string) string -> output.ReplaceLineEndings("\n")

    /// Text returns UTF-8 output bytes as text with every newline as "\n". O(n) time in the output.
    func Text(output []uint8) string -> Text(Encoding.UTF8.GetString(output))
}
