#!/usr/bin/env python3
"""Regression tests for build/selfhost-pack-stage1.py (issue #4631, C2)."""

from __future__ import annotations

import importlib.util
import io
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location("selfhost_pack_stage1", REPO / "build" / "selfhost-pack-stage1.py")
if SPEC is None or SPEC.loader is None:
    raise RuntimeError("cannot load build/selfhost-pack-stage1.py")
packer = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(packer)

GENERATED = 'Sdk="Gsharp.NET.Sdk/0.4.1129"'


class SdkPublishGraphTests(unittest.TestCase):
    """Run the repository pack targets against a small native SDK graph."""

    def setUp(self) -> None:
        self.workspace = tempfile.TemporaryDirectory()
        self.addCleanup(self.workspace.cleanup)
        self.root = Path(self.workspace.name)
        write(self.root / "Directory.Build.props", """<Project>
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <GsharpCompilerPackageTargetFramework>net10.0</GsharpCompilerPackageTargetFramework>
    <BaseOutputPath>$(MSBuildThisFileDirectory)out/$(Configuration)/</BaseOutputPath>
    <BaseIntermediateOutputPath>$(MSBuildThisFileDirectory)obj/$(MSBuildProjectName)/</BaseIntermediateOutputPath>
    <OutputPath>$(BaseOutputPath)$(MSBuildProjectName)/</OutputPath>
    <AppendTargetFrameworkToOutputPath>false</AppendTargetFrameworkToOutputPath>
    <IntermediateOutputPath Condition="'$(GsharpObjRoot)' != ''">$(GsharpObjRoot)/$(MSBuildProjectName)/</IntermediateOutputPath>
    <NuGetAudit>false</NuGetAudit>
    <RollForward>Major</RollForward>
  </PropertyGroup>
</Project>""")
        write(self.root / "Directory.Build.targets", "<Project/>")
        write(self.root / "Shared/Shared.csproj", '<Project Sdk="Microsoft.NET.Sdk"/>')
        write(self.root / "Shared/Value.cs", "public class Value { public static int Number => 42; }")
        products = {
            "Compiler": "src/Compiler/Compiler.gsproj",
            "Gsfmt.Cli": "src/Formatting/Gsfmt.Cli/Gsfmt.Cli.gsproj",
            "Gsgen.Cli": "tools/gsgen/Gsgen.Cli/Gsgen.Cli.gsproj",
        }
        for name, relative in products.items():
            product = REPO / relative
            imports = [node for node in ET.parse(product).getroot().findall("Import")
                       if node.get("Project", "").endswith("sdk-publish.targets")]
            self.assertEqual(1, len(imports), relative)
            imported = imports[0]
            imported.set("Project", str((product.parent / imported.attrib["Project"]).resolve()))
            import_xml = ET.tostring(imported, encoding="unicode")
            # Keep the product's tool-pack settings: a tool packed by its own Build publishes in that Build (#6826).
            tool_pack = "".join(f"<{node.tag}>{node.text}</{node.tag}>"
                                for node in ET.parse(product).getroot().iter()
                                if node.tag in ("PackAsTool", "GeneratePackageOnBuild", "IsPackable",
                                                "ToolCommandName", "PackageId"))
            write(self.root / f"{name}/{name}.csproj", f"""<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><OutputType>Exe</OutputType><UseAppHost>true</UseAppHost>{tool_pack}</PropertyGroup>
  <ItemGroup>
    <ProjectReference Include="../Shared/Shared.csproj"/>
    <None Include="nested/payload.txt" CopyToOutputDirectory="PreserveNewest" CopyToPublishDirectory="PreserveNewest"/>
    <None Include="de/Tool.resources.dll;fr/Tool.resources.dll" CopyToOutputDirectory="PreserveNewest" CopyToPublishDirectory="PreserveNewest"/>
    <None Include="apphost;nested/apphost" CopyToPublishDirectory="PreserveNewest"/>
  </ItemGroup>
  {import_xml}
  <Target Name="CopyAppHostFixtures" AfterTargets="Build">
    <PropertyGroup>
      <_FixtureAppHost>$(TargetDir)$(TargetName)</_FixtureAppHost>
      <_FixtureAppHost Condition="!Exists('$(_FixtureAppHost)')">$(TargetDir)$(TargetName).exe</_FixtureAppHost>
    </PropertyGroup>
    <Copy SourceFiles="$(_FixtureAppHost)" DestinationFiles="$(MSBuildProjectDirectory)/apphost"/>
    <Copy SourceFiles="$(_FixtureAppHost)" DestinationFiles="$(MSBuildProjectDirectory)/nested/apphost"/>
  </Target>
</Project>""")
            write(self.root / f"{name}/Program.cs", "System.Console.WriteLine(Value.Number);")
            write(self.root / f"{name}/nested/payload.txt", name)
            for culture in ("de", "fr"):
                write(self.root / f"{name}/{culture}/Tool.resources.dll", f"{name}:{culture}")
        source = ET.parse(REPO / "src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj").getroot()
        driver = ET.Element("Project", {"Sdk": "Microsoft.NET.Sdk"})
        properties = ET.SubElement(driver, "PropertyGroup")
        for name, value in (("GeneratePackageOnBuild", "true"), ("IncludeBuildOutput", "false"),
                            ("SuppressDependenciesWhenPacking", "true"),
                            ("TreatWarningsAsErrors", "true"), ("NoPackageAnalysis", "true")):
            ET.SubElement(properties, name).text = value
        references = ET.SubElement(driver, "ItemGroup")
        target_names = ("PackGsharpCompiler", "PackGsharpFormatter", "PackGsgen")
        for name, target_name in zip(("Compiler", "Gsfmt.Cli", "Gsgen.Cli"), target_names):
            child = str(self.root / name / f"{name}.csproj")
            ET.SubElement(references, "ProjectReference", {
                "Include": child, "ReferenceOutputAssembly": "false",
                "SkipGetTargetFrameworkProperties": "true",
            })
            target = source.find(f"./Target[@Name='{target_name}']")
            assert target is not None
            for task in target.findall("MSBuild"):
                if task.get("Targets") == "Publish":
                    task.set("Projects", child)
            driver.append(target)
        producer = source.find("./Target[@Name='_GsharpPackPublishedSdkPayloads']")
        assert producer is not None
        driver.append(producer)
        ET.SubElement(ET.SubElement(driver, "ItemGroup"), "ProjectReferenceTargets",
                      {"Include": "Stage", "Targets": "Build"})
        stage = ET.SubElement(driver, "Target", {
            "Name": "Stage", "DependsOnTargets": "Build;" + ";".join(target_names),
        })
        ET.SubElement(stage, "WriteLinesToFile", {
            "File": "$(MSBuildProjectDirectory)/manifest.txt",
            "Lines": "@(_GsharpCompilerPayload);@(_GsharpFormatterPayload);@(_GsgenPayload)",
            "Overwrite": "true",
        })
        write(self.root / "Driver/Driver.csproj", ET.tostring(driver, encoding="unicode"))

    def dotnet(self, *args: str, success: bool | None = True) -> str:
        env = dict(os.environ, MSBUILDDISABLENODEREUSE="1",
                   DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER="1")
        result = subprocess.run(
            ["dotnet", *args, "-m:1", "-nr:false", "-p:UseSharedCompilation=false"],
            cwd=self.root, env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            timeout=120)
        if success:
            self.assertEqual(0, result.returncode, result.stdout[-12000:])
        elif success is False:
            self.assertNotEqual(0, result.returncode, result.stdout[-12000:])
        return result.stdout

    def stage(self, configuration: str = "Release", *properties: str) -> str:
        return self.dotnet("msbuild", "Driver/Driver.csproj", "-restore", "-graph",
                           "-t:Stage", f"-p:Configuration={configuration}", "-v:normal", *properties)

    def assert_package_paths(self, configuration: str = "Release") -> None:
        packages = list((self.root / f"out/{configuration}/Driver").glob("*.nupkg"))
        self.assertEqual(1, len(packages))
        with zipfile.ZipFile(packages[0]) as archive:
            names = [name for name in archive.namelist() if not name.endswith("/")]
            entries = {packer.entry_name(name): name for name in names}
            self.assertEqual(len(names), len(entries), "duplicate normalized package paths")
            manifest = (self.root / "Driver/manifest.txt").read_text().splitlines()
            for folder, name in (("compiler", "Compiler"), ("formatter", "Gsfmt.Cli"),
                                 ("gsgen", "Gsgen.Cli")):
                published = [Path(line).parent for line in manifest if Path(line).name == name + ".dll"]
                self.assertEqual(1, len(published), manifest)
                expected = {f"tools/{folder}/" + path.relative_to(published[0]).as_posix(): path
                            for path in published[0].rglob("*") if path.is_file()}
                self.assertTrue(expected)
                self.assertEqual(set(expected), {key for key in entries if key.startswith(f"tools/{folder}/")})
                for key, path in expected.items():
                    self.assertEqual(path.read_bytes(), archive.read(entries[key]), key)
                self.assertEqual(name.encode(), archive.read(entries[f"tools/{folder}/nested/payload.txt"]))
                for relative in ("apphost", "nested/apphost"):
                    key = f"tools/{folder}/{relative}"
                    self.assertEqual(1, sum(packer.entry_name(item) == key for item in names))
                    self.assertEqual((self.root / name / relative).read_bytes(),
                                     archive.read(entries[key]))
                    self.assertNotIn(key + "/apphost", entries)
                apphost = self.root / f"out/{configuration}/{name}/{name}"
                if not apphost.exists():
                    apphost = apphost.with_name(name + ".exe")
                self.assertEqual(apphost.read_bytes(),
                                 archive.read(entries[f"tools/{folder}/{apphost.name}"]))
                self.assertNotIn(f"tools/{folder}/{apphost.name}/{apphost.name}", entries)
                for culture in ("de", "fr"):
                    self.assertEqual(f"{name}:{culture}".encode(),
                                     archive.read(entries[f"tools/{folder}/{culture}/Tool.resources.dll"]))
                for suffix in (".dll", ".pdb", ".runtimeconfig.json", ".deps.json"):
                    self.assertIn(f"tools/{folder}/{name}{suffix}", entries)
                self.assertNotIn(f"tools/{folder}/Tool.resources.dll", entries)

    def compiles(self, output: str) -> int:
        # The compiler starts as csc.exe or through dotnet csc.dll; both print the command line, and quote a path with a space.
        return len(re.findall(r' /out:(?:"[^"]+\.dll"|\S+\.dll) ', output))

    def test_cold_changed_noop_and_publish_closure_use_the_reference_build(self) -> None:
        first = self.stage()
        # Shared, three apps, and Driver each compile once, not once per publish graph.
        self.assertEqual(5, self.compiles(first), first)
        self.assertNotIn("staging-obj", first)
        manifest = (self.root / "Driver/manifest.txt").read_text().splitlines()
        self.assertTrue(manifest)
        for name in ("Compiler", "Gsfmt.Cli", "Gsgen.Cli"):
            files = [Path(line) for line in manifest if name in Path(line).parts]
            self.assertTrue(files, manifest)
            names = {path.name for path in files}
            self.assertTrue({f"{name}.dll", f"{name}.pdb", f"{name}.deps.json",
                             f"{name}.runtimeconfig.json", "Shared.dll", "Shared.pdb",
                             "payload.txt"}.issubset(names), names)
            self.assertTrue(all(path.is_file() for path in files))
            payload = next(path for path in files if path.name == "payload.txt")
            self.assertEqual("nested", payload.parent.name)
            self.assertEqual(name, payload.read_text())
        self.assert_package_paths()
        normal = self.root / "out/Release/Shared/Shared.dll"
        before = normal.read_bytes()
        write(self.root / "Shared/Value.cs", "public class Value { public static int Number => 43; }")
        changed = self.stage()
        self.assertNotEqual(before, normal.read_bytes())
        for line in manifest:
            if Path(line).name == "Shared.dll":
                self.assertEqual(normal.read_bytes(), Path(line).read_bytes())
        compiler = next(line for line in manifest if Path(line).name == "Compiler.dll")
        result = subprocess.run(["dotnet", compiler], cwd=self.root, capture_output=True,
                                text=True, timeout=30)
        self.assertEqual(0, result.returncode, result.stderr)
        self.assertEqual("43", result.stdout.strip())
        self.assertNotIn("staging-obj", changed)
        noop = self.stage()
        self.assertNotIn("staging-obj", noop)
        self.assertEqual(0, self.compiles(noop), noop)
        # Remove obsolete publication files without writing into the build output.
        # The packed tool is staged from a folder of its own, as the other products are (#6826).
        obsolete = [Path(line).parent / "obsolete.dll" for line in manifest
                    if Path(line).name in ("Compiler.dll", "Gsfmt.Cli.dll", "Gsgen.Cli.dll")]
        self.assertEqual(3, len(obsolete), manifest)
        for path in obsolete:
            path.write_text("stale")
        self.stage()
        for path in obsolete:
            self.assertFalse(path.exists(), path)
        self.assertFalse((normal.parent / "obsolete.dll").exists())
        flagged = self.stage("Release", "-p:Version=2.0.0")
        self.assertEqual(5, self.compiles(flagged), flagged)
        self.assertNotIn("staging-obj", flagged)
        unchanged = self.stage("Release", "-p:Version=2.0.0")
        self.assertEqual(0, self.compiles(unchanged), unchanged)
        release = normal.read_bytes()
        self.stage("Debug")
        self.assertEqual(release, normal.read_bytes())
        debug = (self.root / "Driver/manifest.txt").read_text().splitlines()
        self.assertTrue(debug)
        self.assertTrue(all("Debug" in Path(line).parts for line in debug), debug)

    def staged_formatter_file(self, name: str) -> Path:
        manifest = [Path(line) for line in (self.root / "Driver/manifest.txt").read_text().splitlines()]
        return next(path for path in manifest if "Gsfmt.Cli" in path.parts and path.name == name)

    def tool_package(self) -> dict[str, bytes]:
        # A build with -o packs into its folder. An isolated publish writes another package under obj.
        package, = (path for path in self.root.rglob("Gsharp.Gsfmt.*.nupkg") if "obj" not in path.relative_to(self.root).parts)
        with zipfile.ZipFile(package) as archive:
            return {packer.entry_name(name).split("/any/", 1)[1]: archive.read(name)
                    for name in archive.namelist() if "/any/" in packer.entry_name(name) and not name.endswith("/")}

    def test_a_tool_that_its_build_packs_is_packed_once_and_keeps_its_publish_folder(self) -> None:
        first = self.stage()
        self.assertEqual(1, len(re.findall(r"^\s*(?:\d+>)?Shared -> ", first, re.MULTILINE)), "the publish builds the references again")
        self.assertEqual(2, len(re.findall(r"^\s*GenerateNuspec:", first, re.MULTILINE)), "the tool and the driver pack once")
        publication = self.root / "out/Release/Gsfmt.Cli/publish"
        records = sorted((self.root / "obj/Gsfmt.Cli/Release").glob("PublishOutputs.*"))
        # The published copy is newer than its source, as after a change to an older version of a package.
        for name in ("user.txt", "Shared.dll"):
            write(publication / name, "stale")
        self.stage()
        self.assertTrue((publication / "user.txt").exists(), "the staging deleted a file of the publish folder")
        self.assertEqual((self.root / "out/Release/Shared/Shared.dll").read_bytes(),
                         self.staged_formatter_file("Shared.dll").read_bytes())
        self.assert_package_paths()
        root = self.staged_formatter_file("Gsfmt.Cli.dll").parent
        staged = {path.relative_to(root).as_posix(): path.read_bytes() for path in root.rglob("*") if path.is_file()}
        package = self.tool_package()
        # Only the package has the settings file. The executable is left out, because a portable tool starts through dotnet.
        self.assertEqual({"DotnetToolSettings.xml"}, set(package) - set(staged), "the tool package holds other files")
        self.assertEqual({"Gsfmt.Cli"}, {name.removesuffix(".exe") for name in set(staged) - set(package)})
        self.assertEqual([], [name for name in staged if name in package and package[name] != staged[name]], "stale files in the tool package")
        self.assertEqual([], list((self.root / "obj/Gsfmt.Cli/Release/tool-publish").iterdir()), "the pack left its folder")
        self.assertEqual(records, sorted((self.root / "obj/Gsfmt.Cli/Release").glob("PublishOutputs.*")), "each pack adds a list of files")

    def test_a_tool_package_does_not_read_the_folder_that_other_callers_clear(self) -> None:
        # The hook runs after the pack has listed its files and before NuGet reads them, as a parallel caller can do.
        write(self.root / "Directory.Build.targets", """<Project>
  <Target Name="OtherCaller" BeforeTargets="GenerateNuspec" Condition="'$(PackAsTool)' == 'true'">
    <RemoveDir Directories="$(IntermediateOutputPath)sdk-publish"/>
  </Target>
</Project>""")
        output = self.dotnet("build", "Gsfmt.Cli/Gsfmt.Cli.csproj", "-c", "Release", success=None)
        self.assertNotIn("Could not find a part of the path", output, "the pack reads a folder that another caller clears")
        self.assertTrue(list(self.root.glob("out/**/Gsharp.Gsfmt.*.nupkg")), output[-12000:])
        self.assertLessEqual({"Gsfmt.Cli.dll", "Shared.dll", "nested/payload.txt"}, set(self.tool_package()))

    def test_each_pack_of_a_tool_publishes_to_a_folder_of_its_own(self) -> None:
        self.dotnet("restore", "Gsfmt.Cli/Gsfmt.Cli.csproj")
        # Both callers pack. In a shared folder, MSBuild would not publish again after the first pack deleted the files.
        write(self.root / "Callers.proj", """<Project><Target Name="Pack">
  <MSBuild Projects="Gsfmt.Cli/Gsfmt.Cli.csproj" Targets="Build" Properties="Configuration=Release"/>
  <ItemGroup><FirstPackage Include="out/**/Gsharp.Gsfmt.*.nupkg"/></ItemGroup>
  <Error Condition="'@(FirstPackage)' == ''" Text="the first caller did not pack"/>
  <Delete Files="@(FirstPackage)"/>
  <MSBuild Projects="Gsfmt.Cli/Gsfmt.Cli.csproj" Targets="Build" Properties="Configuration=Release;GeneratePackageOnBuild=true"/>
</Target></Project>""")
        self.dotnet("msbuild", "Callers.proj", "-t:Pack")
        self.assertLessEqual({"Gsfmt.Cli.dll", "Shared.dll", "nested/payload.txt"}, set(self.tool_package()),
                             "the second pack found no files")

    def test_a_build_of_a_tool_to_a_folder_keeps_the_files_of_the_user(self) -> None:
        note = self.root / "chosen/publish/user.txt"
        write(note, "user content")
        self.dotnet("build", "Gsfmt.Cli/Gsfmt.Cli.csproj", "-c", "Release", "-o", str(self.root / "chosen"))
        self.assertTrue((self.root / "chosen/Gsfmt.Cli.dll").is_file())
        self.assertTrue(note.is_file(), "the build deleted a file of the user")
        self.assertNotIn("user.txt", self.tool_package(), "the build packed a file of the user")

    def test_a_publish_of_a_tool_fills_its_publish_folder(self) -> None:
        output = self.dotnet("publish", "Gsfmt.Cli/Gsfmt.Cli.csproj", "-c", "Release")
        self.assertTrue((self.root / "out/Release/Gsfmt.Cli/publish/Gsfmt.Cli.dll").is_file())
        reported = re.findall(r"Gsfmt\.Cli -> (.+)", output)
        self.assertEqual("publish", Path(reported[-1].strip()).name, "the publish reports another folder")

    def test_a_pack_without_a_packing_build_takes_the_files_of_the_publish(self) -> None:
        write(self.root / "Directory.Build.targets",
              "<Project><PropertyGroup Condition=\"'$(MSBuildProjectName)' == 'Gsfmt.Cli'\"><GeneratePackageOnBuild>false</GeneratePackageOnBuild></PropertyGroup>"
              '<Target Name="Hook" AfterTargets="Publish" Condition="\'$(PackAsTool)\' == \'true\'">'
              '<WriteLinesToFile File="$(PublishDir)hooked.txt" Lines="hooked" Overwrite="true"/></Target></Project>')
        write(self.root / "out/Release/Gsfmt.Cli/publish/user.txt", "user content")
        self.dotnet("pack", "Gsfmt.Cli/Gsfmt.Cli.csproj", "-c", "Release")
        package = self.tool_package()
        self.assertIn("hooked.txt", package, "the pack left out a file that a target publishes")
        self.assertNotIn("user.txt", package, "the pack took a file of the user")

    def test_a_tool_package_without_published_files_does_not_publish(self) -> None:
        project = self.root / "Gsfmt.Cli/Gsfmt.Cli.csproj"
        write(project, project.read_text().replace("<PackAsTool>true</PackAsTool>",
              "<PackAsTool>true</PackAsTool><ToolPackageRuntimeIdentifiers>any</ToolPackageRuntimeIdentifiers>"))
        self.dotnet("build", "Gsfmt.Cli/Gsfmt.Cli.csproj", "-c", "Release", "-p:GeneratePackageOnBuild=false")
        output = self.dotnet("msbuild", "Gsfmt.Cli/Gsfmt.Cli.csproj", "-t:PackTool", "-p:Configuration=Release",
                             "-p:GeneratePackageOnBuild=false", "-v:normal")
        self.assertTrue((self.root / "obj/Gsfmt.Cli/Release/DotnetToolSettings.xml").is_file(), output)
        self.assertFalse((self.root / "obj/Gsfmt.Cli/Release/tool-publish").exists(), "the pack published for nothing")

    def test_a_tool_whose_build_does_not_pack_is_staged_from_the_current_build(self) -> None:
        for setting in ("GeneratePackageOnBuild", "IsPackable"):
            with self.subTest(setting):
                write(self.root / "Directory.Build.targets",
                      f"<Project><PropertyGroup Condition=\"'$(MSBuildProjectName)' == 'Gsfmt.Cli'\">"
                      f"<{setting}>false</{setting}></PropertyGroup></Project>")
                for number in (50, 51):
                    write(self.root / "Shared/Value.cs", f"public class Value {{ public static int Number => {number}; }}")
                    self.assertNotIn("SDK staging uses an isolated Publish graph", self.stage())
                    result = subprocess.run(["dotnet", str(self.staged_formatter_file("Gsfmt.Cli.dll"))], cwd=self.root,
                                            capture_output=True, text=True, timeout=30)
                    self.assertEqual(str(number), result.stdout.strip(), result.stderr)

    def payload(self, name: str, *properties: str) -> list[dict[str, str]]:
        output = self.dotnet("msbuild", f"{name}/{name}.csproj", "-t:_GsharpGetSdkPublishPayload", "-p:Configuration=Release",
                             *properties, "-getTargetResult:_GsharpGetSdkPublishPayload")
        return json.loads(output[output.index("{"):])["TargetResults"]["_GsharpGetSdkPublishPayload"]["Items"]

    def test_references_that_the_caller_does_not_build_are_not_staged(self) -> None:
        self.stage()
        for name in ("Compiler", "Gsfmt.Cli"):
            with self.subTest(name, setting="global property"):
                self.assertEqual([], self.payload(name, "-p:BuildProjectReferences=false"))
        # This file is imported after the project body.
        write(self.root / "Directory.Build.targets",
              "<Project><PropertyGroup><BuildProjectReferences>false</BuildProjectReferences></PropertyGroup></Project>")
        for name in ("Compiler", "Gsfmt.Cli"):
            with self.subTest(name, setting="late import"):
                self.assertEqual([], self.payload(name))

    def test_a_tool_is_staged_with_the_targets_that_hook_build_and_publish(self) -> None:
        write(self.root / "Directory.Build.targets", """<Project>
  <Target Name="BeforePublication" BeforeTargets="Publish">
    <WriteLinesToFile File="$(PublishDir)before.txt" Lines="$(MSBuildProjectName)" Overwrite="true"/>
  </Target>
  <Target Name="AfterPublication" AfterTargets="Publish">
    <Copy SourceFiles="$(PublishDir)before.txt" DestinationFiles="$(PublishDir)after.txt"/>
  </Target>
  <Target Name="AddDuringBuild" AfterTargets="CoreCompile">
    <WriteLinesToFile File="$(IntermediateOutputPath)built.txt" Lines="$(MSBuildProjectName)" Overwrite="true"/>
    <ItemGroup><ResolvedFileToPublish Include="$(IntermediateOutputPath)built.txt" RelativePath="built.txt" CopyToPublishDirectory="Always"/></ItemGroup>
  </Target>
  <Target Name="AfterPublishedFiles" AfterTargets="CopyFilesToPublishDirectory">
    <WriteLinesToFile File="$(PublishDir)step.txt" Lines="$(MSBuildProjectName)" Overwrite="true"/>
  </Target>
</Project>""")
        self.stage()
        manifest = [Path(line) for line in (self.root / "Driver/manifest.txt").read_text().splitlines()]
        for name in ("Compiler", "Gsfmt.Cli", "Gsgen.Cli"):
            for hook in ("built.txt", "before.txt", "step.txt", "after.txt"):
                self.assertEqual([name], [path.read_text().strip() for path in manifest
                                          if name in path.parts and path.name == hook], f"{hook} of {name}")
        self.assert_package_paths()

    def test_the_staged_files_are_those_of_a_publish_after_the_build(self) -> None:
        self.stage()
        for name in ("Compiler", "Gsfmt.Cli", "Gsgen.Cli"):
            with self.subTest(name):
                published = self.root / "published" / name
                self.dotnet("msbuild", f"{name}/{name}.csproj", "-t:Publish", "-p:Configuration=Release", "-p:NoBuild=true",
                            f"-p:PublishDir={published}/")
                staged = self.root / f"obj/{name}/Release/sdk-publish"
                contents = [{path.relative_to(folder).as_posix(): path.read_bytes() for path in folder.rglob("*") if path.is_file()}
                            for folder in (published, staged)]
                self.assertIn(f"{name}.dll", contents[0])
                self.assertEqual(*contents)

    def test_a_tool_is_staged_for_two_callers_in_one_build(self) -> None:
        self.stage()
        # The callers differ only in a property that the staging replaces, so both share one publish.
        write(self.root / "Callers.proj", '<Project><Target Name="Stage">' + "".join(
            f'<MSBuild Projects="Gsfmt.Cli/Gsfmt.Cli.csproj" Targets="_GsharpGetSdkPublishPayload" Properties="Configuration=Release{extra}">'
            f'<Output TaskParameter="TargetOutputs" ItemName="{name}"/></MSBuild>'
            for name, extra in (("First", ""), ("Second", ";GeneratePackageOnBuild=false"))) +
            '<WriteLinesToFile File="first.txt" Lines="@(First)" Overwrite="true"/>'
            '<WriteLinesToFile File="second.txt" Lines="@(Second)" Overwrite="true"/></Target></Project>')
        output = self.dotnet("msbuild", "Callers.proj", "-t:Stage", success=None)
        self.assertNotIn("SDK publish output is empty", output, "the second caller deleted the staged files")
        for name in ("first.txt", "second.txt"):
            self.assertTrue((self.root / name).is_file(), output[-12000:])
        first, second = ((self.root / name).read_text().splitlines() for name in ("first.txt", "second.txt"))
        self.assertIn("Gsfmt.Cli.dll", [Path(line).name for line in first])
        self.assertEqual(first, second)
        self.assertTrue(all(Path(line).is_file() for line in first), first)

    def test_direct_pack_target_builds_then_stages(self) -> None:
        output = self.dotnet("msbuild", "Driver/Driver.csproj", "-restore",
                             "-t:PackGsharpCompiler", "-p:Configuration=Debug", "-v:normal")
        self.assertNotIn("staging-obj", output)
        self.assertTrue((self.root / "obj/Compiler/Debug/sdk-publish/Compiler.dll").is_file())

    def test_different_publish_settings_do_not_reuse_the_normal_graph(self) -> None:
        for prop, value in (("TargetFramework", "net9.0"), ("SelfContained", "true"),
                            ("PublishReadyToRun", "true"), ("PublishSingleFile", "true"),
                            ("PublishAot", "true"), ("PublishTrimmed", "true"),
                            ("PublishDir", str(self.root / "custom-publish")),
                            ("NoBuild", "true"), ("BuildProjectReferences", "false")):
            with self.subTest(prop=prop):
                output = self.dotnet("msbuild", "Compiler/Compiler.csproj",
                                     "-t:_GsharpGetSdkPublishPayload", f"-p:{prop}={value}",
                                     "-getTargetResult:_GsharpGetSdkPublishPayload")
                self.assertEqual([], json.loads(output[output.index("{"):])[
                    "TargetResults"]["_GsharpGetSdkPublishPayload"]["Items"])

    def test_incompatible_publish_context_uses_the_isolated_graph(self) -> None:
        write(self.root / "Compiler/Compiler.csproj",
              (self.root / "Compiler/Compiler.csproj").read_text().replace(
                  "<OutputType>Exe</OutputType>", "<OutputType>Exe</OutputType><PublishSingleFile>true</PublishSingleFile>"))
        output = self.stage()
        self.assertIn("SDK staging uses an isolated Publish graph for Compiler:", output)
        self.assertIn("gsc-staging", output)
        self.assertTrue((self.root / "Driver/manifest.txt").read_text().strip())
        self.assert_package_paths()

    def test_late_publish_directory_override_uses_isolated_graphs(self) -> None:
        write(self.root / "Directory.Build.targets", """<Project>
  <PropertyGroup>
    <PublishDir>$(MSBuildProjectDirectory)/user-publication/</PublishDir>
  </PropertyGroup>
</Project>""")
        marker = self.root / "Gsfmt.Cli/user-publication/user-marker.txt"
        write(marker, "user content")
        output = self.stage()
        # The user's folder keeps its contents; staging never clears a user PublishDir.
        self.assertTrue(marker.is_file())
        self.assertEqual("user content", marker.read_text())
        self.assertNotIn("user-marker.txt", self.tool_package(), "the build packed a file of the user")
        staged = [Path(line) for line in (self.root / "Driver/manifest.txt").read_text().splitlines()]
        self.assertEqual([], [path for path in staged if "sdk-publish" in path.parts], "the staging did not use the isolated graphs")
        for name in ("Compiler", "Gsfmt.Cli", "Gsgen.Cli"):
            self.assertIn(f"SDK staging uses an isolated Publish graph for {name}:", output)
            self.assertFalse((self.root / f"obj/{name}/Release/sdk-publish").exists())
            # Gsfmt.Cli packs in its Build, and that pack also publishes to the user's folder.
            if name != "Gsfmt.Cli":
                self.assertFalse((self.root / name / "user-publication").exists())
        self.assert_package_paths()

    def test_empty_publish_fails_instead_of_falling_back(self) -> None:
        compiler = self.root / "Compiler/Compiler.csproj"
        compiler.write_text(compiler.read_text().replace("</Project>", """
  <Target Name="RemovePublication" AfterTargets="Publish" Condition="'$(_GsharpSdkPublishCompatible)' == 'true'">
    <RemoveDir Directories="$(PublishDir)"/>
  </Target>
</Project>"""))
        output = self.dotnet("msbuild", "Driver/Driver.csproj", "-restore", "-graph",
                             "-t:Stage", "-p:Configuration=Release", success=False)
        self.assertIn("SDK publish output is empty", output)

    def test_compiler_contents_and_input_membership_invalidate_repository_outputs(self) -> None:
        tool = self.root / "tools/compiler.dll"
        write(tool, "compiler version one")
        write(self.root / "tools/generator.dll", "generator")
        write(self.root / "tools/task.dll", "task")
        alternate = self.root / "tools/alternate.dll"
        write(alternate, "another existing entrypoint")
        write(self.root / "Input.gs", "input")
        write(self.root / "Removed.gs", "removed input")
        write(self.root / "Inputs.proj", f"""<Project DefaultTargets="Build">
  <PropertyGroup>
    <Language>Gsharp</Language>
    <IsTestProject>true</IsTestProject>
    <IntermediateOutputPath>obj/inputs/</IntermediateOutputPath>
    <GsharpCompilerFullPath>$(MSBuildProjectDirectory)/tools/compiler.dll</GsharpCompilerFullPath>
    <GsgenToolFullPath>$(MSBuildProjectDirectory)/tools/generator.dll</GsgenToolFullPath>
    <GsharpToolFullPath>$(MSBuildProjectDirectory)/tools/task.dll</GsharpToolFullPath>
  </PropertyGroup>
  <ItemGroup><Compile Include="Input.gs;Removed.gs"/></ItemGroup>
  <Import Project="{REPO / 'build/gsharp.build.targets'}"/>
  <Target Name="ResolveReferences"/>
  <Target Name="_GsharpResolveAnalyzers"/>
  <Target Name="Build" DependsOnTargets="CoreCompile"/>
  <Target Name="CoreCompile" Inputs="$(MSBuildAllProjects);@(Compile)" Outputs="obj/inputs/result.dll">
    <Message Text="COMPILING_REPOSITORY_INPUTS" Importance="High"/>
    <WriteLinesToFile File="obj/inputs/result.dll" Lines="COMPILER:$(GsharpCompilerFullPath);GENERATOR:$(GsgenToolFullPath)" Overwrite="true"/>
  </Target>
</Project>""")
        self.assertIn("COMPILING_REPOSITORY_INPUTS", self.dotnet("msbuild", "Inputs.proj"))
        self.assertNotIn("COMPILING_REPOSITORY_INPUTS", self.dotnet("msbuild", "Inputs.proj"))
        unchanged = {path: (path.read_bytes(), path.stat().st_mtime_ns)
                     for path in (self.root / "tools").iterdir()}
        for selector in ("GsharpCompilerFullPath", "GsgenToolFullPath"):
            output = self.dotnet("msbuild", "Inputs.proj", f"-p:{selector}={alternate}")
            self.assertIn("COMPILING_REPOSITORY_INPUTS", output, selector)
            self.assertIn(str(alternate), (self.root / "obj/inputs/result.dll").read_text())
            self.assertNotIn("COMPILING_REPOSITORY_INPUTS",
                             self.dotnet("msbuild", "Inputs.proj", f"-p:{selector}={alternate}"))
            self.assertIn("COMPILING_REPOSITORY_INPUTS", self.dotnet("msbuild", "Inputs.proj"))
        self.assertEqual(unchanged, {path: (path.read_bytes(), path.stat().st_mtime_ns)
                                    for path in (self.root / "tools").iterdir()})
        timestamp = tool.stat()
        tool.write_text("compiler version two")
        os.utime(tool, ns=(timestamp.st_atime_ns, timestamp.st_mtime_ns))
        self.assertIn("COMPILING_REPOSITORY_INPUTS", self.dotnet("msbuild", "Inputs.proj"))
        self.assertNotIn("COMPILING_REPOSITORY_INPUTS", self.dotnet("msbuild", "Inputs.proj"))
        inputs = self.root / "Inputs.proj"
        timestamp = inputs.stat()
        inputs.write_text(inputs.read_text().replace("Input.gs;Removed.gs", "Input.gs"))
        os.utime(inputs, ns=(timestamp.st_atime_ns, timestamp.st_mtime_ns))
        self.assertIn("COMPILING_REPOSITORY_INPUTS", self.dotnet("msbuild", "Inputs.proj"))

    def test_cold_restore_then_publish_handles_deferred_versioning_import(self) -> None:
        write(self.root / "global.json", (REPO / "global.json").read_text())
        properties = ET.parse(REPO / "build/gsharp.build.props").getroot()
        versioning = properties.find(".//NerdbankGitVersioningPackageReference")
        self.assertIsNotNone(versioning)
        write(self.root / "Cold/Cold.gsproj", f"""<Project Sdk="Gsharp.NET.Sdk">
  <PropertyGroup>
    <GenerateAssemblyVersionInfo>false</GenerateAssemblyVersionInfo>
    <IsTestProject>true</IsTestProject>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="Nerdbank.GitVersioning" Version="{versioning.get('Version')}"/>
  </ItemGroup>
  <Import Project="{REPO / 'build/gsharp.build.targets'}"/>
  <Target Name="ReportVersionImport" AfterTargets="PrepareForBuild">
    <Message Text="NBGV_IMPORTED=$(_NBGV_Common_Targets_Imported)" Importance="High"/>
  </Target>
</Project>""")
        write(self.root / "Cold/Value.gs",
              "package Cold\npublic class Value { public prop Number int32 -> 42 }")
        cold = self.dotnet("msbuild", "Cold/Cold.gsproj", "-t:Restore;Publish",
                           "-p:GSharpUseSharedCompilation=false", "-p:GSharpMaxWorkers=1")
        self.assertIn("NBGV_IMPORTED=", cold)
        self.assertNotIn("NBGV_IMPORTED=true", cold)
        warm = self.dotnet("msbuild", "Cold/Cold.gsproj", "-t:PrepareForBuild", "-v:diagnostic")
        self.assertIn("NBGV_IMPORTED=true", warm)
        self.assertIn('Target "GetBuildVersion:', warm)

    def test_version_opt_out_preserves_metadata_and_skips_unchanged_build_contexts(self) -> None:
        write(self.root / "global.json", (REPO / "global.json").read_text())
        write(self.root / "version.json", '{"version":"7.8","publicReleaseRefSpec":[".*"]}')
        properties = ET.parse(REPO / "build/gsharp.build.props").getroot()
        versioning = properties.find(".//NerdbankGitVersioningPackageReference")
        self.assertIsNotNone(versioning)
        relative = "src/Sdk/Gsharp.Extensions/Gsharp.Extensions.csproj"
        project_file = self.root / relative
        shutil.copytree((REPO / relative).parent, project_file.parent)
        project = ET.parse(project_file)
        ET.SubElement(ET.SubElement(project.getroot(), "PropertyGroup"),
                      "IsTestProject").text = "true"
        ET.SubElement(ET.SubElement(project.getroot(), "ItemGroup"), "PackageReference",
                      {"Include": "Nerdbank.GitVersioning", "Version": versioning.get("Version")})
        ET.SubElement(project.getroot(), "Import", {"Project": str(REPO / "build/gsharp.build.targets")})
        project.write(project_file, encoding="utf-8")
        source = project_file.parent / "Value.gs"
        write(source, "package Versioned\npublic class Value { public prop Number int32 -> 42 }")
        sdk = ET.parse(REPO / "src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj").getroot()
        pack = sdk.find("./Target[@Name='PackGsharpExtensions']")
        self.assertIsNotNone(pack)
        driver = ET.fromstring(f"""<Project>
  <PropertyGroup>
    <BaseOutputPath>{self.root}/out/Release/</BaseOutputPath>
    <IntermediateOutputPath>{self.root}/obj/stage/</IntermediateOutputPath>
  </PropertyGroup>
  <Target Name="Build">
    <MSBuild Projects="../Gsharp.Extensions/Gsharp.Extensions.csproj"
             Targets="Build" Properties="Configuration=Release"/>
  </Target>
  <Target Name="Stage" DependsOnTargets="Build;PackGsharpExtensions">
    <WriteLinesToFile File="$(MSBuildProjectDirectory)/payloads.txt"
                      Lines="@(None->'%(FullPath)')" Overwrite="true"/>
  </Target>
</Project>""")
        driver.append(pack)
        stage_project = self.root / "src/Sdk/Gsharp.NET.Sdk/Stage.proj"
        write(stage_project, ET.tostring(driver, encoding="unicode"))
        write(self.root / "src/Compiler/Compiler.gsproj", '<Project><Target Name="Build"/></Project>')
        write(self.root / "Inspector/Inspector.csproj",
              '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>')
        write(self.root / "Inspector/Program.cs", """using System;
using System.Reflection;
Console.Write(Assembly.LoadFile(System.IO.Path.GetFullPath(args[0]))
    .GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion);
""")
        for args in (("init", "-q"), ("add", "."),
                     ("-c", "user.name=Build tests", "-c", "user.email=tests@example.invalid",
                      "commit", "-qm", "Version fixture")):
            subprocess.run(["git", *args], cwd=self.root, check=True, capture_output=True)
        self.dotnet("restore", relative)
        self.dotnet("build", "Inspector/Inspector.csproj", "-c", "Release")
        expected = self.dotnet("msbuild", relative,
                               "-t:GetBuildVersion", "-getProperty:Version", "-v:quiet").strip()
        self.assertRegex(expected, r"^7\.8\.\d+")
        assembly = self.root / "out/Release/Gsharp.Extensions/Gsharp.Extensions.dll"
        inspector = self.root / "out/Release/Inspector/Inspector.dll"

        def build(*args: str) -> str:
            return self.dotnet("build", relative, "-c", "Release",
                               "--no-restore", "-v:diagnostic", "-p:GSharpUseSharedCompilation=false",
                               "-p:GSharpMaxWorkers=1", *args)

        def assert_version() -> None:
            result = subprocess.run(["dotnet", str(inspector), str(assembly)],
                                    cwd=self.root, text=True, capture_output=True, check=True)
            self.assertEqual(expected, result.stdout)

        def assert_stage() -> None:
            staged = self.dotnet("msbuild", str(stage_project), "-t:Stage", "-v:diagnostic",
                                 "-p:Configuration=Release", "-p:GSharpUseSharedCompilation=false",
                                 "-p:GSharpMaxWorkers=1")
            self.assertEqual(0, len(re.findall(r'Task "BuildTask" \(TaskId:', staged)))
            payloads = [Path(path) for path in
                        stage_project.with_name("payloads.txt").read_text().splitlines()]
            self.assertTrue(payloads)
            self.assertEqual({"Gsharp.Extensions" + suffix for suffix in (".dll", ".pdb", ".xml")},
                             {path.name for path in payloads})
            for path in payloads:
                self.assertEqual((assembly.parent / path.name).read_bytes(), path.read_bytes())

        cold = build("-t:Rebuild")
        self.assertEqual(1, len(re.findall(r'Task "BuildTask" \(TaskId:', cold)))
        assert_version()
        outputs = list(assembly.parent.glob("Gsharp.Extensions.*"))
        self.assertTrue(outputs)
        self.assertTrue({".dll", ".pdb", ".xml"}.issubset({path.suffix for path in outputs}))
        original = {path: (path.read_bytes(), path.stat().st_mtime_ns) for path in outputs}
        for context in (("-p:BuildProjectReferences=false",), ()):
            with self.subTest(context=context):
                unchanged = build(*context)
                self.assertEqual(0, len(re.findall(r'Task "BuildTask" \(TaskId:', unchanged)))
                for path, (content, timestamp) in original.items():
                    self.assertEqual(content, path.read_bytes(), str(path))
                    self.assertEqual(timestamp, path.stat().st_mtime_ns, str(path))
                assert_version()
        assert_stage()
        source.write_text(source.read_text().replace("42", "43"))
        changed = build()
        self.assertEqual(1, len(re.findall(r'Task "BuildTask" \(TaskId:', changed)))
        self.assertNotEqual(original[assembly][0], assembly.read_bytes())
        assert_version()
        self.assertEqual(0, len(re.findall(r'Task "BuildTask" \(TaskId:', build())))
        assert_stage()


