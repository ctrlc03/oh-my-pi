# VM sessions

A VM session runs an agent with no restrictions (root, package installs, Docker, an open network, `yolo` approvals, no shell sandbox) inside a Linux VM on your computer, while:

- your provider logins, subscriptions included (Claude Pro/Max, ChatGPT), never enter the VM;
- the VM holds no GitHub credential: the host adds a one-hour token, narrowed to the VM's repositories, to each git and `gh` request it lets through, and refuses pushes to the default branch, tags and merges;
- nothing on the host (files, credentials, services on `127.0.0.1`) is reachable from the VM;
- the collab app drives sessions in the VM like sessions on any other computer.

Each VM runs its own omp and its own collab companion, and pairs with your devices as one more computer named `vm-<name>`. _Start session_, _Changes_, commit, push, _Create PR_, the terminal pane, schedules and settle all run inside the VM.

The [shell sandbox](./sandbox.md) stays the tool for work on the host; a VM is for work you would not let near your own account.

## Requirements

| Mode             | Host           | Needs                                                                                                                                                                                                 |
| ---------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `open` (default) | macOS          | [Lima](https://lima-vm.io) with `networkOpts.hostLoopback`: 2.3 or newer. Until 2.3 is released, a build from Lima's `master` (`brew install --HEAD lima`, or `make && make install` from a checkout) |
| `allowlist`      | macOS or Linux | QEMU (`brew install qemu`; on Linux `qemu-system-*`, `qemu-img` and `/dev/kvm`)                                                                                                                       |
| `open`           | Linux          | QEMU, as for `allowlist`, with an egress proxy that allows every public host                                                                                                                          |
| Both             |                | A GitHub App you own (`omp vm github setup`); the collab companion running (it keeps the VM supervisor up)                                                                                            |

`omp vm init` reports what is installed and what is missing.

## Quick start

```sh
omp vm init                                   # what is installed, what is missing
omp vm github setup                           # once: create the GitHub App in the browser and install it on your repositories
omp vm create api --repo acme/api             # boot, provision, clone; prints a pairing link
```

Open the printed link on the device you use the app on, or create and pair the VM from the app: _Add a computer → New virtual machine_, or _Settings → Computers → Virtual machines → New VM_. The app pairs a VM it created on its own.

Inside the VM the repositories are cloned under `~/src/<owner>/<repo>`. Until a session has run in one, the app's _Start session_ lists no folders: pick _Choose another folder…_ and open `src/<owner>/<repo>`.

## Commands

| Command                                      | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `omp vm init`                                | Checks Lima, QEMU, the GitHub App and the supervisor; `--json` for scripts                                                                                                                                                                                                                                                                                                                                                                                                      |
| `omp vm github setup [--owner <org>]`        | Creates the GitHub App through GitHub's manifest flow (a browser page, then the App's install page) and records its installations. `--app-id <id> --key <pem>` adopts an existing App instead                                                                                                                                                                                                                                                                                   |
| `omp vm github status`                       | The App and the accounts it is installed on                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `omp vm github protect <owner/repo> [--yes]` | Creates two rulesets with your own `gh`: the default branch blocks deletion, force pushes and direct updates; `v*` and `collab-v*` tags block creation, update and deletion. Repository admins bypass both, so your own pushes keep working; the App does not                                                                                                                                                                                                                   |
| `omp vm create <name> --repo owner/repo […]` | Creates, boots and provisions the VM and prints a pairing link. Flags: `--cpus` (4), `--memory` GiB (8), `--disk` GiB (60, sparse), `--network open\|allowlist`, `--allow-host <host>` (allowlist extras, repeatable), `--model provider/id` (repeatable; default all), `--daily-tokens N`, `--daily-cost USD`, `--branch-prefix <prefix>` (the VM pushes only branches whose names start with it), `--template` (provision a [template](#fresh-vms): no pairing, left stopped) |
| `omp vm clone <template> --name <name>`      | Starts a [fresh VM](#fresh-vms): a copy-on-write clone of the stopped template with an identity of its own, paired like `create` (prints a pairing link). Deleted when its session ends                                                                                                                                                                                                                                                                                         |
| `omp vm list`                                | VMs and their status (`creating`, `running`, `stopped`, `failed`, `missing`); templates are marked `[template]`, fresh VMs `[fresh from <template>, expires <time>]`                                                                                                                                                                                                                                                                                                            |
| `omp vm start\|stop <name>`                  | Boots or shuts down the VM. `start` also refreshes the VM's model config with the providers you are signed in to now                                                                                                                                                                                                                                                                                                                                                            |
| `omp vm shell <name>`                        | A login shell inside the VM                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `omp vm pair <name>`                         | A fresh one-time pairing link from the VM's companion (refused for a template)                                                                                                                                                                                                                                                                                                                                                                                                  |
| `omp vm reset <name>`                        | Deletes the VM and builds it again from a fresh image, keeping its name, repositories and limits. Nothing carries over from the old guest, pairing included (a compromised guest could have paired a device of its own): it prints a new pairing link, and the old GitHub token is revoked. Remove the old computer from your devices. A template is rebuilt the same way, then stopped without pairing; a fresh VM cannot be reset (delete it and clone again)                 |
| `omp vm delete <name>`                       | Deletes the VM and its disk; the supervisor closes its sockets and revokes its GitHub token. Paired devices show the computer offline; remove it there                                                                                                                                                                                                                                                                                                                          |
| `omp vm logs <name>`                         | The last provisioning transcript                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `omp vm serve`                               | The supervisor, in the foreground (the companion runs it; see below)                                                                                                                                                                                                                                                                                                                                                                                                            |

`create`, `clone`, `start`, `stop`, `reset` and `delete` with `--json` write NDJSON: `{"t":"progress","step","message"}` lines, then `{"t":"done",…}` or `{"t":"error","message"}` (exit 1). `list --json` prints `{ready, vms}`; `pair --json` prints `{url, expiresAt}`. The companion runs these commands for the app.

## Architecture

```mermaid
flowchart LR
  subgraph Host
    Comp0[host companion] -- keeps running --> Sup
    Sup["omp vm serve<br/>(supervisor)"]
    Store[(agent.db<br/>your logins)]
    Key[(GitHub App key)]
    Store --- Sup
    Key --- Sup
    Sup -- "token added" --> GH[(github.com,<br/>api.github.com)]
  end
  subgraph VM
    Shim[shim<br/>127.0.0.1:4000]
    Omp[omp sessions, yolo]
    Comp[VM companion]
    Git[git, gh]
    Omp --> Shim
    Git --> Shim
    Comp --- Omp
  end
  Shim -- "&lt;vm&gt;/host.sock" --> Sup
  Comp -- wss --> Relay[(collab relay)] --> App[app]
```

### The supervisor (`omp vm serve`)

One per computer: it holds a kernel lock on `~/.omp/agent/vm/supervisor.json` for as long as it runs, which the system drops when the process exits however it exits, so a crash never leaves a stale owner behind. The host companion starts it as a child while any VM exists and restarts it if it exits; `omp vm create` starts one on its own when none runs (that one stops after five minutes without any VM). A second supervisor waits as a standby and takes over when the first exits.

For each VM it serves `~/.omp/agent/vm/vms/<name>/host.sock` (mode 0600):

| Route                                                                                                                       | Answer                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/pi/stream`, `GET /v1/models`, and the gateway's other model routes (images, speech, embeddings, judgments, video) | The [auth gateway](./auth-broker-gateway.md)'s routes, in process, on your own credentials (the same local store, OAuth refresh leases and all, as your omp sessions). Each VM is a scoped gateway client: its `models` grants and its daily `budget` apply. The gateway-wide routes (`/v1/usage`, `/v1/credentials/check`) answer 403 |
| Requests for `github.com` (git smart HTTP; git uses the shim as its HTTP proxy) and `api.github.com` (`gh`)                 | GitHub, through the policy below, with the VM's installation token added on the host                                                                                                                                                                                                                                                   |
| `GET /healthz`                                                                                                              | `ok`                                                                                                                                                                                                                                                                                                                                   |

Nothing on the socket carries a credential the VM could reuse elsewhere: the gateway adds the provider credentials on the host, the GitHub proxy adds the GitHub token on the host, and the per-VM client token never leaves the supervisor. Deleting a VM (its directory) closes its socket and revokes its GitHub token within two seconds. A VM whose `vm.json` holds a grant or budget the gateway refuses is logged and gets no model access; the other VMs are unaffected.

For QEMU VMs it also serves `vms/<name>/egress.sock`, the VM's HTTP proxy (below).

### The VM

Ubuntu 24.04 (arm64 on Apple silicon, amd64 elsewhere), provisioned over `limactl shell` or SSH:

- git, tmux, socat, curl, build tools, `jq`, and `gh` from GitHub's apt repository;
- the fork's omp and companion, installed by `install.sh --yes --no-login --no-desktop --no-open` (the companion as a systemd user unit, with lingering enabled);
- a shim, systemd user unit `omp-vm-host`, that serves the host socket as `http://127.0.0.1:4000` inside the VM, and a second, `omp-vm-gh`, that serves it as `~/.omp-vm/host.sock` for `gh`;
- `~/.omp/agent/models.yml`, routing every provider you are signed in to through the shim with `transport: pi-native` (only the model id and the context leave the VM; the request is shaped and signed on the host):

   ```yaml
   providers:
      "anthropic":
         baseUrl: http://127.0.0.1:4000
         apiKey: vm # placeholder; the host knows the VM by its socket
         transport: pi-native
   ```

- `setupVersion` set so sessions started by the companion never stop at the first-run wizard, and the companion's disk-guard limit scaled to the VM's disk (a tenth of it, at least 2 GB);
- git configured with the App's bot identity (`<slug>[bot]`), `url.http://github.com/.insteadOf` for `https://github.com/`, `git@github.com:` and `ssh://git@github.com/`, and `http.http://github.com/.proxy` set to the shim, so every github.com remote goes to the host as plain HTTP while still naming github.com; `gh` configured with `http_unix_socket: ~/.omp-vm/host.sock` and a placeholder login in `~/.config/gh/hosts.yml` (it refuses to run without one; the host replaces it). No credential helper, no token on disk or in the environment;
- each repository cloned under `~/src/<owner>/<repo>`; a repository's `.omp/vm-setup`, when present, runs after the clone (without approval: the VM is the sandbox). Its failure is a warning, not a failed VM.

Chromium is not installed (Ubuntu ships it only as a snap), so the companion's _Preview_ reports itself unavailable in VMs.

## Fresh VMs

A _fresh VM_ runs one session in a throwaway clone of a provisioned VM and is deleted when the session ends, so work on something you do not trust (an untrusted pull request, a dependency you want to try) never touches a VM you keep. The clone starts in seconds, because the slow part (packages, omp, repository clones) happened once, in a _template_.

```sh
omp vm create base --repo acme/api --template   # once: provisions like `create`, never pairs, stays stopped
omp vm clone base --name base-1                 # a fresh VM; prints a pairing link, like `create`
```

**Template.** `--template` provisions as `create` does, then stops the VM without pairing it (nothing in it ever ran a session). It keeps its place in `omp vm list` (`[template]`) and `start`, `stop`, `shell`, `reset` and `delete` work on it, for updating its packages or repositories; `pair` refuses it. Clone from it only while it is stopped. A template takes its disk (sparse) and no memory while stopped.

**Clone.** `omp vm clone <template> --name <name>` refuses unless the template exists, is a template, is `ready` and stopped, the name is valid and free, and fewer than three fresh VMs exist (`VM_MAX_FRESH`: each takes the template's memory while it runs). The record copies the template's repositories, CPUs, memory, disk, network, driver, `--allow-host`, `--model` grants, budget and `--branch-prefix`, and adds `fresh: {from, expiresAt}` (24 hours from now). The driver copies the template's disk, copy-on-write where the host allows: Lima's `limactl clone` (the clone's `host.sock` goes into its own `lima.yaml`), and for QEMU a reflink copy (`COPYFILE_FICLONE`: APFS, btrfs, XFS) of the disk overlay, which is independent of the template afterwards because it sits on the immutable, checksum-named base image. Both boot as a new cloud-init instance (QEMU with a new seed: new instance id, hostname `vm-<name>`).

**Its own identity.** A copied disk carries the template's identity, so before pairing the CLI resets it, over the driver's `exec`:

| Reset                                                                                                                                                                                                                                                          | Why                                                                                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| The companion's room id, key, Web Push keys, paired devices, pending invites, lock and local state (`collab-companion*` except the disk-guard limit), sessions, worktrees and `~/.omp/install-id` are deleted; the companion starts again and makes a new room | The app keys computers by room id: a copied room would replace the template's entry, and the clone would trust whatever devices the template had |
| Hostname `vm-<name>`, `/etc/hosts`, a new `/etc/machine-id`                                                                                                                                                                                                    | The app names the computer after the hostname; a copied machine id would make the clone the same machine to systemd and the journal              |
| SSH host keys                                                                                                                                                                                                                                                  | Done by cloud-init for the new instance id (checked on Lima and QEMU)                                                                            |
| `~/.omp/agent/models.yml` from the providers you are signed in to now                                                                                                                                                                                          | A login or logout since the template was built reaches the clone                                                                                 |
| `git fetch` of each repository under `~/src` (through the GitHub proxy; failure is a warning)                                                                                                                                                                  | The template's clones are as old as the template                                                                                                 |

It then installs the _done-watcher_, a systemd user unit in the clone only, and pairs: the same one-time link as `create`.

**Teardown.** The supervisor deletes a fresh VM, as `omp vm delete` would (instance and disk removed, sockets closed, GitHub token revoked), when any of these happens; neither the app nor the companion is needed:

| Trigger           |                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The session ended | The done-watcher in the guest calls `POST /vm/done` on the VM's host socket, once a companion-started session (tmux `omp-<8 hex>`) has existed and none has for 2 minutes, or when none appeared within 30 minutes of boot. The route exists only for a fresh VM (any other answers 404) and only on that VM's own socket, so a VM can end only itself; a VM still being created answers 409 |
| Time is up        | `fresh.expiresAt` (24 hours, `VM_FRESH_TTL_MS`) passed, session or not                                                                                                                                                                                                                                                                                                                       |
| It failed         | Its phase is `failed` and nothing has touched it for 10 minutes (a failed clone is kept that long for `omp vm logs`)                                                                                                                                                                                                                                                                         |

A VM being created is never deleted by `/vm/done` or by a failure sweep: the CLI job owns it. A delete the supervisor starts is skipped by a second trigger. The supervisor must be running (the companion keeps it up); if it is not, an expired VM goes at the next start.

A fresh VM is a VM like the others while it lives: shared VM limits (budget, grants, branch prefix, network) apply, it is served by the same supervisor, and it shows in `omp vm list`.

## Model access and subscriptions

Subscriptions keep working; no API key is needed. The gateway uses what `omp login` stored on the host and builds the provider-specific request there (Anthropic's OAuth headers and Claude Code system block, Codex's account header). The VM sends `{modelId, context}`; it never sees an access or refresh token and cannot change the request shape. Verified end to end with a Claude subscription: a session in a VM, started from the app, edited a file and committed.

A compromised VM can make model calls through its socket while it runs, within its grants. Set a budget: `--daily-tokens` or `--daily-cost` (catalog prices; a subscription is charged against its quota, not this figure). Once a VM's usage for the UTC day reaches either, its model calls get `429 daily_budget_exhausted` until midnight UTC. The check runs when a request starts and usage is counted when it ends, so the requests in flight at that moment can overshoot; a VM with a budget may have at most 16 requests in flight (more get `429 too_many_concurrent_requests` with `retry-after: 1`), which bounds the overshoot. Usage is kept in `vms/<name>/usage.json`, so a supervisor restart does not reset it. Edit `budget` in `vms/<name>/vm.json` to change it; the supervisor applies it within two seconds. omp's own `--max-cost` inside the VM is not a boundary, since the agent controls that process.

The gateway does not read the host's `models.yml`: a model defined only there is not available in the VM.

## GitHub

`omp vm github setup` creates a private GitHub App owned by your account (or `--owner <org>`) with _Contents_ and _Pull requests_ read and write, _Checks_, _Actions_ and _Metadata_ read, and no webhook. You click _Create_ on GitHub, then install it on the repositories VMs may work on. The App's key stays in `~/.omp/agent/vm/github-app.pem` (0600); the shell sandbox denies reading or writing anything under `~/.omp/agent/vm`.

At run time the supervisor signs a JWT with the key, asks `POST /app/installations/{id}/access_tokens` for a token narrowed to the VM's repositories and those permissions, re-mints it ten minutes before it expires, and revokes it when the VM is deleted or the supervisor stops. The token never leaves the host: the supervisor's GitHub proxy adds it to the requests it forwards.

| Request from the VM                                                       | The proxy                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| git fetch or clone of one of the VM's repositories                        | Forwards with the token                                                                                                                                                                                                                                                                                                    |
| git fetch or clone of any other repository                                | Forwards without a credential: public repositories work, private ones do not                                                                                                                                                                                                                                               |
| git push to one of the VM's repositories                                  | Reads the ref updates at the start of the request and refuses the whole push if any of them is: the default branch, a deletion, a tag or any ref outside `refs/heads/`, or a branch outside `--branch-prefix` when the VM has one. git prints the reason as `! [remote rejected] … (…)`. Otherwise forwards with the token |
| git push anywhere else                                                    | Refused                                                                                                                                                                                                                                                                                                                    |
| `gh` REST reads (`GET`, `HEAD`)                                           | Forwards with the token                                                                                                                                                                                                                                                                                                    |
| `gh` REST writes                                                          | Only creating and editing pull requests, reviews, review and issue comments, reactions and review requests, on the VM's repositories; the rest (merges, `contents`, `git/refs`, workflow dispatch, settings) answer 403                                                                                                    |
| `gh` GraphQL                                                              | Queries forward; mutations only from the same set (`createPullRequest`, `updatePullRequest`, `addComment`, `addPullRequestReview`, …), read from the request's top-level fields, aliases included; `mergePullRequest`, ref and commit mutations, and mutations through fragments answer 403                                |
| `gh` downloads from GitHub's archive, release-asset and attestation hosts | `GET`/`HEAD` only, without a credential                                                                                                                                                                                                                                                                                    |

Every write it forwards or refuses is logged in `vms/<name>/github.log` and the supervisor log. This holds on any GitHub plan; the proxy does not need rulesets.

Verified against a real App, from a Lima VM and from a QEMU `allowlist` VM: the clone, fetches and `gh` reads went through the proxy (`GET /installation/repositories` listed only the VM's repository); a branch push and `gh pr create` succeeded as the bot; pushes to `main`, of a tag and deleting a branch came back as `! [remote rejected] … (a VM cannot …)` without reaching GitHub; `gh pr merge` got the GraphQL refusal and `gh api -X PUT …/contents/…` a 403. No file or environment variable in the VM held a token. The installer's build-attestation check passed through the same path.

Commits from a VM are authored by the App's bot, so they are recognizable on GitHub. `omp vm github protect owner/repo` adds rulesets as a second layer for anyone else holding the App's tokens: the default branch blocks deletion, force pushes and direct updates; `v*` and `collab-v*` tags block creation, update and deletion. Rulesets need a public repository, or GitHub Pro, Team or Enterprise for a private one; on GitHub Free, `protect` on a private repository fails with GitHub's "Upgrade to GitHub Pro" answer.

A pushed branch still triggers the repository's `on: push` workflows, with its secrets. Keep secret-using jobs off VM branches: create VMs with `--branch-prefix omp/` and exclude `omp/**` from those workflows, or put the secrets in environments that require a reviewer.

All of a VM's repositories must belong to one owner (one installation mints its token).

## Network

| Mode           | How                                                                                                                                                                                 | The VM reaches                       | Not                                                                         |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | --------------------------------------------------------------------------- |
| `open` (macOS) | Lima, Virtualization.framework, user-mode network, `networkOpts.hostLoopback: false`, no mounts, no port forwards from the guest                                                    | The internet, your LAN               | The host's `127.0.0.1` services (`host.lima.internal` is refused)           |
| `allowlist`    | QEMU user network with `restrict=on`: the guest's only ways out are two forwarded addresses, `10.0.2.100:80` (the host socket) and `10.0.2.101:3128` (`egress.sock`, an HTTP proxy) | Hosts on the list, through the proxy | Everything else, the LAN, the host. No DNS either: the proxy resolves names |
| `open` (Linux) | As `allowlist`, the proxy allowing every public host                                                                                                                                | The internet                         | The LAN and the host                                                        |

The proxy resolves each name on the host and refuses loopback, private, link-local, CGNAT, unique-local and multicast addresses whatever the list says, then connects to the address it checked. Only ports 80 and 443. The default list covers GitHub (`github.com`, `api.github.com`, `codeload`, the release and raw content hosts, `cli.github.com`), what the installer's build-attestation check fetches (the Sigstore trust roots `tuf-repo.github.com` and `tuf-repo-cdn.sigstore.dev`, and GitHub's bundle store `tmaproduction.blob.core.windows.net`), Ubuntu's mirrors, `ctrlc03.github.io` (the installer), the collab relay `my.omp.sh`, and the npm, crates.io, Rust and PyPI registries; `--allow-host` adds more, exact or `*.suffix`. Refused connections are logged in the supervisor's output.

`hostLoopback: false` does not cover the host's other addresses: a service on the host bound to all interfaces is still reachable from an `open` VM through the host's LAN address. Bind host services to `127.0.0.1`, or use `allowlist`.

Whatever the mode, anything in the VM can leave through its egress: the repository's code, transcripts. The design limits what that is worth, not whether it can leave.

## Threat model

Assume the agent in a VM is fully compromised (prompt injection, a malicious dependency).

| Asset                                           | Where it lives                                                   | Exposure                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provider logins and refresh tokens              | Host store                                                       | None directly. Model calls through the VM's socket while the VM runs, within its grants and budget                                                                                                                                                                                                                                                                                                                                                  |
| Gateway client token                            | Supervisor memory                                                | None: it never leaves the host                                                                                                                                                                                                                                                                                                                                                                                                                      |
| GitHub                                          | One-hour installation token in supervisor memory; none in the VM | Through the proxy, while the VM runs: read its repositories, push non-default branches (under `--branch-prefix` if set), open and comment on pull requests. Not the default branch, tags, deletions or merges. Nothing to copy out                                                                                                                                                                                                                  |
| GitHub App private key                          | Host, 0600, denied to the shell sandbox                          | None                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Host files, SSH keys, `~/.omp`, git credentials | Host, nothing mounted                                            | None                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Host services on `127.0.0.1`                    | Host                                                             | Refused                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Host services bound to all interfaces           | Host                                                             | Reachable from `open` VMs through the LAN address                                                                                                                                                                                                                                                                                                                                                                                                   |
| Repository source and transcripts in the VM     | VM disk                                                          | Can leave in `open` mode, or to an allowed host                                                                                                                                                                                                                                                                                                                                                                                                     |
| Your LAN                                        |                                                                  | Reachable in `open` mode on macOS; not otherwise                                                                                                                                                                                                                                                                                                                                                                                                    |
| Devices paired with the VM's companion          | Phone, browser, desktop app                                      | The VM's companion is a peer the app talks to; it can show crafted content and refuse or fake answers about itself, and cannot act on other computers (each computer is its own room and key)                                                                                                                                                                                                                                                       |
| A fresh VM and its template                     | Disk copy; the template is stopped                               | A fresh VM's changes live on its own disk, room and token, and die with it: they never reach the template or another fresh VM. Nothing in a template ever ran an agent session, so each clone starts clean (the template's room, devices and install id are deleted from the clone before it pairs). A session that never ends is cut off at `fresh.expiresAt`. Anything the session exfiltrated through the VM's egress is as exposed as in any VM |

## Measurements

On an Apple silicon Mac (macOS 27), Lima built from `master`, QEMU 11.1:

| Step                                                                                          | Time             |
| --------------------------------------------------------------------------------------------- | ---------------- |
| `create`, `open` (Lima), image cached, one small repository                                   | 56 s             |
| `reset`, `open`                                                                               | 53 s             |
| `start` after `stop`                                                                          | 9 s              |
| `stop`                                                                                        | 2 s              |
| `create`, `allowlist` (QEMU), image download included                                         | 1 min 58 s       |
| `reset`, `allowlist` (QEMU), image cached                                                     | 1 min 45 s       |
| QEMU boot to SSH, image cached                                                                | 13 s             |
| Model call from the VM (Claude Haiku, `omp -p`)                                               | 2–4 s            |
| `create --template`, `open` (Lima, 2 CPUs, 4 GiB), including stopping it                      | 1 min 21 s       |
| `clone`, `open` (Lima), clone to pairing link                                                 | 15–17 s          |
| `create --template`, `allowlist` (QEMU), image cached                                         | 2 min 5 s        |
| `clone`, `allowlist` (QEMU), clone to pairing link (the guest's own boot is about 34 s of it) | 1 min 4 s        |
| Session over to the VM deleted (the done-watcher's two minutes, then the supervisor's delete) | about 2 min 10 s |

## Implementation

| Part               | Where                                                                                                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| CLI                | `packages/coding-agent/src/commands/vm.ts`, `src/vm/cli.ts`                                                                                                              |
| Records and paths  | `src/vm/types.ts`, `src/vm/store.ts`, `src/vm/paths.ts`                                                                                                                  |
| Drivers            | `src/vm/driver.ts` (interface), `src/vm/lima-driver.ts`, `src/vm/qemu-driver.ts`, `src/vm/drivers.ts` (choice)                                                           |
| Guest provisioning | `src/vm/guest.ts`                                                                                                                                                        |
| Supervisor         | `src/vm/supervisor.ts` (host socket routes, `POST /vm/done`, the sweep)                                                                                                  |
| Fresh VMs          | `src/vm/fresh.ts` (clone refusals, sweep rule), `src/vm/lifecycle.ts` (delete), `clone` in the drivers, the clone's identity reset and done-watcher in `src/vm/guest.ts` |
| Egress proxy       | `src/vm/egress-proxy.ts`                                                                                                                                                 |
| GitHub App         | `src/vm/github*.ts`                                                                                                                                                      |
| Gateway budgets    | `packages/ai/src/auth-gateway/budget.ts`, `clients.ts`, `dispatch.ts`                                                                                                    |
| Companion          | `packages/collab-web/scripts/companion-vm.ts`; the relay connection honours `HTTPS_PROXY` (`companion-room.ts`) so `allowlist` VMs reach the relay                       |
| App                | `packages/collab-web/src/components/shell/VmSettings.tsx`, `VmCreateForm.tsx`; wire types `packages/wire/src/vm.ts`                                                      |

## Not done

- **Vendor agents in the VM.** Claude Code and Codex use their own logins, not omp's; the VM's _Agents_ screen shows them as not signed in. They might use the gateway's `/v1/messages` and `/v1/responses` routes through `ANTHROPIC_BASE_URL` and a custom Codex provider; untested.
- **Force-push detection.** The proxy sees ref names and object ids, not history, so a VM can force-push its own non-default branches.
- **Signed commits.** Commits pushed with git are unsigned; commits made through GitHub's API on the App's behalf would be signed.
- **Recent folders.** A newly created VM lists no folders under _Start session_ until a session ran in one.
