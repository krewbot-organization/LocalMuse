#!/usr/bin/env python3
"""Writes the update feed (appcast.xml) KrewBot's Sparkle reads, for one published version (publish-update.yml).

Usage: make-appcast.py --tag v0.1.0-dev.8 --build 202611251200 --dmg-url https://…/KrewBot-v0.1.0-dev.8.dmg \
         --signature "sparkle:edSignature=\"…\" length=\"…\"" --notes notes.md [--min-macos 14.0] > appcast.xml

Only the newest version is listed: Sparkle needs nothing else. It compares --build (CFBundleVersion) with the running
app's; the shown version is the tag without its v ("0.1.0-dev.8"), as the app and its server say.
The notes are the GitHub release's Markdown, shown in the update window as simple HTML.
"""
import argparse
import email.utils
import html
import re
import sys


def inline(text: str) -> str:
    """Escaped text with **bold**, `code` and [links](https://…)."""
    out = html.escape(text, quote=False)
    out = re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", out)
    out = re.sub(r"`([^`]+)`", r"<code>\1</code>", out)
    out = re.sub(r"\[([^\]]+)\]\((https://[^)\s]+)\)", lambda m: f'<a href="{html.escape(m[2])}">{m[1]}</a>', out)
    return out


def notes_html(markdown: str) -> str:
    """The release notes up to the "---" before the download line (the rest is for the GitHub page)."""
    parts, items = [], []

    def flush() -> None:
        if items:
            parts.append("<ul>" + "".join(f"<li>{i}</li>" for i in items) + "</ul>")
            items.clear()

    for line in markdown.splitlines():
        line = line.rstrip()
        if line.strip() == "---":
            break
        if line.startswith("- ") or line.startswith("* "):
            items.append(inline(line[2:]))
            continue
        flush()
        if not line.strip():
            continue
        heading = re.match(r"#{1,6}\s+(.*)", line)
        parts.append(f"<h3>{inline(heading[1])}</h3>" if heading else f"<p>{inline(line)}</p>")
    flush()
    # Only headings (no changes listed, e.g. a rebuild): say something rather than an empty "What's new".
    if all(p.startswith("<h3>") for p in parts):
        return "<p>Fixes and improvements.</p>"
    return "\n".join(parts)


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--tag", required=True)
    p.add_argument("--build", required=True, help="the new app's CFBundleVersion")
    p.add_argument("--dmg-url", required=True)
    p.add_argument("--signature", required=True, help="sign_update's output")
    p.add_argument("--notes", required=True, help="a Markdown file")
    p.add_argument("--min-macos", default="14.0")
    p.add_argument("--date", help="RFC 2822 (default now)")
    a = p.parse_args()

    if not re.fullmatch(r"\d+", a.build):
        sys.exit(f"--build must be a number (CFBundleVersion), not {a.build!r}")
    sig = re.fullmatch(r'\s*sparkle:edSignature="([A-Za-z0-9+/=]+)"\s+length="(\d+)"\s*', a.signature)
    if not sig:
        sys.exit(f"--signature isn't sign_update's output: {a.signature!r}")
    version = a.tag.removeprefix("v")
    with open(a.notes, encoding="utf-8") as f:
        description = notes_html(f.read())
    date = a.date or email.utils.formatdate(usegmt=True)
    esc = lambda s: html.escape(s, quote=True)
    sys.stdout.write(f"""<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>KrewBot</title>
    <item>
      <title>KrewBot {esc(version)}</title>
      <pubDate>{esc(date)}</pubDate>
      <sparkle:version>{a.build}</sparkle:version>
      <sparkle:shortVersionString>{esc(version)}</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>{esc(a.min_macos)}</sparkle:minimumSystemVersion>
      <description><![CDATA[{description.replace("]]>", "]]&gt;")}]]></description>
      <enclosure url="{esc(a.dmg_url)}" type="application/x-apple-diskimage" sparkle:edSignature="{sig[1]}" length="{sig[2]}"/>
    </item>
  </channel>
</rss>
""")


if __name__ == "__main__":
    main()
