# KrewBot in a container

The same server as the Mac app, headless, for a VPS or any always-on machine (design §1). Your iPhone and
Macs pair with it; no Mac has to run it.

## Moving from your Mac

Ask the assistant on your Mac to move KrewBot to your server (any machine you can `ssh` into with your
keys). It checks the machine, asks once for the whole plan, then installs Docker if needed, pulls
`ghcr.io/krewbot-organization/krewbot`, starts it as a transfer target and copies everything through the SSH
connection while you keep working. The new server checks itself (records, files, the model, Google, the
browser, Tailscale), and after a second approval it takes over: a pause of a few seconds, then your iPhone
and this Mac reconnect to it. The Mac's own copy stays on disk.

While the image is private, save a GitHub token that can read packages in the vault as a login named
`ghcr`. The image is built by `.github/workflows/image.yml`: `:X.Y.Z`, `:edge` and `:sha-<commit>` on every
release (docs/releasing.md). Migration pulls `:edge` unless `KREWBOT_IMAGE` says otherwise.

## Run it

```sh
docker build -f container/Dockerfile -t krewbot .          # from the repo root
docker run -d --name krewbot --restart unless-stopped \
  -v krewbot:/data \
  -e TS_AUTHKEY=tskey-auth-…        `# optional: join your tailnet without a login link` \
  krewbot
docker logs -f krewbot
```

The log shows, in order:

1. **Tailscale.** A login link to open in any browser, unless you passed `TS_AUTHKEY`. A phone reaches a
   cloud server only over your tailnet, so install the Tailscale app on the phone with the same account.
2. **Pairing.** A QR code drawn in the terminal and the `krewbot://pair?…` link under it. Scan the QR
   with the KrewBot app on your iPhone, or ⌘-click / paste the link on a Mac. The first code works once,
   for the first device; later, `docker exec krewbot krewbot pair` prints a fresh one.
3. The first device to pair sets the server up: it connects a model and names the assistant, then the
   assistant says hello.

## Settings and commands

Settings are in `/data/settings.json`; the server applies an edit right away (see [install.md](../install.md)).
Run the CLI inside the container: `docker exec krewbot krewbot status`, and `docker exec -i …` when
piping a secret in.

## Secrets

The model key, the vault and service tokens are in `/data/secrets.json`, encrypted. Pass the key so a copy
of the volume alone (a backup, a snapshot) doesn't expose them:

```sh
-e KREWBOT_SECRET_KEY="$(openssl rand -hex 32)"     # or a Docker secret named krewbot_key
```

Without one, the server generates a key in `/data` on first start and says so in the log. Keep the key: the
secrets can't be read without it.

## How it's isolated

The container has no sandbox (design §9), so it always works with full access, under the approval rules:
local, reversible actions run; anything external-facing asks; extreme actions are denied.

