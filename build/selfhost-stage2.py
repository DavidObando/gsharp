#!/usr/bin/env python3
"""ADR-0198 isolated stage-2 self-host certification controller.

The controller owns every mutable root, snapshots the caller tree once, runs
MSBuild in a bubblewrap boundary, produces stage 1 inside the run, and accepts
stage outputs only after graph, command, and byte evidence revalidation.
"""

from __future__ import annotations

import argparse
import base64
import contextlib
import functools
import hashlib
import hmac
import importlib.util
import json
import os
import platform
import pwd
import re
import secrets
import select
import shlex
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tarfile
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
import zlib
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Any, Iterator

HERE = Path(__file__).resolve().parent
_PACKER_SPEC = importlib.util.spec_from_file_location(
    "selfhost_pack_stage1", HERE / "selfhost-pack-stage1.py")
if _PACKER_SPEC is None or _PACKER_SPEC.loader is None:
    raise RuntimeError("cannot load build/selfhost-pack-stage1.py")
packer = importlib.util.module_from_spec(_PACKER_SPEC)
_PACKER_SPEC.loader.exec_module(packer)

from selfhost_pe import PeError, compare as compare_pe

SDK_ID = "Gsharp.NET.Sdk"
PACKAGE_COMPONENT_RE = re.compile(r"^[0-9A-Za-z][0-9A-Za-z._+-]*$")
DEFAULT_PROJECTS = ("src/Core/Core.gsproj", "src/Compiler/Compiler.gsproj")
DEFAULT_ASSEMBLIES = (
    "Core/GSharp.Core.dll",
    "Compiler/gsc.dll",
)
HOST_DOTNET_ROOTS = (
    Path("/usr/share/dotnet"),
    Path("/usr/local/share/dotnet"),
)
ALLOWED_TEST_HOST_HASHES = {
    "d3817a1f17e00b7f7b1040ab01e7aae73378f80c32aa4f62cb99c2aeed3cd5ad",
}
ALLOWED_TEST_PLATFORM_PACKAGE_MANIFESTS = {
    "2caef8d46a753ca239123ca296059d910cde2c2262e7503eaa573cb00c74ac39",
    "a05e51b34126a2a4d92c0286b58f38098b4b6c55ac720f46bdeccfabfc57d96a",
}
ALLOWED_DOTNET_HOST_HASHES = {
    "0a5ec28e49da2c0be91ff3fc8fff53c250c9bbd92b25d3b9bfc5721adba96a0c",
}
ALLOWED_DOTNET_ROOT_MANIFESTS = {
    "e362d932f8adc51ae4642740d24df422adf5908eff2e6941a691fef8529dc6a9",
}
DOTNET_SDK_MANIFEST_PATH = HERE / "selfhost" / "dotnet-sdk-manifest.json"
APPROVED_DOTNET_DOWNLOAD_HOSTS = frozenset({
    "builds.dotnet.microsoft.com",
    "dotnetcli.azureedge.net",
    "dotnetcli.blob.core.windows.net",
})
HEX64_RE = re.compile(r"[0-9a-f]{64}")
HEX128_RE = re.compile(r"[0-9a-f]{128}")
DOTNET_RID_RE = re.compile(r"[a-z]+-[a-z0-9]+")
DOTNET_SDK_VERSION_RE = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?")
SUPPLEMENTARY_LABEL_RE = re.compile(r"[0-9A-Za-z][0-9A-Za-z._-]*")
SUPPLEMENTARY_ALLOWED_EXTRACT_ROOTS = frozenset({"shared", "packs"})


def _load_initial_dotnet_sdk_manifest(path: Path) -> tuple[dict[str, Any], str]:
    raw = path.read_bytes()
    return json.loads(raw.decode("utf-8")), hashlib.sha256(raw).hexdigest()


_INITIAL_DOTNET_SDK_MANIFEST, DOTNET_SDK_MANIFEST_SHA256 = _load_initial_dotnet_sdk_manifest(
    DOTNET_SDK_MANIFEST_PATH)
ALLOWED_DOTNET_ARCHIVE_HASHES: set[str] = {
    entry["sha256"]
    for entry in _INITIAL_DOTNET_SDK_MANIFEST.get("archives", {}).values()
    if isinstance(entry, dict) and isinstance(entry.get("sha256"), str)
}
ALLOWED_DOTNET_ARCHIVE_SHA512S: frozenset[str] = frozenset(
    entry["sha512"]
    for entry in _INITIAL_DOTNET_SDK_MANIFEST.get("archives", {}).values()
    if isinstance(entry, dict) and isinstance(entry.get("sha512"), str)
)
TRUSTED_DOTNET_SDK_VERSION = str(_INITIAL_DOTNET_SDK_MANIFEST["sdkVersion"])
TRUSTED_DOTNET_COMPONENTS = (
    Path("dotnet"),
    Path("host"),
    Path("shared"),
    Path("sdk") / TRUSTED_DOTNET_SDK_VERSION,
    Path("packs"),
)
ALLOWED_TEST_ADAPTER_HASHES = {
    "c5ac41b36fac0fcef9714fb80fea0175913530fb53dd7bb8e5e1470339667100",
    "194458c816e0ea9ff0c5eac8896c52133fe9205661833b3d0f57e85a4e66936b",
    "ec705ad62e33f31fc46ad5800c9b1694c02d0ec4e1ee704712da9f24ebbea22e",
    "3166dc70323fb30ccf1cedb0fe86f2ad122c46d254542342d90386efc4c9285c",
}
APPROVED_TEST_ADAPTER_CLOSURE = {
    "xunit.abstractions.dll",
    "xunit.runner.reporters.netcoreapp10.dll",
    "xunit.runner.utility.netcoreapp10.dll",
    "xunit.runner.visualstudio.testadapter.dll",
}
PACK_DEPENDENCIES = (
    Path("src/Compiler/Compiler.gsproj"),
    Path("src/Formatting/Gsfmt.Cli/Gsfmt.Cli.gsproj"),
    Path("src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj"),
    Path("src/Sdk/Gsharp.Extensions/Gsharp.Extensions.csproj"),
    Path("tools/gsgen/Gsgen.Cli/Gsgen.Cli.gsproj"),
)
INPUT_ITEMS = (
    "Compile", "Reference", "Analyzer", "GsharpCodeAnalyzer",
    "AdditionalFiles", "EmbeddedResource", "Content", "None",
    "ProjectReference", "TestAdapter",
)
PROTECTED_PROPERTIES = {
    "buildprojectreferences", "customaftermicrosoftcommontargets",
    "gsharpcompilerfullpath", "gsharptoolfullpath",
    "gsharpchannelsruntimeassemblyfullpath",
    "gsharpextensionsassemblyfullpath", "gsharpnoextensions",
    "gsharphotreloadruntimeassemblyfullpath",
    "gsharpnochannelsruntime", "gsharpnovaluesruntime",
    "gsharpvaluesruntimeassemblyfullpath",
    "gsharpcompilerpackruntimeidentifiers",
    "generatedependencyfile",
    "debugsymbols", "debugtype",
    "pdbfile", "adr0198pdbdirectory",
    "baseoutputpath", "baseintermediateoutputpath",
    "outdir", "outputpath", "intermediateoutputpath",
    "msbuildprojectextensionspath", "restorepackagespath",
    "restoreprojectreferences", "restorerecursive",
    "msbuildcopycontenttransitively",
    "vstesttestcasefilter", "vstestlogger", "vstesttestadapterpath",
    # Properties that make trusted common targets execute arbitrary commands
    # (Exec of $(PreBuildEvent)/$(PostBuildEvent)) or import caller files.
    "prebuildevent", "postbuildevent", "runpostbuildevent",
    "custombeforemicrosoftcommonprops", "customaftermicrosoftcommonprops",
    "custombeforemicrosoftcommontargets",
    # Restore sources can carry credentials that evaluation would log.
    "restoresources", "restoreadditionalprojectsources",
    "restorefallbackfolders", "restoreadditionalprojectfallbackfolders",
    "restoreconfigfile",
}
ALLOWED_PROJECT_TARGETS = {
    ("src/Sdk/Gsharp.Extensions/Gsharp.Extensions.csproj",
     "_GsharpExtensionsResetCompileItems"):
        "665e23834520e40fc298b22b6eec5d0b5e61e48393b6437fa3907cc4903cf6c5",
    ("src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj", "PackGsharpBuildTask"):
        "6f3da180f1d43bc4b0cb9e7279adea49d140b8486d0419acbdc0b33f9574d236",
    ("src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj", "PackGsharpCompiler"):
        "f72330dd95fa8e690855adb961b866693717f31d91f9e689f98ceb0cd5e1f2fe",
    ("src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj", "PackGsharpFormatter"):
        "c7dbcc9b672d274e72e9a67e1af6a93ac3e6e8a2faba8706bff71d2a9bb0b5c2",
    ("src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj", "PackGsgen"):
        "6260906aff2a33e6700343d5c4611aa074410707a0fdbd2621bd7fad52febde3",
    ("src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj", "_GsharpPackPublishedSdkPayloads"):
        "a5cdae11e88a4cadadc6f9c1e59c713f2f9a8150e14896c6ba5a01ae1d64019c",
    ("src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj", "PackGsharpHotReloadRuntime"):
        "1acb9836d2fd29a80d1afdad36b4b71ebcd0b7d87994268dc1000ad8d4c7d4bd",
    ("src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj", "PackGsharpChannelsRuntime"):
        "f533f2a88afa65d616d35378a5c90a58478c00de6ec7f48457bf01858ce61d65",
    ("src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj", "PackGsharpValuesRuntime"):
        "4a5f332b47ec810147c105b412a83cc5445cff3303d9a2d58ea72a845ac3cf03",
    ("src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj", "PackGsharpExtensions"):
        "d8fd2949a5d6843e43538118b10b2fed19b9c24764ed40891bbc661271b14e06",
    ("src/Sdk/Gsharp.NET.Sdk.Compiler/Gsharp.NET.Sdk.Compiler.gsproj",
     "GsharpPackCompilerRids"):
        "1cb7e971e380b3ac62a4d774d0a9eba879eb9adb7ff1cc05b79adad72fdbb9a6",
    ("src/Sdk/Gsharp.NET.Sdk.Compiler/Gsharp.NET.Sdk.Compiler.gsproj",
     "_GsharpStageCompilerRid"):
        "a3a0bc7f2e88dcefa3b0501a67fccc131fce771fbf2248bdee8e086d9e1e5c07",
    ("test/Compiler.Tests/Compiler.Tests.gsproj", "StageNetCoreAppTargetingPack"):
        "0c3e0dcbec189a7a9208d8b921e112064312c40b461eeff0cbd709d6de108968",
}
ALLOWED_PROJECT_TASKS = {
    ("src/Sdk/Gsharp.NET.Sdk.Compiler/Gsharp.NET.Sdk.Compiler.gsproj",
     "GsharpAssertImages"):
        "c8c598e349d6d18296db9f032a9e90cab0340653dbd3c9e2f8bddb3c8dcffea4",
}
ALLOWED_IMPORT_TARGETS = {
    ("build/gsharp.build.targets", "_GsharpInitializeRepositoryVersion"):
        "97487315484ec4e30f3b8179b829d7f3ab549f8148d3fcea756a6c42c2615c3f",
    ("build/gsharp.build.targets", "_GsharpTrackRepositoryBuildTools"):
        "dc717ecd12f121cd97cefd918ae846a0542ced1bcc57a07219dab2ab36e73e40",
    ("build/gsharp.build.targets", "_GsharpValidateInTreeRuntimeReferences"):
        "549bca0946ad9ed442449795c1afad08338388ef5a7cf23e6e69a8c70e8a38ae",
    ("build/gsharp.props", "InitGsharpProps"):
        "10a03c89258f8cf3691c70153f7f5a0d2d84b96d066db2393fcff50dedfe6988",
    ("build/notest.targets", "VSTest"):
        "bfddf78318f0ff1f89b6129a527838031625d098b450ac6729040b440d9b67cb",
    ("build/sdk-publish.targets", "_GsharpPrepareSdkPublish"):
        "83c567674ed7c5682923cb078a3398855918ceb0592bcf8795d5a1f6fc3663c8",
    ("build/sdk-publish.targets", "_GsharpSetSdkPublishDir"):
        "03eb395d8c4013d653fa562f1c4fc9ca1448cc690156b31e8f138354ae41e698",
    ("build/sdk-publish.targets", "_GsharpPublishSdkPayload"):
        "6f5931c794e4c15579dfd897c341b9baeb46d440ec2eb539a99f0a86d6108deb",
    ("build/sdk-publish.targets", "_GsharpGetSdkPublishPayload"):
        "ef8911e9397ab9e3bdb5ca819b84b33025f17376d21056bd47d3c693ed441cd8",
    ("src/Sdk/Gsharp.NET.Sdk/build/Gsharp.NET.SourceLink.targets",
     "_GsharpGenerateSourceLink"):
        "92790d4c86b060895e50ff23903597ca2f9fc80f78e35c54534d83e807bb6ed7",
    ("src/Sdk/Gsharp.NET.Sdk/build/Gsharp.NET.SourceLink.targets",
     "_GsharpPrepareSourceLink"):
        "135bf2d1548ccc7bf55487656b340d47b8874f097330acecea287578ca472640",
    ("src/Sdk/Gsharp.NET.Sdk.Bootstrap/build/Gsharp.NET.Sdk.Bootstrap.targets",
     "_GsharpCreateCoreCompileInputsCache"):
        "5f59c8d22354a5e7dd5b40f22ec3ec63f41a21c56cacc9c28bb1ceb188f1f396",
    ("src/Sdk/Gsharp.NET.Sdk.Bootstrap/build/Gsharp.NET.Sdk.Bootstrap.targets",
     "CoreCompile"):
        "63be98abd40ad4922eaa95e08bd5e324fe22ebe8a4d15be580665cef8720ae87",
    ("src/Sdk/Gsharp.NET.Sdk.Bootstrap/build/Gsharp.NET.Sdk.Bootstrap.targets",
     "_PopulateGsharpDocFileItems"):
        "b093eb333e93fb6f1f4403e1fbc4fcb65e352749bf40aeb1a7f62d6d2a6b9879",
    ("src/Sdk/Gsharp.NET.Sdk.Bootstrap/build/Gsharp.NET.Sdk.Bootstrap.targets",
     "CreateManifestResourceNames"):
        "a01c783eb66fc5c8d5b52ac60b3b893f7af48ff604ea38c1b326604192310cb8",
}
ALLOWED_IMPORT_TASKS = {
    ("src/Sdk/Gsharp.NET.Sdk.Bootstrap/build/Gsharp.NET.Sdk.Bootstrap.targets",
     "Gsharp.NET.Sdk.Tools.BuildTask"):
        "773860a7d7b669c025ba1233f47ac38873bbe8314deb9164967299f5021b3fa4",
}
ALLOWED_EXTERNAL_DEFINITION_HASHES = frozenset({
    # Microsoft.Extensions.Options 10.0.0
    "8f2b6a1c0d80a16a4504af810fabafc0fcf367c873d24d35fcdd34bd407da8e7",
    "43f9949be3ac4b22ff0942aea0c48ee613478810590194027c0b6866e42c43a6",
    "77d377038eee4ae26a7ea7f9f519a09ed420c2a77d3443be36ad26a1a4fe8520",
    # Microsoft.Extensions.Logging.Abstractions 10.0.0
    "1193a47604e9ce1dda057d314faace175241852c8c6070a07020edaf769a11c9",
    "acc588d882a3e55ed528f3346e84cab59b42313eb3966776ce89c3619db09d9e",
    "838db29ca943b1ab03fe798600790d6e42885065e1b6d249e9b1bc7348ffe7d8",
    # Microsoft.CodeCoverage 17.11.1
    "75a485c181615689bdf57885eeb0e36b0e2b48315ceebaedceeef765160ea110",
    "f14995ae228b1d3b3e69085633c8913d8f468665ff333df7dd5672472876fc20",
    # coverlet.collector 6.0.2
    "c225a39562d6c16fd30e88da8c154f3fcaaa54f62f75dc1c850be2fee81f678e",
    "12e2a3ffeb2696619066abcc0170c05e8ebab1f8b587c577fdfb77052efce8cb",
    "d0eba5ca7234409f9f50711a41c391418216102fbe5a86391d230676b2e94774",
    # Microsoft.CodeAnalysis.Analyzers 3.11.0 and 5.3.0
    "02abd0b64fce8c79bcbb36ad3d8cd2c8213984ca4d15c96e1265b2db8d0fff29",
    "7eff128fd03b6c73be0cb73080b0dfd1ba2eb53b7b5d82b70474e15c1fc2a228",
    "77631e44536394740159697753605b05fc520f064c574128745952160830d3ea",
    "e8336a675d52e9a1798f79cd8d84222f243f3541fa8ba3c1f982e1c59291b1b4",
    "66b357de1678ee2d0fc125c20a580499d9cdb6f393f7045cfa9784de0dd3ac0c",
    "7e3877ea333588bee4f857bc7349467111b527e7e32e79603e55c82fef5c667b",
    "c17a6f1d0227df09d6b418cbef1e109935bfdb278ca8b15294bd1889a8df0893",
    "3059bd49e77da14c99952e4125eace2b2cc8cf57a8e4a1cfc22e669cd0598a66",
    "1db41b981b8dd54e8e3c471d8bff98848412d7705497087ab9f7d81fca631557",
    "3c9adac881a0b68f291e7455c6db067bd81b63592a8429a18630dec74d6327c9",
    "3a65da700cdfe6051fa76e678436965b40d25bb8bca6674840b935a1054153f2",
    "a22e5918e8314ccda56f80e54eb68d342b213d08b40dca28e3e9541034418c08",
    "fd99d582a1479aea1e8f4b12db9df55b066006a859a76a073af8888c6a4ab975",
    # Nerdbank.GitVersioning 3.11.13-beta
    "b12fbdb6fc69500e73c9c15a0eb01b51175c2f79a42a40eafd7f2cfeaedc2e4c",
    "db621654de269a8915e83eac8780d26d3551b4ab22c6119ed18b0187e98ddede",
    "d03ed7fe9235a59b2dadf5fdba743a8ebeb87cf8a5c530972e624393fc9471fe",
    "679ef11a7d6e8c19b96bba2630f2d70c043fc5dababced2e9fcbb67007ab7346",
    "54a0b0d6f3b12c864d0f08b78526ef01c5e143fb14e95aeb85a42cc8689cdd7d",
    "e9e55544c155279a90c25337a88c1b0c90aa77a533ceffc9d61aab06c488d008",
    "716f5978b17cbac62b8d114efe7907ad73d61446bffcba3e2dde6f9f8d96c171",
    "498fc5db167fefbfa7451d7d0b4b21726723e160f4894aa7927c5b987ac89fc6",
    "6c9d8a2e5f3efb319ce0f76ef44f736a9f9dfecf22487049baafadf8bc4f64b6",
    "701505af5428907af69c73adaf0036a7b981af6b1da01536f7b17309966b00b3",
    "a770b8b81a785362bacc295e8eb0b5506601f410540ddf210bef7696d1b05fc3",
    "dc1d15e9c4a3559321938dba90524605ecc3da98a4a98383ee372fe7796e647b",
    "2c91f1e8c5c0d9e35f7b80390ed731b8c3055398029c18e5802d2464ac916354",
    "87eff83279fcdbd580819d8b0dc7d1e25332cf9fb19a778133ba5ffe93e539dc",
    "8e2469dd65e257893114447658a2cd993bcb8b2be5a2226f7fdabf4f61c80876",
    "3aa8ccd1df50cd00d391d576ee2159ff8ea5c0bcd858783fba822b4ef02c2553",
    "7477d4e7ad74024586a348bea221f9c56588c010f94b7b1e38210146348ffff4",
    "4b2e5738bf1251f90ffdee29da389ab2c2b042710acac8234e8ebe22fcaf3940",
    "094f20acb6d225bf001ed0ffd04d713fc496d78d37f71eb42af24b52b2f32663",
    "690d06ffc77d4c5aecb292819af27e48118299f568f9bdd4cd7d8a78a5ac3266",
    "0b4dd1c4458476616312ebfe847cf508b63df8f8b75dcc0a22ead5310d7a8f52",
    "6d1ee89d299127ab631f7a9615931c1c96f727e73e67f3fad94bc1753ac5924c",
    "409fc15cd70956e0c43cfaae4d1898be4ea06849d1cc2500c8e4319214bfa90c",
    "17144e6dc953ec6f9b46dd50af7c56840f3f6711ea50595f6bcf9414886e1531",
    "80e06389a5aff38e97242b4017367c6a40ee386c2b05773ecd0e2af0e41d2fc5",
    "34a5e3ec44b0e0475271d9148cb98c80c1cf8b99f7350c8c47b6b9dd2b49a8e1",
    "3341d59f6ffed4e95d7d3bb6a1dd5e9cfa5afada25db836146dc8bf96ced64db",
    # SourceLink 8.0.0 and Microsoft.Build.Tasks.Git 10.0.401
    "bd350acbe1f63d81827c4297bbb1536334278d90082bae272fb6af7a7ed26682",
    "a0162f71ea11af00ad6279ad66c95f15850001e3f1a7d5a13abaca7301f65033",
    "34309c14bf3fa34de98b3cbc518d01ffe2c3839e3ce0a229c38601565d53f541",
    "d9217e49752b6b4138a4220513f9b9fcd3c59c3308dd88930ff20ca92cb15484",
    "cf8b5e2b31ce65c7664e923b1a581cca5ecdc9597f8347550c12ae4094fd75b4",
    "badfb7082412a9beb0c11a65ab8bd4d03c11b17dbd639844c9bded893862eb5d",
    "cc45f21409e5495bc7a82bc9f7cc7da5cb18dd67a94835441ab87dae0cefc1be",
    "f43f2f74ce89aa36418245c1f2be0d85014944632b6393bd2e3760d1fa0cdf44",
    "49be5f506c132876b5a1770985154fa6c1a8f6c5ac331271ea4ba74460ef2cac",
    "2cde1e2564517da3146d477f3b34c6ae514db7c61458b42c1f980b350525d442",
    "0857fe94e0260bf611ae5a06aa3280b4784ec7294080f10393f4bf77bc92517c",
    "9d3117d47a8c060fa0c2075f4a3d7d18e81160882e6eac4015300f0d4a9c6c05",
    "19f1190911af0eb3bebc932fbc77faef80e2255c8e1c72b74bee72596ba4de9d",
    "bdeb07f359586099fa9795ca47dfe6897492db852dbd9955cc75aea302a7fcbf",
    "4eaea071cb6ddbe0eea48bbacd6f16ef6d3affe5ef7bcff8eefcd4edbfb325e7",
    "79a7859f34aaf94aba3a9cc1ed2db98f04fdc8ab519cddb15bb805fcc3f7f141",
    "5eedeb0de9f99b3c3e656a8e662e0234017e9f39d761c51101cc9cc0f7c0a2d6",
    "81c8df98694c6bd9533da848c8050a0def79b4dc6c06473bfe170f77bb5fbd51",
    "9f0abec8cfc4721a7984c422b4c14a0a31d199ad46d41fec7c387c696ca3fba6",
    # Microsoft.NET.Test.Sdk 17.11.1
    "d074738813cee4241a75e35ae752e4c2c3a29c807e7e9b4297a171b55ccbeff5",
})
ALLOWED_EXTERNAL_TASK_ASSEMBLY_HASHES = frozenset({
    # Microsoft.Build.Tasks.Git 10.0.401 tools/net
    "2c3e4352ff8633fea685a2e04639b79d12949149214a7fb9d3005d5133b8bd92",
    # Microsoft.SourceLink.Common 8.0.0 tools/core
    "7df139c4969a6b46963042f1c4813a58850a8b2ce5f3f661f647ccea095c125d",
    # Microsoft.SourceLink.GitHub 8.0.0 tools/core
    "45ae5e7e07b60d3f0d500041833d9a294926b689ed6ce6088804c6c020bc6a95",
    # Nerdbank.GitVersioning 3.11.13-beta MSBuildCore
    "aead4ade4c2a30dc3e46ec290564db67a195f14352de09cf1d6ea151ef26a4f6",
})


class CertificationError(Exception):
    pass


ARCHIVE_READ_ERRORS = (
    OSError, ValueError, RuntimeError, tarfile.TarError, zipfile.BadZipFile,
    EOFError, zlib.error,
    *(getattr(codec, name) for codec, name in (
        (getattr(zipfile, "lzma", None), "LZMAError"),
        (getattr(zipfile, "zstd", None), "ZstdError"),
    ) if codec is not None),
)


@contextlib.contextmanager
def archive_read_errors(path: Path, label: str = "package archive") -> Iterator[None]:
    try:
        yield
    except ARCHIVE_READ_ERRORS as error:
        raise CertificationError(f"invalid {label} {path}: {error}") from error


@dataclass(frozen=True)
class FileIdentity:
    path: str
    mode: int
    size: int
    sha256: str


@dataclass(frozen=True)
class DirectoryIdentity(FileIdentity):
    kind: str = "directory"


@dataclass(frozen=True)
class CommandResult:
    receipt: str
    exit_code: int
    duration_seconds: float
    stdout_sha256: str
    events: str | None = None
    event_key: bytes | None = None


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def sha512_file(path: Path) -> str:
    digest = hashlib.sha512()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def authenticated_events(data: bytes, key: bytes) -> list[dict[str, Any]]:
    events = []
    for expected_sequence, line in enumerate(data.splitlines()):
        try:
            envelope = json.loads(line)
            sequence = int(envelope["sequence"])
            payload_json = envelope["payload"]
            mac = envelope["mac"]
        except (KeyError, TypeError, ValueError, json.JSONDecodeError) as error:
            raise CertificationError("invalid authenticated test event") from error
        if not isinstance(payload_json, str):
            raise CertificationError("invalid authenticated test event payload")
        payload_bytes = payload_json.encode()
        expected = hmac.new(
            key, str(sequence).encode() + b"\n" + payload_bytes,
            hashlib.sha256).hexdigest()
        if sequence != expected_sequence or not hmac.compare_digest(mac, expected):
            raise CertificationError("forged or replayed test supervisor event")
        events.append(json.loads(payload_json))
    return events


def positive_test_count(events: list[dict[str, Any]], test_target: Path) -> int:
    starts = [event for event in events if event.get("type") == "started"]
    completed = [event for event in events if event.get("type") == "completed"]
    results = [event for event in events if event.get("type") == "result"]
    if len(starts) != 1 or len(completed) != 1:
        raise CertificationError("test supervisor did not observe one complete run")
    target = real(test_target)
    if any(
        not isinstance(result.get("source"), str)
        or real(Path(result["source"])) != target
        for result in results
    ):
        raise CertificationError("test result is not from the accepted test assembly")
    summary = completed[0]
    total = int(summary.get("total", 0))
    failed = int(summary.get("failed", 0))
    if (total <= 0 or total != len(results) or failed != 0
            or summary.get("canceled") or summary.get("aborted")
            or any(result.get("outcome") != "Passed" for result in results)):
        raise CertificationError(
            f"test evidence is not a positive completed pass: "
            f"total={total}, observed={len(results)}, failed={failed}")
    return total


def verify_receipt_set(
    run_id: str, paths: list[Path],
    expected_hashes: dict[str, str] | None = None,
    expectations: dict[str, dict[str, Any]] | None = None,
) -> None:
    seen_paths: set[Path] = set()
    seen_nonces: set[str] = set()
    for path in paths:
        if path in seen_paths:
            raise CertificationError(f"replayed command receipt: {path}")
        seen_paths.add(path)
        if not path.is_file():
            raise CertificationError(f"command receipt is missing: {path}")
        expected_hash = (expected_hashes or {}).get(str(path))
        if expected_hash is not None and sha256_file(path) != expected_hash:
            raise CertificationError(f"command receipt changed: {path}")
        receipt = json.loads(path.read_text(encoding="utf-8"))
        if receipt.get("runId") != run_id or receipt.get("exitCode") != 0:
            raise CertificationError(f"stale or failed command receipt: {path}")
        expected = (expectations or {}).get(str(path))
        if expected is not None and any(
                receipt.get(key) != value for key, value in expected.items()):
            raise CertificationError(f"mismatched command receipt: {path}")
        nonce = receipt.get("nonceCommitment")
        if (not isinstance(nonce, str) or len(nonce) != 64
                or nonce in seen_nonces):
            raise CertificationError(f"replayed command receipt: {path}")
        seen_nonces.add(nonce)
        if (not isinstance(receipt.get("pid"), int) or receipt["pid"] <= 0
                or not isinstance(receipt.get("arguments"), list)
                or not receipt["arguments"]
                or not receipt.get("sandboxArgumentsSha256")
                or not receipt.get("graphIdentity")
                or receipt.get("completedNs", 0) < receipt.get("startedNs", 0)):
            raise CertificationError(f"incomplete command receipt: {path}")
        stdout = receipt.get("stdout", {})
        stdout_path = Path(stdout.get("path", ""))
        if (not stdout_path.is_file()
                or sha256_file(stdout_path) != stdout.get("sha256")):
            raise CertificationError(f"command log changed: {stdout_path}")
        for output in receipt.get("outputs", []):
            target = Path(output["path"])
            if (not target.is_file()
                    or target.stat().st_size != output["size"]
                    or sha256_file(target) != output["sha256"]):
                raise CertificationError(
                    f"receipt output changed after command: {target}")
        events = receipt.get("events")
        if events is not None:
            event_path = Path(events["path"])
            if (not event_path.is_file()
                    or sha256_file(event_path) != events["sha256"]
                    or not isinstance(events.get("processPid"), int)
                    or events["processPid"] <= 0
                    or not isinstance(events.get("challengeCommitment"), str)
                    or len(events["challengeCommitment"]) != 64):
                raise CertificationError(
                    f"test supervisor evidence changed: {event_path}")


