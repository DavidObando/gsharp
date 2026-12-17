// <copyright file="SourcePathMapper.cs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis.Emit

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Text

/// Parses Roslyn-compatible `/pathmap:` specifications and remaps source path
/// prefixes for deterministic Portable PDB document names (#6577).
internal shared class SourcePathMapper {
    /// Parses a comma-separated list of `K=V` path mappings where `,,` escapes
    /// a literal comma and `==` escapes a literal equals sign. Empty segments
    /// (such as a trailing comma produced by MSBuild property concatenation)
    /// are ignored; any non-empty segment must contain a non-empty key, one
    /// unescaped `=`, and a non-empty value.
    func TryParsePathMap(raw string?, out entries List[KeyValuePair[string, string]], out error string?) bool {
        entries = List[KeyValuePair[string, string]]()
        error = nil
        if string.IsNullOrEmpty(raw) {
            error = "/pathmap requires <source>=<target> entries."
            return false
        }
        let key = StringBuilder()
        let value = StringBuilder()
        var inValue = false
        var i = 0
        while i < raw.Length {
            let c = raw[i]
            if c == ',' {
                if i + 1 < raw.Length && raw[i + 1] == ',' {
                    if inValue {
                        value.Append(',')
                    } else {
                        key.Append(',')
                    }
                    i += 2
                    continue
                }
                if !inValue {
                    if key.Length > 0 {
                        error = "/pathmap entry '${key}' is missing '='; expected <source>=<target>."
                        return false
                    }
                    i++
                    continue
                }
                if key.Length == 0 || value.Length == 0 {
                    error = "/pathmap requires non-empty <source>=<target> entries."
                    return false
                }
                entries.Add(KeyValuePair[string, string](key.ToString(), value.ToString()))
                key.Clear()
                value.Clear()
                inValue = false
                i++
                continue
            }
            if c == '=' {
                if i + 1 < raw.Length && raw[i + 1] == '=' {
                    if inValue {
                        value.Append('=')
                    } else {
                        key.Append('=')
                    }
                    i += 2
                    continue
                }
                if inValue {
                    error = "/pathmap entry '${key}=${value}=' contains an unescaped '='; escape literal '=' as '=='."
                    return false
                }
                inValue = true
                i++
                continue
            }
            if inValue {
                value.Append(c)
            } else {
                key.Append(c)
            }
            i++
        }
        if inValue {
            if key.Length == 0 || value.Length == 0 {
                error = "/pathmap requires non-empty <source>=<target> entries."
                return false
            }
            entries.Add(KeyValuePair[string, string](key.ToString(), value.ToString()))
        } else if key.Length > 0 {
            error = "/pathmap entry '${key}' is missing '='; expected <source>=<target>."
            return false
        }
        if entries.Count == 0 {
            error = "/pathmap requires at least one <source>=<target> entry."
            return false
        }
        return true
    }

    /// Remaps [`path`](paramref) using the longest matching directory prefix in
    /// [`pathMap`](paramref). Ties are broken by first occurrence. Mapped paths
    /// use forward slashes (`/`) for platform-independent PDB output.
    func MapPath(path string, pathMap ImmutableArray[KeyValuePair[string, string]]) string {
        if string.IsNullOrEmpty(path) || pathMap.IsDefaultOrEmpty {
            return path
        }
        let normalizedPath = path.Replace('\\', '/')
        let comparison = if OperatingSystem.IsWindows() {
            StringComparison.OrdinalIgnoreCase
        } else {
            StringComparison.Ordinal
        }
        var bestIndex = -1
        var bestPrefixLength = -1
        var bestRemainderStart = 0
        for var i = 0; i < pathMap.Length; i++ {
            let entry = pathMap[i]
            if string.IsNullOrEmpty(entry.Key) {
                continue
            }
            let normalizedKey = NormalizePrefixKey(entry.Key)
            if !MatchesPrefix(normalizedPath, normalizedKey, comparison, out var remainderStart) {
                continue
            }
            if normalizedKey.Length > bestPrefixLength {
                bestPrefixLength = normalizedKey.Length
                bestIndex = i
                bestRemainderStart = remainderStart
            }
        }
        if bestIndex < 0 {
            return path
        }
        let mappedPrefix = pathMap[bestIndex].Value.Replace('\\', '/')
        if bestRemainderStart >= normalizedPath.Length {
            return mappedPrefix
        }
        let remainder = normalizedPath.Substring(bestRemainderStart)
        if mappedPrefix.EndsWith("/", StringComparison.Ordinal) {
            return mappedPrefix + remainder
        }
        return mappedPrefix + "/" + remainder
    }

    private func NormalizePrefixKey(key string) string {
        let normalized = key.Replace('\\', '/')
        var end = normalized.Length
        while end > 1 && normalized[end - 1] == '/' {
            // Keep drive root "C:/" intact if trimming would leave "C:".
            if end == 3 && normalized[1] == ':' {
                break
            }
            end--
        }
        return if end == normalized.Length {
            normalized
        } else {
            normalized.Substring(0, end)
        }
    }

    private func MatchesPrefix(
        normalizedPath string,
        normalizedKey string,
        comparison StringComparison,
        out remainderStart int32
    ) bool {
        remainderStart = 0
        if !normalizedPath.StartsWith(normalizedKey, comparison) {
            return false
        }
        if normalizedKey.EndsWith("/", StringComparison.Ordinal) {
            remainderStart = normalizedKey.Length
            return true
        }
        if normalizedPath.Length == normalizedKey.Length {
            remainderStart = normalizedPath.Length
            return true
        }
        if normalizedPath[normalizedKey.Length] == '/' {
            remainderStart = normalizedKey.Length + 1
            return true
        }
        return false
    }
}
