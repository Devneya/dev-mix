# @devneya/dsh-reviewer

Apache-2.0, zero-build-step ESM reviewer bundle for official, unmodified
DSH **0.2.2-rc.5** and Chimney **0.20.2**. It supplies read-only review,
inline status, native Settings and the `/mix` role picker. Standalone
executable packaging is separate.

Add the installed package to the profile's `dsh.profile.bundles`, after the DSH
base and Chimney bundles. Its `dsh.bundle.patch` inserts the stable Cordis entry
`devneya-reviewer`. No upstream source changes or integration patches are needed.

`/mix` opens a full-screen keyboard picker showing Reviewer on/off, Working
model, Live reviewer and Final reviewer together. Use Up/Down to navigate,
Enter to toggle/select, and Esc to return or close. Pick a configured
provider/model, preview its thinking efforts, then select an effort to apply.
Live and Final each offer **Inherit working model**, which clears that role's
entire override. The Working role uses the host's model/effort persistence and
respects its busy/refusal guards; reviewer roles use DSH Settings. Provider
credentials stay in their existing provider configuration. Reviewer settings
apply profile-wide; Working selection applies to the current session. Esc waits
while an accepted save finishes. If model selection succeeds but effort saving
fails, the error identifies the selected route and the unsaved effort.

`/mix on` and `/mix off` persist the reviewer toggle; `/mix status` prints all
three roles and the enabled state. Bare `/mix` returns an explicit unavailable
result in headless DSH. The core reviewer needs only `agents` and `llm`:
commands, Settings and every Chimney service are soft-probed and optional.
Optional commands, scene, Settings section and status registrations react to
Cordis service arrival, removal and replacement without restarting core review.
The scene and status component create elements and hooks with the host React;
this package neither imports nor depends on React.

Chimney's native `/settings` screen includes **Mix / Reviewer** with enabled,
live/final provider, model and thinking-effort fields. Empty route fields
inherit; use `/mix` for route-specific model/effort choices. All writes retain
the running volatile configuration and session state. Settings may omit values
equal to the composition base from the saved patch.

Above the prompt, a compact view shows observation, provisional final review
(cycle 1/2 or 2/2), awaiting correction, unresolved disagreement or incomplete
review. It is empty when idle and clean. An unsupported-effort fallback is
shown concisely, including after a clean verdict. One footer field stays within
Chimney's normal 16-cell budget (`Mix: review on/off`, `Mix: reviewing`,
`Mix: disputed`, `Mix: incomplete`). There is no reviewer side panel.

Initial status binds from the existing agent registry or `agent/created`,
because Chimney emits no initial `tui/session-switched`. Later switches use
the host-mediated notification. The package-root `dsh-plugin.json` lets
Chimney's normal Loader admit that optional notification contract; no intercept
permission or user grant is requested. All registrations and subscriptions are
released on plugin disposal. Admission checks react to service/lifecycle events;
because the host also admits asynchronously without a notification, a fallback
uses the pinned host's own 200ms/20-second admission retry window. Success,
permanent refusal, expiry and disposal stop retries. Admission failures appear
in status. Delegated child sessions (`session.header.origin: subagent`) are
excluded from review and initial foreground binding.

Configuration lives in the profile's `cordis.patch.yml`, editable through DSH
Settings (`ctx.settings.update('devneya-reviewer', values)`). All three fields
are volatile: updates retain the running plugin and its session state.

```yaml
- id: devneya-reviewer
  config:
    enabled: true
    # Omit live/final to inherit the active working model and effort.
    live:
      reasoningEffort: low
    final:
      provider: your-configured-provider
      model: your-model
      reasoningEffort: max
```

Provider and model inherit individually when omitted. An effort-only override
inherits the working provider/model. A different route without an explicit
effort uses that adapter's default. Effort IDs come from `resolveModelInfo()`;
unsupported requests fall back to the adapter default with a visible state
note. Credentials remain with the existing configured provider. There is no
provider-specific link, second-model requirement, or plugin token/time cap.
Adapter-owned model defaults still apply.

The runner passes every message from `agent.session.deriveMessages()` intact,
including assistant tool calls and returned results, then appends request-local
review instructions. It invokes `ctx.llm.stream()` outside AgentLoop with
`tools: []` and no `toolHistory`. Unexpected reviewer tool calls are rejected;
the provider adapter may omit developer-role messages without `toolHistory`.
the reviewer has no tool executor. It can advise the working agent to run a
check. Verdict syntax is `VERDICT: OK` or `VERDICT: FINDINGS` followed by text.

Every call has an explicit `outcome`: `no_issue`, `findings`, `incomplete`,
`disabled`, or `unconfigured`. Empty/malformed output, errors, cancellation and
thinking-only exhaustion are incomplete. A truncated approval cannot approve
work. Usable findings from an exhausted response retain a coverage note.
Normalized provider failures preserve their machine-readable `errorCode`.
Only standalone verdict lines outside fenced examples conflict with FINDINGS;
findings may quote `VERDICT: OK` in prose or code. OK remains exact.

