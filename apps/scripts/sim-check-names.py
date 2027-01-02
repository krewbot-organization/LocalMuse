import json, re, shutil, sys
src, dst, name = sys.argv[1:]
for test in json.load(open(f"{src}/manifest.json")):
    for a in test["attachments"]:
        human = re.sub(r"_\d+_[0-9A-Fa-f-]{36}(?=\.\w+$)", "", a["suggestedHumanReadableName"])
        if human.startswith(("Screen_Recording", "Screen Recording", "Synthesized", "UI Snapshot", "UI_Snapshot")): continue
        shutil.copy(f"{src}/{a['exportedFileName']}", f"{dst}/{name}--{re.sub(r'[^A-Za-z0-9._-]', '_', human)}")
