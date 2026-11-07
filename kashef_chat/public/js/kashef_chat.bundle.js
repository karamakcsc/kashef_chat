// Floating Kashef Chat widget for the Desk -- the web twin of the kashef
// mobile app. Conversations are stored as ERPNext Notes (see
// history/notes_store.py) so they're shared with the mobile app; rendering
// (tables/charts/open_document links/inline images) and RTL detection are
// ported from the mobile app's message_renderer.dart so replies look and
// behave the same on both clients.
(function () {
	const CHART_TAG_RX = /<chart>([\s\S]*?)<\/chart>/i;
	// Matches the *tag itself* regardless of attribute order/spelling -- the
	// attributes are parsed separately (see parse_open_document_attrs) so a
	// reply is never left with a raw, unhandled <open_document ...> string
	// visible in the chat bubble just because the model emitted a
	// differently-shaped (but still parseable) variant. Confirmed necessary
	// in practice: real replies have emitted `name="Doctype/Docname"` (borrowed
	// from the FAC get_document(doctype, name) tool's own parameter name)
	// instead of the documented doctype=/docname= pair, which the old strict
	// regex silently failed to match at all.
	const OPEN_DOC_TAG_RX = /<open_document\b([^>]*?)\/?>/gi;
	const OPEN_DOC_DOCTYPE_ATTR_RX = /\bdoctype\s*=\s*"([^"]*)"/i;
	const OPEN_DOC_DOCNAME_ATTR_RX = /\bdocname\s*=\s*"([^"]*)"/i;
	const OPEN_DOC_NAME_ATTR_RX = /\bname\s*=\s*"([^"]*)"/i;
	const DATA_IMG_RX = /data:image\/(?:png|jpe?g|gif|bmp|webp);base64,[A-Za-z0-9+/=]{100,}/gi;
	const RTL_RANGE = [0x0590, 0x08ff];
	const MAX_INPUT_HEIGHT = 96; // ~4 lines
	// Same fixed palette as the mobile app's message_renderer.dart `_palette`
	// (Color(0xFF...) -> hex), cycled by index for pie slices so cross-app
	// chart colors stay consistent.
	const CHART_PALETTE = ["#4CAF50", "#2196F3", "#FF9800", "#E91E63", "#9C27B0", "#00BCD4"];

	// Window controls (resize/maximize/minimize) -- purely client-side UI
	// state, persisted only in localStorage (never sent to the server).
	const MIN_PANEL_WIDTH = 340;
	// Wide enough for the header's logo + two-line title block + all 7
	// header icon buttons (history/new-chat/collaborate/approvals/minimize/
	// maximize/close) on one row without wrapping/crowding -- verified
	// against the actual compiled header markup/CSS, not an arbitrary
	// round number. Narrower than this (e.g. after a manual drag down to
	// MIN_PANEL_WIDTH) is expected to crowd the header; the title/subtitle
	// truncate with an ellipsis at that point instead of wrapping (see
	// .kashef-chat-title/.kashef-chat-subtitle in the SCSS).
	const DEFAULT_PANEL_WIDTH = 440;
	// Gap kept between the panel's maximized/max-drag edge and the opposite
	// side of the available Desk area (screen edge on one side, Frappe's own
	// sidebar on the other), so the panel never visually touches either.
	const DESK_EDGE_MARGIN = 24;
	const PANEL_WIDTH_STORAGE_KEY = "kashef_chat_panel_width";

	// Ported verbatim from the kashef mobile app's _buildWelcomeMessage() /
	// app_localizations.dart (greetingMorning/Afternoon/Evening, assistantIntro,
	// assistantHelpQuestion) so both clients greet the user identically. The
	// mobile app's assistantModulesTitle/assistantModules lines are NOT ported
	// here -- on this client the module list is a real interactive chip row
	// (see MODULES below), not plain text, so there's no title/line text left
	// to keep in sync with the mobile wording.
	const WELCOME_STRINGS = {
		en: {
			greetingMorning: "Good morning 🌅",
			greetingAfternoon: "Good afternoon 🌞",
			greetingEvening: "Good evening 🌙",
			intro: "I'm **Kashef** — your intelligent assistant for ERPNext.",
			helpQuestion: "How can I help you today?",
		},
		ar: {
			greetingMorning: "صباح الخير 🌅",
			greetingAfternoon: "مساء الخير 🌞",
			greetingEvening: "مساء النور 🌙",
			intro: "أنا **كاشف** — مساعدك الذكي المتكامل لنظام ERPNext.",
			helpQuestion: "تفضّل، بماذا أستطيع مساعدتك اليوم؟",
		},
	};

	// Replaces the old plain-text module mentions (which used colorful emoji)
	// with a real interactive chip row -- clicking one fills the composer with
	// a starter question for that module rather than sending anything, so the
	// user still reviews and sends it themselves. Icon names are Desk's own
	// line-icon set (apps/frappe/frappe/public/icons/lucide/icons.svg).
	const MODULES = [
		{
			icon: "shopping-cart",
			label: { en: "Purchasing", ar: "المشتريات" },
			starter: {
				en: "How many open purchase orders do I have?",
				ar: "كم عدد أوامر الشراء المفتوحة لدي؟",
			},
		},
		{
			icon: "dollar-sign",
			label: { en: "Accounting", ar: "المحاسبة" },
			starter: {
				en: "What's our outstanding receivables total?",
				ar: "ما هو إجمالي الذمم المدينة المستحقة؟",
			},
		},
		{
			icon: "users",
			label: { en: "Human Resources", ar: "الموارد البشرية" },
			starter: {
				en: "How many employees are on leave today?",
				ar: "كم عدد الموظفين في إجازة اليوم؟",
			},
		},
		{
			icon: "package",
			label: { en: "Inventory", ar: "المخزون" },
			starter: {
				en: "Which items are low in stock?",
				ar: "ما هي الأصناف التي مخزونها منخفض؟",
			},
		},
		{
			icon: "factory",
			label: { en: "Manufacturing", ar: "التصنيع" },
			starter: {
				en: "What work orders are currently in progress?",
				ar: "ما هي أوامر التصنيع الجارية حالياً؟",
			},
		},
		{
			icon: "trending-up",
			label: { en: "Sales", ar: "المبيعات" },
			starter: {
				en: "Summarize this month's sales",
				ar: "لخّص مبيعات هذا الشهر",
			},
		},
	];

	function welcome_language() {
		return frappe.boot && frappe.boot.lang === "ar" ? "ar" : "en";
	}

	function build_greeting_intro() {
		const s = WELCOME_STRINGS[welcome_language()];
		const hour = new Date().getHours();
		const greeting = hour < 12 ? s.greetingMorning : hour < 17 ? s.greetingAfternoon : s.greetingEvening;
		return [greeting, s.intro].join("\n\n");
	}

	let state = {
		settings: null,
		sessions: [],
		current_session: null,
		sending: false,
		// Window controls -- rtl is read once at build time from Frappe's own
		// is_rtl() signal and drives ONLY the sign of the resize drag math
		// (see init_resize_handle); which screen edge the panel/launcher/
		// handle themselves sit on is handled entirely by the rtlcss-mirrored
		// stylesheet Desk already serves on an RTL site, same as everywhere
		// else in Desk -- no rtl-specific CSS class needed here. panel_width
		// is the user's current manual width (restored from localStorage,
		// kept up to date while dragging and NOT overwritten while maximized
		// -- see set_panel_width/toggle_maximize) so maximize->restore and
		// minimize->launcher->reopen both come back to this exact value.
		rtl: false,
		panel_width: DEFAULT_PANEL_WIDTH,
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
		// room_screen is which of the 3 internal "Chats" screens is showing
		// (list/new/detail); room_type_filter is the active tab on the list
		// screen; current_room/current_room_type track which room the
		// detail screen is open on (so a realtime push knows whether to
		// live-reload the open room or just bump the unread badge/list
		// preview, and so typing-indicator events can be matched to it);
		// permissions is the last-fetched kashef_chat.api.collaborate.
		// get_collab_permissions() response (Group/Public creation gates,
		// attachment rules, voice input/notification sound switches);
		// shared_view_message is the Kashef Chat Message whose
		// reference_note is being viewed read-only; dept_screen is which of
		// "Send request to a department"'s 2 internal screens (list/new) is
		// showing.
		collab: {
			room_screen: "list",
			room_type_filter: "All",
			current_room: null,
			current_room_type: null,
			current_room_display_name: null,
			permissions: null,
			shared_view_message: null,
			dept_screen: "list",
		},
		// Pending Approvals / Document Viewer -- a generic inbox over Frappe's
		// own Workflow engine, unrelated to the AI assistant/Collaborate.
		// screen is "list" (Pending/Approved tabs) or "detail" (one document +
		// its available workflow transitions); tab is the Workflow Action
		// status the list screen is currently showing ("Open"/"Completed" --
		// the real field values, not separately-invented labels).
		approvals: {
			screen: "list",
			current_doctype: null,
			current_docname: null,
			// Where the detail screen's own back arrow returns to --
			// "list" or "chat" (see open_approval_detail).
			entered_from: "list",
		},
	};

	let $launcher, $button, $panel, $thread, $textarea, $providerSelect, $attachmentTray, $toastStack;
	let $historyView, $historyList, $historySearchInput;
	let $sendBtn, $activeTyping;
	let $micBtn, $voicePanel;
	let $collabMenu, $roomsView, $shareView, $deptView, $sharedView, $approvalsView;
	let highlightTimeout;

	function init() {
		frappe.call({ method: "kashef_chat.api.chat.get_settings" }).then((r) => {
			state.settings = r.message || {};
			if (state.settings.enable_chat) {
				build_widget();
				handle_collab_deep_link();
				bind_session_events();
			}
		});
	}

	// A Collaborate Notification Log entry's `link` points at
	// /app?kashef_room=<room> (a room message/shared conversation),
	// /app?kashef_collab=1 (a department request), or
	// /app?kashef_approval_doctype=X&kashef_approval_docname=Y (a pending
	// approval -- see kashef_chat.approvals.notifications._approval_link)
	// rather than the raw doctype form, so clicking it actually opens
	// kashef_chat with the relevant room/view active. Consumes (removes)
	// the params afterwards so a page refresh doesn't keep re-opening it.
	function handle_collab_deep_link() {
		const params = new URLSearchParams(window.location.search);
		const roomName = params.get("kashef_room");
		const openCollab = params.get("kashef_collab");
		const approvalDoctype = params.get("kashef_approval_doctype");
		const approvalDocname = params.get("kashef_approval_docname");
		if (!roomName && !openCollab && !(approvalDoctype && approvalDocname)) return;

		if (roomName) {
			open_room_from_notification(roomName);
		} else if (approvalDoctype && approvalDocname) {
			open_panel();
			open_approval_detail(approvalDoctype, approvalDocname);
		} else {
			open_panel();
			open_collaborate_menu();
		}

		params.delete("kashef_room");
		params.delete("kashef_collab");
		params.delete("kashef_approval_doctype");
		params.delete("kashef_approval_docname");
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
		state.rtl = frappe.utils.is_rtl();
		state.panel_width = load_stored_panel_width();

		$launcher = $(
			'<div class="kashef-chat-launcher">' +
				'<span class="kashef-chat-launcher-ring" aria-hidden="true"></span>' +
				'<button class="kashef-chat-button" type="button" title="' + __("Chat with assistant") + '">' +
					// Chat-bubble-with-bot-antenna icon (message-chatbot style) --
					// signals "AI chat", not a generic message icon. Stroke weight
					// (1.5, round caps/joins) matches Desk's own line-icon set
					// (see apps/frappe/frappe/public/scss/common/icons.scss's
					// ".icon" rule) rather than a foreign icon style.
					'<svg class="kashef-chat-button-icon" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">' +
						'<path d="M4 5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H10l-4 3v-3H5a1 1 0 0 1-1-1V5Z"/>' +
						'<circle cx="9.5" cy="9.3" r="0.9" fill="currentColor" stroke="none"/>' +
						'<circle cx="14.5" cy="9.3" r="0.9" fill="currentColor" stroke="none"/>' +
						'<path d="M12 2v2"/>' +
						'<circle cx="12" cy="1.6" r="0.9" fill="currentColor" stroke="none"/>' +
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

		// Anchored just above the launcher (same right edge, positioned by
		// its own fixed bottom offset in CSS) rather than inside it, since
		// toasts must keep showing while the launcher itself is mid fade-out
		// (open_panel() hides the launcher, but a toast should never fire
		// while the panel is open anyway -- see show_kashef_toast).
		$toastStack = $('<div class="kashef-chat-toast-stack" aria-live="polite"></div>').appendTo("body");

		$panel = build_panel().appendTo("body");
		init_collaborate();

		// NOTE: the panel/launcher/handle's screen-edge placement is NOT
		// toggled here -- app_include_css already serves an rtlcss-mirrored
		// stylesheet on an RTL site (see bundled_asset() in
		// frappe/utils/jinja_globals.py, the same mechanism the rest of Desk
		// relies on to mirror), which auto-flips every left/right (and
		// transform: translateX) rule in kashef_chat.bundle.scss with no JS
		// help. state.rtl below exists ONLY for the resize pointer-drag math,
		// which is plain screen-coordinate arithmetic that CSS mirroring
		// cannot reach.
		set_panel_width(state.panel_width);
		init_resize_handle($panel);

		// Keeps a maximized panel filling the available Desk area if the
		// window itself is resized, or if Frappe's own sidebar is
		// collapsed/expanded out from under it (sidebar.js triggers this
		// event on the document -- see expand_sidebar() there) -- a manually
		// resized (non-maximized) panel is left alone, matching the "picked
		// this width on purpose" intent behind a manual resize.
		$(window).on("resize", () => {
			if ($panel.hasClass("kashef-chat-maximized")) apply_maximized_width();
		});
		$(document).on("sidebar-expand", () => {
			if ($panel.hasClass("kashef-chat-maximized")) apply_maximized_width();
		});

		$button.on("click", () => open_panel());
	}

	// ------------------------------------------------------------ window controls

	function load_stored_panel_width() {
		let raw = null;
		try {
			raw = Number(localStorage.getItem(PANEL_WIDTH_STORAGE_KEY));
		} catch (e) {
			// localStorage may be unavailable (private mode / blocked site data) --
			// fall back to the default, resizing still works for this session.
		}
		return raw && raw >= MIN_PANEL_WIDTH ? raw : DEFAULT_PANEL_WIDTH;
	}

	function save_panel_width(width) {
		try {
			localStorage.setItem(PANEL_WIDTH_STORAGE_KEY, String(width));
		} catch (e) {
			// See load_stored_panel_width -- persistence is best-effort only.
		}
	}

	// Frappe's own resizable sidebar (see apps/frappe/frappe/public/js/frappe/
	// ui/sidebar/sidebar.js) -- its live width (0 if collapsed/hidden) is what
	// keeps the panel's max width honest as "available Desk width minus
	// sidebar minus a margin" rather than a number baked in at build time.
	function get_desk_sidebar_width() {
		const $sidebar = $(".body-sidebar");
		return $sidebar.length && $sidebar.is(":visible") ? $sidebar.outerWidth() : 0;
	}

	function get_max_panel_width() {
		return Math.max(MIN_PANEL_WIDTH, window.innerWidth - get_desk_sidebar_width() - DESK_EDGE_MARGIN);
	}

	function clamp_panel_width(width) {
		return Math.min(Math.max(width, MIN_PANEL_WIDTH), get_max_panel_width());
	}

	// The single place that actually changes the panel's on-screen width
	// outside of maximize -- always clamped, always keeps state.panel_width
	// (the "last manual width" restore/reopen come back to) in sync.
	function set_panel_width(width) {
		state.panel_width = clamp_panel_width(width);
		if (!$panel.hasClass("kashef-chat-maximized")) {
			$panel.css("width", state.panel_width + "px");
		}
	}

	function apply_maximized_width() {
		$panel.css("width", get_max_panel_width() + "px");
	}

	function set_maximize_icon(maximized) {
		$panel.find(".btn-window-maximize use").attr("href", maximized ? "#icon-shrink" : "#icon-maximize");
		$panel.find(".btn-window-maximize").attr("title", maximized ? __("Restore") : __("Maximize"));
	}

	function toggle_maximize() {
		if ($panel.hasClass("kashef-chat-maximized")) {
			$panel.removeClass("kashef-chat-maximized");
			set_panel_width(state.panel_width);
			set_maximize_icon(false);
		} else {
			$panel.addClass("kashef-chat-maximized");
			apply_maximized_width();
			set_maximize_icon(true);
		}
	}

	// Minimizing must land in the exact same floating-launcher state as
	// closing the panel entirely (see close_panel) -- reusing it, rather than
	// a lookalike, is what guarantees the badge/unread wiring stays identical.
	// Restoring the manual width first (if currently maximized) is what makes
	// "click the launcher afterwards" come back at the last manual width
	// instead of a stale maximized size.
	function minimize_panel() {
		if ($panel.hasClass("kashef-chat-maximized")) toggle_maximize();
		close_panel();
	}

	// Pointer Events (not mouse-only) so dragging also works with touch/pen.
	// Pointer capture is taken on the handle itself, so move/up keep firing
	// on it even once the pointer strays outside the 8px hit area mid-drag --
	// no document-level listeners (and their teardown) needed.
	function init_resize_handle($p) {
		const $handle = $p.find(".kashef-chat-resize-handle");
		let dragging = false;
		let start_x = 0;
		let start_width = 0;

		$handle.on("pointerdown", (e) => {
			if ($p.hasClass("kashef-chat-maximized")) return;
			dragging = true;
			start_x = e.clientX;
			start_width = state.panel_width;
			$p.addClass("kashef-chat-resizing");
			e.currentTarget.setPointerCapture(e.pointerId);
			e.preventDefault();
		});

		$handle.on("pointermove", (e) => {
			if (!dragging) return;
			// RTL panel is anchored to the left edge with the handle on its
			// right side, so dragging right (increasing clientX) grows it --
			// the mirror image of the LTR case, where the panel is anchored
			// right and the handle (on its left side) grows the panel when
			// dragged left (decreasing clientX).
			const delta = state.rtl ? e.clientX - start_x : start_x - e.clientX;
			set_panel_width(start_width + delta);
		});

		const end_drag = (e) => {
			if (!dragging) return;
			dragging = false;
			$p.removeClass("kashef-chat-resizing");
			save_panel_width(state.panel_width);
			try {
				e.currentTarget.releasePointerCapture(e.pointerId);
			} catch (err) {
				// Capture may already be gone (e.g. pointercancel) -- fine to ignore.
			}
		};
		$handle.on("pointerup", end_drag);
		$handle.on("pointercancel", end_drag);
	}

	// Auto-grow only -- never fights a width the user (or an earlier
	// auto-grow) already set by shrinking it back down once wide content is
	// gone/scrolled past. Reuses set_panel_width() so the result is
	// indistinguishable from a manual resize (maximize/restore, save/restore
	// on reopen, etc. all keep working off state.panel_width as usual).
	function grow_panel_for_content(min_width) {
		if ($panel.hasClass("kashef-chat-resizing")) return;
		if (min_width > state.panel_width) set_panel_width(min_width);
	}

	// A couple of px of slack for border/subpixel rounding between the
	// measured overflow and the panel width that actually eliminates it --
	// not a guess at how wide the content "should" be, just rounding slack
	// on top of a real measurement.
	const TABLE_FIT_SAFETY_PX = 2;

	// Real, measured overflow: how much wider the table wants to be than the
	// space it was actually given, taken directly from the rendered DOM
	// (scrollWidth - clientWidth on .kashef-chat-table-wrap, which already
	// has overflow-x: auto) -- not an estimate from column count/text length.
	function measure_table_overflow(wrap_el) {
		return Math.max(0, wrap_el.scrollWidth - wrap_el.clientWidth);
	}

	// A single measure-then-grow pass can under-shoot: growing the panel
	// gives every <td> more room, and <td> (unlike <th>, which is forced
	// nowrap -- see .kashef-chat-table th above) is allowed to word-wrap
	// (overflow-wrap: break-word). A cell that was wrapped across two lines
	// at the narrower width can un-wrap to one line once it has more room,
	// which *increases* the table's true required width beyond what the
	// original, narrower snapshot showed -- a one-shot measurement can't see
	// that follow-on growth. So this re-measures after each grow and keeps
	// going while the table still overflows, rather than trusting the very
	// first snapshot. set_panel_width() writes the panel's width via a
	// synchronous inline style, and reading scrollWidth/clientWidth right
	// after forces the browser to synchronously recompute layout for that
	// read -- so each pass here reflects the real, current layout, no extra
	// animation frame needed between passes. Bounded (not an infinite
	// while-loop) purely as a safety net: it already stops itself as soon as
	// either the table stops overflowing or grow_panel_for_content can't
	// grow any further (max-width cap, or a drag in progress), which in
	// practice is within a pass or two.
	const TABLE_FIT_MAX_PASSES = 6;

	function fit_table_wrap(wrap_el) {
		for (let i = 0; i < TABLE_FIT_MAX_PASSES; i++) {
			const overflow = measure_table_overflow(wrap_el);
			if (overflow <= 0) return;
			const width_before = state.panel_width;
			grow_panel_for_content(state.panel_width + overflow + TABLE_FIT_SAFETY_PX);
			// Nothing changed -- either already at the max-width cap, or a
			// manual drag is in progress (grow_panel_for_content no-ops then).
			// Further passes would just repeat the same measurement forever.
			if (state.panel_width === width_before) return;
		}
	}

	// Two independent, real (not guessed) signals -- either one alone misses
	// cases the other catches:
	//
	// 1. Two of the chart's own rendered text labels (axis ticks, legend,
	//    data values -- any chart type, wherever frappe-charts puts SVG
	//    text) whose real laid-out boxes genuinely overlap on screen right
	//    now. Confirmed live as the correct signal for a bar chart with a
	//    handful of long labels. For a pie specifically, frappe-charts'
	//    built-in legend (the one thing on a pie this signal would ever
	//    have needed to catch -- a pie has no axis, and renders no other
	//    SVG text) is turned off entirely at the source in render_chart()
	//    (`showLegend: type !== "pie"`), because that legend's truncation
	//    is a fixed, non-configurable 18-character slice done independent
	//    of container width -- confirmed live, not fixable by widening --
	//    see the comment at that showLegend line. So a pie has no SVG text
	//    left for this signal to find, and correctly never reports cramped
	//    for legend reasons: there's nothing further widening it could fix.
	// 2. For a bar/line chart specifically (not pie), many data points can
	//    be cramped even when no two rendered labels literally overlap:
	//    frappe.utils.make_chart's own set_space_label_ratio
	//    (frappe/utils/utils.js) thins out which x-axis ticks it even draws
	//    once there are more than ~10 labels, specifically to avoid the
	//    overlap signal (1) would otherwise catch -- so a chart can still
	//    be too dense to read with none of its (fewer, already-thinned)
	//    visible labels touching each other. Caught here instead by real
	//    geometry: the container's actual, live clientWidth (not the
	//    chart's own <svg width> attribute -- that's the exact value this
	//    whole fix exists to stop trusting) divided by the real category
	//    count, against a fixed minimum px-per-category -- the same kind of
	//    legitimate, small constant as TABLE_FIT_SAFETY_PX, not a guess
	//    about how wide the chart "should" be. Not applied to pie: a pie's
	//    own diagram size is governed by the fixed `height: 220` passed to
	//    make_chart, not by width, so more panel width doesn't make a
	//    many-slice pie's diagram any more legible either way.
	const CATEGORY_CHART_MIN_PX_PER_CATEGORY = 28;

	function is_chart_cramped(wrap_el, chart_type, category_count) {
		const rects = [];
		wrap_el.querySelectorAll("svg text").forEach((t) => {
			const r = t.getBoundingClientRect();
			if (r.width > 0 && r.height > 0) rects.push(r);
		});
		for (let i = 0; i < rects.length; i++) {
			for (let j = i + 1; j < rects.length; j++) {
				const a = rects[i];
				const b = rects[j];
				const overlap_x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
				const overlap_y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
				if (overlap_x > 1 && overlap_y > 1) return true;
			}
		}

		if (chart_type !== "pie" && category_count > 0) {
			if (wrap_el.clientWidth / category_count < CATEGORY_CHART_MIN_PX_PER_CATEGORY) return true;
		}

		return false;
	}

	// Growing the *panel* does NOT, on its own, make a chart's own container
	// any wider -- confirmed live (a prior fix that only called chart.draw()
	// after the panel grow had no effect at all, for every chart type).
	// Root cause: .kashef-chat-msg-user/-assistant set align-self: flex-end/
	// flex-start (so bubbles hug their own content and left/right-align
	// instead of stretching full-width, the usual chat-bubble look) --
	// .kashef-chat-msg therefore shrink-wraps to its content's own preferred
	// width (capped by its existing max-width: 85%), it does not stretch to
	// fill the thread. A <table layout:auto>'s preferred width is
	// content-driven and genuinely recomputes as more room becomes
	// available (that's why fit_table_wrap's plain grow-and-let-CSS-flow
	// approach works for tables) -- but a chart's <svg width="..."> is a
	// REPLACED element's static, JS-set intrinsic size, not a CSS-computed
	// one, so it never changes on its own. The result is a stable
	// equilibrium: the bubble shrink-wraps to the chart's current (frozen)
	// width, the chart's own container (.kashef-chat-chart, exactly the
	// element passed to frappe.utils.make_chart() as "parent") in turn
	// shrink-wraps to that same bubble, so updateWidth()'s
	// this.parent.clientWidth read always comes back unchanged -- growing
	// the panel around this equilibrium changes nothing inside it.
	function widen_chart_container(wrap_el) {
		const $msg = $(wrap_el).closest(".kashef-chat-msg");
		if (!$msg.length) return;

		// Breaks the bubble out of shrink-to-fit sizing. Deliberately
		// "100%" rather than a computed pixel number: .kashef-chat-msg's own
		// max-width: 85% (kashef_chat.bundle.scss) still caps the actual
		// result, so this reads that existing rule back through the
		// browser's own layout instead of duplicating "85%" -- and a plain
		// `width` is a physical, non-directional property rtlcss never
		// touches, so this is identical on an LTR or an RTL (mirrored)
		// Desk with no direction-specific handling needed here at all; the
		// available space it resolves against was already correctly grown
		// by the RTL-aware get_max_panel_width()/grow_panel_for_content()
		// call in fit_chart_wrap() just before this runs. Also never
		// shrinks anything: content-driven shrink-to-fit width is always
		// <= this same 85%-capped value, so this can only hold steady or
		// grow, matching auto-grow's own "never shrink" rule for free.
		$msg.css("width", "100%");

		// .kashef-chat-msg-content (between the bubble and the chart) has
		// no width rule of its own, so it already fills the bubble's
		// now-larger content box by ordinary block layout -- only the
		// chart's own container needs the same treatment, to stop IT
		// shrink-wrapping to the chart's still-old width one level further
		// in.
		$(wrap_el).css("width", "100%");
	}

	// Only after the container chain above has an explicit, correct width
	// does redrawing the chart mean anything: chart.draw() with no
	// arguments unconditionally re-runs frappe-charts' own updateWidth()
	// (which reads the container's live clientWidth) before re-rendering --
	// frappe-charts does carry its own ResizeObserver meant to do this
	// automatically on a container resize, but per the above, the container
	// was never actually resizing in the first place, so there was nothing
	// for it to react to.
	function redraw_chart(wrap_el) {
		const chart = $(wrap_el).data("kashef-chart-instance");
		if (chart && typeof chart.draw === "function") chart.draw();
	}

	// Unlike a table (which needs a converging measure-grow-remeasure loop
	// -- see fit_table_wrap -- because each grow can reveal more required
	// width in stages as wrapped <td> text un-wraps), a cramped chart always
	// grows straight to the same max width manual maximize uses: there's no
	// reliable, real measurement of "how many more pixels would fix this"
	// the way a table's scrollWidth overflow gives one (see is_chart_cramped
	// above), so a single grow-then-redraw pass is both correct and all
	// that's possible -- if it's still cramped at the actual max width,
	// there is no more room to give it either way.
	function fit_chart_wrap(wrap_el) {
		const $w = $(wrap_el);
		const chart_type = $w.data("kashef-chart-type");
		const category_count = $w.data("kashef-chart-category-count") || 0;
		if (!is_chart_cramped(wrap_el, chart_type, category_count)) return;

		const width_before = state.panel_width;
		grow_panel_for_content(get_max_panel_width());
		// Nothing changed -- already at the cap, or a manual drag is in
		// progress (grow_panel_for_content no-ops then) -- so the container
		// didn't actually get any wider and there's nothing new to redraw.
		if (state.panel_width === width_before) return;

		widen_chart_container(wrap_el);

		redraw_chart(wrap_el);
	}

	// Called once per rendered message, right after it's appended to its
	// target container (see render_message). Deferred one animation frame
	// rather than measuring synchronously: at the point render_table()/
	// render_chart() actually build a table/chart, their container is still
	// detached (not yet appended to $msg, let alone $target) -- and
	// frappe.utils.make_chart's initial draw happens against that detached
	// (zero-size) container. The correct, final layout only lands once
	// frappe-charts' own ResizeObserver notices the container get its real
	// size after THIS function's caller attaches $msg to the live thread,
	// which fires asynchronously, not before this function returns. One
	// rAF is enough to land after that -- ResizeObserver notifications are
	// delivered as part of the browser's rendering steps, ahead of the next
	// requestAnimationFrame callback in the same frame. A table needs no
	// such wait (its layout is plain synchronous CSS box layout with no
	// library involved), but measuring it alongside the chart here rather
	// than separately costs an imperceptible one-frame delay and keeps this
	// to one hook instead of two different timings.
	function fit_panel_to_message_content($msg) {
		requestAnimationFrame(() => {
			// The message may have been removed already (e.g. truncated by an
			// edit-and-resend/regenerate that landed within the same frame) --
			// nothing to measure or grow for in that case.
			if (!document.body.contains($msg[0])) return;

			$msg.find(".kashef-chat-table-wrap").each(function () {
				fit_table_wrap(this);
			});
			$msg.find(".kashef-chat-chart").each(function () {
				fit_chart_wrap(this);
			});
		});
	}

	// Small transient banner near the floating launcher -- the one thing
	// genuinely new about making notifications "realtime" from the user's
	// point of view, since a live badge number alone is easy to miss. Every
	// realtime handler below (room messages, pending approvals, department
	// requests) calls this instead of frappe.show_alert (Desk's own generic
	// top-of-page toast, which has no per-type icon and isn't scoped to
	// "only when the panel is actually closed"). Badge/state refreshes
	// always happen regardless of this function's outcome -- only the
	// visible banner itself is skipped while the panel is open, per the
	// explicit "skip toast if panel is open, just update state" spec.
	function show_kashef_toast({ icon, message, onClick }) {
		if (!$toastStack || ($panel && $panel.hasClass("kashef-chat-open"))) return;

		const $toast = $(
			'<div class="kashef-chat-toast">' +
				'<span class="kashef-chat-toast-icon"></span>' +
				'<span class="kashef-chat-toast-message"></span>' +
			"</div>"
		);
		$toast.find(".kashef-chat-toast-icon").html(frappe.utils.icon(icon, "sm", "", "", "current-color", true));
		$toast.find(".kashef-chat-toast-message").text(message);
		if (onClick) {
			$toast.css("cursor", "pointer").on("click", () => {
				$toast.remove();
				onClick();
			});
		}
		$toastStack.append($toast);

		// A burst of events (e.g. several room messages while away) should
		// not fill the whole screen -- keep only the most recent few.
		const MAX_VISIBLE_TOASTS = 3;
		const $existing = $toastStack.children(".kashef-chat-toast");
		if ($existing.length > MAX_VISIBLE_TOASTS) $existing.first().remove();

		const TOAST_LIFETIME_MS = 5000;
		setTimeout(() => {
			$toast.addClass("kashef-chat-toast-out");
			setTimeout(() => $toast.remove(), 200);
		}, TOAST_LIFETIME_MS);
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
				'<div class="kashef-chat-resize-handle" title="' + __("Resize") + '"></div>' +
				'<div class="kashef-chat-header kashef-chat-header-chat">' +
					'<div class="kashef-chat-avatar">K</div>' +
					'<div class="kashef-chat-header-text">' +
						'<div class="kashef-chat-title">' + __("Kashef") + "</div>" +
						'<div class="kashef-chat-subtitle">' + __("AI assistant for ERPNext") + "</div>" +
					"</div>" +
					'<button class="kashef-chat-icon-btn btn-history" title="' + __("Previous chats") + '">🕐</button>' +
					'<button class="kashef-chat-icon-btn btn-new-chat" title="' + __("New chat") + '">✚</button>' +
					'<button class="kashef-chat-icon-btn btn-collaborate" title="' + __("Collaborate") + '">' +
						// A real Desk icon (not a color emoji glyph -- the previous
						// 👥 rendered as a fixed purple silhouette in most emoji
						// fonts and couldn't pick up the button's own gray/hover
						// color like the history/new-chat/close icons do).
						// "current-color" is the actual class Desk's own toolbar
						// icons use to make an SVG icon follow currentColor
						// instead of the global --icon-stroke token.
						'<span class="kashef-chat-collab-icon">' +
							frappe.utils.icon("users", "sm", "", "", "current-color", true) +
						"</span>" +
						'<span class="kashef-chat-collab-badge" style="display:none;"></span>' +
					"</button>" +
					'<button class="kashef-chat-icon-btn btn-approvals" title="' + __("Pending Approvals") + '">' +
						'<span class="kashef-chat-approvals-icon">' +
							frappe.utils.icon("list-checks", "sm", "", "", "current-color", true) +
						"</span>" +
						'<span class="kashef-chat-collab-badge" style="display:none;"></span>' +
					"</button>" +
					'<button class="kashef-chat-icon-btn btn-window-minimize" title="' + __("Minimize") + '">' +
						frappe.utils.icon("minus", "sm", "", "", "current-color", true) +
					"</button>" +
					'<button class="kashef-chat-icon-btn btn-window-maximize" title="' + __("Maximize") + '">' +
						frappe.utils.icon("maximize", "sm", "", "", "current-color", true) +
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
				'<div class="kashef-chat-collab-rooms" style="display:none;"></div>' +
				'<div class="kashef-chat-collab-share" style="display:none;"></div>' +
				'<div class="kashef-chat-collab-dept" style="display:none;"></div>' +
				'<div class="kashef-chat-collab-shared-view" style="display:none;"></div>' +
				'<div class="kashef-chat-collab-approvals" style="display:none;"></div>' +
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
		$roomsView = $p.find(".kashef-chat-collab-rooms");
		$shareView = $p.find(".kashef-chat-collab-share");
		$deptView = $p.find(".kashef-chat-collab-dept");
		$sharedView = $p.find(".kashef-chat-collab-shared-view");
		$approvalsView = $p.find(".kashef-chat-collab-approvals");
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
		$p.find(".btn-window-minimize").on("click", minimize_panel);
		$p.find(".btn-window-maximize").on("click", toggle_maximize);
		$p.find(".btn-new-chat").on("click", () => { start_new_chat(); show_view("chat"); });
		$p.find(".btn-history-new-chat").on("click", () => { start_new_chat(); show_view("chat"); });
		$p.find(".btn-history").on("click", open_history_view);
		$p.find(".btn-back-to-chat").on("click", () => show_view("chat"));
		$p.find(".btn-collaborate").on("click", open_collaborate_menu);
		$p.find(".btn-approvals").on("click", open_approvals_view);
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
		chats: {
			title: () =>
				state.collab.room_screen === "detail" && state.collab.current_room_display_name
					? state.collab.current_room_display_name
					: __("Chats"),
			back: "collaborate",
		},
		share: { title: () => __("Share this conversation"), back: "collaborate" },
		"department-request": { title: () => __("Send request to a department"), back: "collaborate" },
		"shared-conversation": { title: () => __("Shared conversation"), back: "chats" },
		approvals: {
			title: () =>
				state.approvals.screen === "detail"
					? state.approvals.current_doctype + ": " + state.approvals.current_docname
					: __("Pending Approvals"),
			back: "chat",
		},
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
		$roomsView.toggle(view === "chats");
		$shareView.toggle(view === "share");
		$deptView.toggle(view === "department-request");
		$sharedView.toggle(view === "shared-conversation");
		$approvalsView.toggle(view === "approvals");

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
		const lang = welcome_language();
		const dir = lang === "ar" ? "rtl" : "ltr";
		const $welcome = $(
			'<div class="kashef-chat-welcome">' +
				'<div class="kashef-chat-welcome-icon"></div>' +
				'<div class="kashef-chat-welcome-message"></div>' +
				'<div class="kashef-chat-welcome-modules"></div>' +
				'<div class="kashef-chat-welcome-question"></div>' +
			"</div>"
		);
		$welcome.find(".kashef-chat-welcome-icon").html(frappe.utils.icon("sparkles", "xl"));

		const $message = $welcome.find(".kashef-chat-welcome-message");
		$message.attr("dir", dir);
		render_text_segment($message, build_greeting_intro());

		const $modules = $welcome.find(".kashef-chat-welcome-modules");
		MODULES.forEach((mod) => {
			$("<button>")
				.addClass("kashef-chat-welcome-module-chip")
				.append(frappe.utils.icon(mod.icon, "sm"))
				.append($("<span>").text(mod.label[lang]))
				.on("click", () => {
					$textarea.val(mod.starter[lang]).trigger("focus");
					auto_grow_textarea();
				})
				.appendTo($modules);
		});

		const $question = $welcome.find(".kashef-chat-welcome-question");
		$question.attr("dir", dir);
		render_text_segment($question, WELCOME_STRINGS[lang].helpQuestion);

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
	// A chat turn runs as a background job (kashef_chat/api/chat.py): the call
	// returns at once with {request_id, session_name}; the reply arrives over
	// realtime (kashef_chat_turn), with polling as a fallback. A long turn
	// (two attachments, several model calls) no longer hits the web server's
	// 120 s limit, and the user's message is already saved when the call returns.
	const TURN_POLL_MS = 4000;
	const TURN_MAX_WAIT_MS = 15 * 60 * 1000;
	const PROGRESS_LABELS = {
		reading: __("Reading the attachments…"),
		thinking: __("Thinking…"),
	};

	function set_progress(text) {
		if (!$activeTyping) return;
		let $p = $activeTyping.next(".kashef-chat-progress");
		if (!$p.length) {
			$p = $('<div class="kashef-chat-progress text-muted small" dir="auto"></div>').insertAfter($activeTyping);
		}
		$p.text(text || "");
	}

	function clear_typing() {
		$activeTyping?.next(".kashef-chat-progress").remove();
		$activeTyping?.remove();
		$activeTyping = null;
	}

	function bind_turn_events() {
		if (state.turn_events_bound || !frappe.realtime) return;
		state.turn_events_bound = true;
		frappe.realtime.on("kashef_chat_progress", (data) => {
			const pending = state.pending_turn;
			if (!pending || !data || data.request_id !== pending.request_id) return;
			set_progress(data.stage === "tool" ? __("Running {0}…", [data.detail]) : PROGRESS_LABELS[data.stage] || "");
		});
		frappe.realtime.on("kashef_chat_turn", (data) => {
			const pending = state.pending_turn;
			if (pending && data && data.request_id === pending.request_id) settle_turn(data);
		});
	}

	// A message another app added to a chat after its turn ended (server:
	// chat.post_to_session), e.g. a reconciliation whose photo finished reading
	// in the background. Already saved in the Note: shown in place if that chat
	// is open, otherwise a toast that opens it.
	function bind_session_events() {
		if (state.session_events_bound || !frappe.realtime) return;
		state.session_events_bound = true;
		frappe.realtime.on("kashef_chat_session_message", (data) => {
			if (!data || !data.session_name || !data.content) return;
			const open = $panel && $panel.hasClass("kashef-chat-open");
			if (state.current_session === data.session_name) {
				if (!state.has_messages) {
					$thread.empty();
					state.has_messages = true;
				}
				const index = typeof data.message_index === "number" ? data.message_index : state.message_count;
				// Keep the typing indicator (a turn may be running) below the new message.
				const $typing = $activeTyping;
				render_message("assistant", data.content, null, index);
				state.message_count = Math.max(state.message_count, index + 1);
				if ($typing) {
					$typing.appendTo($thread);
					$thread.find(".kashef-chat-progress").appendTo($thread);
				}
				scroll_to_bottom();
				if (open) return;
			}
			show_kashef_toast({
				icon: "message-circle",
				message: __("Kashef has a new result for you"),
				onClick: () => {
					open_panel();
					open_session(data.session_name);
				},
			});
		});
	}

	function settle_turn(result) {
		const pending = state.pending_turn;
		if (!pending) return;
		state.pending_turn = null;
		clearInterval(pending.poll);
		clearTimeout(pending.deadline);
		clear_typing();
		state.sending = false;
		update_send_button();
		if (result.status === "done" || result.status === "cancelled") {
			pending.resolve({
				session_name: result.session_name,
				cancelled: result.status === "cancelled",
				reply: result.reply,
			});
		} else {
			pending.reject(new Error(result.message || __("The assistant could not respond. Please try again.")));
		}
	}

	function perform_agent_call(method, args) {
		state.sending = true;
		update_send_button();
		$activeTyping = render_typing_indicator();
		state.active_request_id = generate_request_id();
		state.cancelled_by_user = false;
		bind_turn_events();

		const request_id = state.active_request_id;
		// turn_mode tells the server this panel waits for the reply over
		// realtime/polling; an older open tab gets "please reload" instead.
		const call_args = Object.assign({}, args, { request_id, turn_mode: "async" });
		const xhr = frappe.call({ method, args: call_args });
		state.active_xhr = xhr;

		return new Promise((resolve, reject) => {
			xhr.then((r) => {
				state.active_xhr = null;
				const queued = r.message || {};
				// The Note exists now (the message is saved), even if the turn fails.
				if (queued.session_name) state.current_session = queued.session_name;
				if (state.cancelled_by_user) {
					reject(new Error("cancelled"));
					return;
				}
				set_progress(__("Queued…"));
				const pending = { request_id, resolve, reject };
				pending.poll = setInterval(() => {
					frappe
						.xcall("kashef_chat.api.chat.get_turn_result", { request_id })
						.then((res) => {
							if (res && ["done", "cancelled", "error"].includes(res.status)) settle_turn(res);
						})
						.catch(() => {});
				}, TURN_POLL_MS);
				pending.deadline = setTimeout(
					() => settle_turn({ status: "error", message: __("No reply from the assistant. Please try again.") }),
					TURN_MAX_WAIT_MS
				);
				state.pending_turn = pending;
			}).catch((e) => {
				state.active_xhr = null;
				clear_typing();
				// A user-initiated Stop already reset sending/button state and
				// hid the typing indicator synchronously in
				// cancel_current_generation() -- don't show a fake error
				// banner for a call we stopped on purpose (matches the mobile
				// app's own handling of its _CancelledException).
				if (!state.cancelled_by_user) {
					state.sending = false;
					update_send_button();
				}
				reject(e);
			});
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
			if (!att.uploaded && att.file) {
				await upload_attachment(att);
			}
			// The server reads uploaded files itself (kashef_chat/utils/file_reader.py);
			// the browser's base64 copy is only the fallback for a failed image upload.
			if (!att.url && att.file && att.mime.startsWith("image/") && !att.base64) {
				att.base64 = await read_base64(att.file);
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

	function start_edit_message(index, originalText, attachments) {
		if (state.sending) return;
		const $msg = $thread.find('.kashef-chat-msg-user[data-msg-index="' + index + '"]');
		if (!$msg.length) return;

		const $content = $msg.find(".kashef-chat-msg-content").first();
		$msg.find(".kashef-chat-msg-actions").hide();
		$content.hide();
		// .kashef-chat-msg-attachments is a sibling of $content, not hidden by
		// the line above -- the attachment chip already stays visible while
		// editing; the actual bug was only that confirming the edit used to
		// re-render with attachments hardcoded to null (see confirm_edit_message).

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
			confirm_edit_message(index, newText, attachments);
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

	// `attachments` (the wire {n, u, p} shape rendered on the original
	// bubble) is only used to re-render the message locally so the
	// attachment chip doesn't disappear -- deliberately NOT sent as an
	// `attachments` param to edit_and_resend below: leaving that out lets
	// the backend default to reusing the original message's own stored
	// attachments (re-validated there against the real File record, with
	// full mime info this client-side copy doesn't carry), rather than
	// this client reconstructing that shape itself.
	function confirm_edit_message(index, newText, attachments) {
		truncate_thread_from(index);
		render_message("user", newText, attachments || null, state.message_count++);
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
		const pending = state.pending_turn;
		if (pending) {
			state.pending_turn = null;
			clearInterval(pending.poll);
			clearTimeout(pending.deadline);
			pending.reject(new Error("cancelled"));
		}
		clear_typing();
		state.sending = false;
		update_send_button();

		// The turn runs in a background job: stopping the client's wait above
		// doesn't stop it. This tells it to stop at the next model/tool-call
		// boundary instead of quietly finishing (no assistant bubble is saved).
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

	// Internal messaging -- room-based chats (Direct/Group/Public, with
	// attachments and a typing indicator), sharing an AI conversation, and
	// department requests. Deliberately separate from the AI assistant
	// chat/agent-loop above: plain Kashef Chat Room/Room Member/Message /
	// Kashef Chat Department Request records, no LLM involved, own API
	// module (api/collaborate.py).

	function init_collaborate() {
		refresh_unread_badge();
		refresh_approvals_badge();
		check_new_department_requests(); // establishes the baseline count, no sound on this first call
		frappe
			.call({ method: "kashef_chat.api.collaborate.get_collab_permissions" })
			.then((r) => {
				state.collab.permissions = r.message || {};
				update_mic_button_visibility();
			});

		if (frappe.realtime) {
			frappe.realtime.on("kashef_chat_room_message", on_incoming_room_message);
			frappe.realtime.on("kashef_chat_typing", on_incoming_typing);
			frappe.realtime.on("kashef_chat_pending_approval", on_incoming_pending_approval);
			// Department request notifications have no dedicated realtime
			// event of their own -- they ride Frappe's own bell-icon
			// channel (NotificationLog.after_insert publishes this same
			// "notification" event, with no payload identifying which
			// notification it was), so listening here catches those too
			// without needing a second custom event.
			frappe.realtime.on("notification", () => {
				refresh_unread_badge();
				check_new_department_requests();
			});
		}
	}

	// The mic button also exists for the AI assistant's own voice input --
	// enable_voice_input (Kashef Chat Permissions) is a global switch
	// controlling whether it appears at all, checked once settings/
	// permissions are both in.
	function update_mic_button_visibility() {
		if (!$micBtn) return;
		const enabled = state.settings && state.settings.enable_voice_input !== false;
		$micBtn.toggle(!!enabled);
	}

	// Collaborate's own count drives just its own header icon badge (the
	// launcher's combined total is a separate, real aggregation -- see
	// refresh_launcher_badge -- not derived from this number alone
	// anymore, since it must also include Pending Approvals).
	function refresh_unread_badge() {
		frappe.call({ method: "kashef_chat.api.collaborate.get_unread_count" }).then((r) => {
			set_badge($panel.find(".btn-collaborate .kashef-chat-collab-badge"), r.message || 0, 9);
		});
		refresh_launcher_badge();
	}

	function refresh_approvals_badge() {
		frappe.call({ method: "kashef_chat.api.approvals.get_pending_count" }).then((r) => {
			set_badge($panel.find(".btn-approvals .kashef-chat-collab-badge"), r.message || 0, 9);
		});
		refresh_launcher_badge();
	}

	// The launcher button's own badge is a real combined total (Collaborate
	// + Pending Approvals), always recomputed server-side from actual
	// unread/pending state (kashef_chat.api.chat.get_launcher_badge_count)
	// -- never incremented client-side on a realtime event, so there's no
	// way for it to drift from what's actually unread/pending. Called
	// whenever either source's own badge is refreshed, so any event
	// touching either one keeps this number in sync too.
	function refresh_launcher_badge() {
		frappe.call({ method: "kashef_chat.api.chat.get_launcher_badge_count" }).then((r) => {
			set_badge($launcher.find(".kashef-chat-launcher-unread-badge"), r.message || 0, 9);
		});
	}

	function set_badge($badge, n, cap) {
		if (n > 0) {
			$badge.text(n > cap ? cap + "+" : String(n)).show();
		} else {
			$badge.hide();
		}
	}

	function on_incoming_room_message(data) {
		// state.view/state.collab.current_room aren't reset by close_panel(),
		// so without the hasClass check here a message arriving in the exact
		// room last viewed before closing the panel would be (wrongly) judged
		// "currently open" and silently reload a hidden DOM subtree instead of
		// showing a toast -- exactly the "still works with the panel open,
		// silently fails once actually closed" gap this fix is about.
		const room_open =
			$panel &&
			$panel.hasClass("kashef-chat-open") &&
			state.view === "chats" &&
			state.collab.room_screen === "detail" &&
			state.collab.current_room === data.room;

		if (room_open) {
			// Room is open right now -- reload from the server so
			// read-state/ordering stay authoritative instead of
			// hand-appending a second copy of what the server already has.
			load_room_messages(data.room);
		} else {
			if (!data.muted) play_notification_cue("receive");
			const TOAST_PREVIEW_MAX = 60;
			const preview = data.content
				? data.content.length > TOAST_PREVIEW_MAX
					? data.content.slice(0, TOAST_PREVIEW_MAX - 3) + "..."
					: data.content
				: data.attachment
					? __("sent an attachment")
					: __("sent a message");
			show_kashef_toast({
				icon: "message-circle",
				message: frappe.user.full_name(data.sender) + ": " + preview,
				onClick: () => open_room_from_notification(data.room),
			});

			if (state.view === "chats" && state.collab.room_screen === "list") {
				render_room_view();
			}
		}
		refresh_unread_badge();
		refresh_collaborate_menu_badges();
	}

	function on_incoming_typing(data) {
		if (
			state.view !== "chats" ||
			state.collab.room_screen !== "detail" ||
			state.collab.current_room !== data.room
		) {
			return;
		}
		show_typing_indicator(frappe.user.full_name(data.user));
	}

	// Shared entry point for both the realtime toast above and the
	// ?kashef_room=<room> deep link a Notification Log entry's own `link`
	// routes back to (see handle_collab_deep_link) -- jumps straight to the
	// room, skipping the list.
	function open_room_from_notification(room_name) {
		open_panel();
		open_room_detail(room_name);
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
		// Real Desk line icons, not emoji -- each color emoji glyph (💬/📤/💼)
		// carries its own fixed, unrelated color (purple/blue/navy), which is
		// exactly why the rows looked inconsistent. All three now share one
		// squircle chip (see .kashef-chat-collab-row-icon) and only the glyph
		// itself varies.
		const rows = [
			{ icon: "message-circle", label: __("Chats"), open: open_chats_view, badge_key: "rooms" },
			{ icon: "share-2", label: __("Share this conversation"), open: open_share_view, badge_key: "share" },
			{
				icon: "briefcase",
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
			$row.find(".kashef-chat-collab-row-icon").html(frappe.utils.icon(row.icon, "sm"));
			$row.find(".kashef-chat-collab-row-label").text(row.label);
			$row.on("click", row.open);
			$collabMenu.append($row);
		});

		refresh_collaborate_menu_badges();
	}

	function refresh_collaborate_menu_badges() {
		if (state.view !== "collaborate") return;
		frappe.call({ method: "kashef_chat.api.collaborate.get_unread_counts_breakdown" }).then((r) => {
			apply_collab_menu_badges(r.message || {});
		});
	}

	function apply_collab_menu_badges(counts) {
		["rooms", "share", "department_request"].forEach((key) => {
			const $row = $collabMenu.find('[data-badge-key="' + key + '"]');
			set_badge($row.find(".kashef-chat-collab-row-badge"), counts[key] || 0, 9);
		});
	}

	// Frappe's generic "notification" realtime event carries no payload
	// identifying which notification just arrived, and fires for every
	// notification in the whole system, not just kashef_chat's own -- so
	// playing the generic sound on every occurrence would mean a sound for
	// unrelated core Frappe notifications (mentions, assignments, etc.)
	// too. Tracking the department-request-unread count across calls and
	// only sounding on an actual increase is what keeps this specific to
	// "a new department request arrived".
	let lastKnownDeptRequestUnread = null;

	function check_new_department_requests() {
		frappe.call({ method: "kashef_chat.api.collaborate.get_unread_counts_breakdown" }).then((r) => {
			const counts = r.message || {};
			if (state.view === "collaborate") apply_collab_menu_badges(counts);

			const current = counts.department_request || 0;
			if (lastKnownDeptRequestUnread !== null && current > lastKnownDeptRequestUnread) {
				play_notification_cue("notification");
				// The generic "notification" event carries no payload of its
				// own (see the listener registration above), so the actual
				// subject line has to be fetched separately -- only done here,
				// on a confirmed increase, not on every poll.
				frappe
					.call({ method: "kashef_chat.api.collaborate.get_latest_department_request_notification" })
					.then((r2) => {
						const note = r2.message;
						show_kashef_toast({
							icon: "briefcase",
							message: note ? note.subject : __("New department request"),
							onClick: () => {
								open_panel();
								open_collaborate_menu();
							},
						});
					});
			}
			lastKnownDeptRequestUnread = current;
		});
	}

	// -------------------------------------------------------------- chats

	// Three internal screens, all inside the one "chats" show_view -- the
	// header's own back arrow always returns to the Collaborate menu (see
	// SECONDARY_VIEWS), while a small in-view back arrow moves between
	// these three without leaving "chats":
	//   list   -- filterable (All/Direct/Group/Public) room list (default
	//             landing screen) + a "new chat" button
	//   new    -- room-type selector (Direct always available; Group/
	//             Public only shown if permitted, see
	//             kashef_chat.api.collaborate.get_collab_permissions) + the
	//             relevant creation form
	//   detail -- the actual room: thread + typing indicator + composer
	//             (attach/text/send)
	let roomDirectUserControl = null;
	let pendingRoomAttachment = null;
	let typingDebounceTimer = null;
	let typingClearTimer = null;

	function open_chats_view() {
		show_view("chats");
		state.collab.room_screen = "list";
		render_room_view();
	}

	function render_room_view() {
		$roomsView.empty();
		if (state.collab.room_screen === "new") {
			render_new_room_form();
		} else if (state.collab.room_screen === "detail") {
			render_room_detail();
		} else {
			render_room_list();
		}
	}

	function render_room_list() {
		const $bar = $(
			'<div class="kashef-chat-dm-inbox-bar">' +
				'<div class="kashef-chat-dm-inbox-title"></div>' +
				'<button class="kashef-chat-icon-btn kashef-chat-dm-new-btn" title="' + __("New chat") + '">✎+</button>' +
			"</div>"
		);
		$bar.find(".kashef-chat-dm-inbox-title").text(__("Chats"));
		$bar.find(".kashef-chat-dm-new-btn").on("click", () => {
			state.collab.room_screen = "new";
			render_room_view();
		});
		$roomsView.append($bar);

		const $tabs = $('<div class="kashef-chat-room-tabs"></div>');
		const TAB_LABELS = { All: __("All"), Direct: __("Direct"), Group: __("Group"), Public: __("Public") };
		Object.keys(TAB_LABELS).forEach((tab) => {
			const $tab = $('<button type="button" class="kashef-chat-room-tab"></button>').text(TAB_LABELS[tab]);
			if (state.collab.room_type_filter === tab) $tab.addClass("kashef-chat-active");
			$tab.on("click", () => {
				state.collab.room_type_filter = tab;
				render_room_list();
			});
			$tabs.append($tab);
		});
		$roomsView.append($tabs);

		const $list = $('<div class="kashef-chat-dm-inbox-list"></div>').appendTo($roomsView);
		$list.append('<div class="kashef-chat-history-empty">' + __("Loading…") + "</div>");

		const room_type = state.collab.room_type_filter === "All" ? undefined : state.collab.room_type_filter;
		frappe.call({ method: "kashef_chat.api.collaborate.list_rooms", args: { room_type } }).then((r) => {
			// Bail if the user navigated away while this was in flight.
			if (state.view !== "chats" || state.collab.room_screen !== "list") return;
			render_room_list_rows($list, r.message || []);
		});
	}

	function render_room_list_rows($list, rooms) {
		$list.empty();

		if (!rooms.length) {
			$list.append(
				$('<div class="kashef-chat-history-empty"></div>').text(
					__('No chats yet. Tap "New chat" to start one.')
				)
			);
			return;
		}

		rooms.forEach((room) => $list.append(build_room_list_row(room)));
	}

	// Works against either a list_rooms row (has other_user) or a
	// get_room_messages response (has members instead) -- Direct rooms
	// derive their display name from whichever field is present.
	function resolve_room_display_name(room) {
		if (room.type === "Direct") {
			const other = room.other_user || (room.members || []).filter((u) => u !== frappe.session.user)[0];
			return other ? frappe.user.full_name(other) : __("Unknown");
		}
		return room.room_name || __("Untitled room");
	}

	function build_room_list_row(room) {
		const unread = room.unread_count > 0;
		const name = resolve_room_display_name(room);

		const $row = $('<div class="kashef-chat-history-row kashef-chat-dm-inbox-row"></div>');
		if (unread) $row.addClass("kashef-chat-dm-inbox-row-unread");

		const $icon = $('<div class="kashef-chat-history-row-icon"></div>').text(
			room.type === "Public" ? "#" : frappe.get_abbr(name)
		);
		const $main = $('<div class="kashef-chat-history-row-main"></div>');
		const $nameRow = $('<div class="kashef-chat-dm-inbox-name-row"></div>');
		$('<span class="kashef-chat-history-row-title"></span>').text(name).appendTo($nameRow);
		if (room.type !== "Direct") {
			$('<span class="kashef-chat-room-type-chip"></span>').text(room.type).appendTo($nameRow);
		}
		if (unread) $('<span class="kashef-chat-dm-unread-dot"></span>').appendTo($nameRow);
		if (room.muted) $('<span class="kashef-chat-room-muted-icon" title="' + __("Muted") + '">🔕</span>').appendTo($nameRow);
		const $preview = $('<div class="kashef-chat-dm-inbox-preview"></div>').text(room.last_message || "");
		const $time = $('<div class="kashef-chat-history-row-time"></div>').html(
			room.last_activity ? frappe.datetime.comment_when(room.last_activity) : ""
		);
		$main.append($nameRow, $preview, $time);
		$row.append($icon, $main);

		$row.on("click", () => open_room_detail(room.name));

		return $row;
	}

	function open_room_detail(room_name) {
		state.collab.room_screen = "detail";
		state.collab.current_room = room_name;
		// Resolved once get_room_messages responds -- avoids depending on a
		// list-row hint that isn't available from every entry point (e.g.
		// the notification deep link only has the room name).
		state.collab.current_room_display_name = null;
		show_view("chats");
		render_room_view();
	}

	function render_new_room_form() {
		const $bar = $('<div class="kashef-chat-dm-inbox-bar"></div>');
		const $back = $('<button class="kashef-chat-icon-btn" title="' + __("Back") + '">←</button>');
		$back.on("click", () => {
			state.collab.room_screen = "list";
			render_room_view();
		});
		$bar.append($back, $('<div class="kashef-chat-dm-inbox-title"></div>').text(__("New chat")));
		$roomsView.append($bar);

		const perms = state.collab.permissions || {};
		const types = [{ key: "Direct", label: __("Direct") }];
		if (perms.can_create_group_rooms) types.push({ key: "Group", label: __("Group") });
		if (perms.can_create_public_rooms) types.push({ key: "Public", label: __("Public") });

		const $formWrap = $('<div class="kashef-chat-new-room-form"></div>');

		if (types.length > 1) {
			const $toggle = $('<div class="kashef-chat-share-type-toggle"></div>');
			types.forEach((t, i) => {
				const $btn = $('<button type="button" class="kashef-chat-share-type-btn"></button>').text(t.label);
				if (i === 0) $btn.addClass("kashef-chat-active");
				$btn.on("click", () => {
					$toggle.find(".kashef-chat-share-type-btn").removeClass("kashef-chat-active");
					$btn.addClass("kashef-chat-active");
					render_new_room_type_form($formWrap, t.key);
				});
				$toggle.append($btn);
			});
			$roomsView.append($toggle);
		}

		$roomsView.append($formWrap);
		render_new_room_type_form($formWrap, types[0].key);
	}

	function render_new_room_type_form($wrap, type) {
		$wrap.empty();

		if (type === "Direct") {
			const $picker = $('<div class="kashef-chat-collab-picker"></div>').appendTo($wrap);
			roomDirectUserControl = frappe.ui.form.make_control({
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
						if (!user) return;
						frappe
							.call({ method: "kashef_chat.api.collaborate.create_direct_room", args: { other_user: user } })
							.then((r) => open_room_detail(r.message.name));
					},
				},
				render_input: true,
			});
			return;
		}

		const $nameInput = $(
			'<input type="text" class="kashef-chat-dept-subject" placeholder="' + __("Room name") + '" dir="auto">'
		).appendTo($wrap);

		let member_users = [];
		if (type === "Group") {
			const $memberPicker = $('<div class="kashef-chat-collab-picker"></div>').appendTo($wrap);
			const $chips = $('<div class="kashef-chat-room-member-chips"></div>').appendTo($wrap);
			const render_member_chips = () => {
				$chips.empty();
				member_users.forEach((user) => {
					const $chip = $('<span class="kashef-chat-room-member-chip"></span>').text(frappe.user.full_name(user));
					$('<button type="button">&times;</button>')
						.on("click", () => {
							member_users = member_users.filter((u) => u !== user);
							render_member_chips();
						})
						.appendTo($chip);
					$chips.append($chip);
				});
			};

			const memberControl = frappe.ui.form.make_control({
				parent: $memberPicker,
				df: {
					fieldtype: "Link",
					options: "User",
					fieldname: "member",
					label: __("Add member"),
					placeholder: __("Search a colleague…"),
					// Dynamic exclusion needs get_query (a function) -- df.filters
					// on a Link control only ever accepts a plain static object,
					// not a callable.
					get_query: () => ({
						filters: { user_type: "System User", name: ["not in", member_users.concat([frappe.session.user])] },
					}),
					onchange: function () {
						const user = this.get_value();
						if (!user || member_users.indexOf(user) !== -1) return;
						member_users.push(user);
						this.set_value("");
						render_member_chips();
					},
				},
				render_input: true,
			});
			void memberControl;
		}

		const $submitBtn = $('<button class="kashef-chat-collab-submit"></button>').text(__("Create")).appendTo($wrap);
		const $status = $('<div class="kashef-chat-collab-status"></div>').appendTo($wrap);

		$submitBtn.on("click", () => {
			const room_name = ($nameInput.val() || "").trim();
			if (!room_name) {
				$status.addClass("kashef-chat-collab-status-error").text(__("Room name is required."));
				return;
			}
			$submitBtn.prop("disabled", true);

			const method =
				type === "Group"
					? "kashef_chat.api.collaborate.create_group_room"
					: "kashef_chat.api.collaborate.create_public_room";
			const args = type === "Group" ? { room_name, members: JSON.stringify(member_users) } : { room_name };

			frappe
				.call({ method, args })
				.then((r) => open_room_detail(r.message.name))
				.catch((e) => {
					$submitBtn.prop("disabled", false);
					$status
						.addClass("kashef-chat-collab-status-error")
						.text(e && e.message ? e.message : __("Could not create this room."));
				});
		});
	}

	function render_room_detail() {
		const $bar = $('<div class="kashef-chat-dm-inbox-bar"></div>');
		const $back = $('<button class="kashef-chat-icon-btn" title="' + __("Back to chats") + '">←</button>');
		$back.on("click", () => {
			state.collab.room_screen = "list";
			render_room_view();
		});
		const $title = $('<div class="kashef-chat-dm-inbox-title"></div>').text(__("Loading…"));
		const $mute = $('<button class="kashef-chat-icon-btn kashef-chat-room-mute-btn" title="' + __("Mute") + '">🔔</button>');
		$mute.on("click", () => toggle_current_room_mute($mute));
		$bar.append($back, $title, $mute);
		$roomsView.append($bar);

		$('<div class="kashef-chat-dm-thread"></div>').appendTo($roomsView);
		$('<div class="kashef-chat-typing-indicator" style="display:none;"></div>').appendTo($roomsView);
		$('<div class="kashef-chat-room-attach-preview" style="display:none;"></div>').appendTo($roomsView);

		const $composer = $(
			'<div class="kashef-chat-dm-composer">' +
				'<button class="kashef-chat-icon-btn kashef-chat-room-attach-btn" title="' + __("Attach") + '">📎</button>' +
				'<textarea class="kashef-chat-dm-input" rows="1" placeholder="' + __("Type a message…") + '" dir="auto"></textarea>' +
				'<input type="file" class="kashef-chat-room-file-input" style="display:none;">' +
				'<button class="kashef-chat-dm-send" title="' + __("Send") + '">➤</button>' +
			"</div>"
		).appendTo($roomsView);

		const perms = state.collab.permissions || {};
		$composer.find(".kashef-chat-room-attach-btn").toggle(perms.allow_attachments !== false);
		$composer.find(".kashef-chat-room-attach-btn").on("click", () => {
			$composer.find(".kashef-chat-room-file-input").trigger("click");
		});
		$composer.find(".kashef-chat-room-file-input").on("change", (e) => {
			const file = e.target.files && e.target.files[0];
			e.target.value = "";
			if (file) handle_room_attachment_pick(file);
		});
		$composer.find(".kashef-chat-dm-send").on("click", send_current_room_message);
		$composer.find(".kashef-chat-dm-input").on("keydown", (e) => {
			if (e.key === "Enter" && !e.shiftKey) {
				e.preventDefault();
				send_current_room_message();
			}
		});
		$composer.find(".kashef-chat-dm-input").on("input", notify_typing_debounced);

		pendingRoomAttachment = null;
		render_pending_attachment_preview();
		load_room_messages(state.collab.current_room);
	}

	function load_room_messages(room_name) {
		const $threadEl = $roomsView.find(".kashef-chat-dm-thread");
		// The detail screen may no longer be the one on screen by the time
		// this resolves (e.g. a realtime push for a room the user has since
		// navigated away from) -- nothing to render into.
		if (!$threadEl.length) return;

		$threadEl.empty().append('<div class="kashef-chat-history-empty">' + __("Loading…") + "</div>");

		frappe
			.call({ method: "kashef_chat.api.collaborate.get_room_messages", args: { room_name } })
			.then((r) => {
				const room = r.message || {};
				state.collab.current_room_type = room.type;
				state.collab.current_room_display_name = resolve_room_display_name(room);
				$panel.find(".kashef-chat-secondary-title").text(state.collab.current_room_display_name);
				$roomsView.find(".kashef-chat-dm-inbox-title").first().text(state.collab.current_room_display_name);
				update_room_mute_button(room.muted);
				render_room_messages(room.messages || [], room);
				refresh_unread_badge();
				refresh_collaborate_menu_badges();
			})
			.catch((e) => {
				$threadEl.empty().append(
					$('<div class="kashef-chat-error"></div>').text(
						e && e.message ? e.message : __("Could not load this chat.")
					)
				);
			});
	}

	function render_room_messages(messages, room) {
		const $threadEl = $roomsView.find(".kashef-chat-dm-thread");
		$threadEl.empty();

		if (!messages.length) {
			$threadEl.append(
				$('<div class="kashef-chat-history-empty"></div>').text(__("No messages yet. Say hello!"))
			);
			return;
		}

		messages.forEach((m) => $threadEl.append(build_room_message_bubble(m, room)));
		$threadEl.scrollTop($threadEl[0].scrollHeight);
	}

	function build_room_message_bubble(m, room) {
		const mine = m.sender === frappe.session.user;
		const $bubble = $('<div class="kashef-chat-msg"></div>')
			.addClass(mine ? "kashef-chat-msg-user" : "kashef-chat-msg-assistant")
			.attr("dir", detect_dir(m.content || ""));

		if (!mine && room && room.type !== "Direct") {
			$('<div class="kashef-chat-room-msg-sender"></div>').text(frappe.user.full_name(m.sender)).appendTo($bubble);
		}

		if (m.content) {
			$('<div class="kashef-chat-msg-content"></div>').text(m.content).appendTo($bubble);
		}

		if (m.attachment) {
			$bubble.append(build_attachment_element(m.attachment));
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

	const IMAGE_ATTACHMENT_RX = /\.(png|jpe?g|gif|bmp|webp|svg)$/i;

	function build_attachment_element(file_url) {
		const filename = file_url.split("/").pop();
		if (IMAGE_ATTACHMENT_RX.test(file_url)) {
			return $('<a class="kashef-chat-attachment-image-link" target="_blank" rel="noopener"></a>')
				.attr("href", file_url)
				.append(
					$("<img>")
						.addClass("kashef-chat-attachment-image")
						.attr("src", file_url)
						.attr("alt", filename)
				);
		}
		const $chip = $(
			'<a class="kashef-chat-attachment-file-chip" target="_blank" rel="noopener">' +
				'<span class="kashef-chat-attachment-file-icon">📄</span>' +
				'<span class="kashef-chat-attachment-file-name"></span>' +
				'<span class="kashef-chat-attachment-file-download">⬇</span>' +
			"</a>"
		).attr("href", file_url);
		$chip.find(".kashef-chat-attachment-file-name").text(filename);
		return $chip;
	}

	// ------------------------------------------------------- attachments

	function handle_room_attachment_pick(file) {
		const perms = state.collab.permissions || {};
		if (perms.allow_attachments === false) {
			frappe.show_alert({ message: __("Attachments are not allowed."), indicator: "red" });
			return;
		}
		const max_mb = perms.max_attachment_size_mb || 10;
		if (file.size > max_mb * 1024 * 1024) {
			frappe.show_alert({ message: __("File exceeds the maximum size of {0} MB.", [max_mb]), indicator: "red" });
			return;
		}
		const ext = (file.name.split(".").pop() || "").toLowerCase();
		const allowed = perms.allowed_attachment_types || [];
		if (allowed.length && allowed.indexOf(ext) === -1) {
			frappe.show_alert({ message: __("File type .{0} is not allowed.", [ext]), indicator: "red" });
			return;
		}

		const $preview = $roomsView.find(".kashef-chat-room-attach-preview");
		$preview
			.show()
			.empty()
			.append('<div class="kashef-chat-room-attach-uploading">' + __("Uploading…") + "</div>");

		const formData = new FormData();
		formData.append("file", file, file.name);
		formData.append("is_private", "0");
		$.ajax({
			url: "/api/method/upload_file",
			type: "POST",
			data: formData,
			processData: false,
			contentType: false,
			headers: { "X-Frappe-CSRF-Token": frappe.csrf_token },
		})
			.then((res) => {
				const file_url = res.message && res.message.file_url;
				if (!file_url) throw new Error("upload_file returned no file_url");
				pendingRoomAttachment = { file_url, file_name: file.name };
				render_pending_attachment_preview();
			})
			.catch(() => {
				pendingRoomAttachment = null;
				render_pending_attachment_preview();
				frappe.show_alert({ message: __("Could not upload the file."), indicator: "red" });
			});
	}

	function render_pending_attachment_preview() {
		const $preview = $roomsView.find(".kashef-chat-room-attach-preview");
		if (!$preview.length) return;

		if (!pendingRoomAttachment) {
			$preview.hide().empty();
			return;
		}

		$preview.empty().show();
		$('<span class="kashef-chat-room-attach-name"></span>').text("📎 " + pendingRoomAttachment.file_name).appendTo($preview);
		$('<button class="kashef-chat-room-attach-remove">&times;</button>')
			.on("click", () => {
				pendingRoomAttachment = null;
				render_pending_attachment_preview();
			})
			.appendTo($preview);
	}

	function send_current_room_message() {
		const room_name = state.collab.current_room;
		if (!room_name) return;

		const $input = $roomsView.find(".kashef-chat-dm-input");
		const text = ($input.val() || "").trim();
		const attachment = pendingRoomAttachment ? pendingRoomAttachment.file_url : null;
		if (!text && !attachment) return;

		$input.val("");
		const staged_attachment = pendingRoomAttachment;
		pendingRoomAttachment = null;
		render_pending_attachment_preview();

		frappe
			.call({
				method: "kashef_chat.api.collaborate.send_room_message",
				args: { room_name, content: text, attachment: attachment || undefined },
			})
			.then(() => {
				play_notification_cue("send");
				load_room_messages(room_name);
			})
			.catch((e) => {
				frappe.show_alert({
					message: e && e.message ? e.message : __("Could not send message."),
					indicator: "red",
				});
				// give the user their text/attachment back rather than losing it
				$input.val(text);
				if (staged_attachment) {
					pendingRoomAttachment = staged_attachment;
					render_pending_attachment_preview();
				}
			});
	}

	// ------------------------------------------------- typing indicator

	function notify_typing_debounced() {
		if (!state.collab.current_room || typingDebounceTimer) return;
		frappe.call({
			method: "kashef_chat.api.collaborate.notify_typing",
			args: { room_name: state.collab.current_room },
			quiet: true,
		});
		typingDebounceTimer = setTimeout(() => {
			typingDebounceTimer = null;
		}, 2000);
	}

	function show_typing_indicator(name) {
		const $el = $roomsView.find(".kashef-chat-typing-indicator");
		if (!$el.length) return;
		$el.text(__("{0} is typing…", [name])).show();
		clearTimeout(typingClearTimer);
		typingClearTimer = setTimeout(() => $el.hide(), 4000);
	}

	// ------------------------------------------------------------- mute

	function update_room_mute_button(muted) {
		const $btn = $roomsView.find(".kashef-chat-room-mute-btn");
		if (!$btn.length) return;
		$btn.toggleClass("kashef-chat-room-muted", !!muted).text(muted ? "🔕" : "🔔");
	}

	function toggle_current_room_mute($btn) {
		const room_name = state.collab.current_room;
		if (!room_name) return;
		const next_muted = !$btn.hasClass("kashef-chat-room-muted");
		frappe
			.call({ method: "kashef_chat.api.collaborate.set_room_muted", args: { room_name, muted: next_muted ? 1 : 0 } })
			.then(() => update_room_mute_button(next_muted));
	}

	// ------------------------------------------------------------ sounds

	// Three short cues (send/receive/generic notification), synthesized
	// with the Web Audio API rather than shipping opaque embedded audio
	// files -- a distinct tone/duration per cue is enough to be
	// distinguishable and, unlike a binary asset, its correctness can
	// actually be reasoned about/reviewed as code.
	let audioCtx = null;

	function get_audio_context() {
		if (!audioCtx) {
			const Ctx = window.AudioContext || window.webkitAudioContext;
			if (!Ctx) return null;
			audioCtx = new Ctx();
		}
		return audioCtx;
	}

	function play_tone(freq, duration_ms) {
		try {
			const ctx = get_audio_context();
			if (!ctx) return;
			const osc = ctx.createOscillator();
			const gain = ctx.createGain();
			osc.type = "sine";
			osc.frequency.value = freq;
			gain.gain.setValueAtTime(0.15, ctx.currentTime);
			gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + duration_ms / 1000);
			osc.connect(gain).connect(ctx.destination);
			osc.start();
			osc.stop(ctx.currentTime + duration_ms / 1000);
		} catch (e) {
			// Autoplay policies etc. -- sound is a nicety, never worth
			// surfacing an error over.
		}
	}

	// Respects the global enable_notification_sounds switch. Per-room mute
	// is checked by the caller before this runs for "receive" (the
	// realtime payload already carries that specific recipient's own
	// muted state -- see _notify_room_message -- so no extra round trip is
	// needed here to find out).
	function play_notification_cue(kind) {
		const perms = state.collab.permissions || {};
		if (perms.enable_notification_sounds === false) return;

		if (kind === "send") {
			play_tone(880, 90);
		} else if (kind === "receive") {
			play_tone(660, 140);
		} else {
			play_tone(523, 200);
		}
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

	// ------------------------------------------------------------- approvals

	// Generic Frappe-workflow inbox -- entirely separate from the AI
	// assistant/Collaborate rooms above; see kashef_chat/api/approvals.py's
	// module docstring for why this reuses Frappe's own Workflow/Workflow
	// Action primitives directly instead of the OCR/FAC mechanism the
	// mobile app's document viewer also has. Two screens, same "list"/
	// "detail" shape as Chats: list = Pending/Approved tabs over Workflow
	// Action rows, detail = one document's read-only summary + whatever
	// workflow transitions are available to the current user.
	function open_approvals_view() {
		show_view("approvals");
		state.approvals.screen = "list";
		render_approvals_view();
	}

	function render_approvals_view() {
		$approvalsView.empty();
		if (state.approvals.screen === "detail") {
			render_approval_detail();
		} else {
			render_approvals_list();
		}
	}

	// No Pending/Approved tabs -- this screen only ever shows documents
	// genuinely actionable for the current user right now (see
	// list_approvals()/_list_open_actionable_rows() on the backend), so
	// there's nothing left to switch between. A document's own
	// workflow_state still varies row to row (Draft/Pending/Review/
	// Approved are all legitimate states that can each still have their
	// own next action available) -- showing that as if it were a "which
	// tab" category was the actual source of the earlier "mixed states"
	// confusion, not a filtering bug, so each row gets a fixed "Awaiting
	// you" badge instead (see build_approval_row).
	function render_approvals_list() {
		const $list = $('<div class="kashef-chat-dm-inbox-list"></div>').appendTo($approvalsView);
		$list.append('<div class="kashef-chat-history-empty">' + __("Loading…") + "</div>");

		frappe.call({ method: "kashef_chat.api.approvals.list_approvals" }).then((r) => {
			// Bail if the user navigated away while this was in flight.
			if (state.view !== "approvals" || state.approvals.screen !== "list") return;
			render_approvals_list_rows($list, r.message || []);
		});
	}

	function render_approvals_list_rows($list, items) {
		$list.empty();

		if (!items.length) {
			$list.append(
				$('<div class="kashef-chat-history-empty"></div>').text(__("Nothing waiting on your review right now."))
			);
			return;
		}

		items.forEach((item) => $list.append(build_approval_row(item)));
	}

	function build_approval_row(item) {
		const $row = $('<div class="kashef-chat-history-row"></div>');

		const $icon = $('<div class="kashef-chat-collab-row-icon"></div>').html(frappe.utils.icon("file-text", "sm"));
		const $main = $('<div class="kashef-chat-history-row-main"></div>');
		const $nameRow = $('<div class="kashef-chat-dm-inbox-name-row"></div>');
		$('<span class="kashef-chat-history-row-title"></span>')
			.text(item.reference_doctype + ": " + item.reference_name)
			.appendTo($nameRow);
		$('<span class="kashef-chat-approvals-state-chip"></span>').text(__("Awaiting you")).appendTo($nameRow);
		const $time = $('<div class="kashef-chat-history-row-time"></div>').html(frappe.datetime.comment_when(item.creation));
		$main.append($nameRow, $time);
		$row.append($icon, $main);

		$row.on("click", () => open_approval_detail(item.reference_doctype, item.reference_name));

		return $row;
	}

	function open_approval_detail(doctype, docname, opts) {
		state.approvals.screen = "detail";
		state.approvals.current_doctype = doctype;
		state.approvals.current_docname = docname;
		// Where this screen's own back arrow should return to -- "list"
		// (the Pending Approvals list, the default) when reached from
		// there or from a notification, "chat" when reached by tapping a
		// document reference in the chat thread (see
		// render_approval_detail's back-button handler).
		state.approvals.entered_from = (opts && opts.from) || "list";
		show_view("approvals");
		render_approvals_view();
	}

	function render_approval_detail() {
		const $bar = $(
			'<div class="kashef-chat-dm-inbox-bar">' +
				'<button class="kashef-chat-icon-btn" title="' + __("Back") + '">←</button>' +
				'<div class="kashef-chat-dm-inbox-title"></div>' +
				'<button class="kashef-chat-icon-btn kashef-chat-approval-more-btn" title="' + __("More details") + '">' +
					frappe.utils.icon("external-link", "sm", "", "", "current-color", true) +
				"</button>" +
				'<button class="kashef-chat-icon-btn kashef-chat-approval-refresh-btn" title="' + __("Refresh") + '">' +
					frappe.utils.icon("refresh-cw", "sm", "", "", "current-color", true) +
				"</button>" +
			"</div>"
		);
		$bar.find(".kashef-chat-icon-btn").first().on("click", () => {
			// Reached directly from a chat document reference -- back
			// should return to the chat itself, not to the Pending
			// Approvals list the user never asked to see.
			if (state.approvals.entered_from === "chat") {
				show_view("chat");
			} else {
				state.approvals.screen = "list";
				render_approvals_view();
			}
		});
		$bar.find(".kashef-chat-dm-inbox-title").text(
			state.approvals.current_doctype + ": " + state.approvals.current_docname
		);
		$bar.find(".kashef-chat-approval-more-btn").on("click", open_approval_form_in_new_tab);
		$bar.find(".kashef-chat-approval-refresh-btn").on("click", load_approval_detail);
		$approvalsView.append($bar);

		$('<div class="kashef-chat-approval-fields"></div>').appendTo($approvalsView);
		$('<div class="kashef-chat-approval-actions"></div>').appendTo($approvalsView);

		load_approval_detail();
	}

	function open_approval_form_in_new_tab() {
		open_document_form_url(state.approvals.current_doctype, state.approvals.current_docname);
	}

	// Classifies the workflow state banner's color -- keyword match, since
	// real state names vary per site/doctype (there's no single literal
	// "Approved" to special-case). Checked in this order (rejected first)
	// so a state like "Rejected - Approved by manager" -- unlikely, but not
	// impossible -- doesn't get miscategorized by the more common word.
	const APPROVAL_STATE_REJECTED_RX = /reject|denied|refus|declin/i;
	const APPROVAL_STATE_APPROVED_RX = /approv|complet|closed|paid|accept/i;

	function classify_workflow_state(state) {
		if (!state) return "pending";
		if (APPROVAL_STATE_REJECTED_RX.test(state)) return "rejected";
		if (APPROVAL_STATE_APPROVED_RX.test(state)) return "approved";
		return "pending";
	}

	// Same reasoning, applied to an action's actual outcome rather than a
	// document's current state -- an action that moves the document toward
	// approved/complete gets the green token, one that rejects/cancels gets
	// red, anything else (a neutral forward step, e.g. "Review") gets the
	// accent blue. Covers both free-text workflow transition names and the
	// fixed docstatus action keys ("submit"/"cancel"/"save"/"amend") with
	// the same regex, since those keys already read as ordinary English
	// words ("cancel" matches the reject pattern, "submit" matches the
	// approve pattern, "save"/"amend" fall through to neutral).
	const APPROVAL_ACTION_REJECT_RX = /reject|deny|declin|cancel|refus/i;
	const APPROVAL_ACTION_APPROVE_RX = /approv|accept|confirm|complet|submit/i;

	function classify_action_outcome(action) {
		if (APPROVAL_ACTION_REJECT_RX.test(action || "")) return "reject";
		if (APPROVAL_ACTION_APPROVE_RX.test(action || "")) return "approve";
		return "neutral";
	}

	function load_approval_detail() {
		const doctype = state.approvals.current_doctype;
		const docname = state.approvals.current_docname;
		const $fields = $approvalsView.find(".kashef-chat-approval-fields");
		const $actions = $approvalsView.find(".kashef-chat-approval-actions");
		if (!$fields.length) return; // navigated away already

		$fields.empty().append('<div class="kashef-chat-history-empty">' + __("Loading…") + "</div>");
		$actions.empty();

		frappe
			.call({ method: "kashef_chat.api.approvals.get_document_summary", args: { doctype, docname } })
			.then((r) => {
				if (state.approvals.current_doctype !== doctype || state.approvals.current_docname !== docname) return;
				render_approval_fields($fields, r.message || {});
			});

		frappe
			.call({ method: "kashef_chat.api.approvals.get_document_actions", args: { doctype, docname } })
			.then((r) => {
				if (state.approvals.current_doctype !== doctype || state.approvals.current_docname !== docname) return;
				render_approval_actions($actions, r.message || {}, doctype, docname, (info) => {
					if (state.approvals.current_doctype !== doctype || state.approvals.current_docname !== docname) return;
					// Amending creates a new draft doc -- jump straight to
					// viewing that one rather than reloading the now-
					// cancelled original.
					if (info && info.action === "amend" && info.new_docname) {
						open_approval_detail(doctype, info.new_docname);
					} else {
						load_approval_detail();
					}
				});
			});
	}

	// Used by the Approvals Document Viewer's field list.
	// Rows go in their own tightly-grouped wrapper (see
	// .kashef-chat-approval-field-list) rather than directly into
	// $container, which also holds the state banner/map/attachments --
	// those need more visual breathing room between them than between two
	// plain field rows, and flattening everything into one container with
	// a single gap value made that impossible to express.
	function append_field_rows($container, rows) {
		const visible = rows.filter((row) => row.value);
		if (!visible.length) return;

		const $list = $('<div class="kashef-chat-approval-field-list"></div>');
		visible.forEach((row) => {
			const $row = $('<div class="kashef-chat-approval-field-row"></div>');
			$('<span class="kashef-chat-approval-field-label"></span>').text(row.label).appendTo($row);
			$('<span class="kashef-chat-approval-field-value"></span>').text(row.value).appendTo($row);
			$list.append($row);
		});
		$container.append($list);
	}

	// Signature/base64-image fields as real <img> elements in a dedicated
	// section, not raw base64 text.
	function append_image_attachments($container, imageFields) {
		if (!imageFields || !imageFields.length) return;
		const $section = $('<div class="kashef-chat-approval-attachments"></div>');
		$('<div class="kashef-chat-approval-attachments-title"></div>').text(__("Attachments")).appendTo($section);
		imageFields.forEach((img) => {
			const $item = $('<div class="kashef-chat-approval-attachment-item"></div>');
			$('<div class="kashef-chat-approval-field-label"></div>').text(img.label).appendTo($item);
			$("<img>").attr("src", img.value).addClass("kashef-chat-approval-attachment-image").appendTo($item);
			$section.append($item);
		});
		$container.append($section);
	}

	function render_approval_fields($fields, summary) {
		$fields.empty();

		// Workflow state -- a colored banner (not a plain field row), with
		// the workflow's own name alongside it.
		if (summary.workflow_state) {
			const category = classify_workflow_state(summary.workflow_state);
			const $banner = $('<div class="kashef-chat-approval-state-banner"></div>').addClass(
				"kashef-chat-approval-state-" + category
			);
			$('<span class="kashef-chat-approval-state-label"></span>').text(summary.workflow_state).appendTo($banner);
			if (summary.workflow_name) {
				$('<span class="kashef-chat-approval-state-workflow"></span>')
					.text(summary.workflow_name)
					.appendTo($banner);
			}
			$fields.append($banner);
		}

		// Only the doctype's own curated fields -- no Owner/Last-updated
		// framework metadata rows (explicitly excluded, not merely
		// forgotten: this is a document summary, not an audit trail).
		append_field_rows($fields, summary.fields || []);

		// Geolocation -- a simple OpenStreetMap embed (no API key needed,
		// unlike Google's static maps) rather than raw GeoJSON or nothing.
		(summary.geolocation_fields || []).forEach((geo) => {
			const $wrap = $('<div class="kashef-chat-approval-map"></div>');
			$('<div class="kashef-chat-approval-field-label"></div>').text(geo.label).appendTo($wrap);
			const delta = 0.01;
			const bbox = [geo.lng - delta, geo.lat - delta, geo.lng + delta, geo.lat + delta].join(",");
			$("<iframe>")
				.attr({
					src: "https://www.openstreetmap.org/export/embed.html?bbox=" + bbox + "&marker=" + geo.lat + "," + geo.lng,
					loading: "lazy",
				})
				.appendTo($wrap);
			$fields.append($wrap);
		});

		append_image_attachments($fields, summary.image_fields);
	}

	// Both branches (workflow transitions vs. docstatus actions) end up
	// calling one of these method/arg-shape pairs -- kept in one place so
	// the click handler and the reload-after-success logic don't have to
	// duplicate the has_workflow branching.
	const DOCSTATUS_ACTION_METHODS = {
		save: "kashef_chat.api.approvals.save_document",
		submit: "kashef_chat.api.approvals.submit_document",
		cancel: "kashef_chat.api.approvals.cancel_document",
		amend: "kashef_chat.api.approvals.amend_document",
	};

	// Explicit doctype/docname (not read from state.approvals) so this is
	// safely reusable from the chat's inline document card, which can show
	// several different documents at once in the same thread -- none of
	// them should be able to read or clobber the Approvals screen's own
	// "current document" state, or each other's.
	// Prominent, full-width, outcome-colored buttons -- not a quiet
	// secondary control -- since applying a workflow/docstatus action is
	// the primary thing to do on this screen. Several available actions
	// (e.g. both Reject and Approve) sit side by side, each sized/colored
	// per its own outcome via classify_action_outcome.
	function render_approval_actions($actions, data, doctype, docname, onDone) {
		$actions.empty();
		const items = data.has_workflow ? data.transitions : data.docstatus_actions;
		if (!items || !items.length) {
			$actions.append(
				$('<div class="kashef-chat-approval-locked"></div>')
					.append(frappe.utils.icon("lock", "sm"))
					.append($("<span></span>").text(__("No actions available for your role")))
			);
			return;
		}

		items.forEach((item) => {
			const action = data.has_workflow ? item.action : item.action;
			const label = data.has_workflow ? item.action : item.label;
			const outcome = classify_action_outcome(action);
			const $btn = $("<button></button>")
				.addClass("kashef-chat-approval-action-btn-prominent kashef-chat-approval-action-btn-" + outcome)
				.text(label);
			$btn.on("click", () => {
				if (data.has_workflow) {
					confirm_approval_action(doctype, docname, item.action, onDone);
				} else {
					confirm_docstatus_action(doctype, docname, item.action, label, onDone);
				}
			});
			$actions.append($btn);
		});
	}

	function confirm_approval_action(doctype, docname, action, onDone) {
		frappe.confirm(__('Apply "{0}" to this document?', [action]), () => {
			frappe
				.call({ method: "kashef_chat.api.approvals.apply_action", args: { doctype, docname, action } })
				.then(() => {
					refresh_approvals_badge();
					if (onDone) onDone({ action: "workflow" });
				});
		});
	}

	function confirm_docstatus_action(doctype, docname, action, label, onDone) {
		frappe.confirm(__("{0} this document?", [label]), () => {
			frappe
				.call({ method: DOCSTATUS_ACTION_METHODS[action], args: { doctype, docname } })
				.then((r) => {
					if (onDone) onDone({ action, new_docname: r.message && r.message.new_docname });
				});
		});
	}

	function open_document_form_url(doctype, docname) {
		frappe
			.call({ method: "kashef_chat.api.approvals.get_document_form_url", args: { doctype, docname } })
			.then((r) => {
				if (r.message) window.open(r.message, "_blank");
			});
	}

	// Live "added"/"resolved" push from kashef_chat.approvals.notifications
	// (see that module's docstring for exactly which paths reliably trigger
	// "resolved" today). Always refreshes the badge; only re-renders the
	// currently-open approvals screen if it's actually showing something
	// this event could affect.
	function on_incoming_pending_approval(data) {
		refresh_approvals_badge();

		if (data.change === "added") {
			play_notification_cue("notification");
			show_kashef_toast({
				icon: "list-checks",
				message: __("{0} {1} needs your approval", [data.reference_doctype, data.reference_name]),
				onClick: () => open_approval_from_notification(data.reference_doctype, data.reference_name),
			});
		}

		if (state.view !== "approvals") return;

		if (data.change === "added" && state.approvals.screen === "list") {
			render_approvals_list();
		} else if (data.change === "resolved") {
			if (state.approvals.screen === "list") {
				render_approvals_list();
			} else if (
				state.approvals.screen === "detail" &&
				state.approvals.current_doctype === data.reference_doctype &&
				state.approvals.current_docname === data.reference_name
			) {
				load_approval_detail();
			}
		}
	}

	function open_approval_from_notification(doctype, docname) {
		open_panel();
		open_approval_detail(doctype, docname);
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
			$msg.append(build_user_actions(text || "", index, attachments));
		} else if (role === "assistant" && typeof index === "number") {
			$msg.append(build_assistant_actions(text || "", index));
		}

		$target.append($msg);
		fit_panel_to_message_content($msg);
		return $msg;
	}

	// ------------------------------------------------------------ msg actions

	// Action row under a user (sent) message -- same wording, discards the
	// assistant reply that followed it (and anything after) and asks the
	// agent loop to run again; a plain edit_and_resend with the text
	// unchanged already does exactly that, so it's reused as-is rather than
	// duplicating the truncate/re-render/API-call logic.
	function build_user_actions(originalText, index, attachments) {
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
			confirm_edit_message(index, originalText, attachments);
		});
		$row.find(".kashef-chat-edit-btn").on("click", (e) => {
			e.stopPropagation();
			start_edit_message(index, originalText, attachments);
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

	// Parses one <open_document ...> tag's attribute string into
	// {doctype, docname}, tolerating both the documented shape
	// (doctype="X" docname="Y", in either order) and a fallback shape
	// actually seen in real replies: a single name="Doctype/Docname"
	// attribute. Returns null if neither shape yields both parts.
	function parse_open_document_attrs(attrString) {
		const doctypeMatch = OPEN_DOC_DOCTYPE_ATTR_RX.exec(attrString);
		const docnameMatch = OPEN_DOC_DOCNAME_ATTR_RX.exec(attrString);
		if (doctypeMatch && docnameMatch && doctypeMatch[1] && docnameMatch[1]) {
			return { doctype: doctypeMatch[1], docname: docnameMatch[1] };
		}

		const nameMatch = OPEN_DOC_NAME_ATTR_RX.exec(attrString);
		const slash = nameMatch ? nameMatch[1].indexOf("/") : -1;
		if (slash > 0) {
			return { doctype: nameMatch[1].slice(0, slash), docname: nameMatch[1].slice(slash + 1) };
		}

		return null;
	}

	// Finds every <open_document> tag in the raw reply text, in order,
	// regardless of which attribute shape each one uses.
	function extract_open_documents(text) {
		const docs = [];
		const rx = new RegExp(OPEN_DOC_TAG_RX.source, "gi");
		let m;
		while ((m = rx.exec(text)) !== null) {
			const parsed = parse_open_document_attrs(m[1]);
			if (parsed) {
				docs.push({
					doctype: parsed.doctype,
					docname: parsed.docname,
					start: m.index,
					end: m.index + m[0].length,
				});
			}
		}
		return docs;
	}

	function render_rich_content($container, text) {
		let working = text;

		// Stripped (and rendered as a rich card, see below) before any other
		// processing -- these must never reach render_text_segment/render_table
		// as visible text, unlike everything else in this function which is
		// about *finding* content to render specially while leaving the rest
		// of the text alone.
		const openDocs = extract_open_documents(working);
		for (let i = openDocs.length - 1; i >= 0; i--) {
			working = working.slice(0, openDocs[i].start) + working.slice(openDocs[i].end);
		}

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
		let listBuf = [];

		const flushText = () => {
			if (textBuf.length) render_text_segment($container, textBuf.join("\n"));
			textBuf = [];
		};
		const flushTable = () => {
			if (tableBuf.length) render_table($container, tableBuf);
			tableBuf = [];
		};
		const flushList = () => {
			if (listBuf.length) render_list($container, listBuf);
			listBuf = [];
		};

		lines.forEach((line) => {
			const t = line.trim();
			const isTableLine = t.startsWith("|") && t.indexOf("|", 1) !== -1;
			const listItem = LIST_ITEM_RX.exec(t);
			if (isTableLine) {
				flushText();
				flushList();
				tableBuf.push(t);
			} else if (listItem) {
				flushText();
				flushTable();
				listBuf.push(listItem[1]);
			} else {
				flushTable();
				flushList();
				textBuf.push(line);
			}
		});
		flushText();
		flushTable();
		flushList();

		if (chart) render_chart($container, chart.json);

		// One or several documents -- always a compact reference row (or
		// rows), never a full card inline. The full map/signatures/action
		// bar experience lives only in the real Document Viewer screen,
		// reached by tapping a row (see render_document_list_card's own
		// comment for why this covers the single-document case too now).
		if (openDocs.length) {
			render_document_list_card($container, openDocs);
		}
	}

	// ------------------------------------------------------ inline document card

	// Document references in chat (whether one <open_document> tag or
	// several) render ONLY a compact reference row -- never the full
	// map/signatures/action-bar card inline. Tapping a row navigates to the
	// exact same Document Viewer screen the Pending Approvals list already
	// uses (open_approval_detail/render_approval_detail, a full screen-swap
	// via show_view -- see build_panel()'s SECONDARY_VIEWS wiring), instead
	// of expanding a second card in place. This used to render a full rich
	// card directly in the chat bubble; that path is gone entirely now,
	// not just for the multi-document case -- rendering it inline was the
	// actual bug (documents "stacking" in the chat scroll), and a single
	// document doing the same thing inline was just a smaller version of
	// the identical problem, not a different, acceptable case.
	function render_document_list_card($container, docs) {
		const $card = $('<div class="kashef-chat-doc-list-card"></div>');
		docs.forEach((doc) => $card.append(build_document_list_row(doc.doctype, doc.docname)));
		$container.append($card);
	}

	function build_document_list_row(doctype, docname) {
		const $row = $('<div class="kashef-chat-history-row kashef-chat-doc-list-row"></div>');
		const $icon = $('<div class="kashef-chat-doc-card-icon"></div>').html(frappe.utils.icon("file-text", "sm"));
		const $main = $('<div class="kashef-chat-history-row-main"></div>');
		$('<div class="kashef-chat-history-row-title"></div>').text(docname).appendTo($main);
		$('<div class="kashef-chat-doc-list-row-subtitle"></div>').text(doctype).appendTo($main);
		const $status = $('<span class="kashef-chat-doc-card-status"></span>');
		$row.append($icon, $main, $status);

		// Doctypes declared through the kashef_chat_open_in_desk hook open their
		// real Desk form; the generic viewer would offer Save/Submit and show
		// header fields only.
		const open_in_desk = ((state.settings && state.settings.open_in_desk_doctypes) || []).includes(doctype);
		$row.on("click", () => (open_in_desk ? frappe.set_route("Form", doctype, docname) : open_approval_detail(doctype, docname, { from: "chat" })));

		frappe
			.call({ method: "kashef_chat.api.approvals.get_document_summary", args: { doctype, docname } })
			.then((r) => {
				const summary = r.message || {};
				if (!summary.workflow_state) {
					$status.remove();
					return;
				}
				const category = classify_workflow_state(summary.workflow_state);
				$status
					.attr("class", "kashef-chat-doc-card-status kashef-chat-doc-card-status-" + category)
					.text(summary.workflow_state);
			})
			.catch(() => $status.remove());

		return $row;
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

	// "- item", "* item" or "• item" (not "**bold**"). Tools and replies use
	// simple lists; shown as plain text the dash landed oddly in RTL replies.
	const LIST_ITEM_RX = /^(?:[-•]|\*(?!\*))\s+(.+)$/;

	// Direction per item from its own text (an Arabic item is rtl even when it
	// starts with a Latin document name), as an HTML attribute -- rtlcss flips
	// CSS direction, not attributes.
	function render_list($container, items) {
		const has_rtl = (text) => [...text].some((ch) => {
			const cp = ch.codePointAt(0);
			return cp >= RTL_RANGE[0] && cp <= RTL_RANGE[1];
		});
		const dir = items.some(has_rtl) ? "rtl" : "ltr";
		const $ul = $('<ul class="kashef-chat-list"></ul>').attr("dir", dir);
		items.forEach((item) => {
			const $li = $("<li></li>").attr("dir", has_rtl(item) ? "rtl" : dir);
			render_text_with_links($li, item);
			$ul.append($li);
		});
		$container.append($ul);
	}

	function render_text_with_links($parent, text) {
		if (!text) return;

		// open_document tags are handled entirely upstream now (extracted and
		// stripped in render_rich_content, rendered as a compact reference
		// row -- see render_document_list_card) -- this only ever sees
		// **bold** spans by the time it runs. Still built from text nodes /
		// .text(), never raw HTML, so this stays safe against injection
		// regardless of what the LLM's reply contains.
		const matches = [];
		const boldRx = new RegExp(BOLD_RX.source, "g");
		let m;
		while ((m = boldRx.exec(text)) !== null) {
			matches.push({ index: m.index, length: m[0].length, text: m[1] });
		}

		let lastIndex = 0;
		matches.forEach((match) => {
			if (match.index < lastIndex) return; // overlapping match, skip
			const before = text.slice(lastIndex, match.index);
			if (before) $parent.append(document.createTextNode(before));
			$parent.append($("<strong>").text(match.text));
			lastIndex = match.index + match.length;
		});
		const rest = text.slice(lastIndex);
		if (rest) $parent.append(document.createTextNode(rest));
	}

	const SEP_ROW_RX = /^[|\-:\s]+$/;

	// Arabic-Indic digits (٠-٩, U+0660-U+0669) map 1:1 onto ASCII 0-9 by code
	// point order -- Number() only understands ASCII digits, so a numeric
	// column written with Arabic-Indic numerals would otherwise fail this
	// check and silently lose its numeric column styling (right-align,
	// monospace, and the RTL sign-direction fix above).
	function is_numeric_cell(s) {
		const cleaned = (s || "")
			.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
			.replace(/[,،%٪\s]/g, "")
			.trim();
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
		dataRows.forEach((row, rowIndex) => {
			if (row.length !== colCount) {
				// A genuine header/row count mismatch (as opposed to a shifted-
				// but-same-count row, which this can't detect -- that's a model
				// formatting mistake, addressed in the system prompt instead).
				// Flagged rather than silently zipped: padding/truncating below
				// still renders something usable, but a mismatch here means the
				// model's own markdown was malformed and is worth knowing about.
				console.error(
					"[kashef_chat] table row/header count mismatch -- row " +
						rowIndex +
						" has " +
						row.length +
						" cell(s), header has " +
						colCount +
						". Row:",
					row,
					"Headers:",
					headers
				);
			}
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
			const chart = frappe.utils.make_chart($wrap.get(0), {
				title: data.title || "",
				data: { labels, datasets },
				type,
				height: 220,
				colors,
				// frappe-charts' own built-in legend (rendered as a
				// "chart-legend" <g> of SVG <text> under the pie) truncates
				// every label to a hard-coded 18 characters via an internal,
				// non-configurable slice -- confirmed live in a sandbox
				// render of frappe-charts itself: the same labels produce the
				// exact same truncated text at container widths of 300px and
				// 1200px alike, so no amount of auto-grow (the fix that does
				// work for bar/line, below) can ever change it. Its only
				// public on/off switch, config.truncateLegends, isn't a fix
				// either: flipping it off renders full-length labels into
				// the same fixed, non-configurable 150px-per-column grid the
				// library lays legend entries out in internally, which then
				// makes typical supplier-name-length labels overlap the next
				// column whenever more than one entry shares a row -- and
				// more container width makes that worse, not better, by
				// fitting more 150px columns per row. render_pie_legend()
				// below already renders Kashef's own separate legend/list
				// right under the chart with the full, untruncated labels,
				// so the simplest correct fix is to not render frappe-charts'
				// broken, unfixable-via-width one at all for pies.
				showLegend: type !== "pie",
			});
			// Kept for fit_chart_wrap()/redraw_chart(): frappe-charts' own
			// ResizeObserver is meant to redraw this automatically whenever
			// $wrap's size changes, but that wasn't reliably observed in
			// practice once the panel later auto-grows for this chart -- so
			// the instance is redrawn explicitly instead of trusting that.
			// chart_type/category_count are read back by is_chart_cramped()
			// (pie charts aren't width-cramped by data-point count the way
			// bar/line are -- see there).
			$wrap.data("kashef-chart-instance", chart);
			$wrap.data("kashef-chart-type", type);
			$wrap.data("kashef-chart-category-count", labels.length);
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
