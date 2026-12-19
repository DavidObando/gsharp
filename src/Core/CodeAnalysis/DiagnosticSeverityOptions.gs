// <copyright file="DiagnosticSeverityOptions.gs" company="GSharp">
// Copyright (C) GSharp Authors. All rights reserved.
// </copyright>

package GSharp.Core.CodeAnalysis

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Text

/// Immutable build-equivalent severity configuration for compiler and analyzer diagnostics (issue #6277).
/// Applies per-diagnostic overrides (`.editorconfig` and `/gsdiag:`), hidden-diagnostic filtering,
/// `/nowarn:`, `/warnaserror+:`, `/warnaserror`, and `/warnaserror-:` in the exact order used by `gsc`.
class DiagnosticSeverityOptions {
    /// Initializes a new instance of the (cref:DiagnosticSeverityOptions) class with default settings.
    convenience init() {
        init(
            treatWarningsAsErrors: false,
            includeHidden: false,
            specificDiagnosticOptions: ImmutableDictionary.Create[string, ReportDiagnostic](
                StringComparer.OrdinalIgnoreCase
            ),
            noWarn: ImmutableHashSet.Create[string](StringComparer.OrdinalIgnoreCase),
            warningsAsErrors: ImmutableHashSet.Create[string](StringComparer.OrdinalIgnoreCase),
            warningsNotAsErrors: ImmutableHashSet.Create[string](StringComparer.OrdinalIgnoreCase)
        )
    }

    /// Initializes a new instance of the (cref:DiagnosticSeverityOptions) class.
    /// @param treatWarningsAsErrors `true` to promote remaining warnings to errors.
    /// @param includeHidden `true` to keep hidden diagnostics; `false` to omit them like `gsc`.
    /// @param specificDiagnosticOptions Per-diagnostic severity overrides.
    /// @param noWarn Diagnostic IDs suppressed when at warning severity.
    /// @param warningsAsErrors Diagnostic IDs promoted from warning to error.
    /// @param warningsNotAsErrors Diagnostic IDs kept as warnings under global promotion.
    init(
        treatWarningsAsErrors bool,
        includeHidden bool,
        specificDiagnosticOptions ImmutableDictionary[string, ReportDiagnostic]?,
        noWarn ImmutableHashSet[string]?,
        warningsAsErrors ImmutableHashSet[string]?,
        warningsNotAsErrors ImmutableHashSet[string]?
    ) {
        TreatWarningsAsErrors = treatWarningsAsErrors
        IncludeHidden = includeHidden
        SpecificDiagnosticOptions = NormalizeOverrides(specificDiagnosticOptions)
        NoWarn = NormalizeIdSet(noWarn)
        WarningsAsErrors = NormalizeIdSet(warningsAsErrors)
        WarningsNotAsErrors = NormalizeIdSet(warningsNotAsErrors)
    }

    /// Gets a value indicating whether warnings promote to errors globally.
    prop TreatWarningsAsErrors bool {
        get;
    }

    /// Gets a value indicating whether diagnostics with (cref:DiagnosticSeverity.Hidden) stay in the result.
    prop IncludeHidden bool {
        get;
    }

    /// Gets per-diagnostic overrides from `.editorconfig` or `/gsdiag:`.
    prop SpecificDiagnosticOptions ImmutableDictionary[string, ReportDiagnostic] {
        get;
    }

    /// Gets the diagnostic IDs suppressed when at warning severity (`/nowarn:`).
    prop NoWarn ImmutableHashSet[string] {
        get;
    }

    /// Gets the diagnostic IDs promoted from warning to error (`/warnaserror+:`).
    prop WarningsAsErrors ImmutableHashSet[string] {
        get;
    }

    /// Gets the diagnostic IDs excluded from global warning promotion (`/warnaserror-:`).
    prop WarningsNotAsErrors ImmutableHashSet[string] {
        get;
    }

    /// Returns a copy with (cref:TreatWarningsAsErrors) set to [`value`](paramref).
    /// @param value The new global warning-promotion flag.
    /// @returns A copy with the updated setting.
    func WithTreatWarningsAsErrors(value bool) DiagnosticSeverityOptions {
        if value == TreatWarningsAsErrors {
            return this
        }
        return DiagnosticSeverityOptions(
            value,
            IncludeHidden,
            SpecificDiagnosticOptions,
            NoWarn,
            WarningsAsErrors,
            WarningsNotAsErrors
        )
    }

