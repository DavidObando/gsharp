"""Verify the original Go counterpart displayed in the language bridge."""
from pathlib import Path
import subprocess

root = Path(__file__).resolve().parents[2]
expected = (root / "samples/WebsiteGo.golden").read_text().replace("\r\n", "\n")
result = subprocess.run(["go", "run", "."], cwd=root / "samples/GoBridge",
                        capture_output=True, text=True, timeout=300)
if result.returncode:
    raise RuntimeError(result.stdout + result.stderr)
output = result.stdout.replace("\r\n", "\n")
assert output == expected, output
assert not result.stderr, result.stderr
print("Verified the Go bridge counterpart.")
