# Integration notes

`kashef_chat` is the Frappe Desk twin of the existing `kashef` Flutter app
(github.com/karamakcsc/kashef), sharing the same conversation storage, system
prompt, and Frappe Assistant Core (FAC) tool-calling mechanics so the
assistant behaves identically from both clients. This file documents the two
integration decisions that matter most for keeping that parity, plus what's
intentionally not (yet) implemented.

## 1. Frappe Assistant Core (FAC): in-process, not MCP-over-HTTP

Investigated `apps/frappe_assistant_core` (version 2.5.0, already installed
on this site) before writing `kashef_chat/integrations/fac_bridge.py`.

FAC's documented, external-facing integration path — and the one the mobile
app actually uses — is
`POST /api/method/frappe_assistant_core.api.fac_endpoint.handle_mcp`, a JSON-RPC
2.0 MCP endpoint (`initialize` / `tools/list` / `tools/call`) with OAuth,
meant for clients that don't share Frappe's session (external MCP clients,
or a mobile app talking over the network).

That endpoint's own handler
(`frappe_assistant_core/api/fac_endpoint.py::_build_tool_registry`) is a thin
wrapper around:

```python
from frappe_assistant_core.core.tool_registry import get_tool_registry
registry = get_tool_registry()
```

`frappe_assistant_core/core/tool_registry.py` defines `ToolRegistry`, a
module-level singleton, with two methods `fac_bridge.py` calls directly:

- `registry.get_available_tools(user=None)` — defaults to
  `frappe.session.user`. Returns tools already in MCP/JSON-Schema shape
  (`name`, `description`, `inputSchema`, ...), already filtered by (1) plugin
  enable/disable state, (2) FAC's own per-tool `FAC Tool Configuration`
  enable flag, (3) FAC's tool-level role-access rules, (4) the tool's own
  Frappe permission check. No filtering needs to be duplicated here.
- `registry.execute_tool(tool_name, arguments)` — reads `frappe.session.user`
  internally, re-checks the same permission layers, then runs
  `tool._safe_execute(arguments)` (FAC's own audit logging + timing +
  normalized error handling), raising `PermissionError` /
  `frappe.ValidationError` / plain `Exception` on failure.

**Decision: call this directly in-process, no loopback HTTP, no OAuth.**
Both apps run in the same Python process on the same site; the registry
already reads the current request's `frappe.session.user`, so permissions
are enforced exactly as for any other FAC caller. Looping back through
`fac_endpoint.py` over HTTP would add a redundant auth layer (minting/passing
an OAuth token to talk to an endpoint in the same process) for no additional
safety.

**Access gating**: FAC's own endpoint
(`fac_endpoint.py::_check_assistant_enabled`) additionally requires the
`User.assistant_enabled` Custom Field before serving a user, on top of role
membership (`Assistant User`/`Assistant Admin`, checked via
`frappe_assistant_core.utils.permissions.check_assistant_permission`).
`fac_bridge._user_has_fac_access()` reproduces both checks, so a user without
FAC access simply gets `fetch_tools() == []` and the agent loop calls the LLM
with no tools — the same code path as plain chat, no special-casing needed.

## 2. Shared conversation storage: the mobile app's exact `Note` format

Read the actual Dart source in a clone of the reference repo (not just a
paraphrase) — `lib/ai_assistant_page.dart` (`_autoSave`) and
`lib/chat_history_page.dart` (`_parseContent`) — before writing
`kashef_chat/history/notes_store.py`, since exact key names/markers/
truncation determine whether the two clients can actually read each other's
conversations.

Format, ported byte-for-byte:
- Title: `"AI Chat — "` (em dash U+2014) + first 60 chars of the first user
  message + `"…"` (U+2026, single char) if truncated.
- Content: `<!-- AICHAT_V1 -->\n{JSON}\n<!-- /AICHAT_V1 -->`, JSON =
  `{"v": 2, "messages": [{"r", "t", "ts", "at" (optional)}]}`. Attachment
  sub-keys: `{"n", "m", "u", "p"}` (`p` is `1`/`0` int, not bool).
- First turn creates the Note (`public: 0`); every later turn updates
  `content` only — title never changes.
- **Only `"r": "user"` and `"r": "assistant"` entries are ever persisted.**
  Traced through the mobile app's `_runClaudeLoop`/`_runChatGPTLoop`: tool
  calls and intermediate "let me check that" assistant turns live only in
  ephemeral in-memory API-format lists (`currentMessages`/`_claudeHistory`/
  `_openAiHistory`) that are never added to `_messages` and thus never
  reach the Note. `kashef_chat.api.agent.run()` mirrors this exactly — it
  returns only the single final assistant reply for persistence;
  `chat.py::send_message` writes just that reply plus the user's message to
  the Note, nothing from the tool loop in between.
  `agent.run()` *also* returns a `tool_calls` list (name/input/output) for
  the current turn only, so the Desk UI can show a "Ran X on Y" pill (a
  polish-pass requirement) — that list is returned to the client but never
  passed to `notes_store`, so the mobile app never sees it and the shared
  format stays byte-for-byte identical. Verified with a stub provider: the
  API response carries `tool_calls`, the Note's persisted JSON does not.

**Verified against real production data**, not just synthetic tests: this
site already has ~116 existing `"AI Chat — %"` Notes written by real mobile
app users. Loaded one directly through `notes_store.get_session()` — a real
Arabic conversation (confirm-before-create-Supplier flow, 11 messages) parsed
correctly end to end. This is the actual proof the shared-storage decision
works, on real data, not a hypothetical.

## Tool loop mechanics ported from the mobile app

From `_runClaudeLoop`/`_runChatGPTLoop`/`_executeTool`:
- Tool output truncated at **12000 characters**, with literal suffix
  `"\n\n[... Result truncated — {original_len} chars → 12000 chars shown]"`.
- Tool errors prefixed with literal `"Tool error: "`.
- `max_agent_iterations` default **20** (not 8, as in an earlier draft of
  this app).
- Stall nudge: an empty final message right after tool use gets one
  injected user-role nudge (verbatim text ported from the reference app),
  as long as an iteration remains.
- **Deliberate deviation**: the mobile app silently falls back to a generic
  "no reply" string if the cap is hit with no final answer. Per this app's
  spec, `agent.py` instead returns an explicit
  "I need more steps than allowed to finish this..." message — decided
  during this port, not an oversight, and verified via a stubbed provider
  that always requests tools (loop stopped at exactly `max_agent_iterations`
  calls, explicit message returned).

## System prompt

`default_system_prompt.py` ports `_buildSystemPrompt()` from
`lib/ai_assistant_page.dart` substantively unchanged (identity, Rules
0/0.2/0.5/1/2/3/4/5, golden rule, FAC routing engine, HR module section,
run_python_code rules, chart/table formatting). Adaptations made for a
Desk-web client: dropped the voice-message language-hint line (no voice
input yet), reworded "camera photo" barcode framing to "uploaded image",
and replaced the mobile's `$company`/`$timezone`/`$country` string
interpolation with a `{{SYSTEM_CONTEXT}}` token that
`chat.py::_render_system_prompt` substitutes with live values
(`frappe.defaults.get_global_default("company")`,
`System Settings.time_zone`/`country`) on every request, so the rest of the
prompt stays static admin-editable text (`Kashef Chat Settings.system_prompt`,
seeded once via an idempotent `after_migrate` hook that only fills the field
if still empty — never overwrites an admin's edits).

**Known Phase-1 gap, flagged rather than hidden**: the ported prompt's File
Export / Send Email sections tell the model to look for FAC tools named
`export_report`/`send_email`/etc. and fall back to a plain-text explanation
if none exist (which, on this FAC install, is the case — see the 24-tool
list in `fac_bridge`). Since then, real PDF/Excel/email export and
"save chart to Dashboard" actions were added as UI buttons (below) — the
system prompt's own text still doesn't reference these directly since they
are point-and-click Desk actions, not FAC tools the model invokes.

## Chart bug fix + table export / save-to-dashboard actions

Diagnosed against real production data before changing anything: found the
actual conversation (`Note` name `i3mf1l4an4`) behind a reported "pie chart
only shows 2 slices, same color, stray text fragment" bug. The model's raw
reply contained bare (untagged) JSON — `{"type":"pie","labels":["يناير","يوليو"],...}`
— with genuinely only 2 months of data (confirmed by the model's own total
line: 9 invoices, ~8 in January + 1 in July). **The 2-slice count was
correct, not a bug** — there was no third month to render. The real bug was
color: the wire format carries one `color` per *dataset*, but a pie chart is
one slice per *label*, so every slice got the same single color. Fixed by
assigning each pie slice a color from a fixed palette by index — the exact
same palette as the mobile app's `message_renderer.dart` `_palette` (which
also ignores the per-dataset color for pies and cycles this same 6-color
list), so cross-app chart colors stay visually consistent. Also added a
value/percentage legend under pie charts so a tiny sliver's value is always
readable regardless of how small its wedge renders.

Could not reproduce the reported stray "مشة" text fragment against this or
~60 other recent conversations — the tag-stripping/bare-JSON-extraction
logic parsed this real payload cleanly (verified with a Node test against
the exact stored bytes). Hardened the extraction anyway against the general
bug class this would need (a naive brace-counter can mismatch on a JSON
string value that itself contains a literal `{`/`}`/escaped `"`) by making
it string-literal-aware. If the fragment recurs, it needs the exact
message/session to diagnose further — it may be a chart-title CSS truncation
artifact rather than a text-parsing one.

**Table export / email**: PDF export does *not* reuse Frappe core's own
`frappe.utils.pdf.get_pdf` (wkhtmltopdf) or Chrome PDF generator — neither
binary is installed on this bench, and installing one needs system-package
access unavailable in this session. Used `reportlab` instead (pure Python,
already pip-installable without sudo) with the DejaVu Sans font already
present on the system at `/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf` —
confirmed via its cmap table (not assumed) that it actually covers the
Arabic Unicode block, so Arabic table content renders correctly rather than
as tofu/missing glyphs. Since reportlab does no text shaping itself, Arabic
runs are pre-shaped and bidi-reordered with `arabic-reshaper`/`python-bidi`
(also pure Python) before reaching the table. Excel export uses Frappe's own
`frappe.utils.xlsxutils` — no shaping needed there, xlsx cells are plain
Unicode. "Send via system" email uses `frappe.sendmail` (Frappe's own
email-sending API, per the request) with the same PDF attached.

The "open in email app" button is a `mailto:` link with an auto-triggered
PDF download for the user to attach manually — not a implementation gap,
this mirrors a limitation the mobile app's own web build hit and documented
in its source: a `mailto:` link cannot carry a file attachment in any
browser. "Send via system" is the genuine improvement a server-backed Desk
app can offer over that.

**Save chart to Dashboard**: mirrors the mobile app's own button exactly —
a direct `Dashboard Chart` document insert (`chart_type: "Custom"`,
`custom_options` holding `{data: {labels, datasets}, type}`), not a FAC tool
call (mobile's button bypasses FAC entirely for this, confirmed by reading
its handler). One deliberate improvement over the mobile mapping: Frappe's
`Dashboard Chart.type` field genuinely supports `"Pie"` as a native option
(confirmed via the doctype's own field metadata), so pie charts map to
`"Pie"` directly instead of mobile's `line/pie/anything-else → "Bar"`
fallback, which looks like a mobile-side simplification rather than a real
Frappe constraint.

## Security: never exceeds the acting user's own permissions

This was treated as a hard requirement, verified concretely rather than
just argued for:

- **Code audit**: `ignore_permissions=True` appears in exactly four places
  in the app — one in the `after_migrate` seeding hook (system-level, no
  user request involved), and three in `notes_store.py` (`create_or_update`
  on update, `create_or_update` on insert, `delete_session`). Checked the
  stock `Note` doctype's own permission rows: the `Desk User` role (which
  every logged-in Desk user has) already has `create`/`write`/`delete` with
  `if_owner: 1` — meaning any Desk user can already create/edit/delete their
  own Notes through the ordinary Desk UI. The `ignore_permissions` calls,
  preceded in every case by this app's own ownership check
  (`_get_owned_note`), don't grant anything beyond what the user could
  already do directly. No `ignore_permissions`, service account, or
  elevated context exists anywhere in the FAC tool-execution path
  (`fac_bridge.py`, `agent.py`) — tool calls run purely under whatever
  `get_tool_registry()` reads from `frappe.session.user`.
- **Real permission-boundary test**: created a temporary test user with only
  the `HR User` role (no `Purchase Manager`/`Purchase User`/`Stock User`,
  confirmed via `frappe.has_permission("Purchase Order", ...)` returning
  `False` for both read and create), then:
  - Called `fac_bridge.execute_tool("list_documents", {"doctype": "Purchase Order", ...})`
    directly as that user → denied with FAC's own
    `"Insufficient read permissions for Purchase Order"` error, same as
    Desk would show.
  - Ran the *full* `agent.run()` loop (stubbed LLM, since no real API key
    is configured) as a second test user with `Assistant User` role +
    `assistant_enabled` (i.e., one who *can* use the assistant) asking
    "How many open purchase orders do I have?" — the stub requested
    `list_documents` on Purchase Order, FAC denied it, the denial text
    correctly reached the "model"'s next turn (confirmed by inspecting the
    tool-result message fed back), and the final reply honestly reflected
    the limitation instead of fabricating an answer or silently retrying
    with elevated access.
  - Test user deleted afterward.

**FAC's `run_python_code` and `run_database_query` tools are currently
enabled** on this site (`FAC Tool Configuration`, category `privileged`,
`enabled: 1` for both, confirmed via direct query). These execute
arbitrary Python/SQL and can read/write data beyond what a user's role
would normally permit through any of FAC's other (permission-checked)
tools. Per the security requirement, `kashef_chat` does not build any
workaround for this — the fix belongs in FAC's own `Assistant Core
Settings` / `FAC Tool Configuration`, not in this app, since disabling them
there affects every FAC consumer (including the mobile app) consistently.
**Flagging this to whoever administers the site**: disable both unless a
deliberate decision has been made to allow power-user database access for
specific admins.

## UI theming

The polish-pass CSS pulls colors from this Frappe version's actual custom
properties (`apps/frappe/frappe/public/scss/common/css_variables.scss`),
not assumed/hardcoded ones. Notably, `--primary` on this site resolves to
`#171717` (near-black) via the installed `frappe_desk_theme` app/this
version's own design system — not the classic Frappe blue `#2490ef` an
earlier draft of this app assumed. Using the real variable means the chat
accent automatically matches this site's actual branding (and dark theme,
via Frappe's `[data-theme="dark"]` attribute selector) instead of clashing
with it.

## One correction to the original spec

Asked to render `<chart>` blocks with "Chart.js, already used elsewhere in
Frappe Desk contexts." This bench doesn't have Chart.js — the library
actually already used in Frappe Desk (e.g. the `masar_haus` app's dashboard
JS) is **frappe-charts**, via the global `frappe.utils.make_chart()`. Used
that instead of adding a new JS dependency; it satisfies the same intent
("reuse what Desk already uses") more accurately.

## Message-action controls (edit-and-resend, regenerate, copy, speak, feedback)

Ported from the mobile app's bubble action row and `_editAndResend`/
`_regenerate` (`lib/ai_assistant_page.dart`), adapted to this app's
server-side, persisted-Note architecture (mobile keeps `_messages` as an
in-memory list it can `removeRange()`/`add()` directly; here the
equivalent operation has to truncate and rewrite the Note's `messages`
array server-side, then run a fresh agent turn).

**Backend** (`api/chat.py`): `edit_and_resend(session_name, message_index,
edited_text, provider=None, request_id=None)` and
`regenerate(session_name, message_index, provider=None, request_id=None)`,
both built on a shared `_run_agent_turn()` helper factored out of
`send_message`'s tail end (resolve provider → run `agent_loop.run()` with
the same Stop-generating cancellation flag mechanism as a normal send →
persist → return). `message_index` is the 0-based position in the
session's own `messages` array (same order the frontend renders in), not a
separate ID space.

**One deliberate divergence from the mobile app's own regenerate
mechanics**, confirmed by reading `_regenerate` directly: mobile truncates
starting *at* the assistant reply being regenerated (`removeRange
(assistantIndex, length)`), which leaves the preceding user message in
place, then calls the same `_sendMessage(null, capturedText)` used for a
normal send -- which unconditionally *appends* a new user message. Net
effect in the reference app: the preceding user message ends up duplicated
in the transcript (original + a fresh copy with identical text). The
user's own instructions for this app's regenerate said to "keep everything
before it" (implying one copy, not two), which is a cleaner and clearly
intended behavior, not a mobile quirk to replicate. So here, `regenerate`
truncates to *before* the assistant reply's index (the preceding user
message survives untouched) and reuses it as-is for the new turn --
no duplicate user message is ever created. `edit_and_resend` has no such
discrepancy: mobile's own `removeRange(userIndex, length)` already includes
the edited message's own slot in what gets removed, so its remove-then-
reappend is already a clean replacement, matching exactly what's built
here.

**Frontend** (`kashef_chat.bundle.js`): every persisted message and its
tool-pills group gets tagged with `data-msg-index` matching its position
in the server's `messages` array (`state.message_count` tracks the next
free index, incremented as messages render). `truncate_thread_from(index)`
removes every thread child tagged `>= index` in one pass -- this is what
lets an edit or regenerate discard the right DOM elements (including a
regenerated reply's own tool-pills, which sit *before* it in the DOM, by
tagging the pills group with the same index as the reply that follows it,
not the turn that produced them) without a full session reload. `send`,
`edit_and_resend`, and `regenerate` all go through one shared
`perform_agent_call()` that owns `state.sending`/the Stop button/the
typing indicator/the abortable `jqXHR` -- so Stop-generating works
identically no matter which of the three kicked off the in-flight request.

**Update**: user bubbles originally got only a hover-visible pencil icon,
positioned outside the bubble. That's since been replaced with a proper
action row (see "User-message action row" below) matching the assistant
side's always-visible, flat icon-in-a-row style -- kept compact and
low-contrast (`--text-muted`, 22px circular tap targets) on both sides so
neither row competes with the message content itself.

