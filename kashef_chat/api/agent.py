"""
Tool-calling agent loop, ported from the kashef mobile app's
`_runClaudeLoop`/`_runChatGPTLoop`/`_executeTool` (see INTEGRATION_NOTES.md
for the exact source references) so both clients behave the same way
against the same Frappe Assistant Core tools.

Like the mobile app, intermediate tool-call turns are ephemeral: only the
final assistant reply is persisted to the shared Note (see chat.py). The
list of tools called during this turn is returned alongside it purely for
the Desk UI's current-turn "Ran X on Y" pill -- it is never written to the
Note and never replayed into a later turn's history.

One deliberate deviation from the mobile app: when `max_agent_iterations` is
hit without a final answer, the mobile app silently falls back to a generic
"no reply" string. Here we surface an explicit message instead -- decided
during the design of this port, not an oversight.

Stop-generating cancellation: the mobile app's `_isCancelled` check only ever
runs between loop turns (confirmed by reading `_runClaudeLoop`/
`_runChatGPTLoop` -- there is no mid-tool-call or mid-HTTP-call check there
either; the *network* abort on mobile comes from closing the Dart
`http.Client`, which is a client-side mechanism with no equivalent here since
this loop runs entirely server-side inside one request). `is_cancelled` is
checked at the same turn granularity: before each new turn's LLM call, and
between each tool call within a turn (tighter than mobile, since a turn here
can dispatch several tool calls in sequence and there's no reason not to stop
between them too). It does not interrupt a single already-in-flight LLM API
call or tool execution -- neither does the mobile app.
"""

import json
import time

import frappe
from frappe import _

from kashef_chat.api import builtin_tools
from kashef_chat.integrations import fac_bridge
from kashef_chat.llm.factory import get_provider
from kashef_chat.utils import display_blocks as blocks_util

MAX_TOOL_OUTPUT_CHARS = 12000
# A transcript from read_attachment is the content the user asked for; it may
# be as long as the reader's own cap.
MAX_BUILTIN_OUTPUT_CHARS = 60000

# Each model call, and the whole turn, end well before the background job's own
# limit (chat.TURN_JOB_TIMEOUT_SEC = 900 s), so the user gets a clear message
# instead of a dead job. 150 s per call covers the longest replies measured on
# the POC site (gpt-5-mini wrote one in ~75 s).
CHAT_LLM_TIMEOUT_SEC = 150
TURN_BUDGET_SEC = 420
TURN_BUDGET_MESSAGE = (
	"This is taking longer than allowed, so I stopped here. Try a narrower request, "
	"or send the files one at a time."
)

STALL_NUDGE_TEXT = (
	"Based on all the tool results above, write your final answer to the user NOW. "
	"Do NOT call any more tools. Do NOT say you cannot help. Just write the answer directly."
)

CAP_REACHED_MESSAGE = (
	"I need more steps than allowed to finish this — try breaking the request into smaller steps."
)


