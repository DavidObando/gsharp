// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests.Emit

import System
import System.IO
import System.Linq
import System.Reflection
import System.Text
import GSharp.Compiler.Tests
import GSharp.Core.Tests
import GSharp.Tests
import Xunit

class Issue6662ImportedSemanticsTests {
    @Fact
    func StaleLegacyRows_DoNotOpenAnImportedSealedHierarchy() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.Compile(`package RewriteSafe
public class Spacer { }
public sealed class Root(Value int32)
`, "RewriteProducer", executable: false)
        let assembly = EmittedFixture.Load(producer)
        let root = assembly.GetType("RewriteSafe.Root")!!
        let spacer = assembly.GetType("RewriteSafe.Spacer")!!
        let attribute = Assert.Single(
            assembly.GetCustomAttributes[AssemblyMetadataAttribute]().Where(
                (a AssemblyMetadataAttribute) -> a.Key == "GSharp.TypeSemantics" && a.Value?.StartsWith(
                    "${root.MetadataToken}|",
                    StringComparison.Ordinal
                ) == true
            )
        )
        let old = attribute.Value!!
        let stale = old.Replace("${root.MetadataToken}|", "${spacer.MetadataToken}|", StringComparison.Ordinal)
        Assert.NotEqual(old, stale)
        let image = File.ReadAllBytes(producer)
        let oldBytes = Encoding.UTF8.GetBytes(old)
        let index = image.AsSpan().IndexOf(oldBytes)
        Assert.True(index >= 0)
        let staleBytes = Encoding.UTF8.GetBytes(stale)
        Assert.Equal(oldBytes.Length, staleBytes.Length)
        staleBytes.AsSpan().CopyTo(image.AsSpan(index, staleBytes.Length))
        File.WriteAllBytes(producer, image)
        let (code, output) = fixture.TryCompile(`package RewriteConsumer
import RewriteSafe
public class Derived : Root(17) { }
`, "RewriteConsumer", executable: false, "/r:" + producer)
        Assert.NotEqual(0, code)
        Assert.Contains("RewriteConsumer.gs(3,24,3,28): error GS0181", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "RewriteConsumer.dll")))
    }

    @Fact
    func NullableArgument_EmitsSelectedImportedDataMethod() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let producer = fixture.Compile(`package NullableSlot
public data class Slot[T](Initial T) {
    public func Push(value T) T -> value
}
public shared class Holder {
    public let Ambient Slot[uint32?] = Slot[uint32?](1U)
}
`, "NullableSlot", executable: false)
        let consumer = fixture.Compile(`package NullableSlotConsumer
import NullableSlot
public class Probe {
    public func Run() uint32 -> Holder.Ambient.Push(17U)!!
}
`, "NullableSlotConsumer", executable: false, "/r:" + producer)
        Assert.Equal(17U, Run(producer, consumer, "NullableSlotConsumer.Probe"))
    }

    private func Run(producer string, consumer string, typeName string) object? {
        let assemblies = EmittedFixture.LoadTogether(producer, consumer)
        let probe = assemblies[1].GetType(typeName)!!
        return probe.GetMethod("Run")!!.Invoke(Activator.CreateInstance(probe), nil)
    }
}
