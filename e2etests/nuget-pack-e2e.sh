#!/usr/bin/env bash
# Phase 7.7b E2E test: packs a GSharp library and verifies that vanilla C# and
# F# projects can consume the resulting .nupkg. Exercises public types, methods,
# data struct equality, inline struct newtype, and validates XML docs surface.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

mkdir -p "$ROOT/out/e2e"
WORKDIR="$(python3 -c \
    'import sys, tempfile; print(tempfile.mkdtemp(prefix="nuget-pack-", dir=sys.argv[1]))' \
    "$ROOT/out/e2e")" || {
    echo "FAIL: cannot allocate NuGet pack workspace" >&2
    exit 1
}
trap 'rm -rf "$WORKDIR"' EXIT
# Keep consumer builds separate from repository build properties and SDK caches.
printf '<Project />\n' > "$WORKDIR/Directory.Build.props"
printf '<Project />\n' > "$WORKDIR/Directory.Build.targets"

if [[ "${GSHARP_E2E_SDK_PACKED:-}" != "1" ]]; then
    echo "==> Packing Gsharp.NET.Sdk"
    dotnet build src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj -c Release -graph --nologo -v:q
fi

SDK_NUPKG=$(ls -t out/bin/Release/nupkgs/Gsharp.NET.Sdk.[0-9]*.nupkg | head -1)
VER="${SDK_NUPKG##*Gsharp.NET.Sdk.}"
VER="${VER%.nupkg}"
echo "    SDK version: $VER"
python3 - "$SDK_NUPKG" <<'PY'
import pathlib
import sys
import zipfile

with zipfile.ZipFile(sys.argv[1]) as archive:
    for name in ("Sdk/Sdk.props", "Sdk/Sdk.targets", "build/Gsharp.NET.Core.Sdk.targets"):
        assert archive.read(name) == (pathlib.Path("src/Sdk/Gsharp.NET.Sdk") / name).read_bytes()
PY

export NUGET_PACKAGES="$WORKDIR/nuget-cache"

# ============================================================================
# Step 1: Create a GSharp library project
# ============================================================================
echo "==> Creating GSharp library project in $WORKDIR/MyLib"
mkdir -p "$WORKDIR/MyLib"

cat > "$WORKDIR/MyLib/MyLib.gsproj" <<EOF
<Project Sdk="Gsharp.NET.Sdk/$VER">
  <PropertyGroup>
    <OutputType>Library</OutputType>
    <TargetFramework>net10.0</TargetFramework>
    <RootNamespace>MyLib</RootNamespace>
    <PackageId>MyLib</PackageId>
    <Version>1.2.3</Version>
    <Authors>Test</Authors>
    <Description>Test GSharp library for NuGet pack E2E.</Description>
  </PropertyGroup>
</Project>
EOF

cat > "$WORKDIR/MyLib/NuGet.config" <<EOF
<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources>
    <clear />
    <add key="gsharp-local" value="./packages" />
  </packageSources>
</configuration>
EOF

mkdir -p "$WORKDIR/MyLib/packages"
cp "$ROOT/$SDK_NUPKG" "$WORKDIR/MyLib/packages/"
# ADR-0207: the SDK restores Gsharp.NET.Sdk.Compiler.<rid> of its exact version, so the feed needs them too.
cp "$ROOT"/out/bin/Release/nupkgs/Gsharp.NET.Sdk.Compiler.*."$VER".nupkg "$WORKDIR/MyLib/packages/"

# Source file: a public class (the cross-language stable surface), and an inline struct.
# NOTE: Free functions are emitted on a synthesized <Program> type whose name is not
# a valid C#/F# identifier. Classes are the stable cross-language entry point.
cat > "$WORKDIR/MyLib/Api.gs" <<'EOF'
// file: Api.gs

package MyLib

import System
import System.Threading

/// A helper class exposing math and greeting utilities.
class MathHelper {
    private let gate object = Object()

    /// Greets the given name with a friendly message.
    func Greet(name string) string {
        return "Hello, " + name + "!"
    }

    /// Returns the sum of two integers.
    func Add(a int32, b int32) int32 {
        Monitor.Enter(gate)
        defer Monitor.Exit(gate)
        return a + b
    }
}

/// A strongly-typed wrapper around an integer identifier.
inline struct UserId(value int32)
EOF

# ============================================================================
# Step 2: dotnet pack the GSharp library
# ============================================================================
echo "==> dotnet pack MyLib"
cd "$WORKDIR/MyLib"
dotnet pack -c Release --nologo -v:q

