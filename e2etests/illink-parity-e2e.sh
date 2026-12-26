#!/usr/bin/env bash
# ADR-0241 slice 1 (#6829): build-time versus ILLink parity over the corpus in
# e2etests/illink-parity. See illink-parity-e2e.py for the marker format.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
if [[ "${GSHARP_E2E_SDK_PACKED:-}" != "1" ]]; then
    dotnet build src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj -c Release -graph --nologo -v:q
fi
PACKAGE="$(ls -t "$ROOT"/out/bin/Release/nupkgs/Gsharp.NET.Sdk.[0-9]*.nupkg | head -1)"
VERSION="${PACKAGE##*Gsharp.NET.Sdk.}"
VERSION="${VERSION%.nupkg}"
rm -rf "$HOME/.nuget/packages/gsharp.net.sdk/$VERSION"
# A rebuilt package keeps its version and file timestamps, so a reused MSBuild node would
# evaluate the previous package's cached targets.
dotnet build-server shutdown >/dev/null 2>&1 || true
export MSBUILDDISABLENODEREUSE=1 DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER=1

SCRATCH="$ROOT/out/artifacts/illink-parity-$$"
[[ ! -e "$SCRATCH" ]] || { echo "Scratch directory already exists: $SCRATCH"; exit 1; }
mkdir -p "$SCRATCH"
trap 'rm -rf "$SCRATCH"' EXIT
GSHARP_ILLINK_PARITY_SDK_PACKAGE="$PACKAGE" GSHARP_ILLINK_PARITY_SCRATCH="$SCRATCH" \
    python3 e2etests/illink-parity-e2e.py
