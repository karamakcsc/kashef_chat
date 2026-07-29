import json

import frappe

from kashef_chat.llm.base import BaseProvider

try:
	import openai
except ImportError:
	openai = None


class OpenAIProvider(BaseProvider):
	def send(self, messages, system_prompt="", tools=None):
		if not openai:
			frappe.throw("The 'openai' python package is not installed in this bench's environment")

		client = openai.OpenAI(api_key=self.api_key, base_url=self.base_url or None)

		kwargs = {
			"model": self.model,
			"messages": self._to_openai_messages(messages, system_prompt),
		}
		if tools:
			kwargs["tools"] = [self._to_openai_tool(tool) for tool in tools]

		response = client.chat.completions.create(**kwargs)
		return self._from_openai_response(response)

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
		}