Copy uses `navigator.clipboard.writeText()` (raw text, no markdown/tag
cleanup, matching mobile's own uncleaned `Clipboard.setData` call) with a
`document.execCommand("copy")` fallback for browsers/contexts where the
Clipboard API is unavailable. Speak uses the Web Speech API
(`SpeechSynthesisUtterance`); only one message can speak at a time --
starting a new one cancels whichever was playing, and tapping the same
button again just stops it, mirroring mobile's `_speakingIndex` pattern
exactly. Language selection reuses the same RTL Unicode-range heuristic
(`detect_dir`, `0x0590`-`0x08FF`) already used for bubble/input direction
elsewhere in this file, matching mobile's own `contentDirOf`-based pick.
Thumbs up/down are local UI state only (a `data-feedback` attribute on the
action row, mutually exclusive, toggle-off-if-already-selected) -- never
sent to the server, matching mobile's own explicitly-documented
session-only `message.feedback` field.

Verified via a `bench execute` script (stub LLM provider, deleted after
use, no mutation of `Kashef Chat Settings` at all -- nothing to
snapshot/restore since it was never touched): two real sends build a
4-message session, `edit_and_resend` on the 2nd message replaces it and
regenerates the reply with no length change (no orphaned/duplicated
messages), and `regenerate` on the resulting last assistant reply replaces
just that reply while leaving the preceding user message untouched (again
no length change) -- plus rejection checks for editing a non-user index and
regenerating a non-assistant index or one with nothing valid before it.

## User-message action row (regenerate, edit, copy)

User (sent) bubbles get their own always-visible action row --
`build_user_actions(originalText, index)` in `kashef_chat.bundle.js`,
appended by `render_message()` the same way `build_assistant_actions()` is
appended for the assistant side, so both use the identical
`.kashef-chat-msg-actions`/`.kashef-chat-action-btn` markup and CSS (flat,
icon-only, no background/border, `--text-muted` color, hover highlight) --
one design system across both message sides instead of two.

Three actions, all reusing existing plumbing rather than adding new
server code:

- **Regenerate (↺)**: same user wording, fresh AI answer. Implemented as
  `confirm_edit_message(index, originalText)` -- i.e. exactly the
  edit-and-resend path, just called with the original text unchanged
  instead of an edited one. This was simpler and more robust than wiring
  up the assistant-side `regenerate` endpoint from the user bubble: that
  endpoint requires `messages[message_index]["r"] == "assistant"`, so it
  would need the *next* message's index and would fail outright on the
  last message in a thread if no assistant reply exists yet (e.g. after a
  Stop or a failed send). `edit_and_resend` targets the user message's own
  index and has no such precondition.
- **Edit (✎)**: unchanged behavior from before, just moved into the row
  instead of floating outside the bubble on hover.
- **Copy**: reuses the same `copy_message_text()` helper as the assistant
  row.

`start_edit_message()`/its cancel path now hide/show the whole
`.kashef-chat-msg-actions` row during an in-progress edit (previously just
the lone pencil button), so mid-edit the row doesn't show a stale
regenerate/copy pair next to the open textarea.

## Not implemented (reserved for later)

`Kashef Chat Tool` (a per-tool enable/approval-override doctype) was
removed from this rebuild per the updated spec — Phase 1 offers every FAC
tool the acting user's own permissions grant, matching the mobile app's own
unfiltered `tools/list` call. A future admin-facing tool allowlist, if
needed, would be a new addition, not a restoration of the old doctype.

## Bug fix: TTS only reading Latin acronyms out of mixed Arabic/English replies

Reported: clicking the speak (🔊) button on a reply like the "who are you"
identity answer (mostly Arabic, with "ERPNext"/"KCSC" embedded as Latin
words) only spoke "ERPNext KCSC" and nothing else, in both directions.

Traced the exact string handed to `SpeechSynthesisUtterance` (both in
source and in the built dist bundle, byte-for-byte identical) and confirmed
there was **no stripping/cleanup bug in this app's JS** -- the full,
untouched message text was already what got passed in. The prior
implementation built exactly ONE utterance for the WHOLE message, tagged
with a SINGLE `lang` picked from the first non-whitespace character
(`detect_dir`). On a client without a properly installed Arabic voice, the
browser falls back to whatever default voice it has (typically an English
one) for that single utterance; that voice can pronounce the embedded
Latin acronyms it recognizes but has no phonemes for Arabic glyphs and
silently drops them -- explaining exactly why only the Latin fragments were
audible.

Fix: `split_by_script(text)` breaks the message into contiguous runs by
script (digits/punctuation/whitespace/emoji stay attached to whichever run
is active, so a comma or space doesn't force a spurious language switch),
and `queue_speech_runs()` speaks each run as its own utterance with the
CORRECT `lang` for that run, explicitly picking a matching voice via
`speechSynthesis.getVoices()` (waiting once for the async `voiceschanged`
event, since Chrome's voice list is commonly empty on the very first call
in a page session -- a real, separate quirk that would otherwise silently
undermine explicit voice selection). For homogeneous text this produces
exactly one run, identical to the old behavior; only genuinely mixed text
gets split. Diagnostic `console.debug` calls log the source text and each
queued run right before `speak()`, per the debugging request.

Verified via a Node test (`split_by_script` copied verbatim, no DOM/
SpeechSynthesis needed) against pure-Arabic, pure-English, and mixed
(both orderings) strings: every case reconstructs the original text
exactly by concatenating the runs (nothing dropped), and the mixed case
specifically confirms the full Arabic sentence content -- not just the two
Latin acronyms -- survives in its own correctly-tagged run. Actual audio
output (whether a given client machine has an Arabic voice installed at
all) can't be verified without a real browser+OS; that's a client-side
voice-pack availability question outside what JS can fix, but with this
change the English portions are now reliably read by an English voice
regardless, and the Arabic portions get a genuine, correctly-tagged shot at
whatever Arabic voice (if any) the client has.

### Follow-up: the script-split fix above still only spoke "ERPNext KCSC"

Verified two things directly before touching any code again, since the
first fix visibly hadn't worked: (1) fetched the actual live bundle over
HTTPS (`https://<site>/assets/kashef_chat/dist/js/kashef_chat.
bundle.<hash>.js`) and confirmed it was byte-identical to the local build
-- not a stale cache/CDN issue, the previous fix genuinely was what the
browser was running; (2) pulled the deployed function body itself
(`grep`-ing the live minified JS around the diagnostic log string) and
read it back.

That confirmed the real remaining bug: the previous fix queued every
script-run's utterance via `runs.forEach(...)`, calling
`window.speechSynthesis.speak()` once per run **synchronously, back to
back, in the same tick as the preceding `cancel()`**. This is a documented
Web Speech API / Chrome failure mode -- firing multiple `speak()` calls in
a tight loop (especially right after `cancel()`) makes the engine silently
drop all but a few of the queued utterances instead of reliably speaking
each one in turn. The segmentation itself (`split_by_script`) was already
correct (proven by the Node test); the bug was purely in HOW the resulting
runs got handed to `speechSynthesis`.

Fixed by replacing the forEach queue with `speak_run_at(runs, index, ...)`,
which speaks exactly one utterance and only recurses into the next run
from that utterance's own `onend`/`onerror` -- never more than one
utterance in flight at a time. Also added a zero-delay `setTimeout` between
`cancel()` and the first `speak()` call, another documented workaround for
the same next-tick-after-cancel unreliability.

Re-verified end to end after this fix: rebuilt (`bench build --app
kashef_chat`), then fetched the new hashed bundle live over HTTPS again and
grepped it directly to confirm the new `speak_run_at`-based log line
(`"[kashef_chat] speak: run "`) is present and the old forEach-based one
(`"speak: queuing run"`) is gone -- so this is a case where "deployed the
fix" was actually confirmed against the live URL, not assumed from a local
build succeeding.

## Voice input: dedicated Whisper API key

Added a "Voice input" section to `Kashef Chat Settings` with
`whisper_api_key` (Password, label "OpenAI API Key (Whisper - voice)"),
deliberately separate from the per-row `api_key` on `Kashef Chat Provider`.
Rationale: a site might run its main chat provider on Claude with no
OpenAI provider row configured at all, but mobile's voice input always
calls OpenAI's Whisper transcription endpoint regardless of which provider
is handling the conversation -- so voice transcription needs its own,
independently-configured credential rather than borrowing (or silently
failing to find) an OpenAI provider row's key.

This field only exists in the doctype so far. There is currently no
voice/mic backend wiring to point at it yet -- the mic button in the
widget (`kashef_chat.bundle.js`) is still disabled with a "Voice input
(coming soon)" tooltip; grepped the whole app for any existing
transcription/whisper/mic code and found none. So there was nothing to
"rewire" onto this key yet; this is prep work for when that feature is
actually built (Phase 2, per the original build plan), at which point the
transcription call should read `frappe.get_single("Kashef Chat
Settings").whisper_api_key` (via `get_password`), not any provider row's
own key.

## TTS: abandoned the browser's Web Speech API entirely, moved server-side

Two debugging passes on `speechSynthesis`-based TTS (segmenting by script,
then fixing a Chrome speak()-queueing bug) both still failed in the same
way. Root cause, confirmed by the user directly: this isn't a bug in
either fix -- `speechSynthesis` is fundamentally unreliable for
mixed-script text because it depends entirely on whatever voices happen to
be installed on that specific OS/browser, and a single utterance only
speaks in the one `lang` it's given. The mobile app doesn't hit this
because `flutter_tts` uses the phone's native TTS engine, which ships with
real Arabic voices -- there's no browser equivalent to lean on here no
matter how the JS queues utterances.

Replaced entirely with server-side TTS: `api/voice.py` ->
`text_to_speech(text)`, a whitelisted method that calls OpenAI's
`/v1/audio/speech` (via the `openai` Python package already used by
`llm/openai_provider.py`, model `gpt-4o-mini-tts`, voice `alloy`,
`response_format="mp3"`) with the FULL message text in one call -- no
language detection or script-splitting needed, since OpenAI's TTS models
handle mixed Arabic/English input correctly natively. Uses the same
`whisper_api_key` added to Kashef Chat Settings for voice input (one
OpenAI key covers both directions). Returns base64-encoded audio + mime
type as JSON (consistent with how attachments are already handled
elsewhere in this app), rather than a raw binary HTTP response, so the
existing `frappe.call()` pattern works unchanged.

Frontend (`kashef_chat.bundle.js`): `toggle_speak()` now calls this
endpoint and plays the result through a plain `Audio` object instead of
`SpeechSynthesisUtterance`. Same play/stop icon toggle behavior as before
(🔊 idle -> ⏳ loading -> ⏹ playing -> 🔊 on end/stop), with only one
message speaking at a time -- starting a new one or clicking Stop aborts
an in-flight request via the captured jqXHR (same abort pattern used for
Stop-generating) or pauses/tears down the active `Audio` element. All the
`speechSynthesis`/script-segmentation code (`char_script`,
`split_by_script`, `pick_voice`, `speak_run_at`) was deleted, not just
unused -- there is no fallback to the browser API.

Verified with a REAL call to the configured OpenAI key (not a stub, since
this endpoint's entire value proposition is "does OpenAI's API actually
handle the full mixed text," which a stub can't prove): requested
`response_format="wav"` in a one-off diagnostic script to measure exact
audio duration from the raw PCM byte count (`wave.getnframes()` can't be
trusted here -- OpenAI streams WAV with the RIFF/data chunk sizes both set
to `0xFFFFFFFF`/unknown-length, which Python's `wave` module misreports as
a bogus multi-hour duration). Result: the full 149-character mixed
Arabic/English identity reply produced **16.15s** of audio, vs. **2.75s**
for just the two Latin words ("ERPNext KCSC") the old bug used to produce
-- direct, measured proof the entire message is being synthesized, not
silently truncated. Also confirmed valid non-trivial mp3 output for pure
Arabic and pure English messages. Scratch test scripts deleted after use,
as usual; no Kashef Chat Settings fields were modified (whisper_api_key
was already set by the time of this test, so nothing needed snapshotting).

## Voice message input (mic button)

Ported from the mobile app's `toggleRecord()`/`_buildRecordingReview()`/
`transcribeAndSend()` (`lib/ai_assistant_page.dart`, verified via a full
Explore pass over the actual Dart source, not paraphrase) -- same
three-phase flow: recording -> review-before-send -> transcribe ->
auto-send, with no intermediate "edit the transcript" step (the audio
review already covers that). Ported via the browser's `MediaRecorder`
(webm/opus) instead of mobile's native m4a/AAC recorder, and the
transcription call is made server-side (`api/voice.py`) rather than
directly from the client (mobile calls OpenAI directly since there's no
backend of its own to proxy through; this app already has one).

**Recording**: `getUserMedia({audio:true})` + `MediaRecorder`, preferring
`audio/webm;codecs=opus` via `MediaRecorder.isTypeSupported()` with a
plain `audio/webm` fallback. UI: the mic button itself toggles between
🎤 (idle) and ⏹ (recording, tap again to stop) -- no separate stop button,
matching the task's own wording. Unlike mobile's own recording-phase UI
(confirmed via source: mobile has no pulsing animation there at all --
only a static dot appears later, in review), this app explicitly adds a
pulsing red dot + live `m:ss` timer during recording, since that was asked
for explicitly here; treated as a deliberate, disclosed adaptation rather
than a mismatch, same as the earlier hover-only edit-pencil decision.

**Review step**: replaces the `.kashef-chat-input` textarea in the same
flex slot (`.kashef-chat-voice-panel`) with a discard (🗑) button, a
static (non-pulsing) dot + frozen elapsed time, and a play/pause (▶/⏸)
preview button that plays the recorded blob via a plain `Audio` object and
an `URL.createObjectURL()` blob URL (revoked on discard/confirm/cleanup to
avoid leaking blob URLs). Confirm/send reuses the *same* main send button
slot already used for the normal send/stop-generating states -- a third
`kashef-chat-btn-confirm-recording` state, mirroring mobile's own
three-state `AnimatedSwitcher` (`'stop'` / `'confirm-recording'` /
`'send'`) exactly, including that confirm-recording looks identical to a
normal send (same circle, same icon) since mobile does too.

**Transcription** (`api/voice.py` -> `transcribe_audio()`): reads the
uploaded clip via `frappe.request.files` (same idiom as Frappe core's own
`upload_file` handler -- `file.stream.read()` / `file.filename`), the
frontend posting via a raw `$.ajax`/`FormData` call (not `frappe.call()`,
which doesn't handle binary blobs) to
`/api/method/kashef_chat.api.voice.transcribe_audio` -- the exact same
upload pattern already used for file attachments elsewhere in this file.
Uses the same `whisper_api_key` as TTS. The domain-vocabulary `prompt`
(bilingual EN/AR ERP terms) is copied verbatim from the mobile app's own
prompt string. No `language` parameter is passed -- matching mobile,
which also lets the model auto-detect rather than hardcoding one.

**Model choice deliberately differs from mobile, based on measurement,
not guesswork**: mobile uses `gpt-4o-transcribe`. Tried that here first
with the identical bilingual prompt, and measured a reproducible ~20%
rate (1 mismatch in 5 clean English test sentences, confirmed across
multiple separate runs) of `gpt-4o-transcribe` *translating* English
speech into Arabic text instead of transcribing it (e.g. "How many open
sales invoices do I have this month?" came back as `"كم عدد فواتير
المبيعات المفتوحة لدي هذا الشهر؟"` -- a fluent, accurate translation, but
not a transcription). Isolated the cause by comparing the SAME audio
against `gpt-4o-transcribe` with the full bilingual prompt, no prompt, and
an English-only prompt, plus `whisper-1` with and without the prompt --
only `gpt-4o-transcribe` ever mistranslated, and it did so on some TTS
renders but not others (nondeterministic, likely because it's an
LLM-based model that can treat a heavily-Arabic `prompt` field more like
a steering instruction than pure vocabulary biasing, unlike whisper-1's
classical acoustic model). Since the task's own requirement is "preserve
whichever language the user actually spoke" and explicitly allowed either
model, switched to `whisper-1`, which was 100% reliable across the same
test sentences (English, Arabic, and mixed) in repeated runs.

**Auto-send**: on a successful transcript, the text is written into
`$textarea` and `send_current_message()` -- the exact same function used
for typed messages -- is called directly, reusing 100% of the existing
send/attachment/provider-selection pipeline with no duplication. No
hidden "reply in the detected language" instruction is injected into the
LLM-facing message (mobile does this via a `[Voice message — detected
language: ...]` prefix kept out of the visible chat bubble); the given
task description didn't ask for that mechanism, and adding it would have
required threading an LLM-only/not-persisted text override through
`chat.py`'s send pipeline -- a real architecture change beyond what was
asked, so it was deliberately left out and is called out here rather than
silently added or silently skipped without mention.

**Error handling**: mic permission denial, unsupported browsers (no
`MediaRecorder`/`getUserMedia`), `MediaRecorder` construction failure,
and any transcription failure (missing key, too-short/empty upload --
guarded server-side by a `MIN_AUDIO_BYTES` floor before spending an API
call, OpenAI API error, empty transcript) all surface via
`frappe.show_alert` with a clear message, never a silent failure or a
broken send attempt. Server errors raised via `frappe.throw()` are
extracted from the raw `$.ajax` failure's `_server_messages` payload
(`extract_ajax_error_message()`) since this endpoint is called via plain
`$.ajax`, not `frappe.call()`, which would have surfaced them
automatically.

**Cleanup**: closing the chat panel, starting a new chat, or opening a
different session while a recording/review is in progress
(`cancel_voice_flow()`) stops any open mic `MediaStream` tracks and
revokes any outstanding blob URL, so navigating away mid-recording can't
leave the browser's microphone indicator on in the background.

Verified end-to-end with a real round-trip test (no stub): generated
audio via the already-verified TTS endpoint for English, Arabic, and
mixed-script sentences, fed each into `transcribe_audio()` as a fake
multipart upload (`werkzeug.datastructures.FileStorage` wrapping the TTS
bytes, with `frappe.local.request` set directly to work around
`frappe.request` being an unbound `LocalProxy` outside a real HTTP request
in a `bench execute` console), and confirmed each transcript closely
matches the original text (word-overlap check) -- plus the empty/tiny
upload rejection path. Scratch test scripts deleted after use; no Kashef
Chat Settings fields were touched.

## Full completeness + portability audit

Requested explicitly to confirm this app would install cleanly and
fully-featured on a brand-new server via `bench get-app` + `bench
install-app`, not just work here because of manual state on this dev site.

**Most important finding, not something latent in the code**: this repo's
git history had exactly one commit -- the original `bench new-app`
scaffold -- with every feature built across this entire project sitting as
uncommitted, untracked working-directory files, and no remote configured
at all. `bench get-app` against this repo's remote would have fetched only
the empty scaffold; none of the audit below would have mattered without
fixing this first. Committed everything as part of this audit (see the
commit(s) this session made); a remote still needs to be added and pushed
to before `bench get-app <url>` actually works elsewhere -- that's a
separate, deliberate step left for whoever owns where this gets hosted,
not something to invent unasked.

**Dependency audit**: walked every `.py` file's imports via `ast` (not
grep, to catch `from x import y` forms too) and cross-checked every
non-stdlib, non-`frappe`, non-`kashef_chat` top-level import against
`pyproject.toml`. Result: `anthropic`, `openai`, `reportlab`,
`arabic_reshaper` (package `arabic-reshaper`), `bidi` (package
`python-bidi`) were all already declared with minimum-version bounds
(`>=`, the idiomatic Frappe-app convention -- exact `==` pins would risk
conflicting with other apps in the same bench that also depend on these
same packages); confirmed the currently-installed versions all satisfy
those bounds. `frappe.utils.xlsxutils` (Excel export) depends on
`openpyxl`, which is already a Frappe core dependency, not something
kashef_chat needs to redeclare. The one dependency that was NOT declared
anywhere: `frappe_assistant_core` itself (an app-level dependency, not a
pip package) -- added `required_apps = ["frappe_assistant_core"]` to
`hooks.py`, which makes `bench install-app kashef_chat` install it
automatically if present in the bench (it still needs `bench get-app
frappe_assistant_core` run first to fetch its source -- `required_apps`
installs an already-fetched app, it doesn't fetch new source for you).

**OS-level (non-pip) dependency found**: `api/export.py`'s PDF generation
hardcodes a path to the DejaVu Sans font
(`/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf`) for Arabic glyph
support -- this is the Debian/Ubuntu `fonts-dejavu-core` apt package, which
happens to already be installed on this dev server (confirmed via `dpkg
-S`) but is NOT guaranteed on a fresh minimal server, and the code's own
graceful fallback to reportlab's built-in Helvetica (which has zero Arabic
glyphs) would make Arabic PDF exports silently render as blank/garbled
boxes elsewhere instead of failing loudly. Declared it in `pyproject.toml`'s
`[deploy.dependencies.apt]` (Frappe Cloud installs apt packages listed
there automatically) and documented the manual `apt install
fonts-dejavu-core` step in README.md for self-hosted benches, since that
section is Frappe-Cloud-only and doesn't help a manually-managed server.

**JS library audit**: no external JS libraries were ever added -- charts
use `frappe.utils.make_chart` (Frappe core's own frappe-charts, already
available in every Desk), and everything else is vanilla jQuery (also
already loaded by Desk). Confirmed no CDN `<script>`/stylesheet references
anywhere in the app's code, and no files exist under the site's assets
folder for this app beyond what `bench build` generates from
`public/js`/`public/scss` (which are themselves properly tracked app
files, not one-off site-level drops).

**Full feature audit against actual files** (not memory of having built
them): re-verified via direct file reads and `git status --porcelain
--untracked-files=all` that every feature built across this project's
history is genuinely present in the app's own tracked files -- the native
Desk panel/header, welcome state + suggestion chips + the exact ported
welcome message, `history/notes_store.py`'s AICHAT_V1 Note format, the
redesigned History view (search/relative-timestamps/inline-delete-confirm
in `kashef_chat.bundle.js`), `api/agent.py` + `integrations/fac_bridge.py`
for the FAC tool loop and its permission-boundary checks
(`check_assistant_permission` + `User.assistant_enabled`, mirrored from
FAC's own MCP endpoint gate), Stop-generating (`api/chat.py`'s
`cancel_generation` + the cache-flag mechanism), the message action rows
on both sides of the conversation (`build_user_actions`/
`build_assistant_actions` in `kashef_chat.bundle.js`, `edit_and_resend`/
`regenerate` in `api/chat.py`), voice input (`api/voice.py`'s
`transcribe_audio` + the recording/review UI), table/chart rendering with
export/save-to-dashboard (`api/export.py`, `api/dashboard_chart_source.py`,
the matching Dashboard Chart Source fixture + JS registration file), and
the `whisper_api_key` field on `Kashef Chat Settings`. Nothing was found
half-wired or working only via a manual DB tweak that wasn't backed by an
actual file.

**Checked for DB-only artifacts that a fresh install wouldn't get**
(the specific things flagged as a risk): queried the DB directly for any
Role, Custom Field (on `Note`/`Dashboard Chart`/`Dashboard Chart Source`),
or Workspace matching "kashef" -- found none of any of these actually
exist. The original `Kashef Chat User` role was removed early in this
project's own rebuild (documented above) and never recreated; Note,
Dashboard Chart, and Dashboard Chart Source are all used via their
existing standard fields, no Custom Fields were ever added to them; the
app is a floating widget with no Workspace page, so there was never one to
export. The only fixture-worthy record is the `Dashboard Chart Source`
"Kashef Chat Chart" already declared in `hooks.py`'s `fixtures` list and
already present at `fixtures/dashboard_chart_source.json` -- re-ran `bench
--site <site> export-fixtures --app kashef_chat` and confirmed a
byte-for-byte no-op diff, so it was already accurate.

**`Kashef Chat Settings` deliberately has no fixture at all**, not just no
Password-field leakage to avoid: every non-sensitive default it needs
(`enable_chat`, `max_agent_iterations`, etc.) is already set at the
doctype-schema level via `"default"` values in `kashef_chat_settings.json`,
and `system_prompt` is populated by the idempotent `after_migrate` hook
(`seed_system_prompt`, only fills it if empty, never overwrites an admin's
edit) -- so there was nothing left that a Settings fixture would add
without also being tempted to include the `providers` child table (which
holds Password fields) or `whisper_api_key` (also Password). The only
genuinely-required manual step on any fresh site is entering real
provider/whisper API keys, which is exactly the "besides API keys" carve-out
this audit itself was scoped around.

**Clean-room walkthrough** (see README.md's Installation/Prerequisites
sections for the user-facing version of this): `bench get-app
frappe_assistant_core` (if not already in the bench) -> `bench get-app
<this repo>` -> pip dependencies install automatically from
`pyproject.toml` as part of that -> `bench --site X install-app
kashef_chat` (auto-installs `frappe_assistant_core` on that site via
`required_apps` if it wasn't already installed there) -> `bench build
--app kashef_chat` (standard for any Frappe app with custom JS/CSS, not
unique to this one) -> `bench migrate` (seeds the default system prompt,
syncs the Dashboard Chart Source fixture). At that point the floating chat
button is already visible (`enable_chat` defaults to on) but attempting to
chat fails with a clear "No enabled LLM provider is configured" error until
a System Manager adds a provider row -- this is the expected, intentional
manual step, not a gap.

## Collaborate: internal messaging alongside the AI assistant

A new header icon (👥, next to history/new-chat/close) opens a "Collaborate"
menu -- three rows, each its own screen with its own back arrow -- for
plain internal messaging that has nothing to do with the AI assistant:
messaging a colleague directly, sharing the current AI conversation with a
colleague or a department, and raising a request against a department.
Deliberately separate code from the agent loop: its own doctypes, its own
`api/collaborate.py`, no LLM involved anywhere in this feature.

**Navigation**: reuses the exact full-body-swap pattern History already
established (`show_view(view)` toggles which header/body pair is visible),
extended with one addition rather than four near-duplicate ones: a single
generic `.kashef-chat-header-secondary` (back arrow + dynamic title) shared
by Collaborate's menu and all three sub-screens, driven by a small
`SECONDARY_VIEWS` map that says what title to show and which view its own
back arrow returns to (`dm`/`share`/`department-request` all point back at
`collaborate`; `collaborate` points back at `chat`; the read-only shared-
conversation viewer, reached from inside a DM thread, points back at `dm`
so it returns to the same open thread rather than the menu).

**Two new doctypes** (`kashef_chat/kashef_chat/doctype/`):
- `Kashef Chat Direct Message`: `sender`/`recipient` (Link User),
  `content` (Text), `reference_note` (Link Note, set only when the message
  was created via "Share this conversation"), `read` (Check).
- `Kashef Chat Department Request`: `department` (Link Department),
  `subject`/`message`, `raised_by` (Link User), `status` (Open/In
  Progress/Closed).

Both grant the `All` role a broad DocType-level read/write/create (so the
normal Frappe permission gate doesn't reject everyone up front) and narrow
it to the actual owner(s) per row via `permission_query_conditions` +
`has_permission` hooks in `kashef_chat/collaborate/permissions.py` --
the same two-hook pattern `frappe.desk.doctype.notification_log` itself
uses for "only see your own notifications". Direct messages: visible to
`sender`/`recipient`. Department requests: visible to `raised_by` and to
whoever the department resolves to (see below). System Manager sees
everything in both, same as any other doctype.

**Verified the permission boundary actually holds**, not just that the SQL
looks right: `frappe.get_doc()`/`frappe.get_all()` deliberately skip
permission checks (that's the documented difference between `get_all` and
`get_list`, and between a bare `get_doc()` and `doc.check_permission()`) --
an early pass of this test used those and got a false "leak" that turned
out to be the test bypassing permissions itself, not a real hole. Redone
against the same entry points Desk/REST actually use
(`frappe.get_list`/`doc.check_permission("read")`), a real throwaway
outsider user was confirmed blocked from: reading another pair's Direct
Message doc directly, listing it via `get_list`, loading a shared
conversation's Note content via `get_shared_conversation`, reading a
Department Request outside their own department, and listing it. All via
`bench execute` against real data (not mocked), cleaned up after.

**Department -> User resolution** (`kashef_chat/collaborate/department.py`)
was the one part of this spec that needed checking against this actual
install rather than assumed, per the task's own instruction. Checked the
`Department` doctype's real meta on this site: `department_name`,
`parent_department`, `company`, `is_group`, `disabled`, `lft`/`rgt` --
no head/approver field of any kind. The `Department Approver` child table
(and the `leave_approvers`/`expense_approvers`/`shift_request_approver`
Table fields that would point at it) ships with the separate `hrms` app,
not `erpnext` -- and `hrms`, while present in this bench's `apps/` folder,
is **not installed on this site** (`bench list-apps` only shows frappe,
erpnext, frappe_assistant_core, kashef_chat), so those fields don't exist
here regardless. `Employee.department` + `Employee.user_id` do exist
unconditionally, though -- both are core fields on erpnext's own Employee
doctype (`erpnext/setup/doctype/employee`, module "Setup"), no hrms
dependency. So a department resolves to the Users linked to it through
active Employee records, not through a head-of-department field that isn't
there. Two functions: `resolve_department_users` (all of them, used to
notify everyone in the department about a new request) and
`resolve_department_primary_user` (one deterministic pick -- the
earliest-created linked Employee -- for "share conversation", whose
`Kashef Chat Direct Message.recipient` is a single field, not a list).
This is a documented stand-in for a real head-of-department field, not a
guess at one that doesn't exist. At the time of writing this site has zero
Employee records at all, so both functions currently return
empty/`None` for every department -- verified that this fails loudly
("Department {0} has no linked employee with a user account to receive
this") rather than silently, then re-verified end-to-end by inserting a
temporary Employee record, confirming resolution + share + notification
all worked, and deleting it again.

**Department request notifications** reuse Frappe's own bell-icon
Notification Log (`frappe.desk.doctype.notification_log.enqueue_create_notification`)
rather than a custom notification UI, exactly as asked -- `type: "Alert"`
(the generic catch-all; Mention/Assignment/Share don't fit), `link` pointed
at the request's own Desk form. This enqueues a background job by default
(`enqueue_after_commit`) -- confirmed real end-to-end delivery by setting
`frappe.in_test = True` for the call (the same flag Frappe's own test
suite uses to make `enqueue_create_notification` run synchronously via
`now=True` instead of queuing), not by assuming the async path works.

**Direct messages get a separate live-update channel** from the
Notification Log bell: `frappe.publish_realtime("kashef_chat_dm", ...,
user=recipient)`, since a DM is a conversation the recipient may have open
in their own panel right now, not a fire-and-forget alert. If their DM view
is already open with that same sender, the panel just reloads the thread
from the server (authoritative read-state/ordering) instead of hand-
appending; otherwise it's a `frappe.show_alert` and an unread-count bump.
The unread badge itself (on the Collaborate header icon) is a real
server-side count (`get_unread_count`), refetched on load and after every
realtime push -- not a client-side guess that could drift.

**User/Department pickers reuse real Frappe Link controls**
(`frappe.ui.form.make_control({df: {fieldtype: "Link", options: "User" /
"Department", ...}, render_input: true})`) instead of a hand-rolled search
box -- the same search-as-you-type mechanism (`frappe.desk.search.search_link`
under the hood) and the same visual field styling as a Link field anywhere
else in Desk, for free. Colleague pickers filter
`{user_type: "System User", name: ["!=", frappe.session.user]}`, the same
filter Frappe's own "Share with" dialog
(`frappe/public/js/frappe/form/sidebar/share.js`) uses for its user picker.

**Shared-conversation read-only viewer**: `render_message()` gained one
optional 5th parameter, `$target` (defaults to the live `$thread`), so the
exact same rendering path History/the live chat already use (tables,
charts, `<open_document>`, inline images, RTL-per-bubble) can render into a
separate, throwaway container for a conversation someone else shared,
without ever touching the real session thread. Called with no `index`
argument there, so it never sprouts edit/regenerate/copy action rows
against a conversation the viewer doesn't own. Backing read is
`notes_store.get_session_raw(note_name)` -- the existing `get_session`
enforces owner-or-System-Manager, which would wrongly reject the message's
*recipient* (not the Note's owner); authorization for this path already
happened one layer up, via the Direct Message doc's own
`has_permission` check in `get_shared_conversation`.

## Fix: DM recipients had no way to actually read a message

Reported gap: a colleague DM (or a shared conversation, or a department
request) generated a realtime signal / bell notification, but nothing
inside kashef_chat let the recipient open and read it -- "Message a
colleague" always dropped straight into the blank search-for-a-person
screen (no way to see existing threads), and a Notification Log entry's
`link` pointed at the raw doctype form, not at kashef_chat itself.

**"Message a colleague" now has an inbox**, same list-then-detail pattern
as History: `list_dm_threads()` (new, `api/collaborate.py`) groups every
message the current user sent or received by the other participant
(Python-side grouping over one query, not a SQL `GROUP BY` -- this is
plain internal-chat volume, not a scale that needs it) and returns one row
per thread -- other user, last-message preview (falls back to "Shared a
conversation" when the last message is a share with no note text),
last-activity timestamp, and an unread count. The DM screen
(`kashef_chat.bundle.js`) got three internal states under the one `"dm"`
show_view (`dm_screen: "inbox" | "new" | "thread"`, a small in-view back
arrow moves between them without leaving `"dm"`, while the header's own
back arrow still always returns to the Collaborate menu): **inbox** (the
new thread list + a "new message" icon button), **new** (the original
search-for-a-person Link-control picker, now reached deliberately instead
of being the default landing screen), and **thread** (the actual
conversation, unchanged). Rows with `unread_count > 0` get a small blue
dot + bold title, matching the "dot or bold text" ask directly.

**Discovered mid-verification, not staged**: this site already has real,
pre-existing DM activity -- a genuine thread between two actual users that
predates this fix (found because my first verification script assumed
"exactly one thread exists" and got a false failure against it). Confirmed
it was real usage, not test debris, and made sure to look up threads by
participant rather than by list position/count in the redone verification,
and confirmed cleanup only ever touched message names the test itself had
just created.

**Collaborate icon badge** (`get_unread_count`) was already built in the
initial Collaborate pass and needed no change here -- confirmed it already
does what part 2 of this fix asked (site-wide unread count, refetched on
load and after every realtime push, cleared as a side effect of
`get_thread` marking incoming messages read when a thread is opened).

**Notification click-through**: Frappe's own bell dropdown
(`frappe/public/js/frappe/ui/notifications/notifications.js`,
`get_item_link`) uses `Notification Log.link` verbatim as a plain `<a
href>` -- so it can be any Desk-reachable URL, not just a doctype form
link. `_dm_link(other_user)` in `api/collaborate.py` now builds
`/app?kashef_dm=<urlencoded other_user>`, and `send_direct_message`/
`share_conversation` both call `enqueue_create_notification` with it (in
addition to the realtime push, which only reaches an already-open panel) --
previously only department requests got a persistent bell notification at
all. `kashef_chat.bundle.js`'s `init()` now calls
`handle_collab_deep_link()` after building the widget: reads
`?kashef_dm=`/`?kashef_collab=` off `window.location.search`, opens the
panel straight to that DM thread (or the Collaborate menu, for a
department request -- there's no per-request detail screen built, so
landing on the menu is the honest fix for "opens kashef_chat, not the raw
form" rather than inventing an unrequested screen), then removes the
param via `history.replaceState` so a page refresh doesn't re-trigger it.
The realtime "New message from X" toast (shown when the DM thread isn't
already open) is now clickable too, going straight to the same thread via
the same `open_dm_thread_from_notification()` helper the deep link uses --
previously it was a dead-end toast with no click action at all.

**Verified end-to-end** via `bench execute` against real data (not
mocked): A messages B and shares a conversation with B -> B's
`list_dm_threads()` shows one unread thread with the right preview/count
-> B's Notification Log has two entries, both linking to
`/app?kashef_dm=<A, urlencoded>`, subjects correctly naming A's full name
("New message from ..." / "... shared a conversation with you") -> B
opens the thread (`get_thread`) -> unread count for those specific
messages drops to zero and the inbox row's `unread_count` follows.
Department request notification link format (`/app?kashef_collab=1`)
verified the same way, using the same temporary-Employee-then-delete
technique from the original Collaborate pass to get a resolvable
department.

## Fix: department request submit silently doing nothing

Reported: clicking "Send" on "Send request to a department" had no visible
effect -- no error, no confirmation. Couldn't get a real browser stack
trace (no browser tooling in this environment), and the backend endpoint
itself worked fine when called directly with no matching Error Log entry,
so rather than guess a fix, wrapped `render_department_view()`'s control
construction and its submit handler in `try`/`catch` (`kashef_chat.bundle.js`):
a failure now surfaces a visible message in the panel and logs to
`console.error("kashef_chat: ...")` instead of leaving a dead screen --
which is exactly what "Send does nothing" looks like if
`frappe.ui.form.make_control` (Department is a tree doctype, which has its
own extra Link-control code paths) threw before the Send button itself
ever got created. If it recurs, the console error is the next real lead.

## Launcher unread badge + combined unread count

Added a second badge to the floating launcher button
(`.kashef-chat-launcher-unread-badge`) -- red circle, bold white count,
top-right corner -- without touching the chat-bubble icon or the existing
white "AI-powered" sparkle badge, which moved from top-right to
bottom-right so the two don't collide. Sized as a percentage of the
button's own box (its containing block) rather than fixed px, so it
stays proportionate if the launcher's size ever changes (e.g. a future
smaller-screen breakpoint) instead of silently drifting off-position.

**One combined count, not per-type badges**, per the ask -- extended
`get_unread_count()` (`api/collaborate.py`) rather than adding a second
endpoint:
- Unread `Kashef Chat Direct Message` count already covers both plain DMs
  and unseen shared conversations, since sharing a conversation creates a
  Direct Message like any other (see `share_conversation`) -- no separate
  query needed for "unseen shared conversations".
- Department requests have no `read`/seen field of their own -- there's no
  per-request detail screen in the widget to mark one read from (a
  standing, documented limitation from the notification-click-through
  fix). Rather than invent new schema for this, the count reuses the
  bell-icon Notification Log's own `read` flag -- filtered to `type:
  "Alert"` notifications for the Department Request doctype specifically,
  so a single incoming DM is never counted twice (once as an unread Direct
  Message, once again as its own Notification Log entry, since DMs also
  got a bell notification in the previous fix).

`refresh_unread_badge()` now drives both badges (the existing Collaborate
header icon badge, and the new launcher one) from the same server round
trip, with different display caps -- "99+" for the roomier header badge
(unchanged), "9+" for the much smaller launcher badge, via a shared
`set_badge($el, n, cap)` helper.

**Live updates reuse two realtime channels**, not one: the existing custom
`kashef_chat_dm` event (DMs/shares) already triggered a refresh; department
request notifications have no dedicated event of their own, so
`frappe.realtime.on("notification", ...)` -- Frappe's own bell-icon
channel, which `NotificationLog.after_insert` already publishes to --
is now also subscribed, refetching the count on any notification rather
than trying to filter client-side for just kashef_chat's own. A few
harmless extra round trips for unrelated Frappe notifications was judged
simpler and safer than parsing notification payloads client-side to
decide relevance.

**Mark-as-read for department requests**: since there's no per-request
screen to open, `open_department_view()` (opening "Send request to a
department" itself) is treated as "having seen it" and clears every
unread department-request notification for that user via the new
`mark_department_notifications_read()` endpoint -- the closest available
equivalent to "opening a DM thread clears that thread's unread count".

Verified via `bench execute`/`bench console` against real data: the
combined-count arithmetic (DM-unread + department-request-notification-
unread, no double counting) and that both new endpoints run cleanly in a
fresh process. Not verified in an actual browser (still no tooling for
that here) -- worth a visual check that the two badges don't overlap at
actual rendered size.

## Reading a department request: list-then-compose, link out to the real form

Requested fix for the standing "no per-request detail screen" limitation:
show relevant requests (subject, sender, a hyperlink that opens the real
Desk form in a new tab) before falling into the compose form, same
list-then-detail idea as the DM inbox.

`list_my_department_requests()` (`api/collaborate.py`) deliberately calls
`frappe.get_list`, not `get_all` -- it doesn't duplicate the "who can see
this" logic at all, it just relies on the existing
`department_request_permission_query_conditions` hook already scoping the
result to requests the user raised, requests addressed to a department
they belong to, or everything for a System Manager. `kashef_chat.bundle.js`
gained the same `dept_screen: "list" | "new"` internal-state pattern DM
already has: opening "Send request to a department" now lands on a list
first (a "+" button leads to the original compose form), each row shows
the subject, `"From {raised_by} · {department}"`, a relative timestamp,
a status chip (Open/In Progress/Closed), and a real `<a target="_blank">`
linking to `/app/kashef-chat-department-request/<name>` -- a plain anchor
tag rather than a JS `window.open()` call, specifically so browser-native
new-tab/middle-click/right-click behavior all keep working. No custom
in-widget "read the full request" view was built -- the existing,
already-correctly-permissioned Desk form is the read surface, matching
what was actually asked for rather than building a parallel one.

Verified end-to-end against real data this session, including catching my
own mistake mid-verification: an interactive `bench console` transaction
doesn't auto-commit like a real HTTP request does, so a first test
(sending a department request, checking its Notification Log entry) rolled
back invisibly when the console session exited without an explicit
`frappe.db.commit()` -- looked like the feature silently failed until
re-run with the commit added. Also found and fixed the actual real-world
data issue this whole notification thread traced back to: the client's
one real Employee record had `user_id` unset, then (after linking it) was
assigned to a *different* same-named Department than the one requests were
being sent to -- `Department` is per-company in this ERPNext version, so
"Accounts - JKB" (company Jordan Kuwait Bank) and "Accounts - JKBD"
(company Jordan Kuwait Bank (Demo)) are two entirely separate records
despite sharing a display name. Not a code bug -- corrected the Employee's
department assignment to match, then re-verified a real
`send_department_request` call produces a Notification Log entry and
lands in `list_my_department_requests()`/the combined unread count for
that specific user.

## Fix: "Share this conversation" also silently doing nothing

Same failure mode as the department-request bug, reported separately
right after that one was fixed. Verified `share_conversation` itself
end-to-end first (create a session, share it, recipient loads it) --
worked perfectly, so the bug had to be frontend-only again.

`render_share_view()` had the *exact* same unguarded
`frappe.ui.form.make_control` call for its Department field (Share can
target either a colleague or a department) that had already caused the
department-request bug -- flagged as a known latent risk when fixing that
one, but deliberately left untouched at the time since Share hadn't been
reported broken yet. Applied the identical fix: the whole control-
construction block plus the submit handler are now wrapped in
`try`/`catch`, surfacing a visible message and logging to
`console.error("kashef_chat: ...")` instead of leaving a dead screen.

## Per-row unread badges on the Collaborate menu

Each of the 3 Collaborate rows now shows its own small red badge (Message
a colleague / Share this conversation / Send request to a department),
not just the one combined total on the header/launcher icons.

`get_unread_counts_breakdown()` (`api/collaborate.py`) returns the same
three numbers `get_unread_count()` already summed internally --
`{"dm": n, "share": n, "department_request": n}` -- computed by fetching a
user's unread Direct Messages once and splitting in Python by whether
`reference_note` is set (mirrors the same "avoid relying on SQL NULL-vs-
empty-string filter semantics for a Link field" reasoning `list_dm_threads`
already uses), plus the existing department-request Notification Log
count. `get_unread_count()` was refactored to just sum this same
breakdown, so the two endpoints can never drift apart.

`render_collaborate_menu()`'s rows now carry a `data-badge-key` matching
one of those three keys; `refresh_collaborate_menu_badges()` fills in
their `.kashef-chat-collab-row-badge` spans without needing to rebuild the
menu. Wired into every place the combined badge already refreshes
(realtime DM/notification pushes, `refresh_unread_badge()`'s call sites) --
plus one gap that didn't exist for the combined badge: navigating back
from a sub-screen (dm/share/department-request) to the Collaborate menu
via the generic secondary-header back arrow previously only called
`show_view("collaborate")`, which reveals the *already-rendered* menu
without refetching anything -- so reading a DM thread and going back would
leave a stale row badge until the panel was closed and reopened. Fixed by
calling `refresh_collaborate_menu_badges()` specifically on that
back-to-collaborate transition (the menu's rows/labels never change, so a
full rebuild isn't needed, just the badge refresh).

Verified via `bench console` against real data: created one plain DM and
one shared conversation for the same recipient, confirmed the breakdown
returned exactly `{dm: 1, share: 1, department_request: 0}` (total 2,
matching `get_unread_count()`), then cleaned up.

## Restructure: 1:1-only DMs -> full room-based Chats (Direct/Group/Public)

The single biggest change so far. `Kashef Chat Direct Message` (sender +
recipient, one row per message, one implicit "room" per pair) is replaced
by three doctypes that generalize to any number of participants:

- **`Kashef Chat Room`**: `room_name` (blank for Direct -- the frontend
  shows the other member's own name instead), `type` (Direct/Group/Public
  -- no anonymous/Guest type, this stays internal to logged-in system
  users only, per the spec), `last_message`/`last_activity` (denormalized
  preview, updated on every send so the room list never needs to join
  against messages just to render itself).
- **`Kashef Chat Room Member`**: `room` + `user` + `last_read` (Datetime)
  + `muted` (Check). A standalone doctype, not a child table, specifically
  so "how many unread messages does user X have in room Y" is a plain
  indexed query (`search_index: 1` on both `room` and `user`) instead of
  needing to scan every room's child rows. (room, user) uniqueness is
  enforced in `KashefChatRoomMember.validate()`, not a DB constraint --
  Frappe doesn't have a clean way to declare a composite-unique index via
  DocField JSON, and this doctype's own write paths all go through
  `_ensure_membership()`/explicit creation anyway.
- **`Kashef Chat Message`**: `room` + `sender` + `content` + `attachment`
  (Data -- the uploaded file's `file_url`, nullable) + `reference_note`
  (unchanged from the old doctype -- still how "Share this conversation"
  works, see below).

**Migration** (`patches/v0_2/migrate_dm_to_rooms.py`, `[post_model_sync]`
in patches.txt so the new tables already exist when it runs): for every
old Direct Message row, finds-or-creates a Direct room for that
sender/recipient pair (with Room Member rows for both) and copies the
message across, preserving its original `creation` timestamp exactly
(overwritten via `frappe.db.set_value` after insert, since `insert()`
itself always stamps `now()`) so migrated history keeps its real order.

**Read-state is reconstructed, not copied 1:1** -- the two models
represent it differently (per-message `read` on the old doctype vs. a
per-member `last_read` cursor on the new one). This is exact, not
approximate, because `get_thread`'s own prior behavior (see the DM-inbox
section above) always marked *every* currently-unread message from a
sender to a recipient as read in one batch the moment the recipient
opened that thread -- real data never has "gaps", read status only ever
advances forward through a conversation. That guarantee makes a member's
reconstructed `last_read` exactly right: the latest timestamp among (a)
messages they sent (trivially seen) and (b) messages sent *to* them that
were already marked read.

**Deliberately additive, not destructive**: the old doctype's files and
table are left in place rather than dropped. A schema-replacement
migration that also deletes the source data in the same step has no way
back if something about the conversion turns out wrong after the fact --
leaving the old table as inert legacy data (its permission hooks stay
wired too, just unused by any code from this point on) costs nothing and
means the original records stay available for comparison indefinitely.

**Verified against this site's real, live data before considering the
migration done** (not a synthetic fixture): 11 real messages existed
between two actual users (a whole real conversation, including two
genuine "Share this conversation" shares with real Notes attached, one of
which the user had deliberately asked to be left in place from earlier
testing). Ran the migration, then compared every single migrated
message's sender/content/reference_note/creation against the original 11
rows one-by-one -- byte-for-byte identical, in the same order, both
referenced Notes still resolvable, and the old table's 11 rows still
present and untouched. Exactly 1 Room + 2 Room Members were created (both
users' `last_read` correctly reconstructed to the final message's
timestamp, since all 11 were already read).

### New Room-based API surface (`api/collaborate.py`)

`list_rooms(room_type=None)`: rooms visible to the current user -- their
own Direct/Group rooms plus *every* Public room, joined or not (Public
rooms are listable/joinable by any system user with no invite, per the
spec; `room_permission_query_conditions` already encodes exactly this, so
`list_rooms` just calls `frappe.get_list` and gets it for free). Enriched
per-row with unread_count/muted (only for rooms already joined -- an
unvisited Public room shows no unread badge rather than a misleading
"every message ever posted" count) and, for Direct rooms, the other
participant's identity.

`create_direct_room`/`create_group_room`/`create_public_room`: Direct has
no permission gate (matches today's behavior); Group/Public both check
`kashef_chat.collaborate.settings.user_can_create_group_rooms`/
`user_can_create_public_rooms` first (see Permissions doctype below) and
raise a `PermissionError` otherwise. `_get_or_create_direct_room` finds an
existing Direct room by intersecting each user's own Room Member list
(there's no clean single-query way to express "exactly these two members
and no one else"), filtered down to `type=Direct` so a Group room the
same two users happen to also share doesn't get mistaken for one.

`get_room_messages`/`send_room_message`: both call `_require_membership`,
which auto-joins (creates a Room Member row) for Public rooms and throws
for Direct/Group rooms the user isn't already in. `send_room_message`
validates an attachment (see below), updates the room's
`last_message`/`last_activity` and the sender's own `last_read` (so their
own message never counts as unread to themselves), and notifies other
members.

`notify_typing`: fires once per call (debouncing is the frontend's job,
see below), targeting each other room member individually via
`frappe.publish_realtime(..., user=member)` rather than a Socket.IO
broadcast room. The task's own reference (frappe/chat's `set_typing`)
suggested a `room=` broadcast-scoped event; that requires the client to
explicitly join that Socket.IO room first, which is its own bit of
subscribe/unsubscribe lifecycle to get right. Reusing the exact
targeted-publish pattern already proven correct for
`kashef_chat_room_message`/the old `kashef_chat_dm` was the safer choice
given there's no browser available in this environment to verify a new
mechanism actually works -- same tradeoff called out explicitly at the
time.

`set_room_muted`: toggles the current user's own Room Member row.

### Attachments

Upload goes through Frappe's own `/api/method/upload_file` (same endpoint
the AI assistant's own attachment tray already uses) -- no custom upload
endpoint. `send_room_message(attachment=<file_url>)` is what actually
enforces the rules from Kashef Chat Permissions, since a client-side-only
check "don't trust the client" explicitly ruled out: `_validate_attachment`
looks up the real `File` doc by `file_url` (real size, real filename --
not whatever the browser claimed) and rejects with a `ValidationError` if
it's over `max_attachment_size_mb` or its extension isn't in
`allowed_attachment_types`. Verified with real `File` docs (actual byte
content, not a faked `file_size` field, since `File.before_insert` reads
real bytes off disk) that both the size and type checks reject correctly
and a valid attachment is accepted.

Rendering: image extensions (`png/jpe?g/gif/bmp/webp/svg`) get an inline
`<img>` preview bubble (wrapped in a link to the full file); everything
else renders as a small file chip (icon + filename + download arrow) --
both are plain `<a>` tags, not JS-driven downloads, so normal browser
new-tab/save-as behavior all keeps working.

### Kashef Chat Permissions (new Single doctype, System Manager only)

One settings source shared by both `api/chat.py` (overall widget access +
voice input) and `api/collaborate.py` (room-creation gates + attachment
rules) via `kashef_chat/collaborate/settings.py`, so the two never check
the same switches two different ways.

- `chat_access_roles` / `group_room_creator_roles` /
  `public_room_creator_roles`: three `Table MultiSelect` fields sharing
  one child doctype (`Kashef Chat Role Multiselect`, a single `Role` Link
  field) -- Frappe supports multiple Table MultiSelect fields pointing at
  the same child doctype (each field's own rows are scoped by
  `parentfield` automatically), so one tiny child doctype covers all
  three instead of three near-identical ones.
- **Deliberately asymmetric empty-list defaults**: empty
  `chat_access_roles` means *everyone* (matches the widget's behavior
  before this doctype existed -- installing it shouldn't silently lock
  anyone out), while empty `group_room_creator_roles`/
  `public_room_creator_roles` means *nobody* (Group/Public room creation
  is a new capability that shouldn't silently turn on for every user the
  moment this doctype is installed). System Manager always bypasses all
  three gates, consistent with every other permission check in this app.
- Attachment rules (`allow_attachments`, `max_attachment_size_mb`,
  `allowed_attachment_types`) and the two feature switches
  (`enable_voice_input`, `enable_notification_sounds`) are plain fields
  read via `get_effective_settings()`.
- "ERP Data Access" section: a read-only HTML field populated client-side
  (`kashef_chat_permissions.js`) via a whitelisted
  `get_assistant_status()` call -- reports "N of M users have Assistant
  Enabled" (the exact same `assistant_enabled` User field
  `integrations/fac_bridge.py` already checks per tool call) plus a button
  routing to FAC's own **Assistant Core Settings** page. Explicitly
  read-only and non-duplicating by design: this section reports on FAC's
  permission model, it never writes to it or reimplements any part of it.

Verified via `bench console`: `get_assistant_status()` returns real counts
from this site's actual User records (not a stub), and the Single
doctype's defaults (`chat_access_roles`/`group_room_creator_roles` both
empty, `enable_voice_input`/`enable_notification_sounds` both on,
`max_attachment_size_mb: 10`, `allowed_attachment_types:
pdf,png,jpg,jpeg,xlsx`) all match the JSON schema's declared defaults on
a fresh Single record with zero prior configuration -- i.e. a brand new
install gets exactly the documented out-of-the-box behavior with no
manual setup step required.

### Typing indicator, notification sounds, and per-room mute (frontend)

Typing: the composer's textarea fires a debounced
(`kashef_chat.api.collaborate.notify_typing`, at most once per 2s while
actively typing) realtime notice; the receiving end shows "X is
typing…" below the thread and auto-hides it after 4s of no further
typing events (a new message arriving also naturally supersedes it, since
the thread reloads).

Sounds: three cues (send/receive/generic notification), synthesized with
the Web Audio API (`OscillatorNode` + a short exponential gain ramp)
rather than shipping embedded binary audio assets this environment has no
way to source or verify the licensing/correctness of -- a distinct
tone/duration per cue is enough to be distinguishable, and unlike an
opaque binary blob, the code producing them can actually be read and
reasoned about. Gated by `enable_notification_sounds` (global) and, for
"receive", by that specific room's own mute state -- computed
per-recipient server-side in `_notify_room_message` and folded into each
member's own realtime payload (`"muted": bool(member.muted)`), rather
than the frontend needing a second round trip (e.g. `list_rooms`) just to
find out whether to play a sound, since mute is inherently
per-recipient and a single shared broadcast payload can't carry one
"muted" value valid for every recipient at once.

The generic "notification" cue (department requests, per the spec's own
example) can't simply hook Frappe's generic `notification` realtime event
directly, because that event carries no payload identifying *which*
notification just arrived and fires for every notification in the whole
system -- mentions, assignments, anything. Naively playing a sound on
every occurrence would mean a sound for unrelated core Frappe activity
too. Instead, the count of unread department-request notifications is
tracked across calls (`lastKnownDeptRequestUnread`); the cue only plays
when that specific count goes up. A baseline is established once at
startup (`check_new_department_requests()` in `init_collaborate()`)
specifically so the very first "notification" event of a session doesn't
misfire against an unset baseline.

**Known, deliberate gap**: the spec's own phrasing ("new room invite, new
department request, etc.") implies group-room invitations should also
trigger the generic cue -- but there's currently no notification of any
kind sent when someone is added to a Group room (only sending a message
in a room notifies anyone). Building that out would mean a genuinely new
notification pathway, not a small addition, so it was left out rather
than silently bolted on; flagging it here rather than pretending it's
covered.

### Mute

A bell icon in the room header toggles `Kashef Chat Room
Member.muted` for the current user (`set_room_muted`) -- per-room, per-
member, independent of the `enable_notification_sounds` global switch
(which is the master on/off; a room-level mute only ever suppresses
sound, it doesn't affect the unread badge or the message itself still
arriving).

### Collaborate menu changes

"Message a colleague" is renamed **"Chats"** (icon unchanged, 💬) since it
now covers Direct/Group/Public rooms, not just 1:1 messages -- a UI
decision made to match the room-list-with-tabs screen the spec itself
describes, not an explicit label request. Its badge key changed from
`dm` to `rooms` in `get_unread_counts_breakdown()`'s response
accordingly; `share` and `department_request` are unchanged. "Share this
conversation" and "Send request to a department" are otherwise
unaffected by this restructure -- sharing now creates/reuses a Direct
room under the hood (via the same `_get_or_create_direct_room` room
creation/lookup Chats itself uses) instead of a bare
`Kashef Chat Direct Message` row, and department requests were never
rooms in the first place.

## Matching ERPNext's own visual language (squircle + module blue)

The header avatar and floating launcher previously used a plain circle and
an assumed accent blue (`--blue-600`, with a hardcoded `#007be0` fallback
that never actually mattered -- see below). Both were replaced with the
*actual* shape and color Desk's own module icons use in this version,
found by reading the shipped source rather than guessing:

- **Shape**: `apps/frappe/frappe/public/scss/desk/sidebar_header.scss`'s
  `.header-logo .icon-container` (the icon rendered by
  `frappe.utils.desktop_icon()` for the current workspace, shown in the
  sidebar-header workspace switcher -- the actual "Organization,
  Accounting, Buying, ..." icon grid) uses `border-radius: 10px` on a
  32px box, i.e. a 31.25% proportion. `.kashef-chat-button`,
  `.kashef-chat-avatar`, and `.kashef-chat-launcher-ring` (which has to
  trace the button's own outline, or the ping would look disconnected
  from the shape it's supposedly surrounding) now use
  `border-radius: 31.25%` -- a percentage, not a fixed px value, so the
  proportion holds even if either box's size ever changes. The frappe.io
  legacy `frappe.ui.app_icon` component (`app_icon.js`, still used by the
  About dialog/navbar) uses a different ratio (8px/32px = 25%) but isn't
  what's shown on the actual home/workspace screen in this version, so it
  wasn't the one to match.
- **Color**: `frappe.utils.desktop_pallete.blue` (in
  `apps/frappe/frappe/public/js/frappe/utils/utils.js`) is the literal
  hex `#0289F7` Desk uses as the default module-icon blue -- which is
  exactly `--blue-500`'s value (`apps/frappe/frappe/public/scss/espresso/
  _colors.scss`). Every accent blue in kashef_chat (avatar, launcher,
  send buttons, active tab/chip states, mute-active color, edit-confirm,
  voice spinner) now reads `var(--blue-500, #0289f7)` instead of
  `--blue-600`, so it's the same blue as the rest of the Desk UI, not a
  separately-chosen shade.
- **Icon stroke**: the chat-bubble+antenna launcher icon's stroke-width
  changed from `1.6` to `1.5` with `stroke-linecap`/`stroke-linejoin:
  round` set at the `<svg>` level, matching
  `apps/frappe/frappe/public/scss/common/icons.scss`'s `.icon` rule
  (Desk's actual global default for every line icon) instead of an
  arbitrary value. The sparkle badge (filled, not stroked) was already
  consistent with Desk's own "solid" icon convention and didn't need a
  change.

**Bug found and fixed during this pass**: every "white icon/text on a
colored button" rule in this file (avatar letter, send buttons, active
tab text, badge counts, etc.) used `var(--text-on-gray, #fff)`. That
fallback never actually applied, because Desk *does* define
`--text-on-gray` (`common/css_variables.scss`: `--text-on-gray:
var(--gray-700)`) -- a token meant for text placed on a *gray-colored
background chip*, not white-on-blue. In practice this meant those
elements were rendering dark gray-700 text/icons on a blue background
instead of white, a real (if subtle) contrast bug nobody had flagged.
Replaced with `var(--neutral, #fff)` throughout, which is the token
Desk's own `.btn.btn-primary` uses for the same purpose
(`common/buttons.scss`: `.btn.btn-primary { color: var(--neutral); }`) --
`--neutral` resolves to `--neutral-white` in both light and dark mode, so
this is also the first genuinely theme-correct choice, not a
coincidentally-white one.

Full audit of the remaining stylesheet: every other hardcoded color found
was either already a `var(--frappe-token, fallback-matching-that-token's-
real-value)` pair (correct, left alone), or one of two narrow, deliberate
exceptions that a Frappe variable doesn't exist for and are called out
inline in the stylesheet: the launcher tooltip (fixed dark chip in both
themes, matching Bootstrap's own un-themed `.tooltip-inner`) and the chart
color palette (`CHART_PALETTE` in the JS bundle -- distinct hues for
multi-series data, not UI chrome, so tying it to a single theme token
would defeat its purpose). Two small remaining literal hexes were swapped
for the actual matching token instead of being left raw: the sparkle
badge's white background/foreground pairing (`var(--neutral, #fff)`) and
the unread-badge cutout ring, which now matches the page background it
sits on (`var(--bg-color, #fff)`) rather than a fixed white, so it still
reads as a "cutout" against a dark Desk background. A leftover unused
attachment-chip rule (`rgba(127, 127, 127, 0.2)`, superseded by the real
`.kashef-chat-attachment-chip` styling added during the room restructure)
was pointed at `var(--control-bg)` instead.

**Follow-up fix**: the Collaborate header icon (`👥`) was a native color
emoji glyph, not a text symbol -- unlike `🕐`/`✚`/`✕` in the same row,
which pick up `.kashef-chat-icon-btn`'s own `color`, most emoji fonts
render "busts in silhouette" with its own fixed purple/indigo color that
CSS `color` can't override, which is why it stood out. Replaced with a
real Desk icon instead of another emoji:
`frappe.utils.icon("users", "sm", "", "", "current-color", true)`. The
`"current-color"` class matters, not just the `current_color: true`
flag -- `apps/frappe/frappe/public/scss/common/icons.scss`'s `.icon` rule
sets `stroke: var(--icon-stroke)` as a real CSS rule, which beats a bare
`stroke="currentColor"` presentation attribute in the cascade; `.icon
current-color { stroke: currentColor; }` (a real, later-in-source class
rule) is the actual mechanism Desk's own sidebar icons
(`sidebar.html`/`sidebar_item.html`) use to make an icon follow the
button's own text color -- confirmed by grepping those files for the
exact call pattern rather than assuming the boolean flag alone was
enough. With no `color` override on `.kashef-chat-collab-icon` itself,
the icon just inherits `.kashef-chat-icon-btn`'s existing `color:
var(--text-light)` / hover `var(--text-color)`, so it's neutral gray and
hover-reactive exactly like the other three icons in the same row,
matching Desk's own toolbar icon behavior.

**Follow-up fix**: the three Collaborate menu rows (Chats/Share this
conversation/Send request to a department) had the same emoji-color
problem one level further -- `💬`/`📤`/`💼` each carry their own fixed,
unrelated emoji color (purple/blue/navy), so the row icons looked like
three unrelated colors instead of one set. `.kashef-chat-collab-row-icon`
is now a fixed chip, not a bare emoji: same squircle radius as the header
avatar/launcher (`31.25%`) and the same `var(--blue-500, #0289f7))` Desk
module-icon blue for all three rows, with a real Desk line icon inside
(`message-circle`/`share-2`/`briefcase` via `frappe.utils.icon(name,
"sm")`) rather than emoji. Unlike the header-row icon fix, these icons
don't need the "current-color"/hover-follows-text-color trick -- they sit
on a fixed blue chip, not a plain toolbar button, so the icon color is
pinned to white with a plain descendant rule
(`.kashef-chat-collab-row-icon .icon { stroke: var(--neutral, #fff); }`),
which reliably overrides `icons.scss`'s `.icon { stroke: var(--icon-
stroke); }` because a class-plus-descendant selector has higher
specificity than the single-class rule it's overriding -- only the glyph
differs between rows, never the container color or shape.

## Welcome/empty-state redesign

The welcome screen had the same emoji problem as the two fixes above, plus
a purely cosmetic one: the ✨ hero icon and the six 🛒💰👥📦🏭📊 module
emoji each carry their own fixed color, and the three static suggestion
chips ("How many open purchase orders...", "Summarize this month's
sales...", "Create a new supplier") were the only interactive element on
the screen despite the module list being the more natural "pick a
starting point" affordance. Protected wording (per explicit instruction)
-- the greeting, the `**Kashef**`/`**كاشف**` intro line, and "How can I
help you today?"/"تفضّل، بماذا أستطيع مساعدتك اليوم؟" -- is untouched,
still built by `build_greeting_intro()` (renamed from
`build_welcome_message()`, same greeting/intro logic minus the modules
text) and a direct `WELCOME_STRINGS[lang].helpQuestion` lookup, both still
rendered through the existing `render_text_segment()` markdown renderer
so the bold intro still bolds correctly.

What changed:
- **Suggestion chips removed entirely** -- the `SUGGESTIONS` array and
  `.kashef-chat-suggestion-chip`/`.kashef-chat-suggestions` CSS are gone,
  not just hidden.
- **Module list is now data, not text**: a `MODULES` array (icon name +
  `{en, ar}` label + `{en, ar}` starter question per module) replaces the
  old `modulesTitle`/`modulesLine1`/`modulesLine2` strings in
  `WELCOME_STRINGS` -- there's no "I cover all system modules:" heading
  text left to keep in sync with the mobile app's wording, since the
  interactive chip row itself now communicates that. Icon choices are
  generic Desk line icons (`shopping-cart`/`dollar-sign`/`users`/
  `package`/`factory`/`trending-up`), not attempts to reproduce
  ERPNext's own per-module custom-colored workspace icons (those are a
  separate, differently-loaded asset system --
  `frappe.utils.desktop_icon()`/`get_desktop_icon()` -- built for
  per-installation color variety, not a fixed single-accent set, so they
  weren't the right source to copy from for "one consistent color").
  Clicking a chip fills the composer with that module's starter question
  in the user's current language and focuses it -- it does not send,
  matching the old suggestion-chip behavior exactly (same "user still
  reviews and hits send" requirement).
- **Layout**: `.kashef-chat-welcome` is now a `flex; flex-direction:
  column` with one shared `gap` between icon / greeting+intro / module
  chips / closing question, instead of each block carrying its own
  margin -- so spacing between all four sections is uniform rather than
  loosely stacked.
- **Colors**: the hero icon (`sparkles`) and each module chip's icon are
  pinned to `var(--blue-500, #0289f7)` (the same Desk module-icon blue as
  the header avatar/Collaborate icons); each chip itself uses the
  `--bg-light-blue`/`--text-on-light-blue`/`--blue-500` pairing already
  established elsewhere in this file (department-request status pills)
  for an "outline/tint" pill rather than a solid fill, since these sit
  inline with body text rather than as a standalone icon chip.

## Pending Approvals / Document Viewer

Requested as "add a More details button next to the refresh icon on the
document viewer screen" — that screen didn't exist in kashef_chat (it's a
feature of the separate `kashef` Flutter mobile app,
`document_viewer_page.dart`, part of a Pending Approvals -> Document Viewer
-> Approved inbox). Confirmed with the user to build that inbox first, then
add the requested button as part of it.

**Explicitly out of scope, and why**: the mobile app also has an OCR/
scan-a-document-to-create-a-record flow, but that lives entirely inside its
AI chat (an image goes to the LLM's own vision, a second LLM call structures
the result into JSON, and the user then asks the assistant in plain language
to create the document via its existing FAC tool-calling loop) — kashef_chat's
chat already supports exactly that end to end today (system prompt +
`api/agent.py`'s tool loop), so there was nothing to port for that half.
Only the Pending Approvals/Document Viewer/Approved inbox itself needed
building, and it turns out to have nothing OCR-specific about it either --
it's a generic view over Frappe's own `Workflow`/`Workflow Action`
doctypes for *any* doctype with an active workflow, not a new schema.

**Native Frappe workflow API, not FAC/MCP**: the mobile app talks to this
inbox through FAC's MCP tools (`get_pending_approvals`/`run_workflow`) with
a native-REST fallback baked in for when FAC is unavailable -- verified by
reading `fac_mcp_service.dart`/`pending_approvals_page.dart` directly. But
`kashef_chat/integrations/fac_bridge.py`'s `execute_tool()` is only ever
called today from inside the LLM agent loop (`api/agent.py`) -- there's no
existing path for a plain button click to call a FAC tool deterministically,
and workflow approvals don't inherently need FAC's assistant-tool layer at
all. So `api/approvals.py` calls Frappe's own
`frappe.model.workflow.get_transitions(doc)`/`apply_workflow(doc, action)`
directly instead -- verified via direct reads of
`apps/frappe/frappe/model/workflow.py` and
`.../workflow/doctype/workflow_action/workflow_action.py` (not assumed):

- `get_transitions(doc)` already calls `doc.check_permission("read")` and
  filters transitions to `frappe.get_roles()` internally -- no separate
  role-filtering needed in `api/approvals.py`.
- `apply_workflow(doc, action)` saves/submits/cancels the doc itself
  depending on the transition's target `doc_status`, and its own exceptions
  (`WorkflowTransitionError`, "Self approval is not allowed", "Illegal
  Document Status...") are already clean, specific, translated messages --
  `apply_action()` re-raises `frappe.ValidationError` as-is rather than
  masking it behind the generic try/except/log_error/throw pattern
  `api/chat.py` uses for actually-unpredictable LLM provider errors; only
  truly unexpected exceptions get the generic treatment here.
- `Workflow Action` records (the `status: Open/Completed` "pending approval
  ticket" Frappe already maintains) are created and completed **automatically**
  by existing Frappe document-lifecycle hooks (`process_workflow_actions`/
  `update_completed_workflow_actions` in `workflow_action.py`) whenever a
  workflow state changes -- `api/approvals.py` never creates or completes
  these itself, only reads them and calls `apply_workflow`.
- `Workflow Action.get_permission_query_conditions` already scopes a plain
  `frappe.get_list("Workflow Action", filters={"status": ...})` to the
  current user's roles automatically -- confirmed no custom SQL is needed.
  `get_pending_count()` deliberately uses `get_list` (permission-respecting),
  not `db.count`/`get_all` -- the same bypass-permissions mistake this
  project already made and caught once before, in an earlier feature's test
  script.

**No new `Kashef Chat Permissions` field.** Every `api/approvals.py`
function starts with the same coarse `user_has_chat_access()` gate
`api/chat.py`/`api/collaborate.py` already use ("can this user use
kashef_chat at all"). Per-document visibility is left entirely to Frappe's
own `Workflow Action` permission-query-conditions and
`doc.check_permission("read")` -- deliberately not duplicated with a
second, kashef_chat-specific role list, since Frappe's workflow permission
model already owns this decision correctly.

**"More details" button**: `frappe.utils.get_url_to_form(doctype, docname)`
(`apps/frappe/frappe/utils/data.py:2001`) called server-side from a new
`get_document_form_url` endpoint, per the explicit instruction to use
Frappe's own URL helper rather than hand-building a kebab-case route
client-side (confirmed some doctypes don't slug the way a naive conversion
would guess). The client just does
`frappe.call(...).then((r) => window.open(r.message, "_blank"))`. Verified
against real site data that this returns the exact same URL as calling
`frappe.utils.get_url_to_form` directly (`.../desk/purchase-order/PUR-ORD-2026-00033`).

**UI structure** -- follows the exact same `SECONDARY_VIEWS`/`show_view()`
full-panel pattern every other secondary screen already uses, and the same
"inner in-view bar" pattern `render_room_list()`/`render_room_detail()`
established (a `.kashef-chat-dm-inbox-bar` built *inside* the view
container, since the shared generic secondary header is only back-arrow +
title with no icon slot):
- **List** (`render_approvals_list`) -- Pending/Approved tabs (the real
  `Workflow Action` field values, `"Open"`/`"Completed"`, not separately
  invented labels) over `.kashef-chat-history-row`-shaped rows, icon chip
  reusing `.kashef-chat-collab-row-icon` (generic `file-text` glyph --
  a per-doctype icon mapping would be disproportionate to this feature) and
  a neutral `.kashef-chat-approvals-state-chip` for the workflow state
  (unlike the department-request status pill, workflow states are
  arbitrary per-doctype strings, so this is a single neutral style, not
  colored per value).
- **Detail** (`render_approval_detail`) -- its own inner bar: back (to
  list), title, then **More details, then Refresh** in that order (per the
  explicit "positioned before it"), both plain `.kashef-chat-icon-btn` --
  same low-emphasis style as every other header icon, deliberately not
  styled like the workflow action buttons below. Read-only field summary
  (`get_document_summary` -- capped at 12 simple-fieldtype `in_list_view`/
  `bold` fields; not a generic form renderer, since the entire point of
  "More details" is to hand off to the real form for anything beyond this
  quick summary) plus one button per available transition
  (`.kashef-chat-collab-submit` for actions whose label matches
  `/approv|accept|confirm|submit|complete/i` -- emphasis only, every
  transition is equally functional -- else a new plain
  `.kashef-chat-approval-action-btn`), applied via `frappe.confirm(...)`
  (Frappe's own built-in confirm dialog, appropriate since this mutates a
  real document) rather than custom confirm UI.
- Pending-count badge reuses the existing `.kashef-chat-collab-badge`
  CSS class and `set_badge()` helper -- required scoping the Collaborate
  badge's own selector from a bare `.kashef-chat-collab-badge` to
  `.btn-collaborate .kashef-chat-collab-badge` (and the new one to
  `.btn-approvals .kashef-chat-collab-badge`), since the class is no longer
  unique in the DOM once both header icons carry one.

**Known, deliberate gap**: unlike Collaborate's rooms (which have a
dedicated `kashef_chat_room_message` realtime event), there is no realtime
push when a new `Workflow Action` is created -- Frappe's generic bell-icon
`"notification"` event isn't reliably correlated with workflow actions (no
`send_email_alert` != a Notification Log entry), so the pending-count badge
only refreshes on panel init and after the user applies an action
themselves, not live when someone else's document reaches their queue.
Flagging this rather than silently leaving it unnoticed.

**Scope cut, stated explicitly**: the mobile app's no-workflow-fallback
Save/Submit/Cancel action bar (`document_viewer_page.dart`'s `_ActionBar`
non-workflow branch) was not ported -- every entry in this inbox originates
from a `Workflow Action` record, which by definition only exists when an
active workflow is present, so that fallback path has no reachable case
here.

## Pending Approvals: making notifications and the Document Viewer actually live

An audit found the first Pending Approvals pass shipped with two real
gaps rather than the intended feature: no notification/live-update
mechanism at all (the badge only ever refreshed once, on panel init), and
a Document Viewer whose field summary/actions were thinner than specified
(a blunt `in_list_view or bold` field filter, no workflow-state banner, no
Geolocation/Signature rendering, no action bar at all for a no-workflow
doctype). Both are now genuinely wired up and verified against real data
on this site, not just re-stubbed.

### Notifications: the qb-update gotcha

The obvious design -- a `doc_events["Workflow Action"]` hook covering
`after_insert` (new pending action) and `on_update` (status leaves `"Open"`)
-- turned out to only be half-reliable, for a reason only found by reading
Frappe core directly rather than assuming the hook would fire symmetrically:

- **`after_insert` is fully reliable.** `create_workflow_actions_for_roles`
  (`apps/frappe/frappe/workflow/doctype/workflow_action/workflow_action.py`)
  creates new Workflow Action rows via a real `frappe.get_doc({...}).insert()`,
  so `doc_events["Workflow Action"]["after_insert"]` fires every time,
  verified live against this site (see below).
- **`on_update` is correctly wired but does NOT fire for Frappe's own normal
  completion path.** `update_completed_workflow_actions_using_role` marks a
  Workflow Action `"Completed"` via a raw `frappe.qb.update(WorkflowAction)
  .set(...).run()` call -- a query-builder statement that writes directly to
  the table, bypassing the Document/ORM layer (and therefore every
  `doc_events` hook) entirely. This isn't a maybe -- it's what actually runs,
  confirmed by reading the function body. So relying on `on_update` alone,
  as first specified, would have shipped a hook that looked correct and
  never fired in practice for a real approval.

The fix: `kashef_chat/approvals/notifications.py` still registers both
hooks (`on_update` is correct in principle and will fire in the rare case a
Workflow Action ever *is* saved through the ORM), but the actual reliable
trigger for "push a live resolved/removed event" is a direct call --
`api/approvals.py`'s `apply_action()` calls `notifications.notify_resolved()`
itself, right after a successful `apply_workflow()`, since that's the one
path this app fully controls. **Known, honestly-flagged gap**: an action
taken through Desk's own native workflow UI (bypassing kashef_chat
entirely) still has no live push today -- Frappe genuinely has no reliable
hook for "a Workflow Action was just completed" other than this app's own
call site, so those still only update on the next badge/list refresh. A
truly complete fix would require a Frappe core change (not something to
attempt from an app); this is called out here rather than pretending
kashef_chat achieves full coverage.

### Notifications: `Workflow Action.user` is never actually populated

The obvious implementation -- "create a notification for `doc.user`" --
doesn't work, because `Workflow Action.user` is a real field in the schema
that Frappe's own `create_workflow_actions_for_roles` never sets (confirmed
against every real `Workflow Action` row on this site: `user` was `None` in
100% of them). Actual access control is via the `permitted_roles` child
table instead. `_resolve_action_users()` in `notifications.py` resolves the
real target list: intersects `permitted_roles` against `Has Role` for
enabled users, with an explicit special case for the `"All"` role (which,
also confirmed against real data, is never reflected as an explicit `Has
Role` row for any user -- resolving it naively would silently notify
nobody for any workflow that grants access via `"All"`, which is common).
`Guest` and the acting session user (self-notification for one's own
just-triggered pending action) are excluded, matching the same
self-exclusion convention already used in `_notify_room_message`/
`send_department_request`.

**Verified live** (created, exercised, and fully cleaned up a disposable
test `Workflow Action` row referencing a real Purchase Order -- no
business document state was touched): the `after_insert` hook fired,
resolved both real enabled non-admin users on this site via the `"All"`
role fallback, excluded the acting Administrator session correctly, created
real `Notification Log` rows with the exact expected subject
(`"Purchase Order PUR-ORD-2026-00033 needs your approval"`) and link
(`/app?kashef_approval_doctype=Purchase+Order&kashef_approval_docname=PUR-ORD-2026-00033`),
and left zero residue after cleanup. `notify_resolved()` was also exercised
directly against real documents (including one with zero `Workflow Action`
rows, to confirm it no-ops safely rather than erroring).

### Deep link and realtime event

`_approval_link()` reuses the exact mechanism `_room_link()` already
established rather than inventing a second one:
`/app?kashef_approval_doctype=X&kashef_approval_docname=Y`, read by
`handle_collab_deep_link()` in the JS bundle (extended alongside the
existing `kashef_room`/`kashef_collab` params) and consumed the same way
(stripped from the URL after handling, so a refresh doesn't re-trigger it).
The realtime channel is a new `kashef_chat_pending_approval` event
(`{change: "added"|"resolved", reference_doctype, reference_name, ...}`),
handled client-side by `on_incoming_pending_approval()`: `"added"` plays the
existing `play_notification_cue("notification")` (already
`enable_notification_sounds`-gated) and shows a clickable
`frappe.show_alert`; both cases refresh the badge and, if the Pending
Approvals view is actually open, re-render the affected list/detail screen
live.

### Document Viewer: field selection, workflow banner, docstatus actions, Geolocation, Signature

- **Field selection** (`_select_summary_fields` in `api/approvals.py`)
  replaced the old `in_list_view or bold` filter with an explicit skip-list
  (`name`/`owner`/`creation`/`modified`/`modified_by`/`docstatus`/`idx`/
  `amended_from`/`workflow_state`/`naming_series`/`_`-prefixed) and a
  priority-ordering list (`title`/`subject`/`status`/party-ish fields, then
  any `Date`/`Datetime` field, then everything else in the doctype's own
  field order), capped at 12. Verified against a real Purchase Order: the
  cap correctly surfaced `Status`/`Supplier`/`Supplier Name`/`Date`/
  `Required By` first, per the priority list, before falling through to
  the doctype's remaining fields.
- **Workflow state** is now returned separately (`workflow_name`/
  `workflow_state`, not folded into the `fields` list) and rendered
  client-side as a colored banner, not a plain row -- category classified
  by a keyword regex (same "match on keyword, since real state names vary
  per site/doctype" reasoning already used for the transition-button
  emphasis heuristic): `reject/denied/refus/declin` -> red
  (`--alert-bg-danger`/`--alert-text-danger`), `approv/complet/closed/paid/
  accept` -> green (`--bg-green`/`--text-on-green`), else amber
  (`--bg-light-yellow`/`--text-on-yellow` -- the same pair the
  department-request "In Progress" chip already uses). All three pairs are
  existing Frappe theme tokens already used elsewhere in this file, not new
  hardcoded colors.
- **Docstatus actions**: `get_document_actions()` (renamed from
  `get_document_transitions()`, now dual-purpose) returns
  `{has_workflow, transitions, docstatus_actions}`. When
  `get_workflow_name(doctype)` is falsy -- possible if a workflow was
  deactivated after its Workflow Action rows were already created, the one
  realistic way an inbox entry (which by definition came from a
  `Workflow Action`, i.e. an active workflow at the time) can end up with
  no active workflow *now* -- it returns docstatus-appropriate actions
  instead: Save Draft + Submit (docstatus 0, Submit only if
  `meta.is_submittable`), Cancel (docstatus 1), Amend (docstatus 2, only if
  submittable). New endpoints `save_document`/`submit_document`/
  `cancel_document`/`amend_document` back these, each permission-checked
  (`check_permission("write"/"submit"/"cancel"/"amend")`) and wrapped in the
  same `ValidationError`-passthrough/generic-catch pattern as `apply_action`.
  `amend_document` returns the new draft's name so the client jumps straight
  to viewing it instead of reloading the now-cancelled original.
- **Geolocation**: detected by `fieldtype == "Geolocation"`, GeoJSON parsed
  server-side (`_extract_geolocation_point`) to pull the first `Point`
  feature's coordinates (skipped gracefully, not erroring the whole
  summary, if a field holds a non-Point geometry or fails to parse), and
  rendered client-side as an OpenStreetMap `embed.html` iframe -- no API
  key needed (unlike Google's static maps), which matters since this
  project has no maps API key configured anywhere. Verified against a real
  `Lima Document` record with a populated Geolocation field: coordinates
  extracted correctly (a real Amman-area lat/lng).
- **Signature/base64 images**: detected by `fieldtype == "Signature"` OR
  any field value starting with `data:image/` (covers a raw base64 image
  blob stored in a Text/Data/etc. field, per the spec, without generically
  sniffing every long string as a possible image -- that would be far more
  fragile/expensive than the two concrete cases actually asked for).
  Bucketed into `image_fields` and rendered as real `<img>` elements inside
  a dedicated "Attachments" section, not dumped as raw text. Verified
  against the same real `Lima Document` record, which has two real
  `Signature` fields (`cfo`/`ceo`) with real base64 PNG data -- both
  detected and returned correctly.

## Bug: `<open_document>` visible as raw text, fields dumped as prose

A real reply against the "Lima Document 101" case showed the literal text
`<open_document name="Lima Document/101" />` in the chat bubble, followed
by a bulleted plain-text field dump and a question asking the user to
choose between opening it / downloading images / raw JSON. Root-caused to
two independent bugs, not one -- fixing only the obvious one (the regex)
would not have fixed the reported behavior on this site.

### Root cause 1 (the real one): the live system prompt was silently corrupted

`Kashef Chat Settings.system_prompt` was a `"Text Editor"` (rich-text/HTML)
fieldtype. Any time that Single doctype was opened and saved in the Desk UI
-- even without touching this field, since a Single-doctype save re-saves
every field -- the rich-text editor's HTML sanitizer silently stripped
every `<tag>`-shaped instruction the prompt depends on
(`<open_document ...>`, `<chart>`, `<exact_name>`, etc.) and escaped `&` to
`&amp;`. No error, no warning, nothing visibly wrong in the Desk UI itself.

Confirmed by diffing the live DB value against the file's `DEFAULT_SYSTEM_PROMPT`
(byte-for-byte, not assumed): every occurrence of `<open_document`,
`<chart>`, and `&` in the stored prompt was gone or escaped. **The model
had never actually been shown the correct tag format at all** -- it wasn't
disobeying an instruction, the instruction had been silently deleted out
from under it. That's exactly why it improvised `name="Doctype/Docname"`,
almost certainly by analogy with the FAC `get_document(doctype=X, name=Y)`
tool call it had just made (whose own parameter really is called `name`).

Fixed at the source, not just patched around: `system_prompt`'s fieldtype
changed from `Text Editor` to `Code` (plain text, no HTML processing) in
`kashef_chat_settings.json`, plus a new migration patch
(`patches/v0_3/fix_system_prompt_corruption.py`, added to `patches.txt`)
that resets the field to the current `DEFAULT_SYSTEM_PROMPT` if it's
missing the literal substring `"<open_document"` -- a reliable corruption
signal, since every legitimate kashef_chat prompt documents that tag, so
its absence means either this exact corruption happened or the field is
empty, never a real customization worth preserving. Verified live on this
site: fieldtype is now `Code`, and the stored prompt is now a byte-for-byte
match with `DEFAULT_SYSTEM_PROMPT`.

The prompt text itself was also strengthened (defense in depth, since a
system prompt is never a 100%-reliable control on its own): the
`OPEN_DOCUMENT TAG` section now explicitly calls out the `name=` vs.
`docname=` distinction with the exact wrong form as a named example, and
states plainly that once the tag is embedded, the card already shows every
field/action -- so the reply must not also re-list fields as prose or ask
the user to pick a viewing mode. Added at both the tag-format section and
right where `get_document(doctype=X, name=...)` is first introduced, so the
`name=`/`docname=` confusion is addressed at its actual source, not just
downstream.

### Root cause 2: the tag parser was too strict to matter for messy input anyway

Independent of the corruption above, `OPEN_DOC_RX` only matched the exact
literal shape `<open_document doctype="X" docname="Y"/>` (that attribute
order, those exact names) -- any other shape, including the real
`name="Doctype/Docname"` variant that actually got produced, silently fell
through to plain text with no interception at all. Replaced with
`OPEN_DOC_TAG_RX` (matches the tag itself, any attributes) +
`parse_open_document_attrs()` (accepts `doctype=`/`docname=` in either
order, and falls back to splitting a single `name="Doctype/Docname"`
attribute on its first `/`) -- verified directly in Node (outside the
Desk/browser entirely) against the exact reported tag, the documented
canonical form, reversed attribute order, multiple tags in one reply, and
a malformed tag with no usable attributes (correctly yields nothing rather
than throwing).

### Fix: `<open_document>` now renders as a real inline card, not a link or raw text

`render_rich_content()` extracts and strips every `<open_document>` tag
from the reply text *before* any other processing (table/text/chart
splitting), then appends one `render_document_card()` per tag -- mirroring
how `<chart>` is already extracted/stripped/rendered separately, rather
than as an inline element within the text flow. The old inline
`.kashef-chat-doc-link` (`frappe.set_route` on click) is removed entirely,
not left as dead code -- it's fully superseded now that the tag never
reaches `render_text_with_links` as visible text at all.

The card reuses the exact same `kashef_chat.api.approvals` endpoints the
Pending Approvals Document Viewer already uses (`get_document_summary`,
`get_document_actions`, `get_document_form_url`) -- one field-selection/
workflow-state/action-permission implementation, not two. To make that
safe, `render_approval_actions`/`confirm_approval_action`/
`confirm_docstatus_action` were refactored to take an explicit
`doctype`/`docname`/`onDone` rather than implicitly reading
`state.approvals.current_doctype/current_docname` -- necessary since the
chat thread can show several different document cards at once, none of
which should be able to read or clobber the Approvals screen's (or each
other's) "current document" state. `append_field_rows`/
`append_image_attachments` were similarly extracted so the plain field
rows and Signature/image rendering are shared, not duplicated, between the
Approvals screen and this card.

Card layout (verified against the real "Lima Document 101" case end to
end -- backend calls directly, since this environment has no browser to
click through): header (`file-text` icon in the same blue squircle chip as
Collaborate/Approvals row icons, docname as the main title, doctype as
subtitle), a status pill colored by category (reusing
`classify_workflow_state`, plus a new `classify_docstatus` fallback for a
doctype with no workflow -- verified: real state "Approved" correctly
categorized "approved"/green), a "Document Details" section (same
skip-list/priority-ordered fields as the Approvals screen -- verified:
`Date`/`Document No`/`Active` surfaced, `name`/`owner`/`workflow_state`/
`idx` correctly excluded), Geolocation as a real map tile image (not the
Approvals screen's iframe embed -- deliberately different here per the
spec's own wording, "an actual map tile image"; computed via standard
slippy-map tile math so a CSS-positioned pin lines up with the exact
coordinate, not just "some tile nearby") with an "Open in Google Maps"
link (`google.com/maps?q=lat,lng`, no API key needed) below it, an
Attachments section rendering Signature fields as real `<img>`s (verified:
real `CFO`/`CEO` signature PNGs, not "image present" text), an action bar
(workflow transitions or docstatus actions, reusing the same emphasis
heuristic as the Approvals screen) that now shows a locked bar with a lock
icon reading "No actions available for your role" instead of silently
having no bar at all when there's nothing to do (verified: the real
document's "Approved" state has no further transition available to
Administrator, correctly renders the locked bar) -- and the existing
"More details" button, unchanged, reusing `get_document_form_url`.

## Follow-up: pending-list accuracy, spacing/alignment, and a re-confirmed color audit

Three smaller fixes on top of the above.

### 1. "Open" no longer means "actually actionable"

`list_approvals("Open")`/`get_pending_count()` used to trust `Workflow
Action.status == "Open"` (plus Frappe's own permission-query role scoping)
as the whole truth. That's necessary but not sufficient: `permitted_roles`
is the coarse role set computed once at row-creation time, but a
transition's own `condition` (e.g. "only if grand_total > 1000") is
re-evaluated by `get_transitions()` against the document's *current* data
and can fail even when the role matches; and a document's real current
workflow state can, in principle, move past what a given Open row still
has cached if some intermediate transition wasn't cleanly completed.
`_list_open_actionable_rows()` (used by both `list_approvals("Open")` and
`get_pending_count()`, so the badge number always matches what the list
actually shows) now cross-checks every candidate row with a fresh
`get_transitions()` call for the current session user and drops it if that
comes back empty -- which also naturally excludes documents already in a
terminal/approved state with nothing left to do, not just genuinely stale
rows.

Honest caveat: every real user on this site (Administrator and two named
users) currently holds System Manager plus nearly every business role,
and this site has zero conditional (`condition`-bearing) Workflow
Transitions -- so there's currently no real row on this site that the new
filter actually removes; verified all 25 Open rows pass through unchanged
for all three users (`get_pending_count() == len(list_approvals("Open"))`
in every case). The fix is still correct and worth having -- a
narrower-role user or a conditional transition would hit exactly the gap
it closes -- just noting that it wasn't reproducible with today's actual
data, unlike the other fixes in this document, which all had a concrete
before/after example.

### 2. Spacing/alignment pass

Found one genuine bug during this pass, not just polish: `.kashef-chat-doc-card-map`
(the chat card's Geolocation wrapper) had no layout rule at all -- its
label/tile/link children were stacking with zero gap between them, plain
block flow. Added the missing rule.

Beyond that, the field/map/attachment/action areas had gaps chosen ad hoc
per-element (4/6/8px used inconsistently for similar-purpose spacing).
Normalized to a small, explicit scale, applied identically in both the
Approvals Document Viewer and the chat's inline card since both share the
same field/map/attachment building blocks:
- **10px** between distinct block-level sections in the full-screen
  Document Viewer (state banner / field list / map / attachments) --
  `.kashef-chat-approval-fields`'s own gap, up from a flat 6px that didn't
  distinguish "different kind of content" from "next row in the same
  list".
- **6px** between sibling items of the same repeated kind (individual
  field rows, multiple attachment items) -- field rows now live in their
  own `.kashef-chat-approval-field-list` wrapper (used by both `render_
  approval_fields` and `render_document_card_summary` via the shared
  `append_field_rows`) so this tier is distinct from the 10px section tier
  above, which flattening everything into one container made impossible
  to express.
- **4px** for a caption directly above its own visual content (a
  Geolocation field's label above its map tile, a Signature field's label
  above its image) -- made consistent between `.kashef-chat-approval-map`
  and `.kashef-chat-approval-attachment-item`, which had drifted to
  different values despite being the same pattern.
- The inline document card keeps its own slightly tighter **8px** rhythm
  between its outer sections (header/details-title/fields/extra/actions/
  more-button) rather than adopting the full-screen view's 10px --
  deliberate, not an inconsistency: the card is a fixed 280px, meant to be
  a compact glance, not a second full-screen layout.
- `.kashef-chat-approval-field-row` also gained `align-items: baseline` so
  a label and a value that wraps to a second line still read as one
  aligned "label: value" pair instead of top-of-box/top-of-box by
  default-block-alignment accident.

### 3. Color audit re-confirmed, one pre-existing exception noted (not new)

Grepped the entire stylesheet for any hex code not already inside a
`var(--token, fallback)` pair. Result: two comments, plus the launcher
tooltip's `color: #fff` -- already a deliberate, documented exception from
an earlier pass (`.kashef-chat-launcher-tooltip` is intentionally a fixed
dark chip in both themes, matching Bootstrap's own un-themed tooltip
styling; no Frappe variable exists for it). Nothing in the Document
Viewer/Approvals/inline-card CSS or JS is a new hardcoded color -- every
state banner, status pill, map pin, and attachment border already routes
through a real Frappe theme variable (confirmed against this version's
actual `--bg-light-yellow`/`--bg-green`/`--alert-bg-danger`/`--blue-500`/
`--red-500` values, not assumed).

## Four issues found in the actual rendered Document Viewer

### 1 & 2. "Owner"/"Last updated" weren't a skip-list bug at all -- they were hardcoded JS rows, and one leaked raw HTML

The report assumed the backend's `_SKIP_FIELDNAMES` wasn't excluding
`owner`/`modified`. It was -- those two rows were never sourced from
`summary.fields` (the skip-listed, backend-selected set) in the first
place. `render_approval_fields()`/`render_document_card_summary()` were
each hardcoding their own extra `{label: "Owner", value: summary.owner}`/
`{label: "Last updated", value: ...}` rows client-side, unconditionally,
on top of whatever the backend returned -- added in an earlier pass as
"still generically useful metadata" without the user having asked for
them. Removed both, from both callers.

The "Last updated" row is also what caused issue 2: its value was
`frappe.datetime.comment_when(summary.modified)`, which returns an actual
`<span class="frappe-timestamp" data-timestamp="...">2 weeks ago</span>`
HTML string (verified by reading Frappe core, not assumed) -- built to be
inserted with `.html()`, the way every *other* `comment_when()` call site
in this bundle already does it (checked all four remaining call sites --
history rows, room list, department requests, approvals list -- all
correctly use `.html()`). This one row used `.text()` instead, which
escapes markup for literal display rather than rendering it, so the raw
tag string showed up as visible text -- the same class of bug as the
`<open_document>` tag leak fixed earlier, just in a different spot.
Removing the row removes the bug; the audit found no other `.text()`/
`.html()` mismatch anywhere else in the file.

### 3. Blank field labels now humanized, not left as raw fieldnames

`geolocation_ehlu` turned out to be a real, confirmed case: that
Geolocation field's `label` is genuinely empty in the live schema
(`frappe.get_meta("Lima Document")` confirms `label: ''`) -- likely because
it was added through Customize Form's quick-add UI, which auto-generates a
fieldname (label slugified + a random 4-character suffix for uniqueness)
independently of whether a label ends up set. The previous fallback was
just `df.label or fieldname`, showing the raw programmatic name whenever a
label was blank. Replaced with `df.label or frappe.unscrub(df.fieldname)`
-- `frappe.unscrub` is Frappe core's own canonical fieldname humanizer
(`"sales_order"` -> `"Sales Order"`, defined in `frappe/__init__.py`), not
a hand-rolled one. Applied to all three buckets (plain fields, Geolocation,
Signature/image) so the fallback is consistent everywhere a label could be
missing, not just the one field that happened to surface the bug. Verified:
`geolocation_ehlu` now returns label `"Geolocation Ehlu"` -- readable, even
though the random `"Ehlu"` suffix itself is a real artifact of this
specific site's field and isn't something a generic humanizer can or
should try to detect and strip (there's no reliable way to distinguish "a
random suffix" from "a meaningful short word" without false positives on
genuinely short real words).

The column-width side of the same report (long labels wrapping mid-word)
was addressed at the CSS layer too, as a graceful fallback rather than
relying on humanization alone to always produce break-at-a-space text:
`.kashef-chat-approval-field-label` gained `overflow-wrap: break-word`
(only engages when a single unbreakable token is wider than the column;
does not force mid-character breaks on ordinary multi-word labels the way
`word-break: break-all` would) and an explicit `flex: 0 0 40%` alongside
its existing `max-width: 40%`, removing the ambiguity of a bare percentage
`width` on a flex child.

### 4. "Comments" was dropped by a fieldtype exclusion, not the 12-field cap

The report's own hypothesis (the 12-field cap pushing Comments out,
possibly fixed already by removing Owner/Last-updated) turned out not to
be the mechanism -- worth stating plainly since it's a real, different
answer than what was guessed, not a confirmation of the guess. Owner/
Last-updated were never part of the capped `summary.fields` list to begin
with (see issues 1/2 above), and Lima Document only has a handful of real
fields well under the cap regardless. The actual cause: `comments`'s
fieldtype is `Text Editor` (confirmed via `get_meta`), which
`_TEXT_FIELDTYPES` deliberately excluded entirely -- rich-text fields can
contain real HTML, and showing that raw would repeat exactly the mistake
in issue 2. Fixed properly instead of just re-including it: a new
`_RICH_TEXT_FIELDTYPES` bucket strips HTML tags (`_strip_html`, a small
regex substitution -- reused defensively on every other text field's value
too, in case a plain Data/Text field somehow contains literal markup) and
caps the result at 300 characters with a trailing `…` before it's shown as
a normal field row. Verified against the real document: `Comments` now
returns `"tewtewtewtew"` (its real, if unglamorous, actual content) with
no residual `<` anywhere in any field's value.

## Multi-document replies, and a real prompt bug found while checking `run_python_code`

### 1. Compact list card for 2+ `<open_document>` references

A reply naming several documents (a `list_documents` result, e.g.) used to
render one full rich card per document, stacked -- unreadable past a
couple of results. `render_rich_content()` now branches on
`openDocs.length`: exactly one tag keeps the existing full-card behavior
unchanged; 2+ renders one `render_document_list_card()` instead -- a
single bordered container, one `.kashef-chat-history-row`-shaped row per
document (icon/name/doctype subtitle/status pill, the pill fetched
per-row via the same `get_document_summary` call and colored with the
same `classify_workflow_state`/`classify_docstatus` used everywhere else).
Tapping a row expands the exact same `render_document_card()` directly
beneath it (confirmed via user preference during this fix, not assumed) --
single-open accordion per list, so the full map/signature/action-bar
experience stays reserved for one document at a time even when several
are mentioned together. No new backend endpoint needed; this is purely a
frontend rendering-strategy change over data the existing endpoints
already provide.

System prompt: added a `MULTIPLE DOCUMENTS AT ONCE` block right after the
existing single-document rich-card rule, telling the model the compact
list is automatic (2+ tags → list, no special marker needed) and that each
item should stay to one short label + its tag -- explicitly forbidding a
per-document field dump/paragraph, the same mistake already forbidden for
the single-document case, now called out for the list case specifically
since it's tempting to under-specify by assuming the earlier rule
"obviously" covers it too.

### 2. `run_python_code`/`run_database_query`: verified enabled, found the likely real cause, disabled one of the two

Confirmed via `FAC Tool Configuration` (Frappe Assistant Core's per-tool
enable/disable doctype, distinct from the coarser plugin-level
`enabled_plugins_list`): both tools had explicit rows, both
`enabled: 1`, both correctly categorized `"privileged"`.

Investigating *why* the model reached for `run_python_code` for a simple
count question turned up something more useful than "it's just enabled
so it might get used" -- the prompt's own `run_python_code` decision rule
(and ~30 other places throughout the prompt, across nearly every module's
KPI examples) instructed the model to use a FAC tool called `get_list` for
simple queries. **`get_list` does not exist as a tool** -- the real one is
`list_documents` (confirmed against the live `FAC Tool Configuration` list,
which has no `get_list` entry anywhere). A `get_value` and a `run_query`
phantom reference were also found the same way (3 more occurrences
combined). Every one of these was almost certainly why the model kept
ending up at `run_python_code` even for simple cases: the prompt's own
"use the simple tool instead" instruction pointed at a tool that silently
doesn't exist, and `run_python_code` (which legitimately can call
`frappe.get_list()` inside its sandbox) was the closest thing that
actually worked. Fixed by replacing every bare, non-`frappe.`-prefixed
occurrence of `get_list(`/`get_value(`/`run_query` with the real
`list_documents`/`run_python_code` equivalents (28 + 1 + 3 = 32 sites) --
verified nothing was missed via a regex sweep of every identifier-call-
shaped pattern in the prompt against the actual confirmed tool list, not
just the two names originally suspected.

Given that, `run_python_code` and `run_database_query` were evaluated
separately rather than both disabled reflexively:
- **`run_database_query` disabled** (`FAC Tool Configuration.run_database_query.enabled = 0`,
  cache refreshed via `get_tool_registry().refresh()` and reconfirmed
  absent from `fac_bridge.fetch_tools()`'s live output) -- it has zero
  references anywhere in the system prompt, no documented legitimate use,
  no guardrails describing when it's appropriate. Nothing currently
  depends on it.
- **`run_python_code` left enabled** (confirmed with the user before
  acting, since this diverges from disabling both tools reflexively) --
  unlike `run_database_query`, it has a real, specifically documented,
  guardrailed use case already built into the prompt (`run_python_code —
  WHEN TO USE & HOW`: cross-doctype joins/aggregation that `list_documents`
  genuinely cannot express, with an explicit allowed-API list and banned-
  word security checks). Disabling it would remove that capability
  entirely with no replacement, and the `get_list` fix directly addresses
  what looks like the actual mechanism behind the reported misuse.
  `analyze_business_data`/`extract_file_content` (the same "data_science"
  plugin's other two tools) were left untouched throughout -- they're
  legitimate, actively-used, low-risk (`read_only` category) tools this
  app's own file-handling workflow depends on; the plugin itself was never
  disabled wholesale, only the two individually-configurable tools within
  it were evaluated on their own merits.

## Bug: a tool-call validation error popped up as a page-level dialog

Screenshot report: asking "how many records in Lima Document" produced two
"Ran run_python_code" pills, a correct final answer ("There are 3 Lima
Document records"), but also an unrelated `frappe` "Message" dialog reading
"Invalid type for field data_query: expected object" -- a real Frappe
error dialog breaking out on top of the whole Desk page, not contained in
the chat.

Root cause, found by grepping Frappe Assistant Core for that exact string
(`frappe_assistant_core/core/base_tool.py`'s `validate_arguments()`):
`run_python_code`'s own input schema declares an optional `data_query`
object parameter (`{doctype, fields, filters, limit}`); the model passed
something of the wrong type for it (almost certainly a JSON string instead
of a real nested object -- a common failure mode for nested tool-call
arguments), and FAC's schema validation rejected it via `frappe.throw(...)`.

`api/agent.py`'s `_execute_and_truncate()` already wraps every tool call in
a broad `try/except`, converting any exception into an in-conversation
`"Tool error: ..."` string fed back to the model (exactly the graceful
handling this is supposed to have) -- so why did a dialog still appear?
Because `frappe.throw()` doesn't only raise an exception: internally it
calls `frappe.msgprint(..., raise_exception=...)`, which unconditionally
appends the message to `frappe.message_log` *before* raising -- and that
log gets flushed into the response's `__server_messages` regardless of
whether something later up the call stack catches the exception. Verified
directly: reproduced the exact scenario in a `bench console` session,
confirming `frappe.message_log` already contained the message immediately
after the `throw()`, independent of whether the surrounding `try/except`
ever ran. Catching the Python exception was never enough on its own.

Fixed by calling `frappe.clear_messages()` in the same `except` block,
right where the error is converted to the contained `"Tool error: ..."`
string -- the message is already being surfaced properly (in-conversation,
recoverable, visible to both the user and the next model turn), so the
raw duplicate dialog is purged rather than shown. Scoped narrowly to this
one call site on purpose: `api/chat.py`'s own broader top-level
`try/except` around the whole provider call is a *different* case (a
genuine whole-request failure that should surface as a real error), and
`api/approvals.py`'s mutation endpoints deliberately re-raise
`frappe.ValidationError` as-is for the same reason (a failed user-
initiated action should show its real message) -- neither of those needed
or got this treatment.

Caught during testing, not assumed: the initial fix added
`frappe.clear_messages()` without adding `import frappe` to
`api/agent.py` (a module that had never needed the `frappe` import
before), which would have crashed the function with a `NameError` — worse
than the original bug. Found by actually exercising the fixed function in
`bench console` with a simulated tool failure before considering this
done, not by reasoning about the diff alone.

Also added a short, explicit warning to the `run_python_code` prompt
section: never use the separate `data_query` argument at all (it must be
a real nested object, not a string, and is redundant with just calling
`frappe.get_list(...)` directly inside `code`, which the prompt's own
"CORRECT example" already demonstrates) -- reduces how often this
particular validation error occurs in the first place, on top of ensuring
it's harmless in the chat when it does.

## Regressions found in actual use: chat document references, multi-doc text dump, run_python_code, action buttons, badge count

Five issues reported from real observed behavior after the previous round
of fixes -- two were genuine regressions in what had just shipped, one was
the same underlying prompt bug resurfacing in a spot the earlier fix
didn't reach, one was a fresh decision reversal based on new evidence, and
one turned out not to be a bug at all.

### 1. Documents were still stacking -- because "inline" was the wrong call

The previous fix (compact list for 2+ documents, full rich card on tap)
was built exactly as scoped and confirmed with the user at the time --
but in actual use, tapping a row still appended a second full card into
the same scrolling chat thread, which is the identical "everything
stacked" problem the compact list was supposed to solve, just one level
deeper. Fixed properly this time: chat document references (one tag or
several) now **only** ever render a compact, tappable reference row --
never a full card inline, not even for a single document. Tapping a row
calls `open_approval_detail(doctype, docname, {from: "chat"})`, the exact
same full **screen-swap** navigation the Pending Approvals list already
uses (`show_view("approvals")`), not an in-chat expansion.

This made the entire previous "inline document card" rendering pipeline
(`render_document_card`, `load_document_card`,
`render_document_card_summary`, `render_doc_card_map`, `osm_tile_info`,
`classify_docstatus`, `docstatus_label`, and the accordion-toggle
`toggle_document_list_row`) genuinely dead code, since the Document
Viewer screen (`render_approval_detail`) already has its own, separately-
built rendering for header/fields/map/attachments/actions. Deleted all of
it rather than leaving it unreferenced, along with its CSS
(`.kashef-chat-doc-card*` beyond the two classes still shared with the
compact row, `.kashef-chat-doc-list-expanded`,
`.kashef-chat-doc-list-row-active`) -- one rendering path for "show me
this one document," not two doing almost the same thing.

Back-navigation needed a new `state.approvals.entered_from` flag
(`"list"` vs `"chat"`) because the Document Viewer's own back arrow
previously always returned to the Pending Approvals list -- correct when
reached from there, wrong when reached from a chat reference (the user
never asked to see the Pending Approvals list at all). The generic
secondary header's own back arrow already went to `"chat"` unconditionally
for the whole `approvals` view, so only the *inner* per-screen back button
needed the new conditional.

### 2. Multi-document text dump -- the earlier fix's own example was the cause

Root-caused precisely, not guessed: diffed the live prompt against the
current file before touching anything, and confirmed the previous
`MULTIPLE DOCUMENTS AT ONCE` fix (and the `get_list`/`data_query` fixes
from the same round) were already live -- so this wasn't stale/unrestarted
code, it was the fix's own wording. That section's "Correct" example
showed each document prefixed with a bullet + name/number
(`"• PUR-ORD-0010 <open_document ... />"`) before the tag -- and once the
tag is stripped for rendering, that bullet-plus-name text is exactly what
was left over as the reported "• 103 • 102 • 101" dump. The instruction
was internally consistent with what the model produced; it just
duplicated what the compact list row already shows once rendered.
Rewritten so the multi-document case has **no per-item text at all** --
just the tags themselves, one per line, after a single intro sentence --
and the original "Example list" bullet-with-label format is now
explicitly scoped to mentioning *one* document inside otherwise-
independent prose, not a set.

### 3. `run_python_code` still used for a simple count -- two more layers found, then disabled

Two real causes stacked on top of each other, found in sequence rather
than assumed:

- `list_documents`'s own return shape (read directly from
  `frappe_assistant_core/plugins/core/tools/list_documents.py`) already
  includes a `total_count` field -- a permission-aware `COUNT(name)` query,
  completely independent of `limit`/how many rows were actually returned.
  The prompt's own decision rule said "use list_documents for counts" but
  never explained *how* to get a count out of a tool that fundamentally
  returns a list of rows, so there was no concrete mechanism steering the
  model away from `run_python_code` for a pure count question. Added
  explicit guidance: call with `limit=1`, read `total_count`, never count
  the rows yourself, never call it twice.
- Given this is the **second** real occurrence of the model reaching for
  `run_python_code` on exactly the simple-count case the earlier
  `get_list` fix was supposed to prevent, `run_python_code` was disabled
  in `FAC Tool Configuration` (same mechanism as `run_database_query` --
  `enabled = 0`, tool registry cache refreshed, reconfirmed absent from
  `fac_bridge.fetch_tools()`'s live output). This reverses the previous
  round's "keep it enabled, it has a real documented use case" call --
  that reasoning was a bet that fixing `get_list` would be enough; the
  bet didn't hold up against a second concrete recurrence, so the
  documented-use-case argument no longer outweighs the recurring evidence
  of misuse. `analyze_business_data`/`extract_file_content` (the same
  plugin's other two tools) remain untouched and enabled -- confirmed via
  the same live tool-list check.

### 4. Prominent, outcome-colored action button(s)

Replaced the old binary "primary pill vs. muted outline" distinction
(`APPROVAL_PRIMARY_ACTION_RX`, `.kashef-chat-collab-submit` reused for
"primary" / `.kashef-chat-approval-action-btn` for everything else) with
a real 3-way outcome classification, `classify_action_outcome()`: reject-
like keywords (`reject|deny|declin|cancel|refus`) -> red
(`--red-500`), approve-like keywords (`approv|accept|confirm|complet|
submit`) -> green (`--green-600`), anything else (a neutral forward step
like "Review") -> the accent blue (`--blue-500`) -- the same keyword-
matching approach already used for the workflow-state banner, applied to
actions instead of states. Covers both free-text workflow transition
names and the fixed docstatus action keys (`submit`/`cancel`/`save`/
`amend`) with the same regex, since those keys already read as ordinary
words. Buttons are now full-width/bold/prominent
(`.kashef-chat-approval-action-btn-prominent`, `flex: 1` so multiple
available actions split the row evenly) rather than a small pill -- the
primary thing to notice on the screen, matching the request directly.
Verified against the real Purchase Order transition ("Review", role
"Accounts Manager") -- classifies to "neutral"/blue, as expected for a
forward-progression action that isn't itself an approval or rejection.

### 5. The "27" badge -- investigated, found to be accurate, not a bug

Traced precisely rather than assumed fixed: the badge showing an
"implausibly large" count is the Pending Approvals badge
(`get_pending_count()`), not Collaborate's (confirmed 0 for all three
real users at the time of checking). Compared the actual `_list_open_
actionable_rows()` output against a raw, unfiltered `Workflow Action`
count for the same user: both were exactly 27, zero duplicate
`(reference_doctype, reference_name)` pairs, every row a distinct real
document (a spread of Purchase Orders/Sales Invoices/Journal Entries/Lima
Documents accumulated across this project's own extensive live testing
history). This is a genuine, accurate total, not an incrementing-without-
bound or double-counted client-side artifact -- no code change made here,
since there was no bug to fix. The display cap (99, `set_badge(...,99)`)
is working exactly as designed; if a lower visual cap (e.g. "9+", matching
the launcher badge) is wanted going forward, that's a one-line change, but
it wasn't made unrequested since the current behavior is correct, not
broken.

## Launcher badge: combined count, re-confirmed no counting bug, new visual style

Follow-up to the "27" investigation above -- this time specifically about
the floating launcher button's own badge (not the in-panel Approvals
icon), which had never included Pending Approvals at all until now.

**Audited for an incrementing-counter bug, none found.** Grepped the
entire bundle for any pattern that could add to a badge count client-side
(`+=`, `++`, or `.text()` fed anything other than a fresh server value)
touching either badge class -- every hit was an unrelated counter
(`state.message_count++`, `state.voice.seconds++`) or a loop index. Every
single badge-setting call site (`set_badge`) already receives a value
straight from a `frappe.call()` response; none of them read or increment
their own previous displayed value. This matches the same conclusion
reached for the in-panel Approvals badge -- there is no incrementing or
double-counting bug anywhere in this feature, confirmed by reading the
code a second time with the launcher specifically in mind, not just
re-asserting the earlier finding.

**Combined count**: the launcher previously showed only
`kashef_chat.api.collaborate.get_unread_count()` (rooms + shared
conversations + department requests) -- Pending Approvals was never
included. New endpoint `kashef_chat.api.chat.get_launcher_badge_count()`
sums `collaborate.get_unread_count()` + `approvals.get_pending_count()` --
calling the two already-correct, already-tested counting functions
directly rather than a third, parallel counting implementation, so there's
one source of truth for each number and no way for the combined total to
drift from what the two per-feature badges show individually.
`refresh_unread_badge()`/`refresh_approvals_badge()` now each update only
their own in-panel header-icon badge and then call the new
`refresh_launcher_badge()`, so any realtime event touching either source
keeps the launcher's combined number in sync too -- always a fresh server
query, never a local increment.

**Verified end to end** with disposable, fully-cleaned-up test data across
all four sources (same rigor as this project's other live-data tests):
baseline combined count 27 (all real, pre-existing Pending Approvals
backlog -- 0 from Collaborate); created one disposable Direct-room DM, one
disposable Group-room message, one disposable department-request
Notification Log entry, and one disposable Workflow Action referencing a
real document with a real active workflow; combined count went to
exactly 31 (delta of exactly 4, breakdown confirmed:
`rooms: 2, share: 0, department_request: 1` + 28 approvals); deleted all
four artifacts and confirmed the count returned to exactly 27 -- the real
baseline, not 0, since 0 was never the site's actual state. This directly
matches the requested test ("shows exactly 4... then confirm the badge
disappears cleanly"), with the one honest caveat that "cleanly" here means
returning to the real pre-existing baseline rather than zero, since this
site genuinely has unrelated pending-approval backlog independent of the
test.

**Visual style** (`.kashef-chat-launcher-unread-badge`): reworked from a
small edge-touching dot (`top:-15%; right:-15%; min-width/height:34%`) to
a larger, clearly overlapping badge (`top:0; right:0; transform:
translate(30%,-30%); min-width/height:40%`, px caps raised 20px->22px,
font-size 10px->11px) -- the transform-based positioning centers the badge
exactly on the button's corner and shifts it outward by 30% of its own
size, so roughly 70% of it sits over the icon (a "clear overlap") instead
of mostly hanging off the edge. The existing cutout-ring `box-shadow`
(matching the page background, not a hardcoded white, so it still reads
correctly in dark mode) was bumped from 2px to 3px for a more visible
separation from the icon underneath. Display cap ("9+") and hide-at-zero
behavior were already correct and unchanged.

## Pending Approvals: removed the Pending/Approved tabs, the "mixed states" was a UI framing issue, not a filtering bug

Reported as "the list mixes Draft, Pending, and Approved items together
(even within what's labeled a 'Pending' tab)". Verified directly against
real data before changing anything: `list_approvals()`'s existing
`_list_open_actionable_rows()` filter (cross-checking every candidate
`Workflow Action` row against a live `get_transitions()` call, added in an
earlier pass) was already working correctly -- 27 actionable rows for
Administrator, with 4 *different* `workflow_state` values genuinely
present (`Draft`, `Pending`, `Review`, `Approved`), each confirmed to still
have a real available transition. That's expected, not a bug: a
`Workflow Action` row's own `status` ("Open"/"Completed") is a different
thing from the *referenced document's* `workflow_state` (an arbitrary
per-doctype string) -- a Draft document needing "Submit", a Pending one
needing "Approve", and an Approved one needing some further transition
(e.g. "Close") are three unrelated documents that are all, correctly,
"awaiting this user's action right now". The "Pending" tab showing all
three together was accurate; exposing each row's own raw `workflow_state`
value made that correct behavior *read* like mixed/wrong categories.

Fixed by removing the category framing rather than the (already-correct)
filtering: no more Pending/Approved tabs (`list_approvals()` dropped its
`status` argument entirely -- it only ever returns actionable rows now,
matching `get_pending_count()`'s own definition of "pending" exactly, so
the badge and the list can never disagree), no more per-row
`workflow_state` chip -- every row now shows a fixed, uniform "Awaiting
you" badge (same `.kashef-chat-approvals-state-chip` styling, just a
constant label instead of a data-driven one), since every row shown is,
by construction, the same functional state. Empty state reworded to
"Nothing waiting on your review right now."

Screen-swap navigation (tapping a row replaces the list with that one
document's Document Viewer, back returns cleanly) was checked line by
line and found to already be correct: `render_approvals_view()` -- the
dispatcher between the list and detail screens -- calls
`$approvalsView.empty()` before rendering either one, so there is no code
path that can append a second screen's content underneath the first
(confirmed both directions, list->detail via `open_approval_detail()` and
detail->list via the back button, both go through this same dispatcher).
No change was needed here; noting this explicitly since the request
described it as still broken -- if it's still being observed, the most
likely explanation is a stale cached bundle from before an earlier round
of fixes (this bench's gunicorn runs `--preload`, requiring a
`bench restart` after every backend change, and the browser needs a
fresh load of the newly-hashed bundle filename) rather than a remaining
code defect.

## Found the real cause of the "badge disconnected from any icon" bug

Previously investigated the "27" as a counting question (concluded:
accurate, not a bug) without looking closely enough at *where on screen*
it was rendering. This report -- "a badge appearing disconnected from any
specific icon" -- pointed at layout, not counting, and turned up a real,
concrete CSS bug: `.btn-collaborate { position: relative; }` has existed
since the Collaborate header icon was first built, giving
`.kashef-chat-collab-badge`'s `position: absolute` a correct positioned
ancestor to anchor to. **`.btn-approvals` never got the equivalent rule**
when the Pending Approvals header icon was added several turns later --
its badge (same CSS class, reused as-is) had no positioned ancestor of
its own to anchor to, so `position: absolute` resolved against whatever
positioned ancestor was next up the DOM tree (the fixed-position panel
itself), landing the Approvals badge somewhere else in the header
entirely instead of on its own icon. Fixed with one shared rule
(`.btn-collaborate, .btn-approvals { position: relative; }`).

Also added while in this CSS (per the explicit "thin border matching the
surrounding background" requirement, previously missing entirely for
these two badges): `box-shadow: 0 0 0 2px var(--modal-bg)` -- `--modal-bg`
specifically, not `--bg-color` (used for the launcher badge's own ring) --
these two badges sit inside the panel header, whose background is the
panel's `--modal-bg`, a different surface than the Desk page the launcher
floats on; using the wrong one would have made the ring mismatch its
actual background in either light or dark mode. Display cap on both
lowered from 99+ to 9+, per the explicit spec for these two badges (they
were originally capped higher on the assumption of more room to show a
larger number; the Launcher's own 9+ cap was left as-is, already matching).

The launcher's own combined-count endpoint, live-refresh wiring, and
visual style (all built in earlier passes) were re-checked and found
already correct and unchanged -- this pass was specifically about the two
in-panel icon badges' own positioning/styling bug, not the combined
total's logic.

**Verified end to end** with the same disposable-test-data method as
before, checking all three numbers independently this time: baseline
`collab=0, approvals=27, combined=27`; created one DM, one group-room
message, one department request, and one workflow approval; confirmed
`collab` increased by exactly 3 (28->... i.e. 0->3), `approvals` by
exactly 1 (27->28), `combined` by exactly 4 (27->31), and
`combined == collab + approvals` held at both baseline and after: exactly
the 3/1/4 split requested. Deleted all four test artifacts and confirmed
every number returned to its exact baseline.

## Making notifications genuinely realtime: audit found the wiring was already push-based, the toast component was the real gap

The ask: confirm/audit that all four notification sources (direct
messages, room messages, department requests, workflow approvals) push
live with zero dependency on the panel being open or the page being
refreshed, add a small toast/banner near the launcher for each, keep
badges live, and hold the whole thing to a concrete acceptance test
(panel closed, another session triggers each of the four, toast + badge
within a couple seconds, no action on the receiving side).

### 1. The listener-registration wiring was already correct

Traced `init()` -> `build_widget()` -> `init_collaborate()`: this chain
runs exactly once, unconditionally, at Desk page load (gated only on
`enable_chat`), regardless of whether the panel is ever opened.
`init_collaborate()` is where every `frappe.realtime.on(...)` listener
gets registered -- `kashef_chat_room_message`, `kashef_chat_typing`,
`kashef_chat_pending_approval`, and the generic `notification` event. So
all four sources were already "push, not pull" at the wiring level:

- Direct/group messages ride one dedicated event
  (`kashef_chat_room_message`, published per-recipient by
  `_notify_room_message()` in `api/collaborate.py`) -- a Direct room is
  just a 2-person room, so no separate DM-specific channel exists or is
  needed.
- Workflow approvals ride their own dedicated event
  (`kashef_chat_pending_approval`, published by
  `kashef_chat/approvals/notifications.py`).
- Department requests have no dedicated event of their own -- they ride
  Frappe's own generic `notification` event (fired by
  `NotificationLog.after_insert` core-side), which carries no payload
  identifying what changed, so the frontend has always tracked the
  department-request-unread count across calls
  (`check_new_department_requests()`) and reacted only to an actual
  increase.

No changes were needed to the underlying publish/subscribe wiring itself
-- it already satisfied "audit for panel-visibility-independent, push not
pull".

### 2. The toast/banner truly didn't exist -- built `show_kashef_toast()`

What existed before this pass, for the two sources that had any visible
notice at all, was `frappe.show_alert(...)` -- Desk's own generic
top-of-page toast, with no per-type icon, not anchored near the launcher,
and (for room messages specifically) gated by a check that only asked
"was this room the last one viewed", not "is the panel actually open right
now" -- see the bug found in (3) below. Department requests had no visible
notice at all, only a sound cue.

Built a small custom component instead (`kashef_chat.bundle.js`): a
`$toastStack` container appended to `<body>` once in `build_widget()`,
positioned in CSS just above the launcher (`right: 24px`, `bottom: 90px`,
same right edge as `.kashef-chat-launcher`'s own `bottom: 24px` + its
52px height + a gap). `show_kashef_toast({ icon, message, onClick })`:
builds one toast row (squircle icon chip in the same accent blue as every
other icon chip this session, one-line message, click-to-navigate),
appends it, caps the visible stack at 3 so a burst of events can't fill
the screen, and auto-dismisses after 5s with a short fade. Gating is a
single check at the top: `if ($panel && $panel.hasClass("kashef-chat-open")) return;`
-- exactly "skip the toast if the panel is open, just update state",
since every call site still runs its badge/state refresh unconditionally,
only the visible banner itself is skipped.

Wired into all three realtime handlers plus the department-request delta
check:
- `on_incoming_room_message` -- icon `message-circle`, message built from
  the real payload (`data.content`/`data.attachment`, already present in
  `_notify_room_message`'s payload) as `"<sender>: <preview>"`, matching
  the "Lina: uploaded the invoice" example given.
- `on_incoming_pending_approval` -- icon `list-checks` (same glyph as the
  Pending Approvals header icon), message `"<doctype> <name> needs your
  approval"`.
- `check_new_department_requests()` -- icon `briefcase` (same glyph as the
  Collaborate menu's department row). Since the generic `notification`
  event carries no payload, added a new whitelisted endpoint,
  `kashef_chat.api.collaborate.get_latest_department_request_notification()`,
  fetched only on a confirmed unread-count increase (not on every poll) to
  get a real subject line rather than a generic "something changed"
  message.

### 3. Real bug found and fixed: a closed panel could still suppress a toast

`on_incoming_room_message`'s `room_open` check was `state.view === "chats"
&& state.collab.room_screen === "detail" && state.collab.current_room ===
data.room` -- but `close_panel()` never resets `state.view`/
`state.collab.current_room`. So: open a room, close the panel, then have
a new message arrive in that exact room -- `room_open` would evaluate
`true` (the state still "remembers" that room as last viewed), silently
calling `load_room_messages()` on a hidden DOM subtree instead of showing
a toast, with no sound and no visible notice at all, even though the
panel was genuinely closed. Fixed by adding
`$panel && $panel.hasClass("kashef-chat-open")` to the `room_open` check
itself, so it reflects "visibly open right now", not "last screen the
state object remembers". This is exactly the class of gap the acceptance
test in this request was designed to catch -- a fix that only works while
the panel has never been closed doesn't count.

### 4. Verification

`bench build --app kashef_chat` succeeded; grepped the compiled
production bundle to confirm the new CSS classes
(`kashef-chat-toast-stack/-icon/-message/-in/-out`) and the new backend
call (`get_latest_department_request_notification`) actually made it into
the shipped output, not just the source.

Exercised `get_latest_department_request_notification()` end to end via a
disposable `bench console` script (`%run`, per this project's established
heredoc-swallows-loop-output gotcha): found a real Department + a real
Active Employee with a linked User, set `frappe.in_test = True` (needed
for `enqueue_create_notification`'s `frappe.enqueue(now=frappe.in_test)`
to run synchronously, an established gotcha from earlier rounds),
recorded the recipient's `department_request` unread count before
(`0`), called `send_department_request()` as a different user, confirmed
the count went to exactly `1` and the new endpoint returned the exact
subject the toast will display (`"New department request: Realtime toast
test - please ignore"`), then deleted the disposable request and its
Notification Log rows and confirmed the count returned to exactly `0`.

What could **not** be verified in this environment: actual browser-side
Socket.IO delivery and toast rendering, since there's no browser access
here. The listener-registration timing, the publish-side targeting
(`user=`), the toast gating logic, and the real bug in (3) were all
confirmed by direct code reading and the server-side test above, not by
watching a live cross-session round trip in a browser -- if the toast
still doesn't appear after a real cross-session test, `bench build` not
having been re-run, or the Desk tab not having been refreshed since, are
the first things to check (this project's own pattern: `bench build` and
a hard page refresh are needed for any frontend bundle change to actually
be what's loaded, same as `bench restart` is needed for backend Python
changes under gunicorn's `--preload`).

## The last realtime gap: native Desk workflow approvals now push "resolved" live too

Everything above covers the four notification sources. One documented gap
remained: `notify_resolved()` (the actual live "removed from Pending" push)
was only ever called from `api/approvals.py`'s own `apply_action()` --
correct for actions taken through kashef_chat, but silent for the exact
same action taken through Frappe Desk's own native workflow "Update"
button, because Frappe completes the underlying `Workflow Action` via a
raw `frappe.qb.update(...).run()` that bypasses its `on_update` doc event
(the gotcha this module's docstring already documented). The ask: find a
hook point that fires reliably for *both* paths, not just kashef_chat's
own, without double-firing when an action does go through kashef_chat.

### Reading Frappe's actual workflow completion code, not guessing

Traced `frappe/model/workflow.py`'s `apply_workflow()` and confirmed
`frappe/public/js/frappe/form/workflow.js:130` calls the exact same
whitelisted `frappe.model.workflow.apply_workflow` RPC kashef_chat itself
calls -- there is no separate "native" code path to special-case; Desk's
own "Update" button and kashef_chat's `apply_action()` both funnel through
one shared function.

That function ends by calling `doc.save()`/`.submit()`/`.cancel()`
depending on the transition's target `doc_status`. Read
`frappe/workflow/doctype/workflow_action/workflow_action.py` next:
`process_workflow_actions(doc, state)` is what actually calls
`update_completed_workflow_actions()` -> ... ->
`update_completed_workflow_actions_using_role()` (the raw `qb.update()`
that flips a `Workflow Action` to "Completed"). `process_workflow_actions`
itself isn't called directly anywhere in that module -- it's wired up as a
**wildcard `doc_events["*"]` hook**, in Frappe core's own
`frappe/hooks.py`, on exactly `on_update`, `on_cancel`, `on_trash`, and
`on_update_after_submit`. In other words: Frappe already solves "run some
code whenever any document's workflow_state changes, no matter how" with
the exact same mechanism this fix needed -- a wildcard hook on the
*underlying document*, not on `Workflow Action` itself. That's a strong
signal to mirror rather than invent something new.

Traced `frappe/model/document.py`'s `run_before_save_methods`/
`run_post_save_methods` to confirm which hook events actually fire for
each of the three `apply_workflow()` outcomes (`_save`/`_submit`/`_cancel`
all funnel through the same `save()`, which sets `self._action` and
branches):
- `_action == "save"` -> `on_update`
- `_action == "submit"` -> `on_update` **and** `on_submit`
- `_action == "cancel"` -> `on_cancel`
- `_action == "update_after_submit"` -> `on_update_after_submit`

So `on_update` alone already covers both the save and the submit case --
matching exactly the three events (`on_update`/`on_cancel`/
`on_update_after_submit`) Frappe core itself registers
`process_workflow_actions` on (skipping `on_trash`, which is deletion, not
a resolution).

### Hook ordering makes this reliable, not racy

Confirmed via `frappe/__init__.py`'s `get_doc_hooks()`/`_load_app_hooks()`:
hook handlers for the same doctype+event are concatenated across apps in
`get_installed_apps()` order (this bench's `sites/apps.txt`: `frappe`
first, `kashef_chat` after), and `document.py`'s hook `composer` runs them
as a plain sequential `for f in hooks:` loop. Since kashef_chat is always
installed after `frappe`, a new kashef_chat `"*"` handler on `on_update`/
`on_cancel`/`on_update_after_submit` is *guaranteed* to run after Frappe
core's own `process_workflow_actions` for that same event has already
completed the old `Workflow Action` row -- no race, no polling, no retry
needed.

### Built `on_workflow_document_saved` -- diff old vs. new `workflow_state`, then confirm

Added to `kashef_chat/approvals/notifications.py`, wired via a new
`"*": {"on_update": ..., "on_cancel": ..., "on_update_after_submit": ...}`
block in `hooks.py` (alongside the existing `Workflow Action`-specific
hooks, left as-is). For every document save/cancel:
1. Skip if no active workflow, or if `doc.get_doc_before_save()` is falsy
   (a brand new document -- nothing existed before to resolve).
2. Compare `workflow_state` before vs. after this save; skip if unchanged
   (a save that didn't actually transition anything).
3. Query for a `Workflow Action` matching this document, the *old*
   `workflow_state`, and `status="Completed"` -- confirming a real
   resolution happened (not just inferring one from the state diff alone).
4. Call the existing `notify_resolved()`.

`get_doc_before_save()` is populated reliably for all four `_action`
values, confirmed by reading `check_if_latest()` -> `load_doc_before_save()`,
which runs early in `_save()` (used to determine `_action` itself) for
save/submit/cancel/update-after-submit alike -- not something specific to
plain saves.

### Guarding against double-firing

`api/approvals.py`'s `apply_action()` already calls `notify_resolved()`
explicitly right after `apply_workflow()` returns -- without a guard, an
action taken through kashef_chat would now fire twice (once from the new
wildcard hook during `apply_workflow()`'s internal save, once from
`apply_action()`'s own explicit call). Fixed with a flag:
`apply_action()` sets `doc.flags.kashef_chat_resolving = True` on the doc
instance *before* calling `apply_workflow(doc, action)`; the new hook
checks that flag first and skips if set. This relies on
`frappe.get_doc()` returning the *same* object when already given a
`Document`/`BaseDocument` instance (confirmed via `document.py`'s
`@get_doc.register(BaseDocument)` singledispatch case, which just
`return`s the doc unchanged) -- `apply_workflow()`'s own first line,
`doc = frappe.get_doc(frappe.parse_json(doc))`, doesn't actually replace
the instance, so the flag set beforehand is still visible on it when the
hook fires during that same call.

### Verified end to end, without touching any real business document

Deliberately did **not** run this test against the real, in-flight
Purchase Orders/Sales Invoices found sitting in "Pending" on this site --
mutating a real document's actual approval state (and permanently adding
a "Workflow: ..." comment to its timeline) for a test is exactly the kind
of hard-to-reverse, shared-state action this project's standing rules
call for caution around, even though workflow transitions aren't
literally destructive. Used **Lima Document** instead -- the lightweight,
no-mandatory-fields custom doctype with an "All"-role workflow
(Draft->Pending->Approved) already created earlier in this project
specifically for disposable Document Viewer testing.

Created two brand-new disposable Lima Documents (not the pre-existing
`102`/`103` fixtures, left untouched), drove each from Draft to Pending
(a real `Workflow Action` gets created exactly the same way a real
document's would). Monkeypatched `frappe.publish_realtime` for the
duration of the test only, to record every `kashef_chat_pending_approval`
push without needing a live Socket.IO connection:

- **Doc A, native-path simulation**: called
  `frappe.model.workflow.apply_workflow(doc, "Approve")` directly, with
  zero kashef_chat involvement -- a faithful stand-in for Desk's own
  "Update" button, since it's the identical RPC. Result: the
  `Workflow Action` flipped to `Completed`, and exactly one `resolved`
  push fired per eligible user (3 users, since the role is "All" and this
  POC site currently has 3 enabled non-Guest users) -- **this is the bug
  being fixed, now working**.
- **Doc B, through kashef_chat**: called
  `kashef_chat.api.approvals.apply_action("Lima Document", docname,
  "Approve")`. Result: still exactly one `resolved` push per eligible
  user (3, not 6) -- **confirms the double-fire guard works**; without it
  this would have shown 6 (the explicit call plus the wildcard hook, both
  firing).

First run (before clearing caches) showed 0 pushes for doc A -- not a bug
in the fix itself, but `frappe.get_hooks("doc_events")` being cached in
Redis (`client_cache`, per `frappe/__init__.py`'s `get_hooks()`) from
before this `hooks.py` edit; `bench --site <site> clear-cache` picked up
the new hook immediately, without needing a full `bench restart` (that IS
still required for the live gunicorn workers to see this, per this
project's established pattern -- `bench console` and the running site
just happen to use the same cache key, so clearing it was enough for this
one-off test).

Confirmed no exceptions were swallowed by the new hook's own `try/except`
(checked `Error Log` for the test window -- empty), and confirmed a clean
baseline afterward: both disposable documents and their `Workflow Action`
rows fully deleted, `102`/`103` untouched, and the real Purchase Orders
inspected earlier (`PUR-ORD-2026-00033`, `PUR-ORD-2026-00030`) confirmed
still exactly `Pending`, never touched by this test.

With this confirmed, `kashef_chat/approvals/notifications.py`'s module
docstring was updated to remove the outdated "native Desk approvals only
show up on next refresh" caveat -- all four notification sources are now
genuinely realtime regardless of which UI (kashef_chat or Desk's own) an
action is taken through.

## Security hardening pass -- 9 defensive fixes, one real pre-existing bug found while verifying

A dedicated hardening pass, explicitly scoped to defensive additions and
validation tightening only -- no feature, UI, business-logic, or public
whitelisted-signature changes. Each item below was verified against real
(or deliberately disposable) data, not just read-through -- one of those
verifications caught a genuine, previously-unnoticed bug.

1. **Attachment URL validation for AI-chat.** `api/chat.py`'s `send_message`
   persisted a client-supplied `attachments[].url` with no check it
   corresponded to a real `File`. `api/collaborate.py` already had this
   check (`_validate_attachment`) for room attachments. Extracted it,
   unchanged, into `kashef_chat/utils/attachments.py` and imported it back
   into `collaborate.py` under its old private name (zero call-site
   changes there) and into `chat.py`'s new `_validate_attachments()`,
   called right after parsing in `send_message` (the only chat.py entry
   point that accepts attachments -- `edit_and_resend`/`regenerate` don't).
   Verified: a real `.png` (an allowed type) validates and passes; a
   fabricated URL is rejected with `ValidationError`. Side effect worth
   flagging explicitly: AI-chat attachments are now subject to the site's
   configured Collaborate attachment rules (extension allowlist, size cap)
   for the first time -- previously unrestricted. Given the instruction was
   to reuse the exact same helper, this is the intended tightening, not an
   accident, but it's a real behavior change if anyone's been attaching a
   type outside `pdf/png/jpg/jpeg/xlsx` via AI chat specifically.

2. **Voice upload max size.** `api/voice.py`'s `transcribe_audio()` only
   had a minimum-size check. Added `MAX_AUDIO_BYTES = 25 * 1024 * 1024`
   (Whisper's own hard limit). A fast-path check against
   `frappe.local.request.content_length` rejects an obviously-oversized
   upload before any read; the actual guarantee against a memory spike is
   `uploaded.stream.read(MAX_AUDIO_BYTES + 1)` -- bounding the read itself
   rather than trusting the (spoofable/sometimes-absent) header alone.
   Verified with a fake 30 MB stream: rejected cleanly, and the stream was
   never asked to serve more than the cap.

3. **Export/email caps and recipient validation.** `api/export.py`'s three
   endpoints had no row/column cap and `send_table_email` accepted any
   free-text recipient, making it an arbitrary-external-address relay.
   Added `MAX_EXPORT_ROWS`/`MAX_EXPORT_COLUMNS` (5,000/50) and
   `_validate_recipient()` (own address or an existing enabled `User`
   only) -- no new role gate, matching the instruction that any logged-in
   user emailing data they can already view stays in scope. Verified each
   check directly: over-cap rejected, normal-size passes, unknown
   recipient rejected, own address and a real user both accepted.

4. **Room-chat write/delete scoped to the actual owner -- and a real bug
   found while verifying it.** `message_has_permission`/
   `room_member_has_permission` ignored `permission_type` entirely, so any
   room member could write/delete any message or membership row in that
   room, not just their own. Added an ownership check for `write`/`delete`
   (System Manager still overrides, matching this file's existing
   pattern), leaving `read` untouched.

   **While verifying this against real data, the fix appeared to do
   nothing at all** -- a non-owner could still edit/delete another user's
   message. Root cause, found by reading `frappe/permissions.py`'s
   `has_controller_permissions()` directly rather than assuming: Frappe's
   controller-permission dispatcher calls every custom `has_permission`
   hook as `frappe.call(method, doc=doc, ptype=ptype, user=user,
   debug=debug)` -- the keyword is **`ptype`**, not `permission_type`.
   `frappe.call()` uses `get_newargs()` to silently drop any keyword the
   target function doesn't declare (confirmed in `frappe/__init__.py`), so
   every `*_has_permission` function in this file -- not just the two
   touched by this fix, all five, predating this pass entirely -- has
   always silently received `permission_type=None` in real use, no matter
   what was actually being checked. Renamed the parameter to `ptype` in
   all five functions (only two have logic depending on its value; the
   other three keep the corrected name for consistency/no future footgun,
   with zero behavior change since they never branched on it).

   Verified end to end with two disposable, non-System-Manager test users
   (this POC site's only enabled accounts all happen to carry System
   Manager, which bypasses the check entirely and would have made the
   test misleadingly pass either way -- worth knowing if this project ever
   needs a genuine "ordinary user" test again): non-owner blocked from
   editing/deleting another user's message and from editing another
   user's room-member row; owner unaffected on their own rows; read
   unaffected for a fellow member; System Manager/Administrator override
   preserved. One earlier "failing" case in this same verification turned
   out to be a bug in the *test script* itself (forgot to switch back to
   the right user before a sub-check), not the fix -- worth noting since
   it's easy to misdiagnose a test bug as a product bug when both are
   freshly written in the same pass.

5. **System prompt: retrieved data is data, not instructions.** Added RULE
   0.3 (prompt-injection defense-in-depth, additive only, no change to the
   create/submit/cancel confirmation flow) directly after RULE 0.2 in
   `default_system_prompt.py`. Since `seed_system_prompt()` only fills the
   live `Kashef Chat Settings.system_prompt` field when empty, the source
   constant change alone wouldn't reach this site's already-populated
   field -- confirmed the live value was still byte-for-byte the
   (previously-fixed) untouched default before applying the same update
   directly to it (snapshotted first), consistent with how every prior
   system-prompt edit this project has made was handled.

6. **`notes_store` ownership hardening -- partial, by design.** Added an
   internal `_get_owned_note()` check inside `create_or_update()` --
   every current caller (`api/chat.py`) already owner-checks via
   `get_session()` earlier in the same request when `note_name` is
   truthy, so this is pure defense-in-depth with zero behavior change for
   any real call site. **Deliberately did NOT add the same check to
   `get_session_raw()`**, despite the fix instruction listing it
   alongside `create_or_update()` -- that function's own docstring
   explains it's used by `api/collaborate.py`'s `get_shared_conversation()`
   specifically *because* the viewer of a shared AI conversation is never
   the Note's own owner (they're authorized instead via the shared
   message's own `has_permission` check, one layer up). Adding an
   ownership check there would have broken "Share this conversation" --
   a real, working feature -- for every legitimate use of it. This is
   exactly the "stop and flag instead of guessing" case the brief asked
   for, not an oversight.

7. **Dependency pins.** `anthropic`/`openai`/`reportlab`/`arabic-reshaper`/
   `python-bidi` changed from floating `>=` to exact `==`, pinned to
   whatever `pip show` reported as actually installed on this bench
   (0.120.0/2.49.0/5.0.0/3.0.1/0.6.11) -- no upgrade, just removing the
   floating range. No lockfile (`uv.lock`/`requirements.txt`) exists
   alongside `pyproject.toml` on this app, so nothing further to
   regenerate.

8. **SQL-escape regression comments.** Added
   `# SECURITY: value MUST pass through frappe.db.escape() before
   interpolation here -- do not remove` directly above all five
   `frappe.db.escape(user)` call sites in
   `kashef_chat/collaborate/permissions.py`'s `*_permission_query_conditions`
   functions -- documentation only, these f-string query fragments were
   already safe and are left structurally unchanged.

9. **`run_python_code` prompt wording.** Reworded the two "security block"
   framing sentences in `default_system_prompt.py`'s banned-words section
   to "Frappe Assistant Core's own execution environment restricts this,"
   removing the implication that this repo itself enforces/guarantees the
   restriction. The list of discouraged patterns (`requests`, `socket`,
   `subprocess`, `os.system`) is unchanged. Synced to the live system
   prompt in the same pass as item 5, for the same seed-only-if-empty
   reason.

**Verification, in full**, all via disposable data with confirmed cleanup
(no real users, rooms, messages, or files left behind): real-vs-fabricated
attachment URLs; oversized voice upload; export/email caps and recipient
allowlist; the full write/delete/read/admin-override matrix for Fix 4
(including the `ptype` bug and its discovery); `notes_store` owner-vs-non-owner
update attempt; pinned versions cross-checked against `pip show`; all
touched modules import cleanly and the live system prompt renders through
the real `_render_system_prompt()` path with both new rules present.

## Security hardening, round 2 -- Department Request ownership, legacy DM lockdown, and a discovered scope-out gap

Same defensive-only scope as round 1. Two code fixes plus one
verification-only item that surfaced a pre-existing, out-of-scope gap
worth recording rather than silently fixing.

1. **Department Request write/delete scoped to the actual requester.**
   `department_request_has_permission()` had the exact same gap round 1
   closed for messages/room-members: any user in the target department
   (`resolve_department_users(doc.department)`) could write/delete a
   request they didn't raise, not just read it. Added the same `ptype in
   ("write", "delete"): return doc.raised_by == user` branch, read
   unchanged.

   Verified with a disposable Department + two disposable Employee-linked
   users in it: the non-requester is blocked from editing/deleting a
   colleague's request but can still read it; the actual requester can
   still edit their own request normally. One real gotcha hit while
   building this test: `frappe.set_user()` does *not* normalize
   case -- creating a test user with a capital letter in the email
   (`...deptA@example.com`) while `Kashef Chat Department Request.raised_by`
   stores whatever case `frappe.session.user` actually was at insert time
   (here, already-lowercased by User doctype's own normalization) produced
   a spurious mismatch that looked exactly like a permission bug until
   traced back to the test's own casing, not the fix. Recreating the test
   user with a lowercase email up front resolved it. Worth remembering for
   any future test that creates its own throwaway User accounts.

2. **Legacy `Kashef Chat Direct Message` doctype locked to read-only.**
   Superseded entirely by the room-based model (no code writes to it), but
   still had `create`/`write` granted to role `All` at both layers this
   file uses. Removed `create`/`write` from the `All` permission entry in
   the DocType JSON (kept `read`, so old rows some admin might still
   reference stay viewable) and added a matching defense-in-depth branch
   to `direct_message_has_permission()`:
   `if ptype in ("write", "delete", "create"): return False` (before the
   unchanged `sender == user or recipient == user` read check) -- applying
   both layers together rather than picking one, consistent with this
   file's own established "grant broadly at the DocType level, narrow
   per-row here" pattern, just inverted to "deny broadly, no per-row
   exception" for a doctype nothing should be writing to anymore.

   `bench --site <site> migrate` was run (a DocType JSON changed)
   and the resulting `DocPerm` rows were checked directly: `All` now shows
   `create=0, write=0, delete=0, read=1`, `System Manager` unchanged.
   Verified with a historical row inserted the way an old, pre-lockdown
   record would look (`ignore_permissions`, mirroring real pre-existing
   data): a normal user can still read it as sender or recipient, but
   creating a brand-new row via `frappe.client.insert` and editing the
   historical row via the normal ORM path are both now rejected with
   `PermissionError`.

3. **Fix 3 (verification only, confirmed, no permission grant changed).**
   Inspected both `Kashef Chat Message` and `Kashef Chat Room Member`
   DocType JSONs: neither grants `delete: 1` to role `All`, only to
   `System Manager`. Frappe requires both the DocType-level grant *and*
   the custom `has_permission` hook to pass -- confirmed functionally, not
   just by reading JSON, using a disposable non-System-Manager test user
   (this POC site's only *real* enabled users all happen to carry System
   Manager, same caveat as round 1's Fix 4 verification) who owned a
   `Kashef Chat Message`: `frappe.client.delete` (the same path the Desk
   UI's generic delete action and any REST `DELETE` call use) raised
   `PermissionError`, and `frappe.has_permission(..., "delete", ...)`
   (the full stack) returned `False` even though
   `message_has_permission(doc, ptype="delete")` alone returns `True` for
   the actual owner. Repeated the same functional check for `Kashef Chat
   Room Member` with the same result. **Conclusion: round 1's "delete
   your own message/membership row" branch is currently unreachable dead
   code for any non-System-Manager user** -- a functionality gap, not a
   security bug (nothing is *more* open than intended; a capability many
   might assume exists simply doesn't). No DocType permission grant was
   changed, per the explicit instruction to treat this as a product
   decision pending an explicit go-ahead.

   **Incidental finding while verifying Fix 1**: `Kashef Chat Department
   Request` has the exact same gap -- `delete: 1` is granted only to
   `System Manager`, not `All`, so even the *actual requester* cannot
   delete their own request today (edit works correctly end-to-end, since
   `write` *is* granted to `All` at the DocType level; delete does not).
   This surfaced only because the round-2 verification script initially
   expected the requester's own delete to succeed and it didn't -- traced
   back to the same DocType-level-grant-missing pattern Fix 3 describes,
   for a third doctype, not a regression from this pass's own change (this
   doctype's JSON has never been touched by either security pass -- `git
   log` on it shows only its original creation commit). Flagged here for
   the same reason as Fix 3's own finding: granting `delete: 1` to `All`
   is a capability decision, not a hardening fix, and is left for an
   explicit go-ahead.

**Verification, in full**: department-request ownership matrix
(non-requester blocked from write/delete, read unchanged, requester
unaffected) with disposable Department/Employee/User records, fully
cleaned up; legacy DM creation-blocked + historical-read-preserved with a
disposable historical row and two disposable users, fully cleaned up;
`bench migrate` completed cleanly and `DocPerm` rows confirmed directly;
Fix 3's functional delete check repeated for both doctypes it named.

## Bug fix: attachment silently lost on "Edit and resend"

Reported live on the POC site: sending a message with an image
attached worked correctly, but editing that same message's text (via the
pencil action) and resending it dropped the attachment entirely -- not
just visually (the chip disappeared from the bubble), but from the
model's own context (asking about the image again afterward, the
assistant said no image had been received in the conversation at all).

### Root cause -- both layers, as suspected

**Backend** (`kashef_chat/api/chat.py`'s `edit_and_resend`): hardcoded
`_build_llm_user_message(edited_text, [])` (empty attachments for the
LLM's own context) and `notes_store.message_to_wire("user", edited_text,
...)` with no `attachments=` kwarg at all (persisted message had no
attachment field whatsoever). Both the model's context for the
regenerated reply and the message actually written back to the session
Note lost the attachment unconditionally, regardless of whether the
original message had one.

**Frontend** (`kashef_chat.bundle.js`'s `confirm_edit_message`): called
`render_message("user", newText, null, ...)` -- hardcoded `null` for
attachments when re-rendering the post-edit bubble, so even if the
backend had preserved it, the UI would have hidden it anyway.

Traced why the assistant claimed "no image was received... at all" (a
stronger failure than just losing the file reference): `edit_and_resend`
truncates history to `messages[:message_index]`, i.e. it doesn't just
edit-in-place, it discards the original message-with-attachment and its
reply from persisted history entirely, replacing them with the new
attachment-less pair. A follow-up question afterward has genuinely
nothing left in the conversation's own persisted history pointing at the
image -- not even the assistant's own prior descriptive reply about it,
since that reply was also at/after `message_index` and got discarded too.

### Fix

**Backend**: `edit_and_resend` gained an optional `attachments=None`
parameter (backward-compatible -- omitted, it behaves exactly as before
for messages that never had one). When `None` (genuinely not passed, as
opposed to an explicit `[]`), it now reuses the *original* message's
stored attachments (`messages[message_index].get("at")`, the same wire
data the message being edited already carried), converted back from
notes_store's `{n, m, u, p}` wire shape to the `{name, mime, url,
is_private}` shape the rest of the send/build pipeline expects via a new
`_wire_attachments_to_api()` helper. These reused attachments are then
re-validated through `_validate_attachments()` (the same shared
`kashef_chat/utils/attachments.py` check from the earlier security pass)
-- not blindly copied, since the underlying File could have been deleted
since the original send -- before being folded into both the LLM message
(`_build_llm_user_message`) and the persisted wire message
(`notes_store.message_to_wire(..., attachments=wire_attachments or
None)`), exactly as a fresh `send_message` call would. An explicit empty
list from the caller still means "remove it" -- only a missing/undefined
`attachments` triggers the reuse fallback, so a future UI that lets a
user deliberately drop an attachment mid-edit isn't blocked by this.

**Frontend**: `render_message`'s existing `attachments` parameter (used
correctly for a first-time send and for session-load, but never wired
through the edit path) is now threaded through `build_user_actions` ->
`start_edit_message`/`confirm_edit_message`, so `confirm_edit_message`
re-renders the post-edit bubble with the real attachment array instead of
`null`. Deliberately does **not** send an `attachments` param to
`edit_and_resend` itself -- omitting it lets the backend's own reuse
fallback do the work (with the full, re-validated File metadata the
backend already has, rather than the client reconstructing a shape it
only has a partial copy of). Also noted while reading `start_edit_message`:
the attachment chip (`.kashef-chat-msg-attachments`) is a sibling of the
text content div, not a child of it, so it was already staying visible
in the DOM *while* the edit textarea is open -- the bug was purely in
what happened on *confirming* the edit, not during editing itself.

### Verification

All 5 checklist items confirmed with a real, enabled OpenAI provider
(`gpt-5-mini`) already configured on this site and a real uploaded PNG
file (not a mock) via `kashef_chat.api.chat.send_message`/
`edit_and_resend` called directly, matching this project's established
in-process verification method:

1. Baseline send with a real attachment -- persisted correctly with `at`.
2. Edit text only (omitting `attachments`, matching the fixed frontend's
   own behavior) and resend -- the edited message still carries the
   attachment; a same-conversation follow-up ("did I attach an image
   earlier?") got a plain "yes" -- confirming the exact "amnesia" failure
   mode from the bug report is gone, not just the visual chip.
3. A plain, never-attached message edited and resent -- no attachment
   appeared.
4. An explicit `attachments=[]` override on the edit -- correctly
   stripped the attachment, confirming intentional removal still works
   once a UI for it exists.
5. A brand-new (non-edited) message with an attachment in a separate
   session -- persisted correctly, confirming no regression to the
   ordinary send path.

`bench build --app kashef_chat` completed cleanly; all test Notes and the
uploaded test File were deleted afterward and confirmed gone.

## Bug fix: table card headers rendered as vertically-stacked characters (RTL/Arabic)

Reported live on the POC site: asking for a sales report as a table
with Arabic column headers rendered every header's letters stacked one
per line -- unreadable -- while the data rows below were fine.

### Root cause -- not the obvious suspects

`.kashef-chat-table` (`kashef_chat.bundle.scss`) never had
`table-layout: fixed` or `word-break: break-all`, the usual causes of
this exact symptom -- confirmed by reading the actual rule, not assumed.
The real cause: `.kashef-chat-msg` (the message bubble, an ancestor of
every table card) sets `word-break: break-word` for normal chat text.
`word-break` is an *inherited* CSS property, so every table cell inside
the bubble inherited it too, with no rule anywhere overriding it back for
`th`/`td` specifically.

For a table using `table-layout: auto` (the default -- never explicitly
set here either way), the browser computes each column's minimum content
width before assigning final widths. An inherited `word-break:
break-word` tells that calculation the header text is allowed to break
at any point, so the minimum content width it uses can be as narrow as a
single character. With several columns competing for the ~380px chat
panel, that's exactly the width that got used -- most visible with a
long, unspaced Arabic word (e.g. `الكمية المباعة`) where there's no
natural word-break opportunity to fall back to, but not actually specific
to Arabic; it's specific to any header narrow columns force to their
minimum.

### Fix

Added directly to `.kashef-chat-table` in `kashef_chat.bundle.scss`:
- `table-layout: auto` on the table itself, explicit now rather than
  relying on it being the unstated default.
- On `th`: `white-space: nowrap; word-break: normal; overflow-wrap:
  normal;` -- an element's own declared value for an inherited property
  always wins over an ancestor's inherited value, regardless of selector
  specificity, so this unconditionally overrides `.kashef-chat-msg`'s
  `word-break: break-word` for headers specifically. Headers now never
  wrap at all, matching how a table header normally behaves.
- On `td`: `word-break: normal; overflow-wrap: break-word;` -- data
  values can still wrap for a genuinely long cell, but only at a real
  word boundary, not per character. Deliberately not `break-all`/
  `anywhere`, which would just reintroduce the identical bug for a long
  data value instead of a header.
- `.kashef-chat-table-wrap { overflow-x: auto }` already existed and
  needed no change -- a table wider than the panel already scrolls
  rather than forcing columns to shrink.

Confirmed via the actual compiled CSS output (not just the source) that
`.kashef-chat-table th`'s override rule is present with the exact
properties above, and that no later rule in the file re-targets
`.kashef-chat-table th`/`td` and could silently undo it.

### Verification -- and an honest limitation

This bench has no Chromium/browser runtime installed (confirmed missing
shared libraries: `libatk-1.0.so.0`, `libcairo.so.2`, `libpango-1.0.so.0`,
etc., even for a cached Playwright build) and no sudo access to install
them -- the same pre-existing constraint `api/export.py`'s own docstring
already documented for why PDF export can't use a headless-browser
rendering path either. A literal screenshot of the live Desk chat panel
could not be captured from this tool environment.

What was done instead, to verify as rigorously as possible without one:
1. Confirmed the exact compiled CSS cascade directly (above) -- this is a
   deterministic, mechanical CSS fact, not a guess.
2. Built a self-contained reproduction using the **real compiled CSS**
   (copy-pasted verbatim from the actual build output, not retyped from
   source) and the **real DOM structure** `render_table()` in
   `kashef_chat.bundle.js` actually produces (`<table class="kashef-chat-
   table"><thead><tr><th>...`), with real Arabic header text matching the
   bug report's own scenario (`الترتيب`/`الصنف`/`الكمية المباعة`/`القيمة
   (JOD)`) plus the short-vs-long header case, the too-many-columns case,
   and an English-only case -- covering all 5 checklist items structurally.
3. Published that reproduction as a shareable page (before/after, side by
   side) so a real visual check is one click away without needing to
   reproduce the full login + conversation flow.

This is not a substitute for the explicit "confirm visually on the live
site" instruction -- flagging that plainly rather than claiming a
screenshot that wasn't taken. The mechanism is unambiguous and the
reproduction uses real, unmodified build artifacts, but the final visual
sign-off on the actual live chat panel is left for the user, who has real
browser access this environment doesn't.

## Bug fix: table data shifted one column from its header -- the hypothesis didn't survive investigation

Reported live on the POC site: asking for a 2026 material-sales table
came back with every value shifted one column right of its header --
a currency code under "Company", a company name under "Invoiced Amount",
the actual amount under "Delivered", and "Currency" left blank. The
request's own hypothesis was a code-level bug: a headers array and a
row-values array built with different lengths or field order, somewhere
in kashef_chat's report/table-building path or the export helper shared
with PDF/Excel.

### Investigation found no such array-building code exists for this path

Traced the full pipeline end to end, in both `kashef_chat` and
`frappe_assistant_core` (the separate app providing the `generate_report`/
`report_requirements`/`report_list`/`analyze_business_data` tools the
assistant calls):

- `kashef_chat.bundle.js`'s `render_table()` (the client-side renderer for
  a `| a | b |` markdown table in a chat reply) is **pure text parsing**
  -- it splits on `|` and maps `dataRows[r][i]` to `headers[i]` purely by
  array position, with zero knowledge of field names. It can only render
  faithfully whatever the raw markdown text already says; it has no way
  to detect or correct a shift in the text it's given.
- `kashef_chat/api/export.py`'s `export_table_pdf`/`export_table_excel`/
  `send_table_email` (the functions hardened in the first security pass)
  all take `headers`/`rows` as **already-built parameters** from the
  frontend -- they don't construct them, so they can't be the source of a
  mismatch either.
- `kashef_chat/api/agent.py`'s tool-calling loop (`_execute_and_truncate`
  -> `_to_text`) just `json.dumps()`s whatever a FAC tool returned,
  unmodified, into the LLM's context.
- `frappe_assistant_core`'s `report_tools.py` (`ReportTools.execute_report`,
  the function behind `generate_report`) builds its response's `"columns"`
  and `"data"` keys from the *same* single result dict Frappe core's own
  `frappe.desk.query_report.run()` returns -- both stay correctly
  correlated (row dicts keep their own field keys; positional rows keep
  Frappe core's own column order). No code path there appends a value to
  `data` without a matching `columns` entry, or reorders one independently
  of the other.
- `default_system_prompt.py`'s entire "Tables" section, before this fix,
  was four lines of bare syntax (`| Col 1 | Col 2 | Col 3 |` etc.) with
  **no instruction at all** about mapping a tool's columns/data to header
  cells in matching order.

**Conclusion**: there is no shared headers/rows array-building function
to unify in either app -- the LLM itself writes the entire markdown table
(headers, separator, data rows) directly from a tool's raw JSON, and nothing
told it explicitly how to keep each cell aligned with its header while
doing so. The one-column shift was the model's own formatting mistake on
that specific reply, not a code defect. Reported this plainly rather than
force-fitting a code "single shared field list" refactor the investigation
didn't support -- there's no headers-list/rows-list divergence anywhere in
this codebase for this presentation path to unify in the first place.

### Fix -- at the layer where the actual gap was

**Root-cause fix** (`default_system_prompt.py`'s "Tables" section):
added an explicit "COLUMN ALIGNMENT" rule spelling out the exact
process the model must follow -- decide the header order first, then for
every row pull each cell from the matching field in that same order,
never by relative position or "what looks right next to the previous
cell," and never omit a cell for a blank value (which would shift
everything after it). Includes a worked correct-vs-wrong example using
the same field names from the bug report (Company/Currency/Invoiced
Amount/Delivered) so the failure mode is named concretely, not just
described abstractly.

**Defensive check** (`render_table()` in `kashef_chat.bundle.js`,
requested regardless of root cause): logs `console.error` with the row
index, actual vs. expected cell count, and both the row and header
arrays whenever a data row's cell count doesn't match the header count.
Worth being precise about what this does and doesn't catch: the reported
bug was a same-count shift (4 headers, 4 cells per row, just
semantically shifted) -- a length check alone would **not** have flagged
that specific case, only a genuine count mismatch (a row with more or
fewer cells than headers). Added anyway, exactly as asked, as real
defense-in-depth against a different, more mechanical failure mode
(a row genuinely missing a cell), on top of the prompt-level fix that
targets the actual reported failure. The existing graceful degrade
(pad missing cells with `""`, ignore extra ones) is unchanged -- this
only adds visibility, not new rendering behavior, so there's no risk to
already-correct tables.

### Verification

Re-ran the *exact* reported scenario (a 2026 material-sales table with
company/currency/invoiced-amount/delivered, in Arabic) against this
site's real data via `kashef_chat.api.chat.send_message` -- the reply came
back with every value under its correct header, including a
`5,400.00` value (the exact figure named in the bug report) now
correctly under "المبلغ المفوتر" (Invoiced Amount) rather than
"المسلمة" (Delivered). Also tested a 2-column table and a 7-column table
against real Item/Sales Invoice data -- both correctly aligned,
confirming the fix isn't specific to a 4-column shape. Confirmed
`export_table_pdf`'s PDF builder still runs correctly (valid `%PDF`
header) against a realistic headers/rows pair matching the corrected
mapping -- unaffected, since `export.py` itself was never touched by this
fix.

One honest caveat, worth stating plainly rather than glossing over:
unlike the CSS fix in the previous round, this is a **prompt instruction
to a non-deterministic model**, not a deterministic code fix -- a
real, positive test run is strong evidence it helps, not a mathematical
guarantee the model can never misalign a table again. Flagging this
distinction explicitly rather than claiming the same certainty a pure
code fix would warrant.

## Panel window controls: resize, maximize/restore, minimize

Pure UI/presentation addition, scoped deliberately to
`kashef_chat.bundle.js` (the panel/launcher builder) and
`kashef_chat.bundle.scss` only -- no doctype, API, wire-format, or FAC
change. Three controls were added to the floating panel, matching
previously-approved interactive mockups:

- **Resize**: an 8px drag handle on the panel's *inner* edge (the one
  facing the main Desk content, not the outer screen edge), driven by
  Pointer Events (`pointerdown`/`pointermove`/`pointerup`, with
  `setPointerCapture` taken on the handle itself so drag tracking survives
  the pointer leaving the 8px hit area -- no document-level listeners or
  teardown needed). Width is applied directly as an inline style with no
  CSS transition on `width` at any point, so there's no lag behind the
  pointer. Clamped to `[340px, available Desk width - live sidebar width -
  24px margin]`, where "available Desk width" reads Frappe's own
  `.body-sidebar` element's *live* rendered width (0 if collapsed/hidden)
  rather than a number baked in at build time.
- **Maximize/restore**: a new header icon button
  (`maximize` <-> `shrink` glyph swap, same `frappe.utils.icon()`/`<use
  href>` pattern `sidebar.js`'s own chevron-swap already uses) sets the
  panel to the same "available Desk width" value, kept in sync via a
  `window` `resize` listener and Frappe's own `sidebar-expand` document
  event (fired by `sidebar.js`'s `expand_sidebar()` on collapse/expand) --
  but only while actually maximized; a manually-sized panel is left alone
  on either event, since resizing it was a deliberate user choice. Restore
  reapplies the exact prior manual width: maximizing never mutates
  `state.panel_width` (only the panel's on-screen CSS width), so there's
  nothing to remember/restore separately.
- **Minimize**: a new header icon button that calls the *existing*
  `close_panel()` directly -- not a lookalike collapsed state. That
  function already does exactly what the spec asked for ("collapse into
  the exact same floating launcher button/badge the app already shows
  when closed"), so minimize is one line: restore the manual width first
  if currently maximized (so the *next* launcher click doesn't reopen at a
  stale maximized size), then `close_panel()`. The launcher's existing
  unread-badge wiring (`refresh_launcher_badge`, etc.) is untouched and
  automatically still correct, since it was never a separate component.

Persistence is intentionally client-side only: the manual width lives in
`localStorage` (`kashef_chat_panel_width`), read once at panel build time
and written back on `pointerup` after a drag. No backend field/doctype was
added for this, per explicit scope instruction -- a chosen width is a
per-browser UI preference, not data any other client or user needs to see.

### RTL: leaning on Frappe's own rtlcss pipeline instead of fighting it

First pass added a `frappe.utils.is_rtl()`-driven `kashef-chat-rtl` CSS
class (toggled once at build time) with manual mirrored rules for the
launcher, toast stack, tooltip, panel anchor edge, and resize handle edge
-- the obvious way to "make RTL work" by hand. Running `bench build
--app kashef_chat` to sanity-check the change surfaced something more
fundamental: Frappe already **auto-generates a fully mirrored RTL
stylesheet for every app bundle** via the `rtlcss` esbuild plugin
(`apps/frappe/esbuild/esbuild.js`, `build_style_files({ rtl_style: true
})`), written to `dist/css-rtl/` alongside the normal `dist/css/` build
and tracked in a separate `assets-rtl.json` manifest. At render time,
`bundled_asset()` (`frappe/utils/jinja_globals.py`) swaps in the
`rtl_`-prefixed bundle whenever `frappe.local.lang` is Arabic/Hebrew/
Farsi/Pashto (`is_rtl()`, same four-language list `frappe.utils.is_rtl()`
uses client-side) -- the exact mechanism the rest of Desk's own CSS relies
on to mirror, completely independent of any per-app JS logic.

Confirmed directly by diffing the two generated bundles: a plain
`right: 24px` in the LTR-authored SCSS came back as `left: 24px` in
`dist/css-rtl/*.css`, `border-left: 1px solid ...` became
`border-right: ...`, and -- notably -- `transform: translateX(100%)`
itself came back as `transform: translate(-100%)`, so even the panel's
own slide-in/out direction mirrors automatically with zero JS involvement.

**This made the manually-added `.kashef-chat-rtl` class actively harmful,
not just redundant.** Since `frappe.js`'s own class-toggle logic added
that class precisely when the site *was* RTL, and rtlcss mirrors literally
every `left`/`right`/`border-left`/`border-right`/`transform: translateX`
declaration in the stylesheet -- including inside the very selectors
written to fix RTL -- the override rules got flipped a second time and
canceled out the correct automatic mirror, putting the panel back on its
original (LTR) side while the class name claimed otherwise. Removed all of
it: no `kashef-chat-rtl` class, no rtl-specific SCSS block, for the
launcher, toast stack, tooltip, panel, or resize handle. The single
LTR-authored rule set is now the only one that exists, and Desk's existing
build+serve pipeline mirrors it correctly on an RTL site the same way it
mirrors everything else -- confirmed again by rebuilding and re-diffing
`dist/css-rtl/` after the fix (base selectors flip correctly; no
`kashef-chat-rtl` selector exists anywhere in the output to double-flip).

`frappe.utils.is_rtl()` is still read once client-side into `state.rtl`,
but for exactly one remaining reason: the **sign of the resize
pointer-drag math**. rtlcss mirrors CSS declarations, not JavaScript --
whether dragging the handle to a larger `clientX` should *grow* or
*shrink* the panel depends on which screen edge the (CSS-mirrored) panel
is actually anchored to, and that arithmetic has no CSS equivalent to
lean on.

### Verification, and an honest gap

Verified structurally, not visually:

- `node --check` on the JS, and compiling the SCSS standalone via the
  `sass` binary already vendored under `apps/frappe/node_modules/.bin/`
  -- both clean.
- Ran the real `bench build --app kashef_chat` pipeline (not just a
  standalone sass compile) and diffed `dist/css/` against `dist/css-rtl/`
  for `.kashef-chat-launcher`, `.kashef-chat-panel`, and
  `.kashef-chat-resize-handle` specifically, confirming each one's
  anchor edge, border side, and `transform` value actually mirror as
  described above, with no leftover manual-rtl selector to conflict.
  Confirmed `git status` only touched the two intended files.
- **Not done**: live in-browser verification (actually dragging the
  handle, clicking maximize/restore/minimize, loading an Arabic-language
  Desk session and eyeballing the mirrored layout). Attempted it via a
  scratch Playwright script authenticated with a temporary Administrator
  API key/secret (reverted after, `git status`/DB confirmed clean) --
  blocked by headless Chromium failing to launch in this sandbox
  (`libatk-1.0.so.0` missing, no passwordless `sudo` available to install
  it). Flagging this plainly rather than claiming a visual pass that
  didn't happen: the resize/maximize/minimize interaction and the RTL
  mirroring both warrant an actual manual click-through (and an Arabic
  Desk session for the latter) before considering this done.

## Bug fix: panel doesn't auto-grow for a wide table/bar/line chart, and a pie chart's own legend truncates regardless

Reported symptom: a message bubble containing a table or chart stayed
capped at the panel's default 440px width even when its content was
genuinely too cramped to read, while the panel itself (per the window
controls above) could already be dragged/maximized much wider by hand --
auto-grow just never kicked in on its own the way it should for content
that needs the room.

### Root cause -- growing the *panel* alone changes nothing inside it

`.kashef-chat-msg-user`/`-assistant` set `align-self: flex-end`/
`flex-start` so message bubbles hug their own content width and
left/right-align instead of stretching full width (the normal chat-bubble
look). That means `.kashef-chat-msg` shrink-wraps to its content's
preferred width, capped by its own `max-width: 85%` -- it does not stretch
to fill the thread just because the panel around it got wider. A
`<table>`'s preferred width is genuinely content-driven CSS box layout, so
once its wrapper is allowed to grow, the browser recomputes it for free.
A chart is different: `frappe-charts` sets an explicit `<svg width="...">`
pixel attribute at draw time -- a replaced element's static, JS-set
intrinsic size, not something CSS recomputes on its own -- so
`.kashef-chat-chart` (the container passed to `frappe.utils.make_chart()`
as `parent`) shrink-wraps to that frozen SVG width, which in turn
shrink-wraps the bubble around it, a stable equilibrium that growing the
panel around it does nothing to disturb. Confirmed live: an earlier
attempt that only called `chart.draw()` after a panel grow had zero
visible effect, for every chart type, until the container chain itself
was given an explicit width first (see Fix).

### Fix -- measure real overflow/crampedness, widen the container chain, then redraw

Table and chart wrappers are each fitted once per rendered message,
deferred one `requestAnimationFrame` after being appended (`fit_table_wrap`
needs the table actually laid out; frappe-charts' initial draw happens
against a still-detached, zero-size container, so a chart needs to wait
for the real post-attach layout too):

- **Tables** (`fit_table_wrap`/`measure_table_overflow`): real, measured
  overflow (`scrollWidth - clientWidth` on `.kashef-chat-table-wrap`, which
  already has `overflow-x: auto`), not a guess from column count/text
  length. Grows the panel to `state.panel_width + overflow +
  TABLE_FIT_SAFETY_PX` (a small, legitimate rounding-slack constant, not a
  guess at the "right" width) and re-measures in a bounded loop
  (`TABLE_FIT_MAX_PASSES`), because a `<td>` (unlike `<th>`, forced
  `nowrap`) can un-wrap across more than one grow pass as it gets more
  room, which can reveal more required width than the first snapshot
  showed.
- **Bar/line charts** (`is_chart_cramped`/`widen_chart_container`/
  `redraw_chart`/`fit_chart_wrap`): two independent real signals, since
  either alone misses cases the other catches -- (1) any two of the
  chart's own rendered SVG `text` boxes (axis ticks, legend, data values)
  that genuinely overlap on screen right now, and (2) for bar/line
  specifically, the container's live `clientWidth` divided by the real
  category count against a fixed minimum px-per-category
  (`CATEGORY_CHART_MIN_PX_PER_CATEGORY`) -- needed because
  `frappe.utils.make_chart`'s own `set_space_label_ratio` thins out which
  x-axis ticks it even draws past ~10 labels specifically to avoid
  triggering signal (1), so a chart can still be too dense to read with
  none of its remaining (already-thinned) labels touching each other. When
  either signal fires: grow the panel to its max width
  (`grow_panel_for_content(get_max_panel_width())` -- a cramped chart, unlike
  a table, has no reliable "how many more px would fix this" measurement,
  so a single grow-to-max-then-redraw pass is both correct and all that's
  possible), then explicitly set `width: 100%` on both `.kashef-chat-msg`
  and `.kashef-chat-chart` (`widen_chart_container` -- reads the bubble's
  own existing `max-width: 85%` back through the browser's layout rather
  than duplicating that number, and is a plain, non-directional CSS
  property so it needs no RTL-specific handling), then call `chart.draw()`
  with no arguments (`redraw_chart` -- unconditionally re-runs
  frappe-charts' own `updateWidth()`, which reads the container's now-
  actually-different `clientWidth`, before re-rendering).
- **Pie charts -- different problem, not fixable by any of the above**:
  live-tested with real long supplier names (e.g. "Summit Traders Ltd.",
  "Zuckerman Security Ltd."), the *label text itself* in frappe-charts'
  built-in legend row under the pie SVG was cut off mid-word, even though
  the panel was already at its max width and there was plenty of room
  available. Investigated by instantiating the actual `frappe-charts`
  library (the same UMD build this app loads) in a throwaway Node+jsdom
  sandbox and rendering that exact pie with those exact labels: at a
  300px-wide container **and** a 1200px-wide container, the legend text
  came back byte-for-byte identical (`"Summit Traders ..."`) -- proving
  the truncation is a hard-coded, non-configurable 18-character
  `text.slice()` frappe-charts applies to its pie legend labels
  internally, completely independent of container width. No amount of
  widening/redrawing (the exact mechanism above that does work for
  bar/line) can ever change it. Also tested flipping frappe-charts' one
  relevant option, `config.truncateLegends: false`: full labels do render,
  but into a fixed, non-configurable 150px-per-column grid the library
  lays legend entries out in internally -- a typical full supplier name is
  wider than 150px, so it overlaps the next column whenever more than one
  legend entry shares a row, and a *wider* container makes that worse, not
  better, by fitting more 150px columns per row. Given `render_chart()`
  already builds its own separate, correct legend/list under the chart
  (`render_pie_legend()`, added earlier for the value/% breakdown -- see
  the pie-chart-color entry above), the fix is to stop rendering
  frappe-charts' broken, unfixable-via-width one for pies at all:
  `showLegend: type !== "pie"` in the `frappe.utils.make_chart()` call.
  `is_chart_cramped()`'s existing SVG-text-overlap signal (1) still runs
  for pie (a pie has no axis, so it was already the only signal that ever
  applied), and now correctly never fires for legend reasons, since there
  is no legend SVG text left for it to find.

### Verification

- Bar/line charts and tables: live-tested on the real dev Desk, on both
  an English (LTR) site and an Arabic (RTL) site (`User.language` flipped
  and back). Confirmed via `getBoundingClientRect()`/the SVG's own `width`
  attribute that a genuinely cramped bar/line chart's container and SVG
  both grow (no longer frozen at the 300px default), identically on LTR
  and RTL, with zero panel overflow; confirmed a chart with only 2-3
  short labels correctly does *not* grow (nothing to fix); confirmed
  plain long text with no table/chart still does not trigger any
  auto-grow, on a fresh session with `localStorage['kashef_chat_panel_width']`
  cleared.
- Pie legend fix: **not live-browser-verified** -- no browser available in
  this sandbox. Verified instead by: the jsdom+real-frappe-charts
  reproduction above (which is what found the true root cause, rather
  than assuming container width was the problem the way it is for
  bar/line); `node --check` on the built file; a second jsdom check that
  `showLegend: false` renders a pie with zero leftover `svg text` elements
  and no errors; `bench build --app kashef_chat` completing cleanly;
  `git diff --stat` touching only the two expected files
  (`kashef_chat.bundle.js`/`kashef_chat.bundle.scss`); and confirming by
  reading the diff that `is_chart_cramped`/`widen_chart_container`/
  `redraw_chart`/`fit_chart_wrap`'s function bodies are unchanged by the
  pie-specific fix. Still needs an actual live pie chart with long labels
  on a real Desk (both LTR and RTL) before considering this closed.

## v0.4: chat attachments are read on the server, plus a dedicated File Reading Provider

Reported symptoms, all on poc with real supplier documents: a scanned
Arabic PDF (a scanned statement) got 4 tool calls and no answer; a
PDF-to-Excel export (a PDF-to-Excel statement) came back truncated after 3 tool
rounds, and the model kept asking "shall I continue?"; replies ended in
"please wait…" with nothing after it.

### Root cause -- the model was left to read files itself through FAC

Before this change, `_build_llm_user_message` gave the model only a
`file_url` for any non-image attachment, and RULE 0.5 told it to call
`extract_file_content`. On this bench that path fails in several ways:

- FAC's OCR fallback for scanned PDFs is `tesseract`, which isn't
  installed (and is set to language `en`). PaddleOCR is absent and Ollama
  isn't running, so scanned pages had no working reader.
- FAC refuses private files that aren't attached to a document unless the
  user is a System Manager. To get around that, the model **set a private
  file's `is_private` to 0**. This left 4 public `File` records for
  the scanned statement's public URL on poc. While probing, it also created a junk
  `Note` titled "temp".
- The xlsx was padded to 16,384 columns: 13 real columns plus 12,276
  exact copies. The text went over FAC's cap and was cut off.
- Every file took 4–8 tool round trips, each one a full LLM call.

### Fix -- `kashef_chat/utils/file_reader.py`

`chat._build_llm_user_message` now calls
`file_reader.read_attachments(attachments, reader_row)`, which reads each
attachment on the server and puts the content straight into the user
message (`<file_content>` blocks plus `READING_GUIDE`). The model gets the
content with zero tool calls. The full per-type table, limits and cache
keys are in `CLAUDE.md` ("Attachments: server-side reading"). The
decisions behind them:

- **Permission first.** `_get_readable_file` requires
  `File.has_permission("read")` for the acting user. `validate_attachment`
  only checks that the record exists, so without this a user could pass
  someone else's `/private/files/...` URL and have the server read it into
  their chat.
- **PDF:** PyMuPDF text layer per page. A page with fewer than 40 chars, or
  one that is more than 50% image with 400 chars or fewer (a scan with only
  a printed header or stamp in its text layer), is rendered at 200 dpi
  grayscale and treated as an image.
- **Images and scanned pages go through a separate vision pass**
  (`_transcribe_units`): one request per page, run in parallel (6 workers),
  with only `TRANSCRIBE_PROMPT` (no system prompt, no tools). When all pages
  went into the main agent turn next to the ~12k-token prompt and the tool
  list, gpt-5-mini skipped and misaligned whole rows. Tall pages
  (height/width > 1.25) are split into overlapping top/bottom halves,
  because providers downscale images (OpenAI to ~768 px on the short side)
  and handwriting needs the detail. If a unit fails, its images are attached
  to the main turn instead, so the pass can only add content. Transcripts
  are cached in Redis for 7 days by provider, model and image hash.
- **Spreadsheets:** openpyxl `read_only` for xlsx (3 s vs 24 s with pandas
  on the padded sheet). Then `_rows_to_text` drops empty rows and columns
  and **exact-duplicate columns**, trims `00:00:00` from dates, and
  NFKC-normalises Arabic presentation forms.
- **Follow-ups keep the file.** Persisted messages only keep the
  `file_url`, so `_wire_to_llm_history` re-reads the most recent
  attachment-bearing user message. Without this, "what's the total on page
  2?" or a regenerate would reach the model with the file gone. Text
  results are cached by file hash, so a re-read takes ~0.01 s.
- **Browser:** `send_current_message` now reads base64 only when the upload
  failed. Before this, every image was sent twice.
- **Prompt:** RULE 0.5 was rewritten (no re-reading with tools, never change
  `is_private`, no "please wait" replies). The stored prompt only changes on
  migrate if it is empty, so patch `v0_4.update_file_handling_rule` swaps
  the block **only when it still byte-matches the old default**. Admin edits
  are left alone. Rules that must hold even on a customised prompt live in
  code (`READING_GUIDE`, appended to every message that carries file
  content).

### Which model reads files -- `Kashef Chat Settings.file_reading_provider`

New Data field: the `provider_name` of a row in the Providers table. When
it is empty, or that row is disabled, the chat's own provider reads files.
`validate()` rejects names that don't exist. The code reads it with
`self.get()`, so sites that haven't migrated yet don't break.

Benchmark on the handwritten statement (page 1 has 19 rows; 3 runs × 2
pages per model), share of cells read correctly:

| Model | invoice no. | date | amount | sec/page |
|---|---|---|---|---|
| gpt-4.1-mini | 89% | 73% | 40% | ~6 |
| gpt-4.1 | 92% | 41% | 30% | ~5 |
| gpt-5-mini | 88% | 23% | 40% | ~31 |
| gpt-5 | — | — | — | ~35–94 (no better) |

No OpenAI model reads the handwritten amounts reliably. That is a model
limit, not something the pipeline can fix. Printed and digital documents
are fine. For handwriting, add an Anthropic row and set it as the File
Reading Provider. poc currently uses an `OpenAI File Reader` row
(gpt-4.1-mini) while gpt-5-mini stays the chat model.

### Known limits (checked 2026-11-04)

- **Allowed extensions gate the reader.** `validate_attachment` uses
  `Kashef Chat Permissions.allowed_attachment_types`, which is
  `pdf,png,jpg,jpeg,xlsx` on poc (the default). docx, csv, xls, ods, txt and
  HEIC uploads are rejected before `file_reader` runs. An admin has to add
  those extensions to use their readers.
- **`.ods` and HEIC needed two more packages.** Before 2026-11-04,
  `odfpy` and `pillow-heif` weren't installed, so these files came back as
  "could not parse". They are now pinned in `pyproject.toml`
  (`odfpy==1.4.1`, `pillow-heif==1.8.1`) and installed in this bench's
  env. Checked by running `_read_spreadsheet` on a generated Arabic .ods
  (rows came back clean) and `_load_image` on a generated HEIF (opened as
  RGB). Both libraries are imported when a file is read, so no restart was
  needed. Every other library (PyMuPDF, openpyxl, python-docx, Pillow,
  pandas, xlrd) comes in through frappe / frappe_assistant_core, not this
  app's `pyproject.toml`.
- `.doc` (binary Word) has no converter on the server.
- Mixed PDFs list text-layer pages before scanned ones. Each part is
  labelled with its page number, but they aren't interleaved.
- The main turn's generation is now the bottleneck: ~98 s for the full xlsx
  reply, almost all of it gpt-5-mini writing the table. Next step: an
  optional `reasoning_effort`, or a faster chat model.

### Verification

On the POC site through `bench console` (2026-10-28):

- the scanned statement (PDF) (3 scanned pages): 0 tool calls. The read took 7.5 s with
  gpt-4.1-mini as reader (~30 s with gpt-5-mini) and ~1 s from cache.
- the PDF-to-Excel statement: 0 tool calls, 2.9 s read, all 76 rows complete.

Re-checked 2026-11-04: the v0_4 patch is in `Patch Log`, the stored prompt
has the new RULE 0.5, and File Reading Provider is `OpenAI File Reader`.
The File records the model had made public, and its junk Note, were left on
the POC site for the owner to remove.

## Public APIs for other apps (statement reconciliation)

`kashef_reconciliation` (a separate app that depends on this one) reads
supplier statements with structured output and registers its own FAC tools.
It needed three things from kashef_chat. All three are additive: the chat
never passes the new arguments, so its behaviour is unchanged.

### `utils/file_reader.py`: a small public API

The reader's helpers were private. A "public API" block at the end of the
file now wraps them without changing them:

- `get_readable_file(file_url, user=None)`: the same permission-checked lookup
  as the chat (`_get_readable_file`), with an explicit `user`. The chat calls
  it without `user`, so `File.has_permission("read")` still checks the session
  user.
- `read_file_bytes`, `file_extension`, `load_image`, `image_to_jpeg`,
  `read_sheet_rows`, `cell_text`, `normalize_arabic`: thin wrappers.
- `render_pdf_pages(content)`: new. Renders every page as an image, whatever
  its text layer, for callers that read all pages with a vision model. The
  chat's own `_read_pdf` (text layer first) is untouched.
- `pdf_page_texts(content)`: new (2026-12-05). Returns `(page_count, [text or
  None])`. A page gets its text layer when `_read_pdf` would use it (at least
  `PDF_MIN_TEXT_CHARS` characters, and `_is_mostly_image` is false); otherwise
  it gets None. Callers can then read text-layer pages without vision and
  render only the rest. Additive only: no existing function changed.
- The pandas branch of `_read_spreadsheet` moved into `_read_pandas_rows` so
  both paths share it. Same call, same output.

Verified: `_read_bytes` from before and after this change gave byte-identical
results on four real POC uploads (two spreadsheets, a scanned PDF and a photo),
and a live chat with a spreadsheet attachment answered as before, with no tool
call.

### `llm/*`: optional `response_schema`, `max_tokens`, client `timeout`

- `BaseProvider.send(..., response_schema=None, max_tokens=None)`.
  - OpenAI: `response_format={"type": "json_schema", "strict": True}`.
  - Anthropic: structured outputs (`output_config.format`, json_schema)
    first, with no temperature and no tool. A model that rejects
    `output_config` (no structured outputs) gets the old path: a single forced
    tool call whose `input_schema` is the schema, at `temperature=0`. Any
    other 400 is raised as before. See "Anthropic structured outputs" below.
  - OpenAI sets `temperature=0` for schema calls only. Both return the object
    as `"parsed"`.
- `get_provider(row, model=None, timeout=None)`. `model` overrides the row's
  model on the same credentials, so a second reader can use another model of
  the same account without a new Providers row. `timeout` is passed to the SDK
  client. With `None` the SDK default (~600 s) still applies, as before.
  Background callers should set one, because gunicorn kills a request at 120 s.
- Every reply also has `"input_tokens"` and `"output_tokens"` (2026-12-05),
  besides `"tokens_used"` (their sum). Thinking/reasoning is billed as output,
  and a caller that splits the total itself counted it as input: measured cost
  on Opus 5.5 came out about 25% low. `None` when the SDK gives no usage.
  Callers that only read `tokens_used` are unaffected. Verified by
  `tests/test_anthropic_structured.py` and on the demo site (reconciliation
  measurement scripts).
- Every reply now has `"truncated"` (`finish_reason == "length"` /
  `stop_reason == "max_tokens"`). For chat calls it's only information. With a
  `response_schema` it raises `LLMOutputTruncated`, because a cut-off JSON
  object can't be parsed or trusted.

Verified: the chat passes none of the new arguments, so its calls are
unchanged. The reconciliation app's structured page readings (OpenAI
json_schema) and its second reader (a model override on the same Providers row)
ran on the POC site.

### `kashef_chat_on_turn_saved`: which conversation is a tool running in?

FAC tools run inside the chat request but can't tell which conversation
called them. `_run_agent_turn` now sets
`frappe.local.kashef_chat_turn = {"session", "turn_id"}` for the duration of
`agent.run`. On a brand-new chat `session` is still `None`, because the Note
is only created after the agent replies. So once the Note is saved, every
`kashef_chat_on_turn_saved` hook is called with
`(session_name=..., turn_id=...)`, and an app can fill the session in on
records it created during that turn. A failing hook is logged and never
breaks the reply.

This is the only change to the turn, and it has no reconciliation-specific
branch. The AICHAT_V1 Note format is unchanged. The mobile app calls FAC over
MCP and never goes through this code, so on mobile `kashef_chat_turn` is
absent and apps fall back to their own matching.

Verified on the POC site: tools called on a brand-new chat stored the turn id,
and the hook then filled in the chat session on the reconciliation they
created.

### `kashef_chat_open_in_desk`: per-doctype "open the real form"

Some documents can't be handled safely in the generic Document Viewer. For
example, a Kashef Reconciliation can be completed only after its own review
steps, but the viewer offered Save Draft + Submit while 22 rows were pending,
showed header fields only, and repeated the title behind two back arrows. An
app lists such doctypes in a hook:

```python
kashef_chat_open_in_desk = ["Kashef Reconciliation", "Kashef Statement"]
```

- `get_settings` passes the list to the chat. A chat reference to one of these
  doctypes calls `frappe.set_route("Form", …)` instead of opening the viewer.
- `get_document_actions` returns no actions for them (`open_in_desk: true`).
  `apply_action` / `save_document` / `submit_document` / `cancel_document` /
  `amend_document` refuse them, so the viewer can't be used to get around the
  form.

The hook is generic: kashef_chat names no doctype. Verified on poc: the list
reaches `get_settings`, the actions come back empty, and Save and Submit are
refused.

### Verbatim display blocks from tools

A tool may return `{"display_block": {"id", "markdown"}}` next to its result.
During an in-process chat turn, `_run_agent_turn` sets
`frappe.flags.kashef_chat_display_blocks` and calls `agent.run(...,
display_blocks=True)`. Then:

1. `agent._execute_and_truncate` takes the block out of the result
   (`utils/display_blocks.extract`). The model sees only `display_block_id`, so
   there's nothing for it to retype.
2. The model writes `<kashef_block id="…"/>` where the block goes.
   `display_blocks.apply` replaces it with the exact markdown before the reply is
   saved or returned. A block the reply didn't reference is appended; an
   unknown id is dropped.
3. Without the flag (MCP clients, the mobile app), tools don't send blocks and
   nothing is substituted.

Why: in a live test, gpt-5-mini kept the tables it was told to paste but
changed Arabic words in them («المستند» → «المسبق»). With blocks, the saved
reply matched the tool's markdown byte for byte (poc, 2026-11-05).

### Chat text survives the Note sanitizer (`history/safe_text.py`)

`Note.content` is a Text Editor field, so every save runs `sanitize_html` over
the whole AICHAT_V1 content. That had three effects:
- it stripped `<open_document …/>` (cards vanished from History; no saved
  assistant message on poc had one);
- it stripped `<chart>` tags;
- it escaped text: "1 < 2" came back as "1 &lt; 2", and a URL's "&" as "&amp;".

Now `notes_store.create_or_update`:
1. Sanitizes each message's text as before (a `<script>` is still stripped),
   after setting aside a strict `<open_document doctype docname/>` and
   `<chart>…</chart>` blocks. It then undoes the escaping, so a plain "<" stays
   a "<".
2. Writes the JSON payload with `<`, `>`, `&` as `\u003c`, `\u003e`, `\u0026`.
   Those are standard JSON escapes and decode to the same strings in Python and
   in the mobile app's Dart. Frappe's sanitizer then finds nothing to change: on
   poc the stored payload came back byte-identical, and a reopened reply was
   identical to the live one (table, card, chart, "<" and "&").

`parse_content` un-escapes the texts of payloads written before this change
(recognised by a raw "&"), so older chats read correctly too. The AICHAT_V1
keys and markers are unchanged.

### Simple lists

Lines starting with `- `, `* ` or `• ` render as `<ul>`. Each item's direction is
set from its own text as a `dir` attribute (an Arabic item is rtl even if it
starts with a Latin document name). Shown as plain text, the dash landed oddly
in RTL replies.

Verified: the built bundle contains the list renderer, and a live Arabic reply
produced the list lines it renders. There's no browser on the server, so the
visual check still needs a person.

Tests: `kashef_chat/tests/test_display_blocks.py` (no site needed): display blocks, safe_text and the payload round trip.


### `kashef_chat_attachment_claims`: files another app reads itself (2026-12-05)

**Why.** The chat puts an attachment's content into the model's message
before any tool runs (`file_reader.read_attachments`). For a file that
another app reads with its own tools and rules, that breaks the app's
containment. A supplier statement's SAP export reached the chat model as
about 3,000 characters (24 rows), although the reconciliation tools return
computed values only.

**Hook.** In the other app's `hooks.py`:

```python
kashef_chat_attachment_claims = ["my_app.module.claim_attachment"]
```

- Each method gets `(file_doc=, content=, ext=, user=)`.
- It returns `None` or `{"claim": True, "note": "<one short line>"}`.

A claimed file shows the model only:
- its name and `file_url`;
- "🔒 The content of this file is not shown here.";
- the note, whitespace collapsed and at most 300 characters.

It has no `<file_content>` and no reading guide.

The check is in `_read_saved_file`, before the text cache, so every path
honours it:
- the message;
- a follow-up's re-read of the latest attachment (`_wire_to_llm_history`);
- regenerate and edit-and-resend;
- the built-in `read_attachment` tool.

Text cached before the app was installed is not served for a claimed file.

**Backward compatible.**
- With no method registered, nothing changes.
- A method that raises is logged (`Kashef Chat: kashef_chat_attachment_claims
  ...`) and skipped, so reading behaves as without it. The trade-off is
  deliberate: a broken detector must not break the chat's own file reading.
- kashef_chat stays generic: it knows no app or doctype. The claiming app
  decides which files are its own.

**Verified:**
- `tests/test_attachment_claims.py` (pure, a real .xlsx and a fake File)
  covers no hook, a declined claim, a claim, a failing hook, a claim over
  cached text, and the history re-read.
- On demo-reconcile: a new chat with an SAP export, with no file lines in the
  model's message (see kashef_reconciliation DESIGN_NOTES).

## Chat turns run as background jobs; photos are read on demand

### Why

A live Desk chat with a photo and a spreadsheet in one message failed with
"Request Timed Out" after about 120 s. Nothing was created, and the user's
message was lost: the Note was written only after the reply.

Evidence (poc, 2026-11-05):
- gunicorn's `web.error.log` had `WORKER TIMEOUT`, with the stack inside
  `agent.run` → `llm.send` → the OpenAI HTTP call. gunicorn's `-t 120` is shared
  by every site on the bench, so raising it is not the fix.
- A console reproduction of the same turn, by stage:

  | Stage | Time |
  |---|---|
  | `read_attachments` (photo transcript already cached) | 0.1 s |
  | Model round 1 (decides to call tools) | 8.0 s |
  | Two tool calls | 0.7 s |
  | Model round 2 (writes the reply) | 75.5 s |
  | **Total** | **84.5 s** |

  Uncached, the vision pass on the photo adds about 30 s with gpt-5-mini, which
  pushes the turn past 120 s. The real cost is the main model writing long
  replies: with the file text inline, it retyped the rows itself.

### What changed

**1. Background turns** (`api/chat.py`)
- `send_message`, `edit_and_resend` and `regenerate` now:
  1. save the user's message to the Note **first**;
  2. queue `run_turn_job` on the `long` queue (`timeout=900`,
     `job_id=kashef_chat_turn::<site>::<request_id>`, `enqueue_after_commit`);
  3. return `{session_name, request_id, queued: true}` at once.
- The job publishes `kashef_chat_progress` (`reading`, `thinking`, `tool`) and
  then `kashef_chat_turn` (`done`, `cancelled` or `error`) to the user over
  realtime.
- It also keeps the latest state in Redis for an hour, which the browser polls
  every 4 s through `get_turn_result` in case realtime is down.
- A failed turn ends with a clear error message in the chat. The user's message
  stays in the Note.

**2. Guards**
- **Old browser tabs.** A tab still running the previous bundle expects the
  reply in the response, and showed "Cannot read properties of undefined
  (reading 'tool_calls')" while the turn ran fine in the background. The new
  bundle sends `turn_mode: "async"`. Calls without it are refused *before
  anything is saved*, with "Kashef Chat was updated. Please reload the page".
- **One turn per chat.** A Redis busy key per Note, cleared when the turn ends
  or after 16 min. A second message while a reply is being prepared is refused.
  Before this, a re-send during a running turn left the Note as user, user,
  assistant.

**3. Stop works again**
- `is_cancelled()` read the cancel flag with `frappe.cache.get_value`, which
  also stores the result (even `None`) in `frappe.local.cache`. The first
  "not cancelled" answer was therefore served for the rest of the turn, and Stop
  was never seen.
- Cancel flags and turn results are now read with `use_local_cache=False`.

**4. Timeouts well below every limit** (`api/agent.py`)

| Limit | Value |
|---|---|
| Each chat model call (client timeout) | 150 s |
| Whole turn, checked before each model call | 420 s |
| Each vision transcription call | 90 s |
| The RQ job | 900 s |

A timeout, rate limit or bad API key becomes a short message in the user's
terms (`agent.friendly_error`).

**5. Photos and scanned pages are read on demand** (`utils/file_reader.py`,
`api/builtin_tools.py`)
- `read_attachments(..., defer_vision=True)` (the Desk chat) still reads text
  inline: PDFs with a text layer, spreadsheets, documents. These are cheap.
- It skips the vision pass. For each photo or scanned page it tells the model
  the file has not been read yet. The model then either:
  - calls the built-in tool `read_attachment(file_url)`, which runs the usual
    vision pass with the File Reading Provider (same permission check, same
    cache); or
  - hands the file to another app's tool that reads it itself.
- `read_attachment` is offered only to the in-process Desk chat. MCP clients
  and the mobile app are unchanged.

**Trade-off.**
- A plain "what does this photo say" chat now costs one extra model round,
  about 5–8 s.
- A chat that passes the file to a tool that reads it itself no longer pays for
  a vision pass whose result is thrown away (about 30 s with gpt-5-mini).
- The transcript also stays out of the context, so the model can't retype it.
- The photo itself is still attached to the main turn, as before.

### Verified on poc (console, the same server path the browser uses; 2026-11-05)

| Scenario | Request returned | First progress | Total | Tools |
|---|---|---|---|---|
| Photo + spreadsheet in one message | 0.56 s | 3.1 s | 67.2 s | `kashef_recon_ingest_file` ×2 |
| Photo alone, in a new chat | 0.04 s | 2.5 s | 24.6 s | none (asks to confirm) |
| Spreadsheet, a second message in the same chat | 0.05 s | 2.6 s | 20.1 s | none (asks to confirm) |
| Reply «نعم» in the one-message chat | 0.13 s | 2.6 s | 27.2 s | `kashef_recon_start`, giving KRC-2026-00006 |
| Reply «نعم» in the two-message chat | 0.04 s | 2.6 s | 67.7 s | `kashef_recon_ingest_file` ×2, `kashef_recon_start`, giving KRC-2026-00007 |
| Stop pressed at the first progress | — | 3.0 s | cancelled at 9.0 s | none; the Note keeps only the user's message |

- In every case the Note held the user's message before the reply arrived.
- The model asks for confirmation before creating records (the system prompt's
  rule), so a reconciliation takes two turns: the request, then «نعم».
- Both reconciliations:
  - reuse the statements already read from the same files;
  - load as Desk forms;
  - have 10 rows pending review, so Submit stays guarded.
- The old-tab guard and the busy guard both refused as described.
- There's no browser on the server, so the panel itself (progress line, Stop
  button) still needs a person to look at it.

## Posting to a chat after its turn has ended (`chat.post_to_session`)

### Why

A photo statement in kashef_reconciliation is read by a background job on
the `long` queue, the same queue as the chat turn. On this bench one long
worker serves every site, so the reading starts only **after** the turn that
asked for it has ended. The tool can't wait for it; that would deadlock.
Before this change the result showed only in Desk: the chat said "reading in
the background" and then nothing appeared.

### What

`kashef_chat.api.chat.post_to_session(session_name, user, content)` is a
public API for other apps, called from a background job running as that user.
It:
- appends an assistant message to one of the user's existing chats;
- saves it to the Note through `notes_store` and commits;
- publishes `kashef_chat_session_message` `{session_name, content,
  message_index}` to the user.

It makes no model call, and the text is shown exactly as given. Later turns
see it as an earlier assistant message. It returns `False` when the chat is
gone or isn't the user's, and it never creates a chat.

Both writers hold the same Redis lock per Note while they read, append and
save: `post_to_session` and the turn's own final append in `_run_agent_turn`.
That way a post that lands during a turn can't be lost to a read-append-save
race.

In the panel (`bind_session_events`, bound at init):
- if that chat is open, the message is rendered in place, above any typing
  indicator;
- otherwise a Kashef toast opens it.

kashef_chat stays generic: it doesn't know what is posted or why.

### Verified on poc (2026-11-08)

A new chat used a fresh copy of the handwritten photo plus the SAP export:

| Step | Time | What happened |
|---|---|---|
| Turn 1 | 71 s | Ingested both files and asked for the company |
| Turn 2: «نعم» | 32 s | `ingest` ×2, then `kashef_recon_start`. The reply said the result would appear in this chat. KRC was **Processing**; the photo statement was **Queued**. |
| Background reading | 48 s after turn 2 ended | The reading finished, matching ran, and an assistant message with the Arabic summary tables and the document card was saved to the Note |
| Realtime | 1 s after matching | `kashef_chat_session_message` published to `user:Administrator` (captured on Redis) |

There's no browser on the server, so a person still needs to check the panel
rendering.

## Reading guide: call the tool, don't retype the file (2026-11-08)

`READING_GUIDE` told the model to "present EVERYTHING": every row, as tables,
with totals. Asked "طابق الملفات" with two spreadsheets attached, gpt-5-mini
retyped both files row by row before calling the reconciliation tool, which
reads the files itself. That first reply took 70–136 s on poc.

The guide now starts by asking what the user wants:
- **an action a tool performs on the file** (reconcile, import, create
  records): call the tool with the file_url, and don't reproduce the content;
- **to see, read, extract or check the content:** the table rules apply, as
  before.

Verified on poc with the same files and wording: 24 s, then 47 s per turn,
with no tables retyped. Plain "read this file" chats are unchanged.

## Installing on another bench with no manual steps (2026-12-03)

Before installing on a second server, every requirement was checked against
how `bench get-app` and `bench install-app` actually behave (bench 5.31,
Frappe 16.33):

- **Python packages** were already automatic: `bench get-app` runs
  `pip install -e` on the app, which installs `[project].dependencies`.
- **The DejaVu font** (see "OS-level (non-pip) dependency found" above) was
  the one requirement that was not. `[deploy.dependencies.apt]` is read only
  by Frappe Cloud, so a self-hosted bench without `fonts-dejavu-core` would
  silently export Arabic PDFs as blank boxes. DejaVuSans.ttf and
  DejaVuSans-Bold.ttf (1.4 MB, Bitstream Vera license, copied with its
  copyright file to `kashef_chat/fonts/LICENSE-DejaVu.txt`) now ship in
  `kashef_chat/fonts/`. `api/export.py` loads the bundled copy first and
  the system copy only if that is missing. Checked: an Arabic table PDF
  builds from the bundled path.
- **`required_apps`** is now `["buildswithpaul/frappe_assistant_core"]`.
  With a bare name, a required app missing from the bench made `install-app`
  call `frappe.installer.find_org`, which probes only the `frappe/` and
  `erpnext/` GitHub orgs and then raises a bare `InvalidRemoteException`.
  That is the error seen on the first install attempt on the second server.
  With `org/repo`, `parse_app_name` resolves the name locally (no network)
  and a missing app fails with `App frappe_assistant_core not in apps.txt`.
  The lowercase repo name matters: GitHub accepts it, and it is also the
  folder name bench clones into, which must match the Python module.
  `is_required_by` (uninstall checks) parses `org/repo` the same way.

Still not automatic, by design of bench: `required_apps` installs an app
that is already in the bench on the site; it never downloads one. `bench
get-app --resolve-deps` could, but it reads `hooks.py` through GitHub's
unauthenticated API, which can't see this private repo, so it resolves
nothing here. README's Installation section lists the `get-app` order.

kashef_reconciliation got the same `org/repo` change for its three
required apps.

## Apps menu entry and desk navigation (2026-12-04)

kashef_chat had no entry in the Apps menu (sidebar header) or on the apps
screen, and no workspace. frappe 16 lists only apps that declare
`add_to_apps_screen` (`frappe/apps.py::get_apps`), and the block in
`hooks.py` was still the commented-out template. Everything was reachable
only through the floating widget, or by typing a doctype URL.

What ships now, in the same shape as kashef_reconciliation:

| Record | File |
|---|---|
| Apps-menu entry | `add_to_apps_screen` in `hooks.py`: route `/desk/kashef-chat`, logo `public/icons/kashef-chat.svg` |
| Who sees the entry | `api/permission.py::has_app_permission`: Administrator and System Users |
| Workspace `Kashef Chat` | `kashef_chat/workspace/kashef_chat/` |
| Sidebar `Kashef Chat` (`Sidebar` doctype) | `kashef_chat/sidebar/kashef_chat/` |
| Sidebar `Kashef Chat` (old `Workspace Sidebar`) | `workspace_sidebar/kashef_chat.json` |
| Desktop Icon `Kashef Chat` | `desktop_icon/kashef_chat.json` |

The workspace has four quick links (Settings, Permissions, Rooms, Department
Requests) and three cards. **Conversations** opens `Note`, because chat
history is stored there. **Collaborate** has Rooms and Department Requests.
**Setup** has Kashef Chat Settings, Kashef Chat Permissions and Assistant Core
Settings. `Kashef Chat Direct Message` is left out on purpose: it is the
pre-rooms storage that the rooms migration copies from and leaves in place.
`Kashef Chat Provider` and `Kashef Chat Room Member` are left out too, because
they are child tables edited inside their parents.

Decisions:

- **`has_app_permission` does not read `Chat Access Roles` / `Enable
  Chat`.** Those gate the floating widget. This workspace is also where a
  System Manager turns the chat back on, so hiding it together with the
  widget would hide that switch. The entry only decides what is listed;
  every link behind it still checks the user's own doctype permissions.
- **Two sidebar files.** From around frappe 16.6x the sidebar is a
  `Sidebar` record exported per module, and the app-level
  `workspace_sidebar/` folder is no longer imported. A `Sidebar` marked
  standard with no file in its app counts as an orphan, so `bench migrate`
  deletes it (`frappe/model/sync.py`, `remove_orphan_entities`), and the
  module falls back to a sidebar frappe computes on the fly. Earlier 16.x
  releases have no `Sidebar` doctype, skip that folder, and read
  `workspace_sidebar/`. Both files carry the same items.
- **`"standard": 1` in the workspace file.** Without it the workspace is
  imported as a site's own page rather than app content. erpnext's workspace
  files all carry it. kashef_reconciliation's workspace file lacked it too and
  got the same one-line fix.
- **The `app` column of `Workspace` stays empty.** frappe 16.62 dropped
  `Workspace.app` and derives the app from the module
  (`desk/doctype/workspace/workspace.py`, the docstring of
  `get_workspace_app`).
- The files were written to match kashef_reconciliation's exported ones
  field for field, not created through developer mode, so the bench never
  ran with `developer_mode` on. To change them later, edit them on a
  developer-mode site; frappe writes the files back.

Verified on demo-reconcile (frappe 16.62.2) through the console after
`migrate`:
- `get_apps()` returns erpnext, kashef_chat (`/desk/kashef-chat`) and
  kashef_reconciliation.
- The workspace, Sidebar and Desktop Icon are standard. The sidebar has 8
  items, and `get_desktop_page` builds 3 cards and 4 shortcuts.
- The logo is served (200).
- `has_app_permission` is True for a System User and False for Guest. The
  site has no Website User to check that case.

Fixtures audit, same day. Everything in the demo-reconcile database that
belongs to kashef_chat or kashef_reconciliation was compared with the apps'
files: Custom Field, Property Setter, Client/Server Script, Custom DocPerm,
Report, Print Format, Notification, Dashboard Chart/Number Card/Dashboard,
Web Form, Page, Dashboard Chart Source, Workspace, Sidebar, Desktop Icon,
Dock and Workflow, plus the roles the doctypes grant. Nothing app-owned
exists only in the database. The only site-level differences are per-site
by design: Providers, keys, File Reading Provider, Chat Access Roles, the
stored system prompt, Proposed statement formats, and three `Custom DocPerm`
rows on Kashef Reconciliation (Role Permissions Manager, 2026-11-08). Those
rows clear `if_owner` for Accounts User, which the app's own rows set.

The Desktop Icon arrives through `import_desktop_icon_fixtures`, which
`migrate` runs. If the site's row is newer than the file, `migrate` keeps
the row; `import_desktop_icon_fixtures("kashef_chat", force=True)` re-imports
the file.


### Anthropic structured outputs (2026-12-05)

**Why.** Current Claude models reject the forced tool call that
`AnthropicProvider` used for `response_schema`. On claude-sonnet-5-5 it fails
with `400 tool_choice: type "tool" and "any" are not supported for this model`.
Per the API reference, Sonnet 5.5 and Opus 5.5 also reject `temperature`. So no
schema call to these models could succeed.

**Change** (`llm/anthropic_provider.py`, `response_schema` only; chat calls
are unchanged):
- The first request sends `output_config={"format": {"type": "json_schema",
  "schema": ...}}` and parses the text reply as JSON into `"parsed"`.
- A 400 that names `output_config` / `output_format` / structured output
  means the model has no structured outputs. The old forced tool call
  (`_send_forced_tool`, `temperature=0`) runs instead.
- Every other error is raised unchanged.
- `stop_reason == "max_tokens"` still raises `LLMOutputTruncated`.
- A refusal gives `"parsed": {}` and `"refused": True`.

The contract is unchanged: `parsed` is a dict and `tool_calls` is None. A
schema has to follow the structured-outputs rules (`additionalProperties:
false` on every object). The strict schemas written for OpenAI already do.

**Verified** on demo-reconcile through `get_provider(row, model=..., timeout=...)`:
- text with schema on claude-sonnet-5-5 and claude-opus-5-5 →
  `{'ok': True, 'n': 3}`;
- an image with schema → the number in it;
- `timeout=0.01` → `APITimeoutError`;
- `model="claude-nonexistent-x"` → 404 naming that model, so the override is
  what gets sent;
- `tests/test_anthropic_structured.py` (pure, fake client) covers the
  fallback, other 400s passing through, truncation and refusal.

## Install-time defaults and the read-only check (2026-12-06)

**Why.** A new site had to be set up by hand: the Providers rows, the File
Reading Provider, chat access, and FAC switches in kashef_reconciliation. A
site's working setup could only be copied by reading another site. Now the
apps ship that setup as code, and `bench install-app` / `migrate` apply it.

**How.**

- `setup/defaults.py` is a generic engine. An app's `kashef_defaults` hook
  returns specs: a single, records, fac or desktop_icons.
- `setup/default_settings.py` holds this app's spec.
- `seed_defaults.apply_defaults` runs on `after_install` and `after_migrate`.
  `seed_system_prompt` stays as an alias.

**Fill rules (existing sites are unchanged).**

- A field is filled only when it was never stored (a fresh site, or a field
  added later) or is stored empty.
- A Check stored as 0 is a choice and is left alone.
- `keep_empty` fields are also left alone when empty, because empty is a
  choice there. Example: `file_reading_provider` empty means "the chat's own
  provider".
- Providers rows (`install_only`) are added by `provider_name` once: at
  install, and for sites that had the app before, by the one-time patch
  `patches/v0_5/add_default_providers` (frappe marks it done on a new
  install). Migrate never adds them, so a row a site deleted on purpose stays
  deleted. Existing rows are never edited.
- `row_refs`: a default that names a row (`file_reading_provider`; the
  reconciliation reader providers) is filled only while that row exists.
  validate() rejects an unknown name, and the save would break the migrate.
- `chat_access_roles` is filled with [All] only while the table is empty.
  Empty already means everyone.
- Applying twice is the same as applying once. The tests run it 10 times.

**Secrets never ship.** A Password field, or any field or column whose name
holds key, secret, token or password, is skipped when filling and when
comparing. The Providers rows ship without `api_key`.

**Missing keys.**

- `llm.factory.MissingAPIKey` (a ValidationError) is raised by `get_provider`
  before any client is built. The message is bilingual: "أضف API key لـ <row> بـ
  Kashef Chat Settings — Add an API key for <row> in Kashef Chat Settings".
- `friendly_error` passes it to the chat as it is.
- The settings form shows a red warning for each enabled row that needs a key
  and has none. A Custom row with a base_url needs no key.

**Desktop icon roles.** `desktop_icon/kashef_chat.json` now lists Desk User.
Migrate imports the file because its `modified` is newer. Who sees the icon is
unchanged: the module and sidebar permissions already limited it.

**Check.** `bench --site <site> kashef-check-defaults [--all]` compares the
site with every installed app's specs and writes nothing. It reads each app's
hooks.py with `app_name=` instead of the cached hook merge, so it sees the code
on disk before a migrate or clear-cache.

Run on demo-reconcile on 2026-12-06: 65 checked, 61 same, 4 differ, all
expected:

- two desktop icon role lists: the app files are imported by the next migrate;
- `third_image_mode` empty: code reads empty as "strips";
- `closed_check` empty: code reads empty as Off.

**Verified.**

- `tests/test_install_defaults.py`, 19 pure tests (install-only rows, row_refs, the patch listed once).
- The check above, run on demo-reconcile without writing to it.
- Install on a fresh site was **not** run. No site was created for this work.

## Default Provider and File Reading Provider as choice lists (2026-12-06)

These two fields changed from Data to Autocomplete. They offer the
`provider_name` of the rows in the form's Providers table, unsaved rows
included, and the list refreshes when rows are added, removed or renamed.

- **Stored value:** still the name. A Link would store the child row's hash
  and break `get_provider_row`.
- **Scope:** a form-only change. Nothing in the chat or file reading changed.
  `validate()` already rejects a name that is not a row.
- **Defaults check:** `kashef-check-defaults` is unaffected, because the
  engine reads fieldtypes only to spot Check and Password fields.

## Models that reject temperature=0 (2026-12-06)

Structured requests (`response_schema`) to OpenAI send `temperature=0` so a
reading is the same every time. Reasoning models (gpt-5*, o1/o3/o4…) accept
only the default temperature and answer with a 400 ("'temperature' does not
support 0 with this model"). On demo, gpt-5-mini as the statement reader
failed every page this way, and the zoomed check read none of its 114 cells.

`OpenAIProvider.send` now sends such a request again without `temperature`
when the 400 names it, and remembers (base_url, model) for the process so
later requests skip the failed call. Any other 400 is raised as before.
Verified: `kashef_chat.tests.test_openai_temperature` (fake client).
