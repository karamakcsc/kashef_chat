"""Backend for the Collaborate feature: room-based internal messaging
(Direct/Group/Public rooms with attachments and a human typing indicator),
sharing an AI conversation with a colleague or a department, and raising a
request against a department. Deliberately separate from the AI assistant
chat/agent-loop code in api/chat.py/agent.py -- this is plain internal
messaging, no LLM involved.

Rooms replace the older 1:1-only `Kashef Chat Direct Message` model (see
patches/v0_2/migrate_dm_to_rooms.py for the migration and why that old
doctype's table is left in place rather than dropped). Department requests
are unaffected by any of this -- they aren't rooms.
"""

import json
from urllib.parse import urlencode

import frappe
from frappe import _
from frappe.desk.doctype.notification_log.notification_log import enqueue_create_notification
from frappe.utils import get_fullname

from kashef_chat.collaborate import settings as permissions_settings
from kashef_chat.collaborate.department import resolve_department_primary_user, resolve_department_users
from kashef_chat.history import notes_store

ROOM_DOCTYPE = "Kashef Chat Room"
ROOM_MEMBER_DOCTYPE = "Kashef Chat Room Member"
MESSAGE_DOCTYPE = "Kashef Chat Message"
DEPT_REQUEST_DOCTYPE = "Kashef Chat Department Request"


def _validate_user(user, label=None):
	if not user or not frappe.db.exists("User", user):
		frappe.throw(_("{0} was not found").format(label or _("User")))


def _is_member(room, user):
	return bool(frappe.db.exists(ROOM_MEMBER_DOCTYPE, {"room": room, "user": user}))


def _ensure_membership(room, user):
	if _is_member(room, user):
		return
	frappe.get_doc({"doctype": ROOM_MEMBER_DOCTYPE, "room": room, "user": user}).insert(ignore_permissions=True)


def _require_membership(room_doc):
	"""Public rooms are joinable on first view/message, no invite needed;
	Direct/Group require an existing membership row."""
	if room_doc.type == "Public":
		_ensure_membership(room_doc.name, frappe.session.user)
	elif not _is_member(room_doc.name, frappe.session.user):
		frappe.throw(_("You are not a member of this room"), frappe.PermissionError)


def _get_or_create_direct_room(user_a, user_b):
	# A Direct room's membership is exactly {user_a, user_b} -- found by
	# intersecting each user's own room list (a single query can't express
	# "exactly these two members and no one else" cleanly) and filtering
	# the intersection down to Direct rooms, so a Group room the same two
	# users happen to also share together doesn't get mistaken for one.
	a_rooms = set(frappe.get_all(ROOM_MEMBER_DOCTYPE, filters={"user": user_a}, pluck="room"))
	b_rooms = set(frappe.get_all(ROOM_MEMBER_DOCTYPE, filters={"user": user_b}, pluck="room"))
	shared = a_rooms & b_rooms
	if shared:
		existing = frappe.get_all(
			ROOM_DOCTYPE, filters={"name": ["in", list(shared)], "type": "Direct"}, pluck="name"
		)
		if existing:
			return existing[0]

	room = frappe.get_doc({"doctype": ROOM_DOCTYPE, "type": "Direct"}).insert(ignore_permissions=True)
	for user in (user_a, user_b):
		frappe.get_doc({"doctype": ROOM_MEMBER_DOCTYPE, "room": room.name, "user": user}).insert(
			ignore_permissions=True
		)
	return room.name


def _room_link(room_name):
	# Same reasoning as the old _dm_link: Notification Log's own bell
	# dropdown uses `link` verbatim as an <a href>, so this points back
	# into kashef_chat itself (?kashef_room=<room>, read by
	# handle_collab_deep_link in kashef_chat.bundle.js) rather than a raw
	# doctype form the recipient likely can't usefully open.
	return "/app?" + urlencode({"kashef_room": room_name})


def _serialize_message(doc):
	return {
		"name": doc.name,
		"room": doc.room,
		"sender": doc.sender,
		"content": doc.content,
		"attachment": doc.attachment,
		"reference_note": doc.reference_note,
		"creation": str(doc.creation),
	}


