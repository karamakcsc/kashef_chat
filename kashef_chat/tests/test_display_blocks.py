"""Tests for verbatim display blocks and for chat text surviving the Note
sanitizer (history/safe_text.py). No site needed:

    cd apps/kashef_chat   # from the bench root
    ../../env/bin/python -m unittest kashef_chat.tests.test_display_blocks -v
"""

import html
import re
import unittest
from types import SimpleNamespace
from typing import ClassVar
from unittest import mock

from kashef_chat.history import safe_text
from kashef_chat.utils import display_blocks

TABLE = "| البند | القيمة |\n|---|---|\n| الفرق | 1,187.150 JOD |"
BLOCK = {
	"id": "recon-summary-KRC-2026-00003",
	"markdown": TABLE + '\n\n<open_document doctype="Kashef Reconciliation" docname="KRC-2026-00003"/>',
}


class TestExtract(unittest.TestCase):
	def test_block_is_taken_out_of_the_model_result(self):
		result, block = display_blocks.extract({"status": "Review", "display_block": BLOCK})
		self.assertEqual(result, {"status": "Review", "display_block_id": BLOCK["id"]})
		self.assertEqual(block["markdown"], BLOCK["markdown"])

	def test_invalid_blocks_are_ignored(self):
		for bad in ({"id": "bad id!", "markdown": "x"}, {"id": "ok", "markdown": ""}, "text"):
			result, block = display_blocks.extract({"a": 1, "display_block": bad})
			self.assertIsNone(block)
			self.assertNotIn("display_block", result)
		self.assertEqual(display_blocks.extract("plain"), ("plain", None))


class TestApply(unittest.TestCase):
	blocks: ClassVar = {BLOCK["id"]: BLOCK["markdown"]}

	def test_placeholder_replaced_verbatim(self):
		out = display_blocks.apply(f'هذا الملخص: <kashef_block id="{BLOCK["id"]}"/> انتهى.', self.blocks)
		self.assertIn(BLOCK["markdown"], out)
		self.assertNotIn("kashef_block", out)
		# The table starts on its own line, so the renderer sees it as a table.
		self.assertIn("\n\n| البند | القيمة |", out)

	def test_missing_placeholder_appended(self):
		out = display_blocks.apply("الفرق قبل المراجعة.", self.blocks)
		self.assertTrue(out.startswith("الفرق قبل المراجعة."))
		self.assertTrue(out.endswith(BLOCK["markdown"]))

	def test_unknown_id_dropped(self):
		out = display_blocks.apply('أ <kashef_block id="nope"/> ب', {})
		self.assertEqual(out, "أ  ب")

	def test_each_block_once(self):
		out = display_blocks.apply(f'<kashef_block id="{BLOCK["id"]}"/>', self.blocks)
		self.assertEqual(out.count(TABLE), 1)


class FakeLLM:
	"""Turn 1: call the tool. Turn 2: the final reply with a placeholder."""

	def __init__(self):
		self.calls = 0

	def send(self, messages, system_prompt="", tools=None):
		self.calls += 1
		if self.calls == 1:
			return {
				"content": "",
				"tool_calls": [
					{
						"id": "t1",
						"name": "kashef_recon_get_summary",
						"input": {"reconciliation": "KRC-2026-00003"},
					}
				],
			}
		return {
			"content": f'الملخص:\n<kashef_block id="{BLOCK["id"]}"/>',
			"tool_calls": None,
			"tokens_used": 1,
		}


class TestAgentRun(unittest.TestCase):
	def run_agent(self, flag):
		from kashef_chat.api import agent

		with (
			mock.patch.object(agent, "get_provider", return_value=FakeLLM()),
			mock.patch.object(
				agent.fac_bridge, "fetch_tools", return_value=[{"name": "kashef_recon_get_summary"}]
			),
			mock.patch.object(
				agent.fac_bridge, "execute_tool", return_value={"status": "Review", "display_block": BLOCK}
			),
		):
			return agent.run(SimpleNamespace(max_agent_iterations=5), None, [], "", display_blocks=flag)

	def test_flag_on_substitutes(self):
		reply = self.run_agent(True)
		self.assertIn(BLOCK["markdown"], reply["content"])
		self.assertNotIn("kashef_block", reply["content"])
		# The model saw the id, never the markdown.
		self.assertIn("display_block_id", reply["tool_calls"][0]["output"])
		self.assertNotIn("الفرق", reply["tool_calls"][0]["output"])

	def test_flag_off_no_substitution(self):
		reply = self.run_agent(False)
		self.assertIn("<kashef_block", reply["content"])
		self.assertNotIn(TABLE, reply["content"])


def fake_sanitize(text):
	"""Stand-in for frappe's sanitize_html: drops unknown tags (keeping their
	text) and escapes what is left, like bleach."""
	text = re.sub(r"</?(?:script|open_document|chart)[^>]*>", "", text)
	return html.escape(text, quote=False)


CARD = '<open_document doctype="Kashef Reconciliation" docname="KRC-2026-00003"/>'
CHART = '<chart>{"type":"bar","data":{"labels":["a"],"datasets":[{"values":[1]}]}}</chart>'


class TestSafeText(unittest.TestCase):
	def test_clean_keeps_cards_charts_and_plain_lt(self):
		text = f"أ < ب & ج > د\n{CARD}\n{CHART}\n<script>alert(1)</script>"
		out = safe_text.clean(text, fake_sanitize)
		self.assertIn("أ < ب & ج > د", out)
		self.assertIn(CARD, out)
		self.assertIn(CHART, out)
		self.assertNotIn("<script>", out)

	def test_clean_is_idempotent(self):
		once = safe_text.clean(f"1 < 2 {CARD}", fake_sanitize)
		self.assertEqual(safe_text.clean(once, fake_sanitize), once)

	def test_attribute_injection_is_not_kept(self):
		out = safe_text.clean('<open_document doctype="X" docname="Y" onload="alert(1)"/>', fake_sanitize)
		self.assertNotIn("<open_document", out)

	def test_payload_round_trip(self):
		from kashef_chat.history import notes_store

		text = f"1 < 2 & https://example.com/x?a=1&b=2 {CARD}"
		content = notes_store.build_content([{"r": "assistant", "t": text, "ts": "x"}])
		payload = content.split(notes_store.START_MARKER, 1)[1].split(notes_store.END_MARKER, 1)[0]
		self.assertFalse(any(ch in payload for ch in "<>&"))
		# What the Note's sanitizer would do to it: nothing to escape or strip.
		self.assertEqual(fake_sanitize(payload), payload)
		self.assertEqual(notes_store.parse_content(content)["messages"][0]["t"], text)

	def test_legacy_notes_are_unescaped(self):
		from kashef_chat.history import notes_store

		legacy = f'{notes_store.START_MARKER}\n{{"v": 2, "messages": [{{"r": "user", "t": "1 &lt; 2 &amp; 3", "ts": "x"}}]}}\n{notes_store.END_MARKER}'
		self.assertEqual(notes_store.parse_content(legacy)["messages"][0]["t"], "1 < 2 & 3")


if __name__ == "__main__":
	unittest.main()
