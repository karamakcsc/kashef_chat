import frappe
from frappe import _
from frappe.model.document import Document


class KashefChatDirectMessage(Document):
	def validate(self):
		if self.recipient == self.sender:
			frappe.throw(_("You cannot send a message to yourself"))
