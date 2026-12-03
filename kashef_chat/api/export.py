"""
Table export/email actions for the Desk table renderer -- feature parity
with the mobile app's message_renderer.dart export toolbar, adapted to use
Frappe's own capabilities server-side rather than porting the mobile app's
client-side PDF/Excel generation packages.

PDF generation deliberately does NOT use Frappe core's own
`frappe.utils.pdf.get_pdf` (wkhtmltopdf-based) or the Chrome PDF generator --
neither wkhtmltopdf nor a Chrome/Chromium binary is installed on this bench,
and installing either needs system-package access this session doesn't have.
Instead this uses `reportlab` (pure Python, no system binary) with the
DejaVu Sans font (bundled in kashef_chat/fonts/), which --
confirmed via its cmap table, not assumed -- actually covers the Arabic
Unicode block. Since reportlab does no text shaping itself, Arabic runs are
pre-shaped and bidi-reordered with `arabic_reshaper`/`python-bidi` before
being handed to the table.

The two font files ship inside this app (kashef_chat/fonts/, Bitstream Vera
license, see LICENSE-DejaVu.txt there), so a fresh `bench get-app` has them
with no OS-level `apt install` step. The system copy from `fonts-dejavu-core`
is only a fallback if the bundled file is ever missing. With neither,
`_build_table_pdf` below still works (falls back to reportlab's built-in
Helvetica) but Arabic table content silently renders as blank/garbled boxes
-- Helvetica has no Arabic glyphs at all.

Excel export uses Frappe's own `frappe.utils.xlsxutils` -- xlsx cells are
plain Unicode strings, so Arabic/RTL text needs no special handling there.

"Send via system" email uses `frappe.sendmail` (Frappe's own email-sending
API) with the same PDF attached. The mobile app's own web build cannot do a
true attached send at all for its "send by email" button -- a `mailto:`
link has no attachment support in any browser (a real, documented
limitation in the reference app, not something specific to this port). The
"open in email app" option here reproduces that same mailto:+download
workaround; "send via system" is the genuine improvement a server-backed
Desk app can offer over it.
"""

import json
import os
import re
from io import BytesIO

import arabic_reshaper
import frappe
from bidi.algorithm import get_display
from frappe import _
from frappe.utils.xlsxutils import build_xlsx_response
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4, landscape
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import Paragraph, SimpleDocTemplate, Table, TableStyle

_BUNDLED_FONTS_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "fonts")
_SYSTEM_FONTS_DIR = "/usr/share/fonts/truetype/dejavu"


def _font_path(filename):
	"""The copy bundled with the app first, so no apt package is needed; the
	system copy only if the bundled one is missing."""
	bundled = os.path.join(_BUNDLED_FONTS_DIR, filename)
	return bundled if os.path.exists(bundled) else os.path.join(_SYSTEM_FONTS_DIR, filename)


DEJAVU_REGULAR = _font_path("DejaVuSans.ttf")
DEJAVU_BOLD = _font_path("DejaVuSans-Bold.ttf")
ARABIC_RX = re.compile("[" + chr(0x0590) + "-" + chr(0x08FF) + "]")

# Caps on what a single export/email request can build -- these are chat
# table exports (a handful to a few hundred rows in normal use), not a bulk
# reporting tool, so an unbounded rows/headers list is only ever a way to
# force this endpoint into doing disproportionate PDF/Excel-generation work.
MAX_EXPORT_ROWS = 5000
MAX_EXPORT_COLUMNS = 50

_fonts_registered = False


def _parse(value):
	return json.loads(value) if isinstance(value, str) else value


def _validate_table_size(headers, rows):
	if headers and len(headers) > MAX_EXPORT_COLUMNS:
		frappe.throw(_("Cannot export more than {0} columns").format(MAX_EXPORT_COLUMNS))
	if rows and len(rows) > MAX_EXPORT_ROWS:
		frappe.throw(_("Cannot export more than {0} rows").format(MAX_EXPORT_ROWS))


