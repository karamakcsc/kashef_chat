import json

import frappe

from kashef_chat.llm.base import BaseProvider, LLMOutputTruncated

try:
	import openai
except ImportError:
	openai = None

# Reasoning models (gpt-5*, o1/o3/o4…) accept only the default temperature and
# answer temperature=0 with a 400 ("'temperature' does not support 0 with this
# model", gpt-5-mini as a statement reader on demo, 2026-12-06: every page
# failed). Such a request is sent again without it, and the model is
# remembered (endpoint, model) for this process so later requests skip the failed call.
_NO_TEMPERATURE = set()


def _rejects_temperature(error):
	text = str(error).lower()
	return "temperature" in text and ("unsupported" in text or "does not support" in text)


class OpenAIProvider(BaseProvider):
	def send(self, messages, system_prompt="", tools=None, response_schema=None, max_tokens=None):
		if not openai:
			frappe.throw("The 'openai' python package is not installed in this bench's environment")
		if tools and response_schema:
			frappe.throw("tools and response_schema can't be combined")

		client = openai.OpenAI(**self.client_kwargs())
		model_key = (self.base_url or "", self.model)

		kwargs = {
			"model": self.model,
			"messages": self._to_openai_messages(messages, system_prompt),
		}
		if tools:
			kwargs["tools"] = [self._to_openai_tool(tool) for tool in tools]
		if max_tokens:
			kwargs["max_completion_tokens"] = max_tokens
		if response_schema:
			# Extraction wants the same reading every time.
			if model_key not in _NO_TEMPERATURE:
				kwargs["temperature"] = 0
			kwargs["response_format"] = {
				"type": "json_schema",
				"json_schema": {"name": "structured_output", "strict": True, "schema": response_schema},
			}

		try:
			response = client.chat.completions.create(**kwargs)
		except openai.BadRequestError as e:
			if "temperature" not in kwargs or not _rejects_temperature(e):
				raise
			_NO_TEMPERATURE.add(model_key)
			kwargs.pop("temperature")
			response = client.chat.completions.create(**kwargs)
		result = self._from_openai_response(response)
		if response_schema:
			if result["truncated"]:
				raise LLMOutputTruncated(f"{self.model} stopped at the output token cap")
			result["parsed"] = json.loads(result["content"] or "{}")
		return result

	@staticmethod
	def _to_openai_tool(tool):
		return {
			"type": "function",
			"function": {
				"name": tool["name"],
				"description": tool.get("description", ""),
				"parameters": tool.get("input_schema") or {"type": "object", "properties": {}},
			},
		}

	@staticmethod
	def _to_openai_messages(messages, system_prompt):
		result = []
		if system_prompt:
			result.append({"role": "system", "content": system_prompt})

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
								"type": "image_url",
								"image_url": {
									"url": f"data:{image['mime']};base64,{image['data']}",
									"detail": "high",
								},
							}
						)
					result.append({"role": "user", "content": content})
				else:
					result.append({"role": "user", "content": msg["content"]})
			elif role == "assistant":
				entry = {"role": "assistant", "content": msg.get("content") or None}
				if msg.get("tool_calls"):
					entry["tool_calls"] = [
						{
							"id": call["id"],
							"type": "function",
							"function": {"name": call["name"], "arguments": json.dumps(call["input"])},
						}
						for call in msg["tool_calls"]
					]
				result.append(entry)
			elif role == "tool":
				result.append(
					{"role": "tool", "tool_call_id": msg["tool_call_id"], "content": msg["content"]}
				)
		return result

	@staticmethod
	def _from_openai_response(response):
		message = response.choices[0].message
		tool_calls = None
		if message.tool_calls:
			tool_calls = [
				{
					"id": call.id,
					"name": call.function.name,
					"input": json.loads(call.function.arguments or "{}"),
				}
				for call in message.tool_calls
			]

		usage = getattr(response, "usage", None)
		return {
			"role": "assistant",
			"content": message.content or "",
			"tool_calls": tool_calls,
			"tokens_used": usage.total_tokens if usage else None,
			"input_tokens": getattr(usage, "prompt_tokens", None) if usage else None,
			"output_tokens": getattr(usage, "completion_tokens", None) if usage else None,
			"truncated": response.choices[0].finish_reason == "length",
		}
