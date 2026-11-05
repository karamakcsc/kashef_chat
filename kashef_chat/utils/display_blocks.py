"""Verbatim display blocks from tools.

A tool may return {"display_block": {"id": ..., "markdown": ...}} next to its
normal result. During an in-process chat turn (frappe.flags.kashef_chat_display_blocks)
the model never sees that markdown: it writes <kashef_block id="..."/> where
the block goes, and the block's exact markdown is substituted here before the
reply is saved to the Note and returned to the UI.

Why: in a live test on poc, gpt-5-mini kept the tables it was told to paste but
changed Arabic words in them («المستند» became «المسبق»). No prompt guarantees
a verbatim copy, but a substitution does.

Pure (no frappe import): tests/test_display_blocks.py.
"""

import re

BLOCK_ID_RX = re.compile(r"^[A-Za-z0-9_\-:.]{1,80}$")
PLACEHOLDER_RX = re.compile(r'<kashef_block\s+id="([^"<>]{1,80})"\s*/?>')
MAX_BLOCK_CHARS = 20000


def extract(result):
	"""(result for the model, block or None). The model gets display_block_id
	instead of the markdown, so it has nothing to retype."""
	if not isinstance(result, dict) or "display_block" not in result:
		return result, None
	result = dict(result)
	raw = result.pop("display_block")
	if not isinstance(raw, dict):
		return result, None
	block_id, markdown = raw.get("id"), raw.get("markdown")
	if not (
		isinstance(block_id, str)
		and BLOCK_ID_RX.match(block_id)
		and isinstance(markdown, str)
		and markdown.strip()
	):
		return result, None
	result["display_block_id"] = block_id
	return result, {"id": block_id, "markdown": markdown[:MAX_BLOCK_CHARS].strip()}


def apply(content, blocks):
	"""Replace each placeholder with its block's exact markdown (as its own
	paragraph, so a table starts on a new line); drop placeholders for unknown
	ids; append blocks the reply never referenced, in the order they came."""
	used = []

	def substitute(match):
		block_id = match.group(1)
		if block_id not in blocks:
			return ""
		used.append(block_id)
		return f"\n\n{blocks[block_id]}\n\n"

	out = PLACEHOLDER_RX.sub(substitute, content or "")
	missing = [blocks[b] for b in blocks if b not in used]
	if missing:
		out = out.rstrip() + "\n\n" + "\n\n".join(missing)
	return re.sub(r"\n{3,}", "\n\n", out).strip()
