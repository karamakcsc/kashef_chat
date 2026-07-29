import frappe
from frappe import _
from frappe.model.document import Document


class KashefChatRoomMember(Document):
	def validate(self):
		existing = frappe.db.exists(
			"Kashef Chat Room Member",
			{"room": self.room, "user": self.user, "name": ["!=", self.name]},
		)
		if existing:
			frappe.throw(_("{0} is already a member of this room").format(self.user))