def _validate_attachment(file_url):
	rules = permissions_settings.get_attachment_rules()
	if not rules["allow_attachments"]:
		frappe.throw(_("Attachments are not allowed"))

	file_info = frappe.db.get_value(
		"File", {"file_url": file_url}, ["file_size", "file_name"], as_dict=True
	)
	if not file_info:
		frappe.throw(_("Attached file was not found"))

	max_bytes = (rules["max_attachment_size_mb"] or 10) * 1024 * 1024
	if file_info.file_size and file_info.file_size > max_bytes:
		frappe.throw(
			_("Attachment exceeds the maximum size of {0} MB").format(rules["max_attachment_size_mb"])
		)

	if rules["allowed_attachment_types"]:
		name = file_info.file_name or ""
		ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
		if ext not in rules["allowed_attachment_types"]:
			frappe.throw(_("Attachment type .{0} is not allowed").format(ext or "?"))


def _notify_room_message(room, msg):
	members = frappe.get_all(ROOM_MEMBER_DOCTYPE, filters={"room": room.name}, fields=["user", "muted"])
	other_members = [m for m in members if m.user != msg.sender]
	if not other_members:
		return

	base_payload = {
		"room": room.name,
		"name": msg.name,
		"sender": msg.sender,
		"content": msg.content,
		"attachment": msg.attachment,
		"reference_note": msg.reference_note,
		"creation": str(msg.creation),
	}
	for member in other_members:
		# muted is per-recipient (each member mutes a room independently),
		# so it's computed here and folded into that one member's own
		# publish call rather than the frontend needing a second round
		# trip (e.g. list_rooms) just to find out whether to play a sound.
		frappe.publish_realtime(
			"kashef_chat_room_message",
			{**base_payload, "muted": bool(member.muted)},
			user=member.user,
			after_commit=True,
		)

	# Bell-icon notification for Direct/Group (small, invite-only
	# audiences) -- deliberately not for Public rooms, where anyone can
	# join and a per-message notification to every member would be spam
	# (the same reason most chat products don't ping a whole public
	# channel per message, only on an explicit mention -- mentions aren't
	# implemented here, out of scope for this pass).
	if room.type in ("Direct", "Group"):
		subject = (
			_("{0} shared a conversation with you").format(get_fullname(msg.sender))
			if msg.reference_note
			else _("New message from {0}").format(get_fullname(msg.sender))
		)
		enqueue_create_notification(
			[m.user for m in other_members],
			{
				"subject": subject,
				"type": "Alert",
				"document_type": MESSAGE_DOCTYPE,
				"document_name": msg.name,
				"from_user": msg.sender,
				"link": _room_link(room.name),
			},
		)


@frappe.whitelist()
def get_collab_permissions():
	"""Everything the frontend needs to decide what Collaborate UI to show
	for the current user -- Group/Public room creation gates, attachment
	rules, and the voice-input/notification-sound feature switches."""
	return permissions_settings.get_effective_settings()


@frappe.whitelist()
def get_unread_count():
	"""Single combined total for the badge on both the Collaborate header
	icon and the floating launcher button."""
	counts = _unread_counts_breakdown()
	return counts["rooms"] + counts["share"] + counts["department_request"]


@frappe.whitelist()
def get_unread_counts_breakdown():
	"""Per-row counts for the Collaborate menu (Chats / Share this
	conversation / Send request to a department each show their own
	badge) -- same three numbers get_unread_count() itself just sums."""
	return _unread_counts_breakdown()


def _unread_counts_breakdown():
	user = frappe.session.user
	memberships = frappe.get_all(ROOM_MEMBER_DOCTYPE, filters={"user": user}, fields=["room", "last_read"])

	rooms_unread = 0
	share_unread = 0
	for membership in memberships:
		filters = {"room": membership.room, "sender": ["!=", user]}
		if membership.last_read:
			filters["creation"] = [">", membership.last_read]
		unread_messages = frappe.get_all(MESSAGE_DOCTYPE, filters=filters, fields=["reference_note"])
		for msg in unread_messages:
			if msg.reference_note:
				share_unread += 1
			else:
				rooms_unread += 1

	dept_request_unread = frappe.db.count(
		"Notification Log",
		filters={"for_user": user, "document_type": DEPT_REQUEST_DOCTYPE, "read": 0},
	)

	return {"rooms": rooms_unread, "share": share_unread, "department_request": dept_request_unread}


@frappe.whitelist()
def get_latest_department_request_notification():
	"""The most recent unread department-request Notification Log entry for
	the current user -- fetched only when kashef_chat.bundle.js's
	check_new_department_requests() detects the unread count just went up,
	to build a one-line toast (subject already reads "New department
	request: <subject>", set in send_department_request above). Not part of
	get_unread_counts_breakdown() since that's polled far more often than a
	toast is actually needed."""
	rows = frappe.get_all(
		"Notification Log",
		filters={"for_user": frappe.session.user, "document_type": DEPT_REQUEST_DOCTYPE, "read": 0},
		fields=["subject", "document_name"],
		order_by="creation desc",
		limit_page_length=1,
	)
	return rows[0] if rows else None


