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
	"""

	def __init__(self, api_key=None, model=None, base_url=None):
		self.api_key = api_key
		self.model = model
		self.base_url = base_url

	@abstractmethod
	def send(self, messages: list[dict], system_prompt: str = "", tools: list[dict] | None = None) -> dict:
		"""Returns {"role": "assistant", "content": str, "tool_calls": list[dict] | None, "tokens_used": int | None}"""
		raise NotImplementedError
