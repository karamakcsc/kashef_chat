"""Install-time defaults for kashef_chat and the apps built on it.

An app describes what a new site should start with as a list of "specs"
(its `kashef_defaults` hook names a function returning them):

- {"type": "single", "doctype", "fields": {field: value}, "keep_empty": [...],
  "tables": {table: {"key", "rows", "mode"}}}: a Single doctype. A field
  takes its value when it was never stored (a fresh site, or a field added by
  a later version), or when it is stored empty, except a Check (0 is a
  choice) and the `keep_empty` fields, where empty is a choice too (e.g. a
  reader's model override: empty = the row's own model). Table rows: mode "missing" adds the rows whose key is
  not there yet (Providers); mode "empty" fills a table only when it has no
  rows (role lists). A table with "install_only": true is applied only when
  the app is installed (and by a one-time patch for sites that had the app
  before), never by migrate: a row a site deleted on purpose stays deleted.
  "row_refs": {field: {"doctype", "table", "key"}} names fields whose value
  is a row of a table (a provider name): such a default is filled only while
  that row exists, so a missing row never makes the save fail validation.
- {"type": "records", "doctype", "key", "rows"}: records added when no record
  has that key. Existing records are never changed.
- {"type": "fac", "plugins", "tools"}: Frappe Assistant Core flags (applied by
  the owning app, compared here).
- {"type": "desktop_icons", "app"}: the app's own icon files (app content,
  re-imported by migrate), compared with the site's rows.

Applying is idempotent: what it fills is no longer empty the second time.
Secrets are never part of a spec: a field or column that is a Password, or
whose name holds key/secret/token/password, is skipped everywhere.

The pure functions (missing_fields, rows_to_add, compare_values) carry the
rules and are tested without a site (tests/test_install_defaults.py)."""

import json
import re

EMPTY = (None, "")
SECRET = re.compile(r"key|secret|token|password", re.IGNORECASE)


def is_secret(fieldname, fieldtype=None):
	return fieldtype == "Password" or bool(SECRET.search(fieldname or ""))


# ---------------------------------------------------------------- pure rules


def missing_fields(stored, defaults, fieldtypes, keep_empty=()):
	"""{field: default} for the fields to fill.

	stored: the Single's stored values ({field: value}, only the fields that
	have a row; frappe stores every field, empty ones too, when a Single is
	saved). A field is filled when it has no stored value, or its stored value
	is empty and empty is not a choice (a Check, or a keep_empty field)."""
	out = {}
	for field, value in defaults.items():
		if is_secret(field, fieldtypes.get(field)):
			continue
		if field not in stored:
			out[field] = value
		elif fieldtypes.get(field) != "Check" and field not in keep_empty and stored[field] in EMPTY:
			out[field] = value
	return out


def rows_to_add(existing, wanted, key, mode="missing"):
	"""The wanted rows to append. mode "missing": rows whose key isn't in
	`existing`; "empty": every wanted row, but only when `existing` is empty.
	Secret columns are dropped from what is added."""
	if mode == "empty":
		add = [] if existing else list(wanted)
	else:
		have = {r.get(key) for r in existing}
		add = [w for w in wanted if w.get(key) not in have]
	return [{k: v for k, v in w.items() if not is_secret(k)} for w in add]


def drop_dangling(todo, refs, names):
	"""todo without the fields whose default names a row that doesn't exist.
	refs: {field: ref}; names: {field: set of existing row keys}."""
	return {f: v for f, v in todo.items() if f not in refs or v in names.get(f, set())}


def same_value(a, b):
	"""Loose equality for a stored value and a default (0.005 vs "0.005", 1 vs "1")."""
	if a in EMPTY and b in EMPTY:
		return True
	try:
		return float(a) == float(b)
	except (TypeError, ValueError):
		return str(a) == str(b)


