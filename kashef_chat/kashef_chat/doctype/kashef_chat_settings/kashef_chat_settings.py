import frappe
from frappe import _
from frappe.model.document import Document


class KashefChatSettings(Document):
	def validate(self):
		if self.default_provider:
			names = {row.provider_name for row in self.providers}
			if self.default_provider not in names:
				frappe.throw(
					_("Default Provider {0} does not match any row in the Providers table").format(
						self.default_provider
					)
				)
		if self.get("file_reading_provider"):
			names = {row.provider_name for row in self.providers}
			if self.file_reading_provider not in names:
				frappe.throw(
					_("File Reading Provider {0} does not match any row in the Providers table").format(
						self.file_reading_provider
					)
				)

	def get_file_reading_provider_row(self, chat_provider_row):
		"""The row used to transcribe photos/scanned pages (utils/file_reader.py):
		the configured File Reading Provider if it's enabled, else the chat's own."""
		for row in self.providers:
			if row.is_enabled and row.provider_name == self.get("file_reading_provider"):
				return row
		return chat_provider_row

	def get_provider_row(self, provider_name=None):
		"""Resolve the Kashef Chat Provider row to use: explicit name, else default, else first enabled."""
		enabled = [row for row in self.providers if row.is_enabled]

		if provider_name:
			for row in enabled:
				if row.provider_name == provider_name:
					return row
			frappe.throw(_("Provider {0} was not found or is disabled").format(provider_name))

		if self.default_provider:
			for row in enabled:
				if row.provider_name == self.default_provider:
					return row

		if enabled:
			return enabled[0]

		frappe.throw(_("No enabled LLM provider is configured in Kashef Chat Settings"))