    /// Returns a copy with (cref:IncludeHidden) set to [`value`](paramref).
    /// @param value `true` to keep hidden diagnostics; `false` to omit them.
    /// @returns A copy with the updated setting.
    func WithIncludeHidden(value bool) DiagnosticSeverityOptions {
        if value == IncludeHidden {
            return this
        }
        return DiagnosticSeverityOptions(
            TreatWarningsAsErrors,
            value,
            SpecificDiagnosticOptions,
            NoWarn,
            WarningsAsErrors,
            WarningsNotAsErrors
        )
    }

    /// Returns a copy whose (cref:SpecificDiagnosticOptions) are replaced by [`options`](paramref).
    /// @param options The per-diagnostic severity overrides.
    /// @returns A copy with the updated overrides.
    func WithSpecificDiagnosticOptions(
        options IEnumerable[KeyValuePair[string, ReportDiagnostic]]
    ) DiagnosticSeverityOptions {
        ArgumentNullException.ThrowIfNull(options, paramName: "options")
        let builder = ImmutableDictionary.CreateBuilder[string, ReportDiagnostic](StringComparer.OrdinalIgnoreCase)
        for pair in options {
            let id = NormalizeDiagnosticId(pair.Key)
            if id.Length > 0 {
                builder[id] = pair.Value
            }
        }
        return DiagnosticSeverityOptions(
            TreatWarningsAsErrors,
            IncludeHidden,
            builder.ToImmutable(),
            NoWarn,
            WarningsAsErrors,
            WarningsNotAsErrors
        )
    }

    /// Returns a copy with one per-diagnostic override added or replaced.
    /// @param diagnosticId The diagnostic ID to configure.
    /// @param report The configured report action.
    /// @returns A copy with the updated override.
    func WithDiagnosticOption(diagnosticId string, report ReportDiagnostic) DiagnosticSeverityOptions {
        ArgumentNullException.ThrowIfNull(diagnosticId, paramName: "diagnosticId")
        let id = NormalizeDiagnosticId(diagnosticId)
        if id.Length == 0 {
            throw ArgumentException("The diagnostic ID cannot be empty.", "diagnosticId")
        }
        return DiagnosticSeverityOptions(
            TreatWarningsAsErrors,
            IncludeHidden,
            SpecificDiagnosticOptions.SetItem(id, report),
            NoWarn,
            WarningsAsErrors,
            WarningsNotAsErrors
        )
    }

    /// Returns a copy whose (cref:NoWarn) set is replaced by [`diagnosticIds`](paramref).
    /// @param diagnosticIds The warning IDs to suppress.
    /// @returns A copy with the updated set.
    func WithNoWarn(diagnosticIds IEnumerable[string]) DiagnosticSeverityOptions {
        ArgumentNullException.ThrowIfNull(diagnosticIds, paramName: "diagnosticIds")
        return DiagnosticSeverityOptions(
            TreatWarningsAsErrors,
            IncludeHidden,
            SpecificDiagnosticOptions,
            NormalizeIdEnumerable(diagnosticIds),
            WarningsAsErrors,
            WarningsNotAsErrors
        )
    }

    /// Returns a copy whose (cref:WarningsAsErrors) set is replaced by [`diagnosticIds`](paramref).
    /// @param diagnosticIds The warning IDs to promote to errors.
    /// @returns A copy with the updated set.
    func WithWarningsAsErrors(diagnosticIds IEnumerable[string]) DiagnosticSeverityOptions {
        ArgumentNullException.ThrowIfNull(diagnosticIds, paramName: "diagnosticIds")
        return DiagnosticSeverityOptions(
            TreatWarningsAsErrors,
            IncludeHidden,
            SpecificDiagnosticOptions,
            NoWarn,
            NormalizeIdEnumerable(diagnosticIds),
            WarningsNotAsErrors
        )
    }

