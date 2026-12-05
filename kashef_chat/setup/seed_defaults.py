import frappe

from kashef_chat.setup import default_settings, defaults


def apply_defaults():
	"""after_install and after_migrate: fill what is empty with the defaults
	(setup/default_settings.py) and add the missing Providers rows. A value a
	site has is never changed, so running it again changes nothing."""
	changed = defaults.apply(default_settings.spec())
	if any(changed.values()):
		frappe.logger("kashef_chat").info(f"Kashef Chat defaults filled: {changed}")
	return changed


def seed_system_prompt():
	"""Kept for callers of the old hook name: the prompt is one of the defaults."""
	return apply_defaults()
