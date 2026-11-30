# Releasing the Mac app

A release is made by CI from a version tag, and published by a person: nothing reaches users until someone
presses **Publish** on GitHub. (Based on droboticsarchitect's release script, PR #44, moved into CI.)

- **Where:** this repository's [releases](../../../releases). The workflow publishes to the repository it runs
  in, which needs the signing settings of [release-signing.md](release-signing.md).
- **The download link** never changes and always serves the newest published release:
  `https://github.com/<owner>/<repo>/releases/latest/download/KrewBot.dmg`. Link to it through a redirect
  we control (e.g. `krewbot.com/download`), so hosting can change without touching the website.

## Making a release

Only a release builds the apps and the container image; CI only checks, and only when started before a merge
(decided 2026-11-19). A release is **stable** (`vX.Y.Z`: a draft a person publishes), **dev**
(`vX.Y.Z-dev.N`: published at once as a pre-release, for testing; never "latest") or **beta**
(`vX.Y.Z-beta`, or `vX.Y.Z-beta.N` for another of the same version: the beta users' build, tagged on `beta`,
published at once as a pre-release; never "latest", and the image isn't `:latest` either). Both are signed and
notarized, and both push the image (:edge and the version; stable also :X.Y and :latest), and the hosted
assistants' image to Fly (below).

Tag the commit to release (usually the tip of `main`) with the version, and push the tag (for a dev release,
`v0.2.0-dev.1`):

```sh
git fetch origin && git tag -a v0.2.0 -m "KrewBot 0.2.0" origin/main && git push origin v0.2.0
```

The **Release** workflow (`.github/workflows/release.yml`) builds that commit with the version set, signs it
with the Developer ID, checks its bundled server starts, notarizes the DMG, and creates a **draft** release
`v0.2.0` with `KrewBot.dmg` attached and notes listing the pull requests merged since the last release. About
20 minutes, much of it Apple's notary. It stops if the tag isn't `vMAJOR.MINOR.PATCH` or `vMAJOR.MINOR.PATCH-dev.N`, if a release with that
tag exists (a draft counts), or if the signing settings are missing.

Then:
1. Open the draft, download the DMG and try it (`fresh-install-test` in localmuse-development does a clean
   install).
2. Test the browser on a real Mac and iPhone: `browser-qa` in localmuse-development (`run.sh --release
   v0.2.0`) attaches its report to the draft as `browser-qa.md`. Publish only on ✅, or with every ❌ one of
   its known open items.
3. Edit the notes for people: what's new, in their words.
4. Press **Publish**. From then on the download link serves this version.

To go back, publish the previous release again (Edit → "Set as the latest release"), or delete the bad one.
A failed run leaves the tag: delete it (`git push --delete origin v0.2.0 && git tag -d v0.2.0`), fix, and tag
again.

Versions: `MAJOR.MINOR.PATCH`, from the tag (`apps/project.yml` keeps a placeholder). The build number is the
UTC time of the build, so it always grows.

## Hosted assistants (decided 2026-11-29)

Every release also builds the hosted assistants' image (`fly-image.yml`) and pushes it to Fly's registry as
`registry.fly.io/krewbot-assistants:<commit>`, the tagged commit's first 12 characters. Nothing changes for the
hosted assistants until a person rolls it out: the console's pool page, or the admin API's `startRollout`
(`{image, phase}`: `canary`, then `all`; the cloud's ADMIN.md). Asleep assistants update at once; an awake one
when it next sleeps (`stopAssistant` sends it to sleep). The run's summary names the image.

A change the hosted assistants need (Apple's IDs, the account protocol, the relay) isn't live for them until
that rollout, whatever the apps do.

### Setting it up (once)

A deploy token of `krewbot-assistants` alone, as the repository secret `FLY_ASSISTANTS_DEPLOY_TOKEN` (needs admin
on the repository and on the `krewbot-production` Fly org):

    fly tokens create deploy -a krewbot-assistants -n "GitHub: hosted assistant image" -x 8760h \
      | gh secret set FLY_ASSISTANTS_DEPLOY_TOKEN -R krewbot-organization/localmuse

It can build and push that app's images and change its Machines, nothing else in the org; the admin's own token
does the rollouts. It expires in a year: make a new one the same way.

## Updates in the app (Sparkle)

The Mac app checks for a new version once a day, with [Sparkle](https://sparkle-project.org) 2, and downloads it
by itself. Then, as a team chat app does, its window says so: a row at the bottom of the sidebar ("Update ready",
with the notes and **Restart**), and Settings → Advanced → About. Restart installs it and opens KrewBot again;
otherwise it goes in the next time KrewBot quits. The app stops its server first, without the "Quit KrewBot?"
question (`apps/Mac/Sources/Updates.swift`, `LocalMuseUI/AppUpdate.swift`). **KrewBot → Check for Updates…** (also
in the menu bar's menu and Settings) shows Sparkle's own window. About shows the app's version, the whole tag
(`0.1.0-dev.10 (build)`), next to the assistant's.

When the app starts and finds another copy's bundled server still answering on its port (left by a crash or a
force-quit), it stops it and starts its own, so an update never goes on talking to the old server.

- **The feed** is `https://krewbot-updates.threenineosevenllc.workers.dev/appcast.xml` (`SUFeedURL`, from
  `KREWBOT_UPDATE_FEED` in `apps/project.yml`), served by the `krewbot-updates` Worker (`updates/`) from the
  `krewbot-updates` R2 bucket. The repository is private, so the GitHub releases can't be the feed. The URL is in
  every app people have: moving it means one update that points at the new place, while the old one still works.
- **The update key:** every update's DMG is signed with an Ed25519 key, and the app only installs one signed by
  it (`SUPublicEDKey`), and signed by the same Developer ID. Only an official DMG carries the key: `release.yml`
  builds with `updates: true`, and `mac-dmg.yml` sets `KREWBOT_UPDATE_KEY` from its `UPDATE_KEY`. Every other
  build (local, CI test DMGs, anyone's build of the open-source code) has it empty and never checks, so it's
  never offered the official KrewBot in place of itself. Losing the private key means a manual reinstall for everyone, so it
  is kept in the publisher's Keychain as well as the secret.
- **Offering a release** (`.github/workflows/publish-update.yml`): it takes the release's notarized
  `KrewBot.dmg`, checks it's signed by the team, carries the feed and key, and is newer than what the feed offers,
  signs it, uploads `KrewBot-<tag>.dmg` and rewrites the feed. A published stable release goes to everyone at
  once. A dev release (the beta), by hand:

  ```sh
  gh workflow run publish-update.yml -f tag=v0.1.0-dev.8 -f feed=test       # Macs that asked for the test feed
  gh workflow run publish-update.yml -f tag=v0.1.0-dev.8 -f feed=everyone   # then everyone
  ```

  A Mac reads the test feed after
  `defaults write com.krewbot.mac KrewBot.updateFeed appcast-test.xml` (undo: `defaults delete
  com.krewbot.mac KrewBot.updateFeed`). Try the update on it before offering it to everyone. Going back means
  offering a newer build: Sparkle never installs an older one.
- **The shown version** is the tag (`0.1.0-dev.8`), in the feed and in the app (`release.yml` builds with the
  whole tag, and its server says the same, compiled in by `bundle-server.sh`). Sparkle compares the build numbers
  (the build's UTC time). The iPhone app (Xcode Cloud, `apps/ci_scripts/ci_post_clone.sh`) carries the tag's numbers
  only (always 1.0, what TestFlight already had; the build number goes up), and the image the tag (`KREWBOT_VERSION`). A build
  without a tag says `project.yml`'s `MARKETING_VERSION`, the next version with `-dev`: bump it after a release.
- **`https://krewbot-updates.threenineosevenllc.workers.dev/KrewBot.dmg`** is always what everyone was offered
  last: a download link for the website that works without GitHub access.

### Setting it up (once)

1. **The update key.** From Sparkle's tools (`Sparkle-2.10.1.tar.xz` on its releases page): `bin/generate_keys`
   makes the key in your login Keychain and prints the public half. Put that in `UPDATE_KEY`
   (`.github/workflows/mac-dmg.yml`). `bin/generate_keys -x sparkle-key.txt` exports the private half: paste the file's
   contents into the repository secret **`SPARKLE_ED_PRIVATE_KEY`**, then delete the file.
2. **The bucket.** In Cloudflare (the account with the relay): R2 → create the bucket **`krewbot-updates`**.
   Then R2 → Manage API tokens → a token with **Object Read & Write** on that bucket only. Secrets:
   **`R2_ACCOUNT_ID`** (the account id), **`R2_ACCESS_KEY_ID`** and **`R2_SECRET_ACCESS_KEY`** (the token's).
3. **The Worker.** `cd updates && npx wrangler@4 deploy` (it asks you to sign in to Cloudflare the first time).
   `https://krewbot-updates.threenineosevenllc.workers.dev/appcast.xml` then answers 404 until the first update.

People who installed a build from before the updater have no way to hear of a new one: they need one DMG by
hand (email them `…workers.dev/KrewBot.dmg`). From then on it comes in the app.
