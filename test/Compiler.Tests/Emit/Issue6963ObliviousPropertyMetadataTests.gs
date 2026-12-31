// Copyright (C) GSharp Authors. All rights reserved.

package GSharp.Compiler.Tests.Emit

import GSharp.Compiler.Tests
import Microsoft.CodeAnalysis
import Microsoft.CodeAnalysis.CSharp
import System
import System.IO
import System.Linq
import System.Reflection.Metadata
import System.Reflection.PortableExecutable
import System.Runtime.Loader
import Xunit

class Issue6963ObliviousPropertyMetadataTests {
    @Fact
    func PropertyAndAccessorFlagsRoundTripThroughBothAssemblies() {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let reference = Path.Combine(fixture.Directory, "Model.ref.dll")
        let model = fixture.Compile(ModelSource, "Model", executable: false, "/refout:" + reference)
        let zero = []uint8{1, 0, 0, 0, 0}
        let nested = []uint8{1, 0, 2, 0, 0, 0, 0, 2, 0, 0}
        for assembly in[]string{model, reference} {
            using let stream = File.OpenRead(assembly)
            using let pe = PEReader(stream)
            let metadata = pe.GetMetadataReader()
            CheckProperty(metadata, "Entity", "Name", zero)
            CheckProperty(metadata, "Entity", "FromSeed", zero)
            CheckProperty(metadata, "Entity", "Item", nested)
            CheckProperty(metadata, "IndexContext", "Item", zero)
            CheckProperty(metadata, "Record", "Label", zero)
            CheckProperty(metadata, "Generic`1", "Value", zero)
            CheckProperty(metadata, "IEntity", "Name", zero)
            CheckProperty(metadata, "IDefault", "Name", zero)
            CheckProperty(metadata, "Base", "Name", zero)
            CheckProperty(metadata, "Marked", "Name", zero)
            CheckProperty(metadata, "Scoped", "Name", zero)
            let plain = FindProperty(metadata, "Plain", "Name")
            Assert.Empty(NullableBlobs(metadata, plain.GetCustomAttributes()))

            let imported = fixture.TryCompile(`import Model
func Read(value Entity) string -> value.Name!!
`, if assembly ==
                model {
                "RuntimeConsumer"
            } else {
                "ReferenceConsumer"
            }, executable: false, "/r:" + assembly, "/warnaserror+")
            Assert.True(imported.Code == 0, imported.Output)
        }
        RunCSharpReader(model, model, "ReadImplementation")
        RunCSharpReader(model, reference, "ReadReference")
    }

    @Theory
    @InlineData(`public class Bad[T] { @ObliviousMetadata public prop Value T }`)
    @InlineData(`public class Bad[T class?] { @ObliviousMetadata public prop Value T }`)
    @InlineData(`public class Bad { @ObliviousMetadata public prop Value string? }`)
    @InlineData(`public class Bad { @ObliviousMetadata public prop Value int32 }`)
    @InlineData(`public class Bad { @ObliviousMetadata() public prop Value string }`)
    @InlineData(`public class Bad { @property:ObliviousMetadata public prop Value string }`)
    @InlineData(`public class Bad { @Oblivious @ObliviousMetadata public prop Value string }`)
    @InlineData(`public class Bad(@ObliviousMetadata value string) { }`)
    @InlineData(`public class Bad { @ObliviousMetadata public func Value() string -> "x" }`)
    func InvalidAnnotationsReportTheMarker(source string) {
        using let fixture = NativeSliceLanguageTests.Fixture()
        let result = fixture.TryCompile(source, "Bad", executable: false)
        Assert.NotEqual(0, result.Code)
        let column = source.IndexOf("@ObliviousMetadata", StringComparison.Ordinal) + 1
        let targetColumn = if column == 0 {
            source.IndexOf("@property:ObliviousMetadata", StringComparison.Ordinal) + 1
        } else {
            column
        }
        Assert.Contains("(1,${targetColumn},1,${targetColumn + 1}): error GS9313:", result.Output)
    }