@frappe.whitelist()
def mark_department_notifications_read():
	"""Called when the user opens "Send request to a department" -- the
	closest thing to "opening the relevant item" that exists for department
	requests, since there's no dedicated per-request screen (see
	list_my_department_requests's docstring)."""
	frappe.db.set_value(
		"Notification Log",
		{"for_user": frappe.session.user, "document_type": DEPT_REQUEST_DOCTYPE, "read": 0},
		"read",
		1,
	)


# --------------------------------------------------------------- rooms


@frappe.whitelist()
def list_rooms(room_type=None):
	"""Rooms visible to the current user -- their own Direct/Group rooms
	plus every Public room (joined or not), thanks to
	room_permission_query_conditions already scoping frappe.get_list this
	way. Enriched per-row with unread_count/muted (only for rooms already
	joined -- an unvisited Public room shows no unread badge rather than a
	misleading "every message ever posted" count) and, for Direct rooms,
	the other participant's identity."""
	filters = {}
	if room_type in ("Direct", "Group", "Public"):
		filters["type"] = room_type

	rooms = frappe.get_list(
		ROOM_DOCTYPE,
		filters=filters,
		fields=["name", "room_name", "type", "last_message", "last_activity"],
		order_by="last_activity desc",
		limit_page_length=200,
	)
	if not rooms:
		return []

	user = frappe.session.user
	room_names = [r.name for r in rooms]
	memberships = frappe.get_all(
		ROOM_MEMBER_DOCTYPE,
		filters={"room": ["in", room_names]},
		fields=["room", "user", "last_read", "muted"],
	)
	members_by_room = {}
	for membership in memberships:
		members_by_room.setdefault(membership.room, []).append(membership)

	result = []
	for room in rooms:
		room_members = members_by_room.get(room.name, [])
		my_membership = next((m for m in room_members if m.user == user), None)

		other_user = None
		if room.type == "Direct":
			other = next((m for m in room_members if m.user != user), None)
			other_user = other.user if other else None

		unread_count = 0
		if my_membership:
			msg_filters = {"room": room.name, "sender": ["!=", user]}
			if my_membership.last_read:
				msg_filters["creation"] = [">", my_membership.last_read]
			unread_count = frappe.db.count(MESSAGE_DOCTYPE, filters=msg_filters)

		result.append(
			{
				"name": room.name,
				"type": room.type,
				"room_name": room.room_name,
				"other_user": other_user,
				"last_message": room.last_message,
				"last_activity": str(room.last_activity) if room.last_activity else None,
				"unread_count": unread_count,
				"muted": bool(my_membership.muted) if my_membership else False,
				"is_member": bool(my_membership),
				"member_count": len(room_members),
			}
		)

	return result


@frappe.whitelist()
def create_direct_room(other_user):
	_validate_user(other_user, _("Colleague"))
	if other_user == frappe.session.user:
		frappe.throw(_("You cannot start a conversation with yourself"))
	return {"name": _get_or_create_direct_room(frappe.session.user, other_user)}


@frappe.whitelist()
def create_group_room(room_name, members=None):
	if not permissions_settings.user_can_create_group_rooms():
		frappe.throw(_("You do not have permission to create Group rooms"), frappe.PermissionError)

	room_name = (room_name or "").strip()
	if not room_name:
		frappe.throw(_("Room name is required"))

	members = json.loads(members) if isinstance(members, str) else (members or [])
	member_users = {frappe.session.user}
	for member in members:
		_validate_user(member, _("Member"))
		member_users.add(member)

	room = frappe.get_doc({"doctype": ROOM_DOCTYPE, "type": "Group", "room_name": room_name}).insert(
		ignore_permissions=True
	)
	for user in member_users:
		frappe.get_doc({"doctype": ROOM_MEMBER_DOCTYPE, "room": room.name, "user": user}).insert(
			ignore_permissions=True
		)

	return {"name": room.name}


@frappe.whitelist()
def create_public_room(room_name):
	if not permissions_settings.user_can_create_public_rooms():
		frappe.throw(_("You do not have permission to create Public rooms"), frappe.PermissionError)

	room_name = (room_name or "").strip()
	if not room_name:
		frappe.throw(_("Room name is required"))

	room = frappe.get_doc({"doctype": ROOM_DOCTYPE, "type": "Public", "room_name": room_name}).insert(
		ignore_permissions=True
	)
	_ensure_membership(room.name, frappe.session.user)
	return {"name": room.name}