The container starts as root only to take ownership of `/data` (a fresh volume on some hosts mounts
owned by root), then the `krewbot` command drops to the `krewbot` user. The server runs as `krewbot` and the engines (and so every command the agent runs) as `agent`. They
share only the folders the agent works in (`/data/files`: workspace, memory, skills; and the engines' own
state). The database, secrets and their key, the host token, certificates and attachments are readable by
`krewbot` only. `sudo` lets `krewbot` run only these as `agent`: the two engine binaries, `vault-curl` (a vault secret's plain send)
and `share-files.sh` (gives the server access to files `agent` moved in from elsewhere, e.g. `/tmp`). The
wrapper scripts the server runs for that live in `/data/engine-bin` (0700, `krewbot` only), never in a
folder `agent` can write, so the agent can't swap one for a script of its own.

That split is what keeps the agent out of KrewBot's data. Run the server without a separate user for the
agent (one user for both, outside this image) and the rule that keeps the agent out of the data folder is
best-effort: the guard refuses commands and file tools that name the folder, but code that builds the path
as it runs isn't stopped.

**No egress firewall.** A container you run yourself has no outgoing firewall: the one below starts only
when a gateway policy is set (hosted machines). The agent's commands reach whatever the container can,
including your cloud's metadata address (`169.254.169.254`), which can hand out the host's cloud
credentials, and your private network (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`). Run it behind a
firewall that blocks those, or on a host with no cloud credentials (no instance role or service account)
and nothing on its network you wouldn't let the agent reach.

`agent`'s home is `/data/home`, on the volume, so tools the agent installs for itself (in `~/.local`, or
with `pip install --user`, `uv tool install` or `npm install -g`) are still there after an upgrade. It has
no root, so system packages (`apt`) aren't possible. Only `agent`'s own commands see its `~/.local/bin`.

## Data and backups

Everything is in the `/data` volume. Backing it up is up to you: stop the container (or use SQLite's
backup) and copy the volume, into an archive only root can read (`umask 077`). The server warns at start if
`/data` isn't a mounted volume. A host folder used as `/data` goes in a folder only root can open
(`chmod 700`): its files belong to the container's user number, which may be another account's on the host.

## Checking an image

```sh
docker build -f container/Dockerfile -t krewbot:dev . && (cd server && bun ../container/smoke.ts)
```

Runs the image against a fake model on this machine: pairs over the LAN port, finishes setup, and checks
that the agent's commands run as `agent` without access to the server's secrets. Tailscale stays off.

## Hosted machines: the firewall

When `/run/krewbot/policy.json` names a gateway (a hosted machine), the
entrypoint runs `firewall.sh` as root first. Nothing gets in but replies to connections the machine opened,
not even from the gateway (it never dials in). Out: the internet, except port 25 (465 and 587 stay open for
mail accounts); private addresses and metadata endpoints are out of reach except the gateway and DNS. The
gateway is allowed by its fixed address, never by a name resolved at boot: `FIREWALL_GATEWAY` (addresses), else
the host of `gateway.url` when it's an address (the pool's Flycast IP); a name there is a public gateway,
reached like any internet host. If the rules can't be installed (no `NET_ADMIN`, no `gateway.url`, a name in
`FIREWALL_GATEWAY`), the container doesn't start. `container/firewall-test.sh` tests the rules in Docker;
`server/test/unit/firewall.test.ts` checks the rules it writes without Docker.
The cloud also sets `KREWBOT_HOSTED=1`: such a machine doesn't start at all without its gateway policy
(so never without the firewall). Before dropping to `krewbot`, the entrypoint makes the delivered keys
(`/run/secrets/krewbot_identity`, `/run/secrets/krewbot_key`, and the first lm-attest
`/run/secrets/krewbot_attest`, and on a cloud move's target `/run/secrets/krewbot_move`, its transfer key and
the receiver's code) `0400` and owned by `krewbot`, since
some hosts write them world-readable, and the policy file and the machine's generation
(`/run/krewbot/generation`, which the server signs into every message to the gateway) `0444` root's: `agent`
can read neither key nor change the policy.
Before anything else touches `/data`, a hosted machine encrypts its volume (`container/volume.sh`): the volume
moves to a root-only mount and a gocryptfs folder on it is mounted over `/data`, unlocked with
`/run/secrets/krewbot_key`, so the volume and its snapshots hold only ciphertext. A plain volume from before is
moved in on the first boot, one file at a time (resumable). Without the key, or if the folder can't be opened or
the move fails, the machine doesn't start. Plain files found after the move can only come from an older image
started on the volume (a rollback): they go to a dated `.krewbot-plain-…` folder inside, never over the encrypted
ones. Self-hosted containers are unchanged. `container/volume-test.sh` tests it in Docker with a real FUSE mount.
The storage folder (`container/storage.sh`) keeps its index inside that encrypted volume. A machine cut mid-write
can tear the index's last block, which gocryptfs then refuses, so every boot repairs it before mounting. A torn
shm is set aside. A torn WAL is set aside and its blocks up to the torn one are written back. An index that can't be
read is replaced by JuiceFS's newest hourly copy in the bucket (`container/storage-restore.ts` fetches it and puts
the folder's key back). Every original is kept in a `salvage-…` folder beside the index. The result, or the step
where the folder stayed off, goes to `/run/krewbot/storage.json`, and the server reports it to the cloud. Hosted,
the entrypoint stays the server's parent: a stop stops the server, then unmounts the folder and syncs.
`container/storage-test.sh` tests the repairs in Docker with real gocryptfs, JuiceFS and an S3 server.

On a hosted machine the browser runs under a memory cap (`container/browser-cgroup.sh`): the entrypoint makes a v1
memory cgroup limited to the machine's memory less 800 MB, and the server starts Chrome inside it, so a page-heavy
session can't thrash the whole machine and stall the server. Over the cap the kernel reclaims and kills inside Chrome
only, its renderers first; the agent is told the page crashed when it uses it next. If the machine still reads as
thrashing (memory pressure "full" at 20% or more for 30 s), the server moves its Chrome's pages to the browser
machine (below), as after throttling, without waiting for a pause in the agent's steps: while that machine starts,
the agent's new steps and page opens wait (25 s at most, then they go on here), and the step under way finishes
first. Only someone typing, a bot check, a card or a take-over holds the move up, and the log says why no move
happened. The kernel counts Chrome's own reclaim inside the cap in that reading, so when
no move can start (no browser credit, a failed start) the browsers stay open as long as the machine has 200 MB or
more available, and only below that does the server close its least recently used browser, never one the user has
taken over; the cloud is told on the next heartbeat. A page crash inside the cap counts like such a close (pages that crash
together count once): the agent may open the page again once, and the second in a task tells it to finish without the page and say what's
missing. Where there's no writable v1 memory controller (Docker on a cgroup v2 host),
Chrome runs uncapped and a browser closes as soon as the machine thrashes.
`container/browser-memory-test.sh` checks the cap on a real hosted kernel (a throwaway 2 GB machine of the image): a
page grows without end while a stand-in server's 100 ms timer is timed. With the cap the timer stays on time; with
`--no-cap` it stalls for seconds.

## The browser machine (hosted)

`browser.Dockerfile` is the image of a hosted assistant's browser machine (design §14): the same Chromium and
encoder, a firewall that lets in only its assistant, the logins kept in memory, and the agent
(`server/src/browser-machine/agent.ts`). `browser-machine-test/run.sh` runs it end to end in Docker against a
stand-in assistant and cloud (needs Docker, Go and bun; about 15 minutes; everything is removed after).
