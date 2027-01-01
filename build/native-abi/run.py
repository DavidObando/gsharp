"""Run the C# / CoreCLR interop decision probes without building gsc."""

import importlib
from pathlib import Path
import sys

from support import ROOT


def main() -> None:
    if sys.platform != "win32":
        import resource

        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    directory = Path(__file__).resolve().parent
    available = {path.stem: path for path in directory.glob("issue*.py")}
    selected = sys.argv[1:] or sorted(available)
    if not selected or any(name not in available for name in selected):
        raise SystemExit(f"Select from: {', '.join(available)}")
    for name in selected:
        out = ROOT / "out" / "artifacts" / "native-abi" / name
        print(f"Running {name}", flush=True)
        importlib.import_module(name).run(out)


if __name__ == "__main__":
    main()
