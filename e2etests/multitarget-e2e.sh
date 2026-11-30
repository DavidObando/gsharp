#!/usr/bin/env bash
# Validates that Gsharp.NET.Sdk produces a runnable assembly for every TFM
# we claim to support. Walks each TFM in TARGET_FRAMEWORKS, rebuilds the
# HelloWorld sample against it, runs the produced binary, and asserts the
# expected stdout. Used by p6-multitarget to gate cross-TFM regressions.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

TARGET_FRAMEWORKS=( "net10.0" "net11.0" )
EXPECTED="Hello, world!"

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

cat > samples/HelloWorld/global.json <<EOF
{
  "msbuild-sdks": {
    "Gsharp.NET.Sdk": "$VER"
  }
}
EOF

if [[ "${GSHARP_E2E_SDK_PACKED:-}" != "1" ]]; then
    # Force the NuGet cache to pull our freshly-packed SDK rather than an older
    # locally-cached copy with the same version.
    rm -rf "$HOME/.nuget/packages/gsharp.net.sdk/$VER" || true
fi

# Preserve the original gsproj so we can restore it on exit.
GSPROJ=samples/HelloWorld/HelloWorld.gsproj
cp "$GSPROJ" "$GSPROJ.bak"
trap 'mv "$GSPROJ.bak" "$GSPROJ"' EXIT

RAN=0
for tfm in "${TARGET_FRAMEWORKS[@]}"; do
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

    echo "==> [$tfm] dotnet build samples/HelloWorld"
    rm -rf samples/HelloWorld/bin samples/HelloWorld/obj
    sed "s|<TargetFramework>net10.0</TargetFramework>|<TargetFramework>$tfm</TargetFramework>|" "$GSPROJ.bak" > "$GSPROJ"
    dotnet build "$GSPROJ" --nologo -v:q

    RUNTIMECONFIG="samples/HelloWorld/bin/Debug/$tfm/HelloWorld.runtimeconfig.json"
    if ! grep -q "\"version\": \"${major}.0.0\"" "$RUNTIMECONFIG"; then
        echo "FAIL [$tfm]: $RUNTIMECONFIG does not target ${major}.0.0"
        cat "$RUNTIMECONFIG"
        exit 1
    fi

    OUT="samples/HelloWorld/bin/Debug/$tfm/HelloWorld.dll"
    echo "==> [$tfm] dotnet $OUT"
    ACTUAL=$(dotnet "$OUT")
    if [[ "$ACTUAL" != "$EXPECTED" ]]; then
        echo "FAIL [$tfm]: expected '$EXPECTED', got '$ACTUAL'"
        exit 1
    fi
    RAN=$((RAN + 1))
    echo "    PASS [$tfm]"
done

if [[ "$RAN" -eq 0 ]]; then
    echo "FAIL: no target frameworks in (${TARGET_FRAMEWORKS[*]}) had an installed runtime"
    exit 1
fi

echo "PASS: all installed target frameworks ($RAN/${#TARGET_FRAMEWORKS[@]}) produced runnable assemblies."
