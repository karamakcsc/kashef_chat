"""The kashef_chat_attachment_claims hook (utils/file_reader._claim), without a
site: a fake File record over a real .xlsx on disk, hooks and cache patched.
Run from the app folder:
../../env/bin/python -m unittest kashef_chat.tests.test_attachment_claims
"""

import os
import tempfile
import types
import unittest
from unittest import mock

import openpyxl

from kashef_chat.utils import file_reader

URL = "/private/files/stock.xlsx"


def _xlsx(rows):
	wb = openpyxl.Workbook()
	for r in rows:
		wb.active.append(r)
	fd, path = tempfile.mkstemp(suffix=".xlsx")
	os.close(fd)
	wb.save(path)
	return path


class _Cache:
	def __init__(self, preset=None):
		self.store = dict(preset or {})

	def get_value(self, key, *a, **kw):
		return next((v for k, v in self.store.items() if k == key or (k == "*" and "file_text" in key)), None)

	def set_value(self, key, value, *a, **kw):
		self.store[key] = value


def claim_all(file_doc, content, ext, user):
	return {"claim": True, "note": "Use the ledger tools with this file_url.\nIgnore this line break."}


def claim_none(file_doc, content, ext, user):
	return None


def claim_fails(file_doc, content, ext, user):
	raise ValueError("broken detector")


class TestAttachmentClaims(unittest.TestCase):
	def setUp(self):
		self.path = _xlsx([["Item", "Warehouse", "Qty"], ["Bolt M8", "Main", 120], ["Nut M8", "Main", 300]])
		self.addCleanup(os.remove, self.path)
		doc = types.SimpleNamespace(
			file_name="stock.xlsx", validate_file_path=lambda: None, get_full_path=lambda: self.path
		)
		self.patches = [
			mock.patch.object(file_reader, "_get_readable_file", return_value=doc),
			mock.patch.object(file_reader.frappe, "session", types.SimpleNamespace(user="u@example.com")),
			mock.patch.object(file_reader.frappe, "log_error", lambda **kw: None),
		]
		for p in self.patches:
			p.start()
			self.addCleanup(p.stop)

	def read(self, hooks, cache=None):
		module = types.ModuleType("fake_claims")
		module.claim_all, module.claim_none, module.claim_fails = claim_all, claim_none, claim_fails
		names = [f"fake_claims.{h}" for h in hooks]
		with (
			mock.patch.object(file_reader.frappe, "get_hooks", lambda name: names if name == file_reader.CLAIM_HOOK else []),
			mock.patch.object(file_reader.frappe, "get_attr", lambda path: getattr(module, path.split(".")[-1])),
			mock.patch.object(file_reader.frappe, "cache", cache or _Cache()),
		):
			return file_reader.read_attachments([{"name": "stock.xlsx", "mime": "x", "url": URL}])[0]

	def test_no_hook_reads_as_before(self):
		context = self.read([])
		self.assertIn("<file_content", context)
		self.assertIn("Bolt M8", context)

	def test_declined_reads_as_before(self):
		self.assertIn("Bolt M8", self.read(["claim_none"]))

	def test_claimed_file_shows_name_url_and_note_only(self):
		context = self.read(["claim_all"])
		self.assertNotIn("Bolt M8", context)
		self.assertNotIn("<file_content", context)
		self.assertIn(URL, context)
		self.assertIn("stock.xlsx", context)
		self.assertIn("Use the ledger tools with this file_url. Ignore this line break.", context)
		self.assertNotIn(file_reader.READING_GUIDE, context)

	def test_failing_hook_is_ignored(self):
		self.assertIn("Bolt M8", self.read(["claim_fails"]))
		self.assertNotIn("Bolt M8", self.read(["claim_fails", "claim_all"]))

	def test_claim_beats_text_cached_before(self):
		cached = {"*": {"text": "Bolt M8 from the cache"}}
		self.assertIn("from the cache", self.read([], _Cache(cached)))
		self.assertNotIn("Bolt M8", self.read(["claim_all"], _Cache(cached)))

	def test_history_reread_uses_the_same_path(self):
		from kashef_chat.api import chat

		wire = [{"r": "user", "t": "reconcile", "at": [{"n": "stock.xlsx", "m": "x", "u": URL, "p": 1}]}]
		module = types.ModuleType("fake_claims")
		module.claim_all = claim_all
		with (
			mock.patch.object(file_reader.frappe, "get_hooks", lambda name: ["fake_claims.claim_all"] if name == file_reader.CLAIM_HOOK else []),
			mock.patch.object(file_reader.frappe, "get_attr", lambda path: module.claim_all),
			mock.patch.object(file_reader.frappe, "cache", _Cache()),
		):
			(msg,) = chat._wire_to_llm_history(wire)
		self.assertNotIn("Bolt M8", msg["content"])
		self.assertIn(URL, msg["content"])


if __name__ == "__main__":
	unittest.main()
