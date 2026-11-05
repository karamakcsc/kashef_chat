import frappe

from kashef_chat.llm.base import BaseProvider, LLMOutputTruncated

try:
	import anthropic
except ImportError:
	anthropic = None

DEFAULT_MAX_TOKENS = 4096
STRUCTURED_TOOL_NAME = "record_structured_output"


class AnthropicProvider(BaseProvider):
	def send(self, messages, system_prompt="", tools=None, response_schema=None, max_tokens=None):
		if not anthropic:
			frappe.throw("The 'anthropic' python package is not installed in this bench's environment")
		if tools and response_schema:
			frappe.throw("tools and response_schema can't be combined")

		client = anthropic.Anthropic(**self.client_kwargs())

		kwargs = {
			"model": self.model,
			"max_tokens": max_tokens or DEFAULT_MAX_TOKENS,
			"messages": self._to_anthropic_messages(messages),
		}
		if system_prompt:
			kwargs["system"] = system_prompt
		if tools:
			kwargs["tools"] = [self._to_anthropic_tool(tool) for tool in tools]
		if response_schema:
			# Anthropic has no response_format: a single forced tool call whose
			# input_schema is the wanted schema gives the same guarantee.
			kwargs["temperature"] = 0
			kwargs["tools"] = [
				{
					"name": STRUCTURED_TOOL_NAME,
					"description": "Record the result.",
					"input_schema": response_schema,
				}
			]
			kwargs["tool_choice"] = {"type": "tool", "name": STRUCTURED_TOOL_NAME}

		response = client.messages.create(**kwargs)
		result = self._from_anthropic_response(response)
		if response_schema:
			if result["truncated"]:
				raise LLMOutputTruncated(f"{self.model} stopped at the output token cap")
			result["parsed"] = next(
				(
					call["input"]
					for call in result["tool_calls"] or []
					if call["name"] == STRUCTURED_TOOL_NAME
				),
				{},
			)
			result["tool_calls"] = None
		return result

	@staticmethod
	def _to_anthropic_tool(tool):
		return {
			"name": tool["name"],
			"description": tool.get("description", ""),
			"input_schema": tool.get("input_schema") or {"type": "object", "properties": {}},
		}

	@staticmethod
	def _to_anthropic_messages(messages):
		result = []
		for msg in messages:
			role = msg["role"]
			if role == "user":
				images = msg.get("images")
				if images:
					content = []
					if msg.get("content"):
						content.append({"type": "text", "text": msg["content"]})
					for image in images:
						content.append(
							{
								"type": "image",
								"source": {
									"type": "base64",
									"media_type": image["mime"],
									"data": image["data"],
								},
							}
						)
					result.append({"role": "user", "content": content})
				else:
					result.append({"role": "user", "content": msg["content"]})
			elif role == "assistant":
				content = []
				if msg.get("content"):
					content.append({"type": "text", "text": msg["content"]})
				for call in msg.get("tool_calls") or []:
					content.append(
						{"type": "tool_use", "id": call["id"], "name": call["name"], "input": call["input"]}
					)
				result.append({"role": "assistant", "content": content})
			elif role == "tool":
				result.append(
					{
						"role": "user",
						"content": [
							{
								"type": "tool_result",
								"tool_use_id": msg["tool_call_id"],
								"content": msg["content"],
							}
						],
					}
				)
		return result

	@staticmethod
	def _from_anthropic_response(response):
		text_parts = []
		tool_calls = []
		for block in response.content:
			if block.type == "text":
				text_parts.append(block.text)
			elif block.type == "tool_use":
				tool_calls.append({"id": block.id, "name": block.name, "input": block.input})

		usage = getattr(response, "usage", None)
		return {
			"role": "assistant",
			"content": "\n".join(text_parts),
			"tool_calls": tool_calls or None,
			"tokens_used": (usage.input_tokens + usage.output_tokens) if usage else None,
			"truncated": getattr(response, "stop_reason", None) == "max_tokens",
		}