MYLIB_NUPKG=$(find bin -name "MyLib.*.nupkg" | head -1)
if [[ -z "$MYLIB_NUPKG" ]]; then
    echo "FAIL: dotnet pack did not produce a .nupkg"
    exit 1
fi
echo "    Produced: $MYLIB_NUPKG"

# ============================================================================
# Step 3: Validate package layout
# ============================================================================
echo "==> Validating package layout"
NUPKG_DIR="$WORKDIR/nupkg-contents"
mkdir -p "$NUPKG_DIR"
unzip -q "$MYLIB_NUPKG" -d "$NUPKG_DIR"

# Check lib/<tfm>/*.dll exists
if ! ls "$NUPKG_DIR"/lib/net10.0/MyLib.dll >/dev/null 2>&1; then
    echo "FAIL: lib/net10.0/MyLib.dll not found in package"
    exit 1
fi

# Check ref/<tfm>/*.dll exists (reference assembly)
if ! ls "$NUPKG_DIR"/ref/net10.0/MyLib.dll >/dev/null 2>&1; then
    echo "FAIL: ref/net10.0/MyLib.dll not found in package"
    exit 1
fi

echo "    lib/net10.0/MyLib.dll ✓"
echo "    ref/net10.0/MyLib.dll ✓"

# The SDK defaults to Portable PDB symbols for an ordinary library.
python3 - "$MYLIB_NUPKG" <<'PY'
import pathlib
import sys
import zipfile

package = pathlib.Path(sys.argv[1])
symbols = package.with_suffix(".snupkg")
assert symbols.is_file(), symbols
with zipfile.ZipFile(symbols) as archive:
    assert archive.read("lib/net10.0/MyLib.pdb") == pathlib.Path("bin/Release/net10.0/MyLib.pdb").read_bytes()
PY

# Issue #5265: content-only projects must not attempt an empty default snupkg.
echo "==> Checking content-only pack and explicit symbol settings"
for CASE in absent empty optout custom legacy; do
    CASE_DIR="$WORKDIR/content-$CASE"
    mkdir -p "$CASE_DIR"
    PROPERTIES="<IncludeBuildOutput>false</IncludeBuildOutput>"
    SYMBOL_ITEM=""
    case "$CASE" in
        empty) : > "$CASE_DIR/Program.gs" ;;
        optout) PROPERTIES="$PROPERTIES<IncludeSymbols>false</IncludeSymbols>" ;;
        custom)
            PROPERTIES="$PROPERTIES<IncludeSymbols>true</IncludeSymbols>"
            cp bin/Release/net10.0/MyLib.pdb "$CASE_DIR/custom.pdb"
            SYMBOL_ITEM='<None Include="custom.pdb" Pack="true" PackagePath="lib/net10.0/" />'
            ;;
        legacy)
            PROPERTIES="$PROPERTIES<IncludeSymbols>true</IncludeSymbols><SymbolPackageFormat>symbols.nupkg</SymbolPackageFormat>"
            ;;
    esac
    cat > "$CASE_DIR/Content.gsproj" <<EOF
<Project Sdk="Gsharp.NET.Sdk/$VER">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    $PROPERTIES
  </PropertyGroup>
  <ItemGroup>
    <None Include="payload" Pack="true" PackagePath="/" />
    $SYMBOL_ITEM
  </ItemGroup>
</Project>
EOF
    cp NuGet.config "$CASE_DIR/NuGet.config"
    # The source path is relative to each consumer, not to the repository.
    ln -s "$WORKDIR/MyLib/packages" "$CASE_DIR/packages"
    printf payload > "$CASE_DIR/payload"
    dotnet pack "$CASE_DIR/Content.gsproj" -c Release --nologo -v:q
    python3 - "$CASE_DIR" "$CASE" <<'PY'
import pathlib
import sys
import zipfile
import xml.etree.ElementTree as ET

root = pathlib.Path(sys.argv[1])
case = sys.argv[2]
output = root / "bin/Release"
package = output / "Content.1.0.0.nupkg"
expected = {package.name}
if case == "custom":
    expected.add("Content.1.0.0.snupkg")
elif case == "legacy":
    expected.add("Content.1.0.0.symbols.nupkg")