def _validate_recipient(recipient):
	"""Only the acting user's own address or another real, enabled User on
	this site -- closes the arbitrary-external-address relay without
	changing who can use this feature (any logged-in user emailing data
	they already have access to view is still in-scope, per @frappe.whitelist())."""
	recipient = (recipient or "").strip()
	if not recipient:
		frappe.throw(_("Recipient is required"))
	if recipient == frappe.session.user:
		return
	if frappe.db.exists("User", {"email": recipient, "enabled": 1}):
		return
	frappe.throw(_("Recipient must be your own email address or an existing user in the system"))


def _safe_filename(name):
	return frappe.utils.strip(name or "table").replace("/", "-").replace(" ", "_") or "table"


def _register_pdf_fonts():
	global _fonts_registered
	if _fonts_registered:
		return
	if os.path.exists(DEJAVU_REGULAR):
		pdfmetrics.registerFont(TTFont("DejaVuSans", DEJAVU_REGULAR))
	if os.path.exists(DEJAVU_BOLD):
		pdfmetrics.registerFont(TTFont("DejaVuSans-Bold", DEJAVU_BOLD))
	_fonts_registered = True


def _shape(value):
	"""reportlab draws glyphs left-to-right in string order with no shaping of
	its own, so Arabic runs must be pre-shaped (joined letterforms) and
	bidi-reordered (visual RTL order) before reaching the table -- otherwise
	Arabic text renders as disconnected, wrong-order characters."""
	text = "" if value is None else str(value)
	if ARABIC_RX.search(text):
		return get_display(arabic_reshaper.reshape(text))
	return text


def _build_table_pdf(headers, rows, title=None):
	_register_pdf_fonts()
	base_font = "DejaVuSans" if os.path.exists(DEJAVU_REGULAR) else "Helvetica"
	bold_font = "DejaVuSans-Bold" if os.path.exists(DEJAVU_BOLD) else "Helvetica-Bold"

	buffer = BytesIO()
	doc = SimpleDocTemplate(buffer, pagesize=landscape(A4), title=title or "Table export")
	elements = []

	if title:
		title_style = getSampleStyleSheet()["Heading3"]
		title_style.fontName = bold_font
		elements.append(Paragraph(_shape(title), title_style))

	data = [[_shape(h) for h in headers]] + [[_shape(c) for c in row] for row in rows]
	table = Table(data, repeatRows=1)
	table.setStyle(
		TableStyle(
			[
				("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#f4f5f6")),
				("FONTNAME", (0, 0), (-1, 0), bold_font),
				("FONTNAME", (0, 1), (-1, -1), base_font),
				("FONTSIZE", (0, 0), (-1, -1), 8),
				("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#cccccc")),
				("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
			]
		)
	)
	elements.append(table)
	doc.build(elements)
	return buffer.getvalue()


@frappe.whitelist()
def export_table_pdf(headers, rows, title=None):
	headers = _parse(headers)
	rows = _parse(rows)
	_validate_table_size(headers, rows)
	pdf = _build_table_pdf(headers, rows, title)
	frappe.local.response.filename = f"{_safe_filename(title)}.pdf"
	frappe.local.response.filecontent = pdf
	frappe.local.response.type = "pdf"


@frappe.whitelist()
def export_table_excel(headers, rows, filename=None):
	headers = _parse(headers)
	rows = _parse(rows)
	_validate_table_size(headers, rows)
	data = [headers] + rows
	build_xlsx_response(data, _safe_filename(filename))


@frappe.whitelist()
def send_table_email(recipient, subject, headers, rows, title=None):
	_validate_recipient(recipient)
	headers = _parse(headers)
	rows = _parse(rows)
	_validate_table_size(headers, rows)
	pdf = _build_table_pdf(headers, rows, title)

	frappe.sendmail(
		recipients=[recipient],
		subject=subject or _("Table export from Kashef"),
		message=f"<p>{_('Please find the attached table.')}</p>",
		attachments=[{"fname": f"{_safe_filename(title)}.pdf", "fcontent": pdf}],
	)
