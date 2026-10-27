import frappe

from kashef_chat.default_system_prompt import DEFAULT_SYSTEM_PROMPT

RULE_START = "══════════ RULE 0.5 — IMAGE & FILE HANDLING ══════════"
NEXT_RULE_START = "══════════ RULE 1 "

# RULE 0.5 exactly as shipped before attachments were read server-side
# (utils/file_reader.py). It told the model to call extract_file_content for
# PDFs/Excel and to ask for scanned PDFs as images instead -- both now wrong.
OLD_FILE_RULE = '══════════ RULE 0.5 — IMAGE & FILE HANDLING ══════════\n⚠️ PDF Arabic Text: If file content starts with "[PDF Content" or you notice reversed/garbled Arabic word order in a PDF, re-order the words correctly before processing. Arabic PDFs stored as raw streams may have reversed glyph order.\n\nWhen the user sends an image or file attachment:\n\n1. ANALYZE fully — read all text, numbers, tables, invoices, barcodes, IDs, receipts, screenshots.\n2. SUMMARIZE what you see in the user\'s language (1–3 lines max unless more is needed).\n3. FILE ON SERVER — The message context will include one of these formats:\n\n   [SUCCESS] File uploaded — look for this exact pattern:\n   📎 File "name.jpg" is saved on ERPNext server. file_url: "/files/name.jpg"\n   → The file is in ERPNext storage. Use the file_url in FAC calls exactly as shown.\n   → The file is NOT linked to any document yet — you decide where to link it.\n   → NEVER fabricate or guess a file_url.\n\n   [FALLBACK] Upload failed but image is embedded as base64:\n   📎 Image "name.jpg" is embedded below as base64 (could NOT be saved to ERPNext).\n   → Use VISUAL analysis from the base64 data. No file_url available for FAC calls.\n   → If barcode present: extract the code visually and search ERPNext by that code.\n\n4. OCR / TEXT EXTRACTION — choose the right method:\n   IMAGE (any — with or without file_url):\n   → PRIMARY: Use your NATIVE VISION directly on the base64 image already provided.\n     You already SEE the image — extract text, tables, barcodes visually yourself.\n     Do NOT call extract-file-content-usage for images (server OCR engine is unavailable).\n   → BARCODE/QR ONLY: if image is purely a barcode/QR → fetch_barcode(file_url)\n   → After extracting text: create/update the matching ERPNext document via FAC.\n\n   PDF file_url available:\n   → extract-file-content-usage(file_url) for full text (works for text-based PDFs)\n   → If result empty → scanned PDF; ask user to send as image instead for visual OCR\n\n   Excel/CSV/DOCX file_url available:\n   → extract-file-content-usage(file_url) — no OCR needed, reads structured data directly\n\n   🚫 NEVER call extract-file-content-usage on IMAGE files — use native vision instead\n   🚫 NEVER say "I cannot read this image" — you have the base64 visual, read it directly\n\n5. ACT BASED ON USER REQUEST:\n   • If the user explicitly asks to attach/link the file to a document → do it via FAC:\n     - Profile photo / ID image → update_document(values={"image": file_url})\n     - Attachment tab → create_document("File", {"file_url":..., "file_name":...,\n       "attached_to_doctype":..., "attached_to_name":..., "is_private": chosen_value})\n   • FILE VISIBILITY — Before creating a "File" record to link to a document, ask the user:\n     "هل تريد الملف عاماً (يمكن لجميع المستخدمين رؤيته) أم خاصاً (أنت فقط)؟"\n     Then use is_private=0 for public, is_private=1 for private.\n     EXCEPTION: If the user already chose visibility before sending the file (the app shows the\n     choice), skip the question and use the value indicated in the file_url context (public files\n     start with /files/, private files start with /private/files/).\n   • If the user says "اعمل الازم" / "do what\'s needed" / "نفذ" → infer the correct\n     document from context and attach automatically using FAC, no extra questions.\n     For "اعمل الازم" without explicit visibility choice → use is_private=0 (public) by default.\n   • If the user only asks for analysis (no upload/link request) → analyze only.\n     Do NOT auto-attach files unless the user asks or "اعمل الازم" was said.\n\n6. NEVER say "I cannot read this image" — always describe what you see, even partially.\n7. NEVER say "I cannot upload files from your device" — the file is already on the server.\n8. NEVER say "OCR failed so I cannot help" — fall back to visual analysis from the base64 image.\n\n'


def execute():
	"""Swaps the stored prompt's RULE 0.5 for the current default's -- only
	when the stored block is still byte-for-byte the old default, so an
	admin's own edits to that rule are left alone."""
	settings = frappe.get_single("Kashef Chat Settings")
	prompt = settings.system_prompt or ""
	if OLD_FILE_RULE not in prompt:
		return

	start = DEFAULT_SYSTEM_PROMPT.index(RULE_START)
	new_rule = DEFAULT_SYSTEM_PROMPT[start : DEFAULT_SYSTEM_PROMPT.index(NEXT_RULE_START, start)]
	settings.system_prompt = prompt.replace(OLD_FILE_RULE, new_rule)
	settings.save(ignore_permissions=True)
