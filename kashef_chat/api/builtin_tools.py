"""Tools kashef_chat itself offers to the model, next to Frappe Assistant
Core's, during in-process chat turns only (agent.run(builtin_tools=True)).
MCP clients and the mobile app never see them.

read_attachment: the vision transcription of a photo or scanned PDF, on
demand. Attachments are read without vision up front (utils/file_reader.py,
defer_vision): text layers, spreadsheets and documents still arrive inline,
but a photo is only transcribed when the model asks, so a turn whose files
another tool takes over (e.g. a reconciliation) no longer pays for a vision
pass and a transcript it doesn't need.
"""

import os

import frappe
from frappe import _

from kashef_chat.utils import file_reader

READ_ATTACHMENT = "read_attachment"

TOOLS = [
	{
		"name": READ_ATTACHMENT,
		"description": (
			"Read an attached photo or scanned PDF (vision transcription of its pages) when the message says it "
			"has NOT been read yet and the user needs its content. Pass the file_url exactly as given in the "
			"attachment line. Don't use it when another tool will process the file."
		),
		"input_schema": {
			"type": "object",
			"properties": {
				"file_url": {"type": "string", "description": "file_url from the attachment line"}
			},
			"required": ["file_url"],
		},
	}
]
NAMES = {t["name"] for t in TOOLS}


def execute(name, arguments):
	"""Returns text for the model. The user's own File permission applies
	(file_reader.get_readable_file inside read_attachments)."""
	if name != READ_ATTACHMENT:
		frappe.throw(_("Unknown tool {0}").format(name))
	file_url = (arguments or {}).get("file_url") or ""
	if not file_reader.get_readable_file(file_url):
		frappe.throw(_("File not found or not permitted"), frappe.PermissionError)
	settings = frappe.get_single("Kashef Chat Settings")
	reader_row = settings.get_file_reading_provider_row(settings.get_provider_row())
	context, _images = file_reader.read_attachments(
		[{"name": os.path.basename(file_url), "url": file_url}], reader_row, defer_vision=False
	)
	return context
