# Copyright (c) 2026, KCSC and contributors
"""Who sees Kashef Chat on the Apps menu and the apps screen."""

import frappe


def has_app_permission() -> bool:
	"""Desk users only, the same line erpnext draws for its own entry.

	Not whitelisted: frappe calls it through the `has_permission` key of
	`add_to_apps_screen` while it builds the apps list. It only decides
	whether the entry is shown. Every link behind it (rooms, settings,
	permissions) still checks the user's own doctype permissions, so it
	cannot widen what anyone can open.

	It deliberately does not read `Chat Access Roles` / `Enable Chat`: those
	gate the floating chat widget, while this workspace is also where a
	System Manager turns the chat on, so hiding it with the widget would
	hide the switch that brings the widget back.
	"""
	user = frappe.session.user
	if user == "Administrator":
		return True
	return frappe.get_cached_value("User", user, "user_type") == "System User"
