#!/bin/bash
# Add a distinct main bundle for Metal before signing the reviewed standalone runtime.
# Usage: bundle-omlx-engine.sh RUNTIME_DIR
set -euo pipefail
cd "${1:?expected a standalone oMLX runtime directory}"
test -f bin/omlx && test -x bin/python3 || exit 1
bundle=KrewBotEngine.app
mkdir "$bundle"
mkdir -p "$bundle/Contents/MacOS"
exe="$bundle/Contents/MacOS/KrewBotEngine"
cp -L bin/python3 "$exe"
cat > "$bundle/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>KrewBotEngine</string>
<key>CFBundleIdentifier</key><string>com.krewbot.omlx.engine</string>
<key>CFBundleName</key><string>KrewBotEngine</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSBackgroundOnly</key><true/>
</dict></plist>
PLIST
# CPython must resolve the enclosing standalone runtime without PYTHONHOME or any user site.
"$exe" -I -B -c 'from pathlib import Path
import sys, omlx
root = Path.cwd()
if Path(sys.prefix).resolve() != root or not Path(omlx.__file__).resolve().is_relative_to(root):
    raise SystemExit("Engine must load the packaged Python and oMLX")'
