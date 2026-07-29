"""Migrates the old 1:1-only `Kashef Chat Direct Message` model into the new
room-based model (`Kashef Chat Room` / `Kashef Chat Room Member` /
`Kashef Chat Message`).

Deliberately additive, not destructive: the old doctype's files and table
are left in place (unused by any code from this point on) rather than
dropped here. A schema-replacement patch that also deletes the source data
in the same step has no way back if something about the conversion turns
out wrong after the fact; leaving the old table as inert legacy data costs
nothing and means this can be safely re-verified against the original
records at any time, indefinitely, before anyone decides to clean it up
by hand.

For every old Direct Message, finds-or-creates a Direct Kashef Chat Room
for that sender/recipient pair (with Room Member rows for both), then
copies the message across. Read-state is reconstructed rather than copied
1:1, since the two models represent it differently (per-message `read` on
the old doctype vs. a per-member `last_read` cursor on the new one):
`get_thread`'s own existing behavior always marks *every* currently-unread
message from a sender to a recipient as read in one batch the moment the
recipient opens that thread, so real data never has "gaps" -- read status
only ever advances forward through a conversation. That guarantee makes
this reconstruction exact, not approximate: a member's last_read becomes
the latest timestamp among (a) messages they sent (trivially seen) and
(b) messages sent *to* them that were already marked read.
"""

import frappe


def execute():
	frappe.reload_doc("kashef_chat", "doctype", "kashef_chat_room")
	frappe.reload_doc("kashef_chat", "doctype", "kashef_chat_room_member")
	frappe.reload_doc("kashef_chat", "doctype", "kashef_chat_message")

	if not frappe.db.table_exists("Kashef Chat Direct Message"):
		return

	# Idempotency guard beyond Frappe's own Patch Log tracking -- cheap
	# insurance against ever duplicating rows if this patch is manually
	# re-invoked.
	if frappe.db.count("Kashef Chat Message") > 0:
		return

	old_messages = frappe.get_all(
		"Kashef Chat Direct Message",
		fields=["name", "sender", "recipient", "content", "reference_note", "read", "creation"],
		order_by="creation asc",
	)
	if not old_messages:
		return

	room_cache = {}  # frozenset({user_a, user_b}) -> room name
	last_read_tracker = {}  # (room_name, user) -> datetime

	def get_or_create_direct_room(user_a, user_b):
		key = frozenset([user_a, user_b])
		if key in room_cache:
			return room_cache[key]

		room = frappe.new_doc("Kashef Chat Room")
		room.type = "Direct"
		room.insert(ignore_permissions=True)

		for user in (user_a, user_b):
			member = frappe.new_doc("Kashef Chat Room Member")
			member.room = room.name
			member.user = user
			member.insert(ignore_permissions=True)

		room_cache[key] = room.name
		return room.name

	def note_last_read(room_name, user, ts):
		current = last_read_tracker.get((room_name, user))
		if current is None or ts > current:
			last_read_tracker[(room_name, user)] = ts

	migrated = 0
	for old in old_messages:
		room_name = get_or_create_direct_room(old.sender, old.recipient)

		msg = frappe.new_doc("Kashef Chat Message")
		msg.room = room_name
		msg.sender = old.sender
		msg.content = old.content
		msg.reference_note = old.reference_note
		msg.insert(ignore_permissions=True)
		# insert() stamps `creation` as now() -- overwrite it so migrated
		# messages keep their real original timestamps and ordering.
		frappe.db.set_value(
			"Kashef Chat Message", msg.name, "creation", old.creation, update_modified=False
		)

		note_last_read(room_name, old.sender, old.creation)
		if old.read:
			note_last_read(room_name, old.recipient, old.creation)

		migrated += 1

	for (room_name, user), last_read in last_read_tracker.items():
		frappe.db.set_value(
			"Kashef Chat Room Member",
			{"room": room_name, "user": user},
			"last_read",
			last_read,
		)

	for room_name in set(room_cache.values()):
		latest = frappe.get_all(
			"Kashef Chat Message",
			filters={"room": room_name},
			fields=["content", "creation"],
			order_by="creation desc",
			limit_page_length=1,
		)
		if latest:
			frappe.db.set_value(
				"Kashef Chat Room",
				room_name,
				{
					"last_message": (latest[0].content or "")[:140],
					"last_activity": latest[0].creation,
				},
			)

	frappe.db.commit()
	frappe.logger("kashef_chat").info(
		f"migrate_dm_to_rooms: migrated {migrated} Kashef Chat Direct Message "
		f"record(s) into {len(room_cache)} Kashef Chat Room(s)."
	)