def project(sdk_attribute: str, body: str = "") -> str:
    return f'<?xml version="1.0" encoding="utf-8"?><Project {sdk_attribute}>\n{body}</Project>\n'


def write(path: Path, text: str, bom: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes((b"\xef\xbb\xbf" if bom else b"") + text.encode("utf-8"))


def make_tree(root: Path, core_sdk: str = GENERATED) -> Path:
    tree = root / "tree"
    write(tree / "src/Core/Core.gsproj", project(core_sdk), bom=True)
    write(tree / "src/Compiler/Compiler.gsproj", project(core_sdk))
    write(tree / "src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj",
          project(core_sdk, '  <Import Sdk="Gsharp.NET.Sdk/9.9.9" Project="x" />\n'))
    write(tree / "samples/Trail/Trail.gsproj", project('Sdk="Gsharp.NET.Sdk/0.4.591"'))
    write(tree / "global.json",
          '{\n  // keep me\n  "sdk": { "version": "10.0.300", "rollForward": "latestFeature", },\n}\n')
    return tree


def nupkg(path: Path, entries: dict[str, bytes]) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path, "w") as archive:
        for name, data in entries.items():
            archive.writestr(name, data)
    return path


def gs_pdb(*names: str) -> bytes:
    return b"BSJB\x00" + b"\x00".join(name.encode() for name in names) + b"\x00"


