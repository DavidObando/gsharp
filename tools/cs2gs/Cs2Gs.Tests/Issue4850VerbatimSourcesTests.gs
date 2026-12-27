// <copyright file="Issue4850VerbatimSourcesTests.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package Cs2Gs.Tests

import GSharp.IO
import Cs2Gs.Pipeline
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Threading.Tasks
import Xunit

/// Issues #4850 and #4852: every `.cs` file a project references is
/// translated, copied verbatim, or reported (never silently rewritten or
/// dropped), and the build-output root `out/` is never source or an app.
class Issue4850VerbatimSourcesTests : IDisposable {
    private let root string

    init() {
        this.root = Path.Combine(Path.GetTempPath(), "cs2gs-4850-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(this.root)
    }

    func Dispose() {
        try {
            Directory.Delete(this.root, recursive: true)
        } catch (IOException) {
            /* The test result does not depend on deleting its temporary directory. */
        } catch (UnauthorizedAccessException) {
            /* Keep the test result if permissions prevent removing its files. */
        }
    }

    @Fact
    func DataAndForeignCompileSources_AreVerbatim_AndCompiledSourcesAreNot() {
        this.WriteRepository()
        let verbatim = RepositoryVerbatimSources.Compute(this.root, this.Inventory())
        Assert.Equal(
            []string{"Tests/Fixtures/Data.cs", "Tests/Fixtures/Nested/Deep.cs", "foreign/ThisAssembly.cs"},
            RepositoryPathTexts.Values(verbatim).OrderBy((path string) -> path, StringComparer.Ordinal).ToArray()
        )
    }

    @Fact
    func Prepare_CopiesVerbatimSources_AndOrphanStepDoesNotTranslateThem() {
        this.WriteRepository()
        let destination = Path.Combine(Path.GetTempPath(), "cs2gs-4850-out-" + Guid.NewGuid().ToString("N"))
        try {
            let files = RepositoryMirror.Prepare(this.root, destination)
            let failures = RepositoryOrphanSourceTranslator.TranslateMissing(this.root, destination, files)
            Assert.Empty(failures)
            Assert.Equal(
                File.ReadAllText(Path.Combine(this.root, "foreign", "ThisAssembly.cs")),
                File.ReadAllText(Path.Combine(destination, "foreign", "ThisAssembly.cs"))
            )
            Assert.True(File.Exists(Path.Combine(destination, "Tests", "Fixtures", "Nested", "Deep.cs")))
            Assert.False(File.Exists(Path.Combine(destination, "foreign", "ThisAssembly.gs")))
            Assert.False(File.Exists(Path.Combine(destination, "Tests", "Fixtures", "Data.gs")))
            // Compiled sources are still translated, never copied.
            Assert.False(File.Exists(Path.Combine(destination, "Tests", "Program.cs")))
            Assert.True(File.Exists(Path.Combine(destination, "Tests", "Program.gs")))
        } finally {
            if Directory.Exists(destination) {
                Directory.Delete(destination, recursive: true)
            }
        }
    }

    @Fact
    func ValidateCompleted_ExpectsVerbatimCopy_AndRejectsItsMissingTwin() {
        this.WriteRepository()
        let destination = Path.Combine(Path.GetTempPath(), "cs2gs-4850-out-" + Guid.NewGuid().ToString("N"))
        try {
            let files = RepositoryMirror.Prepare(this.root, destination)
            RepositoryOrphanSourceTranslator.TranslateMissing(this.root, destination, files)
            let additional = RepositoryPathTexts.Of(
                "Tests/Tests.gsproj",
                "foreign/foreign.gsproj",
                DirectoryInfo(this.root).Name + ".slnx"
            )
            for path in additional {
                Directory.CreateDirectory(Path.GetDirectoryName(path.LocationIn(destination))!!)
                File.WriteAllText(path.LocationIn(destination), "<Project />")
            }
            RepositoryMirror.ValidateCompleted(this.root, destination, files, additional)
            File.Delete(Path.Combine(destination, "foreign", "ThisAssembly.cs"))
            let ex = Assert.Throws[InvalidOperationException](
                () -> RepositoryMirror.ValidateCompleted(this.root, destination, files, additional)
            )
            Assert.Contains("ThisAssembly.cs", ex.Message)
        } finally {
            if Directory.Exists(destination) {
                Directory.Delete(destination, recursive: true)
            }
        }
    }

    @Fact
    func SourceCompiledByTranslatedProjectAndReferencedAsData_IsBothTranslatedAndCopied() {
        this.Write(
            "a/a.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><ItemGroup><Content Include=\"Shared.cs\" /></ItemGroup></Project>"
        )
        this.Write("a/Shared.cs", "namespace N { public static class S { public static int V = 1; } }")
        let verbatim = RepositoryVerbatimSources.Compute(this.root, this.Inventory())
        Assert.Equal([]string{"a/Shared.cs"}, RepositoryPathTexts.Values(verbatim))
    }

    @Fact
    func UnresolvableIncludeThatCouldNameCSharp_IsReported() {
        this.Write(
            "a/a.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><ItemGroup><None Include=\"$$(SomeDir)/**/*.cs\" /></ItemGroup></Project>"
        )
        this.Write("a/X.cs", "class X {}")
        let warnings = List[string]()
        let verbatim = RepositoryVerbatimSources.Compute(this.root, this.Inventory(), warnings)
        Assert.Empty(verbatim)
        Assert.Contains("a/a.csproj", Assert.Single(warnings))
        Assert.Contains("$$(SomeDir)/**/*.cs", warnings[0])
    }

    @Fact
    func OutDirectory_IsNeverInventoriedDiscoveredOrMirrored() {
        this.Write("src/App/App.csproj", "<Project Sdk=\"Microsoft.NET.Sdk\" />")
        this.Write("src/App/Program.cs", "class P {}")
        this.Write("out/scratch/ildump/ildump.csproj", "<Project Sdk=\"Microsoft.NET.Sdk\" />")
        this.Write("out/scratch/ildump/Program.cs", "class Q {}")
        this.Write("out/obj/App/Debug/AssemblyAttributes.cs", "class R {}")
        let inventory = RepositoryFileInventory.Enumerate(this.root)
        let apps = RepositoryDiscovery.Discover(this.root)
        Assert.DoesNotContain(inventory, (path RelativePath) -> path.IsUnder(RepositoryPaths.PathOf("out")))
        Assert.Equal(
            []string{"src/App/App.csproj"},
            apps.Select((app CorpusApp) -> app.RelativeProjectPath!!.Value).ToArray()
        )
    }

    @Fact
    func NestedDirectoryNamedOut_IsStillSource() {
        this.Write("src/out/Keep.cs", "class K {}")
        this.Write("src/App/App.csproj", "<Project Sdk=\"Microsoft.NET.Sdk\" />")
        Assert.Contains(RepositoryPaths.PathOf("src/out/Keep.cs"), RepositoryFileInventory.Enumerate(this.root))
    }

    @Fact
    func LaterIncludeReAddsWhatAnEarlierRemoveTook_AndLaterRemoveWins() {
        this.Write(
            "a/a.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><ItemGroup>" +
                "<None Remove=\"Readded.cs\" /><None Include=\"Readded.cs\" />" +
                "<None Include=\"Removed.cs\" /><None Remove=\"Removed.cs\" />" +
                "</ItemGroup></Project>"
        )
        this.Write("a/Readded.cs", "class A {}")
        this.Write("a/Removed.cs", "class B {}")
        let verbatim = RepositoryVerbatimSources.Compute(this.root, this.Inventory())
        Assert.Equal([]string{"a/Readded.cs"}, RepositoryPathTexts.Values(verbatim))
    }

    @Fact
    func DirectoryAnchors_ResolveRelativeToTheProjectOnce() {
        this.Write(
            "a/a.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><ItemGroup>" +
                "<None Include=\"$$(MSBuildThisFileDirectory)Data.cs\" />" +
                "<None Include=\"$$(MSBuildProjectDirectory)\\Other.cs\" />" +
                "</ItemGroup></Project>"
        )
        this.Write("a/Data.cs", "class A {}")
        this.Write("a/Other.cs", "class B {}")
        let warnings = List[string]()
        let verbatim = RepositoryVerbatimSources.Compute(this.root, this.Inventory(), warnings)
        Assert.Equal(
            []string{"a/Data.cs", "a/Other.cs"},
            RepositoryPathTexts.Values(verbatim).OrderBy((p string) -> p, StringComparer.Ordinal).ToArray()
        )
        Assert.Empty(warnings)
    }

    @Fact
    func PlatformSpelledInventory_StillMatches() {
        this.Write(
            "a/a.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><ItemGroup><None Include=\"Fixtures\\**\\*\" /></ItemGroup></Project>"
        )
        this.Write("a/Fixtures/Data.cs", "class A {}")
        let inventory = RepositoryPathTexts.Of(Path.Combine("a", "a.csproj"), Path.Combine("a", "Fixtures", "Data.cs"))
        let verbatim = RepositoryVerbatimSources.Compute(this.root, inventory)
        Assert.Equal([]string{"a/Fixtures/Data.cs"}, RepositoryPathTexts.Values(verbatim))
    }

    @Fact
    func ExcludeOnALaterInclude_DoesNotUnreferenceAnEarlierOne() {
        this.Write(
            "a/a.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><ItemGroup>" +
                "<None Include=\"Data.cs\" /><None Include=\"*.cs\" Exclude=\"Data.cs\" />" +
                "</ItemGroup></Project>"
        )
        this.Write("a/Data.cs", "class A {}")
        this.Write("a/Other.cs", "class B {}")
        let verbatim = RepositoryVerbatimSources.Compute(this.root, this.Inventory())
        Assert.Equal(
            []string{"a/Data.cs", "a/Other.cs"},
            RepositoryPathTexts.Values(verbatim).OrderBy((p string) -> p, StringComparer.Ordinal).ToArray()
        )
    }

    @Fact
    func ConditionalOrTargetRemove_DoesNotClearAReference() {
        this.Write(
            "a/a.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><ItemGroup>" +
                "<None Include=\"A.cs\" /><None Remove=\"A.cs\" Condition=\"'false' == 'true'\" />" +
                "<None Include=\"B.cs\" /></ItemGroup>" +
                "<ItemGroup Condition=\"'false' == 'true'\"><None Remove=\"B.cs\" /></ItemGroup>" +
                "<ItemGroup><None Include=\"C.cs\" /></ItemGroup>" +
                "<Target Name=\"T\"><ItemGroup><None Remove=\"C.cs\" /></ItemGroup></Target></Project>"
        )
        this.Write("a/A.cs", "class A {}")
        this.Write("a/B.cs", "class B {}")
        this.Write("a/C.cs", "class C {}")
        let verbatim = RepositoryVerbatimSources.Compute(this.root, this.Inventory())
        Assert.Equal(
            []string{"a/A.cs", "a/B.cs", "a/C.cs"},
            RepositoryPathTexts.Values(verbatim).OrderBy((p string) -> p, StringComparer.Ordinal).ToArray()
        )
    }

    @Fact
    func ConditionalInclude_IsBothCopiedAndTranslatedByOrphanStep_AndValidated() {
        this.Write(
            "a/a.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><ItemGroup>" +
                "<None Include=\"Cond.cs\" Condition=\"'false' == 'true'\" />" +
                "</ItemGroup></Project>"
        )
        this.Write("a/Cond.cs", "namespace N { public static class Cond { public static int V() => 1; } }")
        let destination = Path.Combine(Path.GetTempPath(), "cs2gs-4867-out-" + Guid.NewGuid().ToString("N"))
        try {
            let files = RepositoryMirror.Prepare(this.root, destination)
            let failures = RepositoryOrphanSourceTranslator.TranslateMissing(this.root, destination, files)
            Assert.Empty(failures)
            Assert.True(File.Exists(Path.Combine(destination, "a", "Cond.cs")))
            Assert.True(File.Exists(Path.Combine(destination, "a", "Cond.gs")))
            let additional = RepositoryPathTexts.Of("a/a.gsproj", DirectoryInfo(this.root).Name + ".slnx")
            for path in additional {
                Directory.CreateDirectory(Path.GetDirectoryName(path.LocationIn(destination))!!)
                File.WriteAllText(path.LocationIn(destination), "<Project />")
            }
            RepositoryMirror.ValidateCompleted(this.root, destination, files, additional)
        } finally {
            if Directory.Exists(destination) {
                Directory.Delete(destination, recursive: true)
            }
        }
    }

    @Fact
    func CrossDocumentRemove_CanonicalImports_NearestDirectoryBuild_AndWildcardImport() {
        this.Write(
            "Directory.Build.props",
            "<Project><ItemGroup><None Include=\"RootOnly.cs\" /></ItemGroup></Project>"
        )
        this.Write("a/Directory.Build.props", "<Project><Import Project=\"../shared/*.props\" /></Project>")
        this.Write(
            "shared/common.props",
            "<Project><ItemGroup><None Include=\"Kept.cs\" /><None Include=\"RemovedByProject.cs\" /></ItemGroup></Project>"
        )
        this.Write(
            "other/common.props",
            "<Project><ItemGroup><None Include=\"WrongSameName.cs\" /></ItemGroup></Project>"
        )
        this.Write(
            "a/a.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><ItemGroup><None Remove=\"RemovedByProject.cs\" /></ItemGroup></Project>"
        )
        this.Write("a/RootOnly.cs", "class R {}")
        this.Write("a/Kept.cs", "class K {}")
        this.Write("a/RemovedByProject.cs", "class X {}")
        this.Write("a/WrongSameName.cs", "class W {}")
        let verbatim = RepositoryVerbatimSources.Compute(this.root, this.Inventory())
        Assert.Equal([]string{"a/Kept.cs"}, RepositoryPathTexts.Values(verbatim))
    }

    @Fact
    func UnresolvableExtensionlessWildcard_WarnsWhilePublishDirDoesNot() {
        this.Write(
            "a/a.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><ItemGroup>" +
                "<None Include=\"$$(SomeDir)/**/*\" />" +
                "<_Payload Include=\"$$(PublishDir)**/*\" />" +
                "</ItemGroup></Project>"
        )
        this.Write("a/X.cs", "class X {}")
        let warnings = List[string]()
        let _ = RepositoryVerbatimSources.Compute(this.root, this.Inventory(), warnings)
        Assert.Contains("$$(SomeDir)/**/*", Assert.Single(warnings), StringComparison.Ordinal)
    }

    @Fact
    func ConditionalImportOrImportGroup_PropagatesConditionToImportedRemoveAndInclude() {
        this.Write(
            "a/a.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\">" +
                "<ItemGroup><None Include=\"Data.cs\" /></ItemGroup>" +
                "<Import Project=\"../shared/remove.props\" Condition=\"'false' == 'true'\" />" +
                "<ImportGroup Condition=\"'false' == 'true'\"><Import Project=\"../shared/include.props\" /></ImportGroup>" +
                "</Project>"
        )
        this.Write("shared/remove.props", "<Project><ItemGroup><None Remove=\"Data.cs\" /></ItemGroup></Project>")
        this.Write("shared/include.props", "<Project><ItemGroup><None Include=\"CondData.cs\" /></ItemGroup></Project>")
        this.Write("a/Data.cs", "class D {}")
        this.Write("a/CondData.cs", "class C {}")
        let inv = this.Inventory()
        let verbatim = RepositoryVerbatimSources.Compute(this.root, inv)
        let copyAndTranslate = RepositoryVerbatimSources.ComputeCopyAndTranslate(this.root, inv)
        Assert.Equal(
            []string{"a/CondData.cs", "a/Data.cs"},
            RepositoryPathTexts.Values(verbatim).OrderBy((p string) -> p, StringComparer.Ordinal).ToArray()
        )
        Assert.Equal([]string{"a/CondData.cs"}, RepositoryPathTexts.Values(copyAndTranslate))
    }

    @Fact
    func RootedImportUnderSourceRoot_ResolvesToSharedProps() {
        let rootedImport = Path.Combine(this.root, "shared", "common.props")
        this.Write(
            "a/a.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><Import Project=\"" + rootedImport + "\" /></Project>"
        )
        this.Write("shared/common.props", "<Project><ItemGroup><None Include=\"Data.cs\" /></ItemGroup></Project>")
        this.Write("a/Data.cs", "class D {}")
        let verbatim = RepositoryVerbatimSources.Compute(this.root, this.Inventory())
        Assert.Equal([]string{"a/Data.cs"}, RepositoryPathTexts.Values(verbatim))
    }

    @Fact
    func RootedImportSeparatedByBackslash_ResolvesToSharedProps() {
        this.Write(
            "a/a.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><Import Project=\"" + this.root + "/shared\\common.props\" /></Project>"
        )
        this.Write("shared/common.props", "<Project><ItemGroup><None Include=\"Data.cs\" /></ItemGroup></Project>")
        this.Write("a/Data.cs", "class D {}")
        let verbatim = RepositoryVerbatimSources.Compute(this.root, this.Inventory())
        Assert.Equal([]string{"a/Data.cs"}, RepositoryPathTexts.Values(verbatim))
    }

    @Fact
    func UnresolvableIncludeInSharedFile_IsReportedOnceWithTheInventorySpelling() {
        this.Write(
            "a/a.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><Import Project=\"../shared/common.props\" /></Project>"
        )
        this.Write(
            "b/b.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><Import Project=\"../shared/COMMON.props\" /></Project>"
        )
        this.Write(
            "shared/common.props",
            "<Project><ItemGroup><None Include=\"$$(SomeDir)/Data.cs\" /></ItemGroup></Project>"
        )
        this.Write("a/X.cs", "class X {}")
        let warnings = List[string]()
        RepositoryVerbatimSources.Compute(this.root, this.Inventory(), warnings)
        Assert.Contains("'shared/common.props'", Assert.Single(warnings), StringComparison.Ordinal)
    }

    @Fact
    func FileBasedDotnetRunHelper_IsVerbatim_WithoutMisclassifyingUnrelatedProgramCs() {
        this.Write(
            "build/test-selfhost-stage2.py",
            "fixture = \"Program.cs\"\n" +
                "subprocess.run([\"dotnet\", \"run\", str(REPO / \"build\" / \"selfhost\" / \"PeBodyMutations.cs\")])\n"
        )
        this.Write("build/selfhost/PeBodyMutations.cs", "class M {}")
        this.Write("orphan/Program.cs", "class P {}")
        let verbatim = RepositoryVerbatimSources.Compute(this.root, this.Inventory())
        Assert.Equal([]string{"build/selfhost/PeBodyMutations.cs"}, RepositoryPathTexts.Values(verbatim))
    }

    @Fact
    func CompileItemsOfASharedFileImportedByAGsproj_ResolveAgainstTheImporterOrTheFile() {
        this.Write(
            "g/g.gsproj",
            "<Project Sdk=\"Gsharp.NET.Sdk\"><Import Project=\"..\\shared\\shared.props\" /></Project>"
        )
        this.Write(
            "shared/shared.props",
            "<Project><ItemGroup><Compile Include=\"Foreign.cs\" />" +
                "<Compile Include=\"$$(MSBuildThisFileDirectory)Anchored.cs\" /></ItemGroup></Project>"
        )
        this.Write("g/Foreign.cs", "class F {}")
        this.Write("shared/Anchored.cs", "class A {}")
        this.Write("shared/unrelated.props", "<Project><ItemGroup><Compile Include=\"Own.cs\" /></ItemGroup></Project>")
        this.Write("shared/Own.cs", "class O {}")
        let verbatim = RepositoryVerbatimSources.Compute(this.root, this.Inventory())
        Assert.Equal(
            []string{"g/Foreign.cs", "shared/Anchored.cs"},
            RepositoryPathTexts.Values(verbatim).OrderBy((p string) -> p, StringComparer.Ordinal).ToArray()
        )
    }

    @Fact
    func CompileItemsOfATransitivelyImportedSharedFile_AreVerbatim() {
        this.Write("g/g.gsproj", "<Project Sdk=\"Gsharp.NET.Sdk\"><Import Project=\"..\\shared\\a.props\" /></Project>")
        this.Write("shared/a.props", "<Project><Import Project=\"b.props\" /></Project>")
        this.Write("shared/b.props", "<Project><ItemGroup><Compile Include=\"Foreign.cs\" /></ItemGroup></Project>")
        this.Write("g/Foreign.cs", "class F {}")
        let verbatim = RepositoryVerbatimSources.Compute(this.root, this.Inventory())
        Assert.Equal([]string{"g/Foreign.cs"}, RepositoryPathTexts.Values(verbatim))
    }

    @Fact
    func Update_NeverMakesAFileReferenced() {
        this.Write(
            "a/a.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><ItemGroup>" +
                "<Compile Remove=\"Data.cs\" /><None Update=\"Data.cs\" CopyToOutputDirectory=\"Always\" />" +
                "</ItemGroup></Project>"
        )
        this.Write("a/Data.cs", "class A {}")
        Assert.Empty(RepositoryVerbatimSources.Compute(this.root, this.Inventory()))
    }

    @Fact
    func CompileItemsOfADirectoryBuildFileOverAGsproj_AreVerbatim() {
        this.Write(
            "Directory.Build.targets",
            "<Project><ItemGroup><Compile Include=\"Foreign.cs\" /></ItemGroup></Project>"
        )
        this.Write("g/Foreign.cs", "class F {}")
        this.Write("g/g.gsproj", "<Project Sdk=\"Gsharp.NET.Sdk\" />")
        let verbatim = RepositoryVerbatimSources.Compute(this.root, this.Inventory())
        Assert.Equal([]string{"g/Foreign.cs"}, RepositoryPathTexts.Values(verbatim))
    }

    @Fact
    func NonCompileItemsOfASharedFileImportedByACsproj_AreVerbatim_AndUnimportedFilesAreIgnored() {
        this.Write(
            "a/a.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><Import Project=\"..\\shared\\shared.props\" /></Project>"
        )
        this.Write(
            "shared/shared.props",
            "<Project><ItemGroup><None Include=\"Fixture.cs\" /><Compile Include=\"Own.cs\" /></ItemGroup></Project>"
        )
        this.Write("a/Fixture.cs", "class F {}")
        this.Write("a/Own.cs", "class O {}")
        this.Write("shared/unused.props", "<Project><ItemGroup><None Include=\"Unused.cs\" /></ItemGroup></Project>")
        this.Write("shared/Unused.cs", "class U {}")
        let verbatim = RepositoryVerbatimSources.Compute(this.root, this.Inventory())
        Assert.Equal([]string{"a/Fixture.cs"}, RepositoryPathTexts.Values(verbatim))
    }

    @Fact
    func FilesImportedByADirectoryBuildFile_AreReachableFromProjectsBelow() {
        this.Write("Directory.Build.props", "<Project><Import Project=\"build/common.props\" /></Project>")
        this.Write("build/common.props", "<Project><ItemGroup><Compile Include=\"Foreign.cs\" /></ItemGroup></Project>")
        this.Write("g/Foreign.cs", "class F {}")
        this.Write("g/g.gsproj", "<Project Sdk=\"Gsharp.NET.Sdk\" />")
        let verbatim = RepositoryVerbatimSources.Compute(this.root, this.Inventory())
        Assert.Equal([]string{"g/Foreign.cs"}, RepositoryPathTexts.Values(verbatim))
    }

    @Fact
    func SharedCompileItems_OnlyApplyToGsharpImporters_AndAnchoredIncludesToTheFile() {
        this.Write(
            "g/g.gsproj",
            "<Project Sdk=\"Gsharp.NET.Sdk\"><Import Project=\"..\\shared\\shared.props\" /></Project>"
        )
        this.Write(
            "c/c.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><Import Project=\"..\\shared\\shared.props\" /></Project>"
        )
        this.Write(
            "shared/shared.props",
            "<Project><ItemGroup><Compile Include=\"Foreign.cs\" />" +
                "<Compile Include=\"$$(MSBuildThisFileDirectory)Anchored.cs\" />" +
                "<None Include=\"Data.cs\" /></ItemGroup></Project>"
        )
        this.Write("g/Foreign.cs", "class A {}")
        this.Write("c/Foreign.cs", "class B {}")
        this.Write("shared/Anchored.cs", "class C {}")
        this.Write("g/Anchored.cs", "class D {}")
        this.Write("g/Data.cs", "class E {}")
        this.Write("c/Data.cs", "class F {}")
        let verbatim = RepositoryVerbatimSources.Compute(this.root, this.Inventory())
        Assert.Equal(
            []string{"c/Data.cs", "g/Data.cs", "g/Foreign.cs", "shared/Anchored.cs"},
            RepositoryPathTexts.Values(verbatim).OrderBy((p string) -> p, StringComparer.Ordinal).ToArray()
        )
    }

    @Fact
    func SharedFileWithNoGsprojImporter_KeepsItsCompileItemsTranslated() {
        this.Write(
            "Directory.Build.targets",
            "<Project><ItemGroup><Compile Include=\"Own.cs\" /></ItemGroup></Project>"
        )
        this.Write("Own.cs", "class O {}")
        this.Write("a/a.csproj", "<Project Sdk=\"Microsoft.NET.Sdk\" />")
        Assert.Empty(RepositoryVerbatimSources.Compute(this.root, this.Inventory()))
    }

    @Fact
    func DataOnlySourceWithAGsTwin_IsNotACollision() {
        this.Write(
            "a/a.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><ItemGroup><Compile Remove=\"Data.cs\" /><None Include=\"Data.cs\" /></ItemGroup></Project>"
        )
        this.Write("a/Data.cs", "class A {}")
        this.Write("a/Data.gs", "package a")
        let destination = Path.Combine(Path.GetTempPath(), "cs2gs-4850-out-" + Guid.NewGuid().ToString("N"))
        try {
            RepositoryMirror.Prepare(this.root, destination)
            Assert.Equal("class A {}", File.ReadAllText(Path.Combine(destination, "a", "Data.cs")))
            Assert.Equal("package a", File.ReadAllText(Path.Combine(destination, "a", "Data.gs")))
        } finally {
            if Directory.Exists(destination) {
                Directory.Delete(destination, recursive: true)
            }
        }
    }

    /// A source that is both compiled and referenced as data must not have its
    /// translation silently overwrite a checked-in same-name `.gs`.
    /// @returns A task representing the asynchronous test.
    @Fact
    async func Pipeline_DualOwnedSourceWithCheckedInGsTwin_FailsInsteadOfOverwriting() {
        let compiler string? = FindCompiler()
        if compiler == nil {
            return
        }
        this.Write(
            "source/src/Widget/Widget.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>" +
                "<ItemGroup><None Include=\"Shared.cs\" /></ItemGroup></Project>"
        )
        this.Write(
            "source/src/Widget/Shared.cs",
            "namespace Widget { public static class Shared { public static int One() => 1; } }"
        )
        this.Write("source/src/Widget/Shared.gs", `package Widget

func checkedIn() {}
`)
        let destination = Path.Combine(this.root, "destination")
        let options = PipelineOptions{
            GscPath: compiler,
            SourceRoot: Path.Combine(this.root, "source"),
            OutputRoot: destination,
            ArtifactRoot: Path.Combine(this.root, "runs"),
            OutputLayout: MigrationOutputLayout.Repository,
            Config: "Release"
        }
        let pipeline = MigrationPipeline(options, []IMigrationStage{TranslateStage()})
        let result = await pipeline.RunAsync(RepositoryDiscovery.Discover(Path.Combine(this.root, "source")))
        Assert.False(result.Succeeded)
        Assert.Contains("checkedIn", File.ReadAllText(Path.Combine(destination, "src", "Widget", "Shared.gs")))
    }

    /// The real repository driver: a source compiled by a translated project AND
    /// referenced as data is translated and copied, and data/foreign inputs are
    /// copied without a translated twin.
    /// @returns A task representing the asynchronous test.
    @Fact
    async func Pipeline_TranslatesCompiledSources_AndCopiesReferencedOnes() {
        let compiler string? = FindCompiler()
        if compiler == nil {
            return
        }
        this.Write(
            "source/src/Widget/Widget.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>" +
                "<ItemGroup><Compile Remove=\"Fixtures\\**\\*.cs\" />" +
                "<None Include=\"Fixtures\\**\\*\" /><None Include=\"Shared.cs\" /></ItemGroup></Project>"
        )
        this.Write(
            "source/src/Widget/Widget.cs",
            "namespace Widget { public static class Answer { public static int Value() => 42; } }"
        )
        this.Write(
            "source/src/Widget/Shared.cs",
            "namespace Widget { public static class Shared { public static int One() => 1; } }"
        )
        this.Write("source/src/Widget/Fixtures/Data.cs", "namespace Fixture { public class Data { } }")
        this.Write(
            "source/samples/Foreign/Foreign.gsproj",
            "<Project Sdk=\"Gsharp.NET.Sdk\"><ItemGroup><Compile Include=\"ThisAssembly.cs\" /></ItemGroup></Project>"
        )
        this.Write("source/samples/Foreign/ThisAssembly.cs", "namespace G { internal static class ThisAssembly { } }")
        let source = Path.Combine(this.root, "source")
        let destination = Path.Combine(this.root, "destination")
        let options = PipelineOptions{
            GscPath: compiler,
            SourceRoot: source,
            OutputRoot: destination,
            ArtifactRoot: Path.Combine(this.root, "runs"),
            OutputLayout: MigrationOutputLayout.Repository,
            Config: "Release"
        }
        let pipeline = MigrationPipeline(options, []IMigrationStage{TranslateStage()})
        let result = await pipeline.RunAsync(RepositoryDiscovery.Discover(source))
        Assert.True(result.Succeeded)
        let widget = Path.Combine(destination, "src", "Widget")
        Assert.True(File.Exists(Path.Combine(widget, "Shared.gs")))
        Assert.Equal(
            File.ReadAllText(Path.Combine(source, "src", "Widget", "Shared.cs")),
            File.ReadAllText(Path.Combine(widget, "Shared.cs"))
        )
        Assert.True(File.Exists(Path.Combine(widget, "Widget.gs")))
        Assert.True(File.Exists(Path.Combine(widget, "Fixtures", "Data.cs")))
        Assert.False(File.Exists(Path.Combine(widget, "Fixtures", "Data.gs")))
        Assert.True(File.Exists(Path.Combine(destination, "samples", "Foreign", "ThisAssembly.cs")))
        Assert.False(File.Exists(Path.Combine(destination, "samples", "Foreign", "ThisAssembly.gs")))
    }

    /// A namespace-split sibling of a translated source must not overwrite a
    /// checked-in file either.
    /// @returns A task representing the asynchronous test.
    @Fact
    async func Pipeline_NamespaceSplitSiblingWithCheckedInGsTwin_FailsInsteadOfOverwriting() {
        let compiler string? = FindCompiler()
        if compiler == nil {
            return
        }
        this.Write(
            "source/src/Widget/Widget.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>"
        )
        this.Write("source/src/Widget/Mixed.cs", `namespace Split { public sealed class Shallow { } }
namespace Split.Deep { public sealed class Deeper { } }
`)
        this.Write("source/src/Widget/Mixed.Deep.gs", `package Split.Deep

func checkedIn() {}
`)
        let destination = Path.Combine(this.root, "destination")
        let options = PipelineOptions{
            GscPath: compiler,
            SourceRoot: Path.Combine(this.root, "source"),
            OutputRoot: destination,
            ArtifactRoot: Path.Combine(this.root, "runs"),
            OutputLayout: MigrationOutputLayout.Repository,
            Config: "Release"
        }
        let pipeline = MigrationPipeline(options, []IMigrationStage{TranslateStage()})
        let result = await pipeline.RunAsync(RepositoryDiscovery.Discover(Path.Combine(this.root, "source")))
        Assert.False(result.Succeeded)
        Assert.Contains("checkedIn", File.ReadAllText(Path.Combine(destination, "src", "Widget", "Mixed.Deep.gs")))
    }

    /// The unresolved-include warning reaches stderr through the real driver.
    /// @returns A task representing the asynchronous test.
    @Fact
    async func Pipeline_ReportsAnUnresolvableCSharpIncludeOnStandardError() {
        let compiler string? = FindCompiler()
        if compiler == nil {
            return
        }
        this.Write(
            "source/src/Widget/Widget.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>" +
                "<ItemGroup><None Include=\"$$(SomeDir)/Data.cs\" /></ItemGroup></Project>"
        )
        this.Write(
            "source/src/Widget/Widget.cs",
            "namespace Widget { public static class Answer { public static int Value() => 42; } }"
        )
        let options = PipelineOptions{
            GscPath: compiler,
            SourceRoot: Path.Combine(this.root, "source"),
            OutputRoot: Path.Combine(this.root, "destination"),
            ArtifactRoot: Path.Combine(this.root, "runs"),
            OutputLayout: MigrationOutputLayout.Repository,
            Config: "Release"
        }
        let pipeline = MigrationPipeline(options, []IMigrationStage{TranslateStage()})
        let originalError = Console.Error
        let captured = StringWriter()
        Console.SetError(captured)
        try {
            await pipeline.RunAsync(RepositoryDiscovery.Discover(Path.Combine(this.root, "source")))
        } finally {
            Console.SetError(originalError)
        }
        let warning = Assert.Single(
            captured.ToString().Split('\n'),
            (line string) -> line.Contains("cannot resolve", StringComparison.Ordinal)
        )
        Assert.Contains("src/Widget/Widget.csproj", warning, StringComparison.Ordinal)
        Assert.Contains("$$(SomeDir)/Data.cs", warning, StringComparison.Ordinal)
    }

    private func Inventory() IReadOnlyList[RelativePath] -> RepositoryFileInventory.Enumerate(this.root)

    private func WriteRepository() {
        this.Write(
            "Tests/Tests.csproj",
            "<Project Sdk=\"Microsoft.NET.Sdk\"><ItemGroup>" +
                "<Compile Remove=\"Fixtures\\**\\*.cs\" />" +
                "<None Include=\"Fixtures\\**\\*\" CopyToOutputDirectory=\"PreserveNewest\" />" +
                "</ItemGroup></Project>"
        )
        this.Write("Tests/Program.cs", "namespace T { public static class Program { public static int Main() => 0; } }")
        this.Write("Tests/Fixtures/Data.cs", "namespace F { public class Data { } }")
        this.Write("Tests/Fixtures/Nested/Deep.cs", "namespace F { public class Deep { } }")
        this.Write(
            "foreign/foreign.gsproj",
            "<Project Sdk=\"Gsharp.NET.Sdk\"><ItemGroup><Compile Include=\"ThisAssembly.cs\" /></ItemGroup></Project>"
        )
        this.Write("foreign/ThisAssembly.cs", "namespace G { internal static class ThisAssembly { } }")
    }

    private func Write(relativePath string, content string) {
        let path = Path.Combine(this.root, relativePath.Replace('/', Path.DirectorySeparatorChar))
        Directory.CreateDirectory(Path.GetDirectoryName(path)!!)
        File.WriteAllText(path, content)
    }

    shared {
        private func FindCompiler() string? {
            var dir DirectoryInfo? = DirectoryInfo(AppContext.BaseDirectory)
            while dir != nil {
                for config in[]string{"Release", "Debug"} {
                    let candidate = Path.Combine(dir.FullName, "out", "bin", config, "Compiler", "gsc.dll")
                    if File.Exists(candidate) {
                        return candidate
                    }
                }
                dir = dir.Parent
            }
            return nil
        }
    }
}
