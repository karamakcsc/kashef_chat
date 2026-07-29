import frappe

from kashef_chat.default_system_prompt import DEFAULT_SYSTEM_PROMPT


def seed_system_prompt():
	"""Runs on every migrate. Only fills the field if it's still empty, so an
	admin's edits are never overwritten."""
	settings = frappe.get_single("Kashef Chat Settings")
	if not settings.system_prompt:
		settings.system_prompt = DEFAULT_SYSTEM_PROMPT
		settings.save(ignore_permissions=True)
