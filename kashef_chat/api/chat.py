import json

import frappe
from frappe import _

from kashef_chat.api import agent as agent_loop
from kashef_chat.collaborate import settings as permissions_settings
from kashef_chat.history import notes_store
from kashef_chat.utils import file_reader
from kashef_chat.utils.attachments import validate_attachment

SYSTEM_CONTEXT_PLACEHOLDER = "{{SYSTEM_CONTEXT}}"
CANCEL_CACHE_PREFIX = "kashef_chat:cancel:"
CANCEL_FLAG_TTL_SEC = 180


@frappe.whitelist()
def get_settings():
	"""Safe subset of settings the frontend needs to decide what to render. No API keys."""
	from kashef_chat.api import approvals

	settings = frappe.get_single("Kashef Chat Settings")
	# `chat_access_roles` (Kashef Chat Permissions) gates the whole widget,
	# same as enable_chat -- both must pass for it to render at all.
	enable_chat = bool(settings.enable_chat) and permissions_settings.user_has_chat_access()
	return {
		"enable_chat": enable_chat,
		"allow_user_provider_choice": bool(settings.allow_user_provider_choice),
		"providers": (
			[row.provider_name for row in settings.providers if row.is_enabled]
			if settings.allow_user_provider_choice
			else []
		),
		"enable_voice_input": bool(permissions_settings.get_permissions_doc().enable_voice_input)
		if enable_chat
		else False,
		# Chat references to these open the Desk form, not the Document Viewer
		# (the `kashef_chat_open_in_desk` hook; see api/approvals.py).
		"open_in_desk_doctypes": approvals.open_in_desk_doctypes() if enable_chat else [],
	}


@frappe.whitelist()
def get_launcher_badge_count():
	"""Single combined total for the floating launcher button's badge --
	sums every independent notification source into one number: Collaborate
	(rooms + shared conversations + department requests, via
	api.collaborate.get_unread_count) and Pending Approvals (via
	api.approvals.get_pending_count). Each source's own header icon inside
	the open panel still shows its own separate count -- this endpoint
	exists only for the one combined number the launcher itself shows
	while the panel is closed, so there's a single source of truth doing
	the actual counting (this just adds two already-correct totals
	together) rather than a second, parallel counting implementation."""
	from kashef_chat.api import approvals, collaborate

	return collaborate.get_unread_count() + approvals.get_pending_count()


@frappe.whitelist()
def list_sessions():
	return notes_store.list_sessions(frappe.session.user)


@frappe.whitelist()
def get_session(session_name):
	return notes_store.get_session(session_name, frappe.session.user)


@frappe.whitelist()
def delete_session(session_name):
	notes_store.delete_session(session_name, frappe.session.user)


def _cancel_cache_key(user, request_id):
	return f"{CANCEL_CACHE_PREFIX}{user}:{request_id}"


@frappe.whitelist()
def cancel_generation(request_id):
	"""Called by the Stop button. Setting this flag doesn't interrupt the
	in-flight LLM/tool call already running inside the matching
	`send_message` call (that request's own connection abort handles the
	client side instantly) -- it's checked by agent.run() between turns/tool
	calls so the loop doesn't keep going once it notices."""
	if not request_id:
		return
	frappe.cache.set_value(_cancel_cache_key(frappe.session.user, request_id), 1, expires_in_sec=CANCEL_FLAG_TTL_SEC)


