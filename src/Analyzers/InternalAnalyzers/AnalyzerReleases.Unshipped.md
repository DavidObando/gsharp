### New Rules

Rule ID | Category | Severity | Notes
--------|----------|----------|-------
GSA0004 | GSharp.InternalAnalyzers | Warning | Emit caches keyed on symbols producing metadata references must include RemapScope
GSA0005 | GSharp.InternalAnalyzers | Warning | Preserve every member the base rewriter preserves when cloning a bound node
GSA0006 | GSharp.InternalAnalyzers | Warning | Walk StructSymbol.BaseClass through GetHierarchy() instead of by hand
GSA0007 | GSharp.InternalAnalyzers | Warning | Route CLR type conversions through the nullability funnel
GSA0008 | GSharp.InternalAnalyzers | Warning | Query nullability through TypeSymbol instead of testing wrapper types directly
GSA0009 | GSharp.InternalAnalyzers | Warning | Route translator nullability reads and decisions through NullabilityImportAdapter
GSA0010 | GSharp.InternalAnalyzers | Warning | Route translator type reads through EffectiveTypeResolver or audited raw-type escape hatches
GSA0011 | GSharp.InternalAnalyzers | Warning | Normalize program output before comparing it with a newline literal
GSA0012 | GSharp.InternalAnalyzers | Warning | Write newlines in the text of tests as '\n'
