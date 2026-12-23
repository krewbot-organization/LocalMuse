# KrewBot for Android · developer preview

The Mac or self-hosted server runs the assistant. Use a server from this revision. Older servers
reject the Android device type. On a dedicated Android 9+ phone or emulator, use JDK 21, Android
SDK platform 36, build tools 36 and platform tools. Set ANDROID_HOME and put adb on PATH.

From apps/Android, run `./gradlew installDebug`. Open Devices → Add device on the Mac.
Choose Use it with your Mac. Scan the QR or paste its direct pairing link, check the address and choose Connect. Use a trusted
network or a reachable Tailscale address. Enter the assistant passcode if prompted. Forget device
clears local credentials. Remove the phone in Devices on the Mac to revoke its token.

Use Menu → Devices to switch assistants. Credentials and text drafts are encrypted locally.
An app restart, assistant change or expired background timeout requires unlocking again
when the assistant has a passcode. Check chat history before retrying an interrupted send.
Alerts require an active connection and notification permission. Instrumentation opens the Android notification shade and taps the generic alert while locked. After unlock, a browser request opens in control.

### Direct app connections

In Settings → Connections, open Add an app. Choose a direct MCP listing or scroll to
Add by URL. Review the destination before confirming. HTTP loopback refers to the
assistant host. Other destinations require HTTPS. Each new tool starts at Ask.
If the server is unreachable the connector can still be listed. Check its status
before attempting another add. Complete any external authorization on the host.
Composio entries in the directory are informational. Android does not yet handle
the browser callback for these accounts.

### Sign in with Google

Android signs in to a KrewBot account with Google, where the iPhone uses Apple. The two are separate accounts.
The device key stays in the Android Keystore and the account record is encrypted on the phone. A build has no
Google sign-in until it's given a web client ID, in `~/.gradle/gradle.properties` or with `-P`:

```
krewbot.googleWebClientId=<web client ID>
krewbot.accountsUrl=<accounts service, if not production>
krewbot.store=stripe
```

`krewbot.store` is only for the APK from our own site. Without it a build sells nothing, and a Play Store build must
leave it out. Payment and plan changes happen on Stripe's pages in the phone's browser, which come back through
`krewbot://stripe`. The app never sees a card. Stripe itself is set up in the accounts service.

Google also needs an Android client ID for the package name and each signing certificate. The accounts service must
accept the web client ID.

An approved phone joins the account's hosted assistants by itself, through the KrewBot relay. The relay only introduces
the two: the phone checks the assistant's own key before it answers, and chats and files travel over WebRTC data channels
encrypted between the phone and the assistant. An assistant that needs a newer sign-in asks for one tap on Google's sheet.
When a relay asks for device attestation the phone uses Play Integrity, which needs the Cloud project's number:

```
krewbot.playIntegrityProject=<Google Cloud project number>
```

The server and the relay must know Google accounts, the `android` platform and Play Integrity. Not built yet: pairing by
relay-only codes, guest invitations, live browser video (the server sends pictures instead) and push through the relay.

## Reproduce the checks

Install the server dependencies with `(cd ../../server && bun install --frozen-lockfile)`.
Use a fresh dedicated API 35 Google APIs emulator with WebView. Set ANDROID_SERIAL to its
adb identifier. Enable the soft keyboard for hardware input on that emulator. The tests add sample files, pair test assistants, change camera and notification
permission and forget their own pairings. Never run these on a personal device.

```sh
adb shell settings put secure show_ime_with_hard_keyboard 1
python3 check_parity.py
./gradlew testDebugUnitTest lintDebug assembleDebug assembleDebugAndroidTest
adb install -r build/outputs/apk/debug/KrewBot-debug.apk
adb install -r build/outputs/apk/androidTest/debug/KrewBot-debug-androidTest.apk
bun smoke.ts
ANDROID_ENGINE=opencode bun smoke.ts
(cd ../../server && bun test --timeout 30000 test/e2e/android.test.ts test/e2e/device-cap.test.ts)
```

The smoke harness starts a temporary server, uses adb reverse for pinned TLS, runs each
instrumentation journey separately, then checks the server's state. Gradle connected tests
alone skip flows requiring pairing arguments. The real engines use scripted model responses.
Browser input goes through a test bridge to a local Chromium WebView. Hosting and
checkout use an instrumentation-only store. The account journeys use a stand-in Google and accounts service
(`src/fakes`) with the phone's real Keystore. Production builds omit hosted acquisition
until an account and payment service is configured. Local model tests pair with the same signed test catalogs and stand-in model server
as iPhone. They exercise 24 GB and 64 GB simulated Macs and supplement the isolated UI test. The call test needs API 33+ with installed offline US English recognition and speech synthesis.
It routes synthesized speech into the local recognizer, plays the reply through Android TTS
and switches back to the emulator microphone. For full voice coverage use a dedicated emulator
with the v2 AudioService and Node installed. Set KREWBOT_EMULATOR_AUDIO_PORT to that
emulator’s local gRPC port before running smoke.ts. The harness sends synthesized audio
through the virtual microphone while the unmodified app listens. Without this variable,
the recognition test supplies the PCM through Android’s audio source descriptor and
only verifies microphone readiness on the following turn. The file test supplies real MediaStore documents in place
of user interaction with the system picker. The alert test checks generic content in the system shade and taps the notification. It does not exercise a push provider. Subscription return uses the server’s scripted Claude sign-in executable and a synthetic code. No provider page is opened.

