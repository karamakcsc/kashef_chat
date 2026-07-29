### Kashef Chat

AI chat assistant for Frappe Desk — a floating chat widget that shares
conversation history, system prompt, and tool-calling behavior with the
companion `kashef` mobile app (github.com/karamakcsc/kashef). Conversations
are stored as standard ERPNext `Note` records (see `INTEGRATION_NOTES.md`
for the exact wire format), so a conversation started on one client is
visible and continuable from the other.

Features: native Desk-styled chat panel, mobile-matching welcome state,
searchable conversation history, tool-calling via Frappe Assistant Core
(bounded strictly by the acting user's own permissions), Stop-generating,
per-message edit-and-resend/regenerate/copy/text-to-speech, voice input
with transcription, and rich reply rendering (tables/charts with export to
PDF/Excel/email and save-to-dashboard).

### Prerequisites

- Frappe v16, Python 3.14 (matches this bench's own Frappe version).
- **[Frappe Assistant Core](https://github.com/buildswithpaul/Frappe_Assistant_Core)**
  must already be fetched into this bench (`bench get-app frappe_assistant_core`)
  before installing this app — declared as a `required_apps` dependency in
  `hooks.py`, so `bench install-app kashef_chat` will install it
  automatically if it's already present in the bench, but cannot fetch its
  source for you.
- **`fonts-dejavu-core`** (Debian/Ubuntu apt package) for PDF table export
  with correct Arabic text — declared under `pyproject.toml`'s
  `[deploy.dependencies.apt]` so Frappe Cloud installs it automatically; on
  a self-hosted bench, install it manually:
  ```bash
  sudo apt install fonts-dejavu-core
  ```
  Without it, PDF export still works but Arabic table content renders as
  blank/garbled boxes (see `api/export.py` for why).

### Installation

You can install this app using the [bench](https://github.com/frappe/bench) CLI:

```bash
cd $PATH_TO_YOUR_BENCH
bench get-app frappe_assistant_core   # if not already in this bench
bench get-app $URL_OF_THIS_REPO --branch version-16
bench --site $YOUR_SITE install-app kashef_chat
bench build --app kashef_chat
bench --site $YOUR_SITE migrate
```

All Python dependencies (the `anthropic`/`openai` SDKs, `reportlab` +
`arabic-reshaper` + `python-bidi` for PDF export) are declared in
`pyproject.toml` and installed automatically as part of `bench get-app`/
`bench setup requirements` — nothing needs to be `pip install`ed by hand.

### Post-install configuration (required, per site)

Nothing above configures an actual LLM or voice provider — that's
deliberately never stored as fixture data (it's per-site API key material).
After install, a System Manager must open **Kashef Chat Settings** in the
Desk and:

1. Add at least one row to the **Providers** table (Provider Name, Provider
   Type — Anthropic or OpenAI, Model, API Key). Mark it **Is Enabled**, and
   optionally **Is Default** if you configure more than one.
2. Set **OpenAI API Key (Whisper - voice)** under the **Voice input**
   section if you want voice message input and spoken (TTS) replies to
   work — this is a separate key from the provider row above, since voice
   input/output always calls OpenAI directly regardless of which provider
   is handling the chat conversation itself.

Everything else (`Enable Chat`, `Max Agent Iterations`, the default system
prompt) is already set to sensible defaults by the doctype schema itself
and by the `after_migrate` hook (`setup/seed_defaults.py`), so a fresh
install is otherwise immediately usable once the above two are filled in.

### Contributing

This app uses `pre-commit` for code formatting and linting. Please [install pre-commit](https://pre-commit.com/#installation) and enable it for this repository:

```bash
cd apps/kashef_chat
pre-commit install
```

Pre-commit is configured to use the following tools for checking and formatting your code:

- ruff
- eslint
- prettier
- pyupgrade

See `INTEGRATION_NOTES.md` for the architecture decisions, mobile-app
source references, and debugging history behind every feature in this app.

### License

mit