    /// Returns a copy whose (cref:WarningsNotAsErrors) set is replaced by [`diagnosticIds`](paramref).
    /// @param diagnosticIds The warning IDs excluded from global promotion.
    /// @returns A copy with the updated set.
    func WithWarningsNotAsErrors(diagnosticIds IEnumerable[string]) DiagnosticSeverityOptions {
        ArgumentNullException.ThrowIfNull(diagnosticIds, paramName: "diagnosticIds")
        return DiagnosticSeverityOptions(
            TreatWarningsAsErrors,
            IncludeHidden,
            SpecificDiagnosticOptions,
            NoWarn,
            WarningsAsErrors,
            NormalizeIdEnumerable(diagnosticIds)
        )
    }

    /// Returns a copy with `.editorconfig` diagnostic overrides from [`projectDirectory`](paramref) layered on top.
    /// @param projectDirectory The project directory where the `.editorconfig` chain starts.
    /// @returns A copy with the `.editorconfig` overrides applied.
    func WithEditorConfig(projectDirectory string) DiagnosticSeverityOptions {
        ArgumentNullException.ThrowIfNull(projectDirectory, paramName: "projectDirectory")
        let editorOverrides = ReadEditorConfigSeverities(projectDirectory)
        if editorOverrides.Count == 0 {
            return this
        }
        let builder = SpecificDiagnosticOptions.ToBuilder()
        for pair in editorOverrides {
            builder[pair.Key] = pair.Value
        }
        return DiagnosticSeverityOptions(
            TreatWarningsAsErrors,
            IncludeHidden,
            builder.ToImmutable(),
            NoWarn,
            WarningsAsErrors,
            WarningsNotAsErrors
        )
    }

    /// Tests whether [`diagnosticId`](paramref) has an explicit non-suppressed override.
    /// @param diagnosticId The diagnostic ID to inspect.
    /// @returns `true` when an override enables the rule; otherwise `false`.
    func IsExplicitlyEnabled(diagnosticId string) bool {
        if string.IsNullOrEmpty(diagnosticId) {
            return false
        }
        return SpecificDiagnosticOptions.TryGetValue(diagnosticId, out var report) &&
            report != ReportDiagnostic.Default &&
            report != ReportDiagnostic.Suppress
    }

    /// Returns true when an attribute use-site diagnostic is disabled by global configuration.
    internal func SuppressesAttributeUseSite(diagnosticId string) bool {
        if SpecificDiagnosticOptions.TryGetValue(diagnosticId, out var report) && report == ReportDiagnostic.Suppress {
            return true
        }
        return NoWarn.Contains(diagnosticId)
    }

    /// Computes the effective severity of [`diagnostic`](paramref) under this configuration.
    /// Returns `null` when suppressed by `none` or `/nowarn:`.
    /// Returns (cref:DiagnosticSeverity.Hidden) for hidden diagnostics even when (cref:IncludeHidden) is `false`.
    /// @param diagnostic The diagnostic to evaluate.
    /// @returns The effective severity, or `null` when suppressed.
    func GetEffectiveSeverity(diagnostic Diagnostic) DiagnosticSeverity? {
        ArgumentNullException.ThrowIfNull(diagnostic, paramName: "diagnostic")
        let id = diagnostic.Id
        var severity = diagnostic.Severity
        if SpecificDiagnosticOptions.TryGetValue(id, out var report) {
            switch report {
                case ReportDiagnostic.Suppress {
                    return nil
                }
                case ReportDiagnostic.Hidden {
                    severity = DiagnosticSeverity.Hidden
                }
                case ReportDiagnostic.Info {
                    severity = DiagnosticSeverity.Info
                }
                case ReportDiagnostic.Warn {
                    severity = DiagnosticSeverity.Warning
                }
                case ReportDiagnostic.Error {
                    severity = DiagnosticSeverity.Error
                }
                default { }
            }
        }
        if severity == DiagnosticSeverity.Hidden {
            return DiagnosticSeverity.Hidden
        }
        if NoWarn.Contains(id) &&
            (severity == DiagnosticSeverity.Warning || diagnostic.Descriptor?.Category == "AttributeUseSite") {
            return nil
        }
        if severity == DiagnosticSeverity.Warning && WarningsAsErrors.Contains(id) {
            severity = DiagnosticSeverity.Error
        }
        // GS9100 is advisory under global promotion. Explicit promotion still applies above.
        if severity == DiagnosticSeverity.Warning && TreatWarningsAsErrors && !string.Equals(
            id,
            "GS9100",
            StringComparison.OrdinalIgnoreCase
        ) &&
            !WarningsNotAsErrors.Contains(id) {
            severity = DiagnosticSeverity.Error
        }
        return severity
    }