On a Mac runner where nested sandbox-exec fails with sandbox_apply, set
`KREWBOT_SCRIPTED_TEST=1` for these smoke commands only, inside an already isolated runner.
This omits the test server's extra engine sandbox. Never use live credentials or real data.
Production server settings are unchanged.

## Phone parity status

The chat displays a read-only receipt for a completed approval when the server still
includes it in recent history. History is capped at 500 entries, so pending cards and
voice pauses continue to use the separate pending query. A missing receipt cannot
create or dismiss a request. Switching chats clears the receipts and invalidates late
replies. The Mac tools journey checks the used receipt after Allow once.

Review [all iPhone UI scenarios](PARITY.md) when either client changes. Link the Android
test to the visible outcome and check durable effects on the server. The inventory check
catches missing rows and unscheduled Android journeys. It cannot prove equivalent behavior.

| Area | Available in this build | Outstanding |
| --- | --- | --- |
| Connect | Direct QR and link, server identity check, passcode, timed lock, reconnect, encrypted assistant selector, Google account with device approval, hosted assistants through the relay | Relay-only codes and guests, attestation with real Play Integrity, physical QR and tailnet tests |
| Chats and work | Create and manage chats, history, text deltas, attachments, per-chat drafts, worker logs, in-chat questions and Mac sleep recovery | General offline recovery, rich media, all card types and full worker recovery |
| Requests | Approve once, decline, edit draft, scoped always option, permission reset | Retry, extended grants and full withdrawal coverage |
| Feed and To-do | Read, swipe to hide, quote, feedback, track, complete, reopen, snooze, dismiss and source links | Gesture parity and all source actions |
| Library | Sort by title or date, browse System files, edit text with a revision check, discard, download, open with another app, share and confirm deletion | External viewer and share targets need device testing. iOS Quick Look and swipe to delete differ. |
| Spaces | Pin, unpin, sandboxed interactive WebView and acknowledged state saves | Broader script compatibility, accessibility and isolation review |
| Alerts | Generic connected notification, deferred routing after unlock | Encrypted background delivery and exact task and friend targets |
| Tools | Search, file download, share text into draft, browser view and controls, schedules, Memory, Vault, Connections and Skills | Desktop browser integration, rich media previews, friends and connectors |
| Settings | First-run name and privacy, subscription sign-in, appearance, model catalog, API key forms, passcode, sharing consent, alpha options | Live provider onboarding, local runtimes, usage uploads and purchasing |
| Voice | Android dictation, speech playback and alpha voice conversation | Physical microphone and speaker testing |

Before distribution, verify accessibility, rotation, offline recovery, physical devices,
production relay and push, release signing and compatibility with published builds.

## Comparing the phone interfaces

Use the same server sample data as the iPhone suite. The final showcase test captures
29 connected screens in both appearances, including the pending approval and the media grid. The test requires two decoded thumbnails before capture. Save them before clearing
the dedicated emulator. Example for the debug build on a single emulator

```sh
for screen in Chat Feed To-do Memory Library Settings Assistant Space Drawer Appearance Model Usage Connections PrivacySettings Devices Account Advanced Ideas Approvals BrowserPanel Media Links LibraryOptions SystemFiles FileEditor AddAssistant ScheduleMenu Soul IdeaPreview; do
  for theme in Light Dark; do
    file="$screen-$theme.png"
    adb exec-out run-as com.krewbot.android cat "cache/$file" > "$file"
  done
done
```

Compare against docs/screenshots/iphone-* and the current LocalMuseUI SwiftUI files.
The checked-in images predate Ideas and omit Library and Memory. Review spacing, colors, type,
tool states, iconography, keyboard, navigation, transitions and content at matched
widths. Android typography, glyphs and system bars differ. Assistant controls,
settings, onboarding and account sheets still need visual comparison and refinement.


On Xcode installations that use Device Hub, choose Xcode → Open Developer Tool →
Device Hub and select the iPhone from Window. Use Device → Appearance for light
and dark. Restore the original appearance after the check. Compare the public
welcome, pairing and Settings screens. Keep private chats and account data out of
shared screenshots. The Android cloudAndPlan journey captures the current system
appearance with a test store. It uses Welcome-Light.png and Pairing-Light.png as
cache names. The subscriptionReturn journey saves Name, Privacy, Providers and OtherOptions under the same naming convention. Label copies by the actual emulator appearance before another run.