def compare_values(stored, defaults, fieldtypes, keep_empty=()):
	"""[(field, site value, default, status)] for every default field.
	status: "same", "different", "empty" (migrate will fill it), or "kept
	empty" (empty is the site's choice: a keep_empty field)."""
	out = []
	for field, value in defaults.items():
		if is_secret(field, fieldtypes.get(field)):
			continue
		filled = missing_fields(stored, {field: value}, fieldtypes, keep_empty)
		if same_value(stored.get(field), value):
			status = "same"
		elif filled:
			status = "empty"
		elif stored.get(field) in EMPTY and field in keep_empty:
			status = "kept empty"
		else:
			status = "different"
		out.append((field, stored.get(field), value, status))
	return out


def compare_rows(existing, wanted, key, mode="missing"):
	"""[(key, status, details)] for wanted rows: "same", "missing" (migrate adds
	it, or for mode "empty": the table is empty and will be filled),
	"different" (kept as the site has it), "site only" for extra rows."""
	have = {r.get(key): r for r in existing}
	out = []
	if mode == "empty" and not existing:
		return [(w.get(key), "missing", "") for w in wanted]
	for w in wanted:
		row = have.get(w.get(key))
		if row is None:
			out.append((w.get(key), "missing" if mode == "missing" else "different", ""))
			continue
		diff = {
			k: (row.get(k), v)
			for k, v in w.items()
			if not is_secret(k) and k != key and not same_value(row.get(k), v)
		}
		out.append((w.get(key), "different" if diff else "same", diff or ""))
	wanted_keys = {w.get(key) for w in wanted}
	out += [(k, "site only", "") for k in have if k not in wanted_keys]
	return out


# ---------------------------------------------------------------- on a site


def _fieldtypes(meta):
	return {df.fieldname: df.fieldtype for df in meta.fields}


def _stored(doctype):
	import frappe

	return frappe.db.get_singles_dict(doctype, cast=True)


def _row_names(ref, doc=None):
	import frappe

	if doc is not None and ref.get("doctype") in (None, doc.doctype):
		rows = doc.get(ref["table"])
	else:
		rows = frappe.get_single(ref["doctype"]).get(ref["table"])
	return {r.get(ref["key"]) for r in rows}


def apply_single(spec, install=False):
	"""Fill the empty fields and add the missing rows of one Single. Returns
	what changed ([] the second time). install: also the install_only tables."""
	import frappe

	doctype = spec["doctype"]
	meta = frappe.get_meta(doctype)
	fields = {f: v for f, v in spec.get("fields", {}).items() if meta.has_field(f)}
	todo = missing_fields(_stored(doctype), fields, _fieldtypes(meta), spec.get("keep_empty", ()))
	doc = frappe.get_single(doctype)
	changed = []
	# Rows first: a field can name a row (file_reading_provider), and validate checks it.
	for table, t in (spec.get("tables") or {}).items():
		if not meta.has_field(table) or (t.get("install_only") and not install):
			continue
		existing = [r.as_dict() for r in doc.get(table)]
		for row in rows_to_add(existing, t["rows"], t["key"], t.get("mode", "missing")):
			doc.append(table, row)
			changed.append(f"{table}: {row.get(t['key'])}")
	refs = spec.get("row_refs") or {}
	todo = drop_dangling(todo, refs, {f: _row_names(r, doc) for f, r in refs.items() if f in todo})
	for field, value in todo.items():
		doc.set(field, value)
		changed.append(field)
	if changed:
		doc.flags.ignore_permissions = True
		doc.flags.ignore_mandatory = True
		doc.save()
	return changed


def apply_records(spec):
	import frappe

	added = []
	for row in spec["rows"]:
		name = row.get(spec["key"])
		if frappe.db.exists(spec["doctype"], name):
			continue
		doc = frappe.new_doc(spec["doctype"])
		doc.update({k: v for k, v in row.items() if not is_secret(k)})
		if spec["key"] == "name":
			doc.name = name
			doc.flags.name_set = True
		doc.flags.ignore_permissions = True
		doc.insert()
		added.append(name)
	return added


def apply(specs, install=False):
	"""Apply the single and records specs (FAC and icons are left to their owner).
	install: True from after_install and the one-time patch, False from migrate."""
	done = {}
	for spec in specs:
		if spec["type"] == "single":
			done[spec["doctype"]] = apply_single(spec, install)
		elif spec["type"] == "records":
			done[spec["doctype"]] = apply_records(spec)
	return done


