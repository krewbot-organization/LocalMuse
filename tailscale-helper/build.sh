#!/bin/sh
# Builds the embedded Tailscale helper. cgo is off: it's only needed for client certificates, which we don't use.
# Usage: build.sh [output path]   (default: krewbot-tailscale next to this script; GOARCH picks the chip,
# e.g. GOARCH=amd64 for Intel Macs)
set -e
out="$1"
case "$out" in "" | /*) ;; *) out="$PWD/$out" ;; esac
cd "$(dirname "$0")"
out="${out:-$PWD/krewbot-tailscale}"
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "$out" .
ls -la "$out"
