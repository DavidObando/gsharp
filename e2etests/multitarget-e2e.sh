#!/usr/bin/env bash
# Build and run both frameworks in multi-targeted G# and C# consumers of a G# library.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [[ "${GSHARP_E2E_SDK_PACKED:-}" != "1" ]]; then
    echo "==> Packing Gsharp.NET.Sdk into out/bin/Release/nupkgs"
    dotnet build src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj -c Release --nologo -v:q
    mkdir -p .nugs
    cp out/bin/Release/nupkgs/Gsharp.NET.Sdk.*.nupkg .nugs/
fi

NUPKG=$(ls -t out/bin/Release/nupkgs/Gsharp.NET.Sdk.[0-9]*.nupkg | head -1)
VER="${NUPKG##*Gsharp.NET.Sdk.}"
VER="${VER%.nupkg}"
echo "    SDK version: $VER"

mkdir -p "$ROOT/out/e2e"
WORKDIR="$ROOT/out/e2e/multitarget-$$"
mkdir "$WORKDIR"
trap 'rm -rf "$WORKDIR"' EXIT
printf '<Project />\n' > "$WORKDIR/Directory.Build.props"
printf '<Project />\n' > "$WORKDIR/Directory.Build.targets"
for fixture in App/App.gsproj Lib/Lib.gsproj CSharpApp/CSharpApp.csproj; do
    dir="${fixture%/*}"
    mkdir "$WORKDIR/$dir"
    cp samples/ProjectRef/"$dir"/*.[cg]s "$WORKDIR/$dir/"
    sed -e "s|Sdk=\"Gsharp.NET.Sdk\"|Sdk=\"Gsharp.NET.Sdk/$VER\"|" \
        -e 's|<TargetFramework>net10.0</TargetFramework>|<TargetFrameworks>net10.0;net11.0</TargetFrameworks>|' \
        "samples/ProjectRef/$fixture" > "$WORKDIR/$fixture"
done

cd "$WORKDIR"
export NUGET_PACKAGES="$WORKDIR/nuget-cache"
echo "==> Build the multi-targeted G# app and library"
dotnet build App/App.gsproj --nologo -v:q
echo "==> Graph build the multi-targeted C# app and G# library"
dotnet build CSharpApp/CSharpApp.csproj -graph --nologo -v:q

RAN=0
for tfm in net10.0 net11.0; do
    # Skip TFMs without an installed runtime — they can't be executed locally.
    # TFM "net10.0" maps to a runtime line starting with "Microsoft.NETCore.App 10.".
    major="${tfm#net}"
    major="${major%%.*}"
    if ! dotnet --list-runtimes | grep -qE "^Microsoft\.NETCore\.App ${major}\."; then
        if [[ "${GSHARP_REQUIRE_ALL_MULTITARGET:-}" == "1" ]]; then
            echo "FAIL [$tfm]: required runtime Microsoft.NETCore.App ${major}.x is not installed"
            exit 1
        fi
        echo "==> [$tfm] runtime not installed; skipping"
        continue
    fi

    for app in App CSharpApp; do
        output="$app/bin/Debug/$tfm/$app"
        if ! grep -q "\"version\": \"${major}.0.0\"" "$output.runtimeconfig.json"; then
            echo "FAIL [$app/$tfm]: $output.runtimeconfig.json does not target ${major}.0.0"
            exit 1
        fi
        expected="Hello, project-ref!"
        if [[ "$app" == CSharpApp ]]; then
            expected="Hello, csharp-consumer!"
        fi
        dotnet "$output.dll" > "$output.stdout"
        if ! printf '%s\n' "$expected" | cmp -s - "$output.stdout"; then
            echo "FAIL [$app/$tfm]: expected '$expected'"
            cat "$output.stdout"
            exit 1
        fi
    done
    RAN=$((RAN + 1))
    echo "    PASS [$tfm]"
done

if [[ "$RAN" -eq 0 ]]; then
    echo "FAIL: no target frameworks had an installed runtime"
    exit 1
fi

echo "PASS: both consumers ran on all installed target frameworks ($RAN/2)."
