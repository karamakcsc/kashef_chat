"""Pending Approvals / Document Viewer -- a generic inbox over Frappe's own
Workflow engine, for whatever doctype(s) on this site have an active
Workflow (Sales Invoice, Leave Application, Purchase Order, ...). No OCR/FAC
involved and no new schema: this reads/writes the same `Workflow Action`
records and `frappe.model.workflow` transitions Desk's own workflow UI uses,
so permission scoping (who sees which pending action) comes from Frappe's
own `Workflow Action.get_permission_query_conditions` and
`Document.check_permission`, not anything reimplemented here.
"""

import frappe
from frappe import _
from frappe.model.workflow import apply_workflow, get_transitions, get_workflow_name, get_workflow_state_field

from kashef_chat.collaborate import settings as permissions_settings

WORKFLOW_ACTION_DOCTYPE = "Workflow Action"

# Simple fieldtypes safe to show read-only in the panel's narrow width --
# Table/Attach/HTML/etc. are skipped, since the point of the "More details"
# button is to hand off to the real Desk form for anything beyond this quick
# summary, not to reimplement a generic form renderer here.
_SUMMARY_FIELDTYPES = {
	"Data",
	"Int",
	"Float",
	"Currency",
	"Date",
	"Datetime",
	"Select",
	"Link",
	"Check",
	"Small Text",
	"Text",
}
_MAX_SUMMARY_FIELDS = 12


def _check_access():
	if not permissions_settings.user_has_chat_access():
		frappe.throw(_("You do not have access to this feature"), frappe.PermissionError)


def _get_doc(doctype, docname):
	doc = frappe.get_doc(doctype, docname)
	doc.check_permission("read")
	return doc


@frappe.whitelist()
def list_approvals(status="Open"):
	_check_access()
	if status not in ("Open", "Completed"):
		frappe.throw(_("Invalid status"))

	return frappe.get_list(
		WORKFLOW_ACTION_DOCTYPE,
		filters={"status": status},
		fields=["name", "reference_doctype", "reference_name", "workflow_state", "creation", "modified"],
		order_by="creation desc" if status == "Open" else "modified desc",
		limit_page_length=100,
	)


@frappe.whitelist()
def get_pending_count():
	_check_access()
	# get_list (not get_all/db.count) so Workflow Action's own permission
	# query conditions actually apply -- db.count runs a raw SQL count that
	# bypasses permission hooks entirely.
	return len(
		frappe.get_list(WORKFLOW_ACTION_DOCTYPE, filters={"status": "Open"}, pluck="name", limit_page_length=0)
	)


@frappe.whitelist()
def get_document_summary(doctype, docname):
	_check_access()
	doc = _get_doc(doctype, docname)

	workflow_state = None
	workflow_name = get_workflow_name(doctype)
	if workflow_name:
		state_field = get_workflow_state_field(workflow_name)
		workflow_state = doc.get(state_field)

	fields = []
	for df in doc.meta.fields:
		if len(fields) >= _MAX_SUMMARY_FIELDS:
			break
		if df.fieldtype not in _SUMMARY_FIELDTYPES:
			continue
		if not (df.in_list_view or df.bold):
			continue
		value = doc.get(df.fieldname)
		if value in (None, ""):
			continue
		fields.append({"label": df.label or df.fieldname, "value": value})

	return {
		"doctype": doctype,
		"docname": docname,
		"owner": doc.owner,
		"creation": doc.creation,
		"modified": doc.modified,
		"docstatus": doc.docstatus,
		"workflow_state": workflow_state,
		"fields": fields,
	}


@frappe.whitelist()
def get_document_transitions(doctype, docname):
	_check_access()
	doc = _get_doc(doctype, docname)
	return get_transitions(doc)


@frappe.whitelist()
def apply_action(doctype, docname, action):
	_check_access()
	doc = _get_doc(doctype, docname)

	try:
		apply_workflow(doc, action)
	except frappe.ValidationError:
		# apply_workflow's own exceptions (e.g. "Self approval is not
		# allowed", "Not a valid Workflow Action") are already clean,
		# specific, user-facing messages -- re-raise as-is rather than
		# masking them behind a generic one.
		raise
	except Exception:
		frappe.log_error(title="Kashef Chat: workflow action error", message=frappe.get_traceback())
		frappe.throw(
			_('Could not apply "{0}". Please check the document\'s current state and try again.').format(action)
		)

	return {"ok": True}


@frappe.whitelist()
def get_document_form_url(doctype, docname):
	_check_access()
	_get_doc(doctype, docname)
	return frappe.utils.get_url_to_form(doctype, docname)
