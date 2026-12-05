from abc import ABC, abstractmethod


class BaseProvider(ABC):
	"""
	Normalized interface both LLM providers implement, so agent.py and chat.py
	never need to know about Anthropic vs OpenAI wire formats.

	`messages` is a list of dicts in one of these shapes:
	  {"role": "user", "content": "..."}
	  {"role": "assistant", "content": "...", "tool_calls": [{"id", "name", "input"}] | None}
	  {"role": "tool", "tool_call_id": "...", "name": "...", "content": "..."}

	`tools`, when given, is a list of dicts: {"name", "description", "input_schema"}
	(JSON Schema, same shape FAC's ToolRegistry.get_available_tools() returns as
	"inputSchema").

	Optional, for structured extraction (kashef_reconciliation); the chat never
	passes them, so its calls are unchanged:
	  `response_schema` -- a JSON Schema the reply must follow. The parsed object
	    comes back as "parsed". Can't be combined with `tools`.
	  `max_tokens` -- output cap (provider default otherwise).
	  `timeout` (constructor) -- client timeout in seconds. None keeps the SDK
	    default (~600 s), which is longer than gunicorn's 120 s, so background
	    callers should set one.
	Every reply carries "truncated": True when the provider stopped at the output
	cap. With a response_schema that raises LLMOutputTruncated instead, because a
	cut-off JSON object can't be parsed or trusted.
	"""

	def __init__(self, api_key=None, model=None, base_url=None, timeout=None):
		self.api_key = api_key
		self.model = model
		self.base_url = base_url
		self.timeout = timeout

	def client_kwargs(self):
		kwargs = {"api_key": self.api_key, "base_url": self.base_url or None}
		if self.timeout:
			kwargs["timeout"] = self.timeout
		return kwargs

	@abstractmethod
	def send(
		self,
		messages: list[dict],
		system_prompt: str = "",
		tools: list[dict] | None = None,
		response_schema: dict | None = None,
		max_tokens: int | None = None,
	) -> dict:
		"""Returns {"role": "assistant", "content": str, "tool_calls": list[dict] | None,
		"tokens_used": int | None, "input_tokens": int | None, "output_tokens": int | None,
		"truncated": bool, "parsed": dict (only with response_schema)}
		output_tokens includes any reasoning/thinking the model was billed for."""
		raise NotImplementedError


class LLMOutputTruncated(Exception):
	"""Structured output stopped at the token cap; the JSON is incomplete."""
