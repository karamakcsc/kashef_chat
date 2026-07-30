"""
Reads and writes the exact "AICHAT_V1" Note format the kashef mobile app
uses (see `_autoSave`/`_parseContent` in the reference app), so a
conversation started on one client is visible and continuable from the
other. Key names, markers, and truncation are byte-for-byte the same as the
mobile app -- do not "clean up" them without checking both clients still
agree.
"""

import json

import frappe
from frappe import _

TITLE_PREFIX = "AI Chat — "
TITLE_TRUNCATE_LEN = 60
START_MARKER = "<!-- AICHAT_V1 -->"
END_MARKER = "<!-- /AICHAT_V1 -->"


def build_title(first_user_message):
	text = first_user_message or ""
	if len(text) > TITLE_TRUNCATE_LEN:
		text = text[:TITLE_TRUNCATE_LEN] + "…"
	return f"{TITLE_PREFIX}{text}"


def message_to_wire(role, text, timestamp, attachments=None):
	message = {"r": role, "t": text or "", "ts": timestamp}
	if attachments:
		message["at"] = attachments
	return message


def attachment_to_wire(name, mime, url, is_private):
	return {"n": name, "m": mime, "u": url, "p": 1 if is_private else 0}


def build_content(messages):
	payload = json.dumps({"v": 2, "messages": messages}, ensure_ascii=False)
	return f"{START_MARKER}\n{payload}\n{END_MARKER}"


def parse_content(raw):
	raw = raw or ""
	start = raw.find(START_MARKER)
	end = raw.find(END_MARKER)
	if start != -1 and end != -1:
		snippet = raw[start + len(START_MARKER) : end].strip()
		try:
			return json.loads(snippet)
		except (ValueError, TypeError):
			pass
	try:
		return json.loads(raw)
	except (ValueError, TypeError):
		return None


def create_or_update(note_name, messages, first_user_message=None):
	"""Creates the Note on the first turn, updates content only afterwards
	(title is never changed after creation, matching the mobile app). Every
	current caller (api/chat.py) already calls get_session() -- which itself
	owner-checks via _get_owned_note() -- earlier in the same request
	whenever note_name is truthy, so this repeats that same check internally
	only as defense-in-depth against a future caller that might skip it, not
	because any existing call site currently relies on skipping it."""
	content = build_content(messages)

	if note_name:
		note = _get_owned_note(note_name, frappe.session.user)
		note.content = content
		note.save(ignore_permissions=True)
		return note.name

	note = frappe.new_doc("Note")
	note.title = build_title(first_user_message)
	note.content = content
	note.public = 0
	note.insert(ignore_permissions=True)
	return note.name


def _get_owned_note(note_name, user):
	note = frappe.get_doc("Note", note_name)
	if note.owner != user and "System Manager" not in frappe.get_roles(user):
		frappe.throw(_("You do not have access to this chat session"), frappe.PermissionError)
	return note


def get_session(note_name, user):
	note = _get_owned_note(note_name, user)
	parsed = parse_content(note.content) or {}
	return {"name": note.name, "title": note.title, "messages": parsed.get("messages") or []}


def get_session_raw(note_name):
	"""Like get_session, but with no owner check -- for callers that have
	already authorized access some other way (e.g. kashef_chat.api.collaborate
	loading a conversation shared via a Kashef Chat Direct Message, where the
	viewer is the message's recipient, not the Note's owner)."""
	note = frappe.get_doc("Note", note_name)
	parsed = parse_content(note.content) or {}
	return {"name": note.name, "title": note.title, "messages": parsed.get("messages") or []}


def list_sessions(user):
	return frappe.get_all(
		"Note",
		filters={"title": ["like", f"{TITLE_PREFIX}%"], "owner": user},
		fields=["name", "title", "creation", "modified"],
		order_by="modified desc",
		limit_page_length=100,
	)


def delete_session(note_name, user):
	_get_owned_note(note_name, user)
	frappe.delete_doc("Note", note_name, ignore_permissions=True)