def atomic_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() and (path.is_symlink() or not path.is_file()):
        raise CertificationError(f"refusing unsafe controller destination {path}")
    temporary = path.with_name(f".{path.name}.{secrets.token_hex(8)}.new")
    try:
        with temporary.open("xb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def atomic_copy_file(source: Path, destination: Path) -> None:
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.is_symlink() or (destination.exists() and not destination.is_file()):
        raise CertificationError(f"refusing unsafe controller destination {destination}")
    temporary = destination.with_name(f".{destination.name}.{secrets.token_hex(8)}.new")
    try:
        with source.open("rb") as reader, temporary.open("xb") as writer:
            for chunk in iter(lambda: reader.read(1024 * 1024), b""):
                writer.write(chunk)
            writer.flush()
            os.fsync(writer.fileno())
        os.replace(temporary, destination)
    finally:
        temporary.unlink(missing_ok=True)


def atomic_json(path: Path, value: Any) -> None:
    atomic_bytes(path, (json.dumps(value, indent=2, sort_keys=True) + "\n").encode())


def real(path: Path) -> Path:
    return Path(os.path.realpath(path))


def reject_path_alias(label: str, path: Path) -> None:
    lexical = Path(os.path.abspath(path))
    for component in (lexical, *lexical.parents):
        if component.is_symlink():
            raise CertificationError(f"{label} uses a symbolic-link path: {component}")


def contains(parent: Path, child: Path) -> bool:
    try:
        child.relative_to(parent)
        return True
    except ValueError:
        return False


def accepted_input_hash(
    path: Path, trusted_roots: list[Path], accepted_hashes: dict[str, str],
) -> str:
    path = real(path)
    if not path.is_file():
        raise CertificationError(f"resolved compilation input is missing: {path}")
    actual = sha256_file(path)
    if (not any(contains(real(root), path) for root in trusted_roots)
            and accepted_hashes.get(str(path)) != actual):
        raise CertificationError(f"resolved compilation input is outside accepted roots: {path}")
    return actual


def accepted_test_adapter(path: Path, allowed_hashes: set[str]) -> str:
    actual = sha256_file(path) if path.is_file() else ""
    if actual not in ALLOWED_TEST_ADAPTER_HASHES or actual not in allowed_hashes:
        raise CertificationError(f"test adapter is not hash-allowlisted: {path}")
    return actual


def locked_package_destination_paths(rel_parts: tuple[str, ...]) -> set[str]:
    if not rel_parts:
        return set()
    folded = tuple(part.casefold() for part in rel_parts)
    destinations = {"/".join(folded)}
    if len(folded) >= 3 and folded[0] in {"lib", "ref"}:
        destinations.add("/".join(folded[2:]))
    elif len(folded) >= 5 and folded[0] == "runtimes" and folded[2] in {"lib", "nativeassets"}:
        destinations.add("/".join(folded[4:]))
    elif len(folded) >= 4 and folded[0] == "runtimes" and folded[2] == "native":
        destinations.add("/".join(folded[3:]))
    elif len(folded) >= 4 and folded[0] == "contentfiles":
        destinations.add("/".join(folded[3:]))
    elif len(folded) >= 2 and folded[0] in {"build", "buildtransitive", "buildmultitargeting"}:
        destinations.add("/".join(folded[1:]))
        if len(folded) >= 3:
            destinations.add("/".join(folded[2:]))
        if len(folded) >= 4:
            destinations.add("/".join(folded[3:]))
    return {item for item in destinations if item}


def validate_vstest_extensions(
    root: Path, allowed_hashes: set[str], package_root: Path | None = None,
    allowed_test_host_hashes: set[str] = ALLOWED_TEST_HOST_HASHES,
    allowed_package_manifests: set[str] = ALLOWED_TEST_PLATFORM_PACKAGE_MANIFESTS,
) -> None:
    approved_package_roots = []
    if package_root is not None:
        for package_id in (
            "microsoft.testplatform.testhost",
            "microsoft.testplatform.objectmodel",
        ):
            package_id_root = package_root / package_id
            for version in (
                    package_id_root.iterdir() if package_id_root.is_dir() else ()):
                if (version.is_dir()
                        and sha256_bytes(json.dumps(
                            [asdict(row) for row in directory_manifest(version)],
                            sort_keys=True).encode())
                        in allowed_package_manifests):
                    approved_package_roots.append(version)
    package_files = [
        path
        for approved_root in approved_package_roots
        for path in approved_root.rglob("*")
        if path.is_file()
    ]
    package_hashes = {sha256_file(path) for path in package_files}
    package_by_name: dict[str, set[str]] = {}
    for path in package_files:
        package_by_name.setdefault(path.name.casefold(), set()).add(
            sha256_file(path))
    locked_package_names: set[str] = set()
    locked_package_by_dest: dict[str, set[str]] = {}
    if package_root is not None and package_root.is_dir():
        for package_id_root in package_root.iterdir():
            if (not package_id_root.is_dir()
                    or package_id_root.name.casefold() == SDK_ID.casefold()):
                continue
            for version in package_id_root.iterdir():
                if not version.is_dir():
                    continue
                for path in version.rglob("*"):
                    if path.is_file():
                        digest = sha256_file(path)
                        locked_package_names.add(path.name.casefold())
                        rel_parts = path.relative_to(version).parts
                        for dest_rel in locked_package_destination_paths(rel_parts):
                            locked_package_by_dest.setdefault(
                                dest_rel, set()).add(digest)
    output_directories = {
        marker.parent
        for marker in root.rglob("*")
        if marker.is_file()
        and (marker.name.casefold() == "testhost.dll"
             or marker.name.casefold().endswith(".deps.json"))
    } or {root}
    testhost_directories: set[Path] = set()
    for path in root.rglob("*"):
        if not path.is_file():
            continue
        name = path.name.casefold()
        enclosing_outputs = [
            directory for directory in output_directories
            if directory == path.parent or directory in path.parents
        ]
        output_dir = (
            max(enclosing_outputs, key=lambda d: len(d.parts))
            if enclosing_outputs else root
        )
        dest_rel = path.relative_to(output_dir).as_posix().casefold()
        if name in APPROVED_TEST_ADAPTER_CLOSURE:
            accepted_test_adapter(path, allowed_hashes)
        elif name.endswith("testadapter.dll"):
            raise CertificationError(f"test adapter is not hash-allowlisted: {path}")
        elif name == "testhost.dll":
            digest = sha256_file(path)
            if digest not in allowed_test_host_hashes or digest not in package_hashes:
                raise CertificationError(
                    f"test host is not an approved package payload: {path}")
            testhost_directories.add(path.parent)
        elif (name in {"testhost.deps.json", "testhost.runtimeconfig.json"}
              or name.startswith(("microsoft.testplatform.",
                                  "microsoft.visualstudio.testplatform."))):
            if sha256_file(path) not in package_by_name.get(name, set()):
                raise CertificationError(
                    f"test host runtime closure is not an approved package payload: {path}")
        elif name.endswith((
            "testlogger.dll", "datacollector.dll",
            "testruntimeprovider.dll",
        )):
            raise CertificationError(
                f"project-supplied VSTest extension is unsupported: {path}")
        if (dest_rel in locked_package_by_dest
                or name in locked_package_names):
            if sha256_file(path) not in locked_package_by_dest.get(dest_rel, set()):
                raise CertificationError(
                    f"test output package asset differs from the locked package: {path}")
    for directory in testhost_directories:
        deps = directory / "testhost.deps.json"
        runtimeconfig = directory / "testhost.runtimeconfig.json"
        # The SDK does not copy testhost.deps.json on Linux and no package ships
        # testhost.runtimeconfig.json, so VSTest falls back to the test
        # assembly's own manifests (authenticated by the certified runtime
        # closure). A present file must still match the locked package.
        for present in (deps, runtimeconfig):
            if (present.is_file() and sha256_file(present)
                    not in package_by_name.get(present.name.casefold(), set())):
                raise CertificationError(
                    f"test host runtime closure differs from the locked package: {present}")
        if not deps.is_file():
            continue
        try:
            document = json.loads(deps.read_text(encoding="utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise CertificationError(f"invalid test host dependency manifest: {deps}") from error
        target_name = document.get("runtimeTarget", {}).get("name")
        target = document.get("targets", {}).get(target_name)
        if not isinstance(target, dict):
            raise CertificationError(
                f"test host dependency manifest has no active runtime target: {deps}")
        runtime_assets = {
            Path(asset).name.casefold()
            for library in target.values()
            for group in ("runtime", "runtimeTargets", "native")
            for asset in library.get(group, {})
        }
        for name in sorted(runtime_assets & package_by_name.keys()):
            candidates = [
                path for path in directory.rglob("*")
                if path.is_file() and path.name.casefold() == name
            ]
            if (len(candidates) != 1
                    or sha256_file(candidates[0]) not in package_by_name[name]):
                raise CertificationError(
                    f"test host runtime closure differs from the locked package: {name}")


def validate_certified_runtime_closure(
    test_target: Path, output_root: Path, assemblies: list[str],
) -> None:
    deps = test_target.with_suffix(".deps.json")
    try:
        document = json.loads(deps.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise CertificationError(
            f"test assembly has no valid runtime dependency graph: {deps}") from error
    target_name = document.get("runtimeTarget", {}).get("name")
    target = document.get("targets", {}).get(target_name)
    if not isinstance(target, dict):
        raise CertificationError(
            f"test assembly has no active runtime target: {deps}")
    runtime_names = {
        Path(asset).name.casefold()
        for library in target.values()
        for group in ("runtime", "runtimeTargets")
        for asset in library.get(group, {})
    }
    certified = 0
    for relative in assemblies:
        source = output_root / relative
        if source.name.casefold() not in runtime_names:
            continue
        loaded = test_target.parent / source.name
        if (not loaded.is_file()
                or sha256_file(loaded) != sha256_file(source)):
            raise CertificationError(
                f"test runtime does not use the certified output: {source.name}")
        certified += 1
    if not certified:
        raise CertificationError(
            "test runtime dependency graph contains no certified output")


def resolution_properties(properties: dict[str, str]) -> dict[str, str]:
    resolved = dict(properties)
    resolved["BuildProjectReferences"] = "false"
    return resolved


def require_frozen_graph(
    current: dict[str, Any], frozen: dict[str, Any], boundary: str,
) -> None:
    expected = {
        name: frozen[name] for name in current if name in frozen
    }
    if current != expected:
        raise CertificationError(
            f"frozen graph changed at {boundary}: "
            f"{first_difference(current, expected)}")


def msbuild_property_arg(name: str, value: Any) -> str:
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.]*", name):
        raise CertificationError(f"unsafe MSBuild property name: {name!r}")
    text = str(value)
    if "\0" in text:
        raise CertificationError(f"unsafe MSBuild property value for {name}")
    escaped = "".join({
        "%": "%25", ";": "%3B", ",": "%2C",
        "\r": "%0D", "\n": "%0A",
    }.get(character, character) for character in text)
    return f"-p:{name}={escaped}"


def accepted_logical_path(path: Path, roots: list[tuple[str, Path]]) -> str:
    path = real(path)
    for label, root in roots:
        root = real(root)
        if contains(root, path):
            relative = path.relative_to(root).as_posix()
            return f"{label}/{relative}" if label else relative
    raise CertificationError(f"input has no accepted logical root: {path}")


def first_difference(left: Any, right: Any, path: str = "$") -> str:
    if type(left) is not type(right):
        return f"{path}: {type(left).__name__} != {type(right).__name__}"
    if isinstance(left, dict):
        if left.keys() != right.keys():
            return f"{path}: keys {sorted(left)} != {sorted(right)}"
        for key in left:
            if left[key] != right[key]:
                return first_difference(left[key], right[key], f"{path}.{key}")
    elif isinstance(left, list):
        if len(left) != len(right):
            left_text = {json.dumps(item, sort_keys=True, default=str) for item in left}
            right_text = {json.dumps(item, sort_keys=True, default=str) for item in right}
            return (f"{path}: lengths {len(left)} != {len(right)}; "
                    f"only-current={sorted(left_text - right_text)[:3]}; "
                    f"only-frozen={sorted(right_text - left_text)[:3]}")
        for index, (left_item, right_item) in enumerate(zip(left, right)):
            if left_item != right_item:
                return first_difference(
                    left_item, right_item, f"{path}[{index}]")
    elif left != right:
        return f"{path}: {left!r} != {right!r}"
    return path


def reject_root_collisions(named: dict[str, Path]) -> None:
    resolved = {name: real(path) for name, path in named.items()}
    for name, path in resolved.items():
        if path.exists() and path.is_symlink():
            raise CertificationError(f"{name} is a symbolic link: {path}")
    pairs = list(resolved.items())
    for index, (left_name, left) in enumerate(pairs):
        for right_name, right in pairs[index + 1:]:
            if left == right or contains(left, right) or contains(right, left):
                raise CertificationError(
                    f"{left_name} and {right_name} are not disjoint: {left} / {right}")


def git_invocation(tree: Path, *arguments: str) -> tuple[list[str], dict[str, str]]:
    executable = shutil.which("git", path=os.defpath)
    if executable is None:
        raise CertificationError("git executable not found")
    command = [
        executable,
        "-c", "core.fsmonitor=false",
        "-c", "core.hooksPath=/dev/null",
        "-c", "maintenance.auto=false",
        "-c", "fetch.autoMaintenance=false",
        "-C", str(tree),
        *arguments,
    ]
    environment = {
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_NO_LAZY_FETCH": "1",
        "GIT_NO_REPLACE_OBJECTS": "1",
        "LC_ALL": "C",
        "PATH": os.defpath,
    }
    return command, environment


def git_snapshot_entries(
    tree: Path,
) -> tuple[list[tuple[str, int, str]], dict[str, str]]:
    command, git_env = git_invocation(tree, "rev-parse", "--show-toplevel")
    probe = subprocess.run(
        command,
        capture_output=True, text=True, env=git_env)
    if probe.returncode != 0 or real(Path(probe.stdout.strip())) != real(tree):
        raise CertificationError(
            "caller tree must be the root of a clean Git worktree")
    command, git_env = git_invocation(tree, "rev-parse", "HEAD")
    commit = subprocess.run(
        command,
        capture_output=True, text=True, check=True, env=git_env).stdout.strip()
    command, git_env = git_invocation(tree, "rev-parse", "HEAD^{tree}")
    git_tree = subprocess.run(
        command,
        capture_output=True, text=True, check=True, env=git_env).stdout.strip()
    command, git_env = git_invocation(
        tree, "ls-tree", "-rz", "--full-tree", "-r", commit)
    raw = subprocess.run(
        command,
        capture_output=True, check=True, env=git_env).stdout
    entries = []
    for row in raw.split(b"\0"):
        if not row:
            continue
        metadata, name = row.split(b"\t", 1)
        mode, object_type, object_id = metadata.decode().split()
        if object_type != "blob" or mode not in {"100644", "100755"}:
            raise CertificationError(
                f"unsupported Git tree entry {os.fsdecode(name)}: {mode} {object_type}")
        if b"\r" in name or b"\n" in name:
            raise CertificationError("snapshot paths cannot contain CR or LF")
        entries.append((
            os.fsdecode(name),
            0o755 if mode == "100755" else 0o644,
            object_id,
        ))
    command, git_env = git_invocation(tree, "ls-files", "-sz")
    index_rows = subprocess.run(
        command, capture_output=True, check=True, env=git_env).stdout
    index_entries = []
    for row in index_rows.split(b"\0"):
        if not row:
            continue
        metadata, name = row.split(b"\t", 1)
        mode, object_id, stage = metadata.decode().split()
        index_entries.append((os.fsdecode(name), mode, object_id, stage))
    expected_index = sorted(
        (name, "100755" if mode == 0o755 else "100644", object_id, "0")
        for name, mode, object_id in entries
    )
    if sorted(index_entries) != expected_index:
        raise CertificationError("caller Git index differs from the recorded commit")
    command, git_env = git_invocation(tree, "ls-files", "--debug", "-z")
    debug_rows = subprocess.run(
        command, capture_output=True, check=True, env=git_env).stdout
    remaining = debug_rows
    index_stats: dict[str, tuple[int, ...]] = {}
    while remaining:
        name, separator, remaining = remaining.partition(b"\0")
        if not separator:
            raise CertificationError("Git returned malformed index stat data")
        match = re.match(
            rb"  ctime: (\d+):(\d+)\n"
            rb"  mtime: (\d+):(\d+)\n"
            rb"  dev: (\d+)\tino: (\d+)\n"
            rb"  uid: (\d+)\tgid: (\d+)\n"
            rb"  size: (\d+)\tflags: \d+\n",
            remaining)
        if match is None:
            raise CertificationError("Git returned malformed index stat data")
        index_stats[os.fsdecode(name)] = tuple(map(int, match.groups()))
        remaining = remaining[match.end():]
    for relative, _, _ in entries:
        info = (tree / relative).lstat()
        actual = (
            info.st_ctime_ns // 1_000_000_000,
            info.st_ctime_ns % 1_000_000_000,
            info.st_mtime_ns // 1_000_000_000,
            info.st_mtime_ns % 1_000_000_000,
            info.st_dev & 0xffffffff,
            info.st_ino & 0xffffffff,
            info.st_uid,
            info.st_gid,
            info.st_size,
        )
        if index_stats.get(relative) != actual:
            raise CertificationError(
                f"caller tracked path differs from the Git index: {relative}")
    command, git_env = git_invocation(
        tree, "ls-files", "--others", "--exclude-standard", "-z")
    untracked = subprocess.run(
        command, capture_output=True, check=True, env=git_env).stdout
    if untracked:
        raise CertificationError("caller tree has untracked paths")
    for relative, _, _ in entries:
        identity(tree, tree / relative)
    return entries, {"commit": commit, "tree": git_tree}


def identity(tree: Path, path: Path) -> FileIdentity:
    relative = path.relative_to(tree).as_posix()
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode):
        raise CertificationError(f"symbolic links are unsupported in v1: {relative}")
    if not stat.S_ISREG(info.st_mode):
        raise CertificationError(f"non-regular participating input: {relative}")
    if info.st_nlink != 1:
        raise CertificationError(f"hard-linked participating input: {relative}")
    return FileIdentity(
        relative, stat.S_IMODE(info.st_mode), info.st_size, sha256_file(path))


def tree_identity(tree: Path, path: Path) -> FileIdentity:
    info = path.lstat()
    if stat.S_ISDIR(info.st_mode):
        return DirectoryIdentity(
            path.relative_to(tree).as_posix(), stat.S_IMODE(info.st_mode), 0, "")
    return identity(tree, path)


def normalized_migrated_identity(row: FileIdentity) -> FileIdentity:
    mode = 0o755 if isinstance(row, DirectoryIdentity) or (row.mode & 0o111) else 0o644
    return replace(row, mode=mode)


def manifest_sha256(manifest: list[FileIdentity]) -> str:
    return sha256_bytes(json.dumps(
        [asdict(row) for row in manifest], sort_keys=True).encode())


def manifest_identity(row: dict[str, Any]) -> FileIdentity:
    if row.get("kind") == "directory":
        return DirectoryIdentity(**row)
    if "kind" in row:
        raise CertificationError(f"unsupported manifest entry kind: {row['kind']}")
    return FileIdentity(**row)


def owned_file(path: Path, label: str) -> os.stat_result:
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise CertificationError(f"{label} is not a single-link regular file: {path}")
    return info


def output_inventory(roots: list[Path]) -> list[dict[str, Any]]:
    rows = []
    for root in roots:
        for path in sorted(root.rglob("*")):
            if path.is_symlink():
                raise CertificationError(f"command output is aliased: {path}")
            if path.is_file():
                info = owned_file(path, "command output")
                rows.append({
                    "path": str(path), "size": info.st_size,
                    "sha256": sha256_file(path),
                })
    return rows


def directory_manifest(root: Path) -> list[FileIdentity]:
    rows = []
    for path in sorted(root.rglob("*")):
        if path.is_symlink():
            raise CertificationError(f"toolchain contains a symbolic link: {path}")
        if path.is_file():
            rows.append(identity(root, path))
    return sorted(rows, key=lambda row: row.path)


def verify_output_inventory(roots: list[Path], expected_hashes: dict[str, str]) -> None:
    actual = {row["path"]: row["sha256"] for row in output_inventory(roots)}
    if actual != expected_hashes:
        raise CertificationError("accepted runtime output closure changed")


def verify_caller_unchanged(caller: Path, git_identity: dict[str, str] | None) -> None:
    """Re-prove that the caller is the same clean commit that was frozen."""
    _, current = git_snapshot_entries(caller)
    if current != git_identity:
        raise CertificationError("caller tree changed during certification")


def migrated_tree_manifest(caller: Path) -> list[FileIdentity]:
    if not caller.is_dir():
        raise CertificationError(f"migrated tree does not exist: {caller}")
    manifest: list[FileIdentity] = [tree_identity(caller, caller)]
    for path in sorted(caller.rglob("*")):
        rel = path.relative_to(caller)
        if ".git" in rel.parts:
            continue
        relative = rel.as_posix()
        if "\r" in relative or "\n" in relative:
            raise CertificationError("snapshot paths cannot contain CR or LF")
        manifest.append(tree_identity(caller, path))
    if not any(not isinstance(row, DirectoryIdentity) for row in manifest):
        raise CertificationError(f"migrated tree is empty: {caller}")
    return sorted(manifest, key=lambda row: row.path)


def freeze_migrated_tree(
    caller: Path, snapshot: Path,
) -> tuple[list[FileIdentity], dict[str, str]]:
    reject_root_collisions({"caller tree": caller, "source snapshot": snapshot})
    manifest = migrated_tree_manifest(caller)
    caller_identity = {"callerTreeSha256": manifest_sha256(manifest)}
    snapshot.mkdir()
    for caller_row in manifest:
        row = normalized_migrated_identity(caller_row)
        destination = snapshot / row.path
        if isinstance(row, DirectoryIdentity):
            destination.mkdir(parents=True, exist_ok=True)
            os.chmod(destination, row.mode)
            continue
        source_path = caller / row.path
        data = source_path.read_bytes()
        if len(data) != row.size or sha256_bytes(data) != row.sha256:
            raise CertificationError(f"migrated tree changed while freezing: {row.path}")
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(data)
        os.chmod(destination, row.mode)
    make_read_only(snapshot)
    frozen = [tree_identity(snapshot, snapshot / row.path) for row in manifest]
    verify_manifest(snapshot, frozen)
    verify_migrated_caller_unchanged(caller, caller_identity)
    return frozen, {
        "migratedTreeSha256": manifest_sha256(frozen),
        **caller_identity,
    }


def verify_migrated_caller_unchanged(
    caller: Path, expected_identity: dict[str, str],
) -> None:
    if manifest_sha256(migrated_tree_manifest(caller)) != expected_identity["callerTreeSha256"]:
        raise CertificationError("caller migrated tree changed during certification")


def freeze_source(caller: Path, snapshot: Path) -> tuple[list[FileIdentity], dict[str, str] | None]:
    entries, git_identity = git_snapshot_entries(caller)
    snapshot.mkdir()
    manifest = []
    command, git_env = git_invocation(caller, "cat-file", "--batch")
    process = subprocess.Popen(
        command,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        env=git_env)
    if process.stdin is None or process.stdout is None:
        raise CertificationError("cannot open Git object reader")
    try:
        for relative, mode, object_id in entries:
            process.stdin.write((object_id + "\n").encode())
            process.stdin.flush()
            header = process.stdout.readline().decode().strip().split()
            if len(header) != 3 or header[:2] != [object_id, "blob"]:
                raise CertificationError(f"cannot read Git blob for {relative}")
            data = process.stdout.read(int(header[2]))
            if process.stdout.read(1) != b"\n":
                raise CertificationError(f"truncated Git blob for {relative}")
            destination = snapshot / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(data)
            os.chmod(destination, mode)
            manifest.append(FileIdentity(
                relative, mode, len(data), sha256_bytes(data)))
    finally:
        process.stdin.close()
        process.wait()
    if process.returncode != 0:
        raise CertificationError("Git object reader failed")
    make_read_only(snapshot)
    frozen = [identity(snapshot, snapshot / row.path) for row in manifest]
    verify_manifest(snapshot, frozen)
    return frozen, git_identity


def verify_manifest(root: Path, expected: list[FileIdentity]) -> None:
    try:
        recorded_directories = {
            row.path for row in expected if isinstance(row, DirectoryIdentity)
        }
        expected_directories = recorded_directories | {
            parent.as_posix()
            for row in expected
            for parent in Path(row.path).parents
            if parent != Path(".")
        }
        actual = [tree_identity(root, root)] if "." in recorded_directories else []
        for path in sorted(root.rglob("*")):
            relative = path.relative_to(root).as_posix()
            if path.is_symlink():
                raise CertificationError(
                    f"immutable source manifest contains an alias: {relative}")
            if path.is_dir():
                if relative not in expected_directories:
                    raise CertificationError(
                        f"immutable source manifest has an extra directory: {relative}")
                if relative in recorded_directories:
                    actual.append(tree_identity(root, path))
                continue
            actual.append(identity(root, path))
        actual.sort(key=lambda row: row.path)
    except OSError as error:
        raise CertificationError(
            f"immutable source manifest changed under {root}") from error
    if actual != sorted(expected, key=lambda row: row.path):
        raise CertificationError(f"immutable source manifest changed under {root}")


def make_read_only(root: Path) -> None:
    for path in sorted(root.rglob("*"), reverse=True):
        mode = path.stat().st_mode
        os.chmod(path, mode & ~(stat.S_IWUSR | stat.S_IWGRP | stat.S_IWOTH))
    os.chmod(root, root.stat().st_mode & ~(stat.S_IWUSR | stat.S_IWGRP | stat.S_IWOTH))


def clone_snapshot(snapshot: Path, destination: Path) -> None:
    shutil.copytree(snapshot, destination, copy_function=shutil.copy2)
    for path in [destination, *destination.rglob("*")]:
        if path.is_dir():
            os.chmod(path, path.stat().st_mode | stat.S_IWUSR)
        elif path.is_file():
            os.chmod(path, path.stat().st_mode | stat.S_IWUSR)


def package_version(path: Path) -> str:
    try:
        return packer.package_version(path)
    except packer.SelfHostError as error:
        raise CertificationError(str(error)) from error


def package_component(value: Any, label: str) -> str:
    if not isinstance(value, str) or not PACKAGE_COMPONENT_RE.fullmatch(value):
        raise CertificationError(f"unsafe package {label}: {value!r}")
    return value


def validated_archive_members(
    archive: zipfile.ZipFile | tarfile.TarFile,
) -> list[tuple[Path, Any, bool]]:
    members = archive.infolist() if isinstance(archive, zipfile.ZipFile) else archive.getmembers()
    nodes: dict[tuple[str, ...], tuple[tuple[str, ...], bool]] = {}
    explicit: set[tuple[str, ...]] = set()
    result = []
    for member in members:
        if isinstance(member, zipfile.ZipInfo):
            raw_name = member.orig_filename
            directory = member.is_dir() or raw_name.endswith("\\")
            kind = stat.S_IFMT(member.external_attr >> 16)
            regular = kind in (0, stat.S_IFDIR if directory else stat.S_IFREG)
        else:
            raw_name = member.name
            directory = member.isdir()
            regular = directory or member.isfile()
        name = raw_name.replace("\\", "/")
        parts = tuple(part for part in name.split("/") if part and part != ".")
        if (name.startswith("/") or not parts and not directory
                or any(char in name for char in ("\0", "\r", "\n", ":"))
                or ".." in parts or any(part.endswith((" ", ".")) for part in parts)):
            raise CertificationError(f"unsafe archive entry: {raw_name!r}")
        if not regular:
            raise CertificationError(f"unsupported non-regular archive entry: {raw_name!r}")
        key = tuple(unicodedata.normalize("NFC", part).casefold() for part in parts)
        if key in explicit:
            raise CertificationError(f"colliding archive path: {raw_name!r}")
        for length in range(1, len(parts) + 1):
            prefix, spelling = key[:length], parts[:length]
            old = nodes.get(prefix)
            leaf = length == len(parts)
            if old is not None and (
                old[0] != spelling or not old[1] or leaf and not directory
            ):
                raise CertificationError(f"colliding archive path: {raw_name!r}")
            nodes[prefix] = (spelling, directory if leaf else True)
        explicit.add(key)
        result.append((Path(*parts), member, directory))
    return result


def extract_verified_package(
    source: Path, destination: Path, content_hash: str | None = None,
) -> Path:
    nupkgs = list(source.glob("*.nupkg"))
    hash_files = list(source.glob("*.nupkg.sha512"))
    if len(nupkgs) != 1 or len(hash_files) != 1:
        raise CertificationError(
            f"package cache entry must contain one nupkg and hash: {source}")
    package_hash = base64.b64encode(
        hashlib.sha512(nupkgs[0].read_bytes()).digest()).decode()
    with archive_read_errors(hash_files[0]):
        if hash_files[0].read_text(encoding="utf-8").strip() != package_hash:
            raise CertificationError(f"package archive hash is invalid: {source}")
    with archive_read_errors(nupkgs[0]), zipfile.ZipFile(nupkgs[0]) as archive:
        members = validated_archive_members(archive)
        if destination.exists():
            shutil.rmtree(destination)
        destination.mkdir(parents=True)
        for name, info, directory in members:
            if directory:
                (destination / name).mkdir(parents=True, exist_ok=True)
                continue
            target = destination / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(archive.read(info))
    atomic_bytes(destination / nupkgs[0].name, nupkgs[0].read_bytes())
    atomic_bytes(
        destination / hash_files[0].name, (package_hash + "\n").encode())
    atomic_json(destination / ".nupkg.metadata", {
        "version": 2,
        "contentHash": content_hash or package_hash,
        "source": "adr0198-controller",
    })
    return nupkgs[0]


def probe_sandbox(tree: Path, writable: Path, denied: list[Path]) -> None:
    state = writable.parent / "controller-probe"
    toolchain = state / "toolchains" / "probe"
    offline_feed = state / "mutable" / "probe" / "offline-feed"
    temp = state / "mutable" / "probe" / "runtime" / "temp"
    for path in (writable, toolchain, offline_feed, temp):
        path.mkdir(parents=True, exist_ok=True)
    controller = object.__new__(Controller)
    controller.mutable = state / "mutable"
    controller.toolchains = state / "toolchains"
    controller.bwrap = real(Path(shutil.which("bwrap", path=os.defpath) or ""))
    if not controller.bwrap.is_file():
        raise CertificationError("bubblewrap is required for the ADR-0198 restricted boundary")
    script = [
        "set -eu",
        f"! touch {shlex.quote(str(tree / 'forbidden-write'))}",
        'test -z "${ADR0198_PROBE_SECRET-}"',
        f"touch {shlex.quote(str(writable / 'allowed-write'))}",
    ]
    for path in denied:
        script.append(f"test ! -e {shlex.quote(str(path))}")
        script.append(f"! touch {shlex.quote(str(path))}")
    script.append(
        "! /usr/bin/python3 -c "
        + shlex.quote(
            "import socket; socket.create_connection(('1.1.1.1', 53), 0.2)"))
    command = ["/bin/sh", "-c", "; ".join(script)]
    env = {
        "ADR0198_STAGE": "probe",
        "PATH": "/usr/bin:/bin",
        "HOME": str(writable),
        "TMPDIR": str(temp),
        "TEMP": str(temp),
        "TMP": str(temp),
    }
    parent, child = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        child.set_inheritable(True)
        env["ADR0198_TEST_EVENT_FD"] = str(child.fileno())
        script.insert(
            1,
            "/usr/bin/python3 -c "
            + shlex.quote(
                "import os; os.write(int(os.environ['ADR0198_TEST_EVENT_FD']), b'ready\\n')"))
        command = ["/bin/sh", "-c", "; ".join(script)]
        result = subprocess.run(
            controller.sandbox_command(tree, [writable], command, env),
            capture_output=True, text=True, timeout=30,
            env={**os.environ, "ADR0198_PROBE_SECRET": "must-not-cross"},
            pass_fds=(child.fileno(),))
        child.close()
        parent.settimeout(5)
        event = parent.recv(64)
        if result.returncode != 0 or event != b"ready\n":
            raise CertificationError(
                "sandbox probe failed:\n" + result.stdout + result.stderr)
    finally:
        parent.close()
        child.close()


def package_payload_hash(path: Path) -> str:
    digest = hashlib.sha256()
    with archive_read_errors(path), zipfile.ZipFile(path) as archive:
        members = sorted(validated_archive_members(archive), key=lambda row: row[1].filename)
        for _, info, directory in members:
            if directory:
                continue
            encoded = info.filename.encode()
            data = archive.read(info)
            digest.update(len(encoded).to_bytes(4, "little"))
            digest.update(encoded)
            digest.update(len(data).to_bytes(8, "little"))
            digest.update(hashlib.sha256(data).digest())
    return digest.hexdigest()


def verify_resolved_sdk_payload(package: Path, resolved: Path) -> str:
    expected: dict[str, str] = {}
    with archive_read_errors(package), zipfile.ZipFile(package) as archive:
        for relative, info, directory in validated_archive_members(archive):
            name = relative.as_posix()
            if directory or not name.startswith(("Sdk/", "tools/", "build/")):
                continue
            expected[name] = sha256_bytes(archive.read(info))
    actual: dict[str, str] = {}
    for root in ("Sdk", "tools", "build"):
        directory = resolved / root
        if not directory.is_dir():
            continue
        for path in directory.rglob("*"):
            if path.is_file():
                actual[path.relative_to(resolved).as_posix()] = sha256_file(path)
    if expected != actual:
        missing = sorted(expected.keys() - actual.keys())
        extra = sorted(actual.keys() - expected.keys())
        changed = sorted(
            name for name in expected.keys() & actual.keys()
            if expected[name] != actual[name])
        details = [
            *(f"missing {name}" for name in missing),
            *(f"extra {name}" for name in extra),
            *(f"changed {name}" for name in changed),
        ]
        raise CertificationError(
            "resolved Gsharp.NET.Sdk payload differs from the accepted package:\n  "
            + "\n  ".join(details))
    return sha256_bytes(
        json.dumps(actual, sort_keys=True, separators=(",", ":")).encode())


def pin_matches(tree: Path, version: str) -> None:
    path = tree / "global.json"
    if not path.is_file():
        raise CertificationError("source snapshot has no global.json")
    try:
        document = json.loads(packer.strip_json_comments(path.read_text(encoding="utf-8-sig")))
        pins = document["msbuild-sdks"]
    except (KeyError, TypeError, ValueError) as error:
        raise CertificationError("global.json has no usable msbuild-sdks map") from error
    selected = [value for name, value in pins.items() if name.casefold() == SDK_ID.casefold()]
    if selected != [version]:
        raise CertificationError(
            f"source global.json must already pin {SDK_ID}/{version}; got {selected}")


def atomic_pin(tree: Path, version: str) -> None:
    path = tree / "global.json"
    if path.is_symlink() or path.stat().st_nlink != 1:
        raise CertificationError("global.json is aliased")
    raw = path.read_bytes()
    document = json.loads(packer.strip_json_comments(raw.decode("utf-8-sig")))
    pins = document.setdefault("msbuild-sdks", {})
    if not isinstance(pins, dict):
        raise CertificationError("global.json msbuild-sdks is not an object")
    for name in [name for name in pins if name.casefold() == SDK_ID.casefold()]:
        del pins[name]
    pins[SDK_ID] = version
    bom = b"\xef\xbb\xbf" if raw.startswith(b"\xef\xbb\xbf") else b""
    atomic_bytes(path, bom + (json.dumps(document, indent=2) + "\n").encode())


def stage_package(tree: Path, package: Path) -> Path:
    feed = tree / ".nugs"
    feed.mkdir(exist_ok=True)
    destination = feed / package.name
    if destination.exists() and (destination.is_symlink() or destination.stat().st_nlink != 1):
        raise CertificationError(f"package feed destination is aliased: {destination}")
    content = package.read_bytes()
    if destination.exists():
        # A tracked file at the destination is part of the frozen snapshot: an
        # identical one is left alone, a different one is a collision.
        if destination.read_bytes() != content:
            raise CertificationError(
                f"package feed destination collides with a different tracked file: {destination}")
        return destination
    atomic_bytes(destination, content)
    return destination


def reject_secret_restore_configuration(tree: Path) -> None:
    secret_words = re.compile(
        r"(ClearTextPassword|Password|Token|ApiKey|Username|ValidAuthenticationTypes)",
        re.IGNORECASE)
    for name in ("nuget.config", "NuGet.Config"):
        for path in tree.rglob(name):
            try:
                root = ET.parse(path).getroot()
            except (ET.ParseError, OSError) as error:
                raise CertificationError(
                    f"cannot inspect restore configuration: {path.relative_to(tree)}") from error
            for element in root.iter():
                fields = [
                    element.tag.rsplit("}", 1)[-1],
                    *element.attrib,
                    *element.attrib.values(),
                ]
                if any(secret_words.search(field) for field in fields):
                    raise CertificationError(
                        "secret-bearing restore configuration is unsupported in v1: "
                        f"{path.relative_to(tree)}")
                for value in element.attrib.values():
                    parsed = urllib.parse.urlsplit(value)
                    if parsed.username is not None or parsed.password is not None:
                        raise CertificationError(
                            "secret-bearing restore configuration is unsupported in v1: "
                            f"{path.relative_to(tree)}")


def inspect_sdk_declarations(relative: str, root: ET.Element) -> None:
    for element in root.iter():
        tag = element.tag.rsplit("}", 1)[-1]
        declarations = element.attrib.get("Sdk", "").split(";")
        if tag == "Sdk":
            declarations.append(element.attrib.get("Name", ""))
        for declaration in declarations:
            name, slash, selected = declaration.strip().partition("/")
            version = selected if slash else element.attrib.get("Version", "")
            if name.casefold() == SDK_ID.casefold() and version:
                raise CertificationError(
                    f"{relative} overrides the global SDK pin with {name}/{version}")


def xml_definition_hash(element: ET.Element) -> str:
    return sha256_bytes(ET.tostring(element, encoding="utf-8"))


def preprocessed_import_paths(data: bytes) -> set[str]:
    """Absolute files whose content the engine inlined into `-preprocess` output."""
    parser = ET.XMLParser(target=ET.TreeBuilder(insert_comments=True))
    # MSBuild may print host notices (stderr is merged) before the document.
    start = data.find(b"<")
    if start < 0:
        raise CertificationError("preprocessed project document is empty")
    try:
        parser.feed(data[start:])
        root = parser.close()
    except ET.ParseError as error:
        raise CertificationError(f"invalid preprocessed project document: {error}") from error
    paths = set()
    for element in root.iter():
        if element.tag is not ET.Comment:
            continue
        lines = [line.strip() for line in (element.text or "").splitlines()]
        lines = [line for line in lines if line and set(line) != {"="}]
        if lines and lines[-1].startswith("/") and Path(lines[-1]).is_file():
            paths.add(str(real(Path(lines[-1]))))
    return paths


def preprocessed_property_names(data: bytes) -> list[str]:
    start = data.find(b"<Project")
    if start < 0:
        raise CertificationError("preprocessed output has no Project document")
    try:
        root = ET.fromstring(data[start:])
    except ET.ParseError as error:
        raise CertificationError(f"cannot inspect preprocessed property map: {error}") from error
    names = {
        child.tag.rsplit("}", 1)[-1]
        for group in root.iter()
        if group.tag.rsplit("}", 1)[-1] == "PropertyGroup"
        for child in group
        if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.]*", child.tag.rsplit("}", 1)[-1])
    }
    return sorted(names)


