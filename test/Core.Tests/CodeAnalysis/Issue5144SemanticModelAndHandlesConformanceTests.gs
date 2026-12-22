// <copyright file="Issue5144SemanticModelAndHandlesConformanceTests.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.Tests.CodeAnalysis

import GSharp.Core.CodeAnalysis
import GSharp.Core.CodeAnalysis.Binding
import GSharp.Core.CodeAnalysis.Compilation
import GSharp.Core.CodeAnalysis.Documentation
import GSharp.Core.CodeAnalysis.Symbols
import GSharp.Core.CodeAnalysis.Syntax
import GSharp.Core.CodeAnalysis.Text
import GSharp.Core.Tests
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Reflection
import System.Security.Cryptography
import System.Text
import System.Text.RegularExpressions
import Xunit

/// ADR-0209 PR 6g (#5144): source-level `.ClrType` regression guard across
/// `SemanticModel.Members.gs` and `src/Core/CodeAnalysis/Documentation/`,
/// handle-backed `SemanticModel.Members` and `Documentation` conformance tests,
/// and `mlc`/`handles`/`compare` PE parity tests.
open class Issue5144SemanticModelAndHandlesConformanceTests {
    // -------------------------------------------------------------------------
    // 1. Source-level regression guard: 0 `.ClrType` / `ClrType:` code reads
    // -------------------------------------------------------------------------

    @Fact
    func No_ClrType_References_In_SemanticModel_Members_And_Documentation() {
        let codeAnalysisDir = Path.Combine(TestSource.Root, "src", "Core", "CodeAnalysis")
        let files = List[string]()
        files.Add(Path.Combine(codeAnalysisDir, "SemanticModel.Members.gs"))
        let docDir = Path.Combine(codeAnalysisDir, "Documentation")
        Assert.True(Directory.Exists(docDir), "Expected Documentation directory not found: $docDir")
        let docFiles = Directory.GetFiles(docDir, "*.gs", SearchOption.AllDirectories)
        Assert.NotEmpty(docFiles)
        Array.Sort(docFiles, StringComparer.Ordinal)
        files.AddRange(docFiles)

        let offenders = List[string]()
        for file in files {
            Assert.True(File.Exists(file), "Expected source file not found: $file")
            ScanFileForClrType(file, offenders)
        }

        Assert.Contains(files, (f string) -> f.EndsWith("SymbolDocumentationIdProvider.gs", StringComparison.Ordinal))
        Assert.Contains(files, (f string) -> f.EndsWith("AssemblyDocumentationProvider.gs", StringComparison.Ordinal))

        if offenders.Count > 0 {
            let sb = StringBuilder()
            sb.AppendLine("ADR-0209 PR 6g regression: found ${offenders.Count} `ClrType` code reference(s):")
            for offender in offenders {
                sb.AppendLine("  $offender")
            }
            Assert.Fail(sb.ToString())
        }
    }

    // -------------------------------------------------------------------------
    // 2. Handle-backed SemanticModel.LookupMembers (reference-only DLL,
    //    inherited base, base interfaces, type-parameter constraints, overrides)
    // -------------------------------------------------------------------------

