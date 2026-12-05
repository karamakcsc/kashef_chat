// A fresh install ships the Providers rows without keys (INSTALL.md): say
// which enabled rows still need one. A Password field holds asterisks when it
// is set, so the form can tell without loading any key.
frappe.ui.form.on("Kashef Chat Settings", {
	refresh(frm) {
		kashef_chat_key_warning(frm);
	},
	providers_on_form_rendered(frm) {
		kashef_chat_key_warning(frm);
	},
	after_save(frm) {
		kashef_chat_key_warning(frm);
	},
});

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
