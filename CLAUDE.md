# CLAUDE.md — kashef_chat

AI chat assistant for Frappe Desk (floating widget) that shares conversations,
system prompt and tool-calling behaviour with the `kashef` mobile app.
Conversations are stored as ERPNext `Note` records. Tools come from
Frappe Assistant Core (FAC), called in-process and bounded by the acting
user's own permissions. Also ships Collaborate (rooms/DMs/department
requests) and a Pending Approvals inbox.

`README.md` is the feature overview. `INTEGRATION_NOTES.md` is the design log
(latest section: Apps menu entry and desk navigation):
every non-trivial change has a section there explaining *why*. Read the
relevant section before changing a feature, and add one for new work.

## Layout

| Path | What lives there |
|---|---|
| `kashef_chat/api/chat.py` | AI-chat endpoints: `send_message`, `edit_and_resend`, `regenerate` (save the user message, queue `run_turn_job`, return at once); `get_turn_result`; builds the LLM message + history |
| `kashef_chat/api/builtin_tools.py` | Tools the Desk chat offers itself (not FAC): `read_attachment` reads a photo or scanned page on demand |
| `kashef_chat/api/agent.py` | Tool-calling loop (ported from the mobile app), cancellation, stall nudge, timeouts (`CHAT_LLM_TIMEOUT_SEC`, `TURN_BUDGET_SEC`), `friendly_error` |
| `kashef_chat/llm/` | `BaseProvider` + Anthropic / OpenAI providers (`Custom` = OpenAI wire format), `factory.get_provider(row)` |
| `kashef_chat/integrations/fac_bridge.py` | FAC tool list + execution |
| `kashef_chat/utils/file_reader.py` | **Server-side attachment reading** (see below) |
| `kashef_chat/utils/attachments.py` | `validate_attachment` — attachment rules (allowed/size/extension) |
| `kashef_chat/history/notes_store.py` | Note wire format (`{r, t, ts, at}`; attachments `{n, m, u, p}`) |
| `kashef_chat/history/safe_text.py` | Text cleaning + JSON escaping so the Note's sanitizer leaves chat text, cards and charts intact |
| `kashef_chat/utils/display_blocks.py` | Verbatim tool output: `extract` (from tool results) and `apply` (placeholders → exact markdown) |
| `kashef_chat/tests/` | Unit tests that need no site: `../../env/bin/python -m unittest kashef_chat.tests.test_display_blocks` |
| `kashef_chat/default_system_prompt.py` | Default prompt (seeded into the DB, see "System prompt") |
| `kashef_chat/collaborate/`, `api/collaborate.py` | Rooms, permissions, department requests |
| `kashef_chat/approvals/`, `api/approvals.py` | Pending Approvals / Document Viewer |
| `kashef_chat/api/export.py` | Chat tables to PDF / Excel / email (`export_table_pdf`, `export_table_excel`, `send_table_email`) |
| `kashef_chat/api/voice.py` | Voice: `transcribe_audio` (Whisper), `text_to_speech`; key = `Kashef Chat Settings.whisper_api_key` |
| `kashef_chat/api/dashboard_chart_source.py` | `get_saved_chart_data` for charts pinned from chat to Desk dashboards |
| `kashef_chat/setup/` | Install-time defaults: `defaults.py` (generic fill/compare engine, `kashef_defaults` hook), `default_settings.py` (this app's values; Providers rows without keys), `seed_defaults.apply_defaults` (`after_install`/`after_migrate`). Read-only check: `bench --site <site> kashef-check-defaults` (`commands.py`). See INSTALL.md and INTEGRATION_NOTES ("Install-time defaults") |
| `kashef_chat/public/js/kashef_chat.bundle.js` | The whole Desk UI (single bundle); styles in `public/scss/kashef_chat.bundle.scss` |
| `kashef_chat/patches/` | Migrations (`patches.txt`, `[post_model_sync]`) |
| `kashef_chat/api/permission.py` | `has_app_permission`: who sees Kashef Chat on the Apps menu (`add_to_apps_screen` in `hooks.py`) |
| `kashef_chat/kashef_chat/workspace/`, `kashef_chat/kashef_chat/sidebar/`, `kashef_chat/workspace_sidebar/`, `kashef_chat/desktop_icon/` | Desk navigation shipped as files: workspace, sidebar (new `Sidebar` doctype and old `Workspace Sidebar`), desktop icon. Logo: `public/icons/kashef-chat.svg`. See INTEGRATION_NOTES ("Apps menu entry and desk navigation") |

Other apps build on kashef_chat (e.g. `kashef_reconciliation`). They rely on
the public block at the end of `utils/file_reader.py`, the optional
`response_schema` / `timeout` / model override in `llm/*`, and the
`frappe.local.kashef_chat_turn` + `kashef_chat_on_turn_saved` hook in
`api/chat.py`, `chat.post_to_session` (a message posted to a chat after its turn
ended, e.g. by a background job), the `kashef_chat_open_in_desk` hook, the
`kashef_chat_attachment_claims` hook (a claimed file's content never reaches the
model), and display blocks. Keep
those backward compatible; see INTEGRATION_NOTES ("Public APIs for other apps").

## Commands (run from the bench root)

```bash
bench build --app kashef_chat                 # after any JS/SCSS change
bench --site <site> migrate                   # after doctype JSON / patches.txt changes
bench --site <site> console                   # quick experiments (see gotcha below)
```

**Restarting without sudo.** `bench restart` needs sudo, which this user doesn't
have. Supervisor runs with `autorestart=true`, so send TERM to the process and
supervisor starts it again with the new code:

```bash
old=$(ps -eo pid,cmd | grep "[g]unicorn -b 127.0.0.1:8000" | head -1 | awk '{print $1}')
kill -TERM $old                                            # web (gunicorn master)
ps -eo pid,cmd | grep "[b]ench_helper frappe worker"       # workers: kill these the same way
```

- gunicorn runs with `--preload`, so `kill -HUP` does **not** reload Python code. Use TERM.
- Use the `[g]` bracket trick shown above. `pgrep -f "<pattern>"` also matches the
  calling shell's own command line and kills it.

**Console gotcha.** Multi-line blocks (`with`, loops, `def` + closures) pasted into
`bench console` via stdin break under IPython. Put the code in a file and run:
`echo "exec(open('/path/x.py').read(), {'__name__':'x'})" | bench --site <site> console`.

## Conventions

- Python uses tabs. Comments explain *why*, often citing the real incident or
  measurement behind a decision. Keep that style.
- Unit tests live in `kashef_chat/tests/` (pure, no site). Behaviour that needs
  a site is verified on the POC site through the console. Say how it was
  verified in INTEGRATION_NOTES.
- **`Note.content` is sanitized on every save** (Text Editor → `sanitize_html`).
  Never write chat text to a Note except through `notes_store.create_or_update`,
  which keeps `<open_document/>` / `<chart>` and escapes the JSON payload
  (`history/safe_text.py`). Otherwise tags are stripped and `<`/`&` come back as
  entities.
- **Tools that must be shown verbatim** return `{"display_block": {id, markdown}}`
  when `frappe.flags.kashef_chat_display_blocks` is set. The model writes
  `<kashef_block id="…"/>` and `agent.py` substitutes the markdown before the
  reply is saved. Without the flag (MCP, mobile), return plain markdown.
- **Documents that need their own form** (review steps, guarded Submit): list
  the doctype in the `kashef_chat_open_in_desk` hook, never as a doctype name in
  kashef_chat. Chat references then open the Desk form, and the Document Viewer
  offers no actions on them.
- Keep kashef_chat generic: no code branch for a specific app or doctype. Use a
  hook.
- **Chat turns run in a background job** (queue `long`). The web request only
  saves the user's message and queues the turn; the reply arrives over realtime
  (`kashef_chat_progress`, `kashef_chat_turn`), with `get_turn_result` as the
  polling fallback. Never put a model call back in the web request: gunicorn's
  120 s timeout is shared by every site. The client must send
  `turn_mode="async"`; older tabs are told to reload. One turn per chat at a
  time (busy key). See INTEGRATION_NOTES ("Chat turns run as background jobs").
- **Read cross-process Redis flags with `use_local_cache=False`.**
  `frappe.cache.get_value` also stores the value, even `None`, in
  `frappe.local.cache`, so a polled flag never changes within a job. This is
  what made Stop silently fail.
- Never widen what a user can reach: every server-side read of a doc or file
  must check that user's own permission (see `_get_readable_file`).

## System prompt: stored per site in the DB

`Kashef Chat Settings.system_prompt` (Code field) is seeded from
`DEFAULT_SYSTEM_PROMPT` **only when it is empty** (`setup/seed_defaults.py`,
`after_migrate`). After that, editing `default_system_prompt.py` does not change
existing sites. To ship a prompt change to existing sites, write a patch that
replaces a block **only if it still byte-matches the old default**. This leaves
admin customisations alone. Example: `patches/v0_4/update_file_handling_rule.py`,
which swaps RULE 0.5 and keeps the old text as `OLD_FILE_RULE`.

Instructions that must apply on every site regardless of prompt edits should be
injected in code instead. Example: `file_reader.READING_GUIDE`, which is appended
to each user message that carries file content.

## Attachments: server-side reading (v0.4)

### Why

Before v0.4 the model received only a `file_url` for a PDF, Excel or Word file and
had to pick FAC tools itself. In practice this failed in several ways:

- **Scanned PDFs:** `extract_file_content` fell back to FAC's OCR. On poc that is
  `tesseract`, which isn't installed and is set to language `en`. PaddleOCR is
  absent and Ollama is not running.
- **Privacy flipped:** FAC denies private unattached files to non-System-Managers,
  so the model **switched a private file to public** to read it.
- **Too many round trips:** 4–8 tool calls per file, ending in "please wait…" with
  no result. The model also created a junk `Note` titled "temp" while probing.
- **Truncated Excel:** a PDF-to-Excel export padded to 16,384 columns exceeded
  the text cap and was cut off. The model then kept asking "shall I continue?".

### Flow

The client uploads the file. `upload_file` returns a URL, and
`chat._validate_attachments` checks the attachment rules. Then
`chat._build_llm_user_message(text, attachments, reader_row)` calls
`file_reader.read_attachments(attachments, reader_row, defer_vision=True)`,
which returns `(context_text, images)`. With `defer_vision` (the Desk chat),
photos and scanned pages are **not** transcribed up front. The model is told
they are unread and calls `read_attachment` (or another app's tool that reads
the file itself), which runs the vision pass described below. The user message becomes:

```
📎 File "x.pdf" is saved on ERPNext server. file_url: "..."
   <summary line>
<file_content name="x.pdf"> …text / transcripts… </file_content>
[How to use the attached content]  ← READING_GUIDE
--- USER MESSAGE ---
<user text>
```

Per type:

| Type | Handling |
|---|---|
| PDF page with a real text layer | PyMuPDF `get_text(sort=True)` |
| PDF page that is scanned | Rendered at 200 dpi grayscale, then a vision transcription unit. A page counts as scanned if it has fewer than 40 text chars, or more than 50% image area with 400 or fewer chars. |
| Images (jpg/png/webp/heic…) | EXIF-rotated, then a vision transcription unit. The image is **also** attached to the main turn. |
| xlsx / xlsm | openpyxl `read_only, values_only`. **Not pandas**: 24 s vs 3 s on a padded sheet. |
| xls / ods | pandas (`xlrd` / `odf`), then the same row cleanup |
| csv / tsv | stdlib `csv` with `Sniffer`. Decoding tries utf-8-sig, cp1256, latin-1. |
| docx | python-docx: paragraphs and tables in body order |
| txt / md / json / xml / html | Decoded text |
| Anything else (e.g. `.doc`) | Note telling the model to use `extract_file_content(file_url)` |

Spreadsheet cleanup (`_rows_to_text`):

- Whitespace-only cells count as empty.
- Empty rows and columns are dropped.
- **Exact-duplicate columns (header included) are removed.** A real upload had
  13 real columns and 12,276 copies.
- Dates lose the `00:00:00` suffix. Integral floats are written as integers.
- Arabic presentation forms (U+FB50–FDFF, U+FE70–FEFE) are NFKC-normalised, and
  the model is warned that word order inside a cell may be visually reversed
  (PDF-converted text).

### Vision transcription pass (`_transcribe_units`)

Every image or scanned page ("unit") is transcribed in its own request,
**in parallel** (`TRANSCRIBE_WORKERS = 6`). Each request carries only
`TRANSCRIBE_PROMPT`, with no system prompt and no tools. The resulting text goes
into the main turn. Scanned PDF pages are sent as text only; photos are sent as
text plus the image.

- **Why:** when all pages went straight into the main agent turn (next to a
  ~12k-token prompt and the tool list), gpt-5-mini skipped and misaligned
  whole rows. Per-page transcription costs about one page's latency.
- **Splitting:** tall pages (height/width > 1.25) are sent as overlapping
  top/bottom halves (`SPLIT_OVERLAP = 0.06`). Providers downscale images
  (OpenAI to ~768 px on the short side), and handwriting needs the detail.
- **Digit rules:** `TRANSCRIBE_PROMPT` explains handwritten Arabic-Indic digits
  (٠ = dot, ٥ = circle, ٢ resembles "c") and injects today's date so years read
  as 2006 become 2026.
- **Failures:** if a unit fails, its images are attached to the main turn
  instead. The pass can only add content, never lose it.
- **Cache:** results are cached in Redis for 7 days, keyed by
  `provider_type:model:sha256(images)`. When `TRANSCRIBE_PROMPT` changes, bump
  `TRANSCRIBE_CACHE_VERSION`.

### Which model reads files

`Kashef Chat Settings.file_reading_provider` (Data) holds the
`provider_name` of a row in the Providers table. When it is empty, or that row
is disabled (`is_enabled = 0`), the chat's own provider reads files. `get_file_reading_provider_row(chat_row)` resolves the
row, and `validate()` rejects unknown names. The field is read with `self.get(…)`
so sites that haven't migrated yet don't break.

Benchmark: a handwritten Arabic supplier statement (the scanned statement (PDF), page 1 has
19 rows), 3 runs × 2 pages per model:

| Model | invoice no. | date | amount | sec/page |
|---|---|---|---|---|
| gpt-4.1-mini | 89% | 73% | 40% | ~6 |
| gpt-4.1 | 92% | 41% | 30% | ~5 |
| gpt-5-mini | 88% | 23% | 40% | ~31 |
| gpt-5 | — | — | — | ~35–94 (no better) |

**No OpenAI model reads the handwritten amounts reliably.** This is a model
limit. The recommended reader is a Claude model (add an Anthropic row and set it
as File Reading Provider). Printed and digital documents are not affected.

### Other behaviour

- **Security:** `_get_readable_file` requires `File.has_permission("read")`.
  `validate_attachment` only checks that the record exists, so without this a
  user could pass someone else's `/private/files/...` URL.
- **History:** `_wire_to_llm_history` re-reads the **most recent** user message
  that has attachments, so follow-ups and regenerate still see the file. Older
  attachments stay text-only. Text results are cached for 7 days by
  extension + `sha256(file bytes)` (`kashef_chat:file_text:v<TRANSCRIBE_CACHE_VERSION>:*`),
  so re-reads are about 0.01 s. Bumping `TRANSCRIBE_CACHE_VERSION` invalidates
  this cache too. Results that contain image units or an error are not cached here.
- **Frontend:** the browser reads base64 **only if the upload failed**
  (`send_current_message`). Previously every image was sent twice.
- **Limits:** `MAX_PDF_PAGES = 15`, `MAX_IMAGES_PER_MESSAGE = 30`,
  `MAX_TEXT_CHARS = 60000`, `MAX_SHEET_ROWS = 1000`, `IMAGE_MAX_SIDE = 2000`.
  When a limit is hit, the context tells the model and points it to
  `extract_file_content`.
- **Prompt:** RULE 0.5 forbids re-reading with tools, forbids changing
  `is_private`, and forbids "please wait" replies. `READING_GUIDE` asks for lean
  Markdown tables, ⚠️ on uncertain cells, row counts and own totals compared
  with any written totals, and a one-line ERPNext next step.

### Measured on poc

| | Before | After |
|---|---|---|
| the scanned statement (PDF) (3 scanned pages) | 4 tool calls, no result | 0 tools; 7.5 s read with gpt-4.1-mini (~30 s with gpt-5-mini); cached 1 s |
| the PDF-to-Excel statement (76×13, padded to 16,384 cols) | truncated, 3 tool rounds | 0 tools; 2.9 s read; 76 rows complete |
| Full reply on the xlsx | — | ~98 s, almost all of it gpt-5-mini generating the table |

### Known limits on this bench (checked 2026-11-04)

- **Allowed extensions come first.** `validate_attachment` checks
  `Kashef Chat Permissions.allowed_attachment_types`, which is
  `pdf,png,jpg,jpeg,xlsx` on poc. Until an admin adds them, docx, csv, xls,
  ods, txt and HEIC are rejected before `file_reader` runs.
- **Reader dependencies:** `odfpy` (.ods) and `pillow-heif` (HEIC) are declared
  in `pyproject.toml` and were installed in this bench's env on 2026-11-04.
  Before that, those files came back as "could not parse". The other readers'
  libraries (PyMuPDF, openpyxl, python-docx, Pillow, pandas, xlrd) come from
  frappe / frappe_assistant_core and are **not** declared here.

### Possible next steps

- Add an optional `reasoning_effort` (or a faster chat model) to
  `OpenAIProvider`. The main turn's output generation is now the bottleneck.
- Mixed PDFs list text-layer pages before scanned ones. Each part is labelled
  with its page number, but they are not interleaved.
- `.doc` (binary Word) is unsupported because there is no converter on the server.

## Deployment

Per site, after pulling this branch:

1. `bench --site <site> migrate`: adds `file_reading_provider` and applies the
   RULE 0.5 patch. It's skipped where the stored prompt was edited, by design.
2. `bench build --app kashef_chat`, then restart web and workers (see Commands).
3. Optional: add a Providers row for a stronger vision model and set it as File
   Reading Provider. See the benchmark above before choosing an OpenAI model for
   handwriting.

On a site where kashef_chat was installed later, `migrate` seeds the current
default prompt, so the RULE 0.5 patch has nothing to do there.
