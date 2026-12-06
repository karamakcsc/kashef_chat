import frappe

from kashef_chat.setup import default_settings, defaults


def apply_defaults(install=False):
	"""after_migrate: fill what is empty with the defaults
	(setup/default_settings.py). A value a site has is never changed, so
	running it again changes nothing. The Providers rows are added only with
	install=True: after_install, and once for older sites by
	patches/v0_5/add_default_providers. A row a site deleted is not added back."""
	changed = defaults.apply(default_settings.spec(), install=install)
	if any(changed.values()):
		frappe.logger("kashef_chat").info(f"Kashef Chat defaults filled: {changed}")
	return changed


def apply_install_defaults():
	"""after_install: every default, the Providers rows included."""
	return apply_defaults(install=True)


def seed_system_prompt():
	"""Kept for callers of the old hook name: the prompt is one of the defaults."""
	return apply_defaults()
