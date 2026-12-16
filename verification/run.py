"""Run all formal checks from a fresh workspace. Does not read user or app data."""

from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parent


def run(name, *args):
    subprocess.run([sys.executable, "-B", ROOT / name, *args], cwd=out, check=True)


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Enable assertions (no -O)")
    with tempfile.TemporaryDirectory() as out:
        run("prove.py", "--smt")
        run("crosscheck.py")
        run("witnesses.py")
        run("examples.py")
        models = sorted((ROOT / "models").glob("*.py"))
        required = {"clients", "directory", "discovery", "grants", "interrupted", "replacement", "reports", "requests", "shared_page", "turn_stop", "worker"}
        if missing := required - {m.stem for m in models}:
            raise RuntimeError(f"Missing event models: {missing}")
        for model in models:
            print(model.name, flush=True)
            run(model)
