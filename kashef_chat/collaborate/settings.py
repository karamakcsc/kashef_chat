"""Single source of truth for `Kashef Chat Permissions` (the admin-facing
settings doctype gating chat access, Group/Public room creation,
attachments, and the voice-input/notification-sound feature switches) --
read from here by both `api/chat.py` (overall chat access + voice input)
and `api/collaborate.py` (room creation gates + attachment validation),
so the two never check the same settings two different ways.
"""

import frappe


def _is_system_manager(user):
	return user == "Administrator" or "System Manager" in frappe.get_roles(user)


def get_permissions_doc():
	return frappe.get_single("Kashef Chat Permissions")


def _role_set(rows):
	return {row.role for row in rows}


def user_has_chat_access(user=None):
	"""Empty `chat_access_roles` means "everyone" -- matches the behavior
	before this setting existed, so an admin who never opens this new
	settings doctype doesn't accidentally lock everyone out."""
	user = user or frappe.session.user
	if _is_system_manager(user):
		return True

	allowed_roles = _role_set(get_permissions_doc().chat_access_roles)
	if not allowed_roles:
		return True
	return bool(allowed_roles & set(frappe.get_roles(user)))


def user_can_create_group_rooms(user=None):
	"""Empty `group_room_creator_roles` means "nobody" -- the opposite
	default from chat_access, since Group/Public room creation is a new
	capability that shouldn't silently turn on for everyone the moment
	this doctype is installed."""
	user = user or frappe.session.user
	if _is_system_manager(user):
		return True

	allowed_roles = _role_set(get_permissions_doc().group_room_creator_roles)
	return bool(allowed_roles & set(frappe.get_roles(user)))


def user_can_create_public_rooms(user=None):
	user = user or frappe.session.user
	if _is_system_manager(user):
		return True

	allowed_roles = _role_set(get_permissions_doc().public_room_creator_roles)
	return bool(allowed_roles & set(frappe.get_roles(user)))


def get_attachment_rules():
	doc = get_permissions_doc()
	allowed_types = [
		ext.strip().lower().lstrip(".")
		for ext in (doc.allowed_attachment_types or "").split(",")
		if ext.strip()
	]
	return {
		"allow_attachments": bool(doc.allow_attachments),
		"max_attachment_size_mb": doc.max_attachment_size_mb or 10,
		"allowed_attachment_types": allowed_types,
	}


def get_effective_settings(user=None):
	"""Everything the frontend needs to decide what Collaborate UI to show
	for the current user -- no admin-only data (role lists themselves stay
	server-side, only the yes/no outcome for this user is exposed)."""
	doc = get_permissions_doc()
	attachment_rules = get_attachment_rules()
	return {
		"can_create_group_rooms": user_can_create_group_rooms(user),
		"can_create_public_rooms": user_can_create_public_rooms(user),
		"enable_voice_input": bool(doc.enable_voice_input),
		"enable_notification_sounds": bool(doc.enable_notification_sounds),
		**attachment_rules,
	}
