# Installing kashef_chat

An AI chat for Frappe Desk. Its tools come from Frappe Assistant Core (FAC).
kashef_reconciliation is built on this app. To install the whole stack, follow
kashef_reconciliation's INSTALL.md.

## 1. Prerequisites

| | Version tested |
|---|---|
| Python | 3.14 |
| frappe | 16.x (tested on 16.33 and 16.62) |
| erpnext | 16.x (tested on 16.33 and 16.62). Optional for the chat itself; conversations are stored as Notes. |
| frappe_assistant_core (FAC) | 2.5.x (tested 2.5.1) |

- **No apt packages.** The PDF export uses reportlab with DejaVu fonts bundled
  in `kashef_chat/fonts`, so wkhtmltopdf and Chrome are not used. Everything
  else is pip and comes with `bench get-app`.
- **No OCR.** Photos and scanned pages are read by a vision model through the
  Providers table (section 5).
- Outbound HTTPS to the model providers you use.

**`pip check` on a shared bench** may list two conflicts. Both come from other
apps' packages, not from the Kashef apps:

- `pymupdf4llm` / `pymupdf-layout` want `pymupdf==2.2`. Nothing in these apps
  requires them.
- `python-dateutil` 4.x does not satisfy frappe's `~=2.9`. It was pulled in by
  another app's dependency.

## 2. Install

```bash
bench get-app https://github.com/buildswithpaul/Frappe_Assistant_Core
bench get-app https://github.com/karamakcsc/kashef_chat
bench --site <site> install-app kashef_chat     # installs FAC first (required_apps)
bench build --app kashef_chat
bench restart
```

Installing fills in:

- Kashef Chat Settings: the chat on, the system prompt, the File Reading
  Provider, and three Providers rows with no keys. The rows are added once,
  at install (sites that had kashef_chat before get them once, through the
  `v0_5.add_default_providers` patch).
- Kashef Chat Permissions: attachments (pdf, png, jpg, jpeg, xlsx; 10 MB),
  voice input, notification sounds, and access for every role.
- The Kashef Chat desktop icon for Desk users.

## 3. The one manual step: API keys

Open **Kashef Chat Settings → Providers** and add the keys:

| Row | Provider | Used for |
|---|---|---|
| gpt-5-mini | OpenAI | the chat (default row) |
| OpenAI File Reader | OpenAI | reading attachments (File Reading Provider) |
| Claude Reader | Anthropic | kashef_reconciliation's statement reading |

Without kashef_reconciliation, Claude Reader is unused and can stay without a
key, or be disabled. Until an enabled row has a key, the settings page shows a
red warning. A chat that needs that row answers "أضف API key لـ <row> بـ
Kashef Chat Settings — Add an API key for <row> in Kashef Chat Settings".

Optional: the Whisper key for voice input.

## 4. Defaults and cost

- Chat: gpt-5-mini, at most 20 tool rounds per turn. Users cannot pick their
  own provider.
- Attachment reading: gpt-4.1-mini (OpenAI File Reader). It is fast and cheap,
  and good on printed pages. On handwritten amounts it is weak. For those, set
  File Reading Provider to Claude Reader (kashef_chat CLAUDE.md, "Which model
  reads files").
- Each scanned page or photo is one vision request. Results are cached for 7
  days, so a file asked about again costs nothing.

For statement reading costs (~$0.50 a photo page, ~$0.37 a scanned PDF page
with the default Claude setup), see kashef_reconciliation's INSTALL.md.

## 5. How files are read

- PDFs with a text layer: PyMuPDF.
- Spreadsheets and Word files: openpyxl, pandas and python-docx.
- Photos and scanned pages: a vision model, through a row of the Providers
  table.

No local OCR is used or installed.

## 6. Check, update, uninstall

**Check** (read only, writes nothing, never shows keys):

```bash
bench --site <site> kashef-check-defaults [--all]
```

**Update:** pull, then run `bench --site <site> migrate`, `bench build --app
kashef_chat` and restart. Migrate fills only empty or new settings. A value
the site set is never changed. Migrate never adds Providers rows, so a row you
delete stays deleted (unticking Enabled works too). A default that names a row,
such as File Reading Provider, is filled only while that row exists.

**Uninstall:** run `bench --site <site> backup`. Then uninstall the apps that
need kashef_chat first (kashef_reconciliation), then run `bench --site <site>
uninstall-app kashef_chat`. Chat history is kept: conversations are Notes,
which belong to frappe.
