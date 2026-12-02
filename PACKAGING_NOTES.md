# dev-mix v0.2.0 packaging contract

The candidate combines official DSH/dsh-base `0.2.2-rc.5`, Chimney `0.20.2`, and first-party `@devneya/dsh-reviewer@0.1.0`. DSH remains a release candidate. Exact source pins are `9c2670d3bce5275e0d1610272958121af87787bb` (DSH) and `55b33aea793f34e3cab48a5579f3e7595031e72e` (Chimney). Node `24.22.0`, npm `11.19.1`, Go `1.27.2`, and Python `3.14.4` are unchanged.

## Frozen inputs and immutable upstream files

`runtime/package-lock.json` records the reviewed dependency resolution. It cannot be replayed with npm ci because Chimney publishes ten `workspace:*` edges inside its bundle. `runtime/locks/<target>.json` records exact registry archives, SHA-512 SRI, physical placements, bundled contents, links, executable shims and approved lifecycle commands. The native build downloads only those archives and fails on missing or drifting inputs. It never resolves dependencies or rewrites upstream manifests. Refreshing locks is an explicit maintainer operation (`scripts/frozen_tree.py lock`), separate from release replay.

The local reviewer is packed from its declared package files into ordinary payload files, with no absolute file dependency or symlink. The first-party runtime carrier declares it as an exact peer; the reference npm lock records the three upstream roots. Pinned lifecycle scripts for node-pty, koffi, protobufjs and dsh-subprocess-local run against the frozen native tree. The build compares every published regular file with its verified archive after these scripts and compares the digests of two independent clean-directory assemblies. The generated `zero-patch-verification.json` records those results. Identical duplicate path spellings in official proxy-package archives are accepted only when their bytes and modes agree.

There are zero dev-mix upstream forks or patches. The old integration patch files, application script and lock normalizer are removed. `plugins/reviewer/cordis.patch.yml` is first-party bundle configuration, not an upstream source patch. The corresponding-source inventory retains build recipe patches used by the official libvips distributor; dev-mix never applies them to its payload.

Build identity binds the source commit, native target/ABI, Node archive, reference lock, target placement lock, reviewer distribution digest, payload ZIP digest and format version. Accepted archives also bind the executable SHA-256, full acceptance report, notices and CycloneDX SBOM.

## Ordinary Node inside one Go executable

Each target produces `dev-mix` (`dev-mix.exe` on Windows), containing a ZIP of ordinary Node, the frozen dependency tree, dynamic assets and legal notices. The launcher validates and extracts the tree, then executes its explicit embedded Node path. Embedded-Node bin shims preserve subprocess behavior without requiring system Node/npm. Startup performs no package install or dependency download. Repair rebuilds only extracted runtime files.

The bootstrap uses supported programmatic profile/runCli APIs. No `--profile` argument is passed, so Chimney's profile updater stays unavailable. The supported standalone install-target flag also prevents SDK installation before preflight or writes. Shipped configuration disables `plugin-manager` and `tool-plugin-manager`, applies workspace-write/ask permissions after upstream defaults, and fails loudly if mandatory frontend/activity/reviewer components or their required services fail activation. The user profile patch is preserved during migration. Updates replace the entire qualified executable.

## Storage and HOME

`DEVNEYA_HOME` must name an absolute private application directory. Linux defaults to absolute `$XDG_DATA_HOME/devneya` or `~/.local/share/devneya`; macOS uses `~/Library/Application Support/devneya`; Windows uses absolute `%LOCALAPPDATA%\devneya`. The launcher refuses roots, HOME, unrelated nonempty directories and unsafe storage links.

`runtime/<build-id>` is replaceable. DSH profiles/credentials are under `data/`, with `data/profiles/devneya` and `data/sessions` pinned by the bootstrap. Caches, temporary files and redacted logs also use the application root. Real HOME/USERPROFILE are preserved for Git, SSH and external tools. Unmodified Chimney shares preferences and legacy session discovery under real `~/.dsh-tui`; `DEVNEYA_HOME` does not isolate those preferences. Existing stock Chimney settings may be read or updated. English is pinned on each launch with `DSH_TUI_LANG=en`; persistent live language switching is not claimed. Old application-root TUI preferences are not migrated implicitly.

## Targets and release gate

| Target | Required baseline | Qualification |
|---|---|---|
| linux-x64 | Ubuntu 22.04; glibc 2.35 | Local 32/32 acceptance, 17/17 doctor on Ubuntu 24.04.4, cold offline UI on Ubuntu 22.04; native CI still required |
| linux-arm64 | Ubuntu 22.04; glibc 2.35 | Pending native GitHub Actions |
| darwin-arm64 | macOS 15 | Pending native GitHub Actions |
| darwin-x64 | macOS 15 | Pending native GitHub Actions |
| windows-x64 | Windows Server 2025 | Conditional preview; omit unless all checks pass |

Run the original 29 scenarios and packaged reviewer scenarios against every distributed executable. Reviewer coverage includes /mix, toggles/footer, /model, tool-free review wire requests, two final cycles, durable unresolved disagreement without a third main response, and cold /resume. Lingering owned-worker cleanup failures remain failures in both the report and exit code.

Build and acceptance alone do not authorize a tag. All four native required targets and the nonpublishing assembly rehearsal must pass from the pushed candidate before Step 4 creates/pushes `v0.2.0`. Step 3 creates no tag and publishes no release. Release assets go to `Devneya/dev-mix`, with checksums, exact metadata, notices/SBOM, corresponding native sources and acceptance receipts. macOS uses ad-hoc signing without notarization; Linux/Windows are unsigned.

The [implementation ledger](IMPLEMENTATION_LEDGER.md) distinguishes current local evidence from historical v0.1.0 receipts and pending CI. The historical [handoff](DSH_TUI_BINARY_HANDOFF.md) remains background requirements; this v0.2 contract supersedes its npm-ci, patched-runtime and private-TUI-preference implementation details.

## Local rehearsal commands

Use a clean committed source tree and the pinned tools. `DEVNEYA_BUILD_DIR` and
`DEVNEYA_DIST_DIR` may point to private absolute output directories; unset them
for the CI layout. `DEVNEYA_ARCHIVE_CACHE` can reuse the verified archive cache.

```sh
python scripts/build.py --target linux-x64
python scripts/build_baseline.py --target linux-x64
node tests/acceptance.mjs --target linux-x64 --directory dist/linux-x64 \
  --rollback-binary .build/rollback/linux-x64/dev-mix
python scripts/package_release.py --target linux-x64
```

The rollback helper validates every application pin before using HEAD^. An
explicit `--baseline-ref COMMIT` selects another committed compatible source.
Its separate `--current-fixture` mode is only for local, nonrelease fixture
preparation; it changes a first-party comment to obtain a distinct payload
identity and records its provenance. It never makes an upstream edit or an
eligible release artifact. Do not compare rc.5 sessions against the historical
rc.2 binary or count that as compatible rollback. Capture the build IDs,
source commits, executable hashes and complete cleanup-aware receipts.