    @Fact
    func LookupMembers_HandleBacked_ReferenceOnlyDll_Members_Nullability_And_Arrays() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System;\n" +
                "namespace RefOnlySemModel5144 {\n" +
                "    public interface IBaseContract<T> {\n" +
                "        T BaseItem { get; }\n" +
                "        T? MaybeBase(T input);\n" +
                "    }\n" +
                "    public interface IDerivedContract<T> : IBaseContract<T> {\n" +
                "        string Tag { get; }\n" +
                "    }\n" +
                "    public class RemoteBase<T> {\n" +
                "        public readonly int Version = 1;\n" +
                "        public virtual string? Label { get; set; }\n" +
                "        public virtual T Echo(T value) => value;\n" +
                "        public virtual void Ping(System.Collections.Generic.List<int> items) {}\n" +
                "        public event EventHandler? Changed;\n" +
                "        public static int StaticSeed() => 42;\n" +
                "        private void Hidden() {}\n" +
                "    }\n" +
                "    public sealed class RemoteDerived : RemoteBase<string> {\n" +
                "        public override string Echo(string value) => value;\n" +
                "        public int Extra { get; }\n" +
                "    }\n" +
                "}\n",
            assemblyName: "RefOnlySemModel5144Lib"
        )
        using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let extMod = set.Modules.Single((m MetadataModule) -> m.Identity.Name == "RefOnlySemModel5144Lib")
        let ctx = CompilationImportContext(set)

        let derivedDef = RequireType(extMod, "RefOnlySemModel5144.RemoteDerived")
        let derivedIfaceDef = RequireType(extMod, "RefOnlySemModel5144.IDerivedContract`1")
        Assert.Null(derivedDef.ClrType)
        Assert.Null(derivedIfaceDef.ClrType)
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                derivedIfaceDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                out var derivedIfaceOfString,
                ctx
            )
        )
        Assert.Null(derivedIfaceOfString.ClrType)

        let tree = SyntaxTree.Parse(SourceText.From("package SemModel5144\nfunc Entry() {}\n", "sem5144.gs"))
        using let compilation = Compilation(resolver, ownsReferences: false, tree)
        let model = compilation.GetSemanticModel(tree)

        // Direct handle-backed class: own + inherited instance members, overridden virtual slot deduplicated,
        // private members excluded, static base methods excluded.
        let classMembers = model.LookupMembers(0, derivedDef)
        Assert.NotEmpty(classMembers)
        let extraProp = Assert.Single(classMembers, (m Symbol) -> m is PropertySymbol && m.Name == "Extra")
        Assert.Equal(TypeSymbol.Int32, cast[PropertySymbol](extraProp).Type)
        let labelProp = Assert.Single(classMembers, (m Symbol) -> m is PropertySymbol && m.Name == "Label")
        Assert.Equal(ReferenceNullabilityKind.Nullable, cast[PropertySymbol](labelProp).Type.ReferenceNullability)
        let versionField = Assert.Single(classMembers, (m Symbol) -> m is FieldSymbol && m.Name == "Version")
        Assert.Equal(TypeSymbol.Int32, cast[FieldSymbol](versionField).Type)
        let changedEvent = Assert.Single(classMembers, (m Symbol) -> m is EventSymbol && m.Name == "Changed")
        Assert.NotNull(cast[EventSymbol](changedEvent).MetadataMember)
        let echoMethod = Assert.Single(
            classMembers,
            (m Symbol) -> ImportedSymbolQueries.IsImportedMethod(m) && m.Name == "Echo"
        )
        Assert.Equal(TypeSymbol.String, ImportedSymbolQueries.GetImportedMethodReturnType(echoMethod))
        Assert.DoesNotContain(classMembers, (m Symbol) -> m.Name == "Hidden")
        Assert.DoesNotContain(classMembers, (m Symbol) -> m.Name == "StaticSeed")

        // Handle-backed constructed interface: own + transitive base interface members with substituted T = string.
        let ifaceMembers = model.LookupMembers(0, derivedIfaceOfString)
        Assert.NotEmpty(ifaceMembers)
        Assert.Single(ifaceMembers, (m Symbol) -> m is PropertySymbol && m.Name == "Tag")
        let baseItem = Assert.Single(ifaceMembers, (m Symbol) -> m is PropertySymbol && m.Name == "BaseItem")
        Assert.Equal(TypeSymbol.String, cast[PropertySymbol](baseItem).Type)
        let maybeBase = Assert.Single(
            ifaceMembers,
            (m Symbol) -> ImportedSymbolQueries.IsImportedMethod(m) && m.Name == "MaybeBase"
        )
        let maybeReturn = ImportedSymbolQueries.GetImportedMethodReturnType(maybeBase)!!
        Assert.Equal(ReferenceNullabilityKind.Nullable, maybeReturn.ReferenceNullability)

        // Handle-backed array & rectangular array over handle-backed element -> System.Array members.
        let metaVec = MetadataArrayTypeSymbol(derivedDef, isVector: true, ownerImageSet: set)
        Assert.Null(metaVec.ClrType)
        let vecMembers = model.LookupMembers(0, metaVec, "Length")
        Assert.NotEmpty(vecMembers)
        Assert.Contains(vecMembers, (m Symbol) -> m is PropertySymbol && m.Name == "Length")

        let rectArr = RectangularArrayTypeSymbol.Get(derivedDef, rank: 2)
        Assert.Null(rectArr.ClrType)
        let rectMembers = model.LookupMembers(0, rectArr, "GetLength")
        Assert.NotEmpty(rectMembers)
        Assert.Contains(rectMembers, (m Symbol) -> ImportedSymbolQueries.IsImportedMethod(m) && m.Name == "GetLength")
    }

    @Fact
    func LookupMembers_SourceType_With_HandleBacked_Base_Interfaces_And_TypeParameterConstraints() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "using System.Collections.Generic;\n" +
                "namespace HandleConstraints5144 {\n" +
                "    public interface IRemoteRoot { int RootId { get; } }\n" +
                "    public interface IRemoteChild : IRemoteRoot { string ChildName { get; } }\n" +
                "    public interface IBox<T> { void Put(T item); }\n" +
                "    public class RemoteBase {\n" +
                "        public virtual string Describe() => \"base\";\n" +
                "        public virtual void AcceptList(List<int> xs) {}\n" +
                "        public int BaseCode { get; }\n" +
                "        public static void BaseStatic() {}\n" +
                "    }\n" +
                "}\n",
            assemblyName: "HandleConstraints5144Lib"
        )
        using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let extMod = set.Modules.Single((m MetadataModule) -> m.Identity.Name == "HandleConstraints5144Lib")
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let ctx = CompilationImportContext(set)

        let remoteChild = RequireType(extMod, "HandleConstraints5144.IRemoteChild")
        let remoteBase = RequireType(extMod, "HandleConstraints5144.RemoteBase")
        let boxDef = RequireType(extMod, "HandleConstraints5144.IBox`1")
        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        Assert.Null(remoteChild.ClrType)
        Assert.Null(remoteBase.ClrType)

        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                boxDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.Int32),
                out var boxInt,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                boxDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                out var boxStr,
                ctx
            )
        )
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                out var listStr,
                ctx
            )
        )

        let tree = SyntaxTree.Parse(SourceText.From("package Host5144\nfunc Entry() {}\n", "host5144.gs"))
        using let compilation = Compilation(resolver, ownsReferences: false, tree)
        let model = compilation.GetSemanticModel(tree)

        // 1. Source class with handle-backed ImportedBaseType + unrecorded override for Describe()
        //    and non-matching List[string] override for AcceptList(List[int]) (must NOT suppress AcceptList(List[int])!).
        let sourceClass = MakeSourceClass("DerivedFromHandleBase", importedBase: remoteBase)
        let describeOverride = FunctionSymbol(
            "Describe",
            ImmutableArray[ParameterSymbol].Empty,
            TypeSymbol.String,
            declaration: nil,
            $package: nil,
            accessibility: Accessibility.Public,
            receiverType: sourceClass,
            isOpen: false,
            isOverride: true
        )
        let mismatchedListOverride = FunctionSymbol(
            "AcceptList",
            ImmutableArray.Create(ParameterSymbol("xs", listStr)),
            TypeSymbol.Void,
            declaration: nil,
            $package: nil,
            accessibility: Accessibility.Public,
            receiverType: sourceClass,
            isOpen: false,
            isOverride: true
        )
        sourceClass.SetMethods(ImmutableArray.Create(describeOverride, mismatchedListOverride))

        let derivedMembers = model.LookupMembers(0, sourceClass)
        Assert.NotEmpty(derivedMembers)
        // Inherited BaseCode property from handle-backed RemoteBase is present; static BaseStatic is excluded.
        Assert.Single(derivedMembers, (m Symbol) -> m is PropertySymbol && m.Name == "BaseCode")
        Assert.DoesNotContain(derivedMembers, (m Symbol) -> m.Name == "BaseStatic")
        // Describe() override suppresses the base Describe(), so only the source override appears.
        let describeMatches = derivedMembers.Where((m Symbol) -> m.Name == "Describe").ToList()
        let singleDescribe = Assert.Single(describeMatches)
        Assert.Same(describeOverride, singleDescribe)
        // AcceptList(List[string]) does NOT match base AcceptList(List[int]), so both appear.
        let acceptListMatches = derivedMembers.Where((m Symbol) -> m.Name == "AcceptList").ToList()
        Assert.Equal(2, acceptListMatches.Count)

        // 2. Source interface extending a handle-backed BaseClrInterface -> transitive members included.
        let sourceIface = MakeSourceInterface("ILocalExtendsHandle", ImmutableArray.Create[TypeSymbol](remoteChild))
        let sourceIfaceMembers = model.LookupMembers(0, sourceIface)
        Assert.NotEmpty(sourceIfaceMembers)
        Assert.Single(sourceIfaceMembers, (m Symbol) -> m is PropertySymbol && m.Name == "ChildName")
        Assert.Single(sourceIfaceMembers, (m Symbol) -> m is PropertySymbol && m.Name == "RootId")

        // 3. TypeParameterSymbol constrained by handle-backed class & interface constraints.
        let tpBase = TypeParameterSymbol("TBase", 0, TypeParameterConstraint.Any, TypeParameterVariance.None){
            ClassConstraint = remoteBase
        }
        let tpBaseMembers = model.LookupMembers(0, tpBase)
        Assert.NotEmpty(tpBaseMembers)
        Assert.Single(tpBaseMembers, (m Symbol) -> m is PropertySymbol && m.Name == "BaseCode")
        Assert.DoesNotContain(tpBaseMembers, (m Symbol) -> m.Name == "BaseStatic")

        // Forwarded type-parameter chain with two distinct generic instantiations IBox[int] and IBox[string]
        // must keep BOTH Put methods (SameMember checks ContainingType, not only MetadataMethodSymbol identity!).
        let tpBoxStr = TypeParameterSymbol("TBoxStr", 0, TypeParameterConstraint.Any, TypeParameterVariance.None){
            ClrInterfaceConstraint = boxStr
        }
        let tpBoxInt = TypeParameterSymbol("TBoxInt", 1, TypeParameterConstraint.Any, TypeParameterVariance.None){
            ClrInterfaceConstraint = boxInt,
            ClassConstraint = tpBoxStr
        }
        let putMembers = model.LookupMembers(0, tpBoxInt, "Put")
        Assert.Equal(2, putMembers.Length)
    }

    // -------------------------------------------------------------------------
    // 3. Handle-backed Documentation (SymbolDocumentationIdProvider &
    //    AssemblyDocumentationProvider)
    // -------------------------------------------------------------------------

    @Fact
    func SymbolDocumentationIdProvider_Formats_HandleBacked_Types_Generics_Arrays_And_Collections() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace DocIdRef5144 {\n" +
                "    public sealed class Widget {}\n" +
                "    public sealed class Outer<T> {\n" +
                "        public sealed class Inner<U> {}\n" +
                "    }\n" +
                "}\n",
            assemblyName: "DocIdRef5144Lib"
        )
        using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
        let set = resolver.ImageSet!!
        let extMod = set.Modules.Single((m MetadataModule) -> m.Identity.Name == "DocIdRef5144Lib")
        let coreLib = set.FindModule("System.Private.CoreLib")!!
        let ctx = CompilationImportContext(set)

        let widget = RequireType(extMod, "DocIdRef5144.Widget")
        let outerInner = RequireType(extMod, "DocIdRef5144.Outer`1+Inner`1")
        let listDef = RequireType(coreLib, "System.Collections.Generic.List`1")
        let intMeta = RequireType(coreLib, "System.Int32")
        Assert.Null(widget.ClrType)
        Assert.Null(outerInner.ClrType)

        let pkg = PackageSymbol("DocHost", nil)
        let localRecord = MakeSourceClass("LocalItem", importedBase: nil, packageName: "DocHost")
        let methodTp = TypeParameterSymbol("TM", 0, TypeParameterConstraint.Any, TypeParameterVariance.None){
            IsMethodTypeParameter = true
        }

        var constructedNested TypeSymbol? = nil
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                outerInner,
                ImmutableArray.Create[TypeSymbol](widget, localRecord),
                out constructedNested,
                ctx
            )
        )
        var listOfTm TypeSymbol? = nil
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                set,
                listDef,
                ImmutableArray.Create[TypeSymbol](methodTp),
                out listOfTm,
                ctx
            )
        )
        let metaVec = MetadataArrayTypeSymbol(widget, isVector: true, ownerImageSet: set)
        let metaNonVec = MetadataArrayTypeSymbol(widget, isVector: false, ownerImageSet: set)
        let platformWidget = PlatformTypeSymbol.Get(widget)
        let nullableInt = NullableTypeSymbol.Get(intMeta)
        let mapOfWidget = MapTypeSymbol.Get(TypeSymbol.String, widget)
        let seqOfWidget = SequenceTypeSymbol.Get(widget)
        let asyncSeqOfWidget = AsyncSequenceTypeSymbol.Get(widget)
        let inChanOfWidget = ChannelTypeSymbol.Get(widget, ChannelDirection.In)
        Assert.Null(mapOfWidget.ClrType)
        Assert.Null(seqOfWidget.ClrType)
        Assert.Null(asyncSeqOfWidget.ClrType)
        Assert.Null(inChanOfWidget.ClrType)

        let fn = FunctionSymbol(
            "Process",
            ImmutableArray.Create(
                ParameterSymbol("a", widget),
                ParameterSymbol("b", constructedNested!!),
                ParameterSymbol("c", listOfTm!!),
                ParameterSymbol("d", metaVec),
                ParameterSymbol("e", metaNonVec),
                ParameterSymbol("f", platformWidget),
                ParameterSymbol("g", nullableInt),
                ParameterSymbol("h", mapOfWidget),
                ParameterSymbol("i", seqOfWidget),
                ParameterSymbol("j", asyncSeqOfWidget),
                ParameterSymbol("k", inChanOfWidget)
            ),
            TypeSymbol.Void,
            declaration: nil,
            $package: pkg,
            accessibility: Accessibility.Public,
            receiverType: localRecord,
            isOpen: false,
            isOverride: false
        ){TypeParameters = ImmutableArray.Create(methodTp)}

        let docId = SymbolDocumentationIdProvider.GetDocumentationId(fn)
        Assert.Equal(
            "M:DocHost.LocalItem.Process``1(" +
                "DocIdRef5144.Widget," +
                "DocIdRef5144.Outer{DocIdRef5144.Widget}.Inner{DocHost.LocalItem}," +
                "System.Collections.Generic.List{``0}," +
                "DocIdRef5144.Widget[]," +
                "DocIdRef5144.Widget[0:]," +
                "DocIdRef5144.Widget," +
                "System.Nullable{System.Int32}," +
                "System.Collections.Generic.Dictionary{System.String,DocIdRef5144.Widget}," +
                "System.Collections.Generic.IEnumerable{DocIdRef5144.Widget}," +
                "System.Collections.Generic.IAsyncEnumerable{DocIdRef5144.Widget}," +
                "System.Threading.Channels.ChannelReader{DocIdRef5144.Widget})",
            docId
        )
    }

    @Fact
    func AssemblyDocumentationProvider_Resolves_HandleBacked_And_Legacy_With_ModuleIsolation() {
        using let fixtureA = CSharpFixture(
            "using System;\n" +
                "namespace XmlIso5144 {\n" +
                "    public class Service<T> {\n" +
                "        public int Code;\n" +
                "        public string Title { get; }\n" +
                "        public T Echo(T value) => value;\n" +
                "        public event EventHandler? Updated;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "XmlIso5144A"
        )
        using let fixtureB = CSharpFixture(
            "namespace XmlIso5144 {\n" +
                "    public class Service<T> {\n" +
                "        public T Echo(T value) => value;\n" +
                "    }\n" +
                "}\n",
            assemblyName: "XmlIso5144B"
        )

        let xmlA = Path.ChangeExtension(fixtureA.AssemblyPath, ".xml")
        File.WriteAllText(
            xmlA,
            "<?xml version=\"1.0\"?>\n" +
                "<doc>\n" +
                "  <assembly><name>XmlIso5144A</name></assembly>\n" +
                "  <members>\n" +
                "    <member name=\"T:XmlIso5144.Service`1\"><summary>Summary from A.</summary></member>\n" +
                "    <member name=\"F:XmlIso5144.Service`1.Code\"><summary>Code field from A.</summary></member>\n" +
                "    <member name=\"P:XmlIso5144.Service`1.Title\"><summary>Title prop from A.</summary></member>\n" +
                "    <member name=\"M:XmlIso5144.Service`1.Echo(`0)\"><summary>Echo method from A.</summary></member>\n" +
                "    <member name=\"E:XmlIso5144.Service`1.Updated\"><summary>Updated event from A.</summary></member>\n" +
                "  </members>\n" +
                "</doc>\n"
        )

        let xmlB = Path.ChangeExtension(fixtureB.AssemblyPath, ".xml")
        File.WriteAllText(
            xmlB,
            "<?xml version=\"1.0\"?>\n" +
                "<doc>\n" +
                "  <assembly><name>XmlIso5144B</name></assembly>\n" +
                "  <members>\n" +
                "    <member name=\"T:XmlIso5144.Service`1\"><summary>Summary from B.</summary></member>\n" +
                "    <member name=\"M:XmlIso5144.Service`1.Echo(`0)\"><summary>Echo method from B.</summary></member>\n" +
                "  </members>\n" +
                "</doc>\n"
        )

        using let modeOverride = MetadataModel.Override(MetadataModelMode.Handles)
        using let resolverA = ReferenceResolver.WithReferences([]string{fixtureA.AssemblyPath})
        using let resolverB = ReferenceResolver.WithReferences([]string{fixtureB.AssemblyPath})
        let setA = resolverA.ImageSet!!
        let setB = resolverB.ImageSet!!
        let modA = setA.Modules.Single((m MetadataModule) -> m.Identity.Name == "XmlIso5144A")
        let modB = setB.Modules.Single((m MetadataModule) -> m.Identity.Name == "XmlIso5144B")

        let serviceA = RequireType(modA, "XmlIso5144.Service`1")
        let serviceB = RequireType(modB, "XmlIso5144.Service`1")
        Assert.Null(serviceA.ClrType)
        Assert.Null(serviceB.ClrType)

        // Module isolation: same full type name in two modules resolves each module's own companion XML.
        let docA = AssemblyDocumentationProvider.ResolveSymbol(serviceA)
        let docB = AssemblyDocumentationProvider.ResolveSymbol(serviceB)
        Assert.NotNull(docA)
        Assert.NotNull(docB)
        Assert.Equal("Summary from A.", SummaryText(docA))
        Assert.Equal("Summary from B.", SummaryText(docB))

        // Constructed generic + member symbols (field, property, method, event) all resolve via handle-backed path.
        var serviceAOfString TypeSymbol? = nil
        Assert.True(
            MetadataTypeSubstitution.TryConstruct(
                setA,
                serviceA,
                ImmutableArray.Create[TypeSymbol](TypeSymbol.String),
                out serviceAOfString
            )
        )
        Assert.Equal("Summary from A.", SummaryText(AssemblyDocumentationProvider.ResolveSymbol(serviceAOfString)))
        let codeField = serviceA.Fields.Single((f MetadataFieldSymbol) -> f.Name == "Code")
        let titleProp = serviceA.Properties.Single((p MetadataPropertySymbol) -> p.Name == "Title")
        let echoMethod = serviceA.Methods.Single((m MetadataMethodSymbol) -> m.Name == "Echo")
        let updatedEvent = serviceA.Events.Single((e MetadataEventSymbol) -> e.Name == "Updated")
        Assert.Equal("Code field from A.", SummaryText(AssemblyDocumentationProvider.ResolveSymbol(codeField)))
        Assert.Equal("Title prop from A.", SummaryText(AssemblyDocumentationProvider.ResolveSymbol(titleProp)))
        Assert.Equal("Echo method from A.", SummaryText(AssemblyDocumentationProvider.ResolveSymbol(echoMethod)))
        Assert.Equal("Updated event from A.", SummaryText(AssemblyDocumentationProvider.ResolveSymbol(updatedEvent)))

        // Legacy ImportedTypeSymbol path (migrated off `.ClrType` onto `.Type`) also resolves XML docs.
        Assert.True(resolverA.TryResolveType("XmlIso5144.Service`1", out var legacyServiceType))
        let legacySym = ImportedTypeSymbol.GetWithoutNullability(legacyServiceType, NullabilityFreeReason.TypeStructure)
        Assert.Equal("Summary from A.", SummaryText(AssemblyDocumentationProvider.ResolveSymbol(legacySym)))
    }

    // -------------------------------------------------------------------------
    // 4. End-to-end mlc / handles / compare PE parity + ADR-0154 witness
    //    (including default-references Compilation(tree) lowering path)
    // -------------------------------------------------------------------------

    @Fact
    func EndToEnd_SemanticModel_And_Emit_Mlc_Handles_Compare_PeParity_With_Witness() {
        using let fixture = CSharpFixture(
            "#nullable enable\n" +
                "namespace Parity6g5144 {\n" +
                "    public class Counter {\n" +
                "        public int Value { get; private set; }\n" +
                "        public Counter(int initial) { Value = initial; }\n" +
                "        public virtual int Bump(int delta) { Value += delta; return Value; }\n" +
                "    }\n" +
                "}\n",
            assemblyName: "Parity6g5144Lib"
        )

        let BuildSource = (delta int32) -> "package Parity6gConsumer\n" +
            "import System\n" +
            "import Parity6g5144\n" +
            "public class LocalCounter : Counter {\n" +
            "    public init(start int32) : base(start) {}\n" +
            "    public override func Bump(d int32) int32 { return base.Bump(d + $delta) }\n" +
            "}\n" +
            "public func Run(seed int32) string {\n" +
            "    let c = LocalCounter(seed)\n" +
            "    let next = c.Bump(2)\n" +
            "    let fn = () -> next + 1\n" +
            "    return \"v=\" + fn().ToString()\n" +
            "}\n"

        let source = BuildSource(3)
        let mutantSource = BuildSource(4)

        var mlcBytes = Array.Empty[uint8]()
        var handlesBytes = Array.Empty[uint8]()
        var compareBytes = Array.Empty[uint8]()
        var witnessBytes = Array.Empty[uint8]()

        {
            using let _ = MetadataModel.Override(MetadataModelMode.Mlc)
            using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            mlcBytes = EmitDeterministicBytes(source, resolver, "Parity6gConsumer")
        }
        {
            using let _ = MetadataModel.Override(MetadataModelMode.Handles)
            using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            Assert.NotNull(resolver.ImageSet)
            handlesBytes = EmitDeterministicBytes(source, resolver, "Parity6gConsumer")
            witnessBytes = EmitDeterministicBytes(mutantSource, resolver, "Parity6gConsumer")
        }
        {
            using let _ = MetadataModel.Override(MetadataModelMode.Compare)
            using let measurements = CompilationMeasurements.Start("parity-6g")
            using let resolver = ReferenceResolver.WithReferences([]string{fixture.AssemblyPath})
            Assert.NotNull(resolver.ImageSet)
            compareBytes = EmitDeterministicBytes(source, resolver, "Parity6gConsumer")
            Assert.Equal(0, measurements.GetCounter(MetadataModelComparison.CounterName))
        }

        Assert.NotEmpty(mlcBytes)
        Assert.Equal(mlcBytes, handlesBytes)
        Assert.Equal(SHA256.HashData(mlcBytes), SHA256.HashData(handlesBytes))
        Assert.Equal(SHA256.HashData(mlcBytes), SHA256.HashData(compareBytes))
        Assert.NotEqual(handlesBytes, witnessBytes)
        Assert.NotEqual(SHA256.HashData(handlesBytes), SHA256.HashData(witnessBytes))

        // Regression test for Compilation.gs reusing GlobalScope.References in lowering:
        // a Compilation(tree) with References == nil emits byte-identically under mlc and handles.
        let standalone = "package Standalone6g\n" +
            "public func Format(n int32) string {\n" +
            "    let k = () -> n + 1\n" +
            "    return \"n=\" + k().ToString()\n" +
            "}\n"
        var defaultMlc = Array.Empty[uint8]()
        var defaultHandles = Array.Empty[uint8]()
        {
            using let _ = MetadataModel.Override(MetadataModelMode.Mlc)
            defaultMlc = EmitStandaloneDeterministicBytes(standalone, "Standalone6g")
        }
        {
            using let _ = MetadataModel.Override(MetadataModelMode.Handles)
            defaultHandles = EmitStandaloneDeterministicBytes(standalone, "Standalone6g")
        }
        Assert.NotEmpty(defaultMlc)
        Assert.Equal(defaultMlc, defaultHandles)
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    shared {
        private let DotClrTypePattern Regex = Regex("\\.ClrType\\b", RegexOptions.Compiled)
        private let PatternClrTypePattern Regex = Regex("\\bClrType\\s*:", RegexOptions.Compiled)

        private func RequireType(module MetadataModule, fullName string) MetadataTypeSymbol {
            Assert.True(
                module.TryGetDefinition(fullName, out var handle),
                "Type '$fullName' not found in ${module.Identity.Name}"
            )
            return module.GetTypeSymbol(handle)
        }

        private func MakeSourceClass(
            name string,
            importedBase TypeSymbol? = nil,
            packageName string = "Test5144"
        ) StructSymbol {
            let tree = SyntaxTree.Parse(SourceText.From("package $packageName\nclass $name {}\n", "test.gs"))
            let decl = tree.Root.Members.OfType[StructDeclarationSyntax]().First()
            let sym = StructSymbol(
                name,
                ImmutableArray[FieldSymbol].Empty,
                Accessibility.Public,
                decl,
                packageName,
                isData: false,
                isInline: false,
                isClass: true
            )
            if importedBase != nil {
                sym.SetImportedBaseType(importedBase)
            }
            return sym
        }

        private func MakeSourceInterface(
            name string,
            baseClrInterfaces ImmutableArray[TypeSymbol],
            packageName string = "Test5144"
        ) InterfaceSymbol {
            let tree = SyntaxTree.Parse(SourceText.From("package $packageName\ninterface $name {}\n", "iface.gs"))
            let decl = tree.Root.Members.OfType[InterfaceDeclarationSyntax]().First()
            let sym = InterfaceSymbol(name, Accessibility.Public, decl, packageName)
            sym.SetBaseClrInterfaces(baseClrInterfaces)
            return sym
        }

        private func SummaryText(doc DocumentationComment?) string {
            Assert.NotNull(doc)
            let sb = StringBuilder()
            for inline in doc!!.Summary {
                if inline is DocInline.Text text {
                    sb.Append(text.Value)
                }
            }
            return sb.ToString().Trim()
        }

        private func EmitDeterministicBytes(source string, resolver ReferenceResolver, assemblyName string) []uint8 {
            let tree = SyntaxTree.Parse(SourceText.From(source, "$assemblyName.gs"))
            using let compilation = Compilation(resolver, ownsReferences: false, tree)
            using let stream = MemoryStream()
            let result = compilation.Emit(
                peStream: stream,
                pdbStream: nil,
                refStream: nil,
                assemblyName: assemblyName,
                assemblyVersion: "1.0.0.0"
            )
            Assert.True(
                result.Success,
                string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}"))
            )
            return stream.ToArray()
        }

        private func EmitStandaloneDeterministicBytes(source string, assemblyName string) []uint8 {
            let tree = SyntaxTree.Parse(SourceText.From(source, "$assemblyName.gs"))
            using let compilation = Compilation(tree)
            using let stream = MemoryStream()
            let result = compilation.Emit(
                peStream: stream,
                pdbStream: nil,
                refStream: nil,
                assemblyName: assemblyName,
                assemblyVersion: "1.0.0.0"
            )
            Assert.True(
                result.Success,
                string.Join("\n", result.Diagnostics.Select((d Diagnostic) -> "${d.Id}: ${d.Message}"))
            )
            return stream.ToArray()
        }

        private func ScanFileForClrType(file string, offenders List[string]) {
            let relative = TestSource.RelativeStem(file)
            let lines = File.ReadAllLines(file)
            var inBlockComment = false
            for var i = 0; i < lines.Length; i++ {
                let code = StripCommentsAndStrings(lines[i], ref inBlockComment)
                if DotClrTypePattern.IsMatch(code) || PatternClrTypePattern.IsMatch(code) {
                    offenders.Add("$relative:${i + 1}: ${lines[i].Trim()}")
                }
            }
        }

        private func StripCommentsAndStrings(line string, ref inBlockComment bool) string {
            let sb = StringBuilder(line.Length)
            var i = 0
            while i < line.Length {
                if inBlockComment {
                    if i + 1 < line.Length && line[i] == '*' && line[i + 1] == '/' {
                        inBlockComment = false
                        i += 2
                    } else {
                        i++
                    }
                    continue
                }
                if i + 1 < line.Length && line[i] == '/' && line[i + 1] == '/' {
                    break
                }
                if i + 1 < line.Length && line[i] == '/' && line[i + 1] == '*' {
                    inBlockComment = true
                    i += 2
                    continue
                }
                if line[i] == '"' {
                    i++
                    while i < line.Length {
                        if line[i] == '\\' && i + 1 < line.Length {
                            i += 2
                            continue
                        }
                        if line[i] == '"' {
                            i++
                            break
                        }
                        i++
                    }
                    sb.Append(' ')
                    continue
                }
                sb.Append(line[i])
                i++
            }
            return sb.ToString()
        }
    }
}