# ---------------------------------------------------------------- read-only check


def check_single(spec):
	import frappe

	doctype = spec["doctype"]
	meta = frappe.get_meta(doctype)
	stored = _stored(doctype)
	fields = {f: v for f, v in spec.get("fields", {}).items() if meta.has_field(f)}
	lines = [("field", f, site, default, status) for f, site, default, status in compare_values(stored, fields, _fieldtypes(meta), spec.get("keep_empty", ()))]
	doc = frappe.get_single(doctype)
	for table, t in (spec.get("tables") or {}).items():
		existing = [r.as_dict() for r in doc.get(table)]
		for key, status, diff in compare_rows(existing, t["rows"], t["key"], t.get("mode", "missing")):
			if status == "missing" and t.get("install_only"):
				status = "missing (added only at install: kept deleted)"
			lines.append(("row", f"{table}: {key}", json.dumps(diff, ensure_ascii=False, default=str) if diff else "", "", status))
	return lines


def check_records(spec):
	import frappe

	existing = frappe.get_all(spec["doctype"], fields=["*"])
	wanted_keys = {r.get(spec["key"]) for r in spec["rows"]}
	existing = [r for r in existing if r.get(spec["key"]) in wanted_keys]
	return [
		("record", key, json.dumps(diff, ensure_ascii=False, default=str) if diff else "", "", status)
		for key, status, diff in compare_rows(existing, spec["rows"], spec["key"])
		if status != "site only"
	]


def check_fac(spec):
	import frappe

	lines = []
	for plugin in spec.get("plugins", []):
		on = frappe.db.get_value("FAC Plugin Configuration", plugin, "enabled")
		lines.append(("fac plugin", plugin, on, 1, "same" if on == 1 else ("missing" if on is None else "different")))
	for tool in spec.get("tools", []):
		on = frappe.db.get_value("FAC Tool Configuration", tool, "enabled")
		lines.append(("fac tool", tool, on, 1, "same" if on == 1 else ("missing" if on is None else "different")))
	return lines


def check_desktop_icons(spec):
	import os

	import frappe

	lines = []
	folder = frappe.get_app_path(spec["app"], "desktop_icon")
	if not os.path.isdir(folder):
		return lines
	for fname in sorted(os.listdir(folder)):
		if not fname.endswith(".json"):
			continue
		with open(os.path.join(folder, fname), encoding="utf-8") as f:
			icon = json.load(f)
		file_roles = sorted(r["role"] for r in icon.get("roles") or [])
		if not frappe.db.exists("Desktop Icon", icon["name"]):
			lines.append(("desktop icon", icon["name"], None, file_roles, "missing"))
			continue
		site_roles = sorted(frappe.get_all("Has Role", filters={"parenttype": "Desktop Icon", "parent": icon["name"]}, pluck="role"))
		status = "same" if site_roles == file_roles else "different (the app file is imported by migrate)"
		lines.append(("desktop icon roles", icon["name"], site_roles, file_roles, status))
	return lines


CHECKS = {
	"single": check_single,
	"records": check_records,
	"fac": check_fac,
	"desktop_icons": check_desktop_icons,
}


def all_specs():
	"""Every installed app's specs, through the `kashef_defaults` hook."""
	import frappe

	out = []
	# Read each installed app's hooks.py, not the cached merge: the check must
	# see the code on disk even before a migrate or clear-cache, and it writes
	# nothing (not even the hooks cache).
	paths = []
	for app in frappe.get_installed_apps():
		paths += frappe.get_hooks("kashef_defaults", app_name=app) or []
	for path in paths:
		app = path.split(".", 1)[0]
		for spec in frappe.get_attr(path)():
			out.append((app, spec))
	return out


def check_site():
	"""[(app, kind, name, site value, default, status)], read only."""
	rows = []
	for app, spec in all_specs():
		for line in CHECKS[spec["type"]](spec):
			rows.append((app, *line))
	return rows
