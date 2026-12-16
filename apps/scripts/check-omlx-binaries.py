"""List signable arm64 code and check each binary's macOS floor and dependencies."""
import os
from pathlib import Path
import re
import subprocess
import sys

root = Path(sys.argv[1])
floor = int(sys.argv[2])
if floor not in (15, 26):
    raise SystemExit("Expected macOS 15 or 26")
failed = False
count = 0


def check(path):
    def otool(flag):
        return subprocess.check_output(["otool", "-arch", "arm64", flag, path], text=True)

    info = otool("-l")
    match = re.search(r"cmd LC_BUILD_VERSION\s+cmdsize \d+\s+platform (?:1|MACOS)\s+minos ([\d.]+)", info)
    if not match:
        match = re.search(r"cmd LC_VERSION_MIN_MACOSX\s+cmdsize \d+\s+version ([\d.]+)", info)
    if not match:
        raise ValueError("missing arm64 macOS load commands")
    if tuple(map(int, match[1].split("."))) > (floor, 2 if floor == 26 else 0, 0):
        raise ValueError(f"requires macOS {match[1]}")
    for name in re.findall(r"cmd LC_RPATH\s+cmdsize \d+\s+path (.*?) \(offset", info):
        validate(name)
    # LC_ID_DYLIB is a library identifier, not a dependency.
    for line in otool("-L").splitlines()[2 if "cmd LC_ID_DYLIB" in info else 1:]:
        validate(line.strip().split(" (compatibility version")[0])


def validate(name):
    if name in ("@executable_path", "@loader_path"):
        return
    if not name.startswith(("/usr/lib/", "/System/Library/", "@rpath/", "@loader_path/", "@executable_path/")):
        raise ValueError(f"nonportable load path {name}")


# file(1) distinguishes fat Mach-O files from Java classes with the same magic.
for directory, _, names in os.walk(root):
    for name in sorted(names):
        path = Path(directory) / name
        if path.is_symlink():
            continue
        with path.open("rb") as stream:
            magic = stream.read(4).hex()
        if magic not in {"cafebabe", "cafebabf", "bebafeca", "bfbafeca", "cffaedfe", "cefaedfe", "feedface", "feedfacf"}:
            continue
        if not subprocess.check_output(["file", "-b", path]).startswith(b"Mach-O"):
            continue
        try:
            check(path)
        except (ValueError, subprocess.CalledProcessError) as error:
            print(f"{path}: {error}", file=sys.stderr)
            failed = True
        print(path)
        count += 1
print(f"Checked {count} Mach-O files", file=sys.stderr)
if not count or failed:
    sys.exit(1)
