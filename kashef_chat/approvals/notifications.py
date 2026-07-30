"""doc_events handlers + shared realtime/notification push logic for the
Pending Approvals feature (see api/approvals.py for the read/action
endpoints this feeds). Kept in its own module since these run as Frappe
document hooks and are also called directly from api/approvals.py's
apply_action() -- not something that fits cleanly in either place alone.

Important gotcha this module works around: Frappe's own workflow engine
marks a Workflow Action "Completed" via a raw `frappe.qb.update(...).run()`
call (see update_completed_workflow_actions_using_role in
apps/frappe/frappe/workflow/doctype/workflow_action/workflow_action.py),
which bypasses the Document/ORM layer entirely -- so Workflow Action's own
`on_update` (notify_resolved_pending_action below), while correctly wired,
will NOT fire for the normal completion path Frappe itself uses today
(confirmed by reading that function; a raw query-builder .run() never
touches doc_events). after_insert IS reliable -- new Workflow Action rows
are always created via a real `.insert()` (workflow_action.py's
create_workflow_actions_for_roles).

The actual reliable trigger for "removed from Pending, live" is
on_workflow_document_saved -- a "*" (every doctype) doc_events hook on
on_update/on_cancel/on_update_after_submit, i.e. the underlying document
whose workflow_state just changed, not the Workflow Action record. This
covers BOTH the path through kashef_chat's own apply_action()
(api/approvals.py) and Frappe Desk's native workflow "Update" button --
confirmed by reading apps/frappe/frappe/public/js/frappe/form/workflow.js:130,
which calls the exact same whitelisted `frappe.model.workflow.apply_workflow`
kashef_chat itself calls; there is no separate native code path to
special-case, just one shared apply_workflow() that both funnel through.

Why on_workflow_document_saved works even though Frappe completes the
Workflow Action via a bypassing raw query: Frappe core registers its own
`process_workflow_actions` (which does that raw update) on the exact same
three events -- on_update/on_cancel/on_update_after_submit -- via a
wildcard "*" doc_events hook in apps/frappe/frappe/hooks.py. Hook handlers
for the same event run in app-install order (frappe.get_doc_hooks(),
apps/frappe/frappe/__init__.py), and kashef_chat is always installed after
frappe (confirmed via this bench's sites/apps.txt), so by the time
kashef_chat's own "*" handler for the same event runs, Frappe's own
completion has already happened -- it's safe to query Workflow Action for
a freshly-"Completed" row at that point.

Guard against double-firing: when the action went through kashef_chat's
own apply_action(), that function sets doc.flags.kashef_chat_resolving
before calling apply_workflow() -- since frappe.get_doc() returns the same
Document instance unchanged when already given one (see
apps/frappe/frappe/model/document.py's `_basedoc` singledispatch case),
that flag is still visible on the identical doc object when
on_workflow_document_saved fires during apply_workflow()'s internal
save()/submit()/cancel() call, so it can skip and let apply_action()'s own
explicit notify_resolved() call be the only one that fires.

Verified against a disposable Lima Document (a lightweight custom doctype
with an "All"-role workflow, already used for testing elsewhere in this
project) going through both paths: calling
frappe.model.workflow.apply_workflow() directly with no kashef_chat
involvement at all (a faithful stand-in for Desk's native "Update" button,
since it's the exact same RPC) correctly fired notify_resolved() exactly
once; going through api/approvals.py's apply_action() also fired it
exactly once, not twice -- confirming both the fix itself and the
double-fire guard.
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
	completion path today; on_workflow_document_saved below (registered on
	the underlying document, not this doctype) is the reliable trigger."""
	try:
		if doc.status == "Open":
			return
		notify_resolved(doc.reference_doctype, doc.reference_name)
	except Exception:
		frappe.log_error(title="Kashef Chat: pending approval notification error", message=frappe.get_traceback())


def on_workflow_document_saved(doc, method=None):
	"""doc_events "*" on_update/on_cancel/on_update_after_submit -- fires on
	every document with an active workflow, for both kashef_chat's own
	apply_action() and Frappe Desk's native workflow "Update" button (see
	this module's docstring for why both funnel through the same
	apply_workflow() call, and why this hook is guaranteed to run after
	Frappe's own Workflow Action completion has already happened)."""
	try:
		if doc.flags.get("kashef_chat_resolving"):
			# api/approvals.py's apply_action() already calls
			# notify_resolved() itself right after this same apply_workflow()
			# call returns -- skip here so the two don't double-fire.
			return

		from frappe.model.workflow import get_workflow_name, get_workflow_state_field

		workflow_name = get_workflow_name(doc.doctype)
		if not workflow_name:
			return

		workflow_state_field = get_workflow_state_field(workflow_name)
		if not workflow_state_field:
			return

		before = doc.get_doc_before_save()
		if not before:
			# New document -- nothing was pending before this save existed.
			return

		old_state = before.get(workflow_state_field)
		new_state = doc.get(workflow_state_field)
		if not old_state or old_state == new_state:
			return  # workflow_state didn't actually change on this save

		# Confirms a Workflow Action really did just resolve for the state
		# this document was in before this save (rather than reacting to any
		# workflow_state field write, e.g. one made outside the normal
		# transition flow) -- see the module docstring for why this row is
		# guaranteed to already be "Completed" by the time this hook runs.
		just_completed = frappe.get_all(
			"Workflow Action",
			filters={
				"reference_doctype": doc.doctype,
				"reference_name": doc.name,
				"workflow_state": old_state,
				"status": "Completed",
			},
			pluck="name",
		)
		if not just_completed:
			return

		notify_resolved(doc.doctype, doc.name)
	except Exception:
		frappe.log_error(title="Kashef Chat: workflow completion notification error", message=frappe.get_traceback())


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
