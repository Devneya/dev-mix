# dev-mix

dev-mix is a self-contained terminal coding harness built on DeepSeek Harness and Chimney TUI. This repository continues the [original TUI project](https://github.com/Devneya/tui). Its [MIT-era binaries, checksums and matching native sources](https://github.com/Devneya/tui/releases/tag/v0.1.0) remain available together.

Devneya licenses its dev-mix code under the [Apache License 2.0](LICENSE). Bundled dependencies and assets retain their respective licenses. The v0.2.0 payload uses official upstream archives without source or manifest edits. The original TUI release remains available under its original terms.

## Local reviewer development

With Node >=24.9.0 and npm, launch the current Path 1 reviewer on unmodified
DSH **0.2.2-rc.5** + Chimney **0.20.2** from your project directory:

```sh
node /absolute/path/to/dev-mix/scripts/dev-mix-local.mjs
```

Use `--help`, `--prepare`, `--refresh`, `--cwd DIR` or `--resume ID` as needed.
`DEV_MIX_HOME` chooses an absolute isolated data root; the default is
`$XDG_DATA_HOME/dev-mix-local` or `~/.local/share/dev-mix-local`. The first run
installs pinned npm dependencies there and links the local reviewer, then
reuses them. It preserves profile Settings and keeps dependencies outside the
checkout. Type `/mix` to configure the roles; Esc returns to chat and its
`Mix: review on` footer. See the [reviewer README](plugins/reviewer/README.md)
for setup, storage and verification commands.

A real Linux x64 PTY verifies startup, the role scene/toggle, footer and normal
exit code 0. Live GLM/DeepSeek review quality remains unverified. Standalone v0.2.0 qualification is tracked in the [implementation ledger](IMPLEMENTATION_LEDGER.md). This development route is separate from the executable
workflow below.

## v0.2.0 candidate

The compatibility set is DSH/dsh-base **0.2.2-rc.5**, Chimney **0.20.2**, and first-party **@devneya/dsh-reviewer 0.1.0**. DSH remains a release candidate. Build tools remain Node 24.22.0, npm 11.19.1, Go 1.27.2 and Python 3.14.4. Frozen target placement locks verify official npm archives by SHA-512 SRI; the ten bundled workspace references stay unchanged. No upstream forks or patches are used.

Local Linux x64 and GitHub Actions results are recorded separately in the [implementation ledger](IMPLEMENTATION_LEDGER.md). All four native Linux/macOS CI receipts and the nonpublishing assembly rehearsal must pass before Step 4 tagging. Windows remains conditional. No v0.2.0 tag or publication is authorized by Step 3.

Local Linux x64 qualification passes all 32 packaged acceptance scenarios and 17 doctor checks, including cold offline startup in Ubuntu 22.04. The build host is Ubuntu 24.04.4; native GitHub Actions qualification remains pending.

## Download and start

When a dev-mix release is available, download the archive for your operating system and CPU from [GitHub Releases](https://github.com/Devneya/dev-mix/releases), extract it, and run the executable from your project directory. The executable is named `dev-mix` on Linux and macOS, and `dev-mix.exe` on Windows.

```sh
cd /path/to/project
./dev-mix
```

For a qualified Windows preview build, when available, open a terminal in the project and run:

```powershell
cd C:\path\to\project
.\dev-mix.exe
```

Chimney selects the containing Git worktree root when launched inside a Git repository; outside Git, the current directory becomes the workspace. First launch opens the TUI without downloading packages. Use `/provider` to configure an inference provider and `/model` to select a model. You can configure another provider without first entering a DeepSeek API key. Inference requires a configured provider or local model server.

## Commands

The dev-mix command line is:

```text
dev-mix [--cwd DIR] [--resume ID]
dev-mix --version
dev-mix --help
dev-mix doctor [--json]
dev-mix repair
```

`--cwd DIR` chooses the project workspace. Without it, dev-mix uses the current directory. `--resume ID` resumes a saved session by ID. In the TUI, `/resume` opens the session browser so you can select a saved session. `doctor` reports embedded versions, platform, application paths, missing optional tools, and validation problems. `doctor --json` writes the same diagnostics in JSON without exposing credentials. `repair` rebuilds the extracted application runtime from the copy embedded in the executable; it preserves profiles, credentials, preferences, and sessions.

## Application data

DSH profiles, credentials, sessions, extracted runtime, caches and logs live under one application root. Set `DEVNEYA_HOME` to an absolute, private directory to choose another root. The root cannot be a filesystem root or your home directory. An existing nonempty directory without dev-mix's ownership marker is refused, so dev-mix will not claim unrelated files.

| Platform | Default application root |
|---|---|
| Linux | `$XDG_DATA_HOME/devneya` when `XDG_DATA_HOME` is absolute; otherwise `~/.local/share/devneya` |
| macOS | `~/Library/Application Support/devneya` |
| Windows | `%LOCALAPPDATA%\devneya` (requires an absolute `LOCALAPPDATA`) |

The root separates replaceable runtime files from user data:

```text
<application-root>/
  runtime/<build-id>/   # extracted Node runtime and application code
  data/profiles/devneya/ # DSH profile and provider configuration
  data/sessions/        # saved DSH sessions and attachments
  cache/
  logs/                 # diagnostics with secrets redacted
```

DSH-owned profiles, provider credentials and sessions are isolated beneath `data/`. The launcher preserves your real `HOME` and `USERPROFILE` so Git, SSH and external tools use their normal configuration. Unmodified Chimney **shares TUI preferences at `~/.dsh-tui`** (on Windows, the real user home); its legacy session browser can also discover sessions there. `DEVNEYA_HOME` does not redirect that directory. Existing Chimney preferences may therefore be read or changed. The launcher pins `DSH_HOME`, `DSH_TUI_SESSION_ROOT` and `DSH_TUI_LANG=en`; language starts in English on each launch. Persisted live language switching across launches is not promised. Old application-root `tui/` preferences are not silently migrated.

The managed profile manifest is migrated to the shipped bundle list while preserving extra user bundles and all bytes of the user’s `cordis.patch.yml`. A separate shipped configuration layer disables plugin-manager mutation tools and restores workspace-write/ask permissions, including Windows. Mandatory frontend, activity and reviewer startup failures terminate the application. `/mix` configures Working, Live and Final review roles; `/model` remains the Working model picker.

The project workspace stays in the directory you selected. dev-mix does not reuse or modify an existing DSH installation, global packages, package-manager caches, or shell configuration.

## Update and uninstall

`/update` is unavailable because the release bootstrap supplies the profile programmatically, without a profile CLI argument. Plugin install/remove/update tools are disabled in the shipped composition. To update, replace the whole executable with the executable from a newer qualified release. Its embedded build identity selects the extracted runtime while the application root keeps profiles, credentials, preferences, and sessions separately. Use `repair` when the extracted runtime is damaged; it does not erase application data.

To uninstall, remove the executable and its downloaded archive. This leaves the application root in place. Removing the root also deletes dev-mix's settings, credentials, caches, logs, sessions, and extracted runtime. Project files remain in their workspace directories.

## External tools and optional capabilities

The bundled application runtime does not require system Node, Bun, DSH, npm, pnpm, or a package manager. Some integrations can use external programs or services, such as Git, ripgrep, Neovim, a browser, or an MCP server. Those capabilities are available only when the relevant program or service is installed and configured; they are not prerequisites for opening the basic TUI. A configured inference provider or local model server is needed to run a model.

## Supported platforms and signing

The release matrix is below. Every published Linux/macOS executable must pass the complete acceptance suite (the original 29 scenarios plus packaged reviewer qualification). The build manifest and acceptance report record the exact runner image and tested OS; compatibility with older OS versions is not inferred.

| Target | Qualification baseline | Native CI environment |
|---|---|---|
| Linux x64 | Ubuntu 22.04; glibc 2.35 | `ubuntu-22.04` |
| Linux arm64 | Ubuntu 22.04; glibc 2.35 | `ubuntu-22.04-arm` |
| macOS arm64 | macOS 15 | `macos-15` |
| macOS x64 | macOS 15 | `macos-15-intel` |
| Windows x64 | Windows Server 2025; conditional preview | `windows-2025`; omitted unless fully qualified |

Windows is currently unqualified. Its bundled LibreOffice helper has unresolved native runtime dependencies, including Visual C++ runtime DLLs. A Windows download is supplied only when the release notes explicitly report successful qualification.

Linux and Windows executables are unsigned. macOS executables are ad-hoc signed and are not notarized. No paid signing is planned. Release notes state which targets passed acceptance; each platform archive records the exact bundled versions.

## Licenses and corresponding sources

Each platform archive contains third-party notices and an SBOM. The executable also embeds them under `runtime/<build-id>/legal` after extraction. A separate native-source archive contains the pinned native library sources, Rust dependency sources and upstream build recipes (including patches already used by the official libvips distributor). dev-mix does not apply those patches or change upstream payload files. The source index and original license bytes are tracked in [`third_party`](third_party/README.md).
