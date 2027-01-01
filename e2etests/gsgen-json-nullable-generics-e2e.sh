#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [[ "${GSHARP_E2E_SDK_PACKED:-}" != "1" ]]; then
    dotnet build "$ROOT/src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj" -c Release -graph -v:q
fi
PACKAGE=$(ls -t "$ROOT"/out/bin/Release/nupkgs/Gsharp.NET.Sdk.[0-9]*.nupkg | head -1)
VERSION="${PACKAGE##*Gsharp.NET.Sdk.}"
VERSION="${VERSION%.nupkg}"

SCRATCH="$ROOT/.gsgen-json-nullable-generics-e2e"
[[ ! -e "$SCRATCH" ]] || { echo "Scratch path already exists: $SCRATCH" >&2; exit 1; }
mkdir "$SCRATCH"
trap 'rm -rf "$SCRATCH"' EXIT
cd "$SCRATCH"
export NUGET_PACKAGES="$SCRATCH/packages"
cat > NuGet.config <<CONFIG
<configuration><packageSources><clear /><add key="local" value="$ROOT/out/bin/Release/nupkgs" /><add key="nuget" value="https://api.nuget.org/v3/index.json" /></packageSources></configuration>
CONFIG
cat > JsonNullableGenerics.gsproj <<PROJECT
<Project Sdk="Gsharp.NET.Sdk/$VERSION"><PropertyGroup><TargetFramework>net11.0</TargetFramework><OutputType>Exe</OutputType></PropertyGroup></Project>
PROJECT
cat > Program.gs <<'SOURCE'
package Repro

import System
import System.Collections.Generic
import System.Text.Json
import System.Text.Json.Serialization

class Holder {
    prop Values Dictionary[string, object?]? { get; set; }
    prop Nested Dictionary[string, List[string?]]? { get; set; }
}

@JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase)
@JsonSerializable(typeof(Holder))
@JsonSerializable(typeof(JsonElement))
partial class HolderContext : JsonSerializerContext {}

func Main() {
    let typeInfo = HolderContext.Default.Holder
    let json = "{\"values\":{\"missing\":null,\"text\":\"g\"},\"nested\":{\"sequence\":[\"a\",null]}}"
    let holder = JsonSerializer.Deserialize(json, typeInfo)!!
    Console.WriteLine(JsonSerializer.Serialize(holder, typeInfo))

    let nullHolder = JsonSerializer.Deserialize("{\"values\":null,\"nested\":null}", typeInfo)!!
    Console.WriteLine(JsonSerializer.Serialize(nullHolder, typeInfo))
}
SOURCE

# Keep the generated context's unrelated floating-documentation warning out of this behavioral check.
build=$(dotnet build JsonNullableGenerics.gsproj -c Release -p:NoWarn=GS0227 -v:q 2>&1) || { printf '%s\n' "$build"; exit 1; }
if [[ "$build" == *SYSLIB1225* || "$build" == *CS8785* ]]; then
    printf '%s\n' "$build"
    exit 1
fi
output=$(dotnet run --project JsonNullableGenerics.gsproj -c Release --no-build --no-restore)
expected='{"values":{"missing":null,"text":"g"},"nested":{"sequence":["a",null]}}'
[[ "$output" == "$expected"$'\n''{"values":null,"nested":null}' ]] || { printf 'Unexpected JSON output:\n%s\n' "$output"; exit 1; }
echo 'Generated JSON context round-tripped a nullable generic dictionary property and null values.'
