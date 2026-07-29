// Registers the "Kashef Chat Chart" Dashboard Chart Source. Read and eval'd
// by Frappe's own dashboard_chart_source.get_config() the first time a
// chart_type="Custom" Dashboard Chart with source="Kashef Chat Chart" is
// opened (see frappe/public/js/frappe/widgets/chart_widget.js::get_settings).
frappe.dashboards.chart_sources["Kashef Chat Chart"] = {
	method: "kashef_chat.api.dashboard_chart_source.get_saved_chart_data",
	filters: [],
};
