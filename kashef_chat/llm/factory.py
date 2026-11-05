import frappe

from kashef_chat.llm.anthropic_provider import AnthropicProvider
from kashef_chat.llm.openai_provider import OpenAIProvider

# "Custom" covers self-hosted/proxy endpoints; the OpenAI chat-completions wire
# format is the common denominator most of those expose, so it's the closest fit.
PROVIDER_CLASSES = {
	"Anthropic": AnthropicProvider,
	"OpenAI": OpenAIProvider,
	"Custom": OpenAIProvider,
}


def get_provider(provider_row, model=None, timeout=None):
	"""`model` overrides the row's model with the same credentials (e.g. a second
	reader on another model of the same account); `timeout` sets the client
	timeout. Both default to the previous behaviour."""
	provider_class = PROVIDER_CLASSES.get(provider_row.provider_type)
	if not provider_class:
		frappe.throw(f"Unknown provider type: {provider_row.provider_type}")

	api_key = provider_row.get_password("api_key") if provider_row.api_key else None

	return provider_class(
		api_key=api_key, model=model or provider_row.model, base_url=provider_row.base_url, timeout=timeout
	)
