"""Shared attachment-URL validation -- used by both kashef_chat/api/chat.py
(AI-chat attachments) and kashef_chat/api/collaborate.py (room-chat
attachments) so this policy (the site's configured Kashef Chat Permissions
attachment rules, plus "does this URL actually correspond to a real,
accessible File document") lives in exactly one place, not two independent
implementations that could drift apart.
"""

import frappe
from frappe import _

from kashef_chat.collaborate import settings as permissions_settings


def validate_attachment(file_url):
	"""Throws unless file_url resolves to a real File record and satisfies
	the site's configured attachment rules (allow/size/allowed extensions).
	Originally lived only in api/collaborate.py's _validate_attachment --
	moved here so api/chat.py's AI-chat attachments go through the exact
	same check rather than trusting the client-supplied URL verbatim."""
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
