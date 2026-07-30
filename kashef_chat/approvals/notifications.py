"""doc_events handlers + shared realtime/notification push logic for the
Pending Approvals feature (see api/approvals.py for the read/action
endpoints this feeds). Kept in its own module since these run as Frappe
document hooks and are also called directly from api/approvals.py's
apply_action() -- not something that fits cleanly in either place alone.

Important gotcha this module works around: Frappe's own workflow engine
marks a Workflow Action "Completed" via a raw `frappe.qb.update(...).run()`
call (see update_completed_workflow_actions_using_role in
apps/frappe/frappe/workflow/doctype/workflow_action/workflow_action.py),
which bypasses the Document/ORM layer entirely -- so `on_update` below,
while correctly wired and exactly what was asked for, will NOT fire for the
normal completion path Frappe itself uses today (confirmed by reading that
function; a raw query-builder .run() never touches doc_events). after_insert
IS reliable -- new Workflow Action rows are always created via a real
`.insert()` (workflow_action.py's create_workflow_actions_for_roles).

To make "removed from Pending" actually live rather than only firing in the
rare case a Workflow Action happens to be saved through the ORM,
api/approvals.py's apply_action() also calls notify_resolved() directly,
right after a successful apply_workflow() call -- this reliably covers
every action taken through kashef_chat itself. Actions taken through Desk's
own native workflow UI (bypassing kashef_chat) still show correctly the
next time the badge/list is refreshed, just not via an instant push --
flagging this explicitly rather than claiming full realtime coverage.
"""

from urllib.parse import urlencode

import frappe
from frappe import _
from frappe.desk.doctype.notification_log.notification_log import enqueue_create_notification

REALTIME_EVENT = "kashef_chat_pending_approval"


def _approval_link(reference_doctype, reference_name):
	# Same reasoning as collaborate.py's _room_link -- Notification Log's
	# own bell dropdown uses `link` verbatim as an <a href>, so this points
	# back into kashef_chat itself (read by handle_collab_deep_link in
	# kashef_chat.bundle.js) rather than the raw doctype form.
	return "/app?" + urlencode(
		{"kashef_approval_doctype": reference_doctype, "kashef_approval_docname": reference_name}
	)


def _resolve_action_users(permitted_roles, explicit_user=None):
	"""Workflow Action's own `user` field is defined in the schema but never
	actually populated by Frappe's automatic create_workflow_actions_for_roles
	-- confirmed empty against every real Workflow Action row on this site.
	Real access control is via `permitted_roles` instead, so that's what
	gets resolved to an actual user list here (falling back to `user` only
	in case some other, non-core code path does set it)."""
	if explicit_user and explicit_user != "Guest":
		return [explicit_user]

	roles = set(permitted_roles)
	if not roles:
		return []

	users = set()
	# "All" is implicit for every enabled user and, on real data, is NOT
	# reflected as an explicit "Has Role" row -- handled separately so a
	# workflow granting access via "All" doesn't silently notify nobody.
	if "All" in roles:
		users.update(frappe.get_all("User", filters={"enabled": 1}, pluck="name"))
		roles.discard("All")

	if roles:
		role_users = frappe.get_all(
			"Has Role", filters={"role": ["in", list(roles)], "parenttype": "User"}, pluck="parent"
		)
		if role_users:
			users.update(frappe.get_all("User", filters={"name": ["in", role_users], "enabled": 1}, pluck="name"))

	users.discard("Guest")
	return list(users)


def notify_new_pending_action(doc, method=None):
	"""doc_events after_insert on Workflow Action -- reliable (see module
	docstring): fires for every new pending action, live."""
	try:
		if doc.status != "Open":
			return

		roles = [row.role for row in doc.permitted_roles]
		users = [u for u in _resolve_action_users(roles, doc.user) if u != frappe.session.user]
		if not users:
			return

		enqueue_create_notification(
			users,
			{
				"subject": _("{0} {1} needs your approval").format(doc.reference_doctype, doc.reference_name),
				"type": "Alert",
				"document_type": doc.reference_doctype,
				"document_name": doc.reference_name,
				"link": _approval_link(doc.reference_doctype, doc.reference_name),
			},
		)

		for user in users:
			frappe.publish_realtime(
				REALTIME_EVENT,
				{
					"change": "added",
					"reference_doctype": doc.reference_doctype,
					"reference_name": doc.reference_name,
					"workflow_state": doc.workflow_state,
				},
				user=user,
				after_commit=True,
			)
	except Exception:
		# This hook runs synchronously inside whatever document
		# submit/save actually triggered the new Workflow Action -- a bug
		# here must never break that document's own transaction.
		frappe.log_error(title="Kashef Chat: pending approval notification error", message=frappe.get_traceback())


def notify_resolved_pending_action(doc, method=None):
	"""doc_events on_update on Workflow Action -- correct in principle, but
	see this module's docstring for why it won't fire for the normal
	completion path today; notify_resolved() below is the trigger
	api/approvals.py's apply_action() actually relies on."""
	try:
		if doc.status == "Open":
			return
		notify_resolved(doc.reference_doctype, doc.reference_name)
	except Exception:
		frappe.log_error(title="Kashef Chat: pending approval notification error", message=frappe.get_traceback())


def notify_resolved(reference_doctype, reference_name):
	"""Pushes a live "remove this from Pending / decrement the badge" event
	to everyone who could have acted on this document, across every
	Workflow Action row that ever existed for it (a document can move
	through several workflow states over its life, each creating its own
	row). Called directly by api/approvals.py's apply_action() right after
	a successful apply_workflow(), since that's the reliable trigger for
	the real completion path Frappe uses today."""
	rows = frappe.get_all(
		"Workflow Action",
		filters={"reference_doctype": reference_doctype, "reference_name": reference_name},
		fields=["name", "user"],
	)
	if not rows:
		return

	role_rows = frappe.get_all(
		"Workflow Action Permitted Role",
		filters={"parent": ["in", [r.name for r in rows]]},
		fields=["parent", "role"],
	)
	roles_by_parent = {}
	for role_row in role_rows:
		roles_by_parent.setdefault(role_row.parent, []).append(role_row.role)

	users = set()
	for row in rows:
		users.update(_resolve_action_users(roles_by_parent.get(row.name, []), row.user))

	for user in users:
		frappe.publish_realtime(
			REALTIME_EVENT,
			{"change": "resolved", "reference_doctype": reference_doctype, "reference_name": reference_name},
			user=user,
			after_commit=True,
		)