assert {p.name for p in output.glob("*.*nupkg")} == expected
with zipfile.ZipFile(package) as archive:
    assert archive.read("payload") == b"payload"
    nuspec = ET.fromstring(archive.read("Content.nuspec"))
    ns = {"n": nuspec.tag.split("}")[0].removeprefix("{")}
    groups = nuspec.findall("n:metadata/n:dependencies/n:group", ns)
    assert len(groups) == 1 and groups[0].attrib == {"targetFramework": "net10.0"}
    assert len(groups[0]) == 0
if case == "custom":
    with zipfile.ZipFile(output / "Content.1.0.0.snupkg") as archive:
        assert archive.read("lib/net10.0/custom.pdb") == (root / "custom.pdb").read_bytes()
elif case == "legacy":
    with zipfile.ZipFile(output / "Content.1.0.0.symbols.nupkg") as archive:
        assert archive.read("payload") == b"payload"
PY
done

echo "==> Checking an ordinary library's explicit symbol opt-out"
dotnet pack -c Release --no-build --no-restore --nologo -v:q \
    -p:IncludeSymbols=false -o "$WORKDIR/library-optout"
python3 - "$WORKDIR/library-optout" <<'PY'
import pathlib
import sys
import zipfile

output = pathlib.Path(sys.argv[1])
assert {p.name for p in output.iterdir()} == {"MyLib.1.2.3.nupkg"}
with zipfile.ZipFile(output / "MyLib.1.2.3.nupkg") as archive:
    assert archive.read("lib/net10.0/MyLib.dll") == pathlib.Path("bin/Release/net10.0/MyLib.dll").read_bytes()
PY

# ============================================================================
# Step 4: Consume from a vanilla C# project
# ============================================================================
echo "==> Creating C# consumer project"
CSHARP_DIR="$WORKDIR/CSharpConsumer"
mkdir -p "$CSHARP_DIR"

# Set up a local feed pointing at the packed library
mkdir -p "$CSHARP_DIR/packages"
cp "$WORKDIR/MyLib/$MYLIB_NUPKG" "$CSHARP_DIR/packages/"

cat > "$CSHARP_DIR/NuGet.config" <<EOF
<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources>
    <clear />
    <add key="local" value="./packages" />
  </packageSources>
</configuration>
EOF

cat > "$CSHARP_DIR/CSharpConsumer.csproj" <<EOF
<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net10.0</TargetFramework>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="MyLib" Version="1.2.3" />
  </ItemGroup>
</Project>
EOF

cat > "$CSHARP_DIR/Program.cs" <<'EOF'
using System;

// Class-based consumption (stable cross-language surface)
var helper = new MyLib.MathHelper();
Console.WriteLine(helper.Greet("World"));
Console.WriteLine(helper.Add(3, 4));

// Inline struct (newtype) — single field named 'value'
var uid = new MyLib.UserId();
Console.WriteLine(uid.value);
EOF

echo "==> dotnet run CSharpConsumer"
cd "$CSHARP_DIR"
CSHARP_OUTPUT=$(dotnet run --nologo 2>&1)
EXPECTED_CSHARP="Hello, World!
7
0"

if [[ "$CSHARP_OUTPUT" != "$EXPECTED_CSHARP" ]]; then
    echo "FAIL: C# consumer output mismatch"
    echo "Expected:"
    echo "$EXPECTED_CSHARP"
    echo "Got:"
    echo "$CSHARP_OUTPUT"
    exit 1
fi
echo "    C# consumer output matches ✓"

# ============================================================================
# Step 5: Consume from a vanilla F# project
# ============================================================================
echo "==> Creating F# consumer project"
FSHARP_DIR="$WORKDIR/FSharpConsumer"
mkdir -p "$FSHARP_DIR"

mkdir -p "$FSHARP_DIR/packages"
cp "$WORKDIR/MyLib/$MYLIB_NUPKG" "$FSHARP_DIR/packages/"

cat > "$FSHARP_DIR/NuGet.config" <<EOF
<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources>
    <clear />
    <add key="local" value="./packages" />
    <add key="nuget.org" value="https://api.nuget.org/v3/index.json" />
  </packageSources>
</configuration>
EOF

cat > "$FSHARP_DIR/FSharpConsumer.fsproj" <<EOF
<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net10.0</TargetFramework>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="MyLib" Version="1.2.3" />
    <Compile Include="Program.fs" />
  </ItemGroup>
</Project>
EOF

cat > "$FSHARP_DIR/Program.fs" <<'EOF'
open System

