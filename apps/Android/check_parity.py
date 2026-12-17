"""Require a reviewed Android coverage entry for each iPhone UI test."""
import re
from pathlib import Path

root = Path(__file__).resolve().parent
swift = {
    f"{file.stem}.{name}"
    for file in (root.parent / "UITests/iOS").rglob("*.swift")
    for name in re.findall(r"^\s*func (test\w+)\(", file.read_text(), re.M)
}
phone = (root / "src/androidTest/java/com/krewbot/android/PhoneTest.kt").read_text()
cases = set(re.findall(r"@Test\s+fun (\w+)\(", phone))
script = (root / "smoke.ts").read_text()
scheduled = set(re.findall(r'"(\w+)"', script.split("for (const method of [")[1].split("]")[0]))
rows = re.findall(r"^\| `([\w.]+)` \| (\w+) \| (\w+) \| (.+) \|$", (root / "PARITY.md").read_text(), re.M)
listed = {key for key, *_ in rows}
if not swift or len(rows) != len(listed) or swift != listed:
    raise SystemExit(f"Update PARITY.md (missing {swift - listed}, obsolete {listed - swift}, check duplicates)")
if not cases or scheduled != cases:
    raise SystemExit(f"Update smoke.ts and PhoneTest.kt for {scheduled ^ cases}")
for key, status, test, note in rows:
    if status not in {"Covered", "Partial", "Gap"} or (status != "Gap" and test not in cases) or (status == "Gap" and test != "none"):
        raise SystemExit(f"Check Android evidence for {key}")
print(f"{len(rows)} iPhone scenarios inventoried, {len(cases)} Android journeys scheduled")
for state in ("Covered", "Partial", "Gap"):
    print(f"{state} {sum(status == state for _,status,_,_ in rows)}")