@frappe.whitelist()
def get_room_messages(room_name):
	room = frappe.get_doc(ROOM_DOCTYPE, room_name)
	room.check_permission("read")
	_require_membership(room)

	messages = frappe.get_all(
		MESSAGE_DOCTYPE,
		filters={"room": room.name},
		fields=["name", "sender", "content", "attachment", "reference_note", "creation"],
		order_by="creation asc",
		limit_page_length=500,
	)

	my_membership = frappe.db.get_value(
		ROOM_MEMBER_DOCTYPE, {"room": room.name, "user": frappe.session.user}, ["name", "muted"], as_dict=True
	)
	if my_membership:
		frappe.db.set_value(ROOM_MEMBER_DOCTYPE, my_membership.name, "last_read", frappe.utils.now_datetime())

	members = frappe.get_all(ROOM_MEMBER_DOCTYPE, filters={"room": room.name}, pluck="user")

	return {
		"name": room.name,
		"type": room.type,
		"room_name": room.room_name,
		"members": members,
		"muted": bool(my_membership.muted) if my_membership else False,
		"messages": messages,
	}


@frappe.whitelist()
def send_room_message(room_name, content=None, attachment=None, reference_note=None):
	room = frappe.get_doc(ROOM_DOCTYPE, room_name)
	room.check_permission("read")
	_require_membership(room)

	content = (content or "").strip()
	attachment = (attachment or "").strip()
	if not content and not attachment:
		frappe.throw(_("Message cannot be empty"))

	if attachment:
		_validate_attachment(attachment)

	msg = frappe.get_doc(
		{
			"doctype": MESSAGE_DOCTYPE,
			"room": room.name,
			"sender": frappe.session.user,
			"content": content,
			"attachment": attachment or None,
			"reference_note": reference_note or None,
		}
	).insert(ignore_permissions=True)

	now = frappe.utils.now_datetime()
	preview = content or (_("Shared a conversation") if reference_note else (_("📎 Attachment") if attachment else ""))
	frappe.db.set_value(ROOM_DOCTYPE, room.name, {"last_message": preview[:140], "last_activity": now})
	frappe.db.set_value(ROOM_MEMBER_DOCTYPE, {"room": room.name, "user": frappe.session.user}, "last_read", now)

	_notify_room_message(room, msg)

	return _serialize_message(msg)


@frappe.whitelist()
def set_room_muted(room_name, muted):
	if not _is_member(room_name, frappe.session.user):
		frappe.throw(_("You are not a member of this room"), frappe.PermissionError)
	frappe.db.set_value(
		ROOM_MEMBER_DOCTYPE,
		{"room": room_name, "user": frappe.session.user},
		"muted",
		1 if frappe.utils.cint(muted) else 0,
	)


@frappe.whitelist()
def notify_typing(room_name):
	"""Fires once per call -- debouncing/timeout-clearing is the frontend's
	job (see kashef_chat.bundle.js), this just relays "X is typing" to
	every other member of the room right now. Targets each member
	individually via frappe.publish_realtime(..., user=member) rather than
	a Socket.IO broadcast room, reusing the same targeted-publish pattern
	already proven for kashef_chat_room_message/kashef_chat_dm elsewhere in
	this file."""
	if not _is_member(room_name, frappe.session.user):
		return
	members = frappe.get_all(ROOM_MEMBER_DOCTYPE, filters={"room": room_name}, pluck="user")
	for member in members:
		if member == frappe.session.user:
			continue
		frappe.publish_realtime(
			"kashef_chat_typing", {"room": room_name, "user": frappe.session.user}, user=member
		)


# ------------------------------------------------- share this conversation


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

	room_name = _get_or_create_direct_room(frappe.session.user, target_user)
	return send_room_message(room_name, content=(note or "").strip(), reference_note=session_name)


@frappe.whitelist()
def get_shared_conversation(message_name):
	# frappe.get_doc + the message_has_permission hook (hooks.py) already
	# restrict this to members of the message's own room (or a System
	# Manager) -- no separate check needed here.
	doc = frappe.get_doc(MESSAGE_DOCTYPE, message_name)
	doc.check_permission("read")

	if not doc.reference_note:
		frappe.throw(_("This message has no shared conversation"))

	return notes_store.get_session_raw(doc.reference_note)


# --------------------------------------------------------- department requests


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
