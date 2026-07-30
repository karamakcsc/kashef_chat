import frappe

from kashef_chat.default_system_prompt import DEFAULT_SYSTEM_PROMPT


def execute():
	"""`Kashef Chat Settings.system_prompt` used to be a "Text Editor" (rich-
	text/HTML) fieldtype -- now "Code" (plain text, see this patch's own
	trigger and kashef_chat_settings.json). Any time the settings doctype
	was opened and saved in the Desk UI (even without touching this field --
	a Single-doctype save re-saves every field), the rich-text editor's HTML
	sanitizer silently stripped every <tag>-shaped instruction the prompt
	depends on (<open_document ...>, <chart>, <exact_name>, etc.) and
	escaped "&" to "&amp;" -- with no error, no warning, nothing visibly
	wrong in the Desk UI itself. Confirmed against real data on this site:
	the stored prompt was missing every single one of its <open_document>/
	<chart> examples, which is exactly why the assistant had never actually
	been shown the correct tag format and started improvising one instead
	(see INTEGRATION_NOTES.md's "Inline document card" section for the full
	bug report this traces back to).

	A missing "<open_document" substring is used as the corruption signal
	rather than any hash/version comparison -- every legitimate
	kashef_chat prompt documents that tag, corrupted or hand-edited alike,
	so its absence reliably means this HTML-sanitization happened (or the
	field is empty) without risking overwriting a genuine customization
	that happens to still mention it.
	"""
	frappe.reload_doc("kashef_chat", "doctype", "kashef_chat_settings")

	settings = frappe.get_single("Kashef Chat Settings")
	prompt = settings.system_prompt or ""

	if "<open_document" not in prompt:
		settings.system_prompt = DEFAULT_SYSTEM_PROMPT
		settings.save(ignore_permissions=True)
		frappe.logger("kashef_chat").info(
			"Kashef Chat Settings.system_prompt was corrupted (HTML-sanitized by the old "
			"Text Editor fieldtype) -- reset to the current default."
		)
