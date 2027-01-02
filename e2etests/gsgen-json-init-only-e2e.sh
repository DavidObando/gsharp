#!/usr/bin/env bash
# Issue #7304: a generated JSON context sets init-only properties and
# positional data class parameters through '@UnsafeAccessor' functions (#7304, #7420).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [[ "${GSHARP_E2E_SDK_PACKED:-}" != "1" ]]; then
    dotnet build "$ROOT/src/Sdk/Gsharp.NET.Sdk/Gsharp.NET.Sdk.gsproj" -c Release -graph -v:q
fi
PACKAGE=$(ls -t "$ROOT"/out/bin/Release/nupkgs/Gsharp.NET.Sdk.[0-9]*.nupkg | head -1)
VERSION="${PACKAGE##*Gsharp.NET.Sdk.}"
VERSION="${VERSION%.nupkg}"

SCRATCH="$ROOT/out/artifacts/gsgen-json-init-only-$$"
[[ ! -e "$SCRATCH" ]] || { echo "Scratch directory already exists: $SCRATCH"; exit 1; }
mkdir -p "$SCRATCH"
trap 'rm -rf "$SCRATCH"' EXIT
cd "$SCRATCH"
printf '<Project />\n' > Directory.Build.props
printf '<Project />\n' > Directory.Build.targets
export NUGET_PACKAGES="$SCRATCH/packages"
cat > NuGet.config <<CONFIG
<configuration><packageSources><clear /><add key="local" value="$ROOT/out/bin/Release/nupkgs" /><add key="nuget" value="https://api.nuget.org/v3/index.json" /></packageSources></configuration>
CONFIG
cat > InitOnly.gsproj <<PROJECT
<Project Sdk="Gsharp.NET.Sdk/$VERSION"><PropertyGroup><TargetFramework>net11.0</TargetFramework><OutputType>Exe</OutputType><Nullable>enable</Nullable></PropertyGroup></Project>
PROJECT
cat > Program.gs <<'SOURCE'
package App

import System
import System.Text.Json
import System.Text.Json.Serialization

class InitOnly {
    prop Name string? { get; init; }
    prop Count int32 { get; init; }
}

data class Positional(Name string, Count int32)

// An init-only slice with nullable elements, alone and beside a sibling that differs only in element nullability (#7420).
class LoneSlice {
    prop A []string? { get; init; }
}

class MixedSlices {
    prop A []string? { get; init; }
    prop B []string { get; init; }
    prop C []?object? { get; init; }
    prop D []?string? { get; init; }
}

// A generic accessor keeps the declaring type's '[]T' signature (#7420).
class Box[T class] {
    prop A []T? { get; init; }
}

class Plain[T] {
    prop A []T { get; init; }
}

@JsonSerializable(typeof(InitOnly))
@JsonSerializable(typeof(Positional))
@JsonSerializable(typeof(LoneSlice))
@JsonSerializable(typeof(MixedSlices))
@JsonSerializable(typeof(Box[string]))
@JsonSerializable(typeof(Plain[string?]))
partial class ReproContext : JsonSerializerContext {
}

func Main() {
    let initInfo = ReproContext.Default.InitOnly
    let initJson = JsonSerializer.Serialize(InitOnly{Name: "a", Count: 1}, initInfo)
    Console.WriteLine(initJson)
    let initBack = JsonSerializer.Deserialize("{\"Name\":\"b\",\"Count\":2}", initInfo)!!
    Console.WriteLine("${initBack.Name}|${initBack.Count}")

    let positionalInfo = ReproContext.Default.Positional
    let positionalJson = JsonSerializer.Serialize(Positional("c", 3), positionalInfo)
    Console.WriteLine(positionalJson)
    let positionalBack = JsonSerializer.Deserialize("{\"Name\":\"d\",\"Count\":4}", positionalInfo)!!
    Console.WriteLine("${positionalBack.Name}|${positionalBack.Count}")

    let loneInfo = ReproContext.Default.LoneSlice
    Console.WriteLine(JsonSerializer.Serialize(JsonSerializer.Deserialize("{\"A\":[null,\"x\"]}", loneInfo)!!, loneInfo))

    let mixedInfo = ReproContext.Default.MixedSlices
    let mixed = "{\"A\":[null],\"B\":[\"b\"],\"C\":[null],\"D\":[null]}"
    Console.WriteLine(JsonSerializer.Serialize(JsonSerializer.Deserialize(mixed, mixedInfo)!!, mixedInfo))

    let boxInfo = ReproContext.Default.BoxString
    Console.WriteLine(JsonSerializer.Serialize(JsonSerializer.Deserialize("{\"A\":[null,\"x\"]}", boxInfo)!!, boxInfo))

    let plainInfo = ReproContext.Default.PlainString
    Console.WriteLine(JsonSerializer.Serialize(JsonSerializer.Deserialize("{\"A\":[null,\"y\"]}", plainInfo)!!, plainInfo))
}
SOURCE

build=$(dotnet build InitOnly.gsproj -c Release -v:q 2>&1) || { printf '%s\n' "$build"; exit 1; }
output=$(dotnet run --project InitOnly.gsproj -c Release --no-build --no-restore)
expected='{"Name":"a","Count":1}'$'\n''b|2'$'\n''{"Name":"c","Count":3}'$'\n''d|4'
expected+=$'\n''{"A":[null,"x"]}'
expected+=$'\n''{"A":[null],"B":["b"],"C":[null],"D":[null]}'
expected+=$'\n''{"A":[null,"x"]}'
expected+=$'\n''{"A":[null,"y"]}'
[[ "$output" == "$expected" ]] || { printf 'Unexpected JSON output:\n%s\n' "$output"; exit 1; }
echo 'Generated JSON context round-tripped init-only properties and positional data class parameters.'