// Class-based consumption (stable cross-language surface)
let helper = MyLib.MathHelper()
let greeting = helper.Greet("World")
printfn "%s" greeting
let sum = helper.Add(3, 4)
printfn "%d" sum

// Inline struct (newtype) — single field named 'value'
let mutable uid = MyLib.UserId()
printfn "%d" uid.value
EOF

echo "==> dotnet run FSharpConsumer"
cd "$FSHARP_DIR"
FSHARP_OUTPUT=$(dotnet run --nologo 2>&1)
EXPECTED_FSHARP="Hello, World!
7
0"

if [[ "$FSHARP_OUTPUT" != "$EXPECTED_FSHARP" ]]; then
    echo "FAIL: F# consumer output mismatch"
    echo "Expected:"
    echo "$EXPECTED_FSHARP"
    echo "Got:"
    echo "$FSHARP_OUTPUT"
    exit 1
fi
echo "    F# consumer output matches ✓"

# ============================================================================
# Step 6: Validate XML docs surface
# ============================================================================
echo "==> Validating XML documentation"
XML_FILE="$NUPKG_DIR/lib/net10.0/MyLib.xml"
if [[ -f "$XML_FILE" ]]; then
    if grep -q "helper class" "$XML_FILE" || grep -q "MathHelper" "$XML_FILE"; then
        echo "    XML docs contain class summary ✓"
    else
        echo "    WARN: XML docs file exists but class summary not found (doc generation pending)"
    fi
else
    echo "    WARN: XML docs file not present in package (doc generation pending)"
fi

# ============================================================================
# Step 7: Issue #6249 — defer without runtime ref + bundled runtime packing
# ============================================================================
echo "==> Issue #6249: testing plain defer and bundled G# runtime packing"
RUNTIME_LIB_DIR="$WORKDIR/RuntimeLib"
mkdir -p "$RUNTIME_LIB_DIR"
cp "$WORKDIR/MyLib/NuGet.config" "$RUNTIME_LIB_DIR/NuGet.config"
ln -s "$WORKDIR/MyLib/packages" "$RUNTIME_LIB_DIR/packages"

cat > "$RUNTIME_LIB_DIR/RuntimeLib.gsproj" <<EOF
<Project Sdk="Gsharp.NET.Sdk/$VER">
  <PropertyGroup>
    <OutputType>Library</OutputType>
    <TargetFramework>net10.0</TargetFramework>
    <RootNamespace>RuntimeLib</RootNamespace>
    <PackageId>RuntimeLib</PackageId>
    <Version>1.0.0</Version>
    <Authors>Test</Authors>
  </PropertyGroup>
</Project>
EOF

cat > "$RUNTIME_LIB_DIR/Api.gs" <<'EOF'
package RuntimeLib

import System
import System.Threading
import Gsharp.Extensions.Sync
import Gsharp.Values

/// Uses plain synchronous defer, channels, values, and extensions.
class RuntimeDemo {
    private let gate object = Object()
    private let store SyncMap[string, int32] = SyncMap[string, int32]()

    func GuardedDefer(value int32) int32 {
        Monitor.Enter(gate)
        defer Monitor.Exit(gate)
        return value + 1
    }

    func SendAndReceive(value int32) int32 {
        let ch = chan[int32](1)
        ch <- value
        return <-ch
    }

    func PutAndGet(key string, value int32) int32 {
        store.Store(key, value)
        return store.Load(key)
    }

    func MakeBytes(text string) ByteString {
        return ByteString.EncodeUtf8(text, Utf16Encoding.Strict)
    }
}
EOF

cd "$RUNTIME_LIB_DIR"
dotnet pack -c Release --nologo -v:q

RUNTIME_NUPKG=$(find bin -name "RuntimeLib.*.nupkg" | head -1)
if [[ -z "$RUNTIME_NUPKG" ]]; then
    echo "FAIL: dotnet pack did not produce RuntimeLib .nupkg"
    exit 1
fi

python3 - "$WORKDIR/MyLib/$MYLIB_NUPKG" "$RUNTIME_LIB_DIR/$RUNTIME_NUPKG" <<'PY'
import sys
import zipfile

with zipfile.ZipFile(sys.argv[1]) as archive:
    names = set(archive.namelist())
    for unwanted in (
        "lib/net10.0/Gsharp.Extensions.dll",
        "lib/net10.0/Gsharp.Runtime.Channels.dll",
        "lib/net10.0/Gsharp.Runtime.Values.dll",
    ):
        assert unwanted not in names, f"MyLib unexpectedly packed {unwanted}"