    /// Applies this severity configuration to [`diagnostic`](paramref).
    /// Returns `null` when suppressed or when hidden while (cref:IncludeHidden) is `false`.
    /// @param diagnostic The diagnostic to filter and promote.
    /// @returns The configured diagnostic, or `null` when omitted.
    func Apply(diagnostic Diagnostic) Diagnostic? {
        let effective = GetEffectiveSeverity(diagnostic)
        if effective == nil {
            return nil
        }
        if effective == DiagnosticSeverity.Hidden && !IncludeHidden {
            return nil
        }
        return diagnostic.WithSeverity(effective)
    }

    /// Applies this severity configuration to every diagnostic in [`diagnostics`](paramref).
    /// @param diagnostics The diagnostics to filter and promote.
    /// @returns The remaining diagnostics with effective severities, in input order.
    func Apply(diagnostics IEnumerable[Diagnostic]) ImmutableArray[Diagnostic] {
        ArgumentNullException.ThrowIfNull(diagnostics, paramName: "diagnostics")
        let builder = ImmutableArray.CreateBuilder[Diagnostic]()
        for diagnostic in diagnostics {
            let effective Diagnostic? = Apply(diagnostic)
            if effective != nil {
                builder.Add(effective)
            }
        }
        return builder.ToImmutable()
    }

