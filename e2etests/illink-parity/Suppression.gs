// Suppression: UnconditionalSuppressMessage is in the IL and silences both
// copies; a RequiresUnreferencedCode scope reports nothing inside it;
// @SuppressDiagnostic (ADR-0175) silences only the build-time copy, so
// ILLink still reports at publish.
package Parity

import System
import System.Diagnostics.CodeAnalysis

@UnconditionalSuppressMessage("Trimming", "IL2067")
func CreateSuppressed(t Type) object? -> Activator.CreateInstance(t)

@RequiresUnreferencedCode("Creates an arbitrary type.")
func CreateRequiring(t Type) object? -> Activator.CreateInstance(t)

@SuppressDiagnostic("IL2067")
func CreateBuildSuppressed(t Type) object? -> Activator.CreateInstance(t) // illink: IL2067
