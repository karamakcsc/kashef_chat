frappe.ui.form.on("Kashef Chat Permissions", {
	refresh(frm) {
		render_assistant_status(frm);
	},
});

function render_assistant_status(frm) {
	const $wrapper = frm.get_field("erp_data_access_html").$wrapper;
	$wrapper.html('<div class="text-muted">' + __("Loading…") + "</div>");

	frappe.call({ method: "kashef_chat.kashef_chat.doctype.kashef_chat_permissions.kashef_chat_permissions.get_assistant_status" }).then((r) => {
		const data = r.message || {};
		const enabled = data.assistant_enabled_users || 0;
		const total = data.total_enabled_users || 0;

		$wrapper.empty();
		$(
			'<p>' +
				__("{0} of {1} users have Assistant Enabled.", [enabled, total]) +
				"</p>"
		).appendTo($wrapper);
		$('<button class="btn btn-default btn-sm"></button>')
			.text(__("Open Assistant Core Settings"))
			.on("click", () => frappe.set_route("Form", "Assistant Core Settings"))
			.appendTo($wrapper);
	});
}
