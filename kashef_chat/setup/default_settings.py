"""What a new site's Kashef Chat Settings and Kashef Chat Permissions start
with (setup/defaults.py applies and checks them). The Providers rows come
without a key: a person adds the keys (INSTALL.md), and until then a call
through a row says which key is missing (llm/factory.MissingAPIKey)."""

from kashef_chat.default_system_prompt import DEFAULT_SYSTEM_PROMPT

SETTINGS = "Kashef Chat Settings"
PERMISSIONS = "Kashef Chat Permissions"

# The chat runs on gpt-5-mini; attachments are read by gpt-4.1-mini (the
# benchmark in CLAUDE.md, "Which model reads files"); "Claude Reader" is the
# reader kashef_reconciliation uses (its settings name this row).
PROVIDERS = [
	{"provider_name": "gpt-5-mini", "provider_type": "OpenAI", "model": "gpt-5-mini", "is_default": 1, "is_enabled": 1},
	{"provider_name": "OpenAI File Reader", "provider_type": "OpenAI", "model": "gpt-4.1-mini", "is_default": 0, "is_enabled": 1},
	{"provider_name": "Claude Reader", "provider_type": "Anthropic", "model": "claude-sonnet-5-5", "is_default": 0, "is_enabled": 1},
]

CHAT_FIELDS = {
	"enable_chat": 1,
	"allow_user_provider_choice": 0,
	"file_reading_provider": "OpenAI File Reader",
	"max_agent_iterations": 20,
	"system_prompt": DEFAULT_SYSTEM_PROMPT,
}

PERMISSION_FIELDS = {
	"allow_attachments": 1,
	"max_attachment_size_mb": 10,
	"allowed_attachment_types": "pdf,png,jpg,jpeg,xlsx",
	"enable_voice_input": 1,
	"enable_notification_sounds": 1,
}


def spec():
	return [
		{
			"type": "single",
			"doctype": SETTINGS,
			"fields": CHAT_FIELDS,
			# Empty File Reading Provider = the chat's own provider reads files.
			"keep_empty": ["file_reading_provider"],
			# Added once (install, or the v0_5 patch on older sites) when no row
			# of that name exists; a row the site has is never changed, and a
			# row it deleted is not added back by later migrates.
			"tables": {"providers": {"key": "provider_name", "rows": PROVIDERS, "mode": "missing", "install_only": True}},
			# validate() rejects a File Reading Provider that isn't a row.
			"row_refs": {"file_reading_provider": {"table": "providers", "key": "provider_name"}},
		},
		{
			"type": "single",
			"doctype": PERMISSIONS,
			"fields": PERMISSION_FIELDS,
			# "All" = everyone, the same as an empty list (collaborate/settings.py);
			# filled only while the list is empty, so a site's own roles stay.
			"tables": {"chat_access_roles": {"key": "role", "rows": [{"role": "All"}], "mode": "empty"}},
		},
		{"type": "desktop_icons", "app": "kashef_chat"},
	]
