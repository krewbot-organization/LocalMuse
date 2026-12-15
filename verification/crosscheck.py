"""Replay exported SMT-LIB formulas with cvc5, independently of z3py."""

import cvc5 as c
from pathlib import Path


def run(file):
    tm = c.TermManager()
    s = c.Solver(tm)
    s.setLogic("ALL")
    s.setOption("arrays-exp", "true")
    s.setOption("tlimit-per", "15000")
    p = c.InputParser(s)
    p.setFileInput(c.InputLanguage.SMT_LIB_2_6, str(file))
    answer = []
    while True:
        command = p.nextCommand()
        if command.isNull():
            break
        out = command.invoke(s, p.getSymbolManager()).strip()
        if out:
            answer.append(out)
    if answer != ["unsat"]:
        raise RuntimeError((str(file), answer))


files = sorted(Path("smt").glob("*.smt2"))
if not files or [f.stem for f in files] != sorted(
    Path("manifest.txt").read_text().splitlines(), key=lambda x: x + ".smt2"
):
    raise RuntimeError("Query list disagrees with generator")
for f in files:
    run(f)
print("cvc5", c.__version__, len(files), "UNSAT")