@frappe.whitelist()
def send_message(session_name=None, message="", attachments=None, provider=None, request_id=None):
	message = (message or "").strip()
	attachments = _parse_attachments(attachments)
	_validate_attachments(attachments)
	if not message and not attachments:
		frappe.throw(_("Message cannot be empty"))

	settings = _enabled_settings()

	prior_wire_messages = []
	if session_name:
		prior_wire_messages = notes_store.get_session(session_name, frappe.session.user)["messages"]

	provider_row = settings.get_provider_row(provider if settings.allow_user_provider_choice else None)

	reader_row = settings.get_file_reading_provider_row(provider_row)
	llm_message = _build_llm_user_message(message, attachments, reader_row)
	llm_history = _wire_to_llm_history(prior_wire_messages, reader_row) + [llm_message]

	wire_attachments = [
		notes_store.attachment_to_wire(a["name"], a["mime"], a["url"], a.get("is_private"))
		for a in attachments
		if a.get("url")
	]
	user_wire_message = notes_store.message_to_wire(
		"user", message, frappe.utils.now_datetime().isoformat(), attachments=wire_attachments or None
	)

	return _run_agent_turn(settings, provider_row, prior_wire_messages, user_wire_message, llm_history, session_name, request_id)


@frappe.whitelist()
def edit_and_resend(session_name, message_index, edited_text, attachments=None, provider=None, request_id=None):
	"""Edit-and-resend, ported from the mobile app's `_editAndResend`: the
	edited message and everything after it (both what's shown and what's fed
	to the LLM) is discarded, then the edited text is sent as a fresh turn
	from that point -- same net effect as mobile's remove-then-reappend
	(there, the edited message's own slot is included in what's removed, so
	the result is a clean replacement, not a duplicate).

	`attachments` is optional and defaults to reusing whatever the original
	(pre-edit) message carried -- editing only the text must not silently
	drop an attachment. Passing an explicit empty list is still honored as
	"remove it" (for a future UI that lets a user do that mid-edit); only a
	genuinely missing/undefined `attachments` triggers the reuse fallback."""
	edited_text = (edited_text or "").strip()
	if not edited_text:
		frappe.throw(_("Message cannot be empty"))

	message_index = frappe.utils.cint(message_index)
	messages = notes_store.get_session(session_name, frappe.session.user)["messages"]
	if message_index < 0 or message_index >= len(messages) or messages[message_index]["r"] != "user":
		frappe.throw(_("Cannot edit this message"))

	if attachments is None:
		attachments = _wire_attachments_to_api(messages[message_index].get("at"))
	else:
		attachments = _parse_attachments(attachments)
	# Re-validated even when reused from the original message, not just
	# blindly copied -- the underlying File could have been deleted since.
	_validate_attachments(attachments)

	settings = _enabled_settings()
	prior_wire_messages = messages[:message_index]
	provider_row = settings.get_provider_row(provider if settings.allow_user_provider_choice else None)

	reader_row = settings.get_file_reading_provider_row(provider_row)
	llm_message = _build_llm_user_message(edited_text, attachments, reader_row)
	llm_history = _wire_to_llm_history(prior_wire_messages, reader_row) + [llm_message]

	wire_attachments = [
		notes_store.attachment_to_wire(a["name"], a["mime"], a["url"], a.get("is_private"))
		for a in attachments
		if a.get("url")
	]
	user_wire_message = notes_store.message_to_wire(
		"user", edited_text, frappe.utils.now_datetime().isoformat(), attachments=wire_attachments or None
	)

	return _run_agent_turn(settings, provider_row, prior_wire_messages, user_wire_message, llm_history, session_name, request_id)


@frappe.whitelist()
def regenerate(session_name, message_index, provider=None, request_id=None):
	"""Regenerate an assistant reply. Unlike the mobile app's own
	`_regenerate` (which truncates starting AT the assistant reply, leaving
	the preceding user message in place, then re-sends that same text as a
	brand-new turn -- ending up with that user message duplicated in the
	transcript), this keeps exactly one copy: the preceding user message
	survives untouched and only the assistant reply is replaced. This
	matches what was explicitly asked for this app ("keep everything before
	it") rather than the mobile app's literal mechanics."""
	message_index = frappe.utils.cint(message_index)
	messages = notes_store.get_session(session_name, frappe.session.user)["messages"]
	if message_index < 0 or message_index >= len(messages) or messages[message_index]["r"] != "assistant":
		frappe.throw(_("Cannot regenerate this message"))
	if not any(m["r"] == "user" for m in messages[:message_index]):
		frappe.throw(_("No previous message to regenerate from"))

	settings = _enabled_settings()
	prior_wire_messages = messages[:message_index]
	provider_row = settings.get_provider_row(provider if settings.allow_user_provider_choice else None)
	llm_history = _wire_to_llm_history(prior_wire_messages, settings.get_file_reading_provider_row(provider_row))

	return _run_agent_turn(settings, provider_row, prior_wire_messages, None, llm_history, session_name, request_id)


