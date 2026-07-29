"""Resolves a Department to the User(s) who should receive Collaborate
traffic addressed to it (a shared conversation, or a department request).

Checked directly against this installation rather than assumed: the core
`Department` doctype (erpnext.setup.doctype.department) has no head/approver
field of any kind -- its own doctype meta is just `department_name`,
`parent_department`, `company`, `is_group`, `disabled`, `lft`/`rgt`. The
`Department Approver` child table (and the `leave_approvers`/
`expense_approvers`/`shift_request_approver` Table fields that would point at
it) ships with the separate `hrms` app, not with plain `erpnext` -- and `hrms`
is not installed on this site (confirmed via `bench list-apps`), so those
fields don't exist here either.

What's guaranteed to exist wherever this app runs is `Employee.department` +
`Employee.user_id` -- both core fields on erpnext's own Employee doctype
(erpnext/setup/doctype/employee), which has no dependency on hrms. So a
department is resolved to the Users linked to it via active Employee
records, not via a head-of-department field that doesn't exist in this
install.
"""

import frappe


def resolve_department_users(department):
	"""All distinct Users linked to `department` through an active Employee
	record with a linked User account, oldest Employee record first."""
	if not department:
		return []

	rows = frappe.get_all(
		"Employee",
		filters={"department": department, "user_id": ["!=", ""], "status": "Active"},
		fields=["user_id"],
		order_by="creation asc",
	)

	seen = []
	for row in rows:
		if row.user_id and row.user_id not in seen:
			seen.append(row.user_id)
	return seen


def resolve_department_primary_user(department):
	"""One deterministic recipient, for flows that need exactly a single user
	(sharing a conversation: `Kashef Chat Direct Message.recipient` is a
	single Link field, not a list) -- the earliest-created Employee in the
	department with a linked User account. This is a documented stand-in for
	a real head-of-department field, not a guess at one, since no such field
	exists in this install (see module docstring)."""
	users = resolve_department_users(department)
	return users[0] if users else None
