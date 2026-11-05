"""Chat text that survives the Note's HTML sanitizer unchanged.

Note.content is a Text Editor field, so every save runs Frappe's sanitize_html
over the whole AICHAT_V1 content. That:
- stripped <open_document .../> (document cards vanished from History) and
  <chart> tags;
- escaped every "<", ">" and "&" in the text, so "1 < 2" came back as "1 &lt; 2",
  and a URL's "&" as "&amp;".

Writing:
1. Each message's text is cleaned the way it always was, by the sanitizer
   (passed in, so this module stays pure), except that a strict
   <open_document doctype="…" docname="…"/> and <chart>…</chart> blocks are
   set aside first and put back after. The escaping the sanitizer added is
   undone, so a plain "<" stays a "<". A <script> is still stripped.
2. The JSON payload writes "<", ">" and "&" as \\u003c, \\u003e, \\u0026. Those
   are standard JSON escapes and decode to the same strings in any parser
   (Python, the mobile app's Dart). The sanitizer then finds nothing to change
   in the payload: on poc the stored content was byte-identical.

Reading: a payload with a raw "&" was written before this change, so its texts
are HTML-unescaped once.

The AICHAT_V1 keys and markers are unchanged.

Pure (no frappe import): tests/test_display_blocks.py.
"""

import html
import re

KEEP_RX = re.compile(
	r'<open_document\s+doctype="[^"\\<>]{1,140}"\s+docname="[^"\\<>]{1,140}"\s*/?>|<chart>.*?</chart>',
	re.S,
)
TOKEN = "\ue000KCKEEP{}\ue001"
TOKEN_RX = re.compile("\ue000KCKEEP(\\d+)\ue001")


def clean(text, sanitize):
	"""Sanitize a message's text, keeping document cards and chart blocks."""
	if not text or ("<" not in text and ">" not in text and "&" not in text):
		return text
	kept = []

	def keep(match):
		kept.append(match.group(0))
		return TOKEN.format(len(kept) - 1)

	protected = KEEP_RX.sub(keep, text)
	cleaned = html.unescape(sanitize(protected))
	return TOKEN_RX.sub(lambda m: kept[int(m.group(1))] if int(m.group(1)) < len(kept) else "", cleaned)


def escape_payload(payload):
	"""JSON text with <, > and & as unicode escapes (same decoded value)."""
	return payload.replace("&", "\\u0026").replace("<", "\\u003c").replace(">", "\\u003e")


def is_legacy(payload):
	"""Written before escape_payload: the sanitizer left HTML entities in it."""
	return "&" in payload
