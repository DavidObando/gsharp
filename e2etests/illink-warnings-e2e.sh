#!/usr/bin/env bash
# Issue #6818: a trimmed G# publish with default settings reports the ILLink
# dataflow warnings at the .gs lines, as a C# publish does for the same TFM.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [[ "${GSHARP_E2E_SDK_PACKED:-}" != "1" ]]; then
    dotnet build "$ROOT/src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj" -c Release -graph -v:q
fi
PACKAGE=$(ls -t "$ROOT"/out/bin/Release/nupkgs/Gsharp.NET.Sdk.[0-9]*.nupkg | head -1)
VERSION="${PACKAGE##*Gsharp.NET.Sdk.}"
VERSION="${VERSION%.nupkg}"
rm -rf "$HOME/.nuget/packages/gsharp.net.sdk/$VERSION"
# A rebuilt package keeps its version and file timestamps, so a reused MSBuild node would
# evaluate the previous package's cached targets.
dotnet build-server shutdown >/dev/null 2>&1 || true
export MSBUILDDISABLENODEREUSE=1 DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER=1

case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) RID=osx-arm64 ;;
    Darwin-x86_64) RID=osx-x64 ;;
    Linux-x86_64) RID=linux-x64 ;;
    Linux-aarch64|Linux-arm64) RID=linux-arm64 ;;
    MINGW*-x86_64|MSYS*-x86_64|CYGWIN*-x86_64) RID=win-x64 ;;
    *) echo "SKIP: no trimming RID for $(uname -s)-$(uname -m)"; exit 0 ;;
esac

SCRATCH="$ROOT/out/artifacts/illink-warnings-$$"
[[ ! -e "$SCRATCH" ]] || { echo "Scratch directory already exists: $SCRATCH"; exit 1; }
mkdir -p "$SCRATCH"
trap 'rm -rf "$SCRATCH"' EXIT
cd "$SCRATCH"
printf '<Project />\n' > Directory.Build.props
printf '<Project />\n' > Directory.Build.targets
cat > NuGet.config <<CONFIG
<?xml version="1.0" encoding="utf-8"?>
<configuration><packageSources><clear /><add key="local" value="$ROOT/out/bin/Release/nupkgs" /><add key="nuget" value="https://api.nuget.org/v3/index.json" /></packageSources></configuration>
CONFIG
cat > App.gsproj <<PROJECT
<Project Sdk="Gsharp.NET.Sdk/$VERSION"><PropertyGroup><TargetFramework>net10.0</TargetFramework><OutputType>Exe</OutputType><PublishTrimmed>true</PublishTrimmed></PropertyGroup></Project>
PROJECT
cat > main.gs <<'SOURCE'
package App

import System
import System.Reflection

class Widget {
    func Ping() string -> "ping"
}

func Pick() Type -> typeof(Widget)
func Create(t Type) object? -> Activator.CreateInstance(t)
func Methods(t Type) []MethodInfo -> t.GetMethods()
func CreatePicked() object? -> Activator.CreateInstance(Pick())
func PickedMethods() []MethodInfo -> Pick().GetMethods()
func ByName(name string) Type? -> Type.GetType(name)

let _ = Create(typeof(Widget))
let _ = Methods(typeof(Widget))
let _ = CreatePicked()
let _ = PickedMethods()
let _ = ByName("App.Widget")
SOURCE

fail() { printf '%s\n' "$@"; exit 1; }

publish=$(dotnet publish App.gsproj -c Release -r "$RID" --self-contained -o "$SCRATCH/publish" 2>&1) || fail "$publish"
for expected in "main\\.gs\\(11,.*IL2067" "main\\.gs\\(12,.*IL2070" "main\\.gs\\(13,.*IL2072" "main\\.gs\\(14,.*IL2075" "main\\.gs\\(15,.*IL2057"; do
    grep -Eq "$expected" <<<"$publish" || fail "$publish" "Expected a trim analysis warning matching: $expected"
done
echo "PASS: trimmed publish reports IL2067, IL2070, IL2072, IL2075 and IL2057 at main.gs lines."

# EffectiveAnalysisLevel is computed after Directory.Build.targets, as the .NET SDK does for C#.
level() { dotnet msbuild App.gsproj -getProperty:EffectiveAnalysisLevel "$@" | tr -d '[:space:]'; }
expect_level() {
    local want="$1" got
    shift
    got=$(level "$@")
    [[ "$got" == "$want" ]] || fail "EffectiveAnalysisLevel: expected '$want', got '$got' ($*; Directory.Build.targets: $(cat Directory.Build.targets))"
}
expect_level 10.0
printf '<Project><PropertyGroup><AnalysisLevel>none</AnalysisLevel></PropertyGroup></Project>\n' > Directory.Build.targets
expect_level 4.0
printf '<Project><PropertyGroup><AnalysisLevel>4</AnalysisLevel></PropertyGroup></Project>\n' > Directory.Build.targets
expect_level 4
printf '<Project />\n' > Directory.Build.targets
cp App.gsproj App.gsproj.bak
sed 's|<PublishTrimmed>|<AnalysisLevel>none</AnalysisLevel><PublishTrimmed>|' App.gsproj.bak > App.gsproj
expect_level 4.0
mv App.gsproj.bak App.gsproj
echo "PASS: AnalysisLevel from Directory.Build.targets (none, 4) and from the project body sets EffectiveAnalysisLevel."

# Opting out in Directory.Build.targets sets ILLink's warning level to 0. The compile-time
# trim analysis (IL2026 and the ADR-0241 IL2067/IL2070/IL2072/IL2075 copies) is gated by
# EnableTrimAnalyzer, not AnalysisLevel, and stays on, as C#'s Roslyn trim analyzer does. So build
# first and check only the ILLink output of the publish that follows.
printf '<Project><PropertyGroup><AnalysisLevel>none</AnalysisLevel></PropertyGroup></Project>\n' > Directory.Build.targets
build=$(dotnet build App.gsproj -c Release -r "$RID" --self-contained --no-incremental 2>&1) || fail "$build"
grep -Eq "main\\.gs\\(11,.*IL2067" <<<"$build" || fail "$build" "Expected the build-time IL2067 to stay on with AnalysisLevel=none"
publish=$(dotnet publish App.gsproj -c Release -r "$RID" --self-contained --no-build -o "$SCRATCH/publish-none" 2>&1) || fail "$publish"
! grep -Eq "IL20(57|67|70|72|75)" <<<"$publish" || fail "$publish" "Expected no ILLink dataflow warnings with AnalysisLevel=none in Directory.Build.targets"
echo "PASS: AnalysisLevel=none in Directory.Build.targets turns the ILLink dataflow warnings off; the build-time copies stay."