def run(
	settings,
	provider_row,
	history,
	system_prompt,
	is_cancelled=None,
	display_blocks=False,
	builtin_tools=False,
	on_progress=None,
):
	"""
	Runs the tool-calling agent loop and returns a single dict:
	{"content": str, "tokens_used": int | None, "tool_calls": [...], "cancelled": bool}.
	`tool_calls` is this turn's list only, for the UI pill -- not for persistence.

	`display_blocks`: tools' display blocks are collected and substituted into
	the final reply (see utils/display_blocks.py); the chat passes True together
	with frappe.flags.kashef_chat_display_blocks.

	`builtin_tools`: also offer kashef_chat's own tools (api/builtin_tools.py),
	in-process chat turns only.

	`on_progress(stage, detail)`: called before each model call ("thinking")
	and each tool call ("tool", name), for the chat panel's progress line.

	`is_cancelled` is a zero-arg callable checked between turns and between
	tool calls; when it returns True, the loop stops immediately with
	`"cancelled": True` and empty `"content"` -- the caller (chat.py) must not
	persist or surface that as a normal reply, matching the mobile app's own
	behavior of showing nothing when stopped before a turn completes.
	"""
	is_cancelled = is_cancelled or (lambda: False)
	progress = on_progress or (lambda stage, detail=None: None)
	llm = get_provider(provider_row, timeout=CHAT_LLM_TIMEOUT_SEC)
	tools = fac_bridge.fetch_tools()
	if builtin_tools:
		tools = [*tools, *builtin_tools_list()]
	max_iterations = settings.max_agent_iterations or 20
	started = time.monotonic()

	messages = list(history)
	tool_calls_made = []
	blocks = {} if display_blocks else None

	def finish(content):
		return blocks_util.apply(content, blocks) if blocks else content

	for turn in range(max_iterations):
		if is_cancelled():
			return _cancelled_result(tool_calls_made)
		if time.monotonic() - started > TURN_BUDGET_SEC:
			return {
				"content": finish(_(TURN_BUDGET_MESSAGE)),
				"tokens_used": None,
				"tool_calls": tool_calls_made,
				"cancelled": False,
			}

		progress("thinking")
		response = llm.send(messages, system_prompt=system_prompt, tools=tools or None)

		if is_cancelled():
			return _cancelled_result(tool_calls_made)

		if response.get("tool_calls"):
			messages.append(
				{
					"role": "assistant",
					"content": response.get("content") or "",
					"tool_calls": response["tool_calls"],
				}
			)
			for call in response["tool_calls"]:
				if is_cancelled():
					return _cancelled_result(tool_calls_made)
				progress("tool", call["name"])
				output = _execute_and_truncate(call, blocks)
				messages.append({"role": "tool", "tool_call_id": call["id"], "content": output})
				tool_calls_made.append({"name": call["name"], "input": call["input"], "output": output})
			continue

		content = response.get("content") or ""
		if content:
			return {
				"content": finish(content),
				"tokens_used": response.get("tokens_used"),
				"tool_calls": tool_calls_made,
				"cancelled": False,
			}

		# Empty final message right after tool use: nudge once and keep going,
		# as long as an iteration remains to receive the nudged reply.
		if turn < max_iterations - 1:
			messages.append({"role": "user", "content": STALL_NUDGE_TEXT})
			continue

		break

	return {
		"content": finish(CAP_REACHED_MESSAGE),
		"tokens_used": None,
		"tool_calls": tool_calls_made,
		"cancelled": False,
	}


def builtin_tools_list():
	return builtin_tools.TOOLS


def friendly_error(exc):
	"""A message for the chat when a turn fails; details go to the Error Log."""
	from kashef_chat.llm.factory import MissingAPIKey

	if isinstance(exc, MissingAPIKey):
		return str(exc)
	name = type(exc).__name__
	if "Timeout" in name or "timed out" in str(exc).lower():
		return _(
			"The assistant took too long to answer and was stopped. Please try again, or ask for something shorter."
		)
	if "RateLimit" in name:
		return _("The assistant is busy right now (rate limit). Please try again in a minute.")
	if "Authentication" in name or "PermissionDenied" in name:
		return _("The assistant provider rejected the API key. Please check Kashef Chat Settings.")
	return _("The assistant provider returned an error. Please try again.")


def _cancelled_result(tool_calls_made):
	return {"content": "", "tokens_used": None, "tool_calls": tool_calls_made, "cancelled": True}


def _execute_and_truncate(call, blocks=None):
	if call["name"] in builtin_tools.NAMES:
		try:
			output = _to_text(builtin_tools.execute(call["name"], call["input"]))
		except Exception as e:
			frappe.clear_messages()
			output = f"Tool error: {e}"
		return _truncate(output, MAX_BUILTIN_OUTPUT_CHARS)
	try:
		result = fac_bridge.execute_tool(call["name"], call["input"])
		if blocks is not None:
			# The model gets the block's id, not its markdown (nothing to retype).
			result, block = blocks_util.extract(result)
			if block:
				blocks[block["id"]] = block["markdown"]
		output = _to_text(result)
	except Exception as e:
		# frappe.throw() (which FAC's own tool argument validation uses)
		# queues a client-visible message via frappe.msgprint's side channel
		# -- the Frappe response builder includes it in __server_messages
		# and the client pops it up as a dialog *regardless of whether the
		# exception it also raised is caught here*. Without clearing it, a
		# validation error inside a single tool call (e.g. a malformed
		# argument) surfaces as a page-breaking "Message" dialog on top of
		# the chat, even though the error is already being handled
		# gracefully as an in-conversation "Tool error: ..." string below.
		frappe.clear_messages()
		output = f"Tool error: {e}"
	return _truncate(output)


def _truncate(text, limit=MAX_TOOL_OUTPUT_CHARS):
	if len(text) > limit:
		return text[:limit] + f"\n\n[... Result truncated — {len(text)} chars → {limit} chars shown]"
	return text


def _to_text(result):
	if isinstance(result, str):
		return result
	try:
		return json.dumps(result, default=str)
	except TypeError:
		return str(result)
