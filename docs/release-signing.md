# Release signing: TestFlight and a notarized Mac app

CI can publish two things from `main`, with a paid Apple Developer account:

- **The iPhone app to TestFlight** — not GitHub Actions: **Xcode Cloud** builds it for every release tag (`v*`)
  and uploads it to TestFlight (the Dev Team group; promoting is in [releasing.md](releasing.md)). Xcode Cloud always has the newest Xcode, which the iPhone Duo needs: apps built
  with an SDK older than iOS 27.1 run in a phone-sized canvas on its inner display. `apps/ci_scripts/ci_post_clone.sh`
  generates the Xcode project with XcodeGen; the app's bundle ID and team are in `apps/project.yml` (Release).
  Xcode Cloud signs in the cloud and numbers the builds itself. The workflow is managed in App Store Connect →
  the app → Xcode Cloud.
- **The Mac app as a Developer ID–signed, notarized `.dmg`** (`mac-dmg.yml`, universal: Apple silicon and
  Intel), only by a release, see
  [releasing.md](releasing.md); a release fails without these settings. It opens with a double-click, without
  "Open Anyway". The Mac app can't go to TestFlight: that needs App Sandbox, and KrewBot runs its
  agent in its own `sandbox-exec` profiles, which can't run inside it.

Until the settings below exist, both jobs do what they did before: no TestFlight job, an ad-hoc signed `.dmg`.

## The team (decided 2026-11-28)

Everything KrewBot ships is signed by one Apple team, the company's: **THREE NINE O SEVEN LLC, Team ID
`6AQ67LPTC4`**, developer name "KrewBot". No other team's certificate, key or profile signs, builds or checks
anything here: another team's certificate would carry its owner's name into every copy it signs. Two guards hold
it: `server/test/unit/apple-team.test.ts` fails if any file names another team, and `mac-dmg.yml` fails a signed
DMG whose signature isn't `Developer ID Application: THREE NINE O SEVEN LLC (6AQ67LPTC4)`.

| What | ID |
| --- | --- |
| iPhone app (Release) | `com.krewbot.ios`: Push, Sign in with Apple (primary App ID), App Attest |
| Its notification service extension | `com.krewbot.ios.NotificationService` |
| Mac app (Developer ID) | `com.krewbot.mac` |
| The Mac's web sign-in (Services ID) | `com.krewbot.web.signin`: `krewbot-accounts.fly.dev`, return `/v1/apple/return` |
| App Store Connect app | "KrewBot Assistant", Apple ID `6840450461`, SKU `krewbot-ios` |

The iPhone's Debug bundle ID `app.localmuse.ios` is for local builds only and never published.

## One-time setup

Done by the account holder of the company's Apple Developer account. Every secret it makes is kept in one file
outside the repository, `~/krewbot-llc-secrets.env` on the account holder's Mac (mode 600, one-line base64 for
files), and copied from there to GitHub, the relay Worker and the accounts service. Adding the GitHub secrets
needs **admin** on the repository.

1. **Identifiers** (Certificates, IDs & Profiles → Identifiers): the App IDs and Services ID in the table above.
2. **The app in App Store Connect**: Apps → **+** → New App, iOS, bundle ID `com.krewbot.ios`.
3. **API key.** App Store Connect → Users and Access → Integrations → App Store Connect API → Team Keys →
   **+**, access **Admin** (Developer ID and notarization need it). Note the **Key ID** and the **Issuer ID**;
   Apple lets you download the `.p8` only once.
4. **Developer ID Application certificate** (only the account holder can make it): Certificates → **+** →
   Developer ID Application (G2), with a CSR made by `openssl req`; build the `.p12` from the private key and
   the downloaded certificate (`openssl pkcs12 -export -legacy`, which `security import` reads). Check its
   subject reads `THREE NINE O SEVEN LLC` before using it.
5. **Developer ID provisioning profile** for `com.krewbot.mac` with that certificate (it gives the Mac app its
   App ID, which DeviceCheck needs).
6. **GitHub settings** (repo → Settings → Secrets and variables → Actions), from the secrets file:

   | Kind | Name | Value |
   | --- | --- | --- |
   | Variable | `APPLE_TEAM_ID` | `6AQ67LPTC4` |
   | Variable | `IOS_BUNDLE_ID` | `com.krewbot.ios` |
   | Secret | `ASC_KEY_ID` | The API Key ID |
   | Secret | `ASC_ISSUER_ID` | The Issuer ID |
   | Secret | `ASC_KEY_P8` | The whole `.p8` file, including the BEGIN/END lines |
   | Secret | `MAC_DEVELOPER_ID_P12` | The `.p12`, base64 |
   | Secret | `MAC_DEVELOPER_ID_P12_PASSWORD` | The `.p12`'s password |
   | Secret | `MAC_PROVISIONING_PROFILE` | The Developer ID profile, base64 |

   `gh` reads each secret from stdin, so it isn't shown or kept in shell history.

The APNs and DeviceCheck keys go to the relay Worker (`APNS_*`, `DEVICECHECK_*`), the Sign in with Apple key to
the accounts service (`APPLE_TEAM_ID`, `APPLE_SIWA_KEY_ID`, `APPLE_SIWA_KEY_P8`), whose notifications URL is set
on `com.krewbot.ios`'s Sign in with Apple configuration (`https://krewbot-accounts.fly.dev/v1/apple/notifications`).

### Release task: the Mac's keychain (decided 2026-11-12)

The Mac app keeps its relay device key and saved server credentials in the login keychain, where
`…ThisDeviceOnly` is ignored (items can move with backups, and apps the user approves can read them). Before
release, move it to the data-protection keychain, as on iOS: `kSecUseDataProtectionKeychain` in
`RelayKeychain` and `CredentialStore`, a `keychain-access-groups` entitlement, and so a provisioning profile
in every build that runs. That needs a Developer ID provisioning profile for `com.krewbot.mac`, from the
account that owns the Developer ID certificate, embedded by CI (ad-hoc builds can't use that keychain), and
team-signed dev builds. No migration of old items: there are no users yet. Test it in a signed Mac test
target against the real keychain, not only in `swift test`.

## Testers

The first upload takes 5–15 minutes to process (App Store Connect → the app → TestFlight).

- **Internal testers** (up to 100, no review): App Store Connect → Users and Access → add each person
  (role Developer or Marketing is enough), then TestFlight → Internal Testing → **+** → a group → add
  them. They get an email; they install the TestFlight app and accept.
- **External testers** (up to 10,000, e.g. friends and family): TestFlight → External Testing. The first
  build of each version goes through Apple's beta review, which needs a way into the app: KrewBot does
  nothing until it's paired, so reviewers need a demo server and pairing instructions in the review notes.

TestFlight builds expire after 90 days; a push to `main` uploads a fresh one.

## Locally

`apps/scripts/sign-mac-app.sh <KrewBot.app> "Developer ID Application: Name (TEAMID)"` signs a Release
build (with the server inside) for notarization, and `apps/scripts/notarize.sh <KrewBot.dmg>` notarizes and
staples a `.dmg` made with `make-dmg.sh` (set `ASC_KEY_PATH`, `ASC_KEY_ID`, `ASC_ISSUER_ID`).
