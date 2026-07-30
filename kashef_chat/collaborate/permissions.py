"""Row-level visibility for the Collaborate doctypes. All of them grant the
`All` role a broad read/write/create at the DocType-permission level (so the
usual `frappe.get_list`/`frappe.get_doc` permission gate doesn't reject
everyone up front) and narrow it down per-row here -- same two-hook pattern
`frappe.desk.doctype.notification_log` itself uses for "only see your own
notifications" (get_permission_query_conditions for list views/reports,
has_permission for single-doc reads/writes).

`direct_message_*`/`department_request_*` are the original DM-only model's
hooks -- kept as-is even though the DM-only doctype is no longer written to
by any code (superseded by the room-based model below): its table is
deliberately left in place rather than dropped as part of that migration
(see patches/v0_2/migrate_dm_to_rooms.py's own docstring for why), so its
permission hooks stay wired too rather than leaving an unscoped, unused
doctype sitting around.
"""

import frappe

from kashef_chat.collaborate.department import resolve_department_users


def _is_system_manager(user):
	return user == "Administrator" or "System Manager" in frappe.get_roles(user)


def direct_message_permission_query_conditions(user=None):
	user = user or frappe.session.user
	if _is_system_manager(user):
		return ""

	# SECURITY: value MUST pass through frappe.db.escape() before interpolation here -- do not remove
	user_esc = frappe.db.escape(user)
	return (
		f"(`tabKashef Chat Direct Message`.sender = {user_esc}"
		f" or `tabKashef Chat Direct Message`.recipient = {user_esc})"
	)


def direct_message_has_permission(doc, user=None, ptype=None):
	user = user or frappe.session.user
	if _is_system_manager(user):
		return True
	# This doctype is superseded by the room-based model (see this module's
	# docstring) -- no current code path writes to it, so it should no
	# longer accept new writes/creates/deletes from anyone but a System
	# Manager, even though the DocType-level grant for role "All" was also
	# tightened to read-only. Kept as a second layer here rather than
	# relying on the DocType permission alone, matching this file's own
	# established two-hook pattern. Historical read access (sender/
	# recipient of an old thread) is unchanged.
	if ptype in ("write", "delete", "create"):
		return False
	return user in (doc.sender, doc.recipient)


def department_request_permission_query_conditions(user=None):
	user = user or frappe.session.user
	if _is_system_manager(user):
		return ""

	# SECURITY: value MUST pass through frappe.db.escape() before interpolation here -- do not remove
	user_esc = frappe.db.escape(user)
	return (
		f"(`tabKashef Chat Department Request`.raised_by = {user_esc}"
		f" or `tabKashef Chat Department Request`.department in ("
		f"  select department from `tabEmployee`"
		f"  where user_id = {user_esc} and ifnull(department, '') != ''"
		f"))"
	)


def department_request_has_permission(doc, user=None, ptype=None):
	user = user or frappe.session.user
	if _is_system_manager(user):
		return True
	# Any user in the target department may READ a request addressed to
	# their department (existing design, unchanged below) -- but only the
	# person who actually raised it may WRITE/DELETE it, e.g. a colleague
	# in the same department editing/removing someone else's request.
	if ptype in ("write", "delete"):
		return doc.raised_by == user
	if doc.raised_by == user:
		return True
	return user in resolve_department_users(doc.department)


# --------------------------------------------------------------- rooms


def _is_room_member(room, user):
	return bool(frappe.db.exists("Kashef Chat Room Member", {"room": room, "user": user}))


def _is_public_room(room):
	return frappe.db.get_value("Kashef Chat Room", room, "type") == "Public"


def room_permission_query_conditions(user=None):
	"""Public rooms are listable by anyone; Direct/Group rooms only by their
	own members."""
	user = user or frappe.session.user
	if _is_system_manager(user):
		return ""

	# SECURITY: value MUST pass through frappe.db.escape() before interpolation here -- do not remove
	user_esc = frappe.db.escape(user)
	return (
		f"(`tabKashef Chat Room`.type = 'Public'"
		f" or `tabKashef Chat Room`.name in ("
		f"  select room from `tabKashef Chat Room Member` where user = {user_esc}"
		f"))"
	)


def room_has_permission(doc, user=None, ptype=None):
	user = user or frappe.session.user
	if _is_system_manager(user):
		return True
	if doc.type == "Public":
		return True
	return _is_room_member(doc.name, user)


def room_member_permission_query_conditions(user=None):
	"""A membership row is visible to: the member themself, anyone who
	shares that room (so participants can see who else is in it), or
	anyone at all if the room is Public."""
	user = user or frappe.session.user
	if _is_system_manager(user):
		return ""

	# SECURITY: value MUST pass through frappe.db.escape() before interpolation here -- do not remove
	user_esc = frappe.db.escape(user)
	return (
		f"(`tabKashef Chat Room Member`.user = {user_esc}"
		f" or `tabKashef Chat Room Member`.room in ("
		f"  select room from `tabKashef Chat Room Member` where user = {user_esc}"
		f")"
		f" or `tabKashef Chat Room Member`.room in ("
		f"  select name from `tabKashef Chat Room` where type = 'Public'"
		f"))"
	)


def room_member_has_permission(doc, user=None, ptype=None):
	user = user or frappe.session.user
	if _is_system_manager(user):
		return True
	# Any current room member may READ another member's row (needed to see
	# who else is in the room) -- but only the row's own user may WRITE/
	# DELETE it, e.g. leaving/muting is a per-member action, not something
	# any fellow member should be able to do to someone else's row.
	if ptype in ("write", "delete"):
		return doc.user == user
	if doc.user == user:
		return True
	if _is_public_room(doc.room):
		return True
	return _is_room_member(doc.room, user)


def message_permission_query_conditions(user=None):
	user = user or frappe.session.user
	if _is_system_manager(user):
		return ""

	# SECURITY: value MUST pass through frappe.db.escape() before interpolation here -- do not remove
	user_esc = frappe.db.escape(user)
	return (
		f"(`tabKashef Chat Message`.room in ("
		f"  select room from `tabKashef Chat Room Member` where user = {user_esc}"
		f")"
		f" or `tabKashef Chat Message`.room in ("
		f"  select name from `tabKashef Chat Room` where type = 'Public'"
		f"))"
	)


def message_has_permission(doc, user=None, ptype=None):
	user = user or frappe.session.user
	if _is_system_manager(user):
		return True
	# Any current room member may READ a message (existing design, unchanged
	# below) -- but only the message's own sender may WRITE/DELETE it, e.g.
	# a fellow room member editing/removing someone else's message.
	if ptype in ("write", "delete"):
		return doc.sender == user
	if _is_public_room(doc.room):
		return True
	return _is_room_member(doc.room, user)
