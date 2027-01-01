# Native interop ABI evidence

The PR matrix runs the same standalone C# and native C probes on CoreCLR
on Linux, Windows, and macOS. These probes establish CLR behavior before
G# admits new interop signatures; passing them does not by itself change
G#'s compatibility rules.

Run all probes from the repository root with `python build/native-abi/run.py`,
or name one such as `issue6600`. The runner requires the pinned .NET SDK
and a native C compiler (`cc` on Unix or `cl` in a Visual Studio developer
shell). Generated source and binaries live under `out/artifacts/native-abi/`.

Set `GSHARP_ABI_GSC` to the built candidate `gsc.dll` to check G# as well.
The formatted-aggregate probe uses the same native functions for source
and imported G# structs, in both reference readers, and compares `in`
writes against C#.
