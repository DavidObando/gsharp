// <copyright file="RawProgramOutputAttribute.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Tests

import System

/// Marks a property or method that returns a program's console output with
/// its newlines unchanged (issue #6836). GSA0011 reports such output when a
/// test compares it with a string that holds `\n` before it is normalized
/// with (cref:ProgramOutput.Text(string)).
@AttributeUsage(AttributeTargets.Property | AttributeTargets.Method)
internal class RawProgramOutputAttribute : Attribute { }
