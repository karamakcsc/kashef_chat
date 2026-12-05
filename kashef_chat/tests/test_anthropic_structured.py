"""AnthropicProvider with response_schema, against a fake client (no site, no
network): structured outputs first, the forced tool call for a model that
rejects output_config, and other 400s passed through."""

import json
import types
import unittest
from unittest import mock

from kashef_chat.llm import anthropic_provider as ap


class _BadRequest(Exception):
	pass


def _resp(blocks, stop="end_turn"):
	return types.SimpleNamespace(
		content=blocks, stop_reason=stop, usage=types.SimpleNamespace(input_tokens=5, output_tokens=7)
	)


def _text(t):
	return types.SimpleNamespace(type="text", text=t)


def _tool(inp):
	return types.SimpleNamespace(type="tool_use", id="t1", name=ap.STRUCTURED_TOOL_NAME, input=inp)


class TestStructured(unittest.TestCase):
	def _send(self, create):
		calls = []

		def _create(**kw):
			calls.append(kw)
			return create(kw)

		client = types.SimpleNamespace(messages=types.SimpleNamespace(create=_create))
		fake = types.SimpleNamespace(Anthropic=lambda **kw: client, BadRequestError=_BadRequest)
		with mock.patch.object(ap, "anthropic", fake):
			out = ap.AnthropicProvider(api_key="x", model="m").send(
				[{"role": "user", "content": "hi"}], response_schema={"type": "object"}, max_tokens=50
			)
		return out, calls

	def test_structured_outputs(self):
		out, calls = self._send(lambda kw: _resp([_text(json.dumps({"n": 3}))]))
		self.assertEqual(out["parsed"], {"n": 3})
		self.assertIsNone(out["tool_calls"])
		self.assertEqual(len(calls), 1)
		self.assertIn("output_config", calls[0])
		self.assertNotIn("temperature", calls[0])
		self.assertNotIn("tool_choice", calls[0])
		# Billed input and output (thinking included) next to the total, for cost.
		self.assertEqual((out["input_tokens"], out["output_tokens"], out["tokens_used"]), (5, 7, 12))

	def test_falls_back_to_forced_tool(self):
		def create(kw):
			if "output_config" in kw:
				raise _BadRequest("output_config.format: not supported for this model")
			return _resp([_tool({"n": 4})], stop="tool_use")

		out, calls = self._send(create)
		self.assertEqual(out["parsed"], {"n": 4})
		self.assertIsNone(out["tool_calls"])
		self.assertEqual(calls[1]["tool_choice"]["type"], "tool")
		self.assertEqual(calls[1]["temperature"], 0)

	def test_other_bad_request_raises(self):
		def create(kw):
			raise _BadRequest("image too large")

		with self.assertRaises(_BadRequest):
			self._send(create)

	def test_truncated_raises(self):
		with self.assertRaises(ap.LLMOutputTruncated):
			self._send(lambda kw: _resp([_text('{"n":')], stop="max_tokens"))

	def test_refusal_gives_empty_parsed(self):
		out, _ = self._send(lambda kw: _resp([], stop="refusal"))
		self.assertEqual(out["parsed"], {})
		self.assertTrue(out["refused"])


if __name__ == "__main__":
	unittest.main()
