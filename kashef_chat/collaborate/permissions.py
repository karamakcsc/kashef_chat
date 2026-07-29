"""Row-level visibility for the two Collaborate doctypes. Both grant the
`All` role a broad read/write/create at the DocType-permission level (so the
usual `frappe.get_list`/`frappe.get_doc` permission gate doesn't reject
everyone up front) and narrow it down per-row here -- same two-hook pattern
`frappe.desk.doctype.notification_log` itself uses for "only see your own
notifications" (get_permission_query_conditions for list views/reports,
has_permission for single-doc reads/writes).
"""

import frappe

from kashef_chat.collaborate.department import resolve_department_users


def _is_system_manager(user):
	return user == "Administrator" or "System Manager" in frappe.get_roles(user)


def direct_message_permission_query_conditions(user=None):
	user = user or frappe.session.user
	if _is_system_manager(user):
		return ""

	user_esc = frappe.db.escape(user)
	return (
		f"(`tabKashef Chat Direct Message`.sender = {user_esc}"
		f" or `tabKashef Chat Direct Message`.recipient = {user_esc})"
	)


def direct_message_has_permission(doc, user=None, permission_type=None):
	user = user or frappe.session.user
	if _is_system_manager(user):
		return True
	return user in (doc.sender, doc.recipient)


def department_request_permission_query_conditions(user=None):
	user = user or frappe.session.user
	if _is_system_manager(user):
		return ""

	user_esc = frappe.db.escape(user)
	return (
		f"(`tabKashef Chat Department Request`.raised_by = {user_esc}"
		f" or `tabKashef Chat Department Request`.department in ("
		f"  select department from `tabEmployee`"
		f"  where user_id = {user_esc} and ifnull(department, '') != ''"
		f"))"
	)


def department_request_has_permission(doc, user=None, permission_type=None):
	user = user or frappe.session.user
	if _is_system_manager(user):
		return True
	if doc.raised_by == user:
		return True
	return user in resolve_department_users(doc.department)
