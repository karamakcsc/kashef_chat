// Floating Kashef Chat widget for the Desk -- the web twin of the kashef
// mobile app. Conversations are stored as ERPNext Notes (see
// history/notes_store.py) so they're shared with the mobile app; rendering
// (tables/charts/open_document links/inline images) and RTL detection are
// ported from the mobile app's message_renderer.dart so replies look and
// behave the same on both clients.
(function () {
	const CHART_TAG_RX = /<chart>([\s\S]*?)<\/chart>/i;
	const OPEN_DOC_RX = /<open_document\s+doctype="([^"]+)"\s+docname="([^"]+)"\s*\/?>/gi;
	const DATA_IMG_RX = /data:image\/(?:png|jpe?g|gif|bmp|webp);base64,[A-Za-z0-9+/=]{100,}/gi;
	const RTL_RANGE = [0x0590, 0x08ff];
	const MAX_INPUT_HEIGHT = 96; // ~4 lines
	// Same fixed palette as the mobile app's message_renderer.dart `_palette`
	// (Color(0xFF...) -> hex), cycled by index for pie slices so cross-app
	// chart colors stay consistent.
	const CHART_PALETTE = ["#4CAF50", "#2196F3", "#FF9800", "#E91E63", "#9C27B0", "#00BCD4"];

	const SUGGESTIONS = [
		__("How many open purchase orders do I have?"),
		__("Summarize this month's sales"),
		__("Create a new supplier"),
	];

	// Ported verbatim from the kashef mobile app's _buildWelcomeMessage() /
	// app_localizations.dart (greetingMorning/Afternoon/Evening, assistantIntro,
	// assistantModulesTitle, assistantModules, assistantHelpQuestion) so both
	// clients greet the user identically.
	const WELCOME_STRINGS = {
		en: {
			greetingMorning: "Good morning 🌅",
			greetingAfternoon: "Good afternoon 🌞",
			greetingEvening: "Good evening 🌙",
			intro: "I'm **Kashef** — your intelligent assistant for ERPNext.",
			modulesTitle: "I cover all system modules:",
			modulesLine1: "🛒 Purchasing · 💰 Accounting · 👥 Human Resources",
			modulesLine2: "📦 Inventory · 🏭 Manufacturing · 📊 Sales",
			helpQuestion: "How can I help you today?",
		},
		ar: {
			greetingMorning: "صباح الخير 🌅",
			greetingAfternoon: "مساء الخير 🌞",
			greetingEvening: "مساء النور 🌙",
			intro: "أنا **كاشف** — مساعدك الذكي المتكامل لنظام ERPNext.",
			modulesTitle: "أغطي جميع موديولات النظام:",
			modulesLine1: "🛒 المشتريات · 💰 المحاسبة · 👥 الموارد البشرية",
			modulesLine2: "📦 المخزون · 🏭 التصنيع · 📊 المبيعات",
			helpQuestion: "تفضّل، بماذا أستطيع مساعدتك اليوم؟",
		},
	};

	function welcome_language() {
		return frappe.boot && frappe.boot.lang === "ar" ? "ar" : "en";
	}

	function build_welcome_message() {
		const s = WELCOME_STRINGS[welcome_language()];
		const hour = new Date().getHours();
		const greeting = hour < 12 ? s.greetingMorning : hour < 17 ? s.greetingAfternoon : s.greetingEvening;
		// Mirrors the mobile app's exact join: blank line between greeting /
		// intro / modules-block / help-question, but a single newline between
		// the modules title and its two list lines (not a blank line).
		return [greeting, s.intro, `${s.modulesTitle}\n${s.modulesLine1}\n${s.modulesLine2}`, s.helpQuestion].join(
			"\n\n"
		);
	}

	let state = {
		settings: null,
		sessions: [],
		current_session: null,
		sending: false,
		pending_attachments: [],
		has_messages: false,
		view: "chat",
		active_xhr: null,
		active_request_id: null,
		cancelled_by_user: false,
		// Count of persisted messages in the current thread, in server array
		// order -- every rendered message/tool-pill-group is tagged with its
		// own index via data-msg-index so edit-and-resend/regenerate can tell
		// the server exactly where to truncate, and so the client can remove
		// the matching DOM elements without a full reload.
		message_count: 0,
		// Voice input: recording -> reviewing -> transcribing, matching the
		// mobile app's own three-phase flow (see toggle_recording() and
		// INTEGRATION_NOTES.md for the exact mobile source this was ported
		// from). Only one of recording/reviewing/transcribing is ever true.
		voice: {
			recorder: null,
			stream: null,
			chunks: [],
			recording: false,
			reviewing: false,
			transcribing: false,
			seconds: 0,
			timer: null,
			blob: null,
			audio_url: null,
			preview_audio: null,
			preview_playing: false,
		},
		// Collaborate: internal messaging, separate from the AI assistant --
		// dm_screen is which of the 3 internal "Message a colleague" screens
		// is showing (inbox/new/thread); dm_other_user tracks who the
		// thread screen is open with (so a realtime push knows whether to
		// live-reload the open thread or just bump the unread badge/inbox
		// preview); shared_view_message is the Kashef Chat Direct Message
		// whose reference_note is being viewed read-only; dept_screen is
		// which of "Send request to a department"'s 2 internal screens
		// (list/new) is showing.
		collab: {
			dm_screen: "inbox",
			dm_other_user: null,
			shared_view_message: null,
			dept_screen: "list",
		},
	};

	let $launcher, $button, $panel, $thread, $textarea, $providerSelect, $attachmentTray;
	let $historyView, $historyList, $historySearchInput;
	let $sendBtn, $activeTyping;
	let $micBtn, $voicePanel;
	let $collabMenu, $dmView, $shareView, $deptView, $sharedView;
	let highlightTimeout;

	function init() {
		frappe.call({ method: "kashef_chat.api.chat.get_settings" }).then((r) => {
			state.settings = r.message || {};
			if (state.settings.enable_chat) {
				build_widget();
				handle_collab_deep_link();
			}
		});
	}

	// A Collaborate Notification Log entry's `link` points at
	// /app?kashef_dm=<user> (a direct message/shared conversation) or
	// /app?kashef_collab=1 (a department request) -- see
	// kashef_chat.api.collaborate._dm_link -- rather than the raw doctype
	// form, so clicking it actually opens kashef_chat with the relevant
	// thread/view active. Consumes (removes) the param afterwards so a
	// page refresh doesn't keep re-opening it.
	function handle_collab_deep_link() {
		const params = new URLSearchParams(window.location.search);
		const dmUser = params.get("kashef_dm");
		const openCollab = params.get("kashef_collab");
		if (!dmUser && !openCollab) return;

		if (dmUser) {
			open_dm_thread_from_notification(dmUser);
		} else {
			open_panel();
			open_collaborate_menu();
		}

		params.delete("kashef_dm");
		params.delete("kashef_collab");
		const qs = params.toString();
		const new_url = window.location.pathname + (qs ? "?" + qs : "") + window.location.hash;
		window.history.replaceState({}, "", new_url);
	}

	// "Ask Kashef" launcher tooltip text, same frappe.boot.lang check already
	// used for the welcome message elsewhere in this file.
	function launcher_tooltip_text() {
		return frappe.boot && frappe.boot.lang === "ar" ? "اسأل كاشف" : __("Ask Kashef");
	}

	function build_widget() {
		$launcher = $(
			'<div class="kashef-chat-launcher">' +
				'<span class="kashef-chat-launcher-ring" aria-hidden="true"></span>' +
				'<button class="kashef-chat-button" type="button" title="' + __("Chat with assistant") + '">' +
					// Chat-bubble-with-bot-antenna icon (message-chatbot style) --
					// signals "AI chat", not a generic message icon.
					'<svg class="kashef-chat-button-icon" width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">' +
						'<path d="M4 5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H10l-4 3v-3H5a1 1 0 0 1-1-1V5Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>' +
						'<circle cx="9.5" cy="9.3" r="1" fill="currentColor"/>' +
						'<circle cx="14.5" cy="9.3" r="1" fill="currentColor"/>' +
						'<path d="M12 2v2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>' +
						'<circle cx="12" cy="1.6" r="1" fill="currentColor"/>' +
					"</svg>" +
					// Sparkle badge -- signals "AI-powered" rather than a plain chat button.
					// Bottom-right so the top-right corner stays free for the
					// unread-count badge below (both would otherwise collide).
					'<span class="kashef-chat-button-badge" aria-hidden="true">' +
						'<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg">' +
							'<path d="M12 2c.4 3.2 1 5.4 2 6.4S17.6 9.6 20.8 10c-3.2.4-5.4 1-6.8 2.4S12 16.4 12 19.6c-.4-3.2-1-5.4-2.4-6.8S6.2 10.9 3.2 10c3-.4 5.2-1 6.6-2.4S11.6 5.2 12 2Z"/>' +
						"</svg>" +
					"</span>" +
					// Unread-count badge -- hidden while 0, capped display text
					// set by refresh_unread_badge(). Purely an overlay: the
					// icon/sparkle above are untouched.
					'<span class="kashef-chat-launcher-unread-badge" style="display:none;" aria-hidden="true"></span>' +
				"</button>" +
				'<span class="kashef-chat-launcher-tooltip">' + launcher_tooltip_text() + "</span>" +
			"</div>"
		).appendTo("body");
		$button = $launcher.find(".kashef-chat-button");

		$panel = build_panel().appendTo("body");
		init_collaborate();

		$button.on("click", () => open_panel());
	}

	function open_panel() {
		$panel.addClass("kashef-chat-open");
		$launcher.addClass("kashef-chat-launcher-hidden");
		if (!state.has_messages) render_welcome_state();
	}

	function close_panel() {
		$panel.removeClass("kashef-chat-open");
		$launcher.removeClass("kashef-chat-launcher-hidden");
		// Closing the widget mid-recording shouldn't leave the mic stream
		// open in the background (the browser tab's mic indicator would
		// stay on with nothing visibly using it).
		cancel_voice_flow();
	}

	function build_panel() {
		const $p = $(
			'<div class="kashef-chat-panel">' +
				'<div class="kashef-chat-header kashef-chat-header-chat">' +
					'<div class="kashef-chat-avatar">K</div>' +
					'<div class="kashef-chat-header-text">' +
						'<div class="kashef-chat-title">' + __("Kashef") + "</div>" +
						'<div class="kashef-chat-subtitle">' + __("AI assistant for ERPNext") + "</div>" +
					"</div>" +
					'<button class="kashef-chat-icon-btn btn-history" title="' + __("Previous chats") + '">🕐</button>' +
					'<button class="kashef-chat-icon-btn btn-new-chat" title="' + __("New chat") + '">✚</button>' +
					'<button class="kashef-chat-icon-btn btn-collaborate" title="' + __("Collaborate") + '">' +
						'<span class="kashef-chat-collab-icon">👥</span>' +
						'<span class="kashef-chat-collab-badge" style="display:none;"></span>' +
					"</button>" +
					'<button class="kashef-chat-icon-btn btn-close-chat" title="' + __("Close") + '">✕</button>' +
				"</div>" +
				'<div class="kashef-chat-header kashef-chat-header-history" style="display:none;">' +
					'<button class="kashef-chat-icon-btn btn-back-to-chat" title="' + __("Back") + '">←</button>' +
					'<div class="kashef-chat-header-text">' +
						'<div class="kashef-chat-title">' + __("History") + "</div>" +
					"</div>" +
					'<button class="kashef-chat-icon-btn btn-history-new-chat" title="' + __("New chat") + '">✚</button>' +
				"</div>" +
				'<div class="kashef-chat-header kashef-chat-header-secondary" style="display:none;">' +
					'<button class="kashef-chat-icon-btn btn-back-secondary" title="' + __("Back") + '">←</button>' +
					'<div class="kashef-chat-header-text">' +
						'<div class="kashef-chat-title kashef-chat-secondary-title"></div>' +
					"</div>" +
				"</div>" +
				'<div class="kashef-chat-thread"></div>' +
				'<div class="kashef-chat-history-view" style="display:none;">' +
					'<div class="kashef-chat-history-search">' +
						'<span class="kashef-chat-history-search-icon">🔍</span>' +
						'<input type="text" class="kashef-chat-history-search-input" placeholder="' + __("Search…") + '">' +
					"</div>" +
					'<div class="kashef-chat-history-list"></div>' +
				"</div>" +
				'<div class="kashef-chat-collab-menu" style="display:none;"></div>' +
				'<div class="kashef-chat-collab-dm" style="display:none;"></div>' +
				'<div class="kashef-chat-collab-share" style="display:none;"></div>' +
				'<div class="kashef-chat-collab-dept" style="display:none;"></div>' +
				'<div class="kashef-chat-collab-shared-view" style="display:none;"></div>' +
				'<div class="kashef-chat-attachment-tray"></div>' +
				'<div class="kashef-chat-footer">' +
					'<select class="kashef-chat-provider-select" style="display:none;"></select>' +
					'<div class="kashef-chat-input-row">' +
						'<div class="kashef-chat-attach-wrap">' +
							'<button class="kashef-chat-icon-btn btn-attach-file" title="' + __("Attach") + '">📎</button>' +
							'<div class="kashef-chat-attach-menu">' +
								'<button class="kashef-chat-attach-menu-item btn-upload-new">' + __("Upload from device") + "</button>" +
								'<button class="kashef-chat-attach-menu-item btn-browse-files">' + __("Browse existing files") + "</button>" +
							"</div>" +
						"</div>" +
						'<button class="kashef-chat-icon-btn btn-mic" title="' + __("Voice input") + '">🎤</button>' +
						'<textarea class="kashef-chat-input" placeholder="' + __("Ask something…") + '" rows="1" dir="auto"></textarea>' +
						'<div class="kashef-chat-voice-panel" style="display:none;"></div>' +
						'<button class="kashef-chat-send-btn" title="' + __("Send") + '">➤</button>' +
					"</div>" +
					'<input type="file" class="kashef-chat-file-input" multiple style="display:none;">' +
				"</div>" +
			"</div>"
		);

		$thread = $p.find(".kashef-chat-thread");
		$textarea = $p.find(".kashef-chat-input");
		$providerSelect = $p.find(".kashef-chat-provider-select");
		$attachmentTray = $p.find(".kashef-chat-attachment-tray");
		$historyView = $p.find(".kashef-chat-history-view");
		$historyList = $p.find(".kashef-chat-history-list");
		$historySearchInput = $p.find(".kashef-chat-history-search-input");
		$collabMenu = $p.find(".kashef-chat-collab-menu");
		$dmView = $p.find(".kashef-chat-collab-dm");
		$shareView = $p.find(".kashef-chat-collab-share");
		$deptView = $p.find(".kashef-chat-collab-dept");
		$sharedView = $p.find(".kashef-chat-collab-shared-view");
		$sendBtn = $p.find(".kashef-chat-send-btn");
		$micBtn = $p.find(".btn-mic");
		$voicePanel = $p.find(".kashef-chat-voice-panel");

		if (state.settings.allow_user_provider_choice && state.settings.providers.length) {
			$providerSelect.show();
			state.settings.providers.forEach((name) => {
				$providerSelect.append($("<option>").val(name).text(name));
			});
		}

		bind_panel_events($p);
		return $p;
	}

	function bind_panel_events($p) {
		$p.find(".btn-close-chat").on("click", close_panel);
		$p.find(".btn-new-chat").on("click", () => { start_new_chat(); show_view("chat"); });
		$p.find(".btn-history-new-chat").on("click", () => { start_new_chat(); show_view("chat"); });
		$p.find(".btn-history").on("click", open_history_view);
		$p.find(".btn-back-to-chat").on("click", () => show_view("chat"));
		$p.find(".btn-collaborate").on("click", open_collaborate_menu);
		$p.find(".btn-back-secondary").on("click", () => {
			const target = SECONDARY_VIEWS[state.view];
			const back = target ? target.back : "chat";
			show_view(back);
			// The menu itself was already built by open_collaborate_menu() --
			// only its badges need to catch up with whatever got read while
			// inside one of the 3 sub-screens (e.g. a DM thread that had
			// unread messages when this back arrow was reached).
			if (back === "collaborate") refresh_collaborate_menu_badges();
		});
		$historySearchInput.on("input", (e) => render_history_list(e.target.value));
		$sendBtn.on("click", () => {
			if (state.sending) cancel_current_generation();
			else if (state.voice.reviewing) confirm_send_recording();
			else send_current_message();
		});
		$micBtn.on("click", toggle_recording);

		const $attachWrap = $p.find(".kashef-chat-attach-wrap");
		$p.find(".btn-attach-file").on("click", (e) => {
			e.stopPropagation();
			$attachWrap.toggleClass("kashef-chat-attach-menu-open");
		});
		$(document).on("click", () => $attachWrap.removeClass("kashef-chat-attach-menu-open"));
		$p.find(".btn-upload-new").on("click", () => {
			$attachWrap.removeClass("kashef-chat-attach-menu-open");
			$p.find(".kashef-chat-file-input").trigger("click");
		});
		$p.find(".btn-browse-files").on("click", () => {
			$attachWrap.removeClass("kashef-chat-attach-menu-open");
			open_file_browser();
		});

		$p.find(".kashef-chat-file-input").on("change", (e) => {
			Array.from(e.target.files || []).forEach(add_pending_file);
			e.target.value = "";
		});

		$textarea.on("keydown", (e) => {
			if (e.key === "Enter" && !e.shiftKey) {
				e.preventDefault();
				send_current_message();
			}
		});
		$textarea.on("input", () => {
			$textarea.attr("dir", detect_dir($textarea.val() || ""));
			auto_grow_textarea();
		});

		const $dropZone = $p.find(".kashef-chat-thread");
		$dropZone.on("dragover", (e) => { e.preventDefault(); $dropZone.addClass("kashef-chat-dragover"); });
		$dropZone.on("dragleave", () => $dropZone.removeClass("kashef-chat-dragover"));
		$dropZone.on("drop", (e) => {
			e.preventDefault();
			$dropZone.removeClass("kashef-chat-dragover");
			const files = (e.originalEvent.dataTransfer && e.originalEvent.dataTransfer.files) || [];
			Array.from(files).forEach(add_pending_file);
		});
	}

	function auto_grow_textarea() {
		$textarea.css("height", "auto");
		const next = Math.min($textarea.prop("scrollHeight"), MAX_INPUT_HEIGHT);
		$textarea.css("height", next + "px");
	}

	// ---------------------------------------------------------------- sessions

	function load_sessions() {
		return frappe.call({ method: "kashef_chat.api.chat.list_sessions" }).then((r) => {
			state.sessions = r.message || [];
		});
	}

	// Every non-chat, non-history view shares one generic "secondary" header
	// (back arrow + dynamic title) instead of five near-identical header
	// blocks -- each entry says what title to show and which view its own
	// back arrow returns to.
	const SECONDARY_VIEWS = {
		collaborate: { title: () => __("Collaborate"), back: "chat" },
		dm: { title: () => __("Message a colleague"), back: "collaborate" },
		share: { title: () => __("Share this conversation"), back: "collaborate" },
		"department-request": { title: () => __("Send request to a department"), back: "collaborate" },
		"shared-conversation": { title: () => __("Shared conversation"), back: "dm" },
	};

	function show_view(view) {
		state.view = view;
		const isHistory = view === "history";
		const secondary = SECONDARY_VIEWS[view];

		$panel.find(".kashef-chat-header-chat").toggle(view === "chat");
		$panel.find(".kashef-chat-header-history").toggle(isHistory);
		$panel.find(".kashef-chat-header-secondary").toggle(!!secondary);
		if (secondary) {
			$panel.find(".kashef-chat-secondary-title").text(secondary.title());
		}

		$thread.toggle(view === "chat");
		$historyView.toggle(isHistory);
		$collabMenu.toggle(view === "collaborate");
		$dmView.toggle(view === "dm");
		$shareView.toggle(view === "share");
		$deptView.toggle(view === "department-request");
		$sharedView.toggle(view === "shared-conversation");

		$panel.find(".kashef-chat-footer").toggle(view === "chat");
		$attachmentTray.toggle(view === "chat");
	}

	function open_history_view() {
		show_view("history");
		$historySearchInput.val("");
		$historyList.html('<div class="kashef-chat-history-empty">' + __("Loading…") + "</div>");
		load_sessions().then(() => render_history_list(""));
	}

	const HISTORY_TITLE_PREFIX = "AI Chat — ";

	function history_display_title(title) {
		title = title || "";
		return title.startsWith(HISTORY_TITLE_PREFIX) ? title.slice(HISTORY_TITLE_PREFIX.length) : title;
	}

	function render_history_list(filterText) {
		$historyList.empty();

		if (!state.sessions.length) {
			$historyList.append(
				$('<div class="kashef-chat-history-empty"></div>').text(
					__("No conversations yet. Start a new chat to see it here.")
				)
			);
			return;
		}

		const filter = (filterText || "").trim().toLowerCase();
		const filtered = filter
			? state.sessions.filter((s) => history_display_title(s.title).toLowerCase().includes(filter))
			: state.sessions;

		if (!filtered.length) {
			$historyList.append(
				$('<div class="kashef-chat-history-empty"></div>').text(__("No matching conversations."))
			);
			return;
		}

		filtered.forEach((s) => $historyList.append(render_history_row(s)));
	}

	function render_history_row(session) {
		const $row = $('<div class="kashef-chat-history-row"></div>');
		const $icon = $('<div class="kashef-chat-history-row-icon">💬</div>');
		const $main = $('<div class="kashef-chat-history-row-main"></div>');
		const $title = $('<div class="kashef-chat-history-row-title"></div>').text(
			history_display_title(session.title) || session.name
		);
		const $time = $('<div class="kashef-chat-history-row-time"></div>').html(
			frappe.datetime.comment_when(session.modified)
		);
		$main.append($title, $time);
		const $delete = $(
			'<button class="kashef-chat-history-row-delete" title="' + __("Delete") + '">🗑</button>'
		);

		$row.append($icon, $main, $delete);

		$row.on("click", () => {
			open_session(session.name);
			show_view("chat");
		});
		$delete.on("click", (e) => {
			e.stopPropagation();
			$row.replaceWith(render_history_confirm_row(session));
		});

		return $row;
	}

	function render_history_confirm_row(session) {
		const $row = $('<div class="kashef-chat-history-row kashef-chat-history-row-confirm"></div>');
		const $text = $('<span class="kashef-chat-history-confirm-text"></span>').text(
			__("Delete this conversation?")
		);
		const $yes = $('<button class="kashef-chat-history-confirm-yes"></button>').text(__("Yes"));
		const $cancel = $('<button class="kashef-chat-history-confirm-cancel"></button>').text(__("Cancel"));

		$yes.on("click", (e) => {
			e.stopPropagation();
			frappe
				.call({ method: "kashef_chat.api.chat.delete_session", args: { session_name: session.name } })
				.then(() => {
					state.sessions = state.sessions.filter((s) => s.name !== session.name);
					if (state.current_session === session.name) {
						start_new_chat();
					}
					render_history_list($historySearchInput.val());
				})
				.catch((e2) => {
					frappe.show_alert({
						message: e2 && e2.message ? e2.message : __("Could not delete conversation."),
						indicator: "red",
					});
				});
		});
		$cancel.on("click", (e) => {
			e.stopPropagation();
			$row.replaceWith(render_history_row(session));
		});

		$row.append($text, $yes, $cancel);
		return $row;
	}

	function start_new_chat() {
		cancel_voice_flow();
		state.current_session = null;
		state.has_messages = false;
		state.message_count = 0;
		$thread.empty();
		render_welcome_state();
	}

	function open_session(session_name) {
		cancel_voice_flow();
		state.current_session = session_name;
		$thread.empty();
		frappe.call({
			method: "kashef_chat.api.chat.get_session",
			args: { session_name },
		}).then((r) => {
			const messages = (r.message && r.message.messages) || [];
			state.has_messages = messages.length > 0;
			state.message_count = messages.length;
			if (!state.has_messages) {
				render_welcome_state();
			} else {
				messages.forEach((m, i) => render_message(m.r, m.t, m.at, i));
			}
			scroll_to_bottom();
		});
	}

	// ------------------------------------------------------------- welcome state

	function render_welcome_state() {
		$thread.empty();
		const $welcome = $(
			'<div class="kashef-chat-welcome">' +
				'<div class="kashef-chat-welcome-icon">✨</div>' +
				'<div class="kashef-chat-welcome-message"></div>' +
				'<div class="kashef-chat-suggestions"></div>' +
			"</div>"
		);
		const $message = $welcome.find(".kashef-chat-welcome-message");
		$message.attr("dir", welcome_language() === "ar" ? "rtl" : "ltr");
		render_text_segment($message, build_welcome_message());
		const $chips = $welcome.find(".kashef-chat-suggestions");
		SUGGESTIONS.forEach((text) => {
			$("<button>").addClass("kashef-chat-suggestion-chip").text(text).on("click", () => {
				$textarea.val(text).trigger("focus");
				auto_grow_textarea();
			}).appendTo($chips);
		});
		$thread.append($welcome);
	}

	// -------------------------------------------------------------- attachments

	function add_pending_file(file) {
		state.pending_attachments.push({
			file,
			name: file.name,
			mime: file.type || "application/octet-stream",
			is_private: true,
			uploaded: false,
			url: null,
			base64: null,
		});
		render_attachment_tray();
	}

	function render_attachment_tray() {
		$attachmentTray.empty();
		state.pending_attachments.forEach((att, idx) => {
			const $chip = $(
				'<span class="kashef-chat-attachment-chip">' +
					'<span class="kashef-chat-attachment-name"></span>' +
					'<label class="kashef-chat-attachment-private">' +
						'<input type="checkbox" ' + (att.is_private ? "checked" : "") + "> " + __("Private") +
					"</label>" +
					'<button class="kashef-chat-attachment-remove">&times;</button>' +
				"</span>"
			);
			$chip.find(".kashef-chat-attachment-name").text(att.name);
			$chip.find("input").on("change", (e) => { att.is_private = e.target.checked; });
			$chip.find(".kashef-chat-attachment-remove").on("click", () => {
				state.pending_attachments.splice(idx, 1);
				render_attachment_tray();
			});
			$attachmentTray.append($chip);
		});
	}

	function open_file_browser() {
		const dialog = new frappe.ui.Dialog({
			title: __("Browse existing files"),
			fields: [{ fieldtype: "HTML", fieldname: "file_list" }],
		});
		dialog.show();
		const $body = dialog.fields_dict.file_list.$wrapper;
		$body.html('<div class="text-muted">' + __("Loading…") + "</div>");

		frappe.call({
			method: "frappe.client.get_list",
			args: {
				doctype: "File",
				fields: ["name", "file_name", "file_url", "is_private"],
				order_by: "creation desc",
				limit_page_length: 20,
			},
		}).then((r) => {
			const files = r.message || [];
			$body.empty();
			if (!files.length) {
				$body.html('<div class="text-muted">' + __("No files found.") + "</div>");
				return;
			}
			files.forEach((f) => {
				const $row = $('<div class="kashef-chat-file-row"></div>')
					.text(f.file_name || f.file_url)
					.on("click", () => {
						state.pending_attachments.push({
							file: null,
							name: f.file_name || f.file_url,
							mime: "application/octet-stream",
							is_private: !!f.is_private,
							uploaded: true,
							url: f.file_url,
							base64: null,
						});
						render_attachment_tray();
						dialog.hide();
					});
				$body.append($row);
			});
		});
	}

	function upload_attachment(att) {
		if (att.uploaded) return Promise.resolve(att);
		const formData = new FormData();
		formData.append("file", att.file, att.name);
		formData.append("is_private", att.is_private ? "1" : "0");
		return $.ajax({
			url: "/api/method/upload_file",
			type: "POST",
			data: formData,
			processData: false,
			contentType: false,
			headers: { "X-Frappe-CSRF-Token": frappe.csrf_token },
		})
			.then((res) => {
				att.url = res.message && res.message.file_url;
				att.uploaded = true;
				return att;
			})
			.catch(() => att);
	}

	function read_base64(file) {
		return new Promise((resolve) => {
			const reader = new FileReader();
			reader.onload = () => {
				const result = reader.result || "";
				const comma = result.indexOf(",");
				resolve(comma !== -1 ? result.slice(comma + 1) : "");
			};
			reader.onerror = () => resolve(null);
			reader.readAsDataURL(file);
		});
	}

	// -------------------------------------------------------------------- send

	function generate_request_id() {
		return "req_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 10);
	}

	function update_send_button() {
		if (state.sending) {
			$sendBtn
				.removeClass("kashef-chat-btn-confirm-recording")
				.addClass("kashef-chat-btn-stop")
				.attr("title", __("Stop generating"))
				.html("⏹");
		} else if (state.voice.reviewing) {
			$sendBtn
				.removeClass("kashef-chat-btn-stop")
				.addClass("kashef-chat-btn-confirm-recording")
				.attr("title", __("Send recording"))
				.html("➤");
		} else {
			$sendBtn.removeClass("kashef-chat-btn-stop kashef-chat-btn-confirm-recording").attr("title", __("Send")).html("➤");
		}
	}

	// Shared by a normal send, edit-and-resend, and regenerate -- all three are
	// "fire one agent turn, support Stop-generating on it" the same way, they
	// only differ in which method/args to call and how to render the result.
	// frappe.call() returns a jQuery Deferred (jqXHR) -- captured BEFORE
	// chaining .then()/.catch() (which would return a new wrapper promise, not
	// something with .abort() on it) so Stop can call .abort() on the real
	// thing and actually cut the network connection, not just flip a UI flag
	// while the request keeps running in the background.
	function perform_agent_call(method, args) {
		state.sending = true;
		update_send_button();
		$activeTyping = render_typing_indicator();
		state.active_request_id = generate_request_id();
		state.cancelled_by_user = false;

		const call_args = Object.assign({}, args, { request_id: state.active_request_id });
		const xhr = frappe.call({ method, args: call_args });
		state.active_xhr = xhr;

		// jQuery 3.7's Deferred has .then()/.catch() but NO .finally(), so
		// chaining .finally() here would throw a TypeError synchronously,
		// before the response ever comes back, and state.sending would never
		// reset. Resetting it explicitly in both branches instead.
		return xhr
			.then((r) => {
				$activeTyping?.remove();
				$activeTyping = null;
				state.active_xhr = null;
				state.sending = false;
				update_send_button();
				return r.message;
			})
			.catch((e) => {
				$activeTyping?.remove();
				$activeTyping = null;
				state.active_xhr = null;
				// A user-initiated Stop already reset sending/button state and
				// hid the typing indicator synchronously in
				// cancel_current_generation() -- don't show a fake error
				// banner for a connection we closed on purpose (matches the
				// mobile app's own handling of its _CancelledException).
				if (!state.cancelled_by_user) {
					state.sending = false;
					update_send_button();
				}
				throw e;
			});
	}

	function render_agent_reply(msg) {
		state.current_session = msg.session_name;
		if (!msg.cancelled) {
			render_tool_pills(msg.reply.tool_calls, state.message_count);
			render_message("assistant", msg.reply.content, null, state.message_count++);
		}
		scroll_to_bottom();
	}

	async function send_current_message() {
		const text = ($textarea.val() || "").trim();
		if ((!text && !state.pending_attachments.length) || state.sending) return;
		if (state.voice.recording || state.voice.reviewing || state.voice.transcribing) return;

		state.sending = true;
		update_send_button();
		const pending = state.pending_attachments;
		const api_attachments = [];

		for (const att of pending) {
			if (att.file && att.mime.startsWith("image/") && !att.base64) {
				att.base64 = await read_base64(att.file);
			}
			if (!att.uploaded && att.file) {
				await upload_attachment(att);
			}
			api_attachments.push({
				name: att.name,
				mime: att.mime,
				url: att.url,
				is_private: att.is_private ? 1 : 0,
				base64: att.base64 || undefined,
			});
		}

		if (!state.has_messages) {
			$thread.empty();
			state.has_messages = true;
		}
		render_message(
			"user",
			text,
			api_attachments.length ? api_attachments.map((a) => ({ n: a.name, u: a.url, p: a.is_private })) : null,
			state.message_count++
		);
		$textarea.val("").attr("dir", "auto");
		auto_grow_textarea();
		state.pending_attachments = [];
		render_attachment_tray();
		scroll_to_bottom();

		const wasNew = !state.current_session;
		perform_agent_call("kashef_chat.api.chat.send_message", {
			session_name: state.current_session,
			message: text,
			attachments: JSON.stringify(api_attachments),
			provider: $providerSelect.is(":visible") ? $providerSelect.val() : undefined,
		})
			.then((msg) => {
				render_agent_reply(msg);
				if (wasNew) load_sessions();
			})
			.catch((e) => {
				if (!state.cancelled_by_user) {
					render_error(e && e.message ? e.message : __("The assistant could not respond. Please try again."));
					scroll_to_bottom();
				}
			});
	}

	// Removes the message (and its tool-pills, if any) at `index` and
	// everything rendered after it -- mirrors the server-side truncation done
	// by edit_and_resend/regenerate so the client and the persisted Note agree
	// on what the thread looks like without a full reload.
	function truncate_thread_from(index) {
		$thread
			.children("[data-msg-index]")
			.filter(function () {
				return Number($(this).attr("data-msg-index")) >= index;
			})
			.remove();
		state.message_count = index;
	}

	function start_edit_message(index, originalText) {
		if (state.sending) return;
		const $msg = $thread.find('.kashef-chat-msg-user[data-msg-index="' + index + '"]');
		if (!$msg.length) return;

		const $content = $msg.find(".kashef-chat-msg-content").first();
		$msg.find(".kashef-chat-msg-actions").hide();
		$content.hide();

		const $textareaEl = $('<textarea class="kashef-chat-edit-textarea" rows="1"></textarea>')
			.val(originalText)
			.attr("dir", detect_dir(originalText));
		const $actions = $(
			'<div class="kashef-chat-edit-actions">' +
				'<button class="kashef-chat-edit-cancel">' + __("Cancel") + "</button>" +
				'<button class="kashef-chat-edit-confirm">' + __("Send") + "</button>" +
			"</div>"
		);
		const $editWrap = $('<div class="kashef-chat-edit-wrap"></div>').append($textareaEl, $actions);
		$content.after($editWrap);

		const grow = () => {
			$textareaEl.css("height", "auto");
			$textareaEl.css("height", Math.min($textareaEl.prop("scrollHeight"), MAX_INPUT_HEIGHT) + "px");
		};
		$textareaEl.on("input", grow);
		grow();
		$textareaEl.trigger("focus");

		const cancel_edit = () => {
			$editWrap.remove();
			$content.show();
			$msg.find(".kashef-chat-msg-actions").show();
		};

		$actions.find(".kashef-chat-edit-cancel").on("click", cancel_edit);
		$actions.find(".kashef-chat-edit-confirm").on("click", () => {
			const newText = ($textareaEl.val() || "").trim();
			if (!newText) return;
			$editWrap.remove();
			confirm_edit_message(index, newText);
		});
		$textareaEl.on("keydown", (e) => {
			if (e.key === "Enter" && !e.shiftKey) {
				e.preventDefault();
				$actions.find(".kashef-chat-edit-confirm").trigger("click");
			} else if (e.key === "Escape") {
				cancel_edit();
			}
		});
	}

	function confirm_edit_message(index, newText) {
		truncate_thread_from(index);
		render_message("user", newText, null, state.message_count++);
		scroll_to_bottom();

		perform_agent_call("kashef_chat.api.chat.edit_and_resend", {
			session_name: state.current_session,
			message_index: index,
			edited_text: newText,
			provider: $providerSelect.is(":visible") ? $providerSelect.val() : undefined,
		})
			.then(render_agent_reply)
			.catch((e) => {
				if (!state.cancelled_by_user) {
					render_error(e && e.message ? e.message : __("Could not resend message."));
					scroll_to_bottom();
				}
			});
	}

	function do_regenerate(index) {
		if (state.sending) return;
		truncate_thread_from(index);
		scroll_to_bottom();

		perform_agent_call("kashef_chat.api.chat.regenerate", {
			session_name: state.current_session,
			message_index: index,
			provider: $providerSelect.is(":visible") ? $providerSelect.val() : undefined,
		})
			.then(render_agent_reply)
			.catch((e) => {
				if (!state.cancelled_by_user) {
					render_error(e && e.message ? e.message : __("Could not regenerate this reply."));
					scroll_to_bottom();
				}
			});
	}

	function cancel_current_generation() {
		if (!state.sending) return;
		state.cancelled_by_user = true;

		state.active_xhr?.abort();
		state.active_xhr = null;
		$activeTyping?.remove();
		$activeTyping = null;
		state.sending = false;
		update_send_button();

		// Aborting our own connection above stops the CLIENT from waiting on
		// this request, but doesn't interrupt Python already running
		// server-side -- unlike the mobile app, where the whole tool-calling
		// loop is client-side Dart code and closing its http.Client is enough
		// on its own, here the loop runs entirely inside that one server
		// request. This tells it to stop at the next turn/tool-call boundary
		// instead of quietly finishing in the background.
		if (state.active_request_id) {
			frappe.call({
				method: "kashef_chat.api.chat.cancel_generation",
				args: { request_id: state.active_request_id },
			});
		}

		highlight_last_user_message();
	}

	function highlight_last_user_message() {
		const $last = $thread.find(".kashef-chat-msg-user").last();
		if (!$last.length) return;

		clearTimeout(highlightTimeout);
		$thread.find(".kashef-chat-msg-highlight").removeClass("kashef-chat-msg-highlight");
		$last.addClass("kashef-chat-msg-highlight");
		highlightTimeout = setTimeout(() => {
			$last.removeClass("kashef-chat-msg-highlight");
		}, 3000);
	}

	// --------------------------------------------------------------- collaborate

	// Internal messaging -- colleague DMs, sharing an AI conversation, and
	// department requests. Deliberately separate from the AI assistant
	// chat/agent-loop above: plain Kashef Chat Direct Message / Kashef Chat
	// Department Request records, no LLM involved, own API module
	// (api/collaborate.py).

	function init_collaborate() {
		refresh_unread_badge();
		if (frappe.realtime) {
			frappe.realtime.on("kashef_chat_dm", on_incoming_dm);
			// Department request notifications have no dedicated realtime
			// event of their own -- they ride Frappe's own bell-icon
			// channel (NotificationLog.after_insert publishes this same
			// "notification" event), so listening here catches those too
			// without needing a second custom event.
			frappe.realtime.on("notification", () => {
				refresh_unread_badge();
				refresh_collaborate_menu_badges();
			});
		}
	}

	// One combined count (kashef_chat.api.collaborate.get_unread_count)
	// drives two badges: the Collaborate header icon inside the open panel,
	// and the floating launcher button's badge, visible when the panel is
	// closed. Same count, different display caps -- the launcher badge is
	// much smaller, so it caps at "9+" instead of "99+".
	function refresh_unread_badge() {
		frappe.call({ method: "kashef_chat.api.collaborate.get_unread_count" }).then((r) => {
			const n = r.message || 0;
			set_badge($panel.find(".kashef-chat-collab-badge"), n, 99);
			set_badge($launcher.find(".kashef-chat-launcher-unread-badge"), n, 9);
		});
	}

	function set_badge($badge, n, cap) {
		if (n > 0) {
			$badge.text(n > cap ? cap + "+" : String(n)).show();
		} else {
			$badge.hide();
		}
	}

	function on_incoming_dm(data) {
		if (state.view === "dm" && state.collab.dm_screen === "thread" && state.collab.dm_other_user === data.sender) {
			// Thread is open right now -- reload from the server so
			// read-state and ordering stay authoritative instead of
			// hand-appending a second copy of what the server already has.
			load_dm_thread(data.sender);
		} else {
			// Clickable, not a dead-end toast -- same destination the
			// Notification Log entry's own link (?kashef_dm=...) leads to.
			const $alert = frappe.show_alert({
				message: __("New message from {0}", [frappe.user.full_name(data.sender)]),
				indicator: "blue",
			});
			$alert.css("cursor", "pointer").on("click", () => open_dm_thread_from_notification(data.sender));

			if (state.view === "dm" && state.collab.dm_screen === "inbox") {
				render_dm_view();
			}
		}
		refresh_unread_badge();
		refresh_collaborate_menu_badges();
	}

	// Shared entry point for both the realtime toast above and the
	// ?kashef_dm=<user> deep link a Notification Log entry's own `link`
	// routes back to (see handle_collab_deep_link) -- jumps straight to the
	// thread, skipping the inbox list.
	function open_dm_thread_from_notification(other_user) {
		open_panel();
		state.collab.dm_screen = "thread";
		state.collab.dm_other_user = other_user;
		show_view("dm");
		render_dm_view();
	}

	function open_collaborate_menu() {
		show_view("collaborate");
		render_collaborate_menu();
	}

	function render_collaborate_menu() {
		$collabMenu.empty();
		// badge_key matches a key in get_unread_counts_breakdown()'s response
		// -- refresh_collaborate_menu_badges() below fills these in without
		// needing to rebuild the rows themselves.
		const rows = [
			{ icon: "💬", label: __("Message a colleague"), open: open_dm_view, badge_key: "dm" },
			{ icon: "📤", label: __("Share this conversation"), open: open_share_view, badge_key: "share" },
			{
				icon: "💼",
				label: __("Send request to a department"),
				open: open_department_view,
				badge_key: "department_request",
			},
		];
		rows.forEach((row) => {
			const $row = $(
				'<div class="kashef-chat-collab-row">' +
					'<span class="kashef-chat-collab-row-icon"></span>' +
					'<span class="kashef-chat-collab-row-label"></span>' +
					'<span class="kashef-chat-collab-row-badge" style="display:none;"></span>' +
					'<span class="kashef-chat-collab-row-arrow">›</span>' +
				"</div>"
			).attr("data-badge-key", row.badge_key);
			$row.find(".kashef-chat-collab-row-icon").text(row.icon);
			$row.find(".kashef-chat-collab-row-label").text(row.label);
			$row.on("click", row.open);
			$collabMenu.append($row);
		});

		refresh_collaborate_menu_badges();
	}

	function refresh_collaborate_menu_badges() {
		if (state.view !== "collaborate") return;
		frappe.call({ method: "kashef_chat.api.collaborate.get_unread_counts_breakdown" }).then((r) => {
			const counts = r.message || {};
			["dm", "share", "department_request"].forEach((key) => {
				const $row = $collabMenu.find('[data-badge-key="' + key + '"]');
				set_badge($row.find(".kashef-chat-collab-row-badge"), counts[key] || 0, 9);
			});
		});
	}

	// -------------------------------------------------- message a colleague

	// Three internal DM screens, all inside the one "dm" show_view -- the
	// header's own back arrow always returns to the Collaborate menu (see
	// SECONDARY_VIEWS), while a small in-view back arrow moves between
	// these three without leaving "dm":
	//   inbox  -- list of existing threads (default landing screen) + a
	//             "new message" button
	//   new    -- the search-for-a-person screen (reached from "new
	//             message"), same Link-control picker as before
	//   thread -- the actual conversation + composer
	let dmUserControl = null;

	function open_dm_view() {
		show_view("dm");
		state.collab.dm_screen = "inbox";
		render_dm_view();
	}

	function render_dm_view() {
		$dmView.empty();
		if (state.collab.dm_screen === "new") {
			render_dm_picker();
		} else if (state.collab.dm_screen === "thread") {
			render_dm_thread_screen();
		} else {
			render_dm_inbox();
		}
	}

	function render_dm_inbox() {
		const $bar = $(
			'<div class="kashef-chat-dm-inbox-bar">' +
				'<div class="kashef-chat-dm-inbox-title"></div>' +
				'<button class="kashef-chat-icon-btn kashef-chat-dm-new-btn" title="' + __("New message") + '">✎+</button>' +
			"</div>"
		);
		$bar.find(".kashef-chat-dm-inbox-title").text(__("Messages"));
		$bar.find(".kashef-chat-dm-new-btn").on("click", () => {
			state.collab.dm_screen = "new";
			render_dm_view();
		});
		$dmView.append($bar);

		const $list = $('<div class="kashef-chat-dm-inbox-list"></div>').appendTo($dmView);
		$list.append('<div class="kashef-chat-history-empty">' + __("Loading…") + "</div>");

		frappe.call({ method: "kashef_chat.api.collaborate.list_dm_threads" }).then((r) => {
			// Bail if the user navigated away while this was in flight.
			if (state.view !== "dm" || state.collab.dm_screen !== "inbox") return;
			render_dm_inbox_list($list, r.message || []);
		});
	}

	function render_dm_inbox_list($list, threads) {
		$list.empty();

		if (!threads.length) {
			$list.append(
				$('<div class="kashef-chat-history-empty"></div>').text(
					__('No messages yet. Tap "New message" to message a colleague.')
				)
			);
			return;
		}

		threads.forEach((t) => $list.append(build_dm_inbox_row(t)));
	}

	function build_dm_inbox_row(thread) {
		const unread = thread.unread_count > 0;
		const full_name = frappe.user.full_name(thread.other_user);

		const $row = $('<div class="kashef-chat-history-row kashef-chat-dm-inbox-row"></div>');
		if (unread) $row.addClass("kashef-chat-dm-inbox-row-unread");

		const $icon = $('<div class="kashef-chat-history-row-icon"></div>').text(frappe.get_abbr(full_name));
		const $main = $('<div class="kashef-chat-history-row-main"></div>');
		const $nameRow = $('<div class="kashef-chat-dm-inbox-name-row"></div>');
		$('<span class="kashef-chat-history-row-title"></span>').text(full_name).appendTo($nameRow);
		if (unread) {
			$('<span class="kashef-chat-dm-unread-dot"></span>').appendTo($nameRow);
		}
		const $preview = $('<div class="kashef-chat-dm-inbox-preview"></div>').text(thread.last_message || "");
		const $time = $('<div class="kashef-chat-history-row-time"></div>').html(
			frappe.datetime.comment_when(thread.last_creation)
		);
		$main.append($nameRow, $preview, $time);
		$row.append($icon, $main);

		$row.on("click", () => {
			state.collab.dm_screen = "thread";
			state.collab.dm_other_user = thread.other_user;
			render_dm_view();
		});

		return $row;
	}

	function render_dm_picker() {
		const $bar = $('<div class="kashef-chat-dm-inbox-bar"></div>');
		const $back = $('<button class="kashef-chat-icon-btn" title="' + __("Back") + '">←</button>');
		$back.on("click", () => {
			state.collab.dm_screen = "inbox";
			render_dm_view();
		});
		$bar.append($back, $('<div class="kashef-chat-dm-inbox-title"></div>').text(__("New message")));
		$dmView.append($bar);

		const $picker = $('<div class="kashef-chat-collab-picker"></div>').appendTo($dmView);
		dmUserControl = frappe.ui.form.make_control({
			parent: $picker,
			df: {
				fieldtype: "Link",
				options: "User",
				fieldname: "colleague",
				label: __("To"),
				placeholder: __("Search a colleague…"),
				filters: { user_type: "System User", name: ["!=", frappe.session.user] },
				onchange: function () {
					const user = this.get_value();
					if (user) {
						state.collab.dm_screen = "thread";
						state.collab.dm_other_user = user;
						render_dm_view();
					}
				},
			},
			render_input: true,
		});
	}

	function render_dm_thread_screen() {
		const $bar = $('<div class="kashef-chat-dm-inbox-bar"></div>');
		const $back = $('<button class="kashef-chat-icon-btn" title="' + __("Back to messages") + '">←</button>');
		$back.on("click", () => {
			state.collab.dm_screen = "inbox";
			render_dm_view();
		});
		$bar.append(
			$back,
			$('<div class="kashef-chat-dm-inbox-title"></div>').text(frappe.user.full_name(state.collab.dm_other_user))
		);
		$dmView.append($bar);

		$('<div class="kashef-chat-dm-thread"></div>').appendTo($dmView);
		const $composer = $(
			'<div class="kashef-chat-dm-composer">' +
				'<textarea class="kashef-chat-dm-input" rows="1" placeholder="' + __("Type a message…") + '" dir="auto"></textarea>' +
				'<button class="kashef-chat-dm-send" title="' + __("Send") + '">➤</button>' +
			"</div>"
		).appendTo($dmView);

		$composer.find(".kashef-chat-dm-send").on("click", send_current_dm);
		$composer.find(".kashef-chat-dm-input").on("keydown", (e) => {
			if (e.key === "Enter" && !e.shiftKey) {
				e.preventDefault();
				send_current_dm();
			}
		});

		load_dm_thread(state.collab.dm_other_user);
	}

	function load_dm_thread(other_user) {
		state.collab.dm_other_user = other_user;
		const $threadEl = $dmView.find(".kashef-chat-dm-thread");
		// The thread screen may no longer be the one on screen by the time
		// this resolves (e.g. a realtime push for a thread the user has
		// since navigated away from) -- nothing to render into.
		if (!$threadEl.length) return;

		$threadEl.empty().append('<div class="kashef-chat-history-empty">' + __("Loading…") + "</div>");

		frappe
			.call({ method: "kashef_chat.api.collaborate.get_thread", args: { other_user } })
			.then((r) => {
				render_dm_messages(r.message || []);
				refresh_unread_badge();
			});
	}

	function render_dm_messages(messages) {
		const $threadEl = $dmView.find(".kashef-chat-dm-thread");
		$threadEl.empty();

		if (!messages.length) {
			$threadEl.append(
				$('<div class="kashef-chat-history-empty"></div>').text(__("No messages yet. Say hello!"))
			);
			return;
		}

		messages.forEach((m) => $threadEl.append(build_dm_bubble(m)));
		$threadEl.scrollTop($threadEl[0].scrollHeight);
	}

	function build_dm_bubble(m) {
		const mine = m.sender === frappe.session.user;
		const $bubble = $('<div class="kashef-chat-msg"></div>')
			.addClass(mine ? "kashef-chat-msg-user" : "kashef-chat-msg-assistant")
			.attr("dir", detect_dir(m.content || ""));

		if (m.content) {
			$('<div class="kashef-chat-msg-content"></div>').text(m.content).appendTo($bubble);
		}

		if (m.reference_note) {
			const $card = $(
				'<button class="kashef-chat-shared-convo-card">' +
					'<span class="kashef-chat-shared-convo-icon">💬</span>' +
					'<span class="kashef-chat-shared-convo-label"></span>' +
				"</button>"
			);
			$card.find(".kashef-chat-shared-convo-label").text(__("View shared conversation"));
			$card.on("click", () => open_shared_conversation(m.name));
			$bubble.append($card);
		}

		return $bubble;
	}

	function send_current_dm() {
		const other_user = state.collab.dm_other_user;
		if (!other_user) return;

		const $input = $dmView.find(".kashef-chat-dm-input");
		const text = ($input.val() || "").trim();
		if (!text) return;

		$input.val("");
		frappe
			.call({
				method: "kashef_chat.api.collaborate.send_direct_message",
				args: { recipient: other_user, content: text },
			})
			.then(() => load_dm_thread(other_user))
			.catch((e) => {
				frappe.show_alert({
					message: e && e.message ? e.message : __("Could not send message."),
					indicator: "red",
				});
			});
	}

	function open_shared_conversation(message_name) {
		state.collab.shared_view_message = message_name;
		show_view("shared-conversation");
		$sharedView.empty().append('<div class="kashef-chat-history-empty">' + __("Loading…") + "</div>");

		frappe
			.call({ method: "kashef_chat.api.collaborate.get_shared_conversation", args: { message_name } })
			.then((r) => {
				$sharedView.empty();
				const messages = (r.message && r.message.messages) || [];
				if (!messages.length) {
					$sharedView.append(
						$('<div class="kashef-chat-history-empty"></div>').text(
							__("This conversation has no messages.")
						)
					);
					return;
				}
				// No `index` passed -- read-only, no edit/regenerate/copy
				// action rows, and rendered into $sharedView rather than the
				// live $thread so it can never collide with the real session.
				messages.forEach((m) => render_message(m.r, m.t, m.at, undefined, $sharedView));
			})
			.catch((e) => {
				$sharedView.append(
					$('<div class="kashef-chat-error"></div>').text(
						e && e.message ? e.message : __("Could not load this conversation.")
					)
				);
			});
	}

	// -------------------------------------------------- share conversation

	let shareUserControl = null;
	let shareDeptControl = null;
	let shareRecipientType = "User";

	function open_share_view() {
		show_view("share");
		render_share_view();
	}

	function render_share_view() {
		$shareView.empty();

		if (!state.current_session || !state.has_messages) {
			$shareView.append(
				$('<div class="kashef-chat-history-empty"></div>').text(
					__("Start a conversation first, then you can share it from here.")
				)
			);
			return;
		}

		try {
			shareRecipientType = "User";
			const $toggle = $(
				'<div class="kashef-chat-share-type-toggle">' +
					'<button type="button" class="kashef-chat-share-type-btn kashef-chat-share-type-user kashef-chat-active">' +
						__("Colleague") +
					"</button>" +
					'<button type="button" class="kashef-chat-share-type-btn kashef-chat-share-type-dept">' +
						__("Department") +
					"</button>" +
				"</div>"
			).appendTo($shareView);

			const $userWrap = $('<div class="kashef-chat-collab-picker"></div>').appendTo($shareView);
			const $deptWrap = $('<div class="kashef-chat-collab-picker" style="display:none;"></div>').appendTo(
				$shareView
			);

			shareUserControl = frappe.ui.form.make_control({
				parent: $userWrap,
				df: {
					fieldtype: "Link",
					options: "User",
					fieldname: "share_user",
					label: __("Colleague"),
					placeholder: __("Search a colleague…"),
					filters: { user_type: "System User", name: ["!=", frappe.session.user] },
				},
				render_input: true,
			});
			shareUserControl.refresh();

			shareDeptControl = frappe.ui.form.make_control({
				parent: $deptWrap,
				df: {
					fieldtype: "Link",
					options: "Department",
					fieldname: "share_department",
					label: __("Department"),
					placeholder: __("Search a department…"),
				},
				render_input: true,
			});
			shareDeptControl.refresh();

			const $note = $(
				'<textarea class="kashef-chat-share-note" rows="2" placeholder="' + __("Optional note…") + '" dir="auto"></textarea>'
			).appendTo($shareView);
			const $submitBtn = $('<button class="kashef-chat-collab-submit"></button>')
				.text(__("Share"))
				.appendTo($shareView);
			const $status = $('<div class="kashef-chat-collab-status"></div>').appendTo($shareView);

			$toggle.find(".kashef-chat-share-type-user").on("click", () => {
				shareRecipientType = "User";
				$toggle.find(".kashef-chat-share-type-btn").removeClass("kashef-chat-active");
				$toggle.find(".kashef-chat-share-type-user").addClass("kashef-chat-active");
				$userWrap.show();
				$deptWrap.hide();
			});
			$toggle.find(".kashef-chat-share-type-dept").on("click", () => {
				shareRecipientType = "Department";
				$toggle.find(".kashef-chat-share-type-btn").removeClass("kashef-chat-active");
				$toggle.find(".kashef-chat-share-type-dept").addClass("kashef-chat-active");
				$userWrap.hide();
				$deptWrap.show();
			});

			$submitBtn.on("click", () => {
				let recipient;
				try {
					recipient = shareRecipientType === "User" ? shareUserControl.get_value() : shareDeptControl.get_value();
				} catch (err) {
					console.error("kashef_chat: share recipient field read failed", err);
					$status.addClass("kashef-chat-collab-status-error").text(__("Something went wrong reading this form. Check the browser console."));
					return;
				}

				if (!recipient) {
					$status.addClass("kashef-chat-collab-status-error").text(__("Please choose a recipient."));
					return;
				}
				$submitBtn.prop("disabled", true);
				frappe
					.call({
						method: "kashef_chat.api.collaborate.share_conversation",
						args: {
							session_name: state.current_session,
							recipient_type: shareRecipientType,
							recipient,
							note: $note.val(),
						},
					})
					.then(() => {
						$status.removeClass("kashef-chat-collab-status-error").text(__("Conversation shared."));
						setTimeout(() => show_view("collaborate"), 900);
					})
					.catch((e) => {
						$submitBtn.prop("disabled", false);
						console.error("kashef_chat: share_conversation failed", e);
						$status
							.addClass("kashef-chat-collab-status-error")
							.text(e && e.message ? e.message : __("Could not share this conversation."));
					});
			});
		} catch (err) {
			// Same class of failure fixed for "Send request to a department"
			// last time: frappe.ui.form.make_control for the Department
			// field (a tree doctype, with its own extra Link-control code
			// paths) throwing here would otherwise abort silently before
			// the Share button ever exists -- exactly what "not working"
			// looks like with zero visible error. Log + show something
			// concrete instead of a dead screen.
			console.error("kashef_chat: could not build the share form", err);
			$shareView.append(
				$('<div class="kashef-chat-error"></div>').text(
					__("Could not load this form. Check the browser console for details and let us know.")
				)
			);
		}
	}

	// --------------------------------------------- department request

	// Same list-then-compose pattern as "Message a colleague": opening
	// "Send request to a department" first shows requests relevant to this
	// user (raised by them, or addressed to a department they belong to),
	// each with a hyperlink to that record's real Desk form (opened in a
	// new tab) since there's no custom in-widget detail view for it -- a
	// "+" button leads to the original compose form instead of it being
	// the default landing screen.
	let deptRequestControl = null;

	function open_department_view() {
		show_view("department-request");
		state.collab.dept_screen = "list";
		render_department_view();
		// No per-request detail screen exists to "read" one from -- opening
		// this screen is the closest equivalent, so it clears department
		// requests' contribution to the unread badge the same way opening a
		// specific DM thread clears that thread's contribution.
		frappe.call({ method: "kashef_chat.api.collaborate.mark_department_notifications_read" }).then(() => {
			refresh_unread_badge();
		});
	}

	function render_department_view() {
		$deptView.empty();
		if (state.collab.dept_screen === "new") {
			render_department_form();
		} else {
			render_department_list();
		}
	}

	function department_request_form_link(name) {
		return "/app/kashef-chat-department-request/" + encodeURIComponent(name);
	}

	function render_department_list() {
		const $bar = $(
			'<div class="kashef-chat-dm-inbox-bar">' +
				'<div class="kashef-chat-dm-inbox-title"></div>' +
				'<button class="kashef-chat-icon-btn kashef-chat-dm-new-btn" title="' + __("New request") + '">✎+</button>' +
			"</div>"
		);
		$bar.find(".kashef-chat-dm-inbox-title").text(__("Department requests"));
		$bar.find(".kashef-chat-dm-new-btn").on("click", () => {
			state.collab.dept_screen = "new";
			render_department_view();
		});
		$deptView.append($bar);

		const $list = $('<div class="kashef-chat-dm-inbox-list"></div>').appendTo($deptView);
		$list.append('<div class="kashef-chat-history-empty">' + __("Loading…") + "</div>");

		frappe
			.call({ method: "kashef_chat.api.collaborate.list_my_department_requests" })
			.then((r) => {
				if (state.view !== "department-request" || state.collab.dept_screen !== "list") return;
				render_department_request_rows($list, r.message || []);
			})
			.catch((e) => {
				console.error("kashef_chat: list_my_department_requests failed", e);
				$list.empty().append(
					$('<div class="kashef-chat-error"></div>').text(
						e && e.message ? e.message : __("Could not load department requests.")
					)
				);
			});
	}

	function render_department_request_rows($list, requests) {
		$list.empty();

		if (!requests.length) {
			$list.append(
				$('<div class="kashef-chat-history-empty"></div>').text(
					__('No department requests yet. Tap "New request" to send one.')
				)
			);
			return;
		}

		requests.forEach((req) => $list.append(build_department_request_row(req)));
	}

	function build_department_request_row(req) {
		const $row = $('<div class="kashef-chat-history-row kashef-chat-dept-request-row"></div>');

		const $icon = $('<div class="kashef-chat-history-row-icon"></div>').text("💼");
		const $main = $('<div class="kashef-chat-history-row-main"></div>');
		const $titleRow = $('<div class="kashef-chat-dm-inbox-name-row"></div>');
		$('<span class="kashef-chat-history-row-title"></span>').text(req.subject || "").appendTo($titleRow);
		$('<span class="kashef-chat-dept-request-status"></span>')
			.addClass("kashef-chat-dept-request-status-" + (req.status || "Open").toLowerCase().replace(/\s+/g, "-"))
			.text(__(req.status || "Open"))
			.appendTo($titleRow);
		const $meta = $('<div class="kashef-chat-dm-inbox-preview"></div>').text(
			__("From {0} · {1}", [frappe.user.full_name(req.raised_by), req.department])
		);
		const $time = $('<div class="kashef-chat-history-row-time"></div>').html(
			frappe.datetime.comment_when(req.creation)
		);
		$main.append($titleRow, $meta, $time);

		// A real <a> (not a JS window.open call) so browser new-tab/
		// middle-click/right-click behavior all work normally.
		const $open = $(
			'<a class="kashef-chat-dept-request-open" target="_blank" rel="noopener" title="' +
				__("Open") +
				'">↗</a>'
		).attr("href", department_request_form_link(req.name));

		$row.append($icon, $main, $open);
		return $row;
	}

	function render_department_form() {
		const $bar = $('<div class="kashef-chat-dm-inbox-bar"></div>');
		const $back = $('<button class="kashef-chat-icon-btn" title="' + __("Back") + '">←</button>');
		$back.on("click", () => {
			state.collab.dept_screen = "list";
			render_department_view();
		});
		$bar.append($back, $('<div class="kashef-chat-dm-inbox-title"></div>').text(__("New request")));
		$deptView.append($bar);

		let $status;
		try {
			const $deptWrap = $('<div class="kashef-chat-collab-picker"></div>').appendTo($deptView);
			deptRequestControl = frappe.ui.form.make_control({
				parent: $deptWrap,
				df: {
					fieldtype: "Link",
					options: "Department",
					fieldname: "department",
					label: __("Department"),
					placeholder: __("Search a department…"),
				},
				render_input: true,
			});
			deptRequestControl.refresh();

			const $subject = $(
				'<input type="text" class="kashef-chat-dept-subject" placeholder="' + __("Subject") + '" dir="auto">'
			).appendTo($deptView);
			const $message = $(
				'<textarea class="kashef-chat-dept-message" rows="4" placeholder="' +
					__("Describe your request…") +
					'" dir="auto"></textarea>'
			).appendTo($deptView);
			const $submitBtn = $('<button class="kashef-chat-collab-submit"></button>')
				.text(__("Send request"))
				.appendTo($deptView);
			$status = $('<div class="kashef-chat-collab-status"></div>').appendTo($deptView);

			$submitBtn.on("click", () => {
				let department, subject, message;
				try {
					department = deptRequestControl.get_value();
					subject = ($subject.val() || "").trim();
					message = ($message.val() || "").trim();
				} catch (err) {
					// Surface it instead of the click silently doing nothing --
					// see the render-time try/catch below for why this exists.
					console.error("kashef_chat: department request field read failed", err);
					$status.addClass("kashef-chat-collab-status-error").text(__("Something went wrong reading this form. Check the browser console."));
					return;
				}

				if (!department || !subject || !message) {
					$status.removeClass().addClass("kashef-chat-collab-status kashef-chat-collab-status-error").text(__("Please fill in all fields."));
					return;
				}
				$submitBtn.prop("disabled", true);
				frappe
					.call({
						method: "kashef_chat.api.collaborate.send_department_request",
						args: { department, subject, message },
					})
					.then(() => {
						$status.removeClass().addClass("kashef-chat-collab-status").text(__("Request sent."));
						state.collab.dept_screen = "list";
						setTimeout(() => render_department_view(), 900);
					})
					.catch((e) => {
						$submitBtn.prop("disabled", false);
						console.error("kashef_chat: send_department_request failed", e);
						$status
							.removeClass()
							.addClass("kashef-chat-collab-status kashef-chat-collab-status-error")
							.text(e && e.message ? e.message : __("Could not send this request."));
					});
			});
		} catch (err) {
			// frappe.ui.form.make_control (Department is a tree doctype, which
			// has its own extra Link-control behavior) failing here would
			// otherwise abort silently before the Send button ever exists --
			// this is exactly what "clicking Send does nothing" looks like
			// if the button itself was never created. Log + show something
			// concrete instead of a dead screen.
			console.error("kashef_chat: could not build the department request form", err);
			$deptView.append(
				$('<div class="kashef-chat-error"></div>').text(
					__("Could not load this form. Check the browser console for details and let us know.")
				)
			);
		}
	}

	// --------------------------------------------------------------------- voice

	// Ported from the mobile app's toggleRecord()/_buildRecordingReview()/
	// transcribeAndSend() (lib/ai_assistant_page.dart -- see
	// INTEGRATION_NOTES.md for the exact source this was verified against).
	// Same three-phase flow: recording -> reviewing -> transcribing, with
	// auto-send on a successful transcript and no separate "edit the
	// transcript" step (the audio review step already covers that). Ported
	// via MediaRecorder (webm/opus) instead of mobile's native m4a/AAC
	// recorder, and the transcription call lives server-side (api/voice.py)
	// rather than being made directly from the client.

	function toggle_recording() {
		if (state.sending || state.voice.reviewing || state.voice.transcribing) return;
		if (state.voice.recording) stop_recording();
		else start_recording();
	}

	async function start_recording() {
		if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
			frappe.show_alert({ message: __("Voice input is not supported in this browser."), indicator: "red" });
			return;
		}

		let stream;
		try {
			stream = await navigator.mediaDevices.getUserMedia({ audio: true });
		} catch (e) {
			frappe.show_alert({ message: __("Microphone permission denied."), indicator: "red" });
			return;
		}

		const mimeType = pick_supported_mime_type();
		let recorder;
		try {
			recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
		} catch (e) {
			stream.getTracks().forEach((t) => t.stop());
			frappe.show_alert({
				message: __("Could not start recording: {0}", [(e && e.message) || e]),
				indicator: "red",
			});
			return;
		}

		state.voice.stream = stream;
		state.voice.recorder = recorder;
		state.voice.chunks = [];
		state.voice.recording = true;
		state.voice.seconds = 0;

		recorder.addEventListener("dataavailable", (e) => {
			if (e.data && e.data.size > 0) state.voice.chunks.push(e.data);
		});
		recorder.addEventListener("stop", () => {
			state.voice.blob = new Blob(state.voice.chunks, { type: recorder.mimeType || mimeType || "audio/webm" });
			state.voice.stream?.getTracks().forEach((t) => t.stop());
			state.voice.stream = null;
			enter_review_state();
		});

		recorder.start();
		update_mic_button();
		render_voice_panel_recording();

		state.voice.timer = setInterval(() => {
			state.voice.seconds++;
			update_voice_time_display();
		}, 1000);
	}

	function pick_supported_mime_type() {
		const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];
		if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return "";
		return candidates.find((c) => MediaRecorder.isTypeSupported(c)) || "";
	}

	function stop_recording() {
		if (!state.voice.recording) return;
		clearInterval(state.voice.timer);
		state.voice.timer = null;
		state.voice.recording = false;
		update_mic_button();
		try {
			state.voice.recorder.stop();
		} catch (e) {
			// already stopped
		}
	}

	function enter_review_state() {
		state.voice.reviewing = true;
		state.voice.audio_url = URL.createObjectURL(state.voice.blob);
		state.voice.preview_audio = null;
		state.voice.preview_playing = false;
		update_mic_button();
		update_send_button();
		render_voice_panel_review();
	}

	function format_mmss(totalSeconds) {
		const m = Math.floor(totalSeconds / 60);
		const s = totalSeconds % 60;
		return m + ":" + String(s).padStart(2, "0");
	}

	function show_voice_panel() {
		$textarea.hide();
		$voicePanel.show();
	}

	function hide_voice_panel() {
		$voicePanel
			.hide()
			.empty()
			.attr("class", "kashef-chat-voice-panel");
		$textarea.show();
	}

	function render_voice_panel_recording() {
		$voicePanel.attr("class", "kashef-chat-voice-panel kashef-chat-voice-recording").html(
			'<span class="kashef-chat-voice-dot"></span>' +
				'<span class="kashef-chat-voice-time">0:00</span>' +
				'<span class="kashef-chat-voice-hint">' +
				__("Listening — will send automatically…") +
				"</span>"
		);
		show_voice_panel();
	}

	function update_voice_time_display() {
		$voicePanel.find(".kashef-chat-voice-time").text(format_mmss(state.voice.seconds));
	}

	function render_voice_panel_review() {
		$voicePanel.attr("class", "kashef-chat-voice-panel kashef-chat-voice-review").html(
			'<button class="kashef-chat-voice-discard" title="' + __("Discard") + '">🗑</button>' +
				'<span class="kashef-chat-voice-dot"></span>' +
				'<span class="kashef-chat-voice-time">' +
				format_mmss(state.voice.seconds) +
				"</span>" +
				'<button class="kashef-chat-voice-preview-btn" title="' + __("Play") + '">▶</button>'
		);
		$voicePanel.find(".kashef-chat-voice-discard").on("click", discard_recording);
		$voicePanel.find(".kashef-chat-voice-preview-btn").on("click", toggle_preview_playback);
		show_voice_panel();
	}

	function render_voice_panel_transcribing() {
		$voicePanel.attr("class", "kashef-chat-voice-panel kashef-chat-voice-transcribing").html(
			'<span class="kashef-chat-voice-spinner"></span>' +
				'<span class="kashef-chat-voice-hint">' + __("Transcribing…") + "</span>"
		);
		show_voice_panel();
	}

	function update_mic_button() {
		if (state.voice.recording) {
			$micBtn
				.prop("disabled", false)
				.addClass("kashef-chat-mic-recording")
				.text("⏹")
				.attr("title", __("Stop recording"));
		} else if (state.voice.reviewing || state.voice.transcribing) {
			$micBtn.prop("disabled", true).removeClass("kashef-chat-mic-recording").text("🎤").attr("title", __("Voice input"));
		} else {
			$micBtn.prop("disabled", false).removeClass("kashef-chat-mic-recording").text("🎤").attr("title", __("Voice input"));
		}
	}

	function toggle_preview_playback() {
		if (!state.voice.audio_url) return;
		if (state.voice.preview_playing) {
			stop_preview_playback();
			return;
		}
		const audio = new Audio(state.voice.audio_url);
		state.voice.preview_audio = audio;
		audio.onended = () => {
			state.voice.preview_playing = false;
			update_preview_button();
		};
		audio.onerror = () => {
			state.voice.preview_playing = false;
			update_preview_button();
		};
		audio.play();
		state.voice.preview_playing = true;
		update_preview_button();
	}

	function stop_preview_playback() {
		if (state.voice.preview_audio) {
			state.voice.preview_audio.pause();
			state.voice.preview_audio = null;
		}
		state.voice.preview_playing = false;
		update_preview_button();
	}

	function update_preview_button() {
		$voicePanel.find(".kashef-chat-voice-preview-btn").text(state.voice.preview_playing ? "⏸" : "▶");
	}

	function discard_recording() {
		reset_voice_state();
		hide_voice_panel();
		update_mic_button();
		update_send_button();
	}

	function reset_voice_state() {
		clearInterval(state.voice.timer);
		if (state.voice.recording) {
			try {
				state.voice.recorder.stop();
			} catch (e) {
				// already stopped
			}
		}
		state.voice.stream?.getTracks().forEach((t) => t.stop());
		stop_preview_playback();
		if (state.voice.audio_url) URL.revokeObjectURL(state.voice.audio_url);

		state.voice.recorder = null;
		state.voice.stream = null;
		state.voice.chunks = [];
		state.voice.recording = false;
		state.voice.reviewing = false;
		state.voice.transcribing = false;
		state.voice.seconds = 0;
		state.voice.timer = null;
		state.voice.blob = null;
		state.voice.audio_url = null;
	}

	// Used when leaving the conversation the recording belongs to (closing
	// the panel, starting a new chat, opening a different session) --
	// distinct from discard_recording() only in that it also resets the UI
	// unconditionally even if nothing was ever recording (safe/idempotent to
	// call from anywhere).
	function cancel_voice_flow() {
		reset_voice_state();
		hide_voice_panel();
		update_mic_button();
		update_send_button();
	}

	function confirm_send_recording() {
		if (!state.voice.blob || !state.voice.reviewing) return;
		stop_preview_playback();

		const blob = state.voice.blob;
		if (state.voice.audio_url) URL.revokeObjectURL(state.voice.audio_url);
		state.voice.audio_url = null;
		state.voice.reviewing = false;
		state.voice.transcribing = true;
		update_mic_button();
		update_send_button();
		render_voice_panel_transcribing();

		const formData = new FormData();
		formData.append("file", blob, "recording.webm");

		$.ajax({
			url: "/api/method/kashef_chat.api.voice.transcribe_audio",
			type: "POST",
			data: formData,
			processData: false,
			contentType: false,
			headers: { "X-Frappe-CSRF-Token": frappe.csrf_token },
		})
			.then((res) => {
				const text = (res.message && res.message.text) || "";
				reset_voice_state();
				hide_voice_panel();
				update_mic_button();
				update_send_button();
				if (text) {
					$textarea.val(text).attr("dir", detect_dir(text));
					send_current_message();
				}
			})
			.catch((jqXHR) => {
				reset_voice_state();
				hide_voice_panel();
				update_mic_button();
				update_send_button();
				frappe.show_alert({
					message: extract_ajax_error_message(jqXHR, __("Could not transcribe this recording. Please try again.")),
					indicator: "red",
				});
			});
	}

	function extract_ajax_error_message(jqXHR, fallback) {
		try {
			const raw = jqXHR.responseJSON && jqXHR.responseJSON._server_messages;
			if (raw) {
				const messages = JSON.parse(raw);
				if (messages.length) {
					const first = JSON.parse(messages[0]);
					if (first.message) return first.message;
				}
			}
		} catch (e) {
			// fall through to fallback
		}
		return fallback;
	}

	// ---------------------------------------------------------------- rendering

	function detect_dir(text) {
		for (const ch of text) {
			if (ch.charCodeAt(0) <= 0x20) continue;
			const code = ch.codePointAt(0);
			return code >= RTL_RANGE[0] && code <= RTL_RANGE[1] ? "rtl" : "ltr";
		}
		return "ltr";
	}

	function render_tool_pills(tool_calls, index) {
		if (!tool_calls || !tool_calls.length) return;
		// Tagged with the SAME index as the assistant reply that follows, so
		// truncate_thread_from() removes a regenerated/edited-away reply's own
		// tool-pills along with it even though they sit before it in the DOM.
		const $group = $('<div class="kashef-chat-tool-pills"></div>');
		if (typeof index === "number") $group.attr("data-msg-index", index);

		tool_calls.forEach((call) => {
			const doctype = call.input && (call.input.doctype || call.input.doctype_name);
			const label = doctype ? __("Ran {0} on {1}", [call.name, doctype]) : __("Ran {0}", [call.name]);
			const $pill = $(
				'<div class="kashef-chat-tool-pill">' +
					'<span class="kashef-chat-tool-pill-icon">🔧</span>' +
					'<span class="kashef-chat-tool-pill-text"></span>' +
				"</div>"
			);
			$pill.find(".kashef-chat-tool-pill-text").text(label);
			const $details = $('<pre class="kashef-chat-tool-pill-details" style="display:none;"></pre>').text(
				"Input: " + JSON.stringify(call.input, null, 2) + "\n\nOutput: " + (call.output || "")
			);
			$pill.on("click", () => $details.toggle());
			$group.append($pill).append($details);
		});
		$thread.append($group);
	}

	// $target defaults to the live AI chat thread; the read-only shared-
	// conversation viewer (open_shared_conversation) passes its own
	// container instead, so a shared conversation's messages never mix into
	// -- or, since no `index` is passed there, never sprout edit/regenerate
	// controls against -- the viewer's own live thread/session.
	function render_message(role, text, attachments, index, $target) {
		$target = $target || $thread;
		const side = role === "user" ? "kashef-chat-msg-user" : "kashef-chat-msg-assistant";
		const $msg = $('<div class="kashef-chat-msg ' + side + '"></div>').attr("dir", detect_dir(text || ""));
		if (typeof index === "number") $msg.attr("data-msg-index", index);

		const $content = $('<div class="kashef-chat-msg-content"></div>');
		render_rich_content($content, text || "");
		$msg.append($content);

		if (attachments && attachments.length) {
			const $chips = $('<div class="kashef-chat-msg-attachments"></div>');
			attachments.forEach((a) => {
				const $chip = $('<span class="kashef-chat-msg-attachment-chip"></span>').text("📎 " + (a.n || ""));
				if (a.u) {
					$chip.attr("title", a.u).on("click", () => window.open(a.u, "_blank"));
				}
				$chips.append($chip);
			});
			$msg.append($chips);
		}

		if (role === "user" && typeof index === "number") {
			$msg.append(build_user_actions(text || "", index));
		} else if (role === "assistant" && typeof index === "number") {
			$msg.append(build_assistant_actions(text || "", index));
		}

		$target.append($msg);
		return $msg;
	}

	// ------------------------------------------------------------ msg actions

	// Action row under a user (sent) message -- same wording, discards the
	// assistant reply that followed it (and anything after) and asks the
	// agent loop to run again; a plain edit_and_resend with the text
	// unchanged already does exactly that, so it's reused as-is rather than
	// duplicating the truncate/re-render/API-call logic.
	function build_user_actions(originalText, index) {
		const $row = $(
			'<div class="kashef-chat-msg-actions">' +
				'<button class="kashef-chat-action-btn kashef-chat-action-regen" title="' + __("Regenerate") + '">↺</button>' +
				'<button class="kashef-chat-action-btn kashef-chat-edit-btn" title="' + __("Edit and resend") + '">✎</button>' +
				'<button class="kashef-chat-action-btn kashef-chat-action-copy" title="' + __("Copy") + '">📋</button>' +
			"</div>"
		);
		$row.find(".kashef-chat-action-regen").on("click", (e) => {
			e.stopPropagation();
			if (state.sending) return;
			confirm_edit_message(index, originalText);
		});
		$row.find(".kashef-chat-edit-btn").on("click", (e) => {
			e.stopPropagation();
			start_edit_message(index, originalText);
		});
		$row.find(".kashef-chat-action-copy").on("click", () => copy_message_text(originalText));
		return $row;
	}

	function build_assistant_actions(text, index) {
		const $row = $(
			'<div class="kashef-chat-msg-actions">' +
				'<button class="kashef-chat-action-btn kashef-chat-action-copy" title="' + __("Copy") + '">📋</button>' +
				'<button class="kashef-chat-action-btn kashef-chat-action-speak" title="' + __("Read aloud") + '">🔊</button>' +
				'<button class="kashef-chat-action-btn kashef-chat-action-up" title="' + __("Good response") + '">👍</button>' +
				'<button class="kashef-chat-action-btn kashef-chat-action-down" title="' + __("Bad response") + '">👎</button>' +
				'<button class="kashef-chat-action-btn kashef-chat-action-regen" title="' + __("Regenerate") + '">🔁</button>' +
			"</div>"
		);
		$row.find(".kashef-chat-action-copy").on("click", () => copy_message_text(text));
		$row.find(".kashef-chat-action-speak").on("click", (e) => toggle_speak($(e.currentTarget), text));
		$row.find(".kashef-chat-action-up").on("click", () => set_feedback($row, "up"));
		$row.find(".kashef-chat-action-down").on("click", () => set_feedback($row, "down"));
		$row.find(".kashef-chat-action-regen").on("click", () => do_regenerate(index));
		return $row;
	}

	function copy_message_text(text) {
		// Raw text, tags/markdown included, no cleanup -- matches the mobile
		// app's own Clipboard.setData(ClipboardData(text: message.text)).
		if (navigator.clipboard && navigator.clipboard.writeText) {
			navigator.clipboard.writeText(text).catch(() => fallback_copy(text));
		} else {
			fallback_copy(text);
		}
	}

	function fallback_copy(text) {
		const $tmp = $("<textarea readonly></textarea>")
			.val(text)
			.css({ position: "fixed", top: "-9999px" })
			.appendTo("body");
		$tmp.trigger("select");
		try {
			document.execCommand("copy");
		} catch (e) {
			// nothing more we can do without Clipboard API support
		}
		$tmp.remove();
	}

	// Only one message can be "speaking" at a time -- starting a new one always
	// stops whichever was playing, and tapping the same button again just
	// stops it, matching the mobile app's _toggleSpeak/_speakingIndex pattern.
	//
	// This used to be built on the browser's Web Speech API
	// (speechSynthesis/SpeechSynthesisUtterance). That was abandoned after
	// two debugging passes confirmed it's fundamentally unreliable for
	// mixed-script text: a single utterance only speaks in the one `lang`
	// it's given, and even splitting into per-script utterances hit a
	// separate, documented Chrome bug where rapid back-to-back speak() calls
	// silently drop all but a few of them. Server-side TTS (OpenAI's
	// /v1/audio/speech, see api/voice.py) handles mixed Arabic/English text
	// correctly in a single call -- verified directly: a 149-character mixed
	// Arabic/English message produced 16.15s of audio vs. 2.75s for just the
	// two Latin words the old bug used to produce, proving the full message
	// is actually being synthesized, not silently truncated.
	let $speaking_btn = null;
	let active_audio = null;
	let active_tts_xhr = null;

	function toggle_speak($btn, text) {
		if ($speaking_btn && $speaking_btn.is($btn)) {
			stop_speaking();
			return;
		}

		stop_speaking();
		$speaking_btn = $btn;
		$btn.addClass("kashef-chat-action-loading").text("⏳").attr("title", __("Loading…"));

		const xhr = frappe.call({
			method: "kashef_chat.api.voice.text_to_speech",
			args: { text },
		});
		active_tts_xhr = xhr;

		xhr
			.then((r) => {
				active_tts_xhr = null;
				// Stop was pressed, or a different message started loading,
				// while this request was in flight -- don't start playing
				// into a button that's no longer the active one.
				if (!$speaking_btn || !$speaking_btn.is($btn)) return;

				const audio = new Audio("data:" + r.message.mime + ";base64," + r.message.audio_base64);
				active_audio = audio;
				audio.onended = stop_speaking;
				audio.onerror = stop_speaking;
				$btn.removeClass("kashef-chat-action-loading")
					.addClass("kashef-chat-action-speaking")
					.text("⏹")
					.attr("title", __("Stop"));
				audio.play();
			})
			.catch((e) => {
				active_tts_xhr = null;
				const wasThisBtn = $speaking_btn && $speaking_btn.is($btn);
				stop_speaking();
				if (wasThisBtn) {
					frappe.show_alert({
						message: e && e.message ? e.message : __("Could not generate speech for this message."),
						indicator: "red",
					});
				}
			});
	}

	function stop_speaking() {
		active_tts_xhr?.abort();
		active_tts_xhr = null;
		if (active_audio) {
			active_audio.pause();
			active_audio.src = "";
			active_audio = null;
		}
		if ($speaking_btn) {
			$speaking_btn
				.removeClass("kashef-chat-action-loading kashef-chat-action-speaking")
				.text("🔊")
				.attr("title", __("Read aloud"));
			$speaking_btn = null;
		}
	}

	// Local UI-only, never sent to the server -- matches the mobile app's own
	// session-only message.feedback field (documented there as never persisted).
	function set_feedback($row, value) {
		const isSame = $row.attr("data-feedback") === value;
		$row.find(".kashef-chat-action-up, .kashef-chat-action-down").removeClass("kashef-chat-action-active");
		if (isSame) {
			$row.removeAttr("data-feedback");
		} else {
			$row.attr("data-feedback", value);
			$row.find(value === "up" ? ".kashef-chat-action-up" : ".kashef-chat-action-down").addClass(
				"kashef-chat-action-active"
			);
		}
	}

	const MAX_CHART_STRIP_PASSES = 5;

	function render_rich_content($container, text) {
		let working = text;
		const chart = extract_chart(working);
		if (chart) {
			working = working.slice(0, chart.start) + working.slice(chart.end);
			// A reply should only ever contain one chart (per the system
			// prompt's own rule against combining multiple visuals). If the
			// model repeats itself and the same or another chart-shaped block
			// appears again -- whether tag-wrapped or bare JSON -- strip it
			// from the visible text too instead of rendering it a second time
			// or leaking its raw JSON. Bounded loop: extract_chart always
			// removes a non-empty range, so this terminates well before the
			// cap in any real reply.
			for (let i = 0; i < MAX_CHART_STRIP_PASSES; i++) {
				const extra = extract_chart(working);
				if (!extra) break;
				working = working.slice(0, extra.start) + working.slice(extra.end);
			}
		}

		const lines = working.split("\n");
		let tableBuf = [];
		let textBuf = [];

		const flushText = () => {
			if (textBuf.length) render_text_segment($container, textBuf.join("\n"));
			textBuf = [];
		};
		const flushTable = () => {
			if (tableBuf.length) render_table($container, tableBuf);
			tableBuf = [];
		};

		lines.forEach((line) => {
			const t = line.trim();
			const isTableLine = t.startsWith("|") && t.indexOf("|", 1) !== -1;
			if (isTableLine) {
				flushText();
				tableBuf.push(t);
			} else {
				flushTable();
				textBuf.push(line);
			}
		});
		flushText();
		flushTable();

		if (chart) render_chart($container, chart.json);
	}

	function render_text_segment($container, text) {
		if (!text.trim()) return;
		const $p = $('<div class="kashef-chat-text"></div>');

		let lastIndex = 0;
		const imgRx = new RegExp(DATA_IMG_RX.source, "gi");
		let m;
		let any = false;
		while ((m = imgRx.exec(text)) !== null) {
			any = true;
			render_text_with_links($p, text.slice(lastIndex, m.index));
			$p.append($("<img>").attr("src", m[0]).addClass("kashef-chat-inline-image"));
			lastIndex = m.index + m[0].length;
		}
		render_text_with_links($p, text.slice(lastIndex));
		if (!any && !$p.text().trim() && !$p.find("a,img").length) return;
		$container.append($p);
	}

	const BOLD_RX = /\*\*([^*]+?)\*\*/g;

	function render_text_with_links($parent, text) {
		if (!text) return;

		// Two independent regexes (open_document tags, **bold** spans) merged
		// into one ordered pass so either can appear anywhere in the text --
		// still built from text nodes / .text(), never raw HTML, so this stays
		// safe against injection regardless of what the LLM or a document name
		// contains.
		const matches = [];
		const docRx = new RegExp(OPEN_DOC_RX.source, "gi");
		const boldRx = new RegExp(BOLD_RX.source, "g");
		let m;
		while ((m = docRx.exec(text)) !== null) {
			matches.push({ index: m.index, length: m[0].length, type: "doc", doctype: m[1], docname: m[2] });
		}
		while ((m = boldRx.exec(text)) !== null) {
			matches.push({ index: m.index, length: m[0].length, type: "bold", text: m[1] });
		}
		matches.sort((a, b) => a.index - b.index);

		let lastIndex = 0;
		matches.forEach((match) => {
			if (match.index < lastIndex) return; // overlapping match, skip
			const before = text.slice(lastIndex, match.index);
			if (before) $parent.append(document.createTextNode(before));

			if (match.type === "doc") {
				$parent.append(
					$("<a>")
						.addClass("kashef-chat-doc-link")
						.attr("href", "#")
						.text(match.docname)
						.on("click", (e) => {
							e.preventDefault();
							frappe.set_route("Form", match.doctype, match.docname);
						})
				);
			} else {
				$parent.append($("<strong>").text(match.text));
			}
			lastIndex = match.index + match.length;
		});
		const rest = text.slice(lastIndex);
		if (rest) $parent.append(document.createTextNode(rest));
	}

	const SEP_ROW_RX = /^[|\-:\s]+$/;

	function is_numeric_cell(s) {
		const cleaned = (s || "").replace(/[,،%٪\s]/g, "").trim();
		return cleaned !== "" && !isNaN(Number(cleaned));
	}

	function render_table($container, rawLines) {
		const rows = [];
		rawLines.forEach((line) => {
			const inner = line.endsWith("|") ? line.slice(1, -1) : line.slice(1);
			if (SEP_ROW_RX.test(inner.replace(/\|/g, ""))) return;
			rows.push(inner.split("|").map((c) => c.trim()));
		});
		if (!rows.length) return;

		const headers = rows[0];
		const dataRows = rows.slice(1);
		const colCount = headers.length;
		const isNumericCol = new Array(colCount).fill(false);
		for (let col = 0; col < colCount; col++) {
			if (!dataRows.length) break;
			let n = 0;
			dataRows.forEach((row) => {
				if (col < row.length && is_numeric_cell(row[col])) n++;
			});
			isNumericCol[col] = n > dataRows.length * 0.5;
		}

		const $table = $('<table class="kashef-chat-table"></table>');
		const $tr = $("<tr></tr>");
		headers.forEach((h, i) => {
			$tr.append($("<th>").text(h).toggleClass("kashef-chat-col-numeric", isNumericCol[i]));
		});
		$table.append($("<thead></thead>").append($tr));

		const $tbody = $("<tbody></tbody>");
		dataRows.forEach((row) => {
			const $row = $("<tr></tr>");
			for (let i = 0; i < colCount; i++) {
				$row.append($("<td>").text(row[i] || "").toggleClass("kashef-chat-col-numeric", isNumericCol[i]));
			}
			$tbody.append($row);
		});
		$table.append($tbody);

		$container.append($('<div class="kashef-chat-table-wrap"></div>').append($table));
		render_table_toolbar($container, headers, dataRows);
	}

	function render_table_toolbar($container, headers, rows) {
		const $toolbar = $(
			'<div class="kashef-chat-table-toolbar">' +
				'<button class="kashef-chat-toolbar-btn btn-export-pdf">📄 ' + __("PDF") + "</button>" +
				'<button class="kashef-chat-toolbar-btn btn-export-excel">📊 ' + __("Excel") + "</button>" +
				'<button class="kashef-chat-toolbar-btn btn-send-email">✉️ ' + __("Email") + "</button>" +
			"</div>"
		);
		$toolbar.find(".btn-export-pdf").on("click", () => export_table_pdf(headers, rows));
		$toolbar.find(".btn-export-excel").on("click", () => export_table_excel(headers, rows));
		$toolbar.find(".btn-send-email").on("click", () => open_email_dialog(headers, rows));
		$container.append($toolbar);
	}

	function export_table_pdf(headers, rows) {
		// Built server-side (reportlab + DejaVu Sans, with proper Arabic
		// shaping) rather than reusing Frappe core's wkhtmltopdf/Chrome-based
		// PDF path -- neither of those generators is installed on this bench.
		// See api/export.py for why.
		open_url_post(
			"/api/method/kashef_chat.api.export.export_table_pdf",
			{ headers: JSON.stringify(headers), rows: JSON.stringify(rows) },
			true
		);
	}

	function export_table_excel(headers, rows) {
		open_url_post(
			"/api/method/kashef_chat.api.export.export_table_excel",
			{ headers: JSON.stringify(headers), rows: JSON.stringify(rows) },
			true
		);
	}

	function open_email_dialog(headers, rows) {
		const dialog = new frappe.ui.Dialog({
			title: __("Send table by email"),
			fields: [
				{
					fieldtype: "Data",
					fieldname: "recipient",
					label: __("Recipient email (for system send)"),
				},
			],
			primary_action_label: __("Send via system"),
			primary_action: (values) => {
				if (!values.recipient) {
					frappe.show_alert({ message: __("Enter a recipient email address."), indicator: "orange" });
					return;
				}
				frappe
					.call({
						method: "kashef_chat.api.export.send_table_email",
						args: {
							recipient: values.recipient,
							subject: __("Table export from Kashef"),
							headers: JSON.stringify(headers),
							rows: JSON.stringify(rows),
						},
					})
					.then(() => {
						frappe.show_alert({ message: __("Email sent."), indicator: "green" });
						dialog.hide();
					})
					.catch((e) => {
						frappe.show_alert({
							message: e && e.message ? e.message : __("Could not send email."),
							indicator: "red",
						});
					});
			},
			// mailto: cannot carry a file attachment -- a browser security
			// restriction, the same one the mobile app's own web build hit and
			// documented. Workaround (same as mobile): download the PDF and open
			// a mailto: compose so the user attaches it themselves.
			secondary_action_label: __("Open in email app"),
			secondary_action: () => {
				export_table_pdf(headers, rows);
				const subject = encodeURIComponent(__("Table export from Kashef"));
				const body = encodeURIComponent(
					__("The exported table has been downloaded as a PDF -- please attach it to this email before sending.")
				);
				window.open(`mailto:?subject=${subject}&body=${body}`, "_blank");
				dialog.hide();
			},
		});
		dialog.show();
	}

	function extract_chart(text) {
		const tagMatch = CHART_TAG_RX.exec(text);
		if (tagMatch) {
			try {
				return { start: tagMatch.index, end: tagMatch.index + tagMatch[0].length, json: JSON.parse(tagMatch[1]) };
			} catch (e) {
				// fall through to bare-JSON scan
			}
		}

		const firstBrace = text.indexOf("{");
		if (firstBrace === -1) return null;
		// String-literal-aware brace matching: a "{" or "}" inside a quoted JSON
		// string value (e.g. a label containing a literal brace) must NOT count
		// toward depth, or the scan can close on the wrong "}" and leave a
		// truncated fragment of trailing text in the display. Track in/out of a
		// string and skip escaped characters (\", \\, etc.) accordingly.
		let depth = 0;
		let endIdx = null;
		let inString = false;
		let escaped = false;
		for (let i = firstBrace; i < text.length; i++) {
			const ch = text[i];
			if (inString) {
				if (escaped) {
					escaped = false;
				} else if (ch === "\\") {
					escaped = true;
				} else if (ch === '"') {
					inString = false;
				}
				continue;
			}
			if (ch === '"') {
				inString = true;
			} else if (ch === "{") {
				depth++;
			} else if (ch === "}") {
				depth--;
				if (depth === 0) { endIdx = i + 1; break; }
			}
		}
		if (endIdx === null) return null;

		const candidate = text.slice(firstBrace, endIdx);
		try {
			const obj = JSON.parse(candidate);
			if (["bar", "line", "pie"].includes(obj.type) && obj.labels && obj.datasets) {
				return { start: firstBrace, end: endIdx, json: obj };
			}
		} catch (e) {
			// not a chart, leave text as-is
		}
		return null;
	}

	function render_chart($container, data) {
		const $wrap = $('<div class="kashef-chat-chart"></div>').appendTo($container);
		const type = (data.type || "bar").toLowerCase();
		const labels = (data.labels || []).map(String);
		const datasets = (data.datasets || []).map((d) => ({
			name: d.label || "",
			values: d.data || [],
		}));

		let colors;
		if (type === "pie") {
			// A pie chart is one slice per label, but the wire format only
			// carries a single "color" per dataset (there's one dataset). Per
			// the mobile app's own pie renderer (which ignores that field
			// entirely for pies and cycles a fixed palette by slice index
			// instead), assign each slice a distinct palette color -- otherwise
			// every slice renders in whatever single color was provided.
			colors = labels.map((_, i) => CHART_PALETTE[i % CHART_PALETTE.length]);
		} else {
			colors = (data.datasets || []).map((d, i) => d.color || CHART_PALETTE[i % CHART_PALETTE.length]);
		}

		try {
			frappe.utils.make_chart($wrap.get(0), {
				title: data.title || "",
				data: { labels, datasets },
				type,
				height: 220,
				colors,
			});
		} catch (e) {
			$wrap.text(JSON.stringify(data));
			return;
		}

		if (type === "pie" && datasets[0]) {
			render_pie_legend($wrap, labels, datasets[0], colors);
		}

		render_chart_toolbar($wrap, data);
	}

	function render_pie_legend($wrap, labels, dataset, colors) {
		const values = dataset.values || [];
		const total = values.reduce((sum, v) => sum + (Number(v) || 0), 0);
		const $legend = $('<div class="kashef-chat-pie-legend"></div>');
		labels.forEach((label, i) => {
			const value = Number(values[i]) || 0;
			const pct = total > 0 ? ((value / total) * 100).toFixed(1) : "0.0";
			const $row = $('<div class="kashef-chat-pie-legend-row"></div>');
			$row.append($('<span class="kashef-chat-pie-legend-swatch"></span>').css("background-color", colors[i % colors.length]));
			$row.append($('<span class="kashef-chat-pie-legend-label"></span>').text(label));
			$row.append(
				$('<span class="kashef-chat-pie-legend-value"></span>').text(
					`${value.toLocaleString(undefined, { maximumFractionDigits: 2 })} (${pct}%)`
				)
			);
			$legend.append($row);
		});
		$wrap.append($legend);
	}

	function render_chart_toolbar($wrap, data) {
		const $toolbar = $(
			'<div class="kashef-chat-chart-toolbar">' +
				'<button class="kashef-chat-toolbar-btn btn-save-chart">📊 ' + __("Save to Dashboard") + "</button>" +
			"</div>"
		);
		$toolbar.find(".btn-save-chart").on("click", (e) => {
			const $btn = $(e.currentTarget);
			save_chart_to_dashboard(data, $btn);
		});
		$wrap.append($toolbar);
	}

	function save_chart_to_dashboard(data, $btn) {
		// chart_type="Custom" charts are rendered by looking up a registered
		// Dashboard Chart Source (see kashef_chat/dashboard_chart_source/
		// kashef_chat_chart/kashef_chat_chart.js + api/dashboard_chart_source.py)
		// -- custom_options here is what that source's method reads back and
		// returns as-is, not something the widget renders directly on its own.
		const typeMap = { bar: "Bar", line: "Line", pie: "Pie" };
		const chartType = typeMap[(data.type || "bar").toLowerCase()] || "Bar";
		const chartData = JSON.stringify({
			labels: data.labels || [],
			datasets: (data.datasets || []).map((d) => ({ name: d.label || "", values: d.data || [] })),
		});

		$btn.prop("disabled", true).text(__("Saving…"));
		frappe
			.call({
				method: "frappe.client.insert",
				args: {
					doc: {
						doctype: "Dashboard Chart",
						chart_name: data.title || __("Chart from Kashef"),
						chart_type: "Custom",
						source: "Kashef Chat Chart",
						type: chartType,
						custom_options: chartData,
						filters_json: "[]",
					},
				},
			})
			.then(() => {
				$btn.text("✅ " + __("Saved"));
			})
			.catch((e) => {
				$btn.prop("disabled", false).text("📊 " + __("Save to Dashboard"));
				render_error(e && e.message ? e.message : __("Could not save chart to Dashboard."));
				scroll_to_bottom();
			});
	}

	function render_typing_indicator() {
		const $t = $(
			'<div class="kashef-chat-msg kashef-chat-msg-assistant kashef-chat-typing">' +
				"<span></span><span></span><span></span>" +
			"</div>"
		);
		$thread.append($t);
		scroll_to_bottom();
		return $t;
	}

	function render_error(text) {
		$thread.append($('<div class="kashef-chat-error"></div>').text(text));
	}

	function scroll_to_bottom() {
		$thread.scrollTop($thread[0].scrollHeight);
	}

	// frappe.ready() isn't part of this Frappe version's public JS API (confirmed
	// by grepping frappe core and every other app in this bench -- nothing else
	// calls it either). Plain DOMContentLoaded, with an already-loaded fallback
	// since app_include_js scripts run after the DOM has typically finished.
	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", init);
	} else {
		init();
	}
})();
