# Notice

This repository is licensed under the [MIT License](LICENSE).

## Third-party logos

The logos of the apps in "Add an app" (`apps/Shared/Assets.xcassets/logo-*`, except the Apple, Google,
Microsoft, Claude and OpenAI ones) come from [Simple Icons](https://simpleicons.org) (CC0 1.0). The brands
belong to their owners.

## resvg-js

The server turns SVG app logos into PNG with [@resvg/resvg-js](https://github.com/thx/resvg-js) 2.6.2
(MPL-2.0), used unmodified as a dependency. Its source is at that address.

## Reading attachments

The server reads the text of files people get by email with these, used unmodified as dependencies. Their license
texts are in [`third-party/file-reader/`](third-party/file-reader).

- [unpdf](https://github.com/unjs/unpdf) 3.1.0 (MIT), which contains [PDF.js](https://github.com/mozilla/pdf.js)
  (Apache-2.0) and the image decoders PDF.js uses (their texts are the `unpdf-3.1.0.LICENSE_*` files)
- [fflate](https://github.com/101arrowz/fflate) 0.8.4 (MIT)
- [sax](https://github.com/isaacs/sax-js) 1.6.1 (BlueOak-1.0.0)

## browser-harness

The assistant drives the browser with [browser-harness](https://github.com/browser-use/browser-harness)
0.1.13 by Browser Use (MIT), used unmodified as a separate program, through KrewBot's gate
(`server/src/browser/harness-gate.ts`). In this proof of concept it isn't shipped: KrewBot uses the copy
installed on the Mac (`~/.local/bin/browser-harness`, from `uv tool install browser-harness`), and turns its
usage reporting off (`BH_TELEMETRY=0`). It runs on Python and these packages; their license texts are in
[`third-party/browser-harness/`](third-party/browser-harness), to ship with the app when it bundles them.

| Package | Version | License | Text |
| --- | --- | --- | --- |
| browser-harness | 0.1.13 | MIT | `browser-harness-0.1.13.LICENSE.txt` |
| cdp-use | 1.4.5 | MIT | `cdp-use-1.4.5.LICENSE.txt` |
| fetch-use | 0.4.0 | MIT (declared in its metadata; no text shipped, see the file) | `fetch-use-0.4.0.LICENSE.txt` |
| websockets | 15.0.1 | BSD-3-Clause | `websockets-15.0.1.LICENSE.txt` |
| pillow | 12.3.0 | MIT-CMU | `pillow-12.3.0.LICENSE.txt` |
| httpx | 0.28.1 | BSD-3-Clause | `httpx-0.28.1.LICENSE.txt` |
| httpcore | 1.0.9 | BSD-3-Clause | `httpcore-1.0.9.LICENSE.txt` |
| h11 | 0.16.0 | MIT | `h11-0.16.0.LICENSE.txt` |
| anyio | 4.16.0 | MIT | `anyio-4.16.0.LICENSE.txt` |
| idna | 3.20 | BSD-3-Clause | `idna-3.20.LICENSE.txt` |
| typing_extensions | 4.16.0 | PSF-2.0 | `typing_extensions-4.16.0.LICENSE.txt` |
| certifi | 2026.10.23 | MPL-2.0, unmodified; source at https://github.com/certifi/python-certifi | `certifi-2026.10.23.LICENSE.txt`, `MPL-2.0.txt` |
| Python (CPython) | 3.12.16 | PSF-2.0 | `python-3.12.16.LICENSE.txt` |

## FFmpeg and x264 (the cloud image)

The hosted assistant's container image (`container/Dockerfile`) includes an [FFmpeg](https://ffmpeg.org)
n7.1.2 program built with [x264](https://www.videolan.org/developers/x264.html) (both GPL-2.0-or-later,
built with `--enable-gpl`), to stream the live browser as video. It runs as a separate program, unmodified;
KrewBot's code doesn't link it. FFmpeg's source is at https://git.ffmpeg.org/ffmpeg.git, tag n7.1.2 (the
Dockerfile names the commit); x264 is the Debian package `libx264-dev` of the image's base, whose source
Debian publishes. In the image, FFmpeg's GPL-2.0 text is at `/opt/ffmpeg/COPYING` and x264's copyright and
license at `/usr/share/doc/libx264-*/copyright` (kept by the image's cleanup, which removes only other docs).
Neither is in the Mac or iPhone apps.

## The name-finding model (the container image)

The container image (`container/Dockerfile`) includes
[distilbert-base-multilingual-cased-ner-hrl](https://huggingface.co/Davlan/distilbert-base-multilingual-cased-ner-hrl)
by David Adelani (Academic Free License 3.0), in the int8 ONNX conversion
[Xenova/distilbert-base-multilingual-cased-ner-hrl](https://huggingface.co/Xenova/distilbert-base-multilingual-cased-ner-hrl)
(the Dockerfile names the revision), unmodified. It finds names in what's shared with the KrewBot team, so
they're masked before it leaves. It runs with [onnxruntime](https://github.com/microsoft/onnxruntime) (MIT)
through [Transformers.js](https://github.com/huggingface/transformers.js) (Apache-2.0). Neither the model nor
these are in the Mac or iPhone apps.

## libsrtp

The apps' WebRTC library (libdatachannel) is built with media support, which includes
[libsrtp](https://github.com/cisco/libsrtp) (BSD-3-Clause), used unmodified.
