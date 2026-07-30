"""
Server-side text-to-speech, replacing the browser's Web Speech API
(speechSynthesis) entirely. Confirmed via direct debugging (see
INTEGRATION_NOTES.md) that speechSynthesis is fundamentally unreliable for
mixed-script text on the Desk: a single utterance only speaks in the one
`lang` it's given, and which voice actually gets used depends on whatever
happens to be installed on that specific OS/browser -- on a machine with
no Arabic voice, Arabic content is silently dropped or garbled no matter
how carefully the JS queues/chains utterances. The mobile app avoids this
because flutter_tts uses the phone's native TTS engine, which ships with
real Arabic voices; there's no browser equivalent to rely on here.

OpenAI's TTS models handle mixed Arabic/English text correctly in a single
call, so the full message is sent as-is -- no language detection or
script-splitting needed on this side.

Uses the SAME `whisper_api_key` already added to Kashef Chat Settings for
voice input -- one OpenAI key covers both directions (Whisper for
transcription, TTS for speech output), independent of whichever provider
row is configured for the chat conversation itself.
"""

import base64

import frappe
from frappe import _

try:
	import openai
except ImportError:
	openai = None

TTS_MODEL = "gpt-4o-mini-tts"
TTS_VOICE = "alloy"
# OpenAI's TTS endpoint caps input at 4096 characters. A chat reply this
# long being read aloud is already an unusual case, so a plain truncation
# (rather than chunking into multiple clips) is a reasonable stopgap.
MAX_TTS_CHARS = 4000

# The mobile app uses gpt-4o-transcribe (its own comment: "has stronger
# language detection than whisper-1"). Tried that here first with the exact
# same bilingual prompt below, but measured a ~20% rate (1 mismatch in 5
# clean English test sentences, reproduced across multiple runs) of
# gpt-4o-transcribe *translating* English speech into Arabic TEXT instead of
# transcribing it -- likely because it's LLM-based and can treat a
# heavily-Arabic `prompt` field as more of a steering instruction than pure
# vocabulary biasing, unlike whisper-1's classical acoustic model, which
# doesn't do this. Since the requirement here is "preserve whichever
# language the user actually spoke," and whisper-1 was 100% reliable on the
# same test sentences (matching mobile's own choice of NOT passing a
# `language` param either way), using whisper-1 instead. No `language` param
# is passed -- the model auto-detects Arabic/English/mixed on its own.
TRANSCRIBE_MODEL = "whisper-1"
# Domain-vocabulary hint, copied verbatim from the mobile app's own prompt
# field (same bilingual ERP terms list) so recognition accuracy for
# ERPNext-specific words matches across both clients.
TRANSCRIBE_PROMPT = (
	"ERPNext ERP system. Terms: supplier, customer, invoice, "
	"purchase order, sales order, purchase invoice, sales invoice, "
	"warehouse, item, employee, payroll, accounting, ledger, "
	"journal entry, delivery note, purchase receipt, quotation, "
	"stock entry, payment entry, expense claim, leave request. "
	"مصطلحات: مورّد، عميل، فاتورة، أمر شراء، أمر بيع، "
	"فاتورة مشتريات، فاتورة مبيعات، مخزن، صنف، موظف، "
	"رواتب، محاسبة، دفتر الأستاذ، قيد يومية، سند قبض، "
	"سند صرف، طلب عرض سعر، إدخال مخزون، مطالبة مصروفات."
)
# Just enough to reject an obviously-empty/corrupt blob before spending an
# API call on it -- real short recordings are still several KB even at a
# fraction of a second, so this isn't a "minimum duration" check, only a
# "is there actually anything here" one. Genuinely-too-short-but-nonzero
# recordings are left to OpenAI's own response (empty transcript / error),
# handled below same as any other transcription failure.
MIN_AUDIO_BYTES = 200
# Whisper's own hard limit on the transcription endpoint -- rejected here,
# before the recording is fully read into memory or forwarded, rather than
# letting OpenAI's own API reject it after the upload/read cost is spent.
MAX_AUDIO_BYTES = 25 * 1024 * 1024


