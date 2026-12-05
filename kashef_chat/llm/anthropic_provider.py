import json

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
		if not response_schema:
			return self._from_anthropic_response(client.messages.create(**kwargs))

		# Structured outputs (output_config.format) first: newer models reject
		# both a forced tool_choice and temperature with a 400 ("tool_choice:
		# type "tool" and "any" are not supported for this model", measured on
		# claude-sonnet-5-5). A model without structured outputs rejects
		# output_config instead, and gets the forced tool call it always had.
		try:
			response = client.messages.create(
				**kwargs, output_config={"format": {"type": "json_schema", "schema": response_schema}}
			)
			result = self._from_anthropic_response(response)
			if result["truncated"]:
				raise LLMOutputTruncated(f"{self.model} stopped at the output token cap")
			# A refusal carries no JSON: parsed stays empty, as with OpenAI.
			result["parsed"] = (
				{} if response.stop_reason == "refusal" else json.loads(result["content"] or "{}")
			)
			result["refused"] = response.stop_reason == "refusal"
			return result
		except anthropic.BadRequestError as e:
			if not any(word in str(e) for word in ("output_config", "output_format", "structured output")):
				raise
		return self._send_forced_tool(client, kwargs, response_schema)

	def _send_forced_tool(self, client, kwargs, response_schema):
		"""The schema as the input_schema of one forced tool call (models
		without structured outputs)."""
		kwargs = dict(
			kwargs,
			temperature=0,
			tools=[
				{
					"name": STRUCTURED_TOOL_NAME,
					"description": "Record the result.",
					"input_schema": response_schema,
				}
			],
			tool_choice={"type": "tool", "name": STRUCTURED_TOOL_NAME},
		)
		result = self._from_anthropic_response(client.messages.create(**kwargs))
		if result["truncated"]:
			raise LLMOutputTruncated(f"{self.model} stopped at the output token cap")
		result["parsed"] = next(
			(call["input"] for call in result["tool_calls"] or [] if call["name"] == STRUCTURED_TOOL_NAME),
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
			"input_tokens": usage.input_tokens if usage else None,
			"output_tokens": usage.output_tokens if usage else None,  # thinking included
			"truncated": getattr(response, "stop_reason", None) == "max_tokens",
		}
