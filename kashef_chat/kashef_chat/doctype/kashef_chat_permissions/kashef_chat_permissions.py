import frappe
from frappe.model.document import Document


class KashefChatPermissions(Document):
	pass


@frappe.whitelist()
def get_assistant_status():
	"""Read-only status for the "ERP Data Access" section -- reports on
	Frappe Assistant Core's own per-user `assistant_enabled` flag (the same
	field `integrations/fac_bridge.py` checks for every tool call) without
	duplicating or overriding FAC's own permission model in any way."""
	total_enabled_users = frappe.db.count("User", {"enabled": 1})
	assistant_enabled_users = frappe.db.count("User", {"enabled": 1, "assistant_enabled": 1})
	return {
		"assistant_enabled_users": assistant_enabled_users,
		"total_enabled_users": total_enabled_users,
	}