    shared {
        /// Gets the default severity configuration (no overrides, warnings stay warnings, hidden omitted).
        let Default DiagnosticSeverityOptions = DiagnosticSeverityOptions()

        /// Reads `.editorconfig` `dotnet_diagnostic.<ID>.severity` overrides for [`projectDirectory`](paramref).
        /// Walks upward until `root = true` and applies root-first so nearer files override ancestors.
        /// Honors sections that apply to `.gs` files (`[*]`, `[*.gs]`, and brace lists containing `gs`).
        /// @param projectDirectory The project directory where the search starts.
        /// @returns Severity options populated from the `.editorconfig` chain.
        func FromEditorConfig(projectDirectory string) DiagnosticSeverityOptions {
            ArgumentNullException.ThrowIfNull(projectDirectory, paramName: "projectDirectory")
            let severities = ReadEditorConfigSeverities(projectDirectory)
            return Default.WithSpecificDiagnosticOptions(severities)
        }

        /// Parses `dotnet_diagnostic.<ID>.severity` entries from the lines of one `.editorconfig` file.
        /// @param lines The lines of the `.editorconfig` file.
        /// @returns Per-diagnostic overrides for sections that apply to `.gs` files.
        func ParseEditorConfigLines(lines IEnumerable[string]) ImmutableDictionary[string, ReportDiagnostic] {
            ArgumentNullException.ThrowIfNull(lines, paramName: "lines")
            let severities = Dictionary[string, ReportDiagnostic](StringComparer.OrdinalIgnoreCase)
            ParseEditorConfigLinesCore(lines, severities)
            return severities.ToImmutableDictionary(StringComparer.OrdinalIgnoreCase)
        }

        /// Parses `/gsdiag:`, `/nowarn:`, `/warnaserror`, `/warnaserror+:`, and `/warnaserror-:` switches
        /// from a sequence of compiler command-line arguments.
        /// @param arguments The tokenized compiler arguments.
        /// @returns The parsed severity configuration.
        func FromCommandLineArguments(arguments IEnumerable[string]) DiagnosticSeverityOptions {
            ArgumentNullException.ThrowIfNull(arguments, paramName: "arguments")
            let overrides = ImmutableDictionary.CreateBuilder[string, ReportDiagnostic](
                StringComparer.OrdinalIgnoreCase
            )
            let noWarn = ImmutableHashSet.CreateBuilder[string](StringComparer.OrdinalIgnoreCase)
            let warnAsError = ImmutableHashSet.CreateBuilder[string](StringComparer.OrdinalIgnoreCase)
            let warnNotAsError = ImmutableHashSet.CreateBuilder[string](StringComparer.OrdinalIgnoreCase)
            var treatAllWarningsAsErrors = false
            for raw in arguments {
                if string.IsNullOrEmpty(raw) || !IsSwitchToken(raw) {
                    continue
                }
                var body = raw.Substring(1)
                if body.StartsWith("-", StringComparison.Ordinal) {
                    body = body.Substring(1)
                }
                let separator = IndexOfSwitchValueSeparator(body)
                let name = if separator < 0 {
                    body
                } else {
                    body.Substring(0, separator)
                }
                let value = if separator < 0 {
                    string.Empty
                } else {
                    body.Substring(separator + 1)
                }
                switch name.ToLowerInvariant() {
                    case "gsdiag" {
                        for pair in value.Split(
                            []char{',', ';'},
                            StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries
                        ) {
                            let equalsIndex = pair.IndexOf('=')
                            if equalsIndex <= 0 || equalsIndex == pair.Length - 1 {
                                continue
                            }
                            let id = NormalizeDiagnosticId(pair.Substring(0, equalsIndex))
                            let report = ParseCommandLineSeverityValue(pair.Substring(equalsIndex + 1))
                            if id.Length > 0 && report != nil {
                                overrides[id] = report
                            }
                        }
                    }
                    case "nowarn" {
                        for id in ParseDiagnosticIdList(value) {
                            noWarn.Add(id)
                        }
                    }
                    case "warnaserror", "warnaserror+" {
                        if string.IsNullOrEmpty(value) {
                            treatAllWarningsAsErrors = true
                        } else {
                            for id in ParseDiagnosticIdList(value) {
                                warnAsError.Add(id)
                            }
                        }
                    }
                    case "warnaserror-" {
                        if string.IsNullOrEmpty(value) {
                            treatAllWarningsAsErrors = false
                        } else {
                            for id in ParseDiagnosticIdList(value) {
                                warnNotAsError.Add(id)
                            }
                        }
                    }
                    default { }
                }
            }
            return DiagnosticSeverityOptions(
                treatAllWarningsAsErrors,
                includeHidden: false,
                overrides.ToImmutable(),
                noWarn.ToImmutable(),
                warnAsError.ToImmutable(),
                warnNotAsError.ToImmutable()
            )
        }

        /// Reads an MSBuild-emitted compiler response file (`.rsp`) and extracts its severity switches.
        /// @param responseFilePath Path to the `.rsp` file.
        /// @returns The severity configuration recorded in the response file.
        func FromResponseFile(responseFilePath string) DiagnosticSeverityOptions {
            ArgumentNullException.ThrowIfNull(responseFilePath, paramName: "responseFilePath")
            let tokens = ReadResponseFileTokens(responseFilePath)
            return FromCommandLineArguments(tokens)
        }

        internal func ReadResponseFileTokens(responseFilePath string) List[string] {
            let tokens = List[string]()
            for line in File.ReadAllLines(responseFilePath) {
                let trimmed = line.Trim()
                if trimmed.Length == 0 || trimmed.StartsWith("#", StringComparison.Ordinal) {
                    continue
                }
                tokens.AddRange(TokenizeResponseFileLine(trimmed))
            }
            return tokens
        }

        internal func TokenizeResponseFileLine(line string) List[string] {
            let tokens = List[string]()
            if string.IsNullOrEmpty(line) {
                return tokens
            }
            let sb = StringBuilder()
            var inQuotes = false
            var hasToken = false
            for var i = 0; i < line.Length; i++ {
                let c = line[i]
                if c == '"' {
                    if inQuotes && i + 1 < line.Length && line[i + 1] == '"' {
                        sb.Append('"')
                        hasToken = true
                        i++
                    } else {
                        inQuotes = !inQuotes
                        hasToken = true
                    }
                } else if !inQuotes && char.IsWhiteSpace(c) {
                    if hasToken {
                        tokens.Add(sb.ToString())
                        sb.Clear()
                        hasToken = false
                    }
                } else {
                    sb.Append(c)
                    hasToken = true
                }
            }
            if hasToken {
                tokens.Add(sb.ToString())
            }
            return tokens
        }

        internal func ParseDiagnosticIdList(value string) sequence[string] {
            if string.IsNullOrWhiteSpace(value) {
                yield break
            }
            for raw in value.Split(
                []char{',', ';'},
                StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries
            ) {
                let normalized = NormalizeDiagnosticId(raw)
                if normalized.Length > 0 {
                    yield normalized
                }
            }
        }

        internal func NormalizeDiagnosticId(raw string) string {
            let trimmed = raw.Trim()
            if trimmed.Length == 0 {
                return string.Empty
            }
            if trimmed.StartsWith("GS", StringComparison.OrdinalIgnoreCase) {
                return trimmed.ToUpperInvariant()
            }
            if int32.TryParse(trimmed, out var num) {
                return "GS${num:D4}"
            }
            return trimmed
        }

        internal func ParseCommandLineSeverityValue(value string) ReportDiagnostic? ->
        switch value.Trim().ToLowerInvariant() {
            case "none": ReportDiagnostic.Suppress
            case "hidden" or "silent": ReportDiagnostic.Hidden
            case "info" or "suggestion": ReportDiagnostic.Info
            case "warning": ReportDiagnostic.Warn
            case "error": ReportDiagnostic.Error
            default: default(ReportDiagnostic?)
        }

        // Matches EditorConfigSeverityReader.MapSeverity in Gsharp.NET.Sdk so in-process reads
        // accept the exact same `.editorconfig` values as the build (ignoring `default`, `hidden`, `info`).
        private func ParseEditorConfigSeverityValue(value string) ReportDiagnostic? ->
        switch value.Trim().ToLowerInvariant() {
            case "none": ReportDiagnostic.Suppress
            case "silent": ReportDiagnostic.Hidden
            case "suggestion": ReportDiagnostic.Info
            case "warning": ReportDiagnostic.Warn
            case "error": ReportDiagnostic.Error
            default: default(ReportDiagnostic?)
        }

        internal func IsSwitchToken(arg string) bool {
            if arg.Length < 2 {
                return false
            }
            if arg[0] == '-' {
                return true
            }
            if arg[0] != '/' {
                return false
            }
            if arg.Length >= 2 && arg[1] == '/' {
                return false
            }
            let colon = arg.IndexOf(':')
            let slash = arg.IndexOf('/', 1)
            if slash >= 0 && (colon < 0 || slash < colon) {
                return false
            }
            return true
        }

        internal func IndexOfSwitchValueSeparator(body string) int32 {
            let colon = body.IndexOf(':')
            let equals = body.IndexOf('=')
            if colon < 0 {
                return equals
            }
            if equals < 0 {
                return colon
            }
            return Math.Min(colon, equals)
        }

        private func ReadEditorConfigSeverities(projectDirectory string) Dictionary[string, ReportDiagnostic] {
            let chain = List[string]()
            var directory DirectoryInfo? = DirectoryInfo(Path.GetFullPath(projectDirectory))
            while directory != nil {
                let candidate = Path.Combine(directory.FullName, ".editorconfig")
                if File.Exists(candidate) {
                    chain.Add(candidate)
                    if IsEditorConfigRoot(candidate) {
                        break
                    }
                }
                directory = directory.Parent
            }
            // Apply root-first so nearer files override ancestor entries.
            chain.Reverse()
            let severities = Dictionary[string, ReportDiagnostic](StringComparer.OrdinalIgnoreCase)
            for file in chain {
                try {
                    ParseEditorConfigLinesCore(File.ReadAllLines(file), severities)
                } catch (IOException) { }
            }
            return severities
        }

        private func IsEditorConfigRoot(editorConfigPath string) bool {
            try {
                for raw in File.ReadLines(editorConfigPath) {
                    let line = StripEditorConfigComment(raw)
                    if line.StartsWith("[", StringComparison.Ordinal) {
                        break
                    }
                    let (key, value) = SplitKeyValue(line)
                    if string.Equals(key, "root", StringComparison.OrdinalIgnoreCase) {
                        return string.Equals(value, "true", StringComparison.OrdinalIgnoreCase)
                    }
                }
            } catch (IOException) { }
            return false
        }

        private func ParseEditorConfigLinesCore(
            lines IEnumerable[string],
            severities Dictionary[string, ReportDiagnostic]
        ) {
            var sectionAppliesToGs = false
            for raw in lines {
                let line = StripEditorConfigComment(raw)
                if line.Length == 0 {
                    continue
                }
                if line.StartsWith("[", StringComparison.Ordinal) && line.EndsWith("]", StringComparison.Ordinal) {
                    sectionAppliesToGs = SectionAppliesToGs(line.Substring(1, line.Length - 2))
                    continue
                }
                if !sectionAppliesToGs {
                    continue
                }
                let (key, value) = SplitKeyValue(line)
                if key == nil || value == nil || !key.StartsWith(
                    "dotnet_diagnostic.",
                    StringComparison.OrdinalIgnoreCase
                ) ||
                    !key.EndsWith(".severity", StringComparison.OrdinalIgnoreCase) {
                    continue
                }
                let id = NormalizeDiagnosticId(
                    key.Substring(
                        "dotnet_diagnostic.".Length,
                        key.Length - "dotnet_diagnostic.".Length - ".severity".Length
                    )
                )
                if id.Length == 0 {
                    continue
                }
                let report = ParseEditorConfigSeverityValue(value)
                if report != nil {
                    severities[id] = report
                }
            }
        }

        private func SectionAppliesToGs(pattern string) bool {
            let trimmed = pattern.Trim()
            if trimmed == "*" || trimmed == "**" || trimmed == "**/*" {
                return true
            }
            let brace = trimmed.IndexOf('{')
            if brace >= 0 && trimmed.EndsWith("}", StringComparison.Ordinal) {
                return trimmed
                    .Substring(brace + 1, trimmed.Length - brace - 2)
                    .Split(',')
                    .Any((ext string) -> string.Equals(ext.Trim(), "gs", StringComparison.OrdinalIgnoreCase))
            }
            return trimmed.EndsWith(".gs", StringComparison.OrdinalIgnoreCase)
        }

        private func StripEditorConfigComment(line string) string {
            let comment = line.IndexOfAny([]char{'#', ';'})
            return (
                if comment >= 0 {
                    line.Substring(0, comment)
                } else {
                    line
                }
            ).Trim()
        }

        private func SplitKeyValue(line string)(Key string?, Value string?) {
            let equals = line.IndexOf('=')
            if equals <= 0 {
                return (nil, nil)
            }
            return (line.Substring(0, equals).Trim(), line.Substring(equals + 1).Trim())
        }

        private func NormalizeOverrides(source ImmutableDictionary[string, ReportDiagnostic]?) ImmutableDictionary[
            string,
            ReportDiagnostic
        ] {
            if source == nil || source.IsEmpty {
                return ImmutableDictionary.Create[string, ReportDiagnostic](StringComparer.OrdinalIgnoreCase)
            }
            let builder = ImmutableDictionary.CreateBuilder[string, ReportDiagnostic](StringComparer.OrdinalIgnoreCase)
            for pair in source {
                let id = NormalizeDiagnosticId(pair.Key)
                if id.Length > 0 {
                    builder[id] = pair.Value
                }
            }
            return builder.ToImmutable()
        }

        private func NormalizeIdSet(source ImmutableHashSet[string]?) ImmutableHashSet[string] {
            if source == nil || source.IsEmpty {
                return ImmutableHashSet.Create[string](StringComparer.OrdinalIgnoreCase)
            }
            return NormalizeIdEnumerable(source)
        }

        private func NormalizeIdEnumerable(source IEnumerable[string]) ImmutableHashSet[string] {
            let builder = ImmutableHashSet.CreateBuilder[string](StringComparer.OrdinalIgnoreCase)
            for raw in source {
                for id in ParseDiagnosticIdList(raw) {
                    builder.Add(id)
                }
            }
            return builder.ToImmutable()
        }
    }
}
