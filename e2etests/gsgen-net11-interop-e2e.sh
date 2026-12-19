#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [[ "${GSHARP_E2E_SDK_PACKED:-}" != "1" ]]; then
    dotnet build "$ROOT/src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj" -c Release -graph -v:q
fi
PACKAGE=$(ls -t "$ROOT"/out/bin/Release/nupkgs/Gsharp.NET.Sdk.[0-9]*.nupkg | head -1)
VERSION="${PACKAGE##*Gsharp.NET.Sdk.}"
VERSION="${VERSION%.nupkg}"

SCRATCH="$ROOT/out/artifacts/gsgen-net11-interop-$$"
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
cat > Interop.gsproj <<PROJECT
<Project Sdk="Gsharp.NET.Sdk/$VERSION"><PropertyGroup><TargetFramework>net11.0</TargetFramework><OutputType>Exe</OutputType><EnableRequestDelegateGenerator>true</EnableRequestDelegateGenerator></PropertyGroup><ItemGroup><FrameworkReference Include="Microsoft.AspNetCore.App" /></ItemGroup></Project>
PROJECT
case "$(uname -s)" in
    Darwin*) LIB=libSystem.B.dylib; ENTRY=getpid ;;
    MINGW*|MSYS*|CYGWIN*) LIB=kernel32.dll; ENTRY=GetCurrentProcessId ;;
    *) LIB=libc; ENTRY=getpid ;;
esac
cat > Program.gs <<SOURCE
import System
import System.Runtime.InteropServices
import Microsoft.AspNetCore.Builder
partial class Native {
    shared {
        @LibraryImport("$LIB", EntryPoint: "$ENTRY")
        public func Pid() int32;
    }
}
func Main() {
    Console.WriteLine(Native.Pid() > 0)
    let app = WebApplication.CreateSlimBuilder().Build()
    let handler Func[string] = () -> "ok"
    let _ = app.MapGet("/health", handler)
}
SOURCE
build=$(dotnet build Interop.gsproj -c Release -v:q 2>&1) || { printf '%s\n' "$build"; exit 1; }
if [[ "$build" == *GS9203* ]]; then
    printf '%s\n' "$build"
    exit 1
fi
output=$(dotnet run --project Interop.gsproj -c Release --no-build --no-restore)
[[ "$output" == True ]] || { printf 'Expected native getpid success, got: %s\n' "$output"; exit 1; }
printf '%s\n' 'ASP.NET 11 generators loaded without GS9203; native LibraryImport ran successfully.'