def inspect_project_xml(tree: Path, path: Path) -> None:
    try:
        root = ET.parse(path).getroot()
    except (ET.ParseError, OSError) as error:
        raise CertificationError(f"cannot inspect {path}: {error}") from error
    local = {
        name.strip().casefold()
        for name in root.attrib.get("TreatAsLocalProperty", "").split(";")
        if name.strip()
    }
    if local:
        raise CertificationError(
            f"{path.relative_to(tree)} exempts protected properties controlled by the controller: "
            f"{', '.join(sorted(local))}")
    relative = path.relative_to(tree).as_posix()
    inspect_sdk_declarations(relative, root)
    for element in root.iter():
        tag = element.tag.rsplit("}", 1)[-1]
        if tag == "UsingTask":
            task = element.attrib.get("TaskName", "")
            expected = ALLOWED_PROJECT_TASKS.get((relative, task))
            if expected is None or xml_definition_hash(element) != expected:
                raise CertificationError(
                    f"unmodeled project task definition {task!r} in {relative}")
        if tag == "Target":
            target = element.attrib.get("Name", "")
            expected = ALLOWED_PROJECT_TARGETS.get((relative, target))
            if expected is None or xml_definition_hash(element) != expected:
                raise CertificationError(
                    f"unmodeled project target definition {target!r} in {relative}")

def inspect_repository_import(
    tree: Path, path: Path, external: bool = False,
) -> dict[str, list[dict[str, str]]]:
    relative = str(path) if external else path.relative_to(tree).as_posix()
    try:
        root = ET.parse(path).getroot()
    except (ET.ParseError, OSError) as error:
        raise CertificationError(f"cannot inspect import {relative}: {error}") from error
    local = {
        name.strip().casefold()
        for name in root.attrib.get("TreatAsLocalProperty", "").split(";")
        if name.strip()
    }
    if local:
        raise CertificationError(
            f"{relative} exempts protected properties controlled by the controller: "
            f"{', '.join(sorted(local))}")
    inspect_sdk_declarations(relative, root)
    inventory: dict[str, list[dict[str, str]]] = {"targets": [], "tasks": []}
    for element in root.iter():
        tag = element.tag.rsplit("}", 1)[-1]
        if tag == "Target":
            target = element.attrib.get("Name", "")
            definition = xml_definition_hash(element)
            if ((external and definition not in ALLOWED_EXTERNAL_DEFINITION_HASHES)
                    or (not external
                        and ALLOWED_IMPORT_TARGETS.get((relative, target)) != definition)):
                raise CertificationError(
                    f"unmodeled imported target definition {target!r} in {relative}")
            inventory["targets"].append({
                "name": target, "definitionSha256": definition})
        elif tag == "UsingTask":
            task = element.attrib.get("TaskName", "")
            definition = xml_definition_hash(element)
            if ((external and definition not in ALLOWED_EXTERNAL_DEFINITION_HASHES)
                    or (not external
                        and ALLOWED_IMPORT_TASKS.get((relative, task)) != definition)):
                raise CertificationError(
                    f"unmodeled imported task definition {task!r} in {relative}")
            inventory["tasks"].append({
                "name": task,
                "assemblyFile": element.attrib.get("AssemblyFile", ""),
                "assemblyName": element.attrib.get("AssemblyName", ""),
                "definitionSha256": definition,
            })
    return inventory


def bind_external_task_assembly(
    value: str, properties: dict[str, Any], package_root: Path,
) -> dict[str, str]:
    by_name = {name.casefold(): str(value) for name, value in properties.items()}

    def substitute(match: re.Match[str]) -> str:
        name = match.group(1).casefold()
        if name not in by_name:
            raise CertificationError(
                f"external task assembly uses unresolved property {match.group(0)}")
        return by_name[name]

    expanded = re.sub(r"\$\(([A-Za-z_][A-Za-z0-9_.]*)\)", substitute, value)
    if "$(" in expanded:
        raise CertificationError(f"external task assembly path is unresolved: {value}")
    path = real(Path(expanded.replace("\\", os.sep)))
    package_root = real(package_root)
    if not contains(package_root, path) or not path.is_file():
        raise CertificationError(
            f"external task assembly is outside the accepted package root: {path}")
    digest = sha256_file(path)
    if digest not in ALLOWED_EXTERNAL_TASK_ASSEMBLY_HASHES:
        raise CertificationError(f"external task assembly is not approved: {path}")
    return {"path": str(path), "sha256": digest}


