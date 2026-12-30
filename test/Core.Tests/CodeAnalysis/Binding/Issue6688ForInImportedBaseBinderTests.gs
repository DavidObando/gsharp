// <copyright file="Issue6688ForInImportedBaseBinderTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis.Binding

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Tests
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Reflection.Emit
import Xunit

/// Issue #6688: a G# class without an enumerator of its own iterates as the imported base of its hierarchy.
/// The run-time cases are in `ForRangeEmitTests`; these tests cover the diagnostics.
open class Issue6688ForInImportedBaseBinderTests {
    /// An imported base without an enumerator leaves the class not iterable, and GS0116 names the class, not
    /// the base.
    @Fact
    func ImportedBaseWithoutEnumerator_ReportsTheClass() {
        let result = EmittedOracle.Evaluate(`import System

class Failure(message string) : Exception(message) {}

for item in Failure("a") {
    Console.WriteLine(item)
}`)
        let messages = result
            .Diagnostics
            .Where((d Diagnostic) -> d.Id == "GS0116")
            .Select((d Diagnostic) -> d.Message)
            .ToArray()
        Assert.Equal([]string{"Type 'Failure' is not indexable."}, messages)
    }

    /// A class that declares a parameterless `GetEnumerator` with a shape that is not an enumerator keeps its own
    /// pattern: the imported base is not iterated in its place, and GS0116 names the class.
    @Fact
    func DeclaredGetEnumeratorWithoutEnumeratorShape_ReportsTheClass() {
        let result = EmittedOracle.Evaluate(`import System.Collections.Generic

class Numbers : List[int32]() {
    func GetEnumerator() int32 -> 0
}

for item in Numbers() {
    Console.WriteLine(item)
}`)
        let messages = result
            .Diagnostics
            .Where((d Diagnostic) -> d.Id == "GS0116")
            .Select((d Diagnostic) -> d.Message)
            .ToArray()
        Assert.Equal([]string{"Type 'Numbers' is not indexable."}, messages)
    }

    /// The parameterless `GetEnumerator` is found among all overloads: a class that declares
    /// `GetEnumerator(skip int32)` before `GetEnumerator() int32` still keeps its own pattern, and GS0116
    /// names the class.
    @Fact
    func DeclaredGetEnumeratorAfterAnOverload_ReportsTheClass() {
        let result = EmittedOracle.Evaluate(`import System.Collections.Generic

class Numbers : List[int32]() {
    func GetEnumerator(skip int32) int32 -> skip
    func GetEnumerator() int32 -> 0
}

for item in Numbers() {
    Console.WriteLine(item)
}`)
        let messages = result
            .Diagnostics
            .Where((d Diagnostic) -> d.Id == "GS0116")
            .Select((d Diagnostic) -> d.Message)
            .ToArray()
        Assert.Equal([]string{"Type 'Numbers' is not indexable."}, messages)
    }

    /// The ambiguity check reads the imported base that the loop iterates: a base that declares two parameterless
    /// `GetEnumerator` methods reports GS0501, as the base itself does.
    @Fact
    func ImportedBaseWithAmbiguousEnumerators_ReportsTheBase() {
        let tempDir = Directory.CreateTempSubdirectory("gs_6688_twice_").FullName
        try {
            let dllPath = Path.Combine(tempDir, "TwiceLib.dll")
            BuildTwiceLibrary(dllPath)
            let ids = BindWithReference(`import Probe

class Items : Twice() {}

for item in Items() {
    let copy = item
}`, dllPath).Select((d Diagnostic) -> d.Id).ToArray()
            Assert.Contains("GS0501", ids)
        } finally {
            try {
                Directory.Delete(tempDir, recursive: true)
            } catch (IOException) {
                /* The test result does not depend on deleting its temporary directory. */
            }
        }
    }

    shared {
        /// BuildTwiceLibrary emits `Probe.Twice : List<int>` with two public parameterless `GetEnumerator`
        /// methods that differ only in their return type, which only metadata can declare.
        private func BuildTwiceLibrary(dllPath string) {
            let assembly = PersistedAssemblyBuilder(
                AssemblyName("TwiceLib"){Version = Version(1, 0, 0, 0)},
                typeof(object).Assembly
            )
            let module = assembly.DefineDynamicModule("TwiceLib")
            let baseType = typeof(List[int32])
            let twice = module.DefineType(
                "Probe.Twice",
                TypeAttributes.Public | TypeAttributes.BeforeFieldInit,
                baseType
            )
            let constructor = twice.DefineConstructor(
                MethodAttributes.Public |
                    MethodAttributes.HideBySig |
                    MethodAttributes.SpecialName |
                    MethodAttributes.RTSpecialName,
                CallingConventions.Standard,
                Type.EmptyTypes
            )
            let constructorIl = constructor.GetILGenerator()
            constructorIl.Emit(OpCodes.Ldarg_0)
            constructorIl.Emit(OpCodes.Call, baseType.GetConstructor(Type.EmptyTypes)!!)
            constructorIl.Emit(OpCodes.Ret)
            for returnType in[]Type{typeof(List[int32].Enumerator), typeof(IEnumerator[int32])} {
                let method = twice.DefineMethod(
                    "GetEnumerator",
                    MethodAttributes.Public | MethodAttributes.HideBySig,
                    returnType,
                    Type.EmptyTypes
                )
                let il = method.GetILGenerator()
                il.Emit(OpCodes.Ldnull)
                il.Emit(OpCodes.Throw)
            }
            twice.CreateType()
            assembly.Save(dllPath)
        }

        /// BindWithReference binds the source against the library at referencePath and returns every diagnostic.
        private func BindWithReference(source string, referencePath string) ImmutableArray[Diagnostic] {
            let tree = SyntaxTree.Parse(SourceText.From(source))
            using let resolver = ReferenceResolver.WithReferences([]string{referencePath})
            let compilation = Compilation(resolver, tree)
            let program = GSharp
                .Core
                .CodeAnalysis
                .Binding
                .Binder
                .BindProgram(compilation.GlobalScope, compilation.References)
            return tree
                .Diagnostics
                .Concat(compilation.GlobalScope.Diagnostics)
                .Concat(program.Diagnostics)
                .ToImmutableArray()
        }
    }
}