def _whisper_api_key():
	settings = frappe.get_single("Kashef Chat Settings")
	return settings.get_password("whisper_api_key") if settings.whisper_api_key else None


def _require_openai_client(missing_key_message):
	if not openai:
		frappe.throw(_("The 'openai' python package is not installed in this bench's environment"))

	api_key = _whisper_api_key()
	if not api_key:
		frappe.throw(missing_key_message)

	return openai.OpenAI(api_key=api_key)


@frappe.whitelist()
def text_to_speech(text):
	text = (text or "").strip()
	if not text:
		frappe.throw(_("No text to speak"))
	if len(text) > MAX_TTS_CHARS:
		text = text[:MAX_TTS_CHARS]

	client = _require_openai_client(
		_(
			"Voice output is not configured. Ask an administrator to set the "
			"OpenAI API Key (Whisper - voice) in Kashef Chat Settings."
		)
	)

	try:
		response = client.audio.speech.create(
			model=TTS_MODEL,
			voice=TTS_VOICE,
			input=text,
			response_format="mp3",
		)
	except Exception:
		frappe.log_error(title="Kashef Chat: TTS error", message=frappe.get_traceback())
		frappe.throw(_("Could not generate speech for this message. Please try again."))

	return {
		"audio_base64": base64.b64encode(response.content).decode("ascii"),
		"mime": "audio/mpeg",
	}


@frappe.whitelist()
def transcribe_audio():
	"""
	Reads the recorded clip from a plain multipart upload (frappe.request.
	files), the same way Frappe's own upload_file endpoint does -- not a
	base64 JSON field, since audio blobs are large enough that base64's ~33%
	inflation is worth avoiding. The frontend posts here directly via
	FormData/$.ajax rather than frappe.call(), mirroring the existing
	attachment-upload code path in kashef_chat.bundle.js.
	"""
	uploaded = (frappe.request.files or {}).get("file")
	if not uploaded:
		frappe.throw(_("No audio file received"))

	# Fast-path rejection from the Content-Length header when present, so an
	# obviously-oversized upload never even starts being read. Not relied on
	# alone (it can be absent, e.g. chunked transfer encoding, or spoofed) --
	# the bounded .read() below is what actually guarantees memory usage
	# never exceeds MAX_AUDIO_BYTES + 1 regardless of what the header says.
	content_length = frappe.local.request.content_length
	if content_length and content_length > MAX_AUDIO_BYTES:
		frappe.throw(_("Recording is too large. Please try a shorter recording."))

	audio_bytes = uploaded.stream.read(MAX_AUDIO_BYTES + 1)
	if len(audio_bytes) > MAX_AUDIO_BYTES:
		frappe.throw(_("Recording is too large. Please try a shorter recording."))
	if not audio_bytes or len(audio_bytes) < MIN_AUDIO_BYTES:
		frappe.throw(_("Recording is too short or empty. Please try again."))

	client = _require_openai_client(
		_(
			"Voice input is not configured. Ask an administrator to set the "
			"OpenAI API Key (Whisper - voice) in Kashef Chat Settings."
		)
	)

	filename = uploaded.filename or "recording.webm"
	mimetype = uploaded.mimetype or "audio/webm"
	try:
		response = client.audio.transcriptions.create(
			model=TRANSCRIBE_MODEL,
			file=(filename, audio_bytes, mimetype),
			prompt=TRANSCRIBE_PROMPT,
			response_format="json",
		)
	except Exception:
		frappe.log_error(title="Kashef Chat: transcription error", message=frappe.get_traceback())
		frappe.throw(_("Could not transcribe this recording. Please try again."))

	text = (getattr(response, "text", None) or "").strip()
	if not text:
		frappe.throw(_("Could not make out any speech in this recording. Please try again."))

	return {"text": text}
