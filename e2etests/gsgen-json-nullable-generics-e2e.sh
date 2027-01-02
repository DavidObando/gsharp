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

// Each pair of sibling members shares one JSON contract, and differs only in nullability.
class Holder {
    prop Values Dictionary[string, object?]? { get; set; }
    prop Plain Dictionary[string, object]? { get; set; }
    prop ById Dictionary[int32, object?]? { get; set; }
    prop Nested Dictionary[string, List[string?]]? { get; set; }
    prop A List[string?]? { get; set; }
    prop B List[string]? { get; set; }
    prop Jagged []?List[string?]? { get; set; }
    prop Arrays Dictionary[string, []string?]? { get; set; }
}

class Constructed {
    prop Values Dictionary[string, object?]? { get; }
    prop A List[string?] { get; }
    prop B List[string] { get; }

    init(values Dictionary[string, object?]?, a List[string?], b List[string]) {
        Values = values
        A = a
        B = b
    }
}

// A get-only slice set through `init`, alone and beside a sibling that differs only in element nullability (#7360).
class Lone {
    prop A []string? { get; }

    init(a []string?) {
        A = a
    }
}

class Mixed {
    prop A []string? { get; }
    prop B []uint16 { get; }
    prop C []object { get; }
    prop D []?object? { get; }

    init(a []string?, b []uint16, c []object, d []?object?) {
        A = a
        B = b
        C = c
        D = d
    }
}

@JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase)
@JsonSerializable(typeof(Holder))
@JsonSerializable(typeof(Constructed))
@JsonSerializable(typeof(Lone))
@JsonSerializable(typeof(Mixed))
@JsonSerializable(typeof(JsonElement))
partial class HolderContext : JsonSerializerContext {}

func Main() {
    let typeInfo = HolderContext.Default.Holder
    let json = "{\"values\":{\"missing\":null},\"plain\":{\"text\":\"g\"},\"byId\":{\"1\":null},\"nested\":{\"s\":[\"a\",null]},\"a\":[null],\"b\":[\"x\"],\"jagged\":[[null]],\"arrays\":{\"k\":[null]}}"
    let holder = JsonSerializer.Deserialize(json, typeInfo)!!
    Console.WriteLine(JsonSerializer.Serialize(holder, typeInfo))

    let nulls = "{\"values\":null,\"plain\":null,\"byId\":null,\"nested\":null,\"a\":null,\"b\":null,\"jagged\":null,\"arrays\":null}"
    Console.WriteLine(JsonSerializer.Serialize(JsonSerializer.Deserialize(nulls, typeInfo)!!, typeInfo))

    let constructedInfo = HolderContext.Default.Constructed
    let constructed = "{\"values\":{\"missing\":null},\"a\":[null],\"b\":[\"x\"]}"
    Console.WriteLine(JsonSerializer.Serialize(JsonSerializer.Deserialize(constructed, constructedInfo)!!, constructedInfo))

    let loneInfo = HolderContext.Default.Lone
    Console.WriteLine(JsonSerializer.Serialize(JsonSerializer.Deserialize("{\"a\":[null,\"x\"]}", loneInfo)!!, loneInfo))

    let mixedInfo = HolderContext.Default.Mixed
    let mixed = "{\"a\":[null],\"b\":[1],\"c\":[\"o\"],\"d\":[null]}"
    Console.WriteLine(JsonSerializer.Serialize(JsonSerializer.Deserialize(mixed, mixedInfo)!!, mixedInfo))
}
SOURCE

# Keep the generated context's unrelated floating-documentation warning out of this behavioral check.
build=$(dotnet build JsonNullableGenerics.gsproj -c Release -p:NoWarn=GS0227 -v:q 2>&1) || { printf '%s\n' "$build"; exit 1; }
if [[ "$build" == *SYSLIB1225* || "$build" == *CS8785* ]]; then
    printf '%s\n' "$build"
    exit 1
fi
output=$(dotnet run --project JsonNullableGenerics.gsproj -c Release --no-build --no-restore)
expected='{"values":{"missing":null},"plain":{"text":"g"},"byId":{"1":null},"nested":{"s":["a",null]},"a":[null],"b":["x"],"jagged":[[null]],"arrays":{"k":[null]}}'
expected+=$'\n''{"values":null,"plain":null,"byId":null,"nested":null,"a":null,"b":null,"jagged":null,"arrays":null}'
expected+=$'\n''{"values":{"missing":null},"a":[null],"b":["x"]}'
expected+=$'\n''{"a":[null,"x"]}'
expected+=$'\n''{"a":[null],"b":[1],"c":["o"],"d":[null]}'
[[ "$output" == "$expected" ]] || { printf 'Unexpected JSON output:\n%s\n' "$output"; exit 1; }
echo 'Generated JSON context round-tripped members that differ only in nested nullability.'
