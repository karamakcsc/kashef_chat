// A fresh install ships the Providers rows without keys (INSTALL.md): say
// which enabled rows still need one. A Password field holds asterisks when it
// is set, so the form can tell without loading any key.
//
// Default Provider and File Reading Provider are Autocomplete fields offering
// the provider_name of the rows in the Providers table below, unsaved rows
// included; the value saved is the name, as before (get_provider_row looks
// rows up by name). Form only: nothing in the chat or file reading changes.
frappe.ui.form.on("Kashef Chat Settings", {
	refresh(frm) {
		kashef_chat_key_warning(frm);
		kashef_chat_provider_choices(frm);
	},
	providers_on_form_rendered(frm) {
		kashef_chat_key_warning(frm);
	},
	providers_add(frm) {
		kashef_chat_provider_choices(frm);
	},
	providers_remove(frm) {
		kashef_chat_provider_choices(frm);
	},
	after_save(frm) {
		kashef_chat_key_warning(frm);
		kashef_chat_provider_choices(frm);
	},
});

frappe.ui.form.on("Kashef Chat Provider", {
	provider_name(frm) {
		kashef_chat_provider_choices(frm);
	},
	provider_type(frm) {
		kashef_chat_provider_choices(frm);
	},
	model(frm) {
		kashef_chat_provider_choices(frm);
	},
	is_enabled(frm) {
		kashef_chat_provider_choices(frm);
	},
});

function kashef_chat_provider_choices(frm) {
	const seen = new Set();
	const data = [];
	(frm.doc.providers || []).forEach((r) => {
		const name = (r.provider_name || "").trim();
		if (!name || seen.has(name)) return;
		seen.add(name);
		data.push({
			value: name,
			label: name,
			description: [r.provider_type, r.model, r.is_enabled ? "" : __("disabled")].filter(Boolean).join(" · "),
		});
	});
	["default_provider", "file_reading_provider"].forEach((field) => {
		const control = frm.fields_dict[field];
		if (!control) return;
		control.df.options = data;
		if (control.set_data) control.set_data(data);
	});
}

function kashef_chat_needs_key(row) {
	// Same rule as llm/factory.needs_key: a Custom endpoint may take no key.
	return row.provider_type !== "Custom" || !row.base_url;
}

function kashef_chat_key_warning(frm) {
	const missing = (frm.doc.providers || [])
		.filter((r) => r.is_enabled && kashef_chat_needs_key(r) && !r.api_key)
		.map((r) => r.provider_name);
	frm.dashboard.clear_headline();
	if (!missing.length) return;
	const names = missing.map((n) => frappe.utils.escape_html(n)).join("، ");
	frm.dashboard.set_headline_alert(
		`<div>أضف API key لـ ${names} بـ Providers تحت. — ${__("Add an API key for {0} in the Providers table below.", [names])}</div>`,
		"red"
	);
}