def system_owned_tree(root: Path, components_only: bool = False) -> bool:
    root_info = root.lstat()
    if stat.S_ISLNK(root_info.st_mode) or root_info.st_uid != 0 or root_info.st_mode & 0o022:
        return False
    if components_only:
        for relative in TRUSTED_DOTNET_COMPONENTS:
            ancestor = root
            for part in relative.parts[:-1]:
                ancestor = ancestor / part
                if not ancestor.exists():
                    return False
                ancestor_info = ancestor.lstat()
                if (stat.S_ISLNK(ancestor_info.st_mode)
                        or not stat.S_ISDIR(ancestor_info.st_mode)
                        or ancestor_info.st_uid != 0
                        or ancestor_info.st_mode & 0o022):
                    return False
    roots = (
        tuple(root / relative for relative in TRUSTED_DOTNET_COMPONENTS)
        if components_only else (root,)
    )
    for target in roots:
        if not target.exists():
            return False
        candidates = (target, *target.rglob("*")) if target.is_dir() else (target,)
        for path in candidates:
            info = path.lstat()
            if stat.S_ISLNK(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
                return False
    return True


def validate_dotnet_archive_url(url: str) -> str:
    if not isinstance(url, str) or any(ch in url for ch in ("\0", "\r", "\n")):
        raise CertificationError(f"unsafe dotnet archive URL: {url!r}")
    parsed = urllib.parse.urlsplit(url)
    if (parsed.scheme != "https" or parsed.username is not None
            or parsed.password is not None or parsed.query or parsed.fragment
            or not parsed.path or parsed.hostname not in APPROVED_DOTNET_DOWNLOAD_HOSTS):
        raise CertificationError(
            f"dotnet archive URL must use HTTPS on an approved host: {url!r}")
    return url


def _validate_manifest_archives(archives: Any, path: Path, context: str) -> dict[str, dict[str, Any]]:
    if not isinstance(archives, dict) or not archives:
        raise CertificationError(f"dotnet SDK manifest has no {context}: {path}")
    validated: dict[str, dict[str, Any]] = {}
    for rid, entry in archives.items():
        if not isinstance(rid, str) or not DOTNET_RID_RE.fullmatch(rid):
            raise CertificationError(f"invalid RID in dotnet SDK manifest ({context}): {rid!r}")
        if not isinstance(entry, dict):
            raise CertificationError(f"invalid archive entry for {rid!r} ({context}) in {path}")
        name = entry.get("name")
        if (not isinstance(name, str) or not name or "/" in name or "\\" in name
                or ".." in name or not name.endswith((".tar.gz", ".zip"))):
            raise CertificationError(f"invalid archive name for {rid!r} ({context}): {name!r}")
        url = validate_dotnet_archive_url(entry.get("url", ""))
        sha512 = entry.get("sha512")
        if not isinstance(sha512, str) or not HEX128_RE.fullmatch(sha512):
            raise CertificationError(f"invalid sha512 for {rid!r} ({context}) in {path}")
        normalized: dict[str, Any] = {"name": name, "url": url, "sha512": sha512}
        if "sha256" in entry:
            sha256 = entry["sha256"]
            if not isinstance(sha256, str) or not HEX64_RE.fullmatch(sha256):
                raise CertificationError(f"invalid sha256 for {rid!r} ({context}) in {path}")
            normalized["sha256"] = sha256
        validated[rid] = normalized
    return validated


def load_dotnet_sdk_manifest(path: Path = DOTNET_SDK_MANIFEST_PATH) -> dict[str, Any]:
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise CertificationError(f"cannot load dotnet SDK manifest {path}: {error}") from error
    if not isinstance(document, dict) or document.get("schema") != 1:
        raise CertificationError(f"unsupported dotnet SDK manifest schema: {path}")
    sdk_version = document.get("sdkVersion")
    if not isinstance(sdk_version, str) or not DOTNET_SDK_VERSION_RE.fullmatch(sdk_version):
        raise CertificationError(f"invalid sdkVersion in dotnet SDK manifest: {sdk_version!r}")
    validated = _validate_manifest_archives(document.get("archives"), path, "archives")
    validated_supplementary: dict[str, dict[str, Any]] = {}
    supplementary = document.get("supplementary", {})
    if not isinstance(supplementary, dict):
        raise CertificationError(f"invalid supplementary section in dotnet SDK manifest: {path}")
    for label, spec in supplementary.items():
        if not isinstance(label, str) or not SUPPLEMENTARY_LABEL_RE.fullmatch(label):
            raise CertificationError(f"invalid supplementary label in dotnet SDK manifest: {label!r}")
        if not isinstance(spec, dict):
            raise CertificationError(f"invalid supplementary entry {label!r} in {path}")
        sub_sdk = spec.get("sdkVersion")
        if not isinstance(sub_sdk, str) or not DOTNET_SDK_VERSION_RE.fullmatch(sub_sdk):
            raise CertificationError(
                f"invalid supplementary sdkVersion for {label!r}: {sub_sdk!r}")
        sub_runtime = spec.get("runtimeVersion")
        if not isinstance(sub_runtime, str) or not DOTNET_SDK_VERSION_RE.fullmatch(sub_runtime):
            raise CertificationError(
                f"invalid supplementary runtimeVersion for {label!r}: {sub_runtime!r}")
        extract_roots = spec.get("extractRoots")
        if (not isinstance(extract_roots, list) or not extract_roots
                or any(not isinstance(item, str) or item not in SUPPLEMENTARY_ALLOWED_EXTRACT_ROOTS
                       for item in extract_roots)
                or len(extract_roots) != len(set(extract_roots))):
            raise CertificationError(
                f"invalid supplementary extractRoots for {label!r}: {extract_roots!r}")
        required_paths = spec.get("requiredPaths")
        if (not isinstance(required_paths, list) or not required_paths
                or any(not isinstance(item, str) or not item or item.startswith("/")
                       or "\\" in item or ".." in Path(item).parts
                       or Path(item).parts[0] not in extract_roots
                       for item in required_paths)
                or len(required_paths) != len(set(required_paths))):
            raise CertificationError(
                f"invalid supplementary requiredPaths for {label!r}: {required_paths!r}")
        sub_archives = _validate_manifest_archives(
            spec.get("archives"), path, f"supplementary.{label}.archives")
        validated_supplementary[label] = {
            "sdkVersion": sub_sdk,
            "runtimeVersion": sub_runtime,
            "releaseMetadataUrl": spec.get("releaseMetadataUrl", ""),
            "extractRoots": list(extract_roots),
            "requiredPaths": list(required_paths),
            "archives": sub_archives,
        }
    return {
        "schema": 1,
        "sdkVersion": sdk_version,
        "releaseMetadataUrl": document.get("releaseMetadataUrl", ""),
        "archives": validated,
        "supplementary": validated_supplementary,
    }


def host_dotnet_rid() -> str:
    machine = platform.machine().lower()
    if sys.platform.startswith("linux"):
        if machine in {"x86_64", "amd64"}:
            return "linux-x64"
        if machine in {"aarch64", "arm64"}:
            return "linux-arm64"
    elif sys.platform == "darwin":
        if machine in {"arm64", "aarch64"}:
            return "osx-arm64"
        if machine in {"x86_64", "amd64"}:
            return "osx-x64"
    elif sys.platform in {"win32", "cygwin"}:
        if machine in {"amd64", "x86_64"}:
            return "win-x64"
    raise CertificationError(
        f"unsupported host platform for pinned dotnet SDK archive: "
        f"{sys.platform}/{platform.machine()}")


def manifest_archive_entry(
    rid: str | None = None,
    manifest: dict[str, Any] | None = None,
) -> tuple[str, dict[str, Any], dict[str, Any]]:
    resolved_manifest = load_dotnet_sdk_manifest() if manifest is None else manifest
    resolved_rid = rid if rid is not None else host_dotnet_rid()
    archives = resolved_manifest.get("archives", {})
    if resolved_rid not in archives:
        raise CertificationError(
            f"dotnet SDK manifest has no pinned archive for RID {resolved_rid!r}; "
            f"available: {', '.join(sorted(archives))}")
    return resolved_rid, dict(archives[resolved_rid]), resolved_manifest


def manifest_supplementary_entry(
    label: str,
    rid: str | None = None,
    manifest: dict[str, Any] | None = None,
) -> tuple[str, dict[str, Any], dict[str, Any], dict[str, Any]]:
    resolved_manifest = load_dotnet_sdk_manifest() if manifest is None else manifest
    resolved_rid = rid if rid is not None else host_dotnet_rid()
    supplementary = resolved_manifest.get("supplementary", {})
    if label not in supplementary:
        raise CertificationError(
            f"dotnet SDK manifest has no supplementary entry {label!r}; "
            f"available: {', '.join(sorted(supplementary))}")
    spec = supplementary[label]
    archives = spec.get("archives", {})
    if resolved_rid not in archives:
        raise CertificationError(
            f"supplementary entry {label!r} has no pinned archive for RID {resolved_rid!r}")
    return resolved_rid, dict(spec), dict(archives[resolved_rid]), resolved_manifest


def manifest_supplementary_entries(
    rid: str | None = None,
    manifest: dict[str, Any] | None = None,
) -> tuple[str, list[tuple[str, dict[str, Any], dict[str, Any]]], dict[str, Any]]:
    resolved_manifest = load_dotnet_sdk_manifest() if manifest is None else manifest
    resolved_rid = rid if rid is not None else host_dotnet_rid()
    supplementary = resolved_manifest.get("supplementary", {})
    items: list[tuple[str, dict[str, Any], dict[str, Any]]] = []
    for label in sorted(supplementary):
        _, spec, entry, _ = manifest_supplementary_entry(label, resolved_rid, resolved_manifest)
        items.append((label, spec, entry))
    return resolved_rid, items, resolved_manifest


class _StrictDotnetRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> Any:
        validate_dotnet_archive_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def acquire_pinned_dotnet_archive(
    destination: Path,
    rid: str | None = None,
    manifest: dict[str, Any] | None = None,
    *,
    supplementary: str | None = None,
    manifest_path: Path = DOTNET_SDK_MANIFEST_PATH,
    opener: Any | None = None,
    timeout: int = 300,
) -> dict[str, Any]:
    if supplementary is not None:
        resolved_rid, spec, entry, resolved_manifest = manifest_supplementary_entry(
            supplementary, rid, manifest)
        sdk_version = spec["sdkVersion"]
    else:
        resolved_rid, entry, resolved_manifest = manifest_archive_entry(rid, manifest)
        spec = None
        sdk_version = resolved_manifest["sdkVersion"]
    url = validate_dotnet_archive_url(entry["url"])
    expected_sha512 = entry["sha512"]
    expected_sha256 = entry.get("sha256")
    reject_path_alias("dotnet archive destination", destination)
    if destination.is_symlink():
        raise CertificationError(f"dotnet archive destination is a symbolic link: {destination}")

    def build_result(actual_sha512: str, actual_sha256: str, cached: bool) -> dict[str, Any]:
        result: dict[str, Any] = {
            "rid": resolved_rid,
            "sdkVersion": sdk_version,
            "name": entry["name"],
            "url": url,
            "path": str(real(destination)),
            "sha512": actual_sha512,
            "sha256": actual_sha256,
            "manifestPath": str(manifest_path),
            "pinnedManifestSha256": sha256_file(manifest_path) if manifest_path.is_file() else "",
            "cached": cached,
        }
        if supplementary is not None and spec is not None:
            result["label"] = supplementary
            result["runtimeVersion"] = spec["runtimeVersion"]
        return result

    if destination.exists():
        owned_file(destination, "dotnet archive")
        actual_sha512 = sha512_file(destination)
        actual_sha256 = sha256_file(destination)
        if (not hmac.compare_digest(actual_sha512, expected_sha512)
                or (expected_sha256 is not None
                    and not hmac.compare_digest(actual_sha256, expected_sha256))):
            raise CertificationError(
                f"cached dotnet archive does not match pinned manifest hash: {destination}")
        return build_result(actual_sha512, actual_sha256, cached=True)
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_name(f".{destination.name}.{secrets.token_hex(8)}.part")
    http_opener = (
        opener if opener is not None
        else urllib.request.build_opener(_StrictDotnetRedirectHandler())
    )
    request = urllib.request.Request(url, headers={"User-Agent": "gsharp-selfhost-stage2"})
    hasher512 = hashlib.sha512()
    hasher256 = hashlib.sha256()
    try:
        try:
            response_ctx = http_opener.open(request, timeout=timeout)
        except (urllib.error.URLError, OSError) as error:
            raise CertificationError(
                f"failed to download pinned dotnet archive {url}: {error}") from error
        with response_ctx as response, temporary.open("xb") as writer:
            final_url = getattr(response, "geturl", lambda: url)()
            if final_url:
                validate_dotnet_archive_url(final_url)
            while True:
                chunk = response.read(1024 * 1024)
                if not chunk:
                    break
                hasher512.update(chunk)
                hasher256.update(chunk)
                writer.write(chunk)
            writer.flush()
            os.fsync(writer.fileno())
        actual_sha512 = hasher512.hexdigest()
        actual_sha256 = hasher256.hexdigest()
        if (not hmac.compare_digest(actual_sha512, expected_sha512)
                or (expected_sha256 is not None
                    and not hmac.compare_digest(actual_sha256, expected_sha256))):
            raise CertificationError(
                f"downloaded dotnet archive hash does not match pinned manifest for {resolved_rid}")
        os.chmod(temporary, 0o400)
        os.replace(temporary, destination)
    finally:
        temporary.unlink(missing_ok=True)
    return build_result(actual_sha512, actual_sha256, cached=False)


def _cleanup_failed_tree(root: Path) -> None:
    if not root.exists() and not root.is_symlink():
        return
    if root.is_symlink() or root.is_file():
        root.unlink(missing_ok=True)
        return
    for current, dirs, files in os.walk(root):
        os.chmod(current, 0o700)
        for name in dirs:
            path = Path(current) / name
            if not path.is_symlink():
                os.chmod(path, 0o700)
        for name in files:
            path = Path(current) / name
            if not path.is_symlink():
                os.chmod(path, 0o600)
    shutil.rmtree(root, ignore_errors=True)


def _freeze_and_verify_dotnet_archive(
    archive_path: Path,
    allowed_hashes: set[str] | None,
    allowed_sha512: set[str] | None,
    snapshot_path: Path | None,
    default_snapshot: Path,
) -> Path:
    if not archive_path.is_file():
        raise CertificationError(f"dotnet archive does not exist: {archive_path}")
    owned_file(archive_path, "dotnet archive")
    sha256_set = set(allowed_hashes) if allowed_hashes else set()
    sha512_set = set(allowed_sha512) if allowed_sha512 else set()
    if not sha256_set and not sha512_set:
        raise CertificationError(
            "dotnet archive verification requires lowercase SHA-256 or SHA-512 hashes")
    if any(not HEX64_RE.fullmatch(value) for value in sha256_set):
        raise CertificationError(
            "dotnet archive verification requires lowercase SHA-256 hashes")
    if any(not HEX128_RE.fullmatch(value) for value in sha512_set):
        raise CertificationError(
            "dotnet archive verification requires lowercase SHA-512 hashes")
    frozen_archive = snapshot_path if snapshot_path is not None else default_snapshot
    if snapshot_path is None:
        reject_root_collisions({
            "dotnet archive": archive_path,
            "default dotnet archive snapshot": frozen_archive,
        })
    created_snapshot = frozen_archive != archive_path
    if created_snapshot:
        if frozen_archive.exists() or frozen_archive.is_symlink():
            raise CertificationError(
                f"frozen dotnet archive snapshot must not already exist: {frozen_archive}")
        atomic_copy_file(archive_path, frozen_archive)
        os.chmod(frozen_archive, 0o400)
    if owned_file(frozen_archive, "frozen dotnet archive").st_mode & 0o222:
        raise CertificationError(f"frozen dotnet archive snapshot must be read-only: {frozen_archive}")
    hash_ok = True
    if sha256_set and sha256_file(frozen_archive) not in sha256_set:
        hash_ok = False
    if sha512_set and sha512_file(frozen_archive) not in sha512_set:
        hash_ok = False
    if not hash_ok:
        if created_snapshot and frozen_archive.exists():
            os.chmod(frozen_archive, 0o600)
            frozen_archive.unlink(missing_ok=True)
        raise CertificationError(
            f"dotnet archive hash is not in the approved set: {archive_path}")
    return frozen_archive


def _write_extracted_dotnet_file(
    destination: Path,
    rel: Path,
    payload: bytes,
    mode: int,
    *,
    allow_identical_existing: bool,
) -> None:
    current = destination
    for part in rel.parts[:-1]:
        current = current / part
        if current.is_symlink():
            raise CertificationError(
                f"dotnet archive path traverses a symbolic link: {rel.as_posix()!r}")
        if current.exists() and not current.is_dir():
            raise CertificationError(
                f"dotnet archive parent collides with existing file: {rel.as_posix()!r}")
    target = destination / rel
    if target.is_symlink():
        raise CertificationError(
            f"supplementary dotnet archive collides with symbolic link: {rel.as_posix()!r}")
    if target.exists():
        if not allow_identical_existing:
            raise CertificationError(
                f"dotnet archive collides with existing entry: {rel.as_posix()!r}")
        if not target.is_file() or target.lstat().st_nlink != 1:
            raise CertificationError(
                f"supplementary dotnet archive collides with existing file: {rel.as_posix()!r}")
        if target.read_bytes() != payload:
            raise CertificationError(
                f"supplementary dotnet archive collides with differing existing file: {rel.as_posix()!r}")
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(payload)
    os.chmod(target, mode)


def _extract_dotnet_members(
    archive_path: Path,
    frozen_archive: Path,
    destination: Path,
    allowed_roots: set[str],
    *,
    create_destination: bool,
    allow_identical_existing: bool,
) -> None:
    is_zip = archive_path.name.lower().endswith(".zip")
    with archive_read_errors(archive_path, "dotnet archive"):
        if is_zip:
            with zipfile.ZipFile(frozen_archive) as archive:
                members = validated_archive_members(archive)
                if create_destination:
                    destination.mkdir(parents=True, mode=0o700)
                for rel, member, directory in members:
                    if not rel.parts or rel.parts[0] not in allowed_roots:
                        continue
                    target = destination / rel
                    if directory:
                        if target.is_symlink() or (target.exists() and not target.is_dir()):
                            raise CertificationError(
                                f"dotnet archive directory collides with existing entry: {rel.as_posix()!r}")
                        target.mkdir(parents=True, exist_ok=True)
                        continue
                    unix_mode = member.external_attr >> 16
                    executable_bit = bool(unix_mode & 0o111) or rel.as_posix() in {"dotnet", "dotnet.exe"}
                    _write_extracted_dotnet_file(
                        destination, rel, archive.read(member),
                        0o755 if executable_bit else 0o644,
                        allow_identical_existing=allow_identical_existing,
                    )
        else:
            with tarfile.open(frozen_archive, "r:*") as archive:
                members = validated_archive_members(archive)
                if create_destination:
                    destination.mkdir(parents=True, mode=0o700)
                for rel, member, directory in members:
                    if not rel.parts or rel.parts[0] not in allowed_roots:
                        continue
                    target = destination / rel
                    if directory:
                        if target.is_symlink() or (target.exists() and not target.is_dir()):
                            raise CertificationError(
                                f"dotnet archive directory collides with existing entry: {rel.as_posix()!r}")
                        target.mkdir(parents=True, exist_ok=True)
                        continue
                    extracted = archive.extractfile(member)
                    if extracted is None:
                        raise CertificationError(f"cannot read dotnet archive entry: {member.name!r}")
                    _write_extracted_dotnet_file(
                        destination, rel, extracted.read(),
                        0o755 if (member.mode & 0o111) else 0o644,
                        allow_identical_existing=allow_identical_existing,
                    )


def overlay_verified_dotnet_archive(
    archive_path: Path,
    destination: Path,
    allowed_hashes: set[str] | None = None,
    snapshot_path: Path | None = None,
    *,
    allowed_sha512: set[str] | None = None,
    extract_roots: tuple[str, ...] | list[str] = ("shared", "packs"),
    required_paths: tuple[str, ...] | list[str] = (),
) -> None:
    if not destination.is_dir() or destination.is_symlink():
        raise CertificationError(
            f"supplementary dotnet archive destination must be an existing directory: {destination}")
    roots = set(extract_roots)
    if not roots or not roots.issubset(SUPPLEMENTARY_ALLOWED_EXTRACT_ROOTS):
        raise CertificationError(
            f"supplementary dotnet archive extractRoots must be a subset of "
            f"{sorted(SUPPLEMENTARY_ALLOWED_EXTRACT_ROOTS)}: {sorted(roots)!r}")
    frozen_archive = _freeze_and_verify_dotnet_archive(
        archive_path, allowed_hashes, allowed_sha512, snapshot_path,
        destination.parent / f".{destination.name}.{archive_path.name}.archive",
    )
    _extract_dotnet_members(
        archive_path, frozen_archive, destination, roots,
        create_destination=False, allow_identical_existing=True,
    )
    for rel_text in required_paths:
        rel = Path(rel_text)
        if rel.is_absolute() or ".." in rel.parts or not rel.parts:
            raise CertificationError(f"unsafe supplementary required path: {rel_text!r}")
        target = destination / rel
        if target.is_symlink() or not target.exists():
            raise CertificationError(
                f"supplementary dotnet archive did not provide required path: {rel_text}")


def extract_verified_dotnet_archive(
    archive_path: Path,
    destination: Path,
    allowed_hashes: set[str] | None = None,
    snapshot_path: Path | None = None,
    *,
    allowed_sha512: set[str] | None = None,
    supplementary_archives: list[dict[str, Any]] | None = None,
) -> Path:
    if destination.exists() or destination.is_symlink():
        raise CertificationError(
            f"dotnet archive extraction root must not already exist: {destination}")
    frozen_archive = _freeze_and_verify_dotnet_archive(
        archive_path, allowed_hashes, allowed_sha512, snapshot_path,
        destination.parent / f".{destination.name}.archive",
    )
    allowed_roots = {relative.parts[0] for relative in TRUSTED_DOTNET_COMPONENTS} | {"dotnet.exe"}
    try:
        _extract_dotnet_members(
            archive_path, frozen_archive, destination, allowed_roots,
            create_destination=True, allow_identical_existing=False,
        )
        for item in supplementary_archives or []:
            overlay_verified_dotnet_archive(
                item["archive"],
                destination,
                item.get("allowed_sha256"),
                snapshot_path=item.get("snapshot"),
                allowed_sha512=item.get("allowed_sha512"),
                extract_roots=item.get("extract_roots", ("shared", "packs")),
                required_paths=item.get("required_paths", ()),
            )
        dotnet_manifest_sha256(destination)
        executable = destination / "dotnet"
        if not executable.is_file() and (destination / "dotnet.exe").is_file():
            executable = destination / "dotnet.exe"
        if not executable.is_file():
            raise CertificationError(f"extracted dotnet archive has no dotnet host: {destination}")
        owned_file(executable, "extracted dotnet host")
        return executable
    except BaseException:
        _cleanup_failed_tree(destination)
        raise


def dotnet_manifest_sha256(root: Path) -> str:
    rows = []
    for relative in TRUSTED_DOTNET_COMPONENTS:
        path = root / relative
        if relative == Path("dotnet") and not path.exists() and (root / "dotnet.exe").is_file():
            path = root / "dotnet.exe"
        if path.is_file():
            rows.append(identity(root, path))
        elif path.is_dir():
            rows.extend(
                identity(root, child)
                for child in path.rglob("*")
                if child.is_file() or child.is_symlink())
        else:
            raise CertificationError(
                f"trusted dotnet component is missing: {path}")
    return sha256_bytes(json.dumps(
        [asdict(row) for row in sorted(rows, key=lambda row: row.path)],
        sort_keys=True).encode())


@functools.cache
def trusted_dotnet(
    extra_host_hashes: frozenset[str] = frozenset(),
    extra_root_manifests: frozenset[str] = frozenset(),
    allow_system_components_only: bool = False,
) -> Path:
    account_home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    system_candidates = (
        Path("/usr/share/dotnet/dotnet"),
        Path("/usr/local/share/dotnet/dotnet"),
        Path("/usr/bin/dotnet"),
        Path("/bin/dotnet"),
    )
    allowed_host_hashes = ALLOWED_DOTNET_HOST_HASHES | set(extra_host_hashes)
    allowed_root_manifests = ALLOWED_DOTNET_ROOT_MANIFESTS | set(extra_root_manifests)
    reasons: list[str] = []
    for candidate in system_candidates:
        executable = real(candidate)
        # An installation without the pinned SDK cannot be copied as the
        # toolchain, so it must not shadow one that has it.
        if not executable.is_file():
            reasons.append(f"{candidate}: not a file")
        elif not (executable.parent / "sdk" / TRUSTED_DOTNET_SDK_VERSION).is_dir():
            reasons.append(f"{executable.parent}: no sdk/{TRUSTED_DOTNET_SDK_VERSION}")
        else:
            info = executable.stat()
            if info.st_uid != 0 or info.st_mode & 0o022:
                reasons.append(f"{executable}: not root-owned or group/other-writable")
            elif not system_owned_tree(
                    executable.parent, components_only=allow_system_components_only):
                reasons.append(
                    f"{executable.parent}: contains a symbolic link or a file that is "
                    "not root-owned or is group/other-writable")
            else:
                return executable
    for candidate in (account_home / ".dotnet/dotnet",):
        executable = real(candidate)
        if not executable.is_file():
            reasons.append(f"{candidate}: not a file")
        elif not (executable.parent / "sdk" / TRUSTED_DOTNET_SDK_VERSION).is_dir():
            reasons.append(f"{executable.parent}: no sdk/{TRUSTED_DOTNET_SDK_VERSION}")
        elif sha256_file(executable) not in allowed_host_hashes:
            reasons.append(f"{executable}: host hash is not in the approved set")
        elif dotnet_manifest_sha256(executable.parent) not in allowed_root_manifests:
            reasons.append(f"{executable.parent}: layout manifest is not in the approved set")
        else:
            return executable
    raise CertificationError(
        "approved dotnet executable not found: " + "; ".join(reasons))


def is_sandbox_vstest_process(root_host_pid: int | None, claimed: Any) -> bool:
    """True when `claimed` is the in-sandbox PID of vstest.console.

    The logger runs in vstest.console, a descendant of the sandbox's PID 1
    launcher (`dotnet vstest`), so the claimed PID must resolve to a live host
    process in that namespace whose ancestry reaches the launcher.
    """
    proc_root = Path("/proc")
    if (root_host_pid is None or not isinstance(claimed, int)
            or isinstance(claimed, bool) or claimed <= 1
            or not proc_root.is_dir()):
        return False

    def status(pid: int) -> dict[str, str]:
        rows = {}
        try:
            for line in Path(f"/proc/{pid}/status").read_text().splitlines():
                key, _, value = line.partition(":")
                rows[key] = value.strip()
        except OSError:
            pass
        return rows

    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        fields = status(int(entry.name))
        namespaces = fields.get("NSpid", "").split()
        if len(namespaces) < 2 or namespaces[-1] != str(claimed):
            continue
        try:
            command_line = Path(f"/proc/{entry.name}/cmdline").read_bytes()
        except OSError:
            continue
        if b"vstest.console.dll" not in command_line:
            continue
        pid = int(entry.name)
        for _ in range(64):
            if pid == root_host_pid:
                return True
            parent = status(pid).get("PPid", "")
            if not parent.isdigit() or int(parent) <= 1:
                break
            pid = int(parent)
    return False


# IL verification needs the dotnet-ilverify tool, which the offline sandbox does
# not provide; stage equality is proven by the complete-PE comparison instead.
TEST_ENVIRONMENT_ALLOWLIST = frozenset({"GSHARP_SKIP_ILVERIFY"})


def verify_published_primary(destination: Path, target: Path, expected_sha256: str) -> None:
    """The packaged primary assembly must be the accepted build output, byte for byte."""
    published = destination / target.name
    if not published.is_file() or published.is_symlink():
        raise CertificationError(f"publish has no primary assembly {target.name}")
    if sha256_file(published) != expected_sha256:
        raise CertificationError(
            f"published {target.name} is not the accepted build output")


# The C#, VB and F# compiler tasks take their executable straight from these.
TOOL_SELECTION_PROPERTIES = (
    "CscToolPath", "CscToolExe", "VbcToolPath", "VbcToolExe",
    "FscToolPath", "FscToolExe",
)


def validate_tool_selection(
    relative: str, properties: dict[str, Any], toolchain: Path,
) -> None:
    """Compiler executables may only come from the copied SDK."""
    for name in TOOL_SELECTION_PROPERTIES:
        value = str(properties.get(name, "") or "")
        if value and not (
                Path(value).is_absolute() and contains(toolchain, real(Path(value)))):
            raise CertificationError(
                f"{relative} selects a compiler tool outside the copied SDK: "
                f"{name}={value!r}")


SANDBOX_SYSTEM_MOUNTS = (
    Path("/usr"), Path("/bin"), Path("/lib"), Path("/lib64"),
    Path("/etc/ssl"), Path("/etc/ca-certificates"), Path("/etc/alternatives"),
)


def reject_system_placement(label: str, path: Path) -> None:
    """Roots under a broadly mounted host directory would be visible to sandboxed code."""
    resolved = real(path)
    for mount in SANDBOX_SYSTEM_MOUNTS:
        if contains(real(mount), resolved):
            raise CertificationError(
                f"{label} is beneath {mount}, which every sandboxed command can read: {path}")


def validate_generated_deps(destination: Path, deps: Path) -> None:
    """The one manifest publish writes itself may only name files that were published."""
    try:
        document = json.loads(deps.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise CertificationError(f"published dependency manifest is invalid: {deps.name}") from error
    targets = document.get("targets") if isinstance(document, dict) else None
    if not isinstance(targets, dict) or not targets:
        raise CertificationError(f"published dependency manifest has no targets: {deps.name}")
    for libraries in targets.values():
        for library in (libraries.values() if isinstance(libraries, dict) else ()):
            for group in ("runtime", "native", "resources"):
                assets = library.get(group, {}) if isinstance(library, dict) else {}
                for asset, metadata in (assets.items() if isinstance(assets, dict) else ()):
                    relative = Path(str(asset))
                    # Publish flattens package paths: runtime and native files land
                    # next to the app, satellite resources under their locale.
                    locale = ""
                    if group == "resources" and isinstance(metadata, dict):
                        locale = str(metadata.get("locale", ""))
                    placed = destination / locale / relative.name
                    if (relative.is_absolute() or ".." in relative.parts
                            or "/" in locale or ".." in locale or not placed.is_file()):
                        raise CertificationError(
                            f"published dependency manifest names a file that was not "
                            f"published: {asset}")


def verify_published_payload(
    destination: Path, primary: Path, accepted_hashes: set[str], package_hashes: set[str],
) -> None:
    """Every published file must be an accepted build output or a locked package file.

    Publish regenerates exactly one file of its own: the primary assembly's
    `.deps.json`. Anything else that matches neither set was placed by a publish
    item or property and is rejected before it can be packed.
    """
    generated = f"{primary.stem}.deps.json"
    for path in sorted(destination.rglob("*")):
        if not path.is_file():
            continue
        if path.parent == destination and path.name == generated:
            validate_generated_deps(destination, path)
            continue
        digest = sha256_file(path)
        if digest not in accepted_hashes and digest not in package_hashes:
            raise CertificationError(
                f"published file is neither an accepted build output nor a locked "
                f"package file: {path.relative_to(destination)}")


def project_key(project: Path) -> str:
    """Stable per-project directory key shared by obj, PDB and graph state."""
    return hashlib.sha256(project.as_posix().encode()).hexdigest()[:16]


def dotnet_root() -> Path:
    return trusted_dotnet().parent


class Controller:
    def __init__(self, args: argparse.Namespace):
        self.args = args
        caller_arg = args.migrated_tree if getattr(args, "migrated_tree", None) is not None else args.tree
        self.is_migrated_tree = getattr(args, "migrated_tree", None) is not None
        self.lexical_roots = {
            "caller tree": caller_arg,
            "bootstrap package": args.bootstrap,
            "package cache": args.package_cache,
            "controller work": args.work,
        }
        if getattr(args, "dotnet_archive", None) is not None:
            self.lexical_roots["dotnet archive"] = args.dotnet_archive
        for index, extra_archive in enumerate(getattr(args, "dotnet_extra_archive", [])):
            self.lexical_roots[f"dotnet extra archive {index}"] = extra_archive
        if getattr(args, "dotnet_archive_cache", None) is not None:
            self.lexical_roots["dotnet archive cache"] = args.dotnet_archive_cache
        self.caller = real(caller_arg)
        self.bootstrap = real(args.bootstrap)
        self.package_cache = real(args.package_cache)
        self.work = real(args.work)
        self.dotnet_archive = (
            real(args.dotnet_archive)
            if getattr(args, "dotnet_archive", None) is not None else None
        )
        self.dotnet_extra_archives: list[Path] = [
            real(item) for item in getattr(args, "dotnet_extra_archive", [])
        ]
        self.dotnet_extra_archive_sources: list[Path | str] = []
        self.fetch_dotnet_archive = bool(getattr(args, "fetch_dotnet_archive", False))
        self.dotnet_rid = getattr(args, "dotnet_rid", None)
        self.dotnet_archive_cache = (
            real(args.dotnet_archive_cache)
            if getattr(args, "dotnet_archive_cache", None) is not None else None
        )
        self.dotnet_archive_provenance: dict[str, Any] | None = None
        self.dotnet_extra_provenances: list[dict[str, Any]] = []
        self.extracted_dotnet: Path | None = None
        self.source = self.work / "source"
        self.stage1 = self.work / "stage-1"
        self.stage2 = self.work / "stage-2"
        self.evidence = self.work / "evidence"
        self.reports = self.work / "reports"
        self.logs = self.work / "logs"
        self.mutable = self.work / "mutable"
        self.toolchains = self.work / "toolchains"
        self.dotnet: Path | None = None
        self.bwrap = real(Path(shutil.which("bwrap", path=os.defpath) or ""))
        self.run_id = secrets.token_hex(16)
        self.report: dict[str, Any] = {
            "schema": 1, "runId": self.run_id, "configuration": args.config,
            "projects": args.project or list(DEFAULT_PROJECTS),
            "assemblies": args.assembly or list(DEFAULT_ASSEMBLIES),
            "tests": args.test,
            "testAdapterSha256": sorted(args.test_adapter_sha256),
            "testEnvironment": sorted(getattr(args, "test_env", [])),
        }
        self.stage_packages: dict[str, Path] = {}
        self.accepted_restore_outputs: dict[str, dict[str, str]] = {}
        self.accepted_build_outputs: dict[str, dict[str, dict[str, str]]] = {}
        self.accepted_output_roots: dict[str, set[Path]] = {}
        self.toolchain_manifests: dict[str, list[FileIdentity]] = {}
        self.probed_project_references: dict[tuple[str, str], list[str]] = {}
        self.receipts: list[tuple[Path, str]] = []
        self.receipt_expectations: dict[str, dict[str, Any]] = {}

    def preflight(self) -> None:
        for label, path in self.lexical_roots.items():
            reject_path_alias(label, path)
            reject_system_placement(label, Path(path))
        if not self.caller.is_dir():
            raise CertificationError(f"caller tree does not exist: {self.caller}")
        if not self.bootstrap.is_file():
            raise CertificationError(f"bootstrap package does not exist: {self.bootstrap}")
        if self.dotnet_archive is not None and self.fetch_dotnet_archive:
            raise CertificationError(
                "pass either --dotnet-archive or --fetch-dotnet-archive, not both")
        if self.dotnet_extra_archives and self.dotnet_archive is None:
            raise CertificationError(
                "--dotnet-extra-archive requires --dotnet-archive")
        if self.dotnet_rid is not None:
            manifest_archive_entry(self.dotnet_rid)
        if self.dotnet_archive is not None:
            if not self.dotnet_archive.is_file():
                raise CertificationError(
                    f"dotnet archive does not exist: {self.dotnet_archive}")
            if self.dotnet_archive.stat().st_nlink != 1:
                raise CertificationError("dotnet archive is hard-linked")
        for extra_archive in self.dotnet_extra_archives:
            if not extra_archive.is_file():
                raise CertificationError(
                    f"dotnet extra archive does not exist: {extra_archive}")
            if extra_archive.stat().st_nlink != 1:
                raise CertificationError("dotnet extra archive is hard-linked")
        if len(self.dotnet_extra_archives) != len(set(self.dotnet_extra_archives)):
            raise CertificationError("repeated --dotnet-extra-archive values are not allowed")
        if self.dotnet_archive_cache is not None:
            if not self.fetch_dotnet_archive:
                raise CertificationError(
                    "--dotnet-archive-cache requires --fetch-dotnet-archive")
            if self.dotnet_archive_cache.exists() and not self.dotnet_archive_cache.is_dir():
                raise CertificationError(
                    f"--dotnet-archive-cache must be a directory: {self.dotnet_archive_cache}")
        if self.fetch_dotnet_archive and (
                getattr(self.args, "dotnet_archive_sha256", [])
                or getattr(self.args, "dotnet_archive_sha512", [])
                or getattr(self.args, "dotnet_extra_archive_sha256", [])
                or getattr(self.args, "dotnet_extra_archive_sha512", [])):
            raise CertificationError(
                "--fetch-dotnet-archive uses the pinned manifest hashes and cannot be combined "
                "with explicit --dotnet-archive-sha* or --dotnet-extra-archive-sha* flags")
        if self.args.stage1_version is not None:
            if not packer.VERSION_RE.fullmatch(self.args.stage1_version):
                raise CertificationError(
                    f"--stage1-version {self.args.stage1_version!r} "
                    "is not a valid package version")
        if not re.fullmatch(r"[0-9A-Za-z._+-]+", self.args.config):
            raise CertificationError(f"unsafe configuration name: {self.args.config!r}")
        if self.bootstrap.stat().st_nlink != 1:
            raise CertificationError("bootstrap package is hard-linked")
        if self.work.exists():
            raise CertificationError("--work must name a new controller-owned directory")
        if self.work.parent.is_symlink():
            raise CertificationError("--work parent is a symbolic link")
        collision_roots = {
            "caller tree": self.caller,
            "bootstrap package": self.bootstrap,
            "package cache": self.package_cache,
            "controller work": self.work,
        }
        if self.dotnet_archive is not None:
            collision_roots["dotnet archive"] = self.dotnet_archive
        for index, extra_archive in enumerate(self.dotnet_extra_archives):
            collision_roots[f"dotnet extra archive {index}"] = extra_archive
        if self.dotnet_archive_cache is not None:
            collision_roots["dotnet archive cache"] = self.dotnet_archive_cache
        reject_root_collisions(collision_roots)
        if not self.package_cache.is_dir():
            raise CertificationError(f"package cache does not exist: {self.package_cache}")
        for name in self.report["assemblies"]:
            path = Path(name)
            if path.is_absolute() or not path.parts or ".." in path.parts:
                raise CertificationError(
                    f"assembly path must be relative to the stage output root: {name}")
        for label, values in (
            ("project", self.report["projects"]),
            ("assembly", self.report["assemblies"]),
            ("test", self.report["tests"]),
        ):
            if len(values) != len(set(values)):
                raise CertificationError(f"repeated --{label} values are not allowed")
        for flag_name, flag_values in (
            ("--dotnet-archive-sha256", getattr(self.args, "dotnet_archive_sha256", [])),
            ("--dotnet-extra-archive-sha256", getattr(self.args, "dotnet_extra_archive_sha256", [])),
            ("--dotnet-host-sha256", getattr(self.args, "dotnet_host_sha256", [])),
            ("--dotnet-root-manifest-sha256", getattr(self.args, "dotnet_root_manifest_sha256", [])),
        ):
            if (len(flag_values) != len(set(flag_values))
                    or any(not HEX64_RE.fullmatch(value) for value in flag_values)):
                raise CertificationError(
                    f"{flag_name} values must be unique lowercase SHA-256 hashes")
        for flag_name, flag_values in (
            ("--dotnet-archive-sha512", getattr(self.args, "dotnet_archive_sha512", [])),
            ("--dotnet-extra-archive-sha512", getattr(self.args, "dotnet_extra_archive_sha512", [])),
        ):
            if (len(flag_values) != len(set(flag_values))
                    or any(not HEX128_RE.fullmatch(value) for value in flag_values)):
                raise CertificationError(
                    f"{flag_name} values must be unique lowercase SHA-512 hashes")
        self.work.mkdir(mode=0o700)
        for path in (self.evidence, self.reports, self.logs, self.mutable, self.toolchains):
            path.mkdir(mode=0o700)
        self.freeze_controller_inputs()
        if self.args.stage1_version == package_version(self.bootstrap):
            raise CertificationError(
                "the stage-1 version must differ from the bootstrap version")
        if not self.report["tests"]:
            raise CertificationError(
                "at least one --test is required for positive certification evidence")
        floor_projects = []
        selected = {specification.partition("::")[0] for specification in self.report["tests"]}
        for item in getattr(self.args, "min_tests", []):
            floor_project, _, floor = item.rpartition("=")
            if not floor_project or not floor.isdigit() or int(floor) <= 0:
                raise CertificationError(f"--min-tests must be PROJECT=N with N > 0: {item!r}")
            floor_projects.append(floor_project)
        if (len(floor_projects) != len(set(floor_projects))
                or not set(floor_projects) <= selected):
            raise CertificationError(
                "--min-tests must name each selected test project at most once")
        for item in getattr(self.args, "test_env", []):
            name, separator, value = item.partition("=")
            if not separator or name not in TEST_ENVIRONMENT_ALLOWLIST or value != "1":
                raise CertificationError(
                    f"--test-env must be one of {sorted(TEST_ENVIRONMENT_ALLOWLIST)}=1: {item!r}")
        if (len(self.args.test_adapter_sha256) != len(set(self.args.test_adapter_sha256))
                or any(not re.fullmatch(r"[0-9a-f]{64}", value)
                       for value in self.args.test_adapter_sha256)):
            raise CertificationError(
                "--test-adapter-sha256 values must be unique lowercase SHA-256 hashes")

    def freeze_controller_inputs(self) -> None:
        source = self.bootstrap
        inputs = self.toolchains / "controller-inputs"
        destination = inputs / source.name
        atomic_bytes(destination, source.read_bytes())
        archive_source: Path | str | None = self.dotnet_archive
        archive_destination: Path | None = None
        extra_sources: list[Path | str] = []
        extra_destinations: list[Path] = []
        if self.fetch_dotnet_archive:
            resolved_rid, entry, resolved_manifest = manifest_archive_entry(self.dotnet_rid)
            archive_destination = inputs / "dotnet-archive" / entry["name"]
            if self.dotnet_archive_cache is not None:
                cached = self.dotnet_archive_cache / entry["name"]
                provenance = acquire_pinned_dotnet_archive(
                    cached, rid=resolved_rid, manifest=resolved_manifest)
                atomic_copy_file(cached, archive_destination)
                archive_source = cached
            else:
                provenance = acquire_pinned_dotnet_archive(
                    archive_destination, rid=resolved_rid, manifest=resolved_manifest)
                archive_source = provenance["url"]
            self.dotnet_archive_provenance = provenance
            _, supplementary_items, _ = manifest_supplementary_entries(
                resolved_rid, resolved_manifest)
            self.dotnet_extra_provenances = []
            for label, _, sub_entry in supplementary_items:
                sub_destination = (
                    inputs / "dotnet-archive" / "supplementary" / label / sub_entry["name"]
                )
                if self.dotnet_archive_cache is not None:
                    sub_cached = self.dotnet_archive_cache / sub_entry["name"]
                    sub_provenance = acquire_pinned_dotnet_archive(
                        sub_cached, rid=resolved_rid, manifest=resolved_manifest,
                        supplementary=label)
                    atomic_copy_file(sub_cached, sub_destination)
                    extra_sources.append(sub_cached)
                else:
                    sub_provenance = acquire_pinned_dotnet_archive(
                        sub_destination, rid=resolved_rid, manifest=resolved_manifest,
                        supplementary=label)
                    extra_sources.append(sub_provenance["url"])
                extra_destinations.append(sub_destination)
                self.dotnet_extra_provenances.append(sub_provenance)
        elif self.dotnet_archive is not None:
            archive_destination = inputs / "dotnet-archive" / self.dotnet_archive.name
            atomic_copy_file(self.dotnet_archive, archive_destination)
            for index, extra_source in enumerate(self.dotnet_extra_archives):
                extra_dest = (
                    inputs / "dotnet-archive" / "supplementary"
                    / f"{index}-{extra_source.name}"
                )
                atomic_copy_file(extra_source, extra_dest)
                extra_sources.append(extra_source)
                extra_destinations.append(extra_dest)
        helper_source = inputs / "selfhost"
        helper_source.mkdir()
        helper_files = (
            "PackageContentHash.gs", "PackageContentHash.gsproj",
            "TestSupervisorLogger.gs", "TestSupervisorLogger.gsproj",
        )
        for name in helper_files:
            atomic_bytes(helper_source / name, (HERE / "selfhost" / name).read_bytes())
        atomic_bytes(inputs / "Adr0198.Pdb.targets", b"""<Project>
  <PropertyGroup Condition="'$(Adr0198PdbDirectory)' != ''">
    <PdbFile>$(Adr0198PdbDirectory)$(TargetName).pdb</PdbFile>
  </PropertyGroup>
  <ItemGroup Condition="'$(DebugType)' != 'none' and '$(PdbFile)' != ''">
    <_DebugSymbolsIntermediatePath Remove="@(_DebugSymbolsIntermediatePath)" />
    <_DebugSymbolsIntermediatePath Include="$(PdbFile)" />
  </ItemGroup>
  <Target Name="_Adr0198CanonicalPdb" BeforeTargets="CoreCompile">
    <ItemGroup Condition="'$(DebugType)' != 'none'">
      <_DebugSymbolsIntermediatePath Remove="@(_DebugSymbolsIntermediatePath)" />
      <_DebugSymbolsIntermediatePath Include="$(PdbFile)" />
    </ItemGroup>
  </Target>
</Project>
""")
        helper_manifest = directory_manifest(inputs)
        make_read_only(inputs)
        self.bootstrap = destination
        if archive_destination is not None:
            self.dotnet_archive_source = archive_source
            self.dotnet_archive = archive_destination
        if extra_destinations:
            self.dotnet_extra_archive_sources = extra_sources
            self.dotnet_extra_archives = extra_destinations
        self.report["bootstrap"] = {
            "source": str(source),
            "snapshot": str(destination),
            "sha256": sha256_file(destination),
        }
        self.report["controllerInputs"] = {
            "manifestSha256": sha256_bytes(json.dumps(
                [asdict(row) for row in helper_manifest],
                sort_keys=True, separators=(",", ":")).encode()),
        }

    def pdb_directory(self, stage: str, project: str) -> Path:
        path = self.writable(stage, "pdb") / project_key(Path(project))
        path.mkdir(parents=True, exist_ok=True)
        return path

    def writable(self, stage: str, purpose: str) -> Path:
        path = self.mutable / stage / purpose
        path.mkdir(parents=True, exist_ok=True)
        return path

    def stage_toolchain(self, stage: str) -> Path:
        return self.toolchains / stage

    def stage_dotnet(self, stage: str) -> Path:
        return self.stage_toolchain(stage) / "dotnet"

    def offline_feed(self, stage: str) -> Path:
        path = self.mutable / stage / "offline-feed"
        path.mkdir(parents=True, exist_ok=True)
        return path

    def write_offline_config(self, stage: str) -> Path:
        feed = self.offline_feed(stage)
        config = feed / "NuGet.Config"
        atomic_bytes(config, (
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
            "<configuration><packageSources><clear />"
            f"<add key=\"adr0198\" value=\"{feed}\" />"
            "</packageSources></configuration>\n"
        ).encode())
        return config

    def sandbox_command(
        self, tree: Path, writable: list[Path], command: list[str],
        env: dict[str, str], network: bool = False,
        read_only: list[Path] | None = None,
        protected_read_only: list[Path] | None = None,
        status_fd: int | None = None,
    ) -> list[str]:
        arguments = [
            str(self.bwrap), "--clearenv", "--die-with-parent", "--new-session", "--unshare-user",
            "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup",
        ]
        if not network:
            arguments.append("--unshare-net")
        for path in (Path("/usr"), Path("/bin"), Path("/lib"), Path("/lib64")):
            if path.exists():
                arguments.extend(("--ro-bind", str(path), str(path)))
        hidden_sdk = self.toolchains / "hidden-host-sdk"
        hidden_sdk.mkdir(exist_ok=True)
        hidden_sdk.chmod(0o555)
        for path in HOST_DOTNET_ROOTS:
            if path.exists():
                arguments.extend(("--ro-bind", str(hidden_sdk), str(path)))
        arguments.extend(("--dir", "/etc"))
        for path in (
            Path("/etc/passwd"), Path("/etc/group"), Path("/etc/nsswitch.conf"),
            Path("/etc/ssl"), Path("/etc/ca-certificates"),
            # /usr/bin/awk and similar tools are symlinks into here.
            Path("/etc/alternatives"),
        ):
            if path.exists():
                arguments.extend(("--ro-bind", str(path), str(path)))
        arguments.extend(("--ro-bind", str(tree), str(tree)))
        uses_pdb_root = any("Adr0198PdbDirectory=" in argument for argument in command)
        # Evaluation and build see the same canonical source path, so a project
        # cannot condition anything on where the tree really lives (and the PEs
        # of the two stage trees embed identical paths).
        canonical_build = (
            uses_pdb_root and len(command) > 2 and command[1] in {"build", "msbuild"})
        pdb_key = project_key(Path(command[2])) if uses_pdb_root and len(command) > 2 else ""
        if canonical_build:
            arguments.extend((
                "--dir", "/adr0198",
                "--ro-bind", str(tree), "/adr0198/tree",
                "--dir", "/adr0198/pdb",
                # Only this project's keyed directory: a build can never touch
                # another producer's PDB; evaluation only reads it.
                "--dir", f"/adr0198/pdb/{pdb_key}",
                "--bind" if command[1] == "build" else "--ro-bind",
                str(self.pdb_directory(env["ADR0198_STAGE"], command[2])),
                f"/adr0198/pdb/{pdb_key}",
            ))
        elif uses_pdb_root and len(command) > 2 and command[1] == "publish":
            arguments.extend((
                "--dir", "/adr0198",
                "--dir", "/adr0198/pdb",
                "--dir", f"/adr0198/pdb/{pdb_key}",
                "--ro-bind", str(self.pdb_directory(env["ADR0198_STAGE"], command[2])),
                f"/adr0198/pdb/{pdb_key}",
            ))
        toolchain = self.stage_toolchain(env["ADR0198_STAGE"])
        arguments.extend(("--ro-bind", str(toolchain), str(toolchain)))
        controller_inputs = self.toolchains / "controller-inputs"
        if controller_inputs.is_dir():
            arguments.extend((
                "--ro-bind", str(controller_inputs), str(controller_inputs)))
        test_supervisor = self.toolchains / "test-supervisor"
        if (test_supervisor.is_dir()
                and all(real(path) != real(test_supervisor) for path in writable)):
            arguments.extend(("--ro-bind", str(test_supervisor), str(test_supervisor)))
        for path in read_only or []:
            arguments.extend(("--ro-bind", str(path), str(path)))
        for path in writable:
            arguments.extend(("--bind", str(path), str(path)))
        for path in protected_read_only or []:
            arguments.extend(("--ro-bind", str(path), str(path)))
        offline_feed = self.offline_feed(env["ADR0198_STAGE"])
        arguments.extend(("--ro-bind", str(offline_feed), str(offline_feed)))
        sandbox_temp = self.mutable / env["ADR0198_STAGE"] / "runtime" / "temp"
        arguments.extend(("--bind", str(sandbox_temp), "/tmp"))
        arguments.extend((
            "--proc", "/proc", "--dev", "/dev", "--chdir",
            "/adr0198/tree" if canonical_build else str(tree),
        ))
        if status_fd is not None:
            arguments.extend(("--as-pid-1", "--json-status-fd", str(status_fd)))
        for name, value in sorted(env.items()):
            arguments.extend(("--setenv", name, value))
        arguments.extend(("--", *command))
        return arguments

    def command(
        self, stage: str, purpose: str, tree: Path, command: list[str],
        graph_identity: str, writable: list[Path], env: dict[str, str],
        outputs: list[Path] | None = None, output_roots: list[Path] | None = None,
        network: bool = False,
        capture_test_events: bool = False,
        read_only: list[Path] | None = None,
        protected_files: list[Path] | None = None,
    ) -> CommandResult:
        self.verify_toolchain(stage)
        nonce = secrets.token_hex(32)
        receipt_name = f"{stage}-{purpose}-{secrets.token_hex(8)}.json"
        log = self.logs / receipt_name.replace(".json", ".log")
        event_chunks: list[bytes] = []
        event_reader: threading.Thread | None = None
        event_errors: list[BaseException] = []
        event_process_pid: int | None = None
        event_parent: socket.socket | None = None
        event_child: socket.socket | None = None
        event_challenge: str | None = None
        command_host_pid: int | None = None
        status_read: int | None = None
        status_write: int | None = None
        command_env = dict(env)
        pass_fds: tuple[int, ...] = ()
        event_key: bytes | None = None
        if capture_test_events:
            event_key = secrets.token_bytes(32)
            event_challenge = secrets.token_hex(32)
            event_parent, event_child = socket.socketpair(
                socket.AF_UNIX, socket.SOCK_STREAM)
            event_child.set_inheritable(True)
            command_env["ADR0198_TEST_EVENT_FD"] = str(event_child.fileno())
            command_env["ADR0198_TEST_EVENT_CHALLENGE"] = event_challenge
            status_read, status_write = os.pipe()
            os.set_inheritable(status_write, True)
            pass_fds = (event_child.fileno(), status_write)

            def read_events() -> None:
                nonlocal event_process_pid
                try:
                    assert event_parent is not None
                    event_parent.settimeout(self.args.command_timeout)
                    event_process_pid = command_host_pid
                    with event_parent.makefile("rb") as handle:
                        for sequence, line in enumerate(handle):
                            payload = line.rstrip(b"\n")
                            document = json.loads(payload)
                            if sequence == 0 and (
                                document.get("type") != "ready"
                                or document.get("challenge") != event_challenge
                                or not is_sandbox_vstest_process(
                                    command_host_pid, document.get("pid"))
                            ):
                                # Keep draining so a rejected stream cannot
                                # block the test host; fail after it exits.
                                event_errors.append(CertificationError(
                                    "test supervisor identity or challenge mismatch"))
                                for _ in handle:
                                    pass
                                return
                            mac = hmac.new(
                                event_key,
                                str(sequence).encode() + b"\n" + payload,
                                hashlib.sha256).hexdigest()
                            event_chunks.append((json.dumps({
                                "sequence": sequence,
                                "payload": payload.decode(),
                                "mac": mac,
                            }) + "\n").encode())
                except BaseException as error:
                    event_errors.append(error)
        protected = [
            Path(path)
            for path in self.accepted_restore_outputs.get(stage, {})
        ] + list(protected_files or [])
        sandboxed = self.sandbox_command(
            tree, writable, command, command_env, network, read_only, protected,
            status_write)
        started = time.time_ns()
        process = subprocess.Popen(
            sandboxed, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            start_new_session=True, pass_fds=pass_fds)
        if status_write is not None:
            os.close(status_write)
            status_write = None
            assert status_read is not None
            # Bounded by the same command timeout: a sandbox that never reports
            # its child must not hang the controller before communicate() runs.
            ready, _, _ = select.select([status_read], [], [], self.args.command_timeout)
            if not ready:
                process.kill()
                process.communicate()
                os.close(status_read)
                raise CertificationError(
                    f"{stage} {purpose} sandbox did not start within "
                    f"{self.args.command_timeout} seconds")
            status_document = json.loads(os.read(status_read, 4096))
            # Keep the read end open until the command exits: bwrap writes its
            # exit status there, and a closed pipe would kill it with SIGPIPE.
            command_host_pid = int(status_document["child-pid"])
        if event_child is not None:
            event_child.close()
            event_reader = threading.Thread(target=read_events, daemon=True)
            event_reader.start()
        try:
            captured, _ = process.communicate(timeout=self.args.command_timeout)
        except subprocess.TimeoutExpired as error:
            process.kill()
            if command_host_pid is not None:
                # Killing the PID-1 launcher tears down the whole sandbox
                # namespace; killing bwrap alone leaves it running.
                try:
                    os.kill(command_host_pid, signal.SIGKILL)
                except OSError:
                    pass
            captured, _ = process.communicate()
            atomic_bytes(log, captured)
            if event_parent is not None:
                event_parent.close()
            if status_read is not None:
                os.close(status_read)
            if status_write is not None:
                os.close(status_write)
            raise CertificationError(
                f"{stage} {purpose} exceeded {self.args.command_timeout} seconds; "
                f"see {log}") from error
        if status_read is not None:
            os.close(status_read)
            status_read = None
        if event_reader is not None:
            event_reader.join(timeout=10)
            if event_reader.is_alive():
                if event_parent is not None:
                    event_parent.close()
                event_reader.join(timeout=1)
            if event_reader.is_alive():
                raise CertificationError("test supervisor event channel did not close")
            if event_errors:
                raise CertificationError(
                    f"test supervisor event channel failed: {event_errors[0]}")
        if event_parent is not None:
            event_parent.close()
        completed = time.time_ns()
        atomic_bytes(log, captured)
        events_path = None
        if capture_test_events:
            events_path = self.evidence / receipt_name.replace(".json", ".events.jsonl")
            atomic_bytes(events_path, b"".join(event_chunks))
        output_rows = []
        if process.returncode == 0:
            for path in outputs or []:
                info = owned_file(path, "command output")
                output_rows.append({
                    "path": str(path), "size": info.st_size,
                    "sha256": sha256_file(path),
                })
            known = {row["path"] for row in output_rows}
            for row in output_inventory(output_roots or []):
                if row["path"] not in known:
                    output_rows.append(row)
        receipt = {
            "runId": self.run_id,
            "nonceCommitment": sha256_bytes((self.run_id + nonce).encode()),
            "stage": stage, "purpose": purpose,
            "pid": process.pid, "arguments": command,
            "sandboxArgumentsSha256": sha256_bytes("\0".join(sandboxed).encode()),
            "graphIdentity": graph_identity,
            "startedNs": started, "completedNs": completed,
            "exitCode": process.returncode,
            "stdout": {"path": str(log), "sha256": sha256_bytes(captured)},
            "outputs": output_rows,
            "events": ({
                "path": str(events_path),
                "sha256": sha256_file(events_path),
                "processPid": event_process_pid,
                "challengeCommitment": sha256_bytes(event_challenge.encode()),
            } if events_path is not None else None),
        }
        receipt_path = self.evidence / receipt_name
        atomic_json(receipt_path, receipt)
        self.receipts.append((receipt_path, sha256_file(receipt_path)))
        self.receipt_expectations[str(receipt_path)] = {
            key: receipt[key] for key in (
                "nonceCommitment", "pid", "arguments", "sandboxArgumentsSha256",
                "graphIdentity", "startedNs", "completedNs",
            )
        }
        if process.returncode != 0:
            tail = captured.decode(errors="replace").splitlines()[-40:]
            raise CertificationError(
                f"{stage} {purpose} failed with exit {process.returncode}; see {log}\n"
                + "\n".join(tail))
        return CommandResult(
            str(receipt_path), process.returncode,
            (completed - started) / 1_000_000_000,
            sha256_bytes(captured),
            str(events_path) if events_path is not None else None, event_key,
        )

    def environment(self, stage: str) -> tuple[dict[str, str], list[Path]]:
        root = self.writable(stage, "runtime")
        home = root / "home"
        temp = root / "temp"
        packages = self.writable(stage, "packages")
        http = self.writable(stage, "http-cache")
        plugins = self.writable(stage, "plugins-cache")
        for path in (home, temp, packages, http, plugins):
            path.mkdir(parents=True, exist_ok=True)
        env = {
            "PATH": "/usr/bin:/bin",
            "LANG": "C.UTF-8",
            "HOME": str(home),
            "TMPDIR": str(temp), "TEMP": str(temp), "TMP": str(temp),
            "DOTNET_CLI_HOME": str(home),
            "DOTNET_CLI_TELEMETRY_OPTOUT": "1",
            "DOTNET_NOLOGO": "1",
            "MSBUILDDISABLENODEREUSE": "1",
            "NUGET_PACKAGES": str(packages),
            "NUGET_HTTP_CACHE_PATH": str(http),
            "NUGET_PLUGINS_CACHE_PATH": str(plugins),
            "NUGET_CERT_REVOCATION_MODE": "offline",
            "ADR0198_STAGE": stage,
        }
        return env, [home, temp, http, plugins]

    def command_stdout(
        self, stage: str, purpose: str, tree: Path, command: list[str],
        graph_identity: str, writable: list[Path], env: dict[str, str],
        read_only: list[Path] | None = None,
    ) -> bytes:
        result = self.command(
            stage, purpose, tree, command, graph_identity, writable, env,
            read_only=read_only)
        receipt = json.loads(Path(result.receipt).read_text(encoding="utf-8"))
        output = Path(receipt["stdout"]["path"]).read_bytes()
        if any("Adr0198PdbDirectory=" in argument for argument in command):
            # Evaluation ran under the canonical source path; report the tree's
            # real location so every consumer sees ordinary tree paths.
            output = output.replace(b"/adr0198/tree", str(tree).encode())
        return output

    def seed_sdk_cache(self, stage: str, package: Path) -> dict[str, Any]:
        version = package_version(package)
        destination = self.writable(stage, "packages") / SDK_ID.casefold() / version.casefold()
        with archive_read_errors(package), zipfile.ZipFile(package) as archive:
            members = validated_archive_members(archive)
            if destination.exists():
                shutil.rmtree(destination)
            destination.mkdir(parents=True)
            for normalized, info, directory in members:
                if directory:
                    (destination / normalized).mkdir(parents=True, exist_ok=True)
                    continue
                target = destination / normalized
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(archive.read(info))
        nuspecs = list(destination.glob("*.nuspec"))
        if len(nuspecs) != 1:
            raise CertificationError("accepted SDK package must contain one nuspec")
        lower_nuspec = destination / f"{SDK_ID.casefold()}.nuspec"
        if nuspecs[0] != lower_nuspec:
            os.replace(nuspecs[0], lower_nuspec)
        package_name = f"{SDK_ID.casefold()}.{version.casefold()}.nupkg"
        cached_package = destination / package_name
        atomic_bytes(cached_package, package.read_bytes())
        content_hash = base64.b64encode(hashlib.sha512(package.read_bytes()).digest()).decode()
        atomic_bytes(
            destination / f"{package_name}.sha512",
            content_hash.encode())
        atomic_json(destination / ".nupkg.metadata", {
            "version": 2, "contentHash": content_hash,
            "source": str(self.stage1 / ".nugs"),
        })
        atomic_bytes(self.offline_feed(stage) / package.name, package.read_bytes())
        self.write_offline_config(stage)
        return {
            "id": SDK_ID, "version": version, "sha256": sha256_file(package),
            "payloadSha256": verify_resolved_sdk_payload(package, destination),
        }

    def resolve_installed_dotnet(self) -> Path:
        if self.dotnet_archive is not None:
            if self.extracted_dotnet is None:
                explicit_sha256 = ALLOWED_DOTNET_ARCHIVE_HASHES | set(
                    getattr(self.args, "dotnet_archive_sha256", []))
                explicit_sha512 = set(getattr(self.args, "dotnet_archive_sha512", []))
                manifest_rid: str | None = None
                manifest_entry: dict[str, Any] | None = None
                resolved_manifest: dict[str, Any] | None = None
                supplementary_specs: list[dict[str, Any]] = []
                supplementary_reports: list[dict[str, Any]] = []
                if self.fetch_dotnet_archive or (not explicit_sha256 and not explicit_sha512):
                    manifest_rid, manifest_entry, resolved_manifest = manifest_archive_entry(
                        self.dotnet_rid)
                    allowed_sha512 = {manifest_entry["sha512"]}
                    allowed_sha256 = (
                        {manifest_entry["sha256"]} if "sha256" in manifest_entry else set()
                    )
                    trust_anchor = "pinned-manifest"
                    _, declared_supplementary, _ = manifest_supplementary_entries(
                        manifest_rid, resolved_manifest)
                    if declared_supplementary:
                        remaining: dict[int, tuple[Path, Path | str, str, str]] = {}
                        for index, extra_path in enumerate(self.dotnet_extra_archives):
                            extra_snap = (
                                extra_path
                                if self.toolchains in extra_path.parents
                                else self.toolchains / "controller-inputs" / "dotnet-archive" / "supplementary" / f"{index}-{extra_path.name}"
                            )
                            source_label = (
                                self.dotnet_extra_archive_sources[index]
                                if index < len(self.dotnet_extra_archive_sources)
                                else extra_path
                            )
                            remaining[index] = (
                                extra_path, source_label,
                                sha256_file(extra_path), sha512_file(extra_path),
                            )
                        for label, spec, sub_entry in declared_supplementary:
                            match_index = next(
                                (
                                    idx for idx, (_, _, item_sha256, item_sha512) in remaining.items()
                                    if hmac.compare_digest(item_sha512, sub_entry["sha512"])
                                    and ("sha256" not in sub_entry
                                         or hmac.compare_digest(item_sha256, sub_entry["sha256"]))
                                ),
                                None,
                            )
                            if match_index is None:
                                raise CertificationError(
                                    f"missing pinned supplementary dotnet archive for {label!r} "
                                    f"(RID {manifest_rid}, expected SHA-512 {sub_entry['sha512'][:16]}...); "
                                    f"supply --dotnet-extra-archive or use --fetch-dotnet-archive")
                            extra_path, source_label, item_sha256, item_sha512 = remaining.pop(match_index)
                            extra_snap = (
                                extra_path
                                if self.toolchains in extra_path.parents
                                else self.toolchains / "controller-inputs" / "dotnet-archive" / "supplementary" / label / extra_path.name
                            )
                            supplementary_specs.append({
                                "archive": extra_path,
                                "snapshot": extra_snap,
                                "allowed_sha256": (
                                    {sub_entry["sha256"]} if "sha256" in sub_entry else set()
                                ),
                                "allowed_sha512": {sub_entry["sha512"]},
                                "extract_roots": spec["extractRoots"],
                                "required_paths": spec["requiredPaths"],
                            })
                            supplementary_reports.append({
                                "label": label,
                                "rid": manifest_rid,
                                "sdkVersion": spec["sdkVersion"],
                                "runtimeVersion": spec["runtimeVersion"],
                                "name": sub_entry["name"],
                                "url": sub_entry["url"],
                                "source": str(source_label),
                                "path": str(extra_snap),
                                "sha256": item_sha256,
                                "sha512": item_sha512,
                                "extractRoots": list(spec["extractRoots"]),
                                "requiredPaths": list(spec["requiredPaths"]),
                                "trustAnchor": "pinned-manifest",
                            })
                        if remaining:
                            raise CertificationError(
                                "unrecognized --dotnet-extra-archive inputs do not match "
                                "declared supplementary entries in dotnet-sdk-manifest.json")
                else:
                    allowed_sha256 = explicit_sha256
                    allowed_sha512 = explicit_sha512
                    trust_anchor = "explicit-hash"
                    extra_allowed_sha256 = set(getattr(self.args, "dotnet_extra_archive_sha256", []))
                    extra_allowed_sha512 = set(getattr(self.args, "dotnet_extra_archive_sha512", []))
                    if self.dotnet_extra_archives and not extra_allowed_sha256 and not extra_allowed_sha512:
                        raise CertificationError(
                            "--dotnet-extra-archive in explicit-hash mode requires "
                            "--dotnet-extra-archive-sha256 or --dotnet-extra-archive-sha512")
                    for index, extra_path in enumerate(self.dotnet_extra_archives):
                        extra_snap = (
                            extra_path
                            if self.toolchains in extra_path.parents
                            else self.toolchains / "controller-inputs" / "dotnet-archive" / "supplementary" / f"{index}-{extra_path.name}"
                        )
                        source_label = (
                            self.dotnet_extra_archive_sources[index]
                            if index < len(self.dotnet_extra_archive_sources)
                            else extra_path
                        )
                        supplementary_specs.append({
                            "archive": extra_path,
                            "snapshot": extra_snap,
                            "allowed_sha256": extra_allowed_sha256,
                            "allowed_sha512": extra_allowed_sha512,
                            "extract_roots": ("shared", "packs"),
                            "required_paths": (),
                        })
                        supplementary_reports.append({
                            "label": f"extra-{index}",
                            "source": str(source_label),
                            "path": str(extra_snap),
                            "sha256": sha256_file(extra_path),
                            "sha512": sha512_file(extra_path),
                            "extractRoots": ["shared", "packs"],
                            "trustAnchor": "explicit-hash",
                        })
                snapshot = (
                    self.dotnet_archive
                    if self.toolchains in self.dotnet_archive.parents
                    else self.toolchains / "controller-inputs" / "dotnet-archive" / self.dotnet_archive.name
                )
                extracted_root = self.toolchains / "dotnet-archive"
                self.extracted_dotnet = extract_verified_dotnet_archive(
                    self.dotnet_archive, extracted_root, allowed_sha256,
                    snapshot_path=snapshot, allowed_sha512=allowed_sha512,
                    supplementary_archives=supplementary_specs)
                self.dotnet_archive = snapshot
                snapshot_sha256 = sha256_file(snapshot)
                snapshot_sha512 = sha512_file(snapshot)
                if allowed_sha256 and snapshot_sha256 not in allowed_sha256:
                    raise CertificationError(
                        f"frozen dotnet archive {snapshot} has unapproved SHA-256 {snapshot_sha256}")
                if allowed_sha512 and snapshot_sha512 not in allowed_sha512:
                    raise CertificationError(
                        f"frozen dotnet archive {snapshot} has unapproved SHA-512 {snapshot_sha512}")
                make_read_only(extracted_root)
                archive_report: dict[str, Any] = {
                    "source": str(getattr(self, "dotnet_archive_source", snapshot)),
                    "path": str(snapshot),
                    "sha256": snapshot_sha256,
                    "sha512": snapshot_sha512,
                    "sdkVersion": TRUSTED_DOTNET_SDK_VERSION,
                    "manifestSha256": dotnet_manifest_sha256(extracted_root),
                    "trustAnchor": trust_anchor,
                }
                if manifest_entry is not None:
                    archive_report.update({
                        "rid": manifest_rid,
                        "name": manifest_entry["name"],
                        "url": manifest_entry["url"],
                        "manifestPath": str(DOTNET_SDK_MANIFEST_PATH),
                        "pinnedManifestSha256": DOTNET_SDK_MANIFEST_SHA256,
                    })
                if supplementary_reports:
                    archive_report["supplementaryArchives"] = supplementary_reports
                self.report["dotnetArchive"] = archive_report
            return self.extracted_dotnet
        return trusted_dotnet(
            frozenset(getattr(self.args, "dotnet_host_sha256", [])),
            frozenset(getattr(self.args, "dotnet_root_manifest_sha256", [])),
            bool(getattr(self.args, "allow_system_dotnet_manifest", False)))

    def seed_sdk_resolution(self, stage: str, package: Path) -> dict[str, Any]:
        self.dotnet = self.resolve_installed_dotnet()
        installed_root = self.dotnet.parent
        destination = self.stage_dotnet(stage)
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.mkdir()
        for relative in TRUSTED_DOTNET_COMPONENTS:
            source = installed_root / relative
            target = destination / relative
            if relative == Path("dotnet") and not source.exists() and (installed_root / "dotnet.exe").is_file():
                source = installed_root / "dotnet.exe"
                target = destination / "dotnet.exe"
            target.parent.mkdir(parents=True, exist_ok=True)
            if source.is_dir():
                clone_snapshot(source, target)
            else:
                shutil.copy2(source, target)
                os.chmod(target, target.stat().st_mode | stat.S_IWUSR)
        resolution = destination / "sdk" / TRUSTED_DOTNET_SDK_VERSION / "Sdks"
        if not resolution.is_dir():
            raise CertificationError(f"copied MSBuild SDK root not found: {resolution}")
        package_root = resolution / SDK_ID
        with archive_read_errors(package), zipfile.ZipFile(package) as archive:
            members = validated_archive_members(archive)
            package_root.mkdir()
            for name, info, directory in members:
                if not name.parts or name.parts[0] not in {"Sdk", "build", "tools"}:
                    continue
                target = package_root / name
                if directory:
                    target.mkdir(parents=True, exist_ok=True)
                    continue
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(archive.read(info))
        payload = verify_resolved_sdk_payload(package, package_root)
        make_read_only(self.stage_toolchain(stage))
        manifest = directory_manifest(self.stage_toolchain(stage))
        self.toolchain_manifests[stage] = manifest
        atomic_json(
            self.evidence / f"{stage}-dotnet-toolchain.json",
            [asdict(row) for row in manifest])
        return {
            "version": package_version(package), "root": str(package_root),
            "payloadSha256": payload,
            "manifestSha256": sha256_bytes(json.dumps(
                [asdict(row) for row in manifest],
                sort_keys=True, separators=(",", ":")).encode()),
        }

    def verify_toolchain(self, stage: str) -> None:
        expected = self.toolchain_manifests.get(stage)
        if expected is None:
            raise CertificationError(f"{stage} toolchain has no frozen manifest")
        if directory_manifest(self.stage_toolchain(stage)) != expected:
            raise CertificationError(f"{stage} dotnet toolchain changed")

    def seed_locked_packages(
        self, stage: str, tree: Path, projects: list[str],
    ) -> list[dict[str, str]]:
        requested: dict[tuple[str, str], str] = {}
        locks = {
            tree / Path(project).parent / "packages.lock.json"
            for project in projects
        }
        for lock in sorted(locks):
            if not lock.is_file():
                raise CertificationError(f"participating project has no lock file: {lock}")
            try:
                document = json.loads(lock.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as error:
                raise CertificationError(f"cannot read {lock}: {error}") from error
            for target in document.get("dependencies", {}).values():
                for package_id, details in target.items():
                    if details.get("type") == "Project":
                        continue
                    package_id = package_component(package_id, "id")
                    version = package_component(details.get("resolved"), "version")
                    if not version:
                        raise CertificationError(f"{lock} has an unresolved package {package_id}")
                    key = (package_id.casefold(), version.casefold())
                    expected_hash = details.get("contentHash")
                    if not isinstance(expected_hash, str) or not expected_hash:
                        raise CertificationError(
                            f"{lock} has no content hash for {package_id}/{version}")
                    previous = requested.get(key)
                    if previous is not None and previous != expected_hash:
                        raise CertificationError(
                            f"lock files disagree on {package_id}/{version} content")
                    requested[key] = expected_hash
        destination_root = self.writable(stage, "packages")
        rows = []
        for (package_id, version), expected_hash in sorted(requested.items()):
            if package_id == SDK_ID.casefold() and version == package_version(
                    self.stage_packages[stage]).casefold():
                continue
            source = self.package_cache / package_id / version
            if not source.is_dir():
                raise CertificationError(
                    f"offline package cache lacks {package_id}/{version}")
            source_packages = list(source.glob("*.nupkg"))
            source_hashes = list(source.glob("*.nupkg.sha512"))
            if len(source_packages) != 1 or len(source_hashes) != 1:
                raise CertificationError(
                    f"package cache entry must contain one nupkg and hash: {source}")
            archive_bytes = source_packages[0].read_bytes()
            archive_hash = base64.b64encode(
                hashlib.sha512(archive_bytes).digest()).decode()
            if source_hashes[0].read_text(encoding="utf-8").strip() != archive_hash:
                raise CertificationError(f"package archive hash is invalid: {source}")
            archive_root = (
                self.writable(stage, "verified-archives") / package_id / version)
            archive_root.mkdir(parents=True)
            archive = archive_root / source_packages[0].name
            atomic_bytes(archive, archive_bytes)
            atomic_bytes(
                archive_root / source_hashes[0].name,
                (archive_hash + "\n").encode())
            make_read_only(archive_root)
            destination = destination_root / package_id / version
            actual_hash = self.package_content_hash(stage, archive)
            if not hmac.compare_digest(actual_hash, expected_hash):
                raise CertificationError(
                    f"package content hash differs from the lock: {package_id}/{version}")
            nupkg = extract_verified_package(
                archive_root, destination, expected_hash)
            feed_package = self.offline_feed(stage) / nupkg.name
            if feed_package.exists() and sha256_file(feed_package) != sha256_file(nupkg):
                raise CertificationError(
                    f"ambiguous package bytes for {package_id}/{version}")
            atomic_bytes(feed_package, nupkg.read_bytes())
            files = [
                FileIdentity(
                    path.relative_to(destination_root).as_posix(),
                    stat.S_IMODE(path.stat().st_mode), path.stat().st_size,
                    sha256_file(path))
                for path in sorted(destination.rglob("*")) if path.is_file()
            ]
            rows.append({
                "id": package_id, "version": version,
                "lockContentHash": expected_hash,
                "manifestSha256": sha256_bytes(
                    json.dumps([asdict(row) for row in files], sort_keys=True).encode()),
            })
        atomic_json(self.evidence / f"{stage}-package-inputs.json", rows)
        self.write_offline_config(stage)
        return rows

    def build_trusted_helper(
        self, stage: str, project_name: str, assembly_name: str, label: str,
    ) -> Path:
        output = self.toolchains / label
        assembly = output / assembly_name
        if assembly.is_file():
            return assembly
        source = self.toolchains / "controller-inputs" / "selfhost"
        project = source / project_name
        source_file = source / project_name.replace(".gsproj", ".gs")
        if not project.is_file() or not source_file.is_file():
            raise CertificationError(f"trusted {label} source changed")
        obj = self.writable(stage, f"{label}-obj")
        output.mkdir(parents=True)
        env, writable = self.environment(stage)
        properties = [
            "-p:ImportDirectoryBuildProps=false",
            "-p:ImportDirectoryBuildTargets=false",
            f"-p:BaseIntermediateOutputPath={obj}{os.sep}",
            f"-p:MSBuildProjectExtensionsPath={obj}{os.sep}",
        ]
        identity = sha256_bytes(json.dumps({
            "project": sha256_file(project),
            "source": sha256_file(source_file),
            "toolchain": [asdict(row) for row in self.toolchain_manifests[stage]],
        }, sort_keys=True).encode())
        self.command(
            stage, f"{label}-restore", self.stage1 if stage == "stage-1" else self.stage2,
            [str(self.stage_dotnet(stage) / "dotnet"), "restore", str(project),
             "--configfile", str(self.write_offline_config(stage)), "--nologo",
             *properties, "-p:RestoreRecursive=false"],
            identity, [*writable, obj], env, output_roots=[obj],
            read_only=[source])
        restore_inputs = output_inventory([obj])
        build_identity = sha256_bytes(json.dumps({
            "helper": identity, "restoreInputs": restore_inputs,
        }, sort_keys=True).encode())
        self.command(
            stage, f"{label}-build", self.stage1 if stage == "stage-1" else self.stage2,
            [str(self.stage_dotnet(stage) / "dotnet"), "build", str(project),
             "--configuration", "Release", "--no-restore", "--nologo",
             *properties, "-o", str(output)],
            build_identity, [*writable, obj, output], env, output_roots=[output],
            read_only=[source])
        if not assembly.is_file():
            raise CertificationError(f"trusted {label} build produced no {assembly_name}")
        manifest = directory_manifest(output)
        make_read_only(output)
        atomic_json(self.evidence / f"{label}.json", {
            "path": str(assembly), "sha256": sha256_file(assembly),
            "manifest": [asdict(row) for row in manifest],
            "projectSha256": sha256_file(project),
            "sourceSha256": sha256_file(source_file),
        })
        return assembly

    def package_content_hash(self, stage: str, package: Path) -> str:
        assembly = self.build_trusted_helper(
            stage, "PackageContentHash.gsproj",
            "Adr0198.PackageContentHash.dll", "package-content-hash")
        env, writable = self.environment(stage)
        result = self.command_stdout(
            stage, "package-content-hash-run",
            self.stage1 if stage == "stage-1" else self.stage2,
            [str(self.stage_dotnet(stage) / "dotnet"), str(assembly), str(package)],
            sha256_bytes((sha256_file(assembly) + sha256_file(package)).encode()),
            writable, env, [assembly.parent, package.parent])
        value = result.decode().strip()
        if not value:
            raise CertificationError(f"cannot compute the NuGet content hash for {package}")
        return value

    @staticmethod
    def _extract_evaluated_project_references(
        tree: Path, project_path: Path, evaluated: dict[str, Any],
    ) -> list[str]:
        references: list[str] = []
        for item in evaluated.get("Items", {}).get("ProjectReference", []):
            value = item.get("FullPath") or item.get("Identity")
            if not value:
                continue
            candidate = Path(str(value).replace("\\", "/"))
            if not candidate.is_absolute():
                candidate = project_path.parent / candidate
            target = Path(os.path.normpath(candidate))
            try:
                references.append(target.relative_to(tree).as_posix())
            except ValueError:
                continue
        return references

    @staticmethod
    def project_reference_closure(
        tree: Path, project: Path,
        evaluate: Any = None,
    ) -> set[str]:
        tree = Path(os.path.normpath(tree))
        if evaluate is None:
            dotnet = shutil.which("dotnet") or "dotnet"

            def default_evaluate(relative: str) -> list[str]:
                path = tree / relative
                if not path.is_file():
                    return []
                inspect_project_xml(tree, path)
                command = [
                    dotnet, "msbuild", relative, "-nologo",
                    "-getItem:ProjectReference",
                    msbuild_property_arg("GsharpRepoRoot", str(tree)),
                    "-nodeReuse:false",
                ]
                result = subprocess.run(
                    command, cwd=tree, capture_output=True, check=False)
                if result.returncode != 0:
                    raise CertificationError(
                        f"MSBuild ProjectReference probe failed for {relative}: "
                        + result.stdout.decode(errors="replace")
                        + result.stderr.decode(errors="replace"))
                try:
                    evaluated = json.loads(result.stdout)
                except json.JSONDecodeError as error:
                    raise CertificationError(
                        f"invalid MSBuild ProjectReference evaluation for {relative}: {error}"
                    ) from error
                return Controller._extract_evaluated_project_references(
                    tree, path, evaluated)

            evaluate = default_evaluate

        seen: set[str] = set()
        pending = [project.as_posix()]
        while pending:
            relative = pending.pop()
            if relative in seen:
                continue
            seen.add(relative)
            path = tree / relative
            if not path.is_file():
                continue
            pending.extend(evaluate(relative))
        return seen

    def base_properties(self, stage: str, project: Path) -> dict[str, str]:
        key = project_key(project)
        output = self.writable(stage, "out")
        obj = self.writable(stage, "obj") / key
        obj.mkdir(parents=True, exist_ok=True)
        relative = project.as_posix()
        use_app_host = relative.endswith((
            "src/Compiler/Compiler.gsproj",
            "src/Formatting/Gsfmt.Cli/Gsfmt.Cli.gsproj",
            "tools/gsgen/Gsgen.Cli/Gsgen.Cli.gsproj",
        ))
        properties = {
            "Configuration": self.args.config,
            "Platform": "AnyCPU",
            "BaseOutputPath": str(output) + os.sep,
            "BaseIntermediateOutputPath": str(obj) + os.sep,
            "MSBuildProjectExtensionsPath": str(obj) + os.sep,
            "DocumentationFile": str(obj / f"{project.stem}.xml"),
            "ErrorLog": str(obj / f"{project.stem}.sarif"),
            "ProduceReferenceAssembly": "false",
            "DebugSymbols": "true",
            "DebugType": "portable",
            "Adr0198PdbDirectory": f"/adr0198/pdb/{key}/",
            "CustomAfterMicrosoftCommonTargets": str(
                self.toolchains / "controller-inputs" / "Adr0198.Pdb.targets"),
            "UseAppHost": str(use_app_host).lower(),
            "RestorePackagesPath": str(self.writable(stage, "packages")),
            "RestoreConfigFile": str(self.write_offline_config(stage)),
            "RestoreSources": str(self.offline_feed(stage)),
            "RestoreAdditionalProjectSources": "",
            "RestoreFallbackFolders": "",
            "RestoreAdditionalProjectFallbackFolders": "",
            "PreBuildEvent": "",
            "PostBuildEvent": "",
            "RunPostBuildEvent": "Never",
            "BuildProjectReferences": "false",
            "MSBuildCopyContentTransitively": "false",
            "RestoreProjectReferences": "false",
            "RestoreRecursive": "false",
        }
        if relative.endswith((
                "src/Compiler/Compiler.gsproj",
                "src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj",
                "src/Sdk/Gsharp.Runtime.Channels/Gsharp.Runtime.Channels.gsproj",
                "src/Sdk/Gsharp.Runtime.Values/Gsharp.Runtime.Values.gsproj",
        )):
            properties.update({
                "GsharpNoChannelsRuntime": "true",
                "GsharpNoValuesRuntime": "true",
            })
        if relative.endswith((
                "src/Sdk/Gsharp.Runtime.Channels/Gsharp.Runtime.Channels.gsproj",
                "src/Sdk/Gsharp.Runtime.Values/Gsharp.Runtime.Values.gsproj",
        )):
            properties["GenerateDependencyFile"] = "false"
        if relative.endswith("src/Sdk/Gsharp.Extensions/Gsharp.Extensions.csproj"):
            properties["GsharpNoExtensions"] = "true"
        if relative.endswith("src/Sdk/Gsharp.NET.Sdk.Compiler/Gsharp.NET.Sdk.Compiler.gsproj"):
            properties["GsharpCompilerPackRuntimeIdentifiers"] = ""
        return properties

    def probe_project_references(
        self, stage: str, tree: Path, relative: str,
    ) -> list[str]:
        cache_key = (stage, relative)
        if cache_key in self.probed_project_references:
            return self.probed_project_references[cache_key]
        path = tree / relative
        if not path.is_file():
            self.probed_project_references[cache_key] = []
            return []
        inspect_project_xml(tree, path)
        properties = self.base_properties(stage, Path(relative))
        property_args = [
            msbuild_property_arg(name, value)
            for name, value in sorted(properties.items())
        ]
        env, writable = self.environment(stage)
        obj = Path(properties["BaseIntermediateOutputPath"])
        writable = [*writable, obj]
        read_only = [
            self.writable(stage, "packages"),
            self.writable(stage, "out"),
        ]
        command = [
            str(self.stage_dotnet(stage) / "dotnet"), "msbuild", relative, "-nologo",
            "-getItem:ProjectReference", *property_args, "-nodeReuse:false",
        ]
        graph_hint = sha256_bytes(json.dumps({
            "project": relative, "properties": properties,
        }, sort_keys=True).encode())
        suffix = sha256_bytes(relative.encode())[:8]
        evaluated_bytes = self.command_stdout(
            stage, f"graph-probe-refs-{suffix}", tree, command,
            graph_hint, writable, env, read_only)
        try:
            evaluated = json.loads(evaluated_bytes)
        except json.JSONDecodeError as error:
            raise CertificationError(
                f"invalid MSBuild ProjectReference evaluation for {relative}: {error}"
            ) from error
        references = self._extract_evaluated_project_references(tree, path, evaluated)
        self.probed_project_references[cache_key] = references
        return references

    def properties(self, stage: str, project: Path) -> dict[str, str]:
        properties = self.base_properties(stage, project)
        # A project that reaches a runtime producer through ProjectReference must
        # not also take the toolchain copy through the SDK's implicit reference:
        # RAR keeps whichever copy it sees, so the resolved input set would
        # change once the producer output exists. Freeze on the producer.
        tree = self.stage1 if stage == "stage-1" else self.stage2
        reached = self.project_reference_closure(
            tree, project,
            lambda rel: self.probe_project_references(stage, tree, rel))
        if any(item.endswith("Gsharp.Runtime.Channels.gsproj") for item in reached):
            properties["GsharpNoChannelsRuntime"] = "true"
        if any(item.endswith("Gsharp.Runtime.Values.gsproj") for item in reached):
            properties["GsharpNoValuesRuntime"] = "true"
        return properties

    def evaluate_one(
        self, stage: str, tree: Path, project: Path, isolated: bool,
        extra_properties: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        inspect_project_xml(tree, project)
        relative = project.relative_to(tree)
        properties = self.properties(stage, relative)
        properties.update(extra_properties or {})
        properties["BuildProjectReferences"] = "false" if isolated else "true"
        property_args = [
            msbuild_property_arg(name, value)
            for name, value in sorted(properties.items())
        ]
        env, writable = self.environment(stage)
        obj = Path(properties["BaseIntermediateOutputPath"])
        writable = [*writable, obj]
        read_only = [
            self.writable(stage, "packages"),
            self.writable(stage, "out"),
        ]
        get_command = [
            str(self.stage_dotnet(stage) / "dotnet"), "msbuild", str(relative), "-nologo",
            "-getProperty:MSBuildProjectFullPath,MSBuildAllProjects,MSBuildToolsPath,"
            "NETCoreSdkVersion,GsharpCompilerFullPath,GsharpToolFullPath,"
            "TargetFramework,TargetFrameworks,RuntimeIdentifier,SelfContained,"
            "BuildProjectReferences,TargetPath,TargetRefPath,OutDir,TargetName,"
            "TargetExt,TargetFileName,ProjectAssetsFile",
            "-getItem:" + ",".join(INPUT_ITEMS),
            *property_args, "-nodeReuse:false",
        ]
        graph_hint = sha256_bytes(json.dumps({
            "project": str(relative), "properties": properties,
        }, sort_keys=True).encode())
        suffix = f"{sha256_bytes(str(relative).encode())[:8]}-{'isolated' if isolated else 'ordinary'}"
        evaluated_bytes = self.command_stdout(
            stage, f"graph-evaluate-{suffix}", tree, get_command,
            graph_hint, writable, env, read_only)
        try:
            evaluated = json.loads(evaluated_bytes)
        except json.JSONDecodeError as error:
            raise CertificationError(f"invalid MSBuild evaluation for {relative}: {error}") from error
        preprocess = [
            str(self.stage_dotnet(stage) / "dotnet"), "msbuild", str(relative), "-nologo", "-preprocess",
            *property_args, "-nodeReuse:false",
        ]
        preprocessed = self.command_stdout(
            stage, f"graph-preprocess-{suffix}", tree, preprocess,
            graph_hint, writable, env, read_only)
        property_names = sorted({
            *preprocessed_property_names(preprocessed),
            *properties,
            *TOOL_SELECTION_PROPERTIES,
            "MSBuildAllProjects",
        })
        property_command = [
            str(self.stage_dotnet(stage) / "dotnet"), "msbuild",
            str(relative), "-nologo",
            "-getProperty:" + ",".join(property_names),
            *property_args, "-nodeReuse:false",
        ]
        property_bytes = self.command_stdout(
            stage, f"graph-properties-{suffix}", tree, property_command,
            graph_hint, writable, env, read_only)
        try:
            properties_out = json.loads(property_bytes).get("Properties", {})
        except json.JSONDecodeError as error:
            raise CertificationError(
                f"invalid complete property inventory for {relative}: {error}") from error
        all_projects = properties_out.get("MSBuildAllProjects")
        if not isinstance(all_projects, str) or not all_projects:
            raise CertificationError(
                f"MSBuild returned no evaluated import inventory for {relative}")
        # MSBuildAllProjects is an ordinary property that a project can
        # overwrite after an <Import>, so it is never the inventory. The
        # engine's own import graph (the -preprocess document) is, and the
        # property may only name files that graph contains.
        engine_imports = preprocessed_import_paths(preprocessed) - {str(real(project))}
        claimed_imports = {
            item
            for item in all_projects.split(";")
            if Path(item).is_absolute() and Path(item).is_file()
        } - {str(real(project))}
        if not claimed_imports <= engine_imports:
            raise CertificationError(
                f"MSBuildAllProjects names files the evaluated import graph does not "
                f"contain for {relative}: {sorted(claimed_imports - engine_imports)[:3]}")
        imports = sorted(engine_imports)
        validate_tool_selection(str(relative), properties_out, self.stage_toolchain(stage))
        for name, expected in properties.items():
            if str(properties_out.get(name, "")) != str(expected):
                raise CertificationError(
                    f"{relative} changed controller property {name}: "
                    f"{properties_out.get(name)!r} != {expected!r}")
        item_sets = {
            name: list(evaluated.get("Items", {}).get(name, []))
            for name in INPUT_ITEMS
        }
        assets = properties_out.get("ProjectAssetsFile")
        if assets and Path(assets).is_file():
            out_dir = Path(properties_out.get("OutDir", ""))
            output_root = self.writable(stage, "out")
            if not out_dir.is_absolute() or not contains(output_root, out_dir):
                raise CertificationError(
                    f"resolved output directory is outside controller storage: {out_dir}")
            out_dir.mkdir(parents=True, exist_ok=True)
            resolved_names = (
                "ReferencePath", "ReferencePathWithRefAssemblies",
                "Analyzer", "GsharpAnalyzer", "GsharpCodeAnalyzer",
                "AdditionalFiles", "EmbeddedResource", "Content", "TestAdapter",
            )
            resolve_property_args = [
                msbuild_property_arg(name, value)
                for name, value in sorted(resolution_properties(properties).items())
            ]
            resolve_command = [
                str(self.stage_dotnet(stage) / "dotnet"), "msbuild",
                str(relative), "-nologo",
                "-target:" + ";".join((
                    "ResolveReferences",
                    *(("_GsharpResolveAnalyzers",)
                      if project.suffix == ".gsproj" else ()),
                )),
                "-getItem:" + ",".join(resolved_names),
                *resolve_property_args, "-nodeReuse:false",
            ]
            resolved_bytes = self.command_stdout(
                stage, f"graph-resolve-{suffix}", tree, resolve_command,
                graph_hint, writable, env, read_only)
            try:
                resolved = json.loads(resolved_bytes)
            except json.JSONDecodeError as error:
                raise CertificationError(
                    f"invalid resolved input inventory for {relative}: {error}") from error
            for name in resolved_names:
                item_sets.setdefault(f"Resolved{name}", []).extend(
                    resolved.get("Items", {}).get(name, []))
        inputs: list[dict[str, str]] = [{
            "kind": "Project",
            "path": str(project),
            "sha256": sha256_file(project),
        }]
        for item_name, items in item_sets.items():
            for item in items:
                metadata_roots = (
                    (str(tree), "$TREE"),
                    (str(self.writable(stage, "packages")), "$PACKAGES"),
                    (str(self.stage_toolchain(stage)), "$TOOLCHAIN"),
                    (str(self.mutable / stage), "$STAGE"),
                )
                metadata = {}
                for key, item_value in sorted(item.items()):
                    if key in {
                        "FullPath", "Identity",
                        "AccessedTime", "CreatedTime", "ModifiedTime",
                    }:
                        continue
                    normalized = str(item_value)
                    for root, token in metadata_roots:
                        normalized = normalized.replace(root, token)
                    metadata[key] = normalized
                value = item.get("FullPath") or item.get("Identity")
                if not value:
                    continue
                path = Path(value)
                if not path.is_absolute():
                    path = project.parent / path
                path = real(path)
                producer_name = item.get("MSBuildSourceProjectFile")
                producer = real(Path(producer_name)) if producer_name else None
                accepted = self.accepted_build_outputs.get(stage, {}).get(str(path))
                if (producer is not None and producer.is_file()
                        and contains(tree, producer) and producer != project):
                    output_root = self.writable(stage, "out")
                    if not contains(output_root, path):
                        raise CertificationError(
                            f"producer input is outside controller output storage: {path}")
                    if accepted is not None:
                        accepted_input_hash(
                            path, [], {str(path): accepted["sha256"]})
                    elif path.exists():
                        raise CertificationError(
                            f"producer input is not an accepted build output: {path}")
                    producer_metadata = {
                        key: value for key, value in metadata.items()
                        if key not in {
                            "AssemblyVersion", "FileVersion",
                            "FusionName", "ResolvedFrom",
                        }
                    }
                    inputs.append({
                        "kind": item_name,
                        "path": str(path),
                        "producerProject": producer.relative_to(tree).as_posix(),
                        "logicalPath": path.relative_to(output_root).as_posix(),
                        "metadata": producer_metadata,
                    })
                    continue
                if accepted is not None:
                    actual = accepted_input_hash(
                        path, [], {str(path): accepted["sha256"]})
                    inputs.append({
                        "kind": item_name, "path": str(path),
                        "sha256": actual,
                        "producerProject": accepted["project"],
                        "producerReceipt": accepted["receipt"],
                        "logicalPath": path.relative_to(
                            self.writable(stage, "out")).as_posix(),
                        "metadata": metadata,
                    })
                    continue
                if path.exists() and path.is_file():
                    if item_name == "TestAdapter":
                        accepted_test_adapter(
                            path, set(self.args.test_adapter_sha256))
                    inputs.append({
                        "kind": item_name, "path": str(path),
                        "sha256": accepted_input_hash(path, [
                            tree,
                            self.writable(stage, "packages"),
                            self.stage_toolchain(stage),
                        ], self.accepted_restore_outputs.get(stage, {})),
                        "metadata": metadata,
                    })
                elif item_name in {
                    "ReferencePath", "Analyzer", "GsharpCodeAnalyzer",
                    "AdditionalFiles", "EmbeddedResource", "Content", "TestAdapter",
                }:
                    raise CertificationError(
                        f"resolved compilation input is missing: {path}")
        if properties_out.get("TargetFrameworks"):
            raise CertificationError(f"{relative} is multitargeted")
        references = []
        non_compiling_references = []
        for item in evaluated.get("Items", {}).get("ProjectReference", []):
            if str(item.get("BuildReference", "")).casefold() == "false":
                raise CertificationError(f"{relative} has a build-disabled ProjectReference")
            context = {
                name: item.get(name) for name in (
                    "AdditionalProperties", "Properties", "SetConfiguration",
                    "SetPlatform", "SetTargetFramework", "GlobalPropertiesToRemove",
                    "Targets",
                ) if item.get(name)
            }
            if context:
                raise CertificationError(
                    f"{relative} has a context-changing ProjectReference: {context}")
            path = real(Path(item.get("FullPath") or item["Identity"]))
            if not contains(tree, path):
                raise CertificationError(f"{relative} references outside the snapshot: {path}")
            output_item_type = str(item.get("OutputItemType", "")).casefold()
            if (str(item.get("ReferenceOutputAssembly", "")).casefold() == "false"
                    and output_item_type not in {"analyzer", "gsharpcodeanalyzer"}):
                non_compiling_references.append({
                    "path": str(path.relative_to(tree)),
                    "sha256": sha256_file(path),
                })
                references.append(str(path.relative_to(tree)))
                continue
            references.append(str(path.relative_to(tree)))
        import_rows = []
        for value in imports:
            path = real(Path(value))
            accepted_restore_hash = self.accepted_restore_outputs.get(
                stage, {}).get(str(path))
            accepted_restore = (
                accepted_restore_hash is not None
                and path.is_file()
                and sha256_file(path) == accepted_restore_hash
            )
            if not (contains(tree, path)
                    or contains(self.writable(stage, "packages"), path)
                    or contains(self.stage_toolchain(stage), path)
                    or contains(self.toolchains / "controller-inputs", path)
                    or accepted_restore):
                raise CertificationError(f"import outside accepted roots: {path}")
            if contains(tree, path) and path != project:
                definitions = inspect_repository_import(tree, path)
            elif (contains(self.writable(stage, "packages"), path)
                  or accepted_restore):
                definitions = inspect_repository_import(tree, path, external=True)
                for task in definitions["tasks"]:
                    assembly = bind_external_task_assembly(
                        task["assemblyFile"], properties_out,
                        self.writable(stage, "packages"))
                    task["resolvedAssembly"] = assembly
                    inputs.append({
                        "kind": "UsingTask",
                        "path": assembly["path"],
                        "sha256": assembly["sha256"],
                    })
            else:
                definitions = {"targets": [], "tasks": []}
            import_rows.append({
                "path": str(path), "sha256": sha256_file(path),
                "definitions": definitions,
            })
        plan = {
            "project": str(relative), "isolated": isolated,
            "properties": properties, "effectiveProperties": properties_out,
            "references": sorted(references), "imports": import_rows,
            "nonCompilingReferences": sorted(
                non_compiling_references, key=lambda row: row["path"]),
            "inputs": sorted(inputs, key=lambda row: (row["kind"], row["path"])),
            "evaluationCommand": get_command, "preprocessCommand": preprocess,
            "hint": graph_hint,
        }
        plan["identity"] = sha256_bytes(
            json.dumps(plan, sort_keys=True, separators=(",", ":")).encode())
        return plan

    def graph(
        self, stage: str, tree: Path, roots: list[str],
        extra_properties: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        pending = list(roots)
        ordinary: dict[str, dict[str, Any]] = {}
        isolated: dict[str, dict[str, Any]] = {}
        while pending:
            relative = Path(pending.pop())
            key = relative.as_posix()
            if key in ordinary:
                continue
            project = real(tree / relative)
            if not contains(tree, project) or not project.is_file():
                raise CertificationError(f"project is outside the stage tree: {relative}")
            ordinary[key] = self.evaluate_one(
                stage, tree, project, False, extra_properties)
            isolated[key] = self.evaluate_one(
                stage, tree, project, True, extra_properties)
            left = dict(ordinary[key])
            right = dict(isolated[key])
            left.pop("identity", None)
            right.pop("identity", None)
            left["isolated"] = right["isolated"] = False
            left["properties"] = dict(left["properties"])
            right["properties"] = dict(right["properties"])
            left["properties"].pop("BuildProjectReferences", None)
            right["properties"].pop("BuildProjectReferences", None)
            left["effectiveProperties"] = dict(left["effectiveProperties"])
            right["effectiveProperties"] = dict(right["effectiveProperties"])
            left["effectiveProperties"].pop("BuildProjectReferences", None)
            right["effectiveProperties"].pop("BuildProjectReferences", None)
            left.pop("evaluationCommand", None)
            right.pop("evaluationCommand", None)
            left.pop("preprocessCommand", None)
            right.pop("preprocessCommand", None)
            left.pop("hint", None)
            right.pop("hint", None)
            if left != right:
                raise CertificationError(
                    f"ordinary and isolated graph identities differ for {relative}: "
                    + first_difference(left, right))
            pending.extend(ordinary[key]["references"])
        package = self.stage_packages.get(stage)
        if package is None:
            raise CertificationError(f"no accepted SDK package is bound to {stage}")
        restore_roots = {}
        for name, node in ordinary.items():
            assets = node["effectiveProperties"].get("ProjectAssetsFile")
            expected = real(Path(node["properties"]["MSBuildProjectExtensionsPath"]))
            if not assets or real(Path(assets)).parent != expected:
                raise CertificationError(
                    f"{name} selected a restore output outside its controller-owned root")
            restore_roots[name] = expected
        reject_root_collisions({
            f"restore outputs for {name}": root
            for name, root in restore_roots.items()
        })
        version = package_version(package)
        # The copied toolchain contains exactly the pinned SDK directory, so no
        # process (with an inherited environment) is needed to ask for it.
        resolved_sdk = (
            self.stage_dotnet(stage) / "sdk" / TRUSTED_DOTNET_SDK_VERSION / "Sdks" / SDK_ID)
        if not resolved_sdk.is_dir():
            raise CertificationError(
                f"the pinned SDK {TRUSTED_DOTNET_SDK_VERSION} is not in the {stage} toolchain")
        payload_identity = verify_resolved_sdk_payload(package, resolved_sdk)
        expected_compiler = real(resolved_sdk / "tools/compiler/gsc.dll")
        expected_task = real(resolved_sdk / "tools/task/Gsharp.NET.Sdk.dll")
        for name, node in ordinary.items():
            properties = node["effectiveProperties"]
            compiler = properties.get("GsharpCompilerFullPath")
            task = properties.get("GsharpToolFullPath")
            if Path(name).suffix.casefold() == ".gsproj" or compiler or task:
                if not compiler or real(Path(compiler)) != expected_compiler:
                    raise CertificationError(
                        f"{name} selected unexpected compiler {compiler!r}")
                if not task or real(Path(task)) != expected_task:
                    raise CertificationError(f"{name} selected unexpected build task {task!r}")
        value = {
            "ordinary": ordinary, "isolated": isolated,
            "toolchain": {
                "package": str(package),
                "packageSha256": sha256_file(package),
                "payloadIdentity": payload_identity,
                "resolved": str(resolved_sdk),
                "compilerSha256": sha256_file(expected_compiler),
                "taskSha256": sha256_file(expected_task),
                "dotnetManifestSha256": sha256_bytes(json.dumps(
                    [asdict(row) for row in self.toolchain_manifests[stage]],
                    sort_keys=True, separators=(",", ":")).encode()),
            },
        }
        self.validate_output_ownership(stage, value)
        value["identity"] = sha256_bytes(
            json.dumps(value, sort_keys=True, separators=(",", ":")).encode())
        return value

    def revalidate(
        self, stage: str, tree: Path, roots: list[str], frozen: dict[str, Any], boundary: str,
        extra_properties: dict[str, str] | None = None,
    ) -> None:
        self.verify_plan_files(frozen)
        current = self.graph(stage, tree, roots, extra_properties)
        if current["identity"] != frozen["identity"]:
            raise CertificationError(
                f"{stage} graph changed at {boundary}: "
                f"{first_difference(current, frozen)}")
        atomic_json(self.evidence / f"{stage}-{boundary}-graph.json", current)

    @staticmethod
    def verify_plan_files(plan: dict[str, Any]) -> None:
        for node in plan["ordinary"].values():
            for row in [*node["inputs"], *node["imports"]]:
                if row.get("producerProject"):
                    continue
                path = Path(row["path"])
                if not path.is_file() or sha256_file(path) != row["sha256"]:
                    raise CertificationError(f"frozen graph input changed: {path}")

    def accept_restore_outputs(
        self, stage: str, plan: dict[str, Any],
    ) -> dict[str, list[dict[str, Any]]]:
        accepted: dict[str, list[dict[str, Any]]] = {}
        for project, node in plan["ordinary"].items():
            assets = node["effectiveProperties"].get("ProjectAssetsFile")
            if not assets:
                raise CertificationError(f"{project} has no planned restore assets path")
            path = Path(assets)
            if not path.is_file():
                raise CertificationError(f"restore did not produce {path}")
            directory = path.parent
            rows = []
            for output in sorted(directory.rglob("*")):
                if output.is_symlink() or (output.is_file() and output.stat().st_nlink != 1):
                    raise CertificationError(f"unsafe restore output {output}")
                if output.is_file():
                    rows.append({
                        "path": str(output), "size": output.stat().st_size,
                        "sha256": sha256_file(output),
                    })
            if not rows:
                raise CertificationError(f"restore output directory is empty: {directory}")
            accepted[project] = rows
        atomic_json(self.evidence / f"{stage}-restore-outputs.json", accepted)
        self.accepted_restore_outputs[stage] = {
            row["path"]: row["sha256"]
            for rows in accepted.values() for row in rows
        }
        return accepted

    def restore(self, stage: str, tree: Path, roots: list[str], plan: dict[str, Any]) -> None:
        env, runtime_writable = self.environment(stage)
        for root in self.topological_order(plan):
            project = Path(root)
            properties = self.properties(stage, project)
            effective = plan["isolated"][root]["effectiveProperties"]
            for name in ("TargetFramework", "RuntimeIdentifier", "SelfContained"):
                if effective.get(name):
                    properties[name] = effective[name]
            command = [
                str(self.stage_dotnet(stage) / "dotnet"), "restore", root,
                f"-p:Configuration={self.args.config}",
                "-p:NuGetAudit=false",
                *[msbuild_property_arg(name, value)
                  for name, value in sorted(properties.items())],
                "--configfile", str(self.write_offline_config(stage)),
                "--disable-build-servers", "--no-dependencies", "--locked-mode",
                "-nodeReuse:false",
            ]
            assets = Path(plan["isolated"][root]["effectiveProperties"]["ProjectAssetsFile"])
            writable = [
                *runtime_writable,
                Path(properties["BaseIntermediateOutputPath"]),
            ]
            self.command(
                stage, "restore", tree, command, plan["identity"], writable, env,
                outputs=[assets], output_roots=[assets.parent], read_only=[
                    self.writable(stage, "packages"),
                    self.writable(stage, "out"),
                ])

    def build(
        self, stage: str, tree: Path, roots: list[str], plan: dict[str, Any],
    ) -> dict[str, Any]:
        env, runtime_writable = self.environment(stage)
        order = self.topological_order(plan)
        for root in order:
            project_plan = self.graph(stage, tree, [root])
            self.verify_plan_files(plan)
            current_logical = self.source_logical_graph(project_plan, tree)
            frozen_logical = self.source_logical_graph(plan, tree)
            boundary = f"before-build-{sha256_bytes(root.encode())[:8]}"
            require_frozen_graph(current_logical, frozen_logical, boundary)
            atomic_json(
                self.evidence / f"{stage}-{boundary}-graph.json", project_plan)
            properties = self.properties(stage, Path(root))
            effective = project_plan["isolated"][root]["effectiveProperties"]
            for name in ("TargetFramework", "RuntimeIdentifier", "SelfContained"):
                if effective.get(name):
                    properties[name] = effective[name]
            command = [
                str(self.stage_dotnet(stage) / "dotnet"), "build", root, "--configuration", self.args.config,
                "--no-restore", "--no-dependencies", "--disable-build-servers",
                *[msbuild_property_arg(name, value)
                  for name, value in sorted(properties.items())],
                "-nodeReuse:false",
            ]
            node = project_plan["isolated"][root]["effectiveProperties"]
            outputs = [self.planned_target(node)]
            if node.get("TargetRefPath"):
                outputs.append(Path(node["TargetRefPath"]))
            writable = [
                *runtime_writable,
                Path(properties["BaseIntermediateOutputPath"]),
                outputs[0].parent,
            ]
            output_root = outputs[0].parent
            if output_root.exists() and output_inventory([output_root]):
                raise CertificationError(
                    f"build output root is not empty before execution: {output_root}")
            pdb_root = self.pdb_directory(stage, root)
            if output_inventory([pdb_root]):
                raise CertificationError(
                    f"PDB root is not empty before execution: {pdb_root}")
            producer_evidence = []
            accepted_inputs = self.accepted_build_outputs.get(stage, {})
            for row in project_plan["isolated"][root]["inputs"]:
                if not row.get("producerProject"):
                    continue
                accepted_input = accepted_inputs.get(row["path"])
                if accepted_input is None:
                    raise CertificationError(
                        f"producer input has no accepted evidence: {row['path']}")
                producer_evidence.append({
                    "path": row["path"],
                    "project": row["producerProject"],
                    "sha256": accepted_input["sha256"],
                    "receipt": accepted_input["receipt"],
                    "receiptSha256": sha256_file(Path(accepted_input["receipt"])),
                })
            producer_evidence.sort(key=lambda row: (row["project"], row["path"]))
            command_identity = sha256_bytes(json.dumps({
                "planIdentity": project_plan["identity"],
                "producerEvidence": producer_evidence,
            }, sort_keys=True, separators=(",", ":")).encode())
            atomic_json(
                self.evidence
                / f"{stage}-build-{sha256_bytes(root.encode())[:8]}-producers.json",
                producer_evidence)
            receipt = self.command(
                stage, "build", tree, command, command_identity, writable, env,
                outputs=outputs, output_roots=[output_root, pdb_root], read_only=[
                    self.writable(stage, "packages"),
                    self.writable(stage, "out"),
                ])
            document = json.loads(Path(receipt.receipt).read_text(encoding="utf-8"))
            accepted = self.accepted_build_outputs.setdefault(stage, {})
            self.accepted_output_roots.setdefault(stage, set()).update(
                {output_root, pdb_root})
            for output in document["outputs"]:
                accepted[output["path"]] = {
                    "sha256": output["sha256"],
                    "receipt": receipt.receipt,
                    "project": root,
                }
            self.verify_output_closure(stage)
            self.revalidate(
                stage, tree, [root], project_plan,
                f"after-build-{sha256_bytes(root.encode())[:8]}")
        return self.graph(stage, tree, roots)

    @staticmethod
    def topological_order(plan: dict[str, Any]) -> list[str]:
        nodes = plan["isolated"]
        order: list[str] = []
        visiting: set[str] = set()
        visited: set[str] = set()

        def visit(node: str) -> None:
            if node in visited:
                return
            if node in visiting:
                raise CertificationError(f"project graph has a cycle at {node}")
            visiting.add(node)
            for dependency in nodes[node]["references"]:
                if dependency not in nodes:
                    raise CertificationError(f"project graph omits dependency {dependency}")
                visit(dependency)
            visiting.remove(node)
            visited.add(node)
            order.append(node)

        for node in nodes:
            visit(node)
        return order

    @staticmethod
    def planned_target(properties: dict[str, Any]) -> Path:
        out_dir = properties.get("OutDir")
        target_name = properties.get("TargetName")
        target_ext = properties.get("TargetExt")
        target_file = f"{target_name}{target_ext}" if target_name and target_ext else None
        if not out_dir or not target_file or Path(target_file).name != target_file:
            raise CertificationError("frozen plan has no unambiguous output owner")
        return Path(out_dir) / target_file

    def validate_output_ownership(self, stage: str, plan: dict[str, Any]) -> None:
        output_root = self.writable(stage, "out")
        owners: list[tuple[str, Path, Path]] = []
        for project, node in plan["isolated"].items():
            target = real(self.planned_target(node["effectiveProperties"]))
            directory = target.parent
            if not contains(output_root, target):
                raise CertificationError(
                    f"{project} output is outside its controller-owned root: {target}")
            for other_project, other_directory, other_target in owners:
                if (target == other_target or directory == other_directory
                        or contains(directory, other_directory)
                        or contains(other_directory, directory)):
                    raise CertificationError(
                        "projects do not have disjoint output ownership: "
                        f"{project} / {other_project}")
            owners.append((project, directory, target))

    def project_target(self, plan: dict[str, Any], project: str) -> Path:
        try:
            properties = plan["isolated"][project]["effectiveProperties"]
        except KeyError as error:
            raise CertificationError(f"frozen plan has no output owner for {project}") from error
        path = self.planned_target(properties)
        if not path.is_file():
            raise CertificationError(f"accepted project output is missing: {path}")
        return path

    def accepted_output_hash(self, stage: str, path: Path) -> str:
        actual = sha256_file(path) if path.is_file() else None
        expected = self.accepted_build_outputs.get(stage, {}).get(str(path))
        if expected is None or actual != expected["sha256"]:
            raise CertificationError(f"not an accepted {stage} build output: {path}")
        return actual

    def verify_output_closure(self, stage: str) -> None:
        roots = sorted(self.accepted_output_roots.get(stage, set()))
        accepted = self.accepted_build_outputs.get(stage, {})
        expected = {
            path: details["sha256"] for path, details in accepted.items()
            if any(contains(root, Path(path)) for root in roots)
        }
        verify_output_inventory(roots, expected)

    def publish_project(
        self, project: str, plan: dict[str, Any], destination: Path,
    ) -> None:
        stage = "stage-1"
        env, runtime_writable = self.environment(stage)
        destination.mkdir(parents=True, exist_ok=True)
        properties = self.properties(stage, Path(project))
        properties.update({
            "PublishDir": str(destination) + os.sep,
            "SelfContained": "false",
            "UseAppHost": "true",
            "PublishReadyToRun": "false",
            "PublishSingleFile": "false",
        })
        base_properties = self.properties(stage, Path(project))
        publish_properties = {
            key: value for key, value in properties.items()
            if key not in base_properties
        }
        publish_plan = self.graph(
            stage, self.stage1, [project], publish_properties)
        token = sha256_bytes(project.encode())[:8]
        atomic_json(
            self.evidence / f"stage-1-publish-{token}-plan.json", publish_plan)
        self.revalidate(
            stage, self.stage1, [project], publish_plan,
            f"before-publish-{token}", publish_properties)
        self.verify_output_closure(stage)
        command = [
            str(self.stage_dotnet(stage) / "dotnet"), "publish", project,
            "--configuration", self.args.config, "--no-restore", "--no-build",
            "--disable-build-servers",
            *[msbuild_property_arg(name, value)
              for name, value in sorted(properties.items())],
            "-nodeReuse:false",
        ]
        writable = [
            *runtime_writable,
            Path(properties["BaseIntermediateOutputPath"]),
            destination,
        ]
        receipt = self.command(
            stage, "publish-" + Path(project).stem,
            self.stage1, command, publish_plan["identity"], writable, env,
            output_roots=[destination],
            read_only=[
                self.writable(stage, "packages"),
                self.writable(stage, "out"),
            ])
        published = []
        for path in sorted(destination.rglob("*")):
            if path.is_symlink():
                raise CertificationError(f"published payload is aliased: {path}")
            if path.is_file():
                info = owned_file(path, "published payload")
                published.append({
                    "path": str(path), "size": info.st_size,
                    "sha256": sha256_file(path),
                })
        if not published:
            raise CertificationError(f"publish produced no files for {project}")
        target = self.project_target(plan, project)
        verify_published_primary(
            destination, target, self.accepted_output_hash(stage, target))
        packages_root = self.writable(stage, "packages")
        verify_published_payload(
            destination, target,
            {row["sha256"] for row in self.accepted_build_outputs.get(stage, {}).values()},
            {sha256_file(path) for path in packages_root.rglob("*") if path.is_file()})
        self.verify_output_closure(stage)
        atomic_json(
            self.evidence / f"stage-1-publish-{token}-outputs.json",
            {"receipt": receipt.receipt, "files": published})
        self.revalidate(
            stage, self.stage1, [project], publish_plan,
            f"after-publish-{token}", publish_properties)

    def pack_stage1(self, plan: dict[str, Any]) -> Path:
        stage = "stage-1"
        published = self.writable("stage-1", "published")
        compiler = published / "compiler"
        self.publish_project("src/Compiler/Compiler.gsproj", plan, compiler)
        formatter = published / "formatter"
        self.publish_project(
            "src/Formatting/Gsfmt.Cli/Gsfmt.Cli.gsproj", plan, formatter)
        gsgen = published / "gsgen"
        self.publish_project("tools/gsgen/Gsgen.Cli/Gsgen.Cli.gsproj", plan, gsgen)
        extensions = published / "extensions"
        self.publish_project(
            "src/Sdk/Gsharp.Extensions/Gsharp.Extensions.csproj", plan, extensions)

        bootstrap_version = package_version(self.bootstrap)
        version = self.args.stage1_version or packer.default_stage1_version(bootstrap_version)
        produced = self.writable(stage, "accepted") / f"{SDK_ID}.{version}.nupkg"
        produced.parent.mkdir(parents=True, exist_ok=True)
        replacements: dict[str, bytes] = {}

        def add_directory(prefix: str, directory: Path) -> None:
            for path in sorted(directory.rglob("*")):
                if path.is_symlink():
                    raise CertificationError(f"package payload is aliased: {path}")
                if path.is_file():
                    owned_file(path, "package payload")
                    replacements[prefix + path.relative_to(directory).as_posix()] = path.read_bytes()

        add_directory("tools/compiler/", compiler)
        add_directory("tools/formatter/", formatter)
        add_directory("tools/gsgen/", gsgen)
        add_directory("tools/extensions/", extensions)
        sdk_target = self.project_target(
            plan, "src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj")
        self.accepted_output_hash(stage, sdk_target)
        for path in sdk_target.parent.glob(sdk_target.stem + ".*"):
            if path.is_file():
                owned_file(path, "package payload")
                replacements["tools/task/" + path.name] = path.read_bytes()
        for project, prefix in (
            ("src/Sdk/Gsharp.HotReload.Runtime/Gsharp.HotReload.Runtime.gsproj", "tools/hotreload/"),
            ("src/Sdk/Gsharp.Runtime.Channels/Gsharp.Runtime.Channels.gsproj", "tools/channels/"),
            ("src/Sdk/Gsharp.Runtime.Values/Gsharp.Runtime.Values.gsproj", "tools/values/"),
        ):
            if project not in plan["isolated"]:
                continue
            target = self.project_target(plan, project)
            self.accepted_output_hash(stage, target)
            for path in target.parent.glob(target.stem + ".*"):
                if path.is_file():
                    owned_file(path, "package payload")
                    replacements[prefix + path.name] = path.read_bytes()
        static = {
            "Sdk/Sdk.props": "src/Sdk/Gsharp.NET.Sdk/Sdk/Sdk.props",
            "Sdk/Sdk.targets": "src/Sdk/Gsharp.NET.Sdk/Sdk/Sdk.targets",
            "build/Gsharp.NET.Sdk.props": "src/Sdk/Gsharp.NET.Sdk/build/Gsharp.NET.Sdk.props",
            "build/Gsharp.NET.Current.Sdk.targets":
                "src/Sdk/Gsharp.NET.Sdk/build/Gsharp.NET.Current.Sdk.targets",
            "build/Gsharp.NET.Core.Sdk.targets":
                "src/Sdk/Gsharp.NET.Sdk/build/Gsharp.NET.Core.Sdk.targets",
            "build/Gsharp.NET.SourceLink.targets":
                "src/Sdk/Gsharp.NET.Sdk/build/Gsharp.NET.SourceLink.targets",
            "build/Gsharp.File.xaml": "src/Sdk/Gsharp.NET.Sdk/build/Gsharp.File.xaml",
            "build/Gsharp.CollectedPackageReference.xaml":
                "src/Sdk/Gsharp.NET.Sdk/build/Gsharp.CollectedPackageReference.xaml",
            "build/Gsharp.ProjectItemsSchema.xaml":
                "src/Sdk/Gsharp.NET.Sdk/build/Gsharp.ProjectItemsSchema.xaml",
        }
        for package_path, source_path in static.items():
            replacements[package_path] = (self.stage1 / source_path).read_bytes()
        replaced_prefixes = (
            "tools/compiler/", "tools/task/",
            "tools/hotreload/", "tools/channels/", "tools/values/",
            "tools/formatter/", "tools/gsgen/", "tools/extensions/",
            "Sdk/", "build/",
        )
        temporary = produced.with_suffix(".new")
        with archive_read_errors(self.bootstrap), zipfile.ZipFile(
                self.bootstrap) as source, zipfile.ZipFile(
                temporary, "w", zipfile.ZIP_DEFLATED) as sink:
            for relative, info, directory in validated_archive_members(source):
                normalized = relative.as_posix()
                if normalized == ".signature.p7s" or normalized in replacements:
                    continue
                if normalized.startswith(replaced_prefixes):
                    continue
                data = source.read(info)
                if normalized.endswith(".nuspec"):
                    text, count = re.subn(
                        r"<(version)>[^<]*</version>",
                        f"<version>{version}</version>",
                        data.decode("utf-8"), count=1)
                    if count != 1:
                        raise CertificationError("bootstrap package nuspec has no version")
                    data = text.encode()
                sink.writestr(info, data)
            for name, data in sorted(replacements.items()):
                sink.writestr(name, data)
        os.replace(temporary, produced)
        try:
            with archive_read_errors(produced):
                packer.verify(produced, self.bootstrap)
        except packer.SelfHostError as error:
            raise CertificationError(str(error)) from error
        return produced

    def compare_outputs(self) -> list[dict[str, Any]]:
        rows = []
        for name in self.report["assemblies"]:
            left = self.writable("stage-1", "out") / name
            right = self.writable("stage-2", "out") / name
            for stage, path in (("stage-1", left), ("stage-2", right)):
                expected = self.accepted_build_outputs.get(stage, {}).get(str(path))
                if (expected is None or not path.is_file()
                        or sha256_file(path) != expected["sha256"]):
                    raise CertificationError(
                        f"selected PE is not an accepted build output: {path}")
            first, second, equal = compare_pe(left, right)
            rows.append({
                "assembly": name,
                "stage1": asdict(first), "stage2": asdict(second),
                "normalizedEqual": equal,
                "rawEqual": first.raw_sha256 == second.raw_sha256,
            })
        if not rows or not all(row["normalizedEqual"] for row in rows):
            raise CertificationError("stage-1 and stage-2 PE outputs are not equivalent")
        return rows

    def source_logical_graph(self, plan: dict[str, Any], tree: Path) -> dict[str, Any]:
        if tree == self.stage1:
            stage = "stage-1"
        elif tree == self.stage2:
            stage = "stage-2"
        else:
            raise CertificationError(f"source-logical graph uses an unknown stage tree: {tree}")
        logical: dict[str, Any] = {}
        path_roots = (
            (str(tree), "$TREE"),
            (str(self.writable(stage, "packages")), "$PACKAGES"),
            (str(self.stage_toolchain(stage)), "$TOOLCHAIN"),
            (str(self.mutable / stage), "$STAGE"),
        )

        def logical_value(value: Any) -> Any:
            if isinstance(value, dict):
                return {
                    key: logical_value(item)
                    for key, item in value.items()
                }
            if isinstance(value, list):
                return [logical_value(item) for item in value]
            if not isinstance(value, str):
                return value
            for root, token in path_roots:
                value = value.replace(root, token)
                value = value.replace(root.lstrip(os.sep), token)
            return value

        for name, node in plan["isolated"].items():
            effective = {
                key: logical_value(value)
                for key, value in node["effectiveProperties"].items()
                if key.casefold() not in {
                    "buildprojectreferences", "baseoutputpath",
                    "baseintermediateoutputpath", "msbuildprojectextensionspath",
                    "restorepackagespath", "gsharpcompilerfullpath",
                    "gsharptoolfullpath", "projectassetsfile",
                    "msbuildallprojects", "msbuildprojectfullpath",
                    "msbuildtoolspath",
                }
            }
            logical_inputs = []
            for row in node["inputs"]:
                if row["kind"] == "ProjectReference":
                    continue
                if row.get("producerProject"):
                    logical_inputs.append({
                        "kind": row["kind"],
                        "path": row["logicalPath"],
                        "producerProject": row["producerProject"],
                        "metadata": logical_value(row.get("metadata", {})),
                    })
                elif contains(tree, Path(row["path"])):
                    logical_inputs.append({
                        "kind": row["kind"],
                        "path": Path(row["path"]).relative_to(tree).as_posix(),
                        "sha256": row["sha256"],
                        "metadata": logical_value(row.get("metadata", {})),
                    })
                else:
                    logical_inputs.append({
                        "kind": row["kind"],
                        "path": accepted_logical_path(Path(row["path"]), [
                            ("packages", self.writable(stage, "packages")),
                            ("toolchain", self.stage_toolchain(stage)),
                            ("stage", self.mutable / stage),
                        ]),
                        "metadata": logical_value(row.get("metadata", {})),
                    })
            logical[name] = {
                "project": name,
                "properties": {
                    key: value for key, value in node["properties"].items()
                    if key.casefold() not in {
                        "buildprojectreferences", "baseoutputpath",
                        "baseintermediateoutputpath", "msbuildprojectextensionspath",
                        "restorepackagespath", "restoreconfigfile", "restoresources",
                        "documentationfile", "errorlog",
                    }
                },
                "effectiveProperties": effective,
                "references": node["references"],
                "nonCompilingReferences": node["nonCompilingReferences"],
                "imports": sorted((
                    {
                        "path": Path(row["path"]).relative_to(tree).as_posix(),
                        "sha256": row["sha256"],
                        "definitions": row["definitions"],
                    }
                    for row in node["imports"]
                    if contains(tree, Path(row["path"]))
                ), key=lambda row: row["path"]),
                "inputs": sorted(
                    logical_inputs, key=lambda row: (row["kind"], row["path"])),
            }
        return logical

    def ensure_test_supervisor(self) -> Path:
        return self.build_trusted_helper(
            "stage-2", "TestSupervisorLogger.gsproj",
            "Adr0198.TestLogger.dll", "test-supervisor")

    def run_tests(
        self, tree: Path, plan: dict[str, Any], roots: list[str],
    ) -> list[dict[str, Any]]:
        if not self.args.test:
            return []
        logger = self.ensure_test_supervisor()
        rows = []
        for index, specification in enumerate(self.args.test):
            project, separator, test_filter = specification.partition("::")
            if project not in plan["isolated"]:
                raise CertificationError(
                    f"test project is not in the frozen closure: {project}")
            scratch = self.writable("stage-2", f"test-{index}")
            test_plan = self.graph("stage-2", tree, [project])
            atomic_json(self.evidence / f"stage-2-test-{index}-plan.json", test_plan)
            self.revalidate(
                "stage-2", tree, [project], test_plan, f"before-test-{index}")
            env, runtime_writable = self.environment("stage-2")
            # Source-tree tests find their inputs through this variable; point it
            # at the immutable stage tree instead of letting them search upward
            # from the controller-owned output directory.
            env["CS2GS_TEST_SOURCE_ROOT"] = str(tree)
            for item in getattr(self.args, "test_env", []):
                name, _, value = item.partition("=")
                env[name] = value
            test_target = self.project_target(test_plan, project)
            validate_vstest_extensions(
                self.writable("stage-2", "out"),
                set(self.args.test_adapter_sha256),
                self.writable("stage-2", "packages"))
            validate_certified_runtime_closure(
                test_target, self.writable("stage-2", "out"),
                self.report["assemblies"])
            # Tests write scratch files next to their own assembly, so they run
            # from a disposable copy of the accepted output closure. The copy is
            # verified against the accepted hashes first; the certified outputs
            # themselves stay read-only and are re-verified after the run.
            out_root = self.writable("stage-2", "out")
            workspace = self.mutable / "stage-2" / f"test-{index}-run"
            if workspace.exists():
                raise CertificationError(f"test workspace already exists: {workspace}")
            self.verify_output_closure("stage-2")
            shutil.copytree(out_root, workspace, symlinks=False)
            accepted_outputs = self.accepted_build_outputs.get("stage-2", {})
            verify_output_inventory([workspace], {
                str(workspace / Path(path).relative_to(out_root)): details["sha256"]
                for path, details in accepted_outputs.items()
                if contains(out_root, Path(path))
            })
            run_target = workspace / test_target.relative_to(out_root)
            command = [
                str(self.stage_dotnet("stage-2") / "dotnet"), "vstest",
                str(run_target),
                "--Logger:ADR0198",
                f"--TestAdapterPath:{logger.parent}",
                f"--ResultsDirectory:{scratch}",
            ]
            if separator:
                command.append(f"--TestCaseFilter:{test_filter}")
            test_target_hash = self.accepted_output_hash("stage-2", test_target)
            self.verify_output_closure("stage-2")
            before = {
                name: sha256_file(self.writable("stage-2", "out") / name)
                for name in self.report["assemblies"]
            }
            closure = {
                workspace / Path(path).relative_to(out_root): details["sha256"]
                for path, details in accepted_outputs.items()
                if contains(out_root, Path(path))
            }
            receipt = self.command(
                "stage-2", "test", tree, command, test_plan["identity"],
                [*runtime_writable, scratch, workspace], env, capture_test_events=True,
                read_only=[
                    self.writable("stage-2", "packages"),
                    self.writable("stage-2", "out"),
                ],
                # Every accepted file in the copy is bind-mounted read-only over
                # the writable workspace, so a test can add scratch files next to
                # its assembly but cannot replace or remove a certified binary.
                protected_files=sorted(closure))
            for copied, expected in closure.items():
                if not copied.is_file() or sha256_file(copied) != expected:
                    raise CertificationError(
                        f"test execution changed the copied runtime closure: {copied}")
            after = {
                name: sha256_file(self.writable("stage-2", "out") / name)
                for name in self.report["assemblies"]
            }
            if before != after:
                raise CertificationError("test execution changed a certified output")
            if self.accepted_output_hash("stage-2", test_target) != test_target_hash:
                raise CertificationError("test execution changed its accepted test assembly")
            self.verify_output_closure("stage-2")
            if receipt.events is None:
                raise CertificationError("test command produced no supervisor events")
            try:
                if receipt.event_key is None:
                    raise CertificationError("test command has no event authentication key")
                events = authenticated_events(
                    Path(receipt.events).read_bytes(), receipt.event_key)
            except (OSError, CertificationError) as error:
                raise CertificationError(f"invalid test supervisor evidence: {error}") from error
            total = positive_test_count(events, run_target)
            for item in getattr(self.args, "min_tests", []):
                floor_project, _, floor = item.rpartition("=")
                if floor_project == project and total < int(floor):
                    raise CertificationError(
                        f"{project} executed {total} tests, below the expected floor {floor}")
            failed = 0
            self.revalidate(
                "stage-2", tree, [project], test_plan, f"after-test-{index}")
            rows.append({
                "project": project, "filter": test_filter, "executed": total,
                "failed": failed, "outcome": "Completed",
                "assemblySha256": before, "receipt": receipt.receipt,
                "testAssembly": {
                    "path": str(test_target), "sha256": test_target_hash,
                },
                "eventSha256": sha256_file(Path(receipt.events)),
                "loggerSha256": sha256_file(logger),
            })
        return rows

    def verify_receipts(self) -> None:
        hashes = {str(path): expected for path, expected in self.receipts}
        verify_receipt_set(
            self.run_id, [path for path, _ in self.receipts],
            hashes, self.receipt_expectations)

    def certify(self) -> int:
        try:
            self.preflight()
            if self.is_migrated_tree:
                manifest, git_identity = freeze_migrated_tree(self.caller, self.source)
            else:
                manifest, git_identity = freeze_source(self.caller, self.source)
            self.report["source"] = {
                "manifestSha256": sha256_bytes(
                    json.dumps([asdict(row) for row in manifest], sort_keys=True).encode()),
                "files": sum(not isinstance(row, DirectoryIdentity) for row in manifest),
                "git": git_identity,
            }
            atomic_json(self.evidence / "source-manifest.json", [asdict(row) for row in manifest])
            clone_snapshot(self.source, self.stage1)
            clone_snapshot(self.source, self.stage2)
            bootstrap_version = package_version(self.bootstrap)
            pin_matches(self.stage1, bootstrap_version)
            reject_secret_restore_configuration(self.stage1)
            if not self.bwrap.is_file():
                raise CertificationError(
                    "bubblewrap is required for the ADR-0198 restricted boundary")
            stage_package(self.stage1, self.bootstrap)
            self.stage_packages["stage-1"] = self.bootstrap
            self.seed_sdk_cache("stage-1", self.bootstrap)
            self.seed_sdk_resolution("stage-1", self.bootstrap)
            test_projects = [
                specification.partition("::")[0]
                for specification in self.args.test
            ]
            roots = list(dict.fromkeys([
                *self.report["projects"],
                *test_projects,
                *(str(path) for path in PACK_DEPENDENCIES if (self.stage1 / path).is_file()),
            ]))
            stage1_restore = self.graph("stage-1", self.stage1, roots)
            self.seed_locked_packages(
                "stage-1", self.stage1, list(stage1_restore["ordinary"]))
            stage1_restore = self.graph("stage-1", self.stage1, roots)
            atomic_json(self.evidence / "stage-1-restore-plan.json", stage1_restore)
            self.revalidate("stage-1", self.stage1, roots, stage1_restore, "before-restore")
            self.restore("stage-1", self.stage1, roots, stage1_restore)
            self.verify_plan_files(stage1_restore)
            self.accept_restore_outputs("stage-1", stage1_restore)
            stage1_build = self.graph("stage-1", self.stage1, roots)
            atomic_json(self.evidence / "stage-1-prebuild-plan.json", stage1_build)
            stage1_build = self.build("stage-1", self.stage1, roots, stage1_build)
            atomic_json(self.evidence / "stage-1-build-plan.json", stage1_build)
            stage1_package = self.pack_stage1(stage1_build)
            self.report["stage1Package"] = {
                "path": str(stage1_package),
                "sha256": sha256_file(stage1_package),
                "payloadSha256": package_payload_hash(stage1_package),
            }

            stage1_version = package_version(stage1_package)
            atomic_pin(self.stage2, stage1_version)
            stage2_package = stage_package(self.stage2, stage1_package)
            self.stage_packages["stage-2"] = stage2_package
            self.seed_sdk_cache("stage-2", stage2_package)
            self.seed_sdk_resolution("stage-2", stage2_package)
            reject_secret_restore_configuration(self.stage2)
            stage2_restore = self.graph("stage-2", self.stage2, roots)
            self.seed_locked_packages(
                "stage-2", self.stage2, list(stage2_restore["ordinary"]))
            stage2_restore = self.graph("stage-2", self.stage2, roots)
            atomic_json(self.evidence / "stage-2-restore-plan.json", stage2_restore)
            self.revalidate("stage-2", self.stage2, roots, stage2_restore, "before-restore")
            self.restore("stage-2", self.stage2, roots, stage2_restore)
            self.verify_plan_files(stage2_restore)
            self.accept_restore_outputs("stage-2", stage2_restore)
            stage2_build = self.graph("stage-2", self.stage2, roots)
            atomic_json(self.evidence / "stage-2-prebuild-plan.json", stage2_build)
            stage2_build = self.build("stage-2", self.stage2, roots, stage2_build)
            atomic_json(self.evidence / "stage-2-build-plan.json", stage2_build)
            if (self.source_logical_graph(stage1_build, self.stage1)
                    != self.source_logical_graph(stage2_build, self.stage2)):
                raise CertificationError(
                    "stage-1 and stage-2 source-logical closures differ")

            verify_manifest(self.source, manifest)
            self.verify_receipts()
            self.report["comparison"] = self.compare_outputs()
            self.report["tests"] = self.run_tests(
                self.stage2, stage2_build, roots)
            self.revalidate("stage-1", self.stage1, roots, stage1_build, "final")
            self.revalidate("stage-2", self.stage2, roots, stage2_build, "final")
            self.verify_receipts()
            # Final trust-boundary check, immediately before the verdict: the
            # frozen snapshot and the caller worktree must both be unchanged.
            verify_manifest(self.source, manifest)
            if self.is_migrated_tree:
                verify_migrated_caller_unchanged(self.caller, git_identity)
            else:
                verify_caller_unchanged(self.caller, git_identity)
            self.report["certified"] = True
            atomic_json(self.reports / "stage2-report.json", self.report)
            print(f"self-host stage 2: CERTIFIED ({self.reports / 'stage2-report.json'})")
            return 0
        except (CertificationError, OSError, PeError, *ARCHIVE_READ_ERRORS) as error:
            self.report["certified"] = False
            self.report["error"] = str(error)
            if self.reports.is_dir():
                try:
                    atomic_json(self.reports / "stage2-report.json", self.report)
                except (CertificationError, OSError):
                    pass
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--tree", type=Path)
    parser.add_argument(
        "--migrated-tree", type=Path, dest="migrated_tree",
        help="pre-migrated source directory frozen by manifest hash")
    parser.add_argument("--bootstrap", type=Path)
    parser.add_argument("--work", type=Path)
    parser.add_argument("--project", action="append")
    parser.add_argument("--assembly", action="append")
    parser.add_argument("--test", action="append", default=[])
    parser.add_argument(
        "--test-adapter-sha256", action="append", default=[], metavar="SHA256")
    parser.add_argument(
        "--dotnet-archive", type=Path,
        help="pinned .NET SDK archive extracted into a controller-owned root")
    parser.add_argument(
        "--dotnet-extra-archive", action="append", type=Path, default=[],
        help="supplementary .NET archive overlaid into shared/ and packs/ (e.g. net10.0 runtime/targeting packs)")
    parser.add_argument(
        "--fetch-dotnet-archive", action="store_true",
        help="acquire and verify the pinned .NET SDK archive and declared supplementary archives from build/selfhost/dotnet-sdk-manifest.json")
    parser.add_argument(
        "--dotnet-rid",
        help="target RID for build/selfhost/dotnet-sdk-manifest.json (defaults to host RID)")
    parser.add_argument(
        "--dotnet-archive-cache", type=Path,
        help="optional cache directory used with --fetch-dotnet-archive to reuse verified archives offline")
    parser.add_argument(
        "--dotnet-archive-sha256", action="append", default=[], metavar="SHA256",
        help="approved SHA-256 hash for --dotnet-archive")
    parser.add_argument(
        "--dotnet-archive-sha512", action="append", default=[], metavar="SHA512",
        help="approved SHA-512 hash for --dotnet-archive")
    parser.add_argument(
        "--dotnet-extra-archive-sha256", action="append", default=[], metavar="SHA256",
        help="approved SHA-256 hash for --dotnet-extra-archive in explicit-hash mode")
    parser.add_argument(
        "--dotnet-extra-archive-sha512", action="append", default=[], metavar="SHA512",
        help="approved SHA-512 hash for --dotnet-extra-archive in explicit-hash mode")
    parser.add_argument(
        "--dotnet-host-sha256", action="append", default=[], metavar="SHA256",
        help="additional approved SHA-256 hash for a user-installed dotnet host")
    parser.add_argument(
        "--dotnet-root-manifest-sha256", action="append", default=[], metavar="SHA256",
        help="additional approved layout-manifest SHA-256 hash for a dotnet installation")
    parser.add_argument(
        "--allow-system-dotnet-manifest", action="store_true",
        help="accept a root-owned system dotnet installation when its trusted components are root-owned and symlink-free")
    parser.add_argument(
        "--min-tests", action="append", default=[], metavar="PROJECT=N",
        help="minimum executed tests for a selected test project")
    parser.add_argument(
        "--test-env", action="append", default=[], metavar="NAME=VALUE",
        help="allowlisted test-host environment, recorded in the report")
    parser.add_argument("--config", default="Release")
    parser.add_argument("--stage1-version")
    parser.add_argument(
        "--package-cache", type=Path,
        default=Path.home() / ".nuget" / "packages",
        help="read-only source cache copied into each controller-owned stage cache")
    parser.add_argument("--command-timeout", type=int, default=900)
    parser.add_argument(
        "--compare-pe", nargs=2, metavar=("STAGE1", "STAGE2"), type=Path,
        help="run the controller's exact ADR-0198 PE comparison only")
    parser.add_argument(
        "--freeze-source", nargs=2, metavar=("TREE", "SNAPSHOT"), type=Path,
        help="materialize one immutable source snapshot from Git")
    parser.add_argument(
        "--freeze-migrated-tree", nargs=2, metavar=("TREE", "SNAPSHOT"), type=Path,
        help="freeze a pre-migrated directory into a new, disjoint snapshot")
    parser.add_argument(
        "--acquire-dotnet-archive", type=Path, metavar="DESTINATION",
        help="download or verify offline the pinned .NET SDK archive from build/selfhost/dotnet-sdk-manifest.json")
    parser.add_argument(
        "--acquire-dotnet-extra-archive", nargs=2, metavar=("LABEL", "DESTINATION"),
        help="download or verify offline a declared supplementary .NET archive (e.g. net10.0) from build/selfhost/dotnet-sdk-manifest.json")
    parser.add_argument(
        "--verify-dotnet-archive", nargs=3,
        metavar=("ARCHIVE", "EXPECTED_HASH", "DESTINATION"),
        help="verify and extract one pinned .NET SDK archive (SHA-256, SHA-512, or 'manifest')")
    parser.add_argument(
        "--validate-project", nargs=2, metavar=("TREE", "PROJECT"), type=Path,
        help="run the controller's fail-closed project XML validation only")
    parser.add_argument(
        "--validate-import", nargs=2, metavar=("TREE", "IMPORT"), type=Path,
        help="run the controller's external import inventory only")
    parser.add_argument(
        "--verify-receipts", nargs="+", metavar="VALUE",
        help="verify a controller receipt set")
    parser.add_argument(
        "--probe-toolchain", action="store_true",
        help="print the trusted dotnet installation the controller would use, or why none qualifies")
    parser.add_argument(
        "--sandbox-probe", nargs="+", type=Path,
        metavar="PATH",
        help="prove caller, controller, environment, and network isolation")
    parser.add_argument(
        "--verify-events", nargs=2, metavar=("KEY_HEX", "EVENTS"),
        help="verify authenticated supervisor event evidence")
    parser.add_argument(
        "--verify-test-events", nargs=3,
        metavar=("KEY_HEX", "EVENTS", "TEST_ASSEMBLY"),
        help="verify positive supervisor evidence for one bound test assembly")
    parser.add_argument(
        "--validate-input-root", nargs=2, metavar=("TRUSTED_ROOT", "INPUT"),
        type=Path, help="validate one resolved compilation input boundary")
    parser.add_argument(
        "--validate-test-adapter", nargs="+", metavar="VALUE",
        help="validate one test adapter against exact allowed hashes")
    parser.add_argument(
        "--validate-vstest-extensions", nargs="+", metavar="VALUE",
        help="validate every discoverable VSTest adapter below one output root")
    parser.add_argument(
        "--verify-manifest", nargs=2, metavar=("ROOT", "MANIFEST"), type=Path,
        help="verify a frozen boundary manifest")
    parser.add_argument(
        "--verify-plan-files", metavar="PLAN", type=Path,
        help="verify the real certification plan-file boundary")
    parser.add_argument(
        "--verify-output-closure", nargs=2, metavar=("ROOT", "MANIFEST"),
        type=Path, help="verify the real runtime output boundary")
    parser.add_argument(
        "--verify-directory-manifest", nargs=2, metavar=("ROOT", "MANIFEST"),
        type=Path, help="verify a complete controller-owned directory manifest")
    parser.add_argument(
        "--preprocessed-properties", metavar="PROJECT_XML", type=Path,
        help="inventory every property declared by preprocessed MSBuild XML")
    parser.add_argument(
        "--verify-package-cache", nargs=2, metavar=("SOURCE", "DESTINATION"),
        type=Path, help="verify and extract one cached package archive")
    parser.add_argument(
        "--verify-package-content", nargs=3,
        metavar=("PACKAGE", "EXPECTED_HASH", "WORK"),
        help="verify one package against a lock-file content hash")
    parser.add_argument(
        "--validate-package-component", metavar="VALUE",
        help="validate one package path component")
    args = parser.parse_args(argv)
    if args.freeze_source:
        try:
            manifest, git_identity = freeze_source(*args.freeze_source)
            print(json.dumps({
                "files": len(manifest), "git": git_identity,
            }, sort_keys=True))
        except (CertificationError, OSError, subprocess.SubprocessError) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.freeze_migrated_tree:
        try:
            manifest, git_identity = freeze_migrated_tree(*args.freeze_migrated_tree)
            print(json.dumps({
                "files": sum(not isinstance(row, DirectoryIdentity) for row in manifest),
                "git": git_identity,
            }, sort_keys=True))
        except (CertificationError, OSError) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.acquire_dotnet_archive:
        try:
            provenance = acquire_pinned_dotnet_archive(
                args.acquire_dotnet_archive, rid=args.dotnet_rid)
            print(json.dumps(provenance, sort_keys=True))
        except (CertificationError, OSError) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.acquire_dotnet_extra_archive:
        label, dest_name = args.acquire_dotnet_extra_archive
        try:
            provenance = acquire_pinned_dotnet_archive(
                Path(dest_name), rid=args.dotnet_rid, supplementary=label)
            print(json.dumps(provenance, sort_keys=True))
        except (CertificationError, OSError) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.verify_dotnet_archive:
        archive_name, expected_hash, destination_name = args.verify_dotnet_archive
        try:
            allowed_sha256: set[str] | None = None
            allowed_sha512: set[str] | None = None
            if expected_hash == "manifest":
                _, entry, _ = manifest_archive_entry(args.dotnet_rid)
                allowed_sha512 = {entry["sha512"]}
                if "sha256" in entry:
                    allowed_sha256 = {entry["sha256"]}
            elif HEX128_RE.fullmatch(expected_hash):
                allowed_sha512 = {expected_hash}
            else:
                allowed_sha256 = {expected_hash}
            executable = extract_verified_dotnet_archive(
                real(Path(archive_name)), Path(destination_name).resolve(),
                allowed_sha256, allowed_sha512=allowed_sha512)
            print(json.dumps({
                "dotnet": str(executable),
                "manifestSha256": dotnet_manifest_sha256(executable.parent),
            }, sort_keys=True))
        except (CertificationError, OSError, *ARCHIVE_READ_ERRORS) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.compare_pe:
        try:
            first, second, equal = compare_pe(*args.compare_pe)
        except (OSError, PeError) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        print(json.dumps({
            "stage1": asdict(first), "stage2": asdict(second),
            "normalizedEqual": equal,
            "rawEqual": first.raw_sha256 == second.raw_sha256,
        }, indent=2))
        return 0 if equal else 1
    if args.validate_project:
        tree, project = (real(path) for path in args.validate_project)
        try:
            if not contains(tree, project):
                raise CertificationError("project is outside the source tree")
            inspect_project_xml(tree, project)
        except (CertificationError, OSError) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.validate_import:
        tree, import_path = (real(path) for path in args.validate_import)
        try:
            print(json.dumps(
                inspect_repository_import(tree, import_path, external=True),
                sort_keys=True))
        except (CertificationError, OSError) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.verify_receipts:
        run_id, *receipt_names = args.verify_receipts
        try:
            verify_receipt_set(run_id, [real(Path(name)) for name in receipt_names])
        except (CertificationError, OSError, json.JSONDecodeError) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.probe_toolchain:
        try:
            if args.dotnet_archive is not None:
                archive_path = real(args.dotnet_archive)
                if not archive_path.is_file():
                    raise CertificationError(f"dotnet archive does not exist: {archive_path}")
                owned_file(archive_path, "dotnet archive")
                actual_sha256 = sha256_file(archive_path)
                actual_sha512 = sha512_file(archive_path)
                explicit_sha256 = ALLOWED_DOTNET_ARCHIVE_HASHES | set(args.dotnet_archive_sha256)
                explicit_sha512 = set(args.dotnet_archive_sha512)
                if any(not HEX64_RE.fullmatch(value) for value in explicit_sha256):
                    raise CertificationError(
                        "--dotnet-archive-sha256 values must be lowercase SHA-256 hashes")
                if any(not HEX128_RE.fullmatch(value) for value in explicit_sha512):
                    raise CertificationError(
                        "--dotnet-archive-sha512 values must be lowercase SHA-512 hashes")
                payload: dict[str, Any] = {
                    "archive": str(archive_path),
                    "sdkVersion": TRUSTED_DOTNET_SDK_VERSION,
                    "sha256": actual_sha256,
                    "sha512": actual_sha512,
                }
                if not explicit_sha256 and not explicit_sha512:
                    rid, entry, resolved_manifest = manifest_archive_entry(args.dotnet_rid)
                    if (not hmac.compare_digest(actual_sha512, entry["sha512"])
                            or ("sha256" in entry
                                and not hmac.compare_digest(actual_sha256, entry["sha256"]))):
                        raise CertificationError(
                            f"dotnet archive hash does not match pinned manifest for {rid}: "
                            f"{archive_path}")
                    payload.update({"trustAnchor": "pinned-manifest", "rid": rid})
                    _, declared_supplementary, _ = manifest_supplementary_entries(
                        rid, resolved_manifest)
                    if declared_supplementary:
                        remaining_extras: dict[int, tuple[Path, str, str]] = {}
                        for idx, extra_raw in enumerate(args.dotnet_extra_archive):
                            extra_path = real(extra_raw)
                            if not extra_path.is_file():
                                raise CertificationError(
                                    f"dotnet extra archive does not exist: {extra_path}")
                            owned_file(extra_path, "dotnet extra archive")
                            remaining_extras[idx] = (
                                extra_path, sha256_file(extra_path), sha512_file(extra_path),
                            )
                        probed_extras = []
                        for label, spec, sub_entry in declared_supplementary:
                            match_idx = next(
                                (
                                    idx for idx, (_, e256, e512) in remaining_extras.items()
                                    if hmac.compare_digest(e512, sub_entry["sha512"])
                                    and ("sha256" not in sub_entry
                                         or hmac.compare_digest(e256, sub_entry["sha256"]))
                                ),
                                None,
                            )
                            if match_idx is None:
                                raise CertificationError(
                                    f"missing pinned supplementary dotnet archive for {label!r} "
                                    f"(RID {rid})")
                            e_path, e256, e512 = remaining_extras.pop(match_idx)
                            probed_extras.append({
                                "label": label,
                                "archive": str(e_path),
                                "sdkVersion": spec["sdkVersion"],
                                "runtimeVersion": spec["runtimeVersion"],
                                "sha256": e256,
                                "sha512": e512,
                            })
                        if remaining_extras:
                            raise CertificationError(
                                "unrecognized --dotnet-extra-archive inputs do not match "
                                "declared supplementary entries")
                        payload["supplementaryArchives"] = probed_extras
                else:
                    if ((explicit_sha256 and actual_sha256 not in explicit_sha256)
                            or (explicit_sha512 and actual_sha512 not in explicit_sha512)):
                        raise CertificationError(
                            f"dotnet archive hash is not in the approved set: {archive_path}")
                    payload["trustAnchor"] = "explicit-hash"
                    if args.dotnet_extra_archive:
                        extra_sha256 = set(args.dotnet_extra_archive_sha256)
                        extra_sha512 = set(args.dotnet_extra_archive_sha512)
                        if any(not HEX64_RE.fullmatch(value) for value in extra_sha256):
                            raise CertificationError(
                                "--dotnet-extra-archive-sha256 values must be lowercase SHA-256 hashes")
                        if any(not HEX128_RE.fullmatch(value) for value in extra_sha512):
                            raise CertificationError(
                                "--dotnet-extra-archive-sha512 values must be lowercase SHA-512 hashes")
                        if not extra_sha256 and not extra_sha512:
                            raise CertificationError(
                                "--dotnet-extra-archive in explicit-hash mode requires "
                                "--dotnet-extra-archive-sha256 or --dotnet-extra-archive-sha512")
                        probed_extras = []
                        for extra_raw in args.dotnet_extra_archive:
                            extra_path = real(extra_raw)
                            if not extra_path.is_file():
                                raise CertificationError(
                                    f"dotnet extra archive does not exist: {extra_path}")
                            owned_file(extra_path, "dotnet extra archive")
                            e256 = sha256_file(extra_path)
                            e512 = sha512_file(extra_path)
                            if ((extra_sha256 and e256 not in extra_sha256)
                                    or (extra_sha512 and e512 not in extra_sha512)):
                                raise CertificationError(
                                    f"dotnet extra archive hash is not in the approved set: {extra_path}")
                            probed_extras.append({
                                "archive": str(extra_path),
                                "sha256": e256,
                                "sha512": e512,
                            })
                        payload["supplementaryArchives"] = probed_extras
                print(json.dumps(payload, sort_keys=True))
                return 0
            print(trusted_dotnet(
                frozenset(args.dotnet_host_sha256),
                frozenset(args.dotnet_root_manifest_sha256),
                bool(args.allow_system_dotnet_manifest)))
        except (CertificationError, OSError) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.sandbox_probe:
        if len(args.sandbox_probe) < 2:
            parser.error("--sandbox-probe requires TREE WRITABLE [DENIED ...]")
        tree, writable, *denied = (real(path) for path in args.sandbox_probe)
        try:
            probe_sandbox(tree, writable, denied)
        except (CertificationError, OSError, subprocess.TimeoutExpired) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.verify_events:
        key_hex, event_name = args.verify_events
        try:
            authenticated_events(Path(event_name).read_bytes(), bytes.fromhex(key_hex))
        except (CertificationError, OSError, ValueError, json.JSONDecodeError) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.verify_test_events:
        key_hex, event_name, test_assembly = args.verify_test_events
        try:
            events = authenticated_events(
                Path(event_name).read_bytes(), bytes.fromhex(key_hex))
            positive_test_count(events, Path(test_assembly))
        except (CertificationError, OSError, ValueError, json.JSONDecodeError) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.validate_input_root:
        try:
            accepted_input_hash(
                args.validate_input_root[1], [args.validate_input_root[0]], {})
        except (CertificationError, OSError) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.validate_test_adapter:
        adapter_name, *allowed = args.validate_test_adapter
        try:
            accepted_test_adapter(real(Path(adapter_name)), set(allowed))
        except (CertificationError, OSError) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.validate_vstest_extensions:
        root_name, *allowed = args.validate_vstest_extensions
        try:
            validate_vstest_extensions(real(Path(root_name)), set(allowed))
        except (CertificationError, OSError) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.verify_manifest:
        root, manifest_path = args.verify_manifest
        try:
            rows = [
                manifest_identity(row)
                for row in json.loads(manifest_path.read_text(encoding="utf-8"))
            ]
            verify_manifest(real(root), rows)
        except (CertificationError, OSError, TypeError, json.JSONDecodeError) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.verify_plan_files:
        try:
            Controller.verify_plan_files(json.loads(
                args.verify_plan_files.read_text(encoding="utf-8")))
        except (CertificationError, OSError, TypeError, json.JSONDecodeError) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.verify_output_closure:
        root, manifest = args.verify_output_closure
        try:
            rows = json.loads(manifest.read_text(encoding="utf-8"))
            verify_output_inventory(
                [real(root)], {row["path"]: row["sha256"] for row in rows})
        except (CertificationError, OSError, KeyError, TypeError, json.JSONDecodeError) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.verify_directory_manifest:
        root, manifest = args.verify_directory_manifest
        try:
            expected = [
                manifest_identity(row)
                for row in json.loads(manifest.read_text(encoding="utf-8"))
            ]
            if directory_manifest(real(root)) != expected:
                raise CertificationError(f"directory manifest changed: {root}")
        except (CertificationError, OSError, TypeError, json.JSONDecodeError) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.preprocessed_properties:
        try:
            print(json.dumps(preprocessed_property_names(
                args.preprocessed_properties.read_bytes())))
        except (CertificationError, OSError) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.verify_package_cache:
        source, destination = args.verify_package_cache
        try:
            extract_verified_package(real(source), destination.resolve())
        except (CertificationError, OSError, *ARCHIVE_READ_ERRORS) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.verify_package_content:
        package_name, expected_hash, work_name = args.verify_package_content
        work = real(Path(work_name))
        repo_root = Path(__file__).resolve().parents[1]
        try:
            work.mkdir(mode=0o700)
            helper_project = repo_root / "build" / "selfhost" / "PackageContentHash.gsproj"
            helper_out = work / "bin"
            helper_obj = work / "obj"
            helper_dll = helper_out / "Adr0198.PackageContentHash.dll"
            build_cmd = [
                "dotnet", "build", str(helper_project),
                "--configuration", "Release", "--nologo", "-v:q",
                f"-p:BaseIntermediateOutputPath={helper_obj}{os.sep}",
                f"-p:MSBuildProjectExtensionsPath={helper_obj}{os.sep}",
                "-o", str(helper_out),
            ]
            built = subprocess.run(
                build_cmd, cwd=repo_root, text=True, capture_output=True)
            if built.returncode != 0 or not helper_dll.is_file():
                raise CertificationError(
                    f"trusted package-content-hash build failed: {built.stdout}{built.stderr}")
            ran = subprocess.run(
                ["dotnet", str(helper_dll), str(real(Path(package_name)))],
                cwd=repo_root, text=True, capture_output=True)
            actual_hash = ran.stdout.strip()
            if ran.returncode != 0 or not actual_hash:
                raise CertificationError(
                    f"cannot compute the NuGet content hash for {package_name}")
            if not hmac.compare_digest(actual_hash, expected_hash):
                raise CertificationError("package content hash differs from the lock")
        except (CertificationError, OSError, subprocess.SubprocessError) as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.validate_package_component is not None:
        try:
            package_component(args.validate_package_component, "component")
        except CertificationError as error:
            print(f"selfhost-stage2: {error}", file=sys.stderr)
            return 2
        return 0
    if args.tree is not None and args.migrated_tree is not None:
        parser.error("pass either --tree or --migrated-tree, not both")
    if (args.tree is None and args.migrated_tree is None) or args.bootstrap is None or args.work is None:
        parser.error("--tree (or --migrated-tree), --bootstrap, and --work are required for certification")
    return Controller(args).certify()


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