with zipfile.ZipFile(sys.argv[2]) as archive:
    names = set(archive.namelist())
    for required in (
        "lib/net10.0/RuntimeLib.dll",
        "lib/net10.0/Gsharp.Extensions.dll",
        "lib/net10.0/Gsharp.Runtime.Channels.dll",
        "lib/net10.0/Gsharp.Runtime.Values.dll",
        "ref/net10.0/RuntimeLib.dll",
        "ref/net10.0/Gsharp.Runtime.Values.dll",
    ):
        assert required in names, f"RuntimeLib missing {required}; got {sorted(names)}"
PY

echo "    RuntimeLib.nupkg bundled runtimes verified ✓"

# Pack a built library with a project reference. Use an exact .NET 10 SDK
# in its own workspace so the repository's .NET 11 pin does not select it.
NET10_SDK=$(dotnet --list-sdks | awk '$1 ~ /^10\.[0-9.]+$/ { version = $1 } END { print version }')
PACK_SDKS=("$(dotnet --version)")
if [[ -n "$NET10_SDK" ]]; then
    PACK_SDKS=("$NET10_SDK" "${PACK_SDKS[@]}")
else
    if [[ "${GSHARP_REQUIRE_NET10_PACK:-}" == "1" ]]; then
        echo "FAIL: .NET 10 SDK is required for multi-targeting and pack --no-build"
        exit 1
    fi
    echo "    .NET 10 SDK not installed; skipping its multi-target pack case"
fi

if [[ -n "$NET10_SDK" ]]; then
    CASE_DIR="$WORKDIR/multitarget-pack-$NET10_SDK"
    mkdir -p "$CASE_DIR"
    cp "$RUNTIME_LIB_DIR/Api.gs" "$CASE_DIR/"
    cp "$WORKDIR/MyLib/$MYLIB_NUPKG" "$WORKDIR/MyLib/packages/"
    ln -s "$WORKDIR/MyLib/packages" "$CASE_DIR/packages"
    printf '{"sdk":{"version":"%s","rollForward":"disable"}}\n' "$NET10_SDK" > "$CASE_DIR/global.json"
    sed '/<\/packageSources>/i\
    <add key="nuget.org" value="https://api.nuget.org/v3/index.json" />
' "$RUNTIME_LIB_DIR/NuGet.config" > "$CASE_DIR/NuGet.config"
    sed 's|<TargetFramework>net10.0</TargetFramework>|<TargetFrameworks>net9.0;net10.0</TargetFrameworks>|' \
        "$RUNTIME_LIB_DIR/RuntimeLib.gsproj" > "$CASE_DIR/RuntimeLib.gsproj"
    cat > "$CASE_DIR/Directory.Build.props" <<'EOF'
<Project>
  <ItemGroup Condition="'$(TargetFramework)' == 'net10.0'">
    <PackageReference Include="MyLib" Version="1.2.3" />
  </ItemGroup>
</Project>
EOF

    echo "==> Build and pack net9.0;net10.0 on .NET SDK $NET10_SDK"
    (
        cd "$CASE_DIR"
        dotnet build -c Release --nologo -v:q
        dotnet pack -c Release --no-build --nologo -v:q -o packed
        python3 - <<'PY'
from collections import Counter
from pathlib import Path
from xml.etree import ElementTree
from zipfile import ZipFile

frameworks = ("net9.0", "net10.0")
assemblies = ("RuntimeLib.dll", "Gsharp.Extensions.dll",
              "Gsharp.Runtime.Channels.dll", "Gsharp.Runtime.Values.dll")

with ZipFile("packed/RuntimeLib.1.0.0.nupkg") as package:
    expected = {}
    for tfm in frameworks:
        for name in assemblies:
            implementation = Path("bin/Release") / tfm / name
            expected[f"lib/{tfm}/{name}"] = implementation
            expected[f"ref/{tfm}/{name}"] = (Path("obj/Release") / tfm / "ref" / name
                                            if name == "RuntimeLib.dll" else implementation)
    actual = Counter(name for name in package.namelist()
                     if name.startswith(("lib/", "ref/")) and name.endswith(".dll"))
    assert actual == Counter(expected.keys()), actual
    for name, source in expected.items():
        assert package.read(name) == source.read_bytes(), name

    nuspec = ElementTree.fromstring(package.read("RuntimeLib.nuspec"))
    dependencies = nuspec.find(".//{*}dependencies")
    assert dependencies is not None
    groups = [(group.attrib["targetFramework"],
               [(dep.attrib["id"], dep.attrib["version"]) for dep in group])
              for group in dependencies]
    assert sorted(groups) == [("net10.0", [("MyLib", "1.2.3")]), ("net9.0", [])], groups
PY
        echo "    Multi-target lib/ref assemblies and dependency groups verified"
    )