Nonempty committed tool results schedule asynchronous live review after every
call in the assistant's parallel tool batch has settled. Historical surface
replacements do not trigger review or populate the pending batch. There is
one live call per session; newer results coalesce into the next call. Newer
work, completion, cancellation or disposal invalidate old output. Advice never
triggers review itself. At completion, live work is cancelled and stays
suppressed through final correction. Final cycle 1 may steer the working agent
to fix or rebut findings. Cycle 2 may append unresolved disagreement directly
to the durable surface, leaving the inbox empty and waking no third response.
Approval, incomplete review and disabled review all release completion; only
explicit OK reports `no_issue`. Each eligible root `turn/start` resets the cap,
including goal-origin turns; correction steps preserve it. Non-reviewer
`next-step` inbox insertions immediately invalidate old output before commitment
as a user message. A superseded final attempt does not spend its cycle or mark
completion reviewed; the next candidate is checked in that same cycle.
`next-turn` follow-ups belong to the following turn. Editing only Live leaves
Final running, and editing only Final leaves Live running. An enabled Final
route edit reruns its held gate within the same cycle.

Chimney recognizes the two-block `Team message from Reviewer:` agent-message
relay. Live findings and both final cycles use that same framing. The cycle-2
publication uses `session.append('user/message', relay, { surfaceOp: 'append' })`.
These are shared conversation messages, so later turns can see the advice and
cold session replay can render it without inference.

Other plugins can inject the `reviewer` service and call:

```js
const snapshot = ctx.reviewer.getSessionState(sessionId);
const unsubscribe = ctx.reviewer.subscribeState(sessionId, snapshot => {
  // Immediately receives current state (or undefined), then immutable updates.
});
```

State includes `phase`, `turn`, `cycle`, `pending`, `liveInFlight`, `snapshotSeq`,
`lastLive`, `lastFinal`, `lastDelivery`, `droppedLive`, `lastHumanSeq` and
`turnStartSeq`. Sequence fences update incrementally; status refresh never
copies or scans the session history, and a turn reset clears `lastLive`.
Outcomes include route
and status notes; dropped live outcomes carry `disposition: 'dropped'` and must
not be shown as current advice. State is process-local; durable findings use
the session surface. Agent/session disposal emits a final `disposed` snapshot,
removes the state and subscriptions, and aborts owned work. UI observer failures
cannot break the main loop. Unsubscribe when a view unmounts.

From this directory, with Node >=24.9.0:

```sh
npm install --package-lock=false
npm test
```

The tested runtime is Node **24.22.0**, npm **11.19.1**. The manifest pins DSH,
dsh-base, Chimney, Schemastery and the test adapter's pi-ai catalog. Use a fresh directory
for a clean install. The official Chimney dependency manifests contain bundled
`workspace:*` references, so this upstream pair does not support an untouched
`npm ci` reinstall. Do not normalize its manifests or patch upstream. A prepared
installation of these exact versions can instead be reused by symlinking this
directory's ignored `node_modules` to that installation's `node_modules`.

```sh
ln -s /absolute/path/to/pinned-install/node_modules ./node_modules
npm test
```

`npm test` runs **192 tests: 132 unit and 60 integration**. Stage 2C adds
40 unit and 18 integration regressions to the Stage 2A/2B suite, covering all
eight independent audit findings. `npm run test:unit`, `npm run test:integration` and
`npm run test:ui` select those groups.

Core integration tests launch fresh DSH profiles in child processes with private
temporary homes and a loopback SSE provider. Cold tests close the live
persistence handle, start another process, call `ctx.agents.resume()`, then use
Chimney's `translateReplay()`, projection and actual `TeamMessageBubble`.
They compare live/cold rendering and assert zero additional inference calls.
The mock model capacity comes from the installed upstream catalog; the core
fixtures impose no invented generation ceiling or inference watchdog.

UI integration tests use the real 0.20.2 scene/status/Settings services, normal
manifest admission, DSH command execution and revision-fenced native Settings
writes. The actual host React, themed UI, Ink reconciler, input decoder and
screen buffers run against isolated terminal streams. Tests send Up/Down,
Enter and Esc bytes; exercise all roles, route-specific effort previews,
late-preview isolation, inheritance reset and busy/error paths; reload saved
settings in a new process; and unload the plugin with zero remaining views,
fields, sections, commands or session-switch subscriptions. Status rendering
uses controlled snapshots for each phase; a real channel switch separately
checks the actual reviewer's foreground binding.
Additional lifecycle integration uses the released Cordis implementation to
exercise late optional-service mounts, replacement, cleanup and permanent
DecisionEvents admission refusal. Status refresh tests forbid session snapshot
reads. Working-save tests wait for actual decoded Esc delivery while both
model and effort persistence are held in flight.

`npm run test:headless` reruns **128 core tests (95 unit + 33 integration)**,
including the Stage 2C regressions, with the
Chimney extension, scene, settings-section and plugin-host rows disabled and
their absence explicitly checked. A separate UI integration case also loads
a DSH-only profile with no Chimney bundle. Commands and Settings remain optional
DSH services; unit tests exercise complete absence of every UI-facing service.

Verify the pinned installation against cached, official npm tarballs:

```sh
REVIEWER_UPSTREAM_ROOT=/absolute/path/to/pinned-install npm run test:integrity
```

The six integrity tests read `package-lock.json` plus `evidence/*.tgz`, verify
each archive's original npm integrity, and compare every published file byte
for byte (4,270 files for the qualified install). Set
`REVIEWER_UPSTREAM_TARBALLS` if the archives are in another directory. The check
reads the installation and never rewrites it or downloads dependencies.

Test data uses temporary directories and a local placeholder key; no test reads
a user's provider configuration. Real-provider review quality, a complete
interactive Chimney PTY boot and standalone-release/platform qualification
remain outside these test receipts.
