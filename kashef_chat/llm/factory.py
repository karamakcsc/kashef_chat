import frappe
from frappe import _

from kashef_chat.llm.anthropic_provider import AnthropicProvider
from kashef_chat.llm.openai_provider import OpenAIProvider

# "Custom" covers self-hosted/proxy endpoints; the OpenAI chat-completions wire
# format is the common denominator most of those expose, so it's the closest fit.
PROVIDER_CLASSES = {
	"Anthropic": AnthropicProvider,
	"OpenAI": OpenAIProvider,
	"Custom": OpenAIProvider,
}


class MissingAPIKey(frappe.ValidationError):
	"""A provider row with no API key. A fresh install ships the Providers rows
	without keys (INSTALL.md), so this is the expected first error, and its
	message says which row to fill."""


def missing_key_message(provider_name):
	# Both languages in one message: it reaches the chat, the statement's error
	# field and the Error Log, whatever the user's language is.
	return "أضف API key لـ {0} بـ Kashef Chat Settings — {1}".format(
		provider_name, _("Add an API key for {0} in Kashef Chat Settings").format(provider_name)
	)


def needs_key(provider_row):
	"""Every row needs a key except a Custom endpoint (self-hosted servers often
	take none)."""
	return provider_row.provider_type != "Custom" or not provider_row.get("base_url")


def has_key(provider_row):
	return bool(provider_row.get("api_key")) or not needs_key(provider_row)


def check_key(provider_row):
	"""Raise MissingAPIKey with the bilingual message when the row has no key."""
	if not has_key(provider_row):
		raise MissingAPIKey(missing_key_message(provider_row.provider_name))


def get_provider(provider_row, model=None, timeout=None):
	"""`model` overrides the row's model with the same credentials (e.g. a second
	reader on another model of the same account); `timeout` sets the client
	timeout. Both default to the previous behaviour."""
	provider_class = PROVIDER_CLASSES.get(provider_row.provider_type)
	if not provider_class:
		frappe.throw(f"Unknown provider type: {provider_row.provider_type}")

	check_key(provider_row)
	api_key = provider_row.get_password("api_key") if provider_row.api_key else None

	return provider_class(
		api_key=api_key, model=model or provider_row.model, base_url=provider_row.base_url, timeout=timeout
	)