fi

for pack_sdk in "${PACK_SDKS[@]}"; do
    CASE_DIR="$WORKDIR/pack-no-build-$pack_sdk"
    mkdir -p "$CASE_DIR"
    cp "$RUNTIME_LIB_DIR/"{RuntimeLib.gsproj,Api.gs,NuGet.config} "$CASE_DIR/"
    ln -s "$WORKDIR/MyLib/packages" "$CASE_DIR/packages"
    printf '{"sdk":{"version":"%s","rollForward":"disable"}}\n' "$pack_sdk" > "$CASE_DIR/global.json"
    cat > "$CASE_DIR/Directory.Build.props" <<'EOF'
<Project>
  <ItemGroup>
    <ProjectReference Include="../MyLib/MyLib.gsproj" />
  </ItemGroup>
</Project>
EOF

    echo "==> Pack with a project reference and --no-build on .NET SDK $pack_sdk"
    (
        cd "$CASE_DIR"
        dotnet build -c Release --nologo -v:q
        dotnet pack -c Release --no-build --nologo -v:q -o packed
        python3 - <<'PY'
from pathlib import Path
from xml.etree import ElementTree
from zipfile import ZipFile

with ZipFile("packed/RuntimeLib.1.0.0.nupkg") as package:
    for name in ("RuntimeLib.dll", "Gsharp.Extensions.dll",
                 "Gsharp.Runtime.Channels.dll", "Gsharp.Runtime.Values.dll"):
        path = f"lib/net10.0/{name}"
        assert package.read(path) == (Path("bin/Release/net10.0") / name).read_bytes(), path
    path = "ref/net10.0/Gsharp.Runtime.Values.dll"
    assert package.read(path) == Path("bin/Release/net10.0/Gsharp.Runtime.Values.dll").read_bytes(), path
    nuspec = ElementTree.fromstring(package.read("RuntimeLib.nuspec"))
    assert nuspec.find(".//{*}dependency[@id='MyLib']") is not None
PY
    )
done

RUNTIME_CS_DIR="$WORKDIR/RuntimeCSharpConsumer"
mkdir -p "$RUNTIME_CS_DIR/packages"
cp "$RUNTIME_LIB_DIR/$RUNTIME_NUPKG" "$RUNTIME_CS_DIR/packages/"

cat > "$RUNTIME_CS_DIR/NuGet.config" <<EOF
<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources>
    <clear />
    <add key="local" value="./packages" />
  </packageSources>
</configuration>
EOF

cat > "$RUNTIME_CS_DIR/RuntimeCSharpConsumer.csproj" <<EOF
<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net10.0</TargetFramework>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="RuntimeLib" Version="1.0.0" />
  </ItemGroup>
</Project>
EOF

cat > "$RUNTIME_CS_DIR/Program.cs" <<'EOF'
using System;

var demo = new RuntimeLib.RuntimeDemo();
Console.WriteLine(demo.GuardedDefer(41));
Console.WriteLine(demo.SendAndReceive(7));
Console.WriteLine(demo.PutAndGet("k", 99));
Console.WriteLine(demo.MakeBytes("hi").DecodeUtf8(Gsharp.Values.Utf8Decoding.Strict));
EOF

cd "$RUNTIME_CS_DIR"
RUNTIME_CS_OUTPUT=$(dotnet run --nologo 2>&1)
EXPECTED_RUNTIME_CS="42
7
99
hi"

if [[ "$RUNTIME_CS_OUTPUT" != "$EXPECTED_RUNTIME_CS" ]]; then
    echo "FAIL: RuntimeCSharpConsumer output mismatch"
    echo "Expected:"
    echo "$EXPECTED_RUNTIME_CS"
    echo "Got:"
    echo "$RUNTIME_CS_OUTPUT"
    exit 1
fi
echo "    RuntimeCSharpConsumer output matches ✓"

echo ""
echo "PASS: NuGet pack E2E — GSharp library packs and is consumable from C# and F#."
