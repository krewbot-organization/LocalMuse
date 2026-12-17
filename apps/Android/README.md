# KrewBot for Android · developer preview

The Mac or self-hosted server runs the assistant. Use a server from this revision. Older servers
reject the Android device type. On a dedicated Android 9+ phone or emulator, use JDK 21, Android
SDK platform 36, build tools 36 and platform tools. Set ANDROID_HOME and put adb on PATH.

From apps/Android, run `./gradlew installDebug`. Open Devices → Add device on the Mac.
Scan the QR or paste its direct pairing link, check the address and choose Pair. Use a trusted
network or a reachable Tailscale address. Enter the assistant passcode if prompted. Forget device
clears local credentials. Remove the phone in Devices on the Mac to revoke its token.

## Reproduce the checks

Install the server dependencies with `(cd ../../server && bun install --frozen-lockfile)`.
Use a fresh dedicated emulator with no existing pairing. Set ANDROID_SERIAL to its adb identifier.
The smoke script uses an isolated server, synthetic messages and adb reverse for the TLS connection.
It expects both APKs installed on the same emulator. The connected Gradle test alone skips the
paired journey because it has no test server.

```sh
./gradlew testDebugUnitTest assembleDebug assembleDebugAndroidTest
adb install -r build/outputs/apk/debug/KrewBot-debug.apk
adb install -r build/outputs/apk/androidTest/debug/KrewBot-debug-androidTest.apk
bun smoke.ts
(cd ../../server && bun test test/e2e/android.test.ts)
```

## Phone parity status

| Journey | Preview | Remaining work |
| --- | --- | --- |
| Connect | Direct QR/link, encrypted token, server passcode on every resume | Relay, hosted sign-in, physical camera and tailnet QA, timed lock, automatic reconnection |
| Chat | Existing chats, recent history and text sends | Older pages, streaming deltas, attachments, rich cards, creation and management, offline outbox |
| Requests | Review, approve once, decline | Draft edits, withdrawal, retry and permission management |
| Feed and To-do | Read posts, track a post, complete and reopen tasks | Source actions, snooze, dismiss, hide and feedback |
| Spaces | List, pin, unpin and static preview | Interactive scripts and state bridge with network isolation |
| Alerts | Generic local notification for connected alert events | Encrypted background FCM, relay integration and notification routing |
| Other iPhone features | Pending | Settings, browser takeover, voice, search, sharing, library, schedules, Ideas and account flows |

Before distribution, verify accessibility, rotation, offline recovery, physical devices, release signing
and published-build compatibility. Keep this table current when changing either phone client.
