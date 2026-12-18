# KrewBot apps

The Mac app and the iPhone app. The Mac app either runs the server (Host) or connects to one elsewhere
(Connect: a container or another Mac, over the LAN, through its built-in Tailscale, or through the relay). Shared code is the `LocalMuseCore` Swift package:
`LocalMuseCore` (protocol types, connection, session) and `LocalMuseUI` (SwiftUI screens for both apps).

| Path | What |
| --- | --- |
| `project.yml` | XcodeGen spec for both apps. `LocalMuse.xcodeproj` is generated from it. |
| `LocalMuseCore/` | The Swift package, with its tests. |
| `Mac/`, `iOS/` | Each app's own sources (the Mac tools, Quick Ask, the server host and Connect mode on the Mac). |
| `UITests/` | UI tests for both apps, run against a seeded test server. |
| `scripts/` | `ui-tests.sh` (UI tests), `bundle-server.sh` (packs the server into the Mac app, universal) and `build-libdatachannel.sh` (the WebRTC library the relay route uses). |

## Build and test

```sh
apps/scripts/build-libdatachannel.sh # once (cached): LocalMuseCore/Frameworks/LibDataChannel.xcframework; needs cmake and ninja
cd apps && xcodegen                  # regenerate the project after changing project.yml or adding files
scripts/swift-test.sh                # swift test (args passed on), stopped after QUIET=300 s of silence; package tests: fixtures, cookie reader, a real server (needs bun; go for the tailnet proxy test;
                                     # the relay tests skip without the relay test harness, RELAY_TEST_HARNESS, see RelayIntegrationTests.swift)
apps/scripts/ui-tests.sh ios         # UI tests (ios, mac or all); needs bun, Xcode and an iPhone 16 simulator
```

The package tests decode and encode the shared fixtures in `/protocol/fixtures`, the same files the
server validates against its schemas, so a protocol change has to land on both sides.

`ui-tests.sh` starts the real server with a scripted model and seeded chats (`server/test/support`).
Set `DERIVED_DATA` to build elsewhere and `IOS_DESTINATION` for another simulator. The Mac UI tests need
automation mode on once: `sudo automationmodetool enable-automationmode-without-authentication`.

## Pairing links and routes

Both apps take a `krewbot://pair` link pasted into the pairing screen, scanned (iPhone), or clicked (both
apps register the `krewbot` scheme; the Mac opens Connect mode with it). `PairingLink` tells the two kinds
apart: `?d=` is a direct link (a server's addresses and a pairing code, exchanged for a token), `?a=&k=…` a
relay link (a QR ticket: the device pairs through the relay and gets a pass). Signed in with Apple (published
builds only: `KrewBotAccount`, `AccountJoin`), a device instead joins every assistant on its
KrewBot account through the relay with an lm-join and, in the end-to-end hello, its Apple token and approval chain;
a hosted assistant has no invite any more.
What the device keeps is a `ServerCredentials` per paired assistant in the Keychain (`CredentialStore`,
account `assistant:<serverId>`: a device can be paired with several, design §16 "Several assistants");
`relay` holds the relay route (URL, the assistant's pinned key, the pass). `AssistantList` holds a `Session`
for each, in the person's order, and which one is in front; the Mac's rail and the iPhone's picker
(`AssistantSwitcher.swift`) switch between them. A device that sends its relay key (`POST /pair`, `relay.enroll`) sends an
`lm-proof` with it. The pass is renewed with `relay.enroll`, over whichever route is up, once it runs out
within 7 days. A pass that has expired still connects through the relay for 180 days: the assistant
gives it back unrenewed and serves only `relay.enroll` (else RPC 1302) until the Session renews it, first
thing, then goes on as usual. A watch with an expired pass connects once instead, to renew it. Past the
180 days the relay says `expired`: pair again (unless a direct route can still renew it).

`Session` connects through `Routing`: each direct address first (3 s each when the relay can take over, 10 s
when it can't), then the relay. A device paired through the relay has no token, so it only uses the relay
(hosted assistants). The same loop reconnects whichever route it's on: backoff 1 … 30 s, at once on a new
network or when the app comes to the foreground (a connected session then checks its connection answers
within 5 s), then `sync.since` catches up. While it retries, the last error stays shown. Reconnects nobody
asked for (retries, a network change, the Mac's relay watch hearing the assistant wake) ask the relay for no
TURN, and try again with it at once if ICE fails. The iPhone lets its connection go in the background, so the
server pushes to it instead. A device whose server moved without a relay route to follow says so until it's
paired again. Attachments and Library files go over plain HTTP on the direct route and on a data channel per
transfer through the relay (`Relay/ChannelFiles.swift`, at most 4 at once per session; a busy answer, 429, is
asked again).

The published iPhone app keeps, per paired assistant, a push key and the assistant's public key in the Keychain
group it shares with its notification service extension (`Relay/RelayPush.swift`); everything else stays in the
app's own group, which comes first in its entitlements. The extension shows a pushed alert only when it opens
with one of those push keys and is an `lm-alert` signed by that assistant, for this device, under 7 days old;
otherwise the relay's generic text stays.

To try a hosted assistant in the Mac app you need a Release build signed by the paid team with the Sign in with
Apple capability (iPhone: `iOS/LocalMuse.entitlements`; Mac: added by `scripts/sign-mac-app.sh` from the Developer ID
profile): its Apple ID's sign-in joins it. A Debug or ad hoc build can't sign in with Apple and pairs by code only.
The Swift tests use stand-ins: `RelayAttestTests` takes Apple tokens from the relay harness's `appleToken`.

### Testing push on a locally signed iPhone

Check the installed build's signing entitlement before testing push. For a
Release build signed for development by Xcode, add
`'SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) KREWBOT_APNS_SANDBOX'`
to the local xcodebuild invocation. Verify that the app registers the
sandbox environment for alerts and Live Activities. Leave this flag off
for TestFlight and App Store archives. Debug builds already use sandbox.
