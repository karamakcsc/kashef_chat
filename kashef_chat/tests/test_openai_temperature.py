"""OpenAIProvider with response_schema, against a fake client (no site, no
network): temperature=0 first, and a model that only accepts the default
temperature (gpt-5-mini, o-series) is asked again without it."""

import types
import unittest
from unittest import mock

from kashef_chat.llm import openai_provider as op


class _BadRequest(Exception):
	pass


REJECT = "Error code: 400 - Unsupported value: 'temperature' does not support 0 with this model. Only the default (1) value is supported."


def _resp(text='{"n": 1}'):
	msg = types.SimpleNamespace(content=text, tool_calls=None)
	return types.SimpleNamespace(
		choices=[types.SimpleNamespace(message=msg, finish_reason="stop")],
		usage=types.SimpleNamespace(prompt_tokens=5, completion_tokens=7, total_tokens=12),
	)


class TestTemperature(unittest.TestCase):
	def setUp(self):
		op._NO_TEMPERATURE.clear()

	def _send(self, create, model="m", schema=True):
		calls = []

		def _create(**kw):
			calls.append(dict(kw))
			return create(kw)

		client = types.SimpleNamespace(chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=_create)))
		fake = types.SimpleNamespace(OpenAI=lambda **kw: client, BadRequestError=_BadRequest)
		with mock.patch.object(op, "openai", fake):
			out = op.OpenAIProvider(api_key="x", model=model).send(
				[{"role": "user", "content": "hi"}], response_schema={"type": "object"} if schema else None
			)
		return out, calls

	def test_temperature_zero_when_accepted(self):
		out, calls = self._send(lambda kw: _resp())
		self.assertEqual(out["parsed"], {"n": 1})
		self.assertEqual(len(calls), 1)
		self.assertEqual(calls[0]["temperature"], 0)

	def test_rejected_temperature_is_dropped_and_remembered(self):
		def create(kw):
			if "temperature" in kw:
				raise _BadRequest(REJECT)
			return _resp()

		out, calls = self._send(create, model="gpt-5-mini")
		self.assertEqual(out["parsed"], {"n": 1})
		self.assertEqual([("temperature" in c) for c in calls], [True, False])
		# The next request for that model skips the failed call.
		_out, calls = self._send(create, model="gpt-5-mini")
		self.assertEqual([("temperature" in c) for c in calls], [False])
		# Other models still get temperature=0.
		_out, calls = self._send(lambda kw: _resp(), model="gpt-4.1-mini")
		self.assertEqual(calls[0]["temperature"], 0)

	def test_other_bad_requests_are_raised(self):
		def create(kw):
			raise _BadRequest("Error code: 400 - Invalid image")

		with self.assertRaises(_BadRequest):
			self._send(create)
		self.assertEqual(op._NO_TEMPERATURE, set())

	def test_no_temperature_without_a_schema(self):
		_out, calls = self._send(lambda kw: _resp("hello"), schema=False)
		self.assertNotIn("temperature", calls[0])


if __name__ == "__main__":
	unittest.main()