def _enabled_settings():
	settings = frappe.get_single("Kashef Chat Settings")
	if not settings.enable_chat:
		frappe.throw(_("Chat is currently disabled"))
	return settings


def _run_agent_turn(settings, provider_row, prior_wire_messages, new_user_message_wire, llm_history, session_name, request_id):
	"""Shared tail end of send_message/edit_and_resend/regenerate: runs the
	agent loop (with the same Stop-generating cancellation support as a
	normal send), then persists prior_wire_messages + new_user_message_wire
	(if any) + the new assistant reply, or just prior_wire_messages +
	new_user_message_wire if cancelled before a reply came back."""
	system_prompt = _render_system_prompt(settings.system_prompt or "")

	cancel_key = _cancel_cache_key(frappe.session.user, request_id) if request_id else None
	if cancel_key:
		frappe.cache.delete_value(cancel_key)
	is_cancelled = (lambda: bool(frappe.cache.get_value(cancel_key))) if cancel_key else None

	# Tools run inside this request and can't see which conversation called
	# them. Apps that keep records per conversation (kashef_reconciliation)
	# read this; on a brand-new chat `session` is still None because the Note
	# is only created below, so they key on `turn_id` and fill the session in
	# from the kashef_chat_on_turn_saved hook.
	turn = {"session": session_name, "turn_id": request_id or frappe.generate_hash(length=12)}
	frappe.local.kashef_chat_turn = turn
	# Tools may return a display block (exact markdown shown verbatim, see
	# utils/display_blocks.py). Only this in-process chat substitutes them; MCP
	# clients and the mobile app never see the flag and get plain markdown.
	frappe.flags.kashef_chat_display_blocks = True

	try:
		reply = agent_loop.run(settings, provider_row, llm_history, system_prompt, is_cancelled=is_cancelled, display_blocks=True)
	except Exception:
		frappe.log_error(title="Kashef Chat: provider error", message=frappe.get_traceback())
		frappe.throw(_("The assistant provider returned an error. Please check the configured API key and try again."))
	finally:
		frappe.local.kashef_chat_turn = None
		frappe.flags.kashef_chat_display_blocks = False
		if cancel_key:
			frappe.cache.delete_value(cancel_key)

	base_messages = prior_wire_messages + ([new_user_message_wire] if new_user_message_wire else [])
	first_user_text = next((m["t"] for m in base_messages if m["r"] == "user"), "")

	if reply.get("cancelled"):
		# Matches the mobile app's own behavior exactly: stopping before a
		# turn completes means no assistant bubble at all, not an error and
		# not a partial one -- only the user's own message (if any) gets persisted.
		session_name = notes_store.create_or_update(session_name, base_messages, first_user_message=first_user_text)
		_run_turn_saved_hooks(session_name, turn["turn_id"])
		return {"session_name": session_name, "cancelled": True, "reply": None}

	updated_messages = base_messages + [
		notes_store.message_to_wire("assistant", reply["content"], frappe.utils.now_datetime().isoformat())
	]
	session_name = notes_store.create_or_update(session_name, updated_messages, first_user_message=first_user_text)
	_run_turn_saved_hooks(session_name, turn["turn_id"])

	return {
		"session_name": session_name,
		"cancelled": False,
		"reply": {
			"role": "assistant",
			"content": reply["content"],
			# Current-turn only, for the UI's "Ran X on Y" pill -- never persisted to the Note.
			"tool_calls": reply.get("tool_calls") or [],
		},
	}


