"""Backend for the Collaborate feature: direct messages between colleagues,
sharing an AI conversation with a colleague or a department, and raising a
request against a department. Deliberately separate from the AI assistant
chat/agent-loop code in api/chat.py/agent.py -- this is plain internal
messaging, no LLM involved.
"""

from urllib.parse import urlencode

import frappe
from frappe import _
from frappe.desk.doctype.notification_log.notification_log import enqueue_create_notification
from frappe.utils import get_fullname

from kashef_chat.collaborate.department import resolve_department_primary_user, resolve_department_users
from kashef_chat.history import notes_store

DM_DOCTYPE = "Kashef Chat Direct Message"
DEPT_REQUEST_DOCTYPE = "Kashef Chat Department Request"


def _validate_user(user, label=None):
	if not user or not frappe.db.exists("User", user):
		frappe.throw(_("{0} was not found").format(label or _("User")))


def _serialize_message(doc):
	return {
		"name": doc.name,
		"sender": doc.sender,
		"recipient": doc.recipient,
		"content": doc.content,
		"reference_note": doc.reference_note,
		"read": doc.read,
		"creation": str(doc.creation),
	}


def _dm_link(other_user):
	# Frappe's bell-icon dropdown uses Notification Log.link verbatim as an
	# <a href> (frappe/public/js/frappe/ui/notifications/notifications.js) --
	# pointing it at the raw doctype form would land the recipient on a Desk
	# form they likely can't even open a useful view of. /app is a valid
	# Desk route on any site and kashef_chat's own init() (see
	# handle_collab_deep_link in kashef_chat.bundle.js) reads this query
	# param on load and opens the right thread directly instead.
	return "/app?" + urlencode({"kashef_dm": other_user})


def _notify_new_message(doc, is_share=False):
	# Live "new message" signal for an already-open panel -- separate from
	# the bell-icon Notification Log below, since a DM is a live
	# conversation the recipient may have open right now, not a
	# fire-and-forget alert.
	frappe.publish_realtime(
		"kashef_chat_dm",
		{
			"name": doc.name,
			"sender": doc.sender,
			"content": doc.content,
			"reference_note": doc.reference_note,
			"creation": str(doc.creation),
		},
		user=doc.recipient,
		after_commit=True,
	)

	# Persistent bell-icon notification too -- covers the recipient not
	# having kashef_chat open (or not even being in Desk) right now, when a
	# realtime push alone would go unseen.
	subject = (
		_("{0} shared a conversation with you").format(get_fullname(doc.sender))
		if is_share
		else _("New message from {0}").format(get_fullname(doc.sender))
	)
	enqueue_create_notification(
		[doc.recipient],
		{
			"subject": subject,
			"type": "Alert",
			"document_type": DM_DOCTYPE,
			"document_name": doc.name,
			"from_user": doc.sender,
			"link": _dm_link(doc.sender),
		},
	)


@frappe.whitelist()
def get_unread_count():
	"""Single combined total for the badge on both the Collaborate header
	icon and the floating launcher button. Direct messages already cover
	"unseen shared conversations" too -- sharing a conversation creates a
	Kashef Chat Direct Message like any other DM (see share_conversation),
	so no separate count is needed for it. Department requests have no
	`read`/seen field of their own (no per-request detail screen exists in
	the widget to mark one from -- a known, documented limitation), so
	that side of the count reuses the bell-icon Notification Log's own
	`read` flag instead of inventing new schema -- counting only Alert
	notifications for this doctype, not the DM notifications also enqueued
	elsewhere, so a single incoming DM is never counted twice (once as an
	unread Direct Message, once as its own Notification Log entry)."""
	counts = _unread_counts_breakdown()
	return counts["dm"] + counts["share"] + counts["department_request"]


@frappe.whitelist()
def get_unread_counts_breakdown():
	"""Per-row counts for the Collaborate menu (Message a colleague / Share
	this conversation / Send request to a department each show their own
	badge) -- same three numbers get_unread_count() itself just sums."""
	return _unread_counts_breakdown()


def _unread_counts_breakdown():
	user = frappe.session.user

	# One query, split in Python by whether reference_note is set --
	# avoids relying on SQL NULL-vs-empty-string filter semantics for a
	# Link field that may be stored as either depending on how the row was
	# created (same reasoning `list_dm_threads` already applies).
	dm_rows = frappe.get_all(DM_DOCTYPE, filters={"recipient": user, "read": 0}, fields=["reference_note"])
	dm_unread = sum(1 for r in dm_rows if not r.reference_note)
	share_unread = sum(1 for r in dm_rows if r.reference_note)

	dept_request_unread = frappe.db.count(
		"Notification Log",
		filters={
			"for_user": user,
			"document_type": DEPT_REQUEST_DOCTYPE,
			"read": 0,
		},
	)

	return {"dm": dm_unread, "share": share_unread, "department_request": dept_request_unread}


@frappe.whitelist()
def mark_department_notifications_read():
	"""Called when the user opens "Send request to a department" -- the
	closest thing to "opening the relevant item" that exists for department
	requests, since there's no dedicated per-request screen (see
	get_unread_count's docstring)."""
	frappe.db.set_value(
		"Notification Log",
		{"for_user": frappe.session.user, "document_type": DEPT_REQUEST_DOCTYPE, "read": 0},
		"read",
		1,
	)


