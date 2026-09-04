# OpenStrawberry

> **WORK IN PROGRESS.** OpenStrawberry is an active development build. The
> installers below are an unsigned prerelease: they will warn on SmartScreen and
> Gatekeeper, and they are not a stable release. Install them only if you are
> comfortable with that.

A local-first, open-source desktop browser with browser-native AI Companions,
review-first multi-agent orchestration, per-agent encrypted credentials, and
privacy-aware migration. Real Chromium browsing, not a mockup.

## Download

Pick your platform:

[![Download for macOS](https://img.shields.io/badge/Download-macOS-f3f1f4?style=for-the-badge&logo=apple&logoColor=white&labelColor=1a191d)](https://github.com/justapileofashes/openstrawberry/releases/download/v0.1.2-alpha.3/OpenStrawberry-mac-universal.dmg)
[![Download for Windows](https://img.shields.io/badge/Download-Windows-f3f1f4?style=for-the-badge&logo=windows&logoColor=white&labelColor=1a191d)](https://github.com/justapileofashes/openstrawberry/releases/download/v0.1.2-alpha.3/OpenStrawberry-win-x64.exe)
[![Download for Linux](https://img.shields.io/badge/Download-Linux-f3f1f4?style=for-the-badge&logo=linux&logoColor=white&labelColor=1a191d)](https://github.com/justapileofashes/openstrawberry/releases/download/v0.1.2-alpha.3/OpenStrawberry-linux-x86_64.AppImage)

> **These installers are unsigned and unnotarised.** Windows SmartScreen and
> macOS Gatekeeper will warn about them. They carry no provenance beyond their
> published checksums, and they are a development build rather than a stable
> release. Verify what you downloaded against `SHA256SUMS.txt` on the
> [release page](https://github.com/justapileofashes/openstrawberry/releases)
> before running it.

Every artifact, including the Linux packages the button row does not cover:

| Platform | Installer |
|---|---|
| macOS (Apple silicon and Intel) | [`OpenStrawberry-mac-universal.dmg`](https://github.com/justapileofashes/openstrawberry/releases/download/v0.1.2-alpha.3/OpenStrawberry-mac-universal.dmg) |
| Windows 10 and 11, 64-bit | [`OpenStrawberry-win-x64.exe`](https://github.com/justapileofashes/openstrawberry/releases/download/v0.1.2-alpha.3/OpenStrawberry-win-x64.exe) |
| Linux — runs anywhere | [`OpenStrawberry-linux-x86_64.AppImage`](https://github.com/justapileofashes/openstrawberry/releases/download/v0.1.2-alpha.3/OpenStrawberry-linux-x86_64.AppImage) |
| Linux — Debian and Ubuntu | [`OpenStrawberry-linux-amd64.deb`](https://github.com/justapileofashes/openstrawberry/releases/download/v0.1.2-alpha.3/OpenStrawberry-linux-amd64.deb) |
| Linux — Fedora and RHEL | [`OpenStrawberry-linux-x86_64.rpm`](https://github.com/justapileofashes/openstrawberry/releases/download/v0.1.2-alpha.3/OpenStrawberry-linux-x86_64.rpm) |

### Windows, with Scoop

Scoop extracts a portable build rather than running an installer, so SmartScreen
does not warn about it, and the manifest puts OpenStrawberry in the Start menu —
so it turns up in taskbar search like any other application.

```bash
scoop install https://github.com/justapileofashes/openstrawberry/releases/download/v0.1.2-alpha.3/openstrawberry.json
```

What that install cannot do is make OpenStrawberry your default browser or claim
file types: those are registry entries the NSIS installer writes and a portable
extraction does not. Use the `.exe` above if you want it to be the default.

### macOS, with Homebrew

Not yet. Homebrew stopped supporting casks that fail Gatekeeper on 2026-09-01,
so a cask cannot install an unsigned build — the cask is written and generated
with each release, and starts working once the macOS artifacts are notarised.

Or build it yourself — an unsigned local build is fine to run, and only
distribution is gated:

```bash
pnpm install --frozen-lockfile && pnpm package
```

## Status

There is **no stable release**. The current published version is
**v0.1.2-alpha.3**, an unsigned prerelease — see [Download](#download). The
in-app updater is **off** while the installers are unsigned, and says so with the
reason; update by downloading a new build from the releases page. Nothing in this
repository should be treated as production software.

| Area | State |
|---|---|
| Desktop shell (Electron, hardened main/preload/renderer split) | Built |
| Real Chromium browsing, tabs, split panes | Built |
| Obsidian Relay chrome | Built; responsive behaviour below the minimum width outstanding |
| Migration and encrypted password staging | Built; not yet exercised end to end against real exports on every platform |
| Agent panel and encrypted per-agent credential store | Built |
| HTTP providers and local CLI adapters | Built. A configured agent sends prompts to a provider and can start an allowlisted local program — see [`docs/SECURITY.md`](docs/SECURITY.md) for what each is permitted |
| Review-first orchestration | Built. A plan is reviewed and approved before any step runs |
| Browser fundamentals (downloads, tracker blocking, reader mode, media controls, tab groups, workspaces, command palette) | Built |
| Updater | Built against GitHub Releases with a real `electron-updater` transport, and **gated shut**: the gate is a conjunction of four facts, and `ARTIFACTS_SIGNED` is false while the published installers are unsigned. An update is the one feature that fetches code and runs it, and a checksum served from the same place as the file is not a signature. Checking, downloading, and installing remain three explicit user actions for when it opens; see [`docs/UPDATES.md`](docs/UPDATES.md) |
| Three-platform packaging | All six artifacts build and verify on their own runners, including the portable Windows ZIP that Scoop installs. Neither the DMG nor the Linux packages have been launched on their platforms |
| Signed releases | Pipeline complete and enforced by tooling; blocked on signing credentials |

The working checklist is kept locally, outside the repository.

## Principles

- **Local-first.** Browsing data, credentials, and agent state stay on the
  machine. No account is required and no telemetry is collected.
- **Review-first agents.** Every agent task presents a plan naming its context,
  expected artifacts, likely side effects, approvals, and budgets before it
  runs. No hidden agent swarm.
- **Explicit context.** The user selects and inspects browser context before it
  is shared with any agent.
- **No side effects on your behalf.** A meeting transcript becomes traceable,
  reviewable work — decisions and action items that each cite the turns they
  came from, and follow-up drafts you edit and keep. Nothing is sent,
  scheduled, or filed for you, and approving a draft records a decision rather
  than performing an action. Having a transcript read is a separate matter, and
  the panel says so: it names where the text is about to go, whether that is a
  hosted provider or a runtime on your own machine, and it tells you when a
  meeting was long enough that only its first part was sent.
- **Honest messaging.** Implemented work and planned work are distinguished
  everywhere, including in this README.

## Security posture

The Electron main process is trusted; the renderer and all guest views are not.
Guest content runs with `contextIsolation`, no Node integration, and the sandbox
enabled, in an app-owned session partition. Navigation is restricted to HTTP(S)
plus the single internal page `about:blank`. Browser permission requests are
denied by default. Per-agent credentials are encrypted with Electron
`safeStorage`; if OS encryption is unavailable, OpenStrawberry refuses to store
the credential rather than falling back to plaintext. Meeting transcripts follow
the same rule and the same cipher: encrypted at rest, or not written down at
all.

Raw credentials, browser passwords, session tokens, and absolute local paths are
kept out of the renderer, snapshots, orchestrator plans, logs, error messages,
artifacts, and fixtures.

See [`docs/SECURITY.md`](docs/SECURITY.md).

## Development

Requires Node 24+ and pnpm 11+.

```bash
pnpm install --frozen-lockfile
```

```bash
pnpm dev
```

Validation gate, run before any milestone is considered complete:

```bash
pnpm install --frozen-lockfile && pnpm check && pnpm test && pnpm build
```

## Documentation

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — trust boundaries, capability surface, and runtime ownership
- [`docs/SECURITY.md`](docs/SECURITY.md) — security controls and residual risks
- [`docs/MIGRATION_PRIVACY.md`](docs/MIGRATION_PRIVACY.md) — exactly what migration reads, refuses to read, and writes
- [`docs/RELEASES.md`](docs/RELEASES.md) — signing gate, artifact rules, and the unsigned-prerelease exception
- [`docs/UPDATES.md`](docs/UPDATES.md) — updater state machine and activation gate

## Licence

[MIT](LICENSE)