def _run_turn_saved_hooks(session_name, turn_id):
	"""`kashef_chat_on_turn_saved` hooks get (session_name, turn_id) once the
	Note exists. A failing hook is logged and never breaks the chat reply."""
	for method in frappe.get_hooks("kashef_chat_on_turn_saved") or []:
		try:
			frappe.get_attr(method)(session_name=session_name, turn_id=turn_id)
		except Exception:
			frappe.log_error(title=f"Kashef Chat: {method} failed", message=frappe.get_traceback())


def _parse_attachments(attachments):
	if not attachments:
		return []
	if isinstance(attachments, str):
		attachments = json.loads(attachments)
	return attachments


def _wire_attachments_to_api(wire_attachments):
	"""Converts a persisted message's stored attachments (notes_store's
	{n, m, u, p} wire shape -- see attachment_to_wire) back into the
	{name, mime, url, is_private} shape _build_llm_user_message/
	_validate_attachments expect. Used only by edit_and_resend's reuse
	fallback -- a freshly-sent message already builds this shape itself."""
	return [
		{"name": a.get("n"), "mime": a.get("m"), "url": a.get("u"), "is_private": bool(a.get("p"))}
		for a in (wire_attachments or [])
	]


def _validate_attachments(attachments):
	"""Every attachment claiming a saved-to-ERPNext `url` must actually
	correspond to a real, accessible File document -- same check
	api/collaborate.py's room attachments already go through (see
	kashef_chat/utils/attachments.py). Base64-embedded attachments (no
	`url`, used when the client's own upload failed) aren't a persistence
	concern here and are left untouched."""
	for a in attachments:
		if a.get("url"):
			validate_attachment(a["url"])


def _build_llm_user_message(message, attachments, provider_row=None):
	"""The file content itself (text and/or page images) goes into the
	message -- see utils/file_reader.py -- so reading an attachment costs
	no tool round trips and doesn't depend on FAC's OCR backend.
	`provider_row` does the per-page vision transcription of scanned pages
	and photos (Kashef Chat Settings' File Reading Provider, else the chat's own)."""
	text = message
	images = []
	if attachments:
		context, images = file_reader.read_attachments(attachments, provider_row)
		text = context + "\n\n--- USER MESSAGE ---\n" + message

	llm_message = {"role": "user", "content": text}
	if images:
		llm_message["images"] = images
	return llm_message


def _wire_to_llm_history(wire_messages, provider_row=None):
	"""Persisted messages only keep the attachment's file_url, so the most
	recent attachment-bearing user message is re-read here -- otherwise a
	follow-up ("what's the total on page 2?") or a regenerate would reach
	the model with the file silently gone. Older attachments stay as plain
	text to keep every later turn cheap."""
	last_with_files = next(
		(i for i in range(len(wire_messages) - 1, -1, -1) if wire_messages[i]["r"] == "user" and wire_messages[i].get("at")),
		None,
	)
	history = []
	for i, m in enumerate(wire_messages):
		if i == last_with_files:
			history.append(_build_llm_user_message(m.get("t") or "", _wire_attachments_to_api(m["at"]), provider_row))
		else:
			history.append({"role": m["r"], "content": m.get("t") or ""})
	return history


def _render_system_prompt(template):
	company = frappe.defaults.get_global_default("company") or "(not specified)"
	timezone = frappe.db.get_single_value("System Settings", "time_zone") or "(not specified)"
	country = frappe.db.get_single_value("System Settings", "country") or "(not specified)"

	context = (
		"══════════ System Context (fixed — never ask user for these) ══════════\n"
		f"• Company  : {company}\n"
		f"• Timezone : {timezone}\n"
		f"• Country  : {country}\n"
		"Use these automatically in every query, report, and operation."
	)

	if SYSTEM_CONTEXT_PLACEHOLDER in template:
		return template.replace(SYSTEM_CONTEXT_PLACEHOLDER, context)
	return f"{template}\n\n{context}" if template else context