@frappe.whitelist()
def list_dm_threads():
	"""One row per conversation partner, most-recently-active first -- the
	inbox list "Message a colleague" now shows before falling through to the
	search-for-a-person screen. Grouped in Python rather than SQL GROUP BY:
	message volume here is plain internal chat, not a scale that needs it,
	and this keeps the "who's the other participant" logic (sender vs
	recipient, from the current user's point of view) simple and obviously
	correct rather than clever.
	"""
	user = frappe.session.user
	rows = frappe.get_all(
		DM_DOCTYPE,
		or_filters=[["sender", "=", user], ["recipient", "=", user]],
		fields=["name", "sender", "recipient", "content", "reference_note", "read", "creation"],
		order_by="creation asc",
	)

	threads = {}
	for row in rows:
		other_user = row.recipient if row.sender == user else row.sender
		preview = row.content or (_("Shared a conversation") if row.reference_note else "")
		thread = threads.setdefault(other_user, {"other_user": other_user, "unread_count": 0})
		thread["last_message"] = preview
		thread["last_creation"] = str(row.creation)
		if row.recipient == user and not row.read:
			thread["unread_count"] += 1

	return sorted(threads.values(), key=lambda t: t["last_creation"], reverse=True)


@frappe.whitelist()
def get_thread(other_user):
	_validate_user(other_user, _("Colleague"))
	user = frappe.session.user

	messages = frappe.get_all(
		DM_DOCTYPE,
		filters=[
			["sender", "in", [user, other_user]],
			["recipient", "in", [user, other_user]],
		],
		fields=["name", "sender", "recipient", "content", "reference_note", "read", "creation"],
		order_by="creation asc",
	)

	unread_names = [m.name for m in messages if m.recipient == user and not m.read]
	if unread_names:
		frappe.db.set_value(DM_DOCTYPE, {"name": ["in", unread_names]}, "read", 1)

	return messages


@frappe.whitelist()
def send_direct_message(recipient, content):
	_validate_user(recipient, _("Recipient"))
	content = (content or "").strip()
	if not content:
		frappe.throw(_("Message cannot be empty"))

	doc = frappe.get_doc(
		{
			"doctype": DM_DOCTYPE,
			"sender": frappe.session.user,
			"recipient": recipient,
			"content": content,
		}
	).insert(ignore_permissions=True)

	_notify_new_message(doc)
	return _serialize_message(doc)


@frappe.whitelist()
def share_conversation(session_name, recipient_type, recipient, note=None):
	if recipient_type not in ("User", "Department"):
		frappe.throw(_("Invalid recipient type"))

	# Confirms the sharer actually owns this session (or is a System
	# Manager) -- the same check open_session/History already relies on.
	notes_store.get_session(session_name, frappe.session.user)

	if recipient_type == "User":
		_validate_user(recipient, _("Recipient"))
		target_user = recipient
	else:
		if not frappe.db.exists("Department", recipient):
			frappe.throw(_("Department {0} was not found").format(recipient))
		target_user = resolve_department_primary_user(recipient)
		if not target_user:
			frappe.throw(
				_("Department {0} has no linked employee with a user account to receive this").format(
					recipient
				)
			)

	if target_user == frappe.session.user:
		frappe.throw(_("You cannot share a conversation with yourself"))

	doc = frappe.get_doc(
		{
			"doctype": DM_DOCTYPE,
			"sender": frappe.session.user,
			"recipient": target_user,
			"content": (note or "").strip(),
			"reference_note": session_name,
		}
	).insert(ignore_permissions=True)

	_notify_new_message(doc, is_share=True)
	return _serialize_message(doc)


@frappe.whitelist()
def get_shared_conversation(message_name):
	# frappe.get_doc + the direct_message_has_permission hook (hooks.py)
	# already restrict this to the message's own sender/recipient (or a
	# System Manager) -- no separate check needed here.
	doc = frappe.get_doc(DM_DOCTYPE, message_name)
	doc.check_permission("read")

	if not doc.reference_note:
		frappe.throw(_("This message has no shared conversation"))

	return notes_store.get_session_raw(doc.reference_note)


@frappe.whitelist()
def list_my_department_requests():
	"""Requests relevant to the current user -- ones they raised themselves,
	or ones addressed to a department they belong to (via Employee
	membership, see collaborate/department.py), or every request if they're
	a System Manager. Uses `frappe.get_list` (permission-respecting, unlike
	`get_all`) precisely so it doesn't need to duplicate that "who can see
	this" logic -- it's already exactly what
	`department_request_permission_query_conditions` (hooks.py) computes
	for row-level visibility, so the same query condition does the
	filtering here for free.
	"""
	return frappe.get_list(
		DEPT_REQUEST_DOCTYPE,
		fields=["name", "subject", "department", "status", "raised_by", "creation"],
		order_by="creation desc",
		limit_page_length=100,
	)


@frappe.whitelist()
def send_department_request(department, subject, message):
	if not frappe.db.exists("Department", department):
		frappe.throw(_("Department {0} was not found").format(department))

	subject = (subject or "").strip()
	message = (message or "").strip()
	if not subject or not message:
		frappe.throw(_("Subject and message are required"))

	doc = frappe.get_doc(
		{
			"doctype": DEPT_REQUEST_DOCTYPE,
			"department": department,
			"subject": subject,
			"message": message,
			"raised_by": frappe.session.user,
		}
	).insert(ignore_permissions=True)

	recipients = [u for u in resolve_department_users(department) if u != frappe.session.user]
	if recipients:
		enqueue_create_notification(
			recipients,
			{
				"subject": _("New department request: {0}").format(subject),
				"type": "Alert",
				"document_type": doc.doctype,
				"document_name": doc.name,
				"from_user": frappe.session.user,
				# There's no dedicated "view this request" screen in the
				# widget (out of scope for this feature) -- opening the
				# Collaborate menu at least lands the recipient inside
				# kashef_chat itself rather than the raw doctype form.
				"link": "/app?" + urlencode({"kashef_collab": "1"}),
			},
		)

	return {"name": doc.name}
