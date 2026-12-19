#!/bin/bash
# The voice call's echo and cutting-in rules on the real speech models (design §16), on an Apple Silicon Mac with
# no microphone or speaker: a scripted caller (`say`, the Samantha voice) talks to Parakeet in real time and the
# PocketTTS replies come back as echo. Prints each turn and trial, then PASS or FAIL (exit 1). About 5 minutes once
# built; the models (about 620 MB) download once into ~/Library/Caches/krewbot-voice-probe, or set
# KREWBOT_VOICE_MODELS to a folder that has them. Needs LibDataChannel built (apps/scripts/build-libdatachannel.sh).
#   apps/scripts/voice-synthetic-test.sh
set -euo pipefail
cd "$(dirname "$0")/../LocalMuseCore"
[ "$(uname -m)" = arm64 ] || { echo "voice-synthetic-test.sh: needs Apple Silicon (Parakeet runs on the Neural Engine)" >&2; exit 2; }
swift build -c release --product VoiceProbe
# Never hangs: stopped after 20 minutes.
perl -e 'alarm shift; exec @ARGV' 1200 .build/release/VoiceProbe
