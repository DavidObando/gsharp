// <copyright file="Issue4503ImportedAttributeContracts.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.Fixtures

import GSharp.Core.Tests
import System
import System.IO
import System.Reflection

/// Builds issue #4503's imported C# contracts outside the ambient test assembly.
internal class Issue4503ImportedAttributeContracts : IDisposable {
    private let fixture CSharpFixture = CSharpFixture(Source)

    /// Gets the compiled contract assembly path.
    prop Path string -> fixture.AssemblyPath

    /// Loads the contract and emitted assembly together outside the default load context.
    func LoadWith(emittedImage []uint8)(Contract Assembly, Emitted Assembly) {
        let assemblies = fixture.LoadTogether(File.ReadAllBytes(fixture.AssemblyPath), emittedImage)
        return (assemblies[0], assemblies[1])
    }

    func Dispose() -> fixture.Dispose()

    shared {
        private const Source string = `using System;

namespace Issue4503.Contracts;

[AttributeUsage(AttributeTargets.All)]
public sealed class ImportedNamedConstructorAttribute : Attribute
{
    public ImportedNamedConstructorAttribute(string first, int second = 2, int third = 3)
    {
        First = first;
        Second = second;
        Third = third;
    }

    public string First { get; }
    public int Second { get; }
    public int Third { get; }
    public string Label { get; set; }
    public int Code;
    public int this[int index] { get => index; set { } }
    public System.IO.Stream Unsupported { get; set; }
}

[AttributeUsage(AttributeTargets.All)]
public sealed class ImportedParamsConstructorAttribute : Attribute
{
    public ImportedParamsConstructorAttribute(string name, params int[] values)
    {
        Name = name;
        Values = values;
    }

    public string Name { get; }
    public int[] Values { get; }
}

[AttributeUsage(AttributeTargets.All)]
public sealed class ImportedReservedNamedAttribute : Attribute
{
    public ImportedReservedNamedAttribute(string @params, string params_) { }
    public string @type { get; set; }
    public string type_ { get; set; }
}

[AttributeUsage(AttributeTargets.All)]
public sealed class ImportedOverloadedReservedAttribute : Attribute
{
    public ImportedOverloadedReservedAttribute(int @params) { }
    public ImportedOverloadedReservedAttribute(string params_) { }
}

#pragma warning disable CS0181
[AttributeUsage(AttributeTargets.All)]
public sealed class ImportedNullableConstructorAttribute : Attribute
{
    public ImportedNullableConstructorAttribute(int? value)
    {
        Value = value;
    }

    public int? Value { get; }
}
#pragma warning restore CS0181

[AttributeUsage(AttributeTargets.All)]
public sealed class ImportedNullablePropertyAttribute : Attribute
{
    public int? Value { get; set; }
}

[AttributeUsage(AttributeTargets.All)]
public sealed class ImportedNullableOrObjectAttribute : Attribute
{
    public ImportedNullableOrObjectAttribute(int? value)
    {
        Value = value;
    }

    public ImportedNullableOrObjectAttribute(object? value)
    {
        Value = value;
    }

    public object? Value { get; }
}

[AttributeUsage(AttributeTargets.All)]
public sealed class ImportedComparableOrObjectAttribute : Attribute
{
    public ImportedComparableOrObjectAttribute(IComparable value)
    {
        Value = value;
    }

    public ImportedComparableOrObjectAttribute(object? value)
    {
        Value = value;
    }

    public object? Value { get; }
}

[AttributeUsage(AttributeTargets.All)]
public sealed class ImportedDayOfWeekOrNullableAttribute : Attribute
{
    public ImportedDayOfWeekOrNullableAttribute(DayOfWeek value) { }
    public ImportedDayOfWeekOrNullableAttribute(DayOfWeek? value) { }
}

[AttributeUsage(AttributeTargets.All)]
public sealed class ImportedIntOrNullableAttribute : Attribute
{
    public ImportedIntOrNullableAttribute(int value) { }
    public ImportedIntOrNullableAttribute(int? value) { }
}

[AttributeUsage(AttributeTargets.All)]
public sealed class ImportedValueOrNullableValueAttribute : Attribute
{
    public ImportedValueOrNullableValueAttribute(DayOfWeek value) { }
    public ImportedValueOrNullableValueAttribute(DayOfWeek? value) { }
    public ImportedValueOrNullableValueAttribute(int value) { }
    public ImportedValueOrNullableValueAttribute(int? value) { }
}

[AttributeUsage(AttributeTargets.All)]
public abstract class ImportedGenericStampBaseAttribute<T> : Attribute
{
    public T Value { get; set; } = default!;
    public T Tag = default!;
}`
    }
}
