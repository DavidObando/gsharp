// <copyright file="Issue6763BodylessAccessorAttributeTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Emit

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Syntax
import System
import System.IO
import System.Linq
import System.Reflection
import System.Runtime.Loader
import Xunit

/// Issue #6763: `@method:` custom attributes reach accessors that have no
/// body (auto, abstract and interface properties, and field-like events),
/// not only the bodied ones.
open class Issue6763BodylessAccessorAttributeTests {
    @Theory
    @InlineData("public class C { @method:Obsolete(\"x\") prop P int32 { get; set; } }", "C", false)
    @InlineData("public abstract class C { @method:Obsolete(\"x\") abstract prop P int32 { get; set; } }", "C", false)
    @InlineData("public interface C { @method:Obsolete(\"x\") prop P int32 { get; set; } }", "C", false)
    @InlineData("public class C { @method:Obsolete(\"x\") event P Action }", "C", true)
    func MethodAttributesReachEveryAccessor(declaration string, typeName string, isEvent bool) {
        using let pe = MemoryStream()
        let result = Compilation(SyntaxTree.Parse("import System\n" + declaration)).Emit(pe)
        Assert.True(result.Success, string.Join("; ", result.Diagnostics.Select((d Diagnostic) -> d.Message)))
        pe.Position = 0
        let type = AssemblyLoadContext("Issue6763", isCollectible: true)
            .LoadFromStream(pe)
            .GetTypes()
            .Single((t Type) -> t.Name == typeName)
        let accessors = if isEvent {
            []MethodInfo{type.GetEvent("P")!!.AddMethod!!, type.GetEvent("P")!!.RemoveMethod!!}
        } else {
            []MethodInfo{type.GetProperty("P")!!.GetMethod!!, type.GetProperty("P")!!.SetMethod!!}
        }
        for accessor in accessors {
            Assert.NotNull(accessor.GetCustomAttribute[ObsoleteAttribute]())
        }
    }
}
