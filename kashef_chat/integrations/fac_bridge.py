"""
In-process bridge to Frappe Assistant Core's tool registry.

See INTEGRATION_NOTES.md at the app root for why this calls FAC's
`ToolRegistry` directly instead of going through its MCP/OAuth HTTP endpoint.
"""

import frappe


def _fac_available():
	return "frappe_assistant_core" in frappe.get_installed_apps()


def _user_has_fac_access(user):
	"""Mirrors the same two checks frappe_assistant_core.api.fac_endpoint uses
	to gate its own MCP endpoint, so kashef_chat behaves consistently with FAC."""
	if not _fac_available():
		return False

	try:
		from frappe_assistant_core.utils.permissions import check_assistant_permission
	except ImportError:
		return False

	if not check_assistant_permission(user):
		return False

	return bool(frappe.db.get_value("User", user, "assistant_enabled"))


def fetch_tools(user=None):
	"""Tools available to `user`, normalized to {name, description, input_schema}.

	Returns [] when Frappe Assistant Core is not installed, not enabled for
	this user, or has no tools configured -- the agent loop then falls back
	to plain chat with no tools offered to the LLM.
	"""
	user = user or frappe.session.user

	if not _user_has_fac_access(user):
		return []

	from frappe_assistant_core.core.tool_registry import get_tool_registry

	tools = get_tool_registry().get_available_tools(user)

	return [
		{
			"name": t["name"],
			"description": t.get("description", ""),
			"input_schema": t.get("inputSchema") or {"type": "object", "properties": {}},
		}
		for t in tools
	]


def execute_tool(tool_name, arguments):
	"""Executes as frappe.session.user (FAC reads it internally via frappe.session),
	so FAC's own permission checks apply exactly as they would for any other caller."""
	from frappe_assistant_core.core.tool_registry import get_tool_registry

	return get_tool_registry().execute_tool(tool_name, arguments)
