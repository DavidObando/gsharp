// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests.Emit

import System
import System.IO
import System.Linq
import System.Reflection
import System.Text
import GSharp.Compiler.Tests
import GSharp.Core.CodeAnalysis.Symbols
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
        let old = FindLegacyMarker(assembly, "GSharp.TypeSemantics", root)
        let stale = old.Replace("${root.MetadataToken}|", "${spacer.MetadataToken}|", StringComparison.Ordinal)
        ReplacePayload(producer, old, stale)
        let (code, output) = fixture.TryCompile(`package RewriteConsumer
import RewriteSafe
public class Derived : Root(17) { }
`, "RewriteConsumer", executable: false, "/r:" + producer)
        Assert.NotEqual(0, code)
        Assert.Contains("RewriteConsumer.gs(3,24,3,28): error GS0181", output, StringComparison.Ordinal)
        Assert.False(File.Exists(Path.Combine(fixture.Directory, "RewriteConsumer.dll")))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func StaleFieldToken_ResolvesTheDeclaredBackingField(useReferenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = Path.Combine(fixture.Directory, "Storage.ref.dll")
        let producer = fixture.Compile(`package RewriteStorage
public data class Payload(Value int32) {
    public prop Value int32 { get; }
    public var Unrelated string = ""
}
`, "Storage", executable: false, "/refout:" + reference)
        let selected = if useReferenceAssembly {
            reference
        } else {
            producer
        }
        using let metadata = OpenMetadataContext()
        let assembly = metadata.LoadFromByteArray(File.ReadAllBytes(selected))
        let payload = assembly.GetType("RewriteStorage.Payload")!!
        let backing = payload.GetField("<Value>k__BackingField", BindingFlags.Instance | BindingFlags.NonPublic)!!
        let unrelated = payload.GetField("Unrelated")!!
        let old = FindLegacyMarker(assembly, "GSharp.TypeSemantics", payload)
        let stale = old.Replace(
            "Value:${backing.MetadataToken}|",
            "Value:${unrelated.MetadataToken}|",
            StringComparison.Ordinal
        )
        ReplacePayload(selected, old, stale)

        using let rewrittenMetadata = OpenMetadataContext()
        let rewritten = rewrittenMetadata
            .LoadFromByteArray(File.ReadAllBytes(selected))
            .GetType("RewriteStorage.Payload")!!
        Assert.Equal(backing.Name, ImportedAssemblySemantics.GetPrimaryConstructorMember(rewritten, 0)?.Name)
        let consumer = fixture.Compile(`package StorageConsumer
import RewriteStorage
public class Probe {
    public func Run() int32 -> Payload{Value: 17}.Value
}
`, "StorageConsumer", executable: false, "/r:" + selected)
        Assert.Equal(17, Run(producer, consumer, "StorageConsumer.Probe"))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    func StaleCollectionTypeToken_PreservesOmittedCollectionShapes(useReferenceAssembly bool) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = Path.Combine(fixture.Directory, "Collections.ref.dll")
        let producer = fixture.Compile(`package RewriteCollections
public class Spacer { }
public struct Collections {
    public var Items []int32
    public var Fixed [4]int32
}
`, "Collections", executable: false, "/refout:" + reference)
        let selected = if useReferenceAssembly {
            reference
        } else {
            producer
        }
        using let metadata = OpenMetadataContext()
        let assembly = metadata.LoadFromByteArray(File.ReadAllBytes(selected))
        let collections = assembly.GetType("RewriteCollections.Collections")!!
        let spacer = assembly.GetType("RewriteCollections.Spacer")!!
        let old = FindLegacyMarker(assembly, "GSharp.MagicCollectionFields", collections)
        let stale = old.Replace("${collections.MetadataToken}|", "${spacer.MetadataToken}|", StringComparison.Ordinal)
        ReplacePayload(selected, old, stale)
        let consumer = fixture.Compile(`package CollectionsConsumer
import RewriteCollections
public class Probe {
    public func Run() string {
        let value = Collections{}
        return value.Items.Length.ToString() + ":" + value.Fixed.Length.ToString()
    }
}
`, "CollectionsConsumer", executable: false, "/r:" + selected)
        Assert.Equal("0:4", Run(producer, consumer, "CollectionsConsumer.Probe"))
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

    private func OpenMetadataContext() MetadataLoadContext {
        let runtime = Path.GetDirectoryName(typeof(object).Assembly.Location)!!
        return MetadataLoadContext(PathAssemblyResolver(Directory.GetFiles(runtime, "*.dll")), "System.Private.CoreLib")
    }

    private func FindLegacyMarker(assembly Assembly, key string, type Type) string {
        let values = assembly
            .GetCustomAttributesData()
            .Where(
                (a CustomAttributeData) ->
                a.AttributeType.FullName == "System.Reflection.AssemblyMetadataAttribute" &&
                    (a.ConstructorArguments[0].Value as string) == key
            )
            .Select((a CustomAttributeData) -> a.ConstructorArguments[1].Value as string)
        return Assert.Single(
            values.Where(
                (value string?) ->
                value?.StartsWith("${type.MetadataToken}|", StringComparison.Ordinal) == true
            )
        )!!
    }

    private func ReplacePayload(path string, old string, stale string) {
        Assert.NotEqual(old, stale)
        let image = File.ReadAllBytes(path)
        let oldBytes = Encoding.UTF8.GetBytes(old)
        let index = image.AsSpan().IndexOf(oldBytes)
        Assert.True(index >= 0)
        let staleBytes = Encoding.UTF8.GetBytes(stale)
        Assert.Equal(oldBytes.Length, staleBytes.Length)
        staleBytes.AsSpan().CopyTo(image.AsSpan(index, staleBytes.Length))
        File.WriteAllBytes(path, image)
    }
}