def complete_payload(source_extension: str) -> dict[str, bytes]:
    entries = {"Sdk/Sdk.props": b"<Project/>", "Sdk/Sdk.targets": b"<Project/>",
               "build/Gsharp.NET.Sdk.props": b"<Project/>"}
    for stem in packer.GSHARP_COMPILED:
        entries[stem.replace("/compiler/", "/compiler//") + ".dll"] = b"MZ"
        entries[stem.replace("/compiler/", "/compiler//") + ".pdb"] = gs_pdb("Program" + source_extension, "Binder" + source_extension)
    return entries


class NormalizePinsTests(unittest.TestCase):
    def test_generated_pin_becomes_bare_and_intentional_pins_survive(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            tree = make_tree(Path(temp))
            rewritten = packer.normalize_pins(tree)

            self.assertEqual(
                ["src/Compiler/Compiler.gsproj", "src/Core/Core.gsproj",
                 "src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj"],
                rewritten)
            core = (tree / "src/Core/Core.gsproj").read_bytes()
            self.assertTrue(core.startswith(b"\xef\xbb\xbf"), "BOM must be preserved")
            self.assertIn(b'<Project Sdk="Gsharp.NET.Sdk">', core)
            sdk_project = (tree / "src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj").read_text()
            self.assertIn('<Import Sdk="Gsharp.NET.Sdk/9.9.9"', sdk_project, "only the Project element is rewritten")
            self.assertIn('Sdk="Gsharp.NET.Sdk/0.4.591"', (tree / "samples/Trail/Trail.gsproj").read_text())

    def test_global_json_tree_is_left_alone(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            tree = make_tree(Path(temp), core_sdk='Sdk="Gsharp.NET.Sdk"')
            self.assertEqual([], packer.normalize_pins(tree))

    def test_a_tree_without_core_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            with self.assertRaises(packer.SelfHostError):
                packer.normalize_pins(Path(temp))

    def test_a_leftover_versioned_toolchain_pin_is_an_error(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            tree = make_tree(Path(temp), core_sdk='Sdk="Gsharp.NET.Sdk"')
            write(tree / "src/Formatting/Gsfmt.Cli/Gsfmt.Cli.gsproj", project('Sdk="Gsharp.NET.Sdk/0.4.7"'))
            with self.assertRaises(packer.SelfHostError) as raised:
                packer.check_no_versioned_toolchain_pins(tree)
            self.assertIn("src/Formatting/Gsfmt.Cli/Gsfmt.Cli.gsproj", str(raised.exception))


class GlobalJsonTests(unittest.TestCase):
    def test_pin_is_merged_into_commented_global_json(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            tree = make_tree(Path(temp))
            (tree / "global.json").write_text(
                '{ "sdk": { "version": "10.0.300" }, "msbuild-sdks": { "gsharp.net.sdk": "0.0.1", "X": "1.0.0" }, }')
            packer.pin_global_json(tree, "0.4.1129-g6c4824cbc0")
            document = json.loads((tree / "global.json").read_text())
            self.assertEqual("10.0.300", document["sdk"]["version"])
            self.assertEqual({"X": "1.0.0", "Gsharp.NET.Sdk": "0.4.1129-g6c4824cbc0"}, document["msbuild-sdks"])

    def test_a_bom_is_preserved(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            tree = make_tree(Path(temp))
            (tree / "global.json").write_bytes(b"\xef\xbb\xbf{ \"sdk\": { \"version\": \"10.0.300\" } }")
            packer.pin_global_json(tree, "1.0.0")
            self.assertTrue((tree / "global.json").read_bytes().startswith(b"\xef\xbb\xbf"))

    def test_commas_inside_strings_are_kept(self) -> None:
        text = '{"a": "x, }", "b": [1, 2,], }'
        self.assertEqual({"a": "x, }", "b": [1, 2]}, json.loads(packer.strip_json_comments(text)))

    def test_a_non_object_msbuild_sdks_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            tree = make_tree(Path(temp))
            (tree / "global.json").write_text('{ "msbuild-sdks": "Other/1.0.0" }')
            with self.assertRaises(packer.SelfHostError):
                packer.pin_global_json(tree, "1.0.0")
            self.assertEqual('{ "msbuild-sdks": "Other/1.0.0" }', (tree / "global.json").read_text())

    def test_comment_markers_inside_strings_are_kept(self) -> None:
        self.assertEqual('{"a": "http://x/*y*/"} ', packer.strip_json_comments('{"a": "http://x/*y*/"} // c'))


class PrepareTreeTests(unittest.TestCase):
    def test_prepare_stages_the_bootstrap_and_its_sibling_and_pins_once(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            tree = make_tree(root)
            bootstrap = nupkg(root / "feed/Gsharp.NET.Sdk.0.4.1129-g6c4824cbc0.nupkg", {"x": b""})
            nupkg(root / "feed/GSharp.CodeAnalysis.Analyzers.Testing.0.4.1129-g6c4824cbc0.nupkg", {"x": b""})

            report = packer.prepare_tree(tree, bootstrap)
            again = packer.prepare_tree(tree, bootstrap)

            self.assertEqual("0.4.1129-g6c4824cbc0", report["bootstrapVersion"])
            self.assertEqual(
                {"Gsharp.NET.Sdk.0.4.1129-g6c4824cbc0.nupkg",
                 "GSharp.CodeAnalysis.Analyzers.Testing.0.4.1129-g6c4824cbc0.nupkg"},
                {p.name for p in (tree / ".nugs").iterdir()})
            document = json.loads((tree / "global.json").read_text())
            self.assertEqual("0.4.1129-g6c4824cbc0", document["msbuild-sdks"]["Gsharp.NET.Sdk"])
            self.assertEqual("latestFeature", document["sdk"]["rollForward"])
            self.assertTrue(report["globalJsonUpdated"])
            self.assertEqual([], report["missingSiblings"])
            self.assertEqual([False, False], [s["replacedExisting"] for s in report["stagedPackages"]])
            # Idempotent: a second run changes nothing and says so.
            self.assertFalse(again["globalJsonUpdated"])
            self.assertEqual([], again["rewrittenPins"])
            self.assertEqual([True, True], [s["replacedExisting"] for s in again["stagedPackages"]])

    def test_a_bootstrap_already_in_the_trees_feed_is_not_copied_onto_itself(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            tree = make_tree(root)
            bootstrap = nupkg(tree / ".nugs/Gsharp.NET.Sdk.0.4.1129-g6c4824cbc0.nupkg", {"x": b""})

            report = packer.prepare_tree(tree, bootstrap)

            self.assertEqual([True], [s["replacedExisting"] for s in report["stagedPackages"]])
            self.assertTrue(bootstrap.exists())


class VersionTests(unittest.TestCase):
    def test_versions(self) -> None:
        self.assertEqual("0.4.1129-g6c4824cbc0",
                         packer.package_version(Path("Gsharp.NET.Sdk.0.4.1129-g6c4824cbc0.nupkg")))
        self.assertEqual("0.4.1129-stage1", packer.default_stage1_version("0.4.1129-g6c4824cbc0"))
        with self.assertRaises(packer.SelfHostError):
            packer.package_version(Path("Gsharp.Gsfmt.0.4.1129.nupkg"))
        with self.assertRaises(packer.SelfHostError):
            packer.package_version(Path("Gsharp.NET.Sdk.0.4.1129-alpha..1.nupkg"))

    def test_a_missing_sibling_is_reported(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            tree = make_tree(root)
            bootstrap = nupkg(root / "feed/Gsharp.NET.Sdk.1.0.0.nupkg", {"x": b""})
            report = packer.prepare_tree(tree, bootstrap)
            self.assertEqual(["GSharp.CodeAnalysis.Analyzers.Testing.1.0.0.nupkg"], report["missingSiblings"])

    def test_stage1_version_equal_to_bootstrap_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            make_tree(root)
            bootstrap = nupkg(root / "Gsharp.NET.Sdk.0.4.1129.nupkg", {"x": b""})
            stderr = io.StringIO()
            import contextlib
            with contextlib.redirect_stderr(stderr):
                code = packer.main(["--tree", str(root / "tree"), "--bootstrap", str(bootstrap),
                                    "--version", "0.4.1129", "--out", str(root / "out")])
            self.assertEqual(1, code)
            self.assertIn("must differ", stderr.getvalue())
            report = json.loads((root / "out" / "work" / "stage1-report.json").read_text())
            self.assertIn("must differ", report["error"])


class ReversionTests(unittest.TestCase):
    def test_the_package_version_is_stamped_and_the_file_renamed(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            produced = nupkg(root / "Gsharp.NET.Sdk.0.4.0-g.nupkg", {
                "Gsharp.NET.Sdk.nuspec": b"<package><metadata><id>Gsharp.NET.Sdk</id><version>0.4.0-g</version></metadata></package>",
                "tools/compiler/gsc.dll": b"MZ"})
            nupkg(root / "Gsharp.NET.Sdk.0.4.0-g.snupkg", {
                "Gsharp.NET.Sdk.nuspec": b"<package><metadata><version>0.4.0-g</version></metadata></package>"})
            same = nupkg(root / "same" / "Gsharp.NET.Sdk.2.0.0.nupkg", {
                "Gsharp.NET.Sdk.nuspec": b"<package><metadata><version>0.0.0-g</version></metadata></package>"})
            packer.reversion(same, "2.0.0")
            with zipfile.ZipFile(same) as archive:
                self.assertIn(b"<version>2.0.0</version>", archive.read("Gsharp.NET.Sdk.nuspec"),
                              "a matching file name must still be stamped")
            versionless = nupkg(root / "other" / "Gsharp.NET.Sdk.1.0.0-g.nupkg", {"Gsharp.NET.Sdk.nuspec": b"<package/>"})
            with self.assertRaises(packer.SelfHostError):
                packer.stamp_package(versionless, root / "other" / "x.nupkg", "1.0.0", required=True)

            stamped = packer.reversion(produced, "0.4.1129-stage1")

            self.assertEqual("Gsharp.NET.Sdk.0.4.1129-stage1.nupkg", stamped.name)
            self.assertEqual(
                ["Gsharp.NET.Sdk.0.4.1129-stage1.nupkg", "Gsharp.NET.Sdk.0.4.1129-stage1.snupkg"],
                sorted(p.name for p in root.iterdir() if p.is_file()))
            with zipfile.ZipFile(root / "Gsharp.NET.Sdk.0.4.1129-stage1.snupkg") as archive:
                self.assertIn(b"<version>0.4.1129-stage1</version>", archive.read("Gsharp.NET.Sdk.nuspec"))
            with zipfile.ZipFile(stamped) as archive:
                self.assertIn(b"<version>0.4.1129-stage1</version>", archive.read("Gsharp.NET.Sdk.nuspec"))
                self.assertEqual(b"MZ", archive.read("tools/compiler/gsc.dll"))


class RidPackageStampTests(unittest.TestCase):
    """ADR-0207: the stage-1 SDK and its RID compiler packages carry one private version."""

    def test_bootstrap_feed_input_includes_the_rid_packages_of_its_version(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            bootstrap = nupkg(root / "Gsharp.NET.Sdk.0.5.1-gabc.nupkg", {"x.nuspec": b"<package/>"})
            nupkg(root / "Gsharp.NET.Sdk.Compiler.linux-x64.0.5.1-gabc.nupkg", {"x.nuspec": b"<package/>"})
            nupkg(root / "Gsharp.NET.Sdk.Compiler.win-x64.0.5.1-gabc.nupkg", {"x.nuspec": b"<package/>"})
            nupkg(root / "Gsharp.NET.Sdk.Compiler.osx-arm64.9.9.9.nupkg", {"x.nuspec": b"<package/>"})
            names = [path.name for path in packer.sibling_nupkgs(bootstrap, "0.5.1-gabc")]
            self.assertEqual(["Gsharp.NET.Sdk.0.5.1-gabc.nupkg",
                              "Gsharp.NET.Sdk.Compiler.linux-x64.0.5.1-gabc.nupkg",
                              "Gsharp.NET.Sdk.Compiler.win-x64.0.5.1-gabc.nupkg"], names)

    def test_rid_packages_are_stamped_with_the_sdk_version(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            pack_out = Path(temp) / "pack-out"
            out = Path(temp) / "out"
            out.mkdir()
            nuspec = "<package><metadata><id>x</id><version>0.5.1-gabc</version></metadata></package>".encode()
            for rid in ("linux-x64", "win-x64"):
                nupkg(pack_out / f"Gsharp.NET.Sdk.Compiler.{rid}.0.5.1-gabc.nupkg", {"x.nuspec": nuspec})
            nupkg(pack_out / "Gsharp.NET.Sdk.Compiler.osx-arm64.9.9.9.nupkg", {"x.nuspec": nuspec})
            stamped = packer.restamp_rid_packages(pack_out, "0.5.1-gabc", "1.0.0-stage1", out)
            self.assertEqual(["Gsharp.NET.Sdk.Compiler.linux-x64.1.0.0-stage1.nupkg",
                              "Gsharp.NET.Sdk.Compiler.win-x64.1.0.0-stage1.nupkg"],
                             [path.name for path in stamped])
            with zipfile.ZipFile(stamped[0]) as archive:
                self.assertIn(b"<version>1.0.0-stage1</version>", archive.read("x.nuspec"))
            self.assertTrue((pack_out / "Gsharp.NET.Sdk.Compiler.osx-arm64.9.9.9.nupkg").exists())


class VerifyTests(unittest.TestCase):
    def test_a_complete_gsharp_compiled_package_verifies(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            bootstrap = nupkg(root / "Gsharp.NET.Sdk.1.0.0.nupkg", complete_payload(".cs"))
            stage1 = nupkg(root / "Gsharp.NET.Sdk.1.0.0-stage1.nupkg", complete_payload(".gs"))
            report = packer.verify(stage1, bootstrap)
            self.assertEqual({stem: "gs" for stem in packer.GSHARP_COMPILED}, report["provenance"])

    def test_a_package_compiled_from_csharp_is_rejected(self) -> None:
        # The deliberately broken input: right layout, wrong compiler input.
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            bootstrap = nupkg(root / "Gsharp.NET.Sdk.1.0.0.nupkg", complete_payload(".cs"))
            stage1 = nupkg(root / "Gsharp.NET.Sdk.1.0.0-stage1.nupkg", complete_payload(".cs"))
            with self.assertRaises(packer.SelfHostError) as raised:
                packer.verify(stage1, bootstrap)
            self.assertIn("not compiled from G#", str(raised.exception))

    def test_a_package_missing_payload_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            bootstrap = nupkg(root / "Gsharp.NET.Sdk.1.0.0.nupkg",
                              {**complete_payload(".cs"), "tools/gsgen/gsgen.dll": b"MZ"})
            stage1 = nupkg(root / "Gsharp.NET.Sdk.1.0.0-stage1.nupkg", complete_payload(".gs"))
            with self.assertRaises(packer.SelfHostError) as raised:
                packer.verify(stage1, bootstrap)
            self.assertIn("tools/gsgen/gsgen.dll", str(raised.exception))

    def test_a_missing_xml_doc_is_reported_not_fatal(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            bootstrap = nupkg(root / "Gsharp.NET.Sdk.1.0.0.nupkg",
                              {**complete_payload(".cs"), "tools/compiler//GSharp.Compiler.xml": b"<doc/>"})
            stage1 = nupkg(root / "Gsharp.NET.Sdk.1.0.0-stage1.nupkg", complete_payload(".gs"))
            report = packer.verify(stage1, bootstrap)
            self.assertEqual(["tools/compiler/GSharp.Compiler.xml"], report["missingDocs"])


class PackAutoPackTests(unittest.TestCase):
    """Issue #5052: explicit pack must disable GeneratePackageOnBuild to avoid MSB4006."""

    def test_pack_disables_generate_package_on_build_when_pack_target_depends_on_build(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            tree = root / "tree"
            out = root / "out"
            work = root / "work"
            source = ET.parse(REPO / "src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj").getroot()
            pack_task_target = source.find("./Target[@Name='PackGsharpBuildTask']")
            self.assertIsNotNone(pack_task_target)
            assert pack_task_target is not None
            self.assertEqual("Build", pack_task_target.get("DependsOnTargets"))
            sdk_project = tree / packer.SDK_PROJECT
            write(sdk_project, """<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <LanguageTargets>$(MSBuildToolsPath)/Microsoft.CSharp.targets</LanguageTargets>
    <TargetFramework>net10.0</TargetFramework>
    <AssemblyName>Gsharp.NET.Sdk</AssemblyName>
    <PackageId>Gsharp.NET.Sdk</PackageId>
    <Version>0.5.7</Version>
    <GeneratePackageOnBuild>true</GeneratePackageOnBuild>
    <IncludeBuildOutput>false</IncludeBuildOutput>
    <SuppressDependenciesWhenPacking>true</SuppressDependenciesWhenPacking>
    <NoPackageAnalysis>true</NoPackageAnalysis>
    <NuGetAudit>false</NuGetAudit>
  </PropertyGroup>
  <Target Name="PackGsharpBuildTask" BeforeTargets="_GetPackageFiles" DependsOnTargets="Build">
    <ItemGroup>
      <_GsharpTaskFiles Include="$(OutputPath)Gsharp.NET.Sdk.dll" />
      <None Include="@(_GsharpTaskFiles)" Pack="true" PackagePath="tools/task/" Visible="false" />
    </ItemGroup>
  </Target>
</Project>
""")
            write(sdk_project.parent / "Task.cs", "namespace Gsharp.NET.Sdk; public sealed class TaskStub {}")
            stamped = packer.pack(tree, "0.5.7-stage1", out, work, "Release")
            self.assertEqual("Gsharp.NET.Sdk.0.5.7-stage1.nupkg", stamped.name)
            self.assertTrue(stamped.is_file())
            log_text = (work / "pack.log").read_text(encoding="utf-8")
            self.assertIn("-p:GeneratePackageOnBuild=false", log_text)
            with zipfile.ZipFile(stamped) as archive:
                self.assertIn("tools/task/Gsharp.NET.Sdk.dll", [packer.entry_name(n) for n in archive.namelist()])


if __name__ == "__main__":
    unittest.main()
