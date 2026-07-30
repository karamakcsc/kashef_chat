"""Pending Approvals / Document Viewer -- a generic inbox over Frappe's own
Workflow engine, for whatever doctype(s) on this site have an active
Workflow (Sales Invoice, Leave Application, Purchase Order, ...). No OCR/FAC
involved and no new schema: this reads/writes the same `Workflow Action`
records and `frappe.model.workflow` transitions Desk's own workflow UI uses,
so permission scoping (who sees which pending action) comes from Frappe's
own `Workflow Action.get_permission_query_conditions` and
`Document.check_permission`, not anything reimplemented here.

Live notifications for new/resolved pending actions live in
kashef_chat/approvals/notifications.py (doc_events hooks + the
notify_resolved() this module calls directly from apply_action()).
"""

import json

import frappe
from frappe import _
from frappe.model.workflow import apply_workflow, get_transitions, get_workflow_name, get_workflow_state_field

from kashef_chat.approvals import notifications
from kashef_chat.collaborate import settings as permissions_settings

WORKFLOW_ACTION_DOCTYPE = "Workflow Action"

# Never shown as a "field" row -- either standard framework columns (not
# really part of doc.meta.fields, kept here defensively), or already shown
# elsewhere (workflow_state has its own colored banner).
_SKIP_FIELDNAMES = {
	"name",
	"owner",
	"creation",
	"modified",
	"modified_by",
	"docstatus",
	"idx",
	"amended_from",
	"workflow_state",
	"naming_series",
}
# Shown first, in this order, if the doctype actually has them -- everything
# else follows in the doctype's own field order, up to _MAX_SUMMARY_FIELDS.
_PRIORITY_FIELDNAMES = [
	"title",
	"subject",
	"status",
	"party",
	"party_name",
	"customer",
	"customer_name",
	"supplier",
	"supplier_name",
]
# Plain read-only text/number rows. Geolocation and Signature/base64-image
# fields are bucketed separately below rather than dropped or dumped as raw
# text -- the whole point of this cap is to keep the summary a *quick*
# read-only glance; "More details" hands off to the real form for anything
# beyond it, so this deliberately isn't a generic form renderer.
_TEXT_FIELDTYPES = {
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


def _extract_geolocation_point(value):
	"""Frappe's Geolocation field stores a GeoJSON FeatureCollection; pulls
	out the first Point feature's coordinates, or None if the value isn't
	parseable/has no Point (e.g. a Polygon) -- the map preview is skipped
	for that field rather than failing the whole summary."""
	try:
		data = json.loads(value) if isinstance(value, str) else value
		for feature in (data or {}).get("features", []):
			geometry = feature.get("geometry") or {}
			if geometry.get("type") == "Point":
				lng, lat = geometry["coordinates"][0], geometry["coordinates"][1]
				return {"lat": lat, "lng": lng}
	except Exception:
		pass
	return None


def _select_summary_fields(doc):
	meta_fields = {df.fieldname: df for df in doc.meta.fields}

	ordered_fieldnames = []
	seen = set()

	def add(fieldname):
		if fieldname in seen or fieldname not in meta_fields:
			return
		seen.add(fieldname)
		ordered_fieldnames.append(fieldname)

	for fieldname in _PRIORITY_FIELDNAMES:
		add(fieldname)
	# Any date/datetime field not already covered by the named priority list.
	for df in doc.meta.fields:
		if df.fieldtype in ("Date", "Datetime"):
			add(df.fieldname)
	for df in doc.meta.fields:
		add(df.fieldname)

	fields, geolocation_fields, image_fields = [], [], []
	for fieldname in ordered_fieldnames:
		if len(fields) + len(geolocation_fields) + len(image_fields) >= _MAX_SUMMARY_FIELDS:
			break
		if fieldname in _SKIP_FIELDNAMES or fieldname.startswith("_"):
			continue

		df = meta_fields[fieldname]
		value = doc.get(fieldname)
		if value in (None, ""):
			continue

		if df.fieldtype == "Geolocation":
			point = _extract_geolocation_point(value)
			if point:
				geolocation_fields.append({"label": df.label or fieldname, **point})
			continue

		if df.fieldtype == "Signature" or (isinstance(value, str) and value.startswith("data:image/")):
			image_fields.append({"label": df.label or fieldname, "value": value})
			continue

		if df.fieldtype not in _TEXT_FIELDTYPES:
			continue

		fields.append({"label": df.label or fieldname, "value": value, "fieldtype": df.fieldtype})

	return fields, geolocation_fields, image_fields


def _list_open_actionable_rows():
	"""Workflow Action's own `status="Open"` + Frappe's permission-query
	scoping (role intersects `permitted_roles`) is necessary but not
	sufficient for "the current user can actually do something about this
	right now": `permitted_roles` is the *coarse* set of roles allowed on a
	transition, computed once when the row was created, but
	`get_transitions()` additionally re-checks each transition's own
	`condition` (a per-transition rule that can fail even when the role
	matches -- e.g. "only if grand_total > 1000") against the document's
	*current* data, and only reflects the document's real current state
	(a stale Open row left over from an earlier point in a multi-step
	workflow would otherwise still show up even though the document has
	already moved past it). So each candidate row is cross-checked against
	a fresh get_transitions() call and dropped if that comes back empty --
	which also naturally excludes documents that are already in a
	terminal/approved state with nothing left to do, since a terminal
	state has no outgoing transitions for anyone.
	"""
	rows = frappe.get_list(
		WORKFLOW_ACTION_DOCTYPE,
		filters={"status": "Open"},
		fields=["name", "reference_doctype", "reference_name", "workflow_state", "creation", "modified"],
		order_by="creation desc",
		limit_page_length=100,
	)

	actionable = []
	for row in rows:
		try:
			doc = frappe.get_doc(row.reference_doctype, row.reference_name)
			doc.check_permission("read")
		except (frappe.PermissionError, frappe.DoesNotExistError):
			continue
		if get_transitions(doc):
			actionable.append(row)
	return actionable


@frappe.whitelist()
def list_approvals(status="Open"):
	_check_access()
	if status not in ("Open", "Completed"):
		frappe.throw(_("Invalid status"))

	if status == "Open":
		return _list_open_actionable_rows()

	return frappe.get_list(
		WORKFLOW_ACTION_DOCTYPE,
		filters={"status": "Completed"},
		fields=["name", "reference_doctype", "reference_name", "workflow_state", "creation", "modified"],
		order_by="modified desc",
		limit_page_length=100,
	)


@frappe.whitelist()
def get_pending_count():
	_check_access()
	# Same actionable filter as list_approvals("Open") -- otherwise the
	# header badge could show a number that doesn't match what the list
	# actually displays once opened.
	return len(_list_open_actionable_rows())


@frappe.whitelist()
def get_document_summary(doctype, docname):
	_check_access()
	doc = _get_doc(doctype, docname)

	workflow_name = get_workflow_name(doctype)
	workflow_state = None
	if workflow_name:
		state_field = get_workflow_state_field(workflow_name)
		workflow_state = doc.get(state_field)

	fields, geolocation_fields, image_fields = _select_summary_fields(doc)

	return {
		"doctype": doctype,
		"docname": docname,
		"owner": doc.owner,
		"modified": doc.modified,
		"docstatus": doc.docstatus,
		"workflow_name": workflow_name,
		"workflow_state": workflow_state,
		"fields": fields,
		"geolocation_fields": geolocation_fields,
		"image_fields": image_fields,
	}


@frappe.whitelist()
def get_document_actions(doctype, docname):
	"""Returns either workflow transitions (has_workflow=True) or
	docstatus-appropriate actions (Save/Submit/Cancel/Amend) when the
	doctype currently has no active workflow -- e.g. a workflow that was
	deactivated after its Workflow Action rows were already created, the
	one case where an entry in this inbox can end up without any workflow
	transitions available at all."""
	_check_access()
	doc = _get_doc(doctype, docname)

	workflow_name = get_workflow_name(doctype)
	if workflow_name:
		return {"has_workflow": True, "transitions": get_transitions(doc), "docstatus_actions": []}

	actions = []
	if doc.docstatus == 0:
		actions.append({"action": "save", "label": _("Save Draft")})
		if doc.meta.is_submittable:
			actions.append({"action": "submit", "label": _("Submit")})
	elif doc.docstatus == 1:
		actions.append({"action": "cancel", "label": _("Cancel")})
	elif doc.docstatus == 2 and doc.meta.is_submittable:
		actions.append({"action": "amend", "label": _("Amend")})

	return {"has_workflow": False, "transitions": [], "docstatus_actions": actions}


def _guarded_mutation(doctype, docname, fn, action_label):
	doc = frappe.get_doc(doctype, docname)
	try:
		return fn(doc)
	except frappe.ValidationError:
		# Already a clean, specific, user-facing message -- don't mask it.
		raise
	except Exception:
		frappe.log_error(title="Kashef Chat: document action error", message=frappe.get_traceback())
		frappe.throw(
			_("Could not {0} this document. Please check its current state and try again.").format(action_label)
		)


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

	# The reliable trigger for the live "removed from Pending" push -- see
	# kashef_chat/approvals/notifications.py's module docstring for why the
	# Workflow Action doctype's own on_update hook can't be relied on for
	# this in Frappe's normal completion path.
	notifications.notify_resolved(doctype, docname)

	return {"ok": True}


@frappe.whitelist()
def save_document(doctype, docname):
	_check_access()

	def _do(doc):
		doc.check_permission("write")
		doc.save()
		return {"ok": True}

	return _guarded_mutation(doctype, docname, _do, _("save"))


@frappe.whitelist()
def submit_document(doctype, docname):
	_check_access()

	def _do(doc):
		doc.check_permission("submit")
		doc.submit()
		return {"ok": True}

	return _guarded_mutation(doctype, docname, _do, _("submit"))


@frappe.whitelist()
def cancel_document(doctype, docname):
	_check_access()

	def _do(doc):
		doc.check_permission("cancel")
		doc.cancel()
		return {"ok": True}

	return _guarded_mutation(doctype, docname, _do, _("cancel"))


@frappe.whitelist()
def amend_document(doctype, docname):
	_check_access()

	def _do(doc):
		doc.check_permission("amend")
		new_doc = frappe.copy_doc(doc)
		new_doc.amended_from = doc.name
		new_doc.docstatus = 0
		new_doc.insert()
		return {"ok": True, "new_docname": new_doc.name}

	return _guarded_mutation(doctype, docname, _do, _("amend"))


@frappe.whitelist()
def get_document_form_url(doctype, docname):
	_check_access()
	_get_doc(doctype, docname)
	return frappe.utils.get_url_to_form(doctype, docname)