    shared {
        private const ModelSource string = `package Model
import System.Collections.Generic
import System.Linq

public class Entity(seed string) : IEntity {
    @ObliviousMetadata
    public prop Name string { get; set; }

    @ObliviousMetadata
    public prop FromSeed string -> seed

    @ObliviousMetadata
    public prop this[key string] List[string?] {
        get { return List[string?]{} }
        set { }
    }
}

public data class Record(@ObliviousMetadata Label string) { }

public class IndexContext {
    @ObliviousMetadata
    public prop this[@Oblivious left string, @Oblivious right string] string {
        get { return "value" }
        set { }
    }
}

public class Generic[T class](seed T) {
    @ObliviousMetadata
    public prop Value T -> seed
}

public interface IEntity {
    @ObliviousMetadata
    prop Name string { get; set; }
}

public interface IDefault {
    @ObliviousMetadata
    prop Name string {
        get { return "interface" }
        set { }
    }
}

public abstract class Base {
    @ObliviousMetadata
    public abstract prop Name string { get; set; }
}

public class Marked : Base {
    @ObliviousMetadata
    public override prop Name string { get; set; }
}

public class Plain : Base {
    public override prop Name string { get; set; }
}

@Oblivious
public class Scoped {
    @NullabilityEnabled
    @ObliviousMetadata
    public prop Name string { get; set; }
}

public func SourceNames(e Entity) List[string] -> []Entity{e}.Select((item Entity) -> item.Name).ToList()
`

        private func FindProperty(metadata MetadataReader, typeName string, propertyName string) PropertyDefinition {
            let type = metadata
                .TypeDefinitions
                .Select(metadata.GetTypeDefinition)
                .Single((declaration TypeDefinition) -> metadata.GetString(declaration.Name) == typeName)
            return type
                .GetProperties()
                .Select(metadata.GetPropertyDefinition)
                .Single((property PropertyDefinition) -> metadata.GetString(property.Name) == propertyName)
        }

        private func CheckProperty(metadata MetadataReader, typeName string, propertyName string, blob []uint8) {
            let property = FindProperty(metadata, typeName, propertyName)
            Assert.Equal(blob, Assert.Single(NullableBlobs(metadata, property.GetCustomAttributes())))
            let accessors = property.GetAccessors()
            let getterReturn = metadata
                .GetMethodDefinition(accessors.Getter)
                .GetParameters()
                .Select(metadata.GetParameter)
                .Single((parameter System.Reflection.Metadata.Parameter) -> parameter.SequenceNumber == 0)
            Assert.Equal(blob, Assert.Single(NullableBlobs(metadata, getterReturn.GetCustomAttributes())))
            if !accessors.Setter.IsNil {
                let setterRows = metadata
                    .GetMethodDefinition(accessors.Setter)
                    .GetParameters()
                    .Select(metadata.GetParameter)
                let value = setterRows.Last()
                Assert.Equal(blob, Assert.Single(NullableBlobs(metadata, value.GetCustomAttributes())))
            }
        }

        private func NullableBlobs(metadata MetadataReader, attributes CustomAttributeHandleCollection) sequence[
            []uint8
        ] {
            for handle in attributes {
                let attribute = metadata.GetCustomAttribute(handle)
                let constructor = attribute.Constructor
                let owner = switch constructor.Kind {
                    case HandleKind.MemberReference: metadata
                        .GetMemberReference(MemberReferenceHandle(constructor))
                        .Parent
                    case HandleKind.MethodDefinition: EntityHandle(
                        metadata.GetMethodDefinition(MethodDefinitionHandle(constructor)).GetDeclaringType()
                    )
                    default: default(EntityHandle)
                }
                let name = switch owner.Kind {
                    case HandleKind.TypeReference: metadata.GetString(
                        metadata.GetTypeReference(TypeReferenceHandle(owner)).Name
                    )
                    case HandleKind.TypeDefinition: metadata.GetString(
                        metadata.GetTypeDefinition(TypeDefinitionHandle(owner)).Name
                    )
                    default: ""
                }
                if name == "NullableAttribute" {
                    yield metadata.GetBlobBytes(attribute.Value)
                }
            }
        }

        private func RunCSharpReader(model string, reference string, assemblyName string) {
            let framework = ReferenceClosure.RefPackAssemblies()
            Assert.NotEmpty(framework)
            let references = framework
                .Append(reference)
                .Select((path string) -> cast[MetadataReference](MetadataReference.CreateFromFile(path)))
            let source = `using System.Reflection;
using Model;
public static class Reader {
    public static string Run() {
        var entity = new Entity("value");
        var info = new NullabilityInfoContext();
        var type = typeof(Entity);
        var name = info.Create(type.GetProperty("Name")!);
        var indexer = type.GetProperty("Item")!;
        var index = info.Create(indexer);
        var key = info.Create(indexer.GetIndexParameters()[0]);
        var field = info.Create(type.GetField("<Name>k__BackingField", BindingFlags.Instance | BindingFlags.NonPublic)!);
        var record = new Record("initial") { Label = null };
        var constructor = info.Create(typeof(Record).GetConstructor(new[] { typeof(string) })!.GetParameters()[0]);
        var plain = info.Create(typeof(Plain).GetProperty("Name")!);
        entity.Name = null;
        return $"{name.ReadState}:{name.WriteState}:{index.ReadState}:{index.GenericTypeArguments[0].ReadState}:" +
            $"{key.ReadState}:{field.ReadState}:{constructor.ReadState}:{plain.ReadState}:" +
            $"{entity.Name is null}:{record.Label is null}";
    }
}`
            let compilation = CSharpCompilation.Create(
                assemblyName,
                []Microsoft.CodeAnalysis.SyntaxTree{CSharpSyntaxTree.ParseText(source)},
                references,
                CSharpCompilationOptions(
                    OutputKind.DynamicallyLinkedLibrary,
                    nullableContextOptions: NullableContextOptions.Enable,
                    generalDiagnosticOption: ReportDiagnostic.Error
                )
            )
            using let stream = MemoryStream()
            let result = compilation.Emit(stream)
            Assert.True(result.Success, string.Join("\n", result.Diagnostics))
            let loadContext = AssemblyLoadContext(assemblyName, isCollectible: true)
            try {
                loadContext.LoadFromAssemblyPath(model)
                stream.Position = 0
                let reader = loadContext.LoadFromStream(stream)
                let actual = reader.GetType("Reader", throwOnError: true)!!.GetMethod("Run")!!.Invoke(nil, nil)
                Assert.Equal("Unknown:Unknown:Unknown:Nullable:NotNull:NotNull:NotNull:NotNull:True:True", actual)
            } finally {
                loadContext.Unload()
            }
        }
    }
}
