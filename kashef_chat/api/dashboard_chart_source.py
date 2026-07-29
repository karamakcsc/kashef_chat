"""
Backing method for the "Kashef Chat Chart" Dashboard Chart Source (see
kashef_chat/dashboard_chart_source/kashef_chat_chart/kashef_chat_chart.js).

`chart_type = "Custom"` Dashboard Charts are NOT a "put arbitrary static data
in custom_options and it just renders" mechanism, despite that seeming like
the obvious reading of the field -- confirmed by reading
frappe/public/js/frappe/widgets/chart_widget.js::get_settings(): a Custom
chart looks up `frappe.dashboards.chart_sources[chart.source]` and, if not
already registered, fetches+evals the source's registered JS file via
`dashboard_chart_source.get_config`. Without a real `source` doctype record
und matching module folder, opening the chart throws (Dashboard Chart Source
"" doesn't exist). This module is the whitelisted method that source's JS
registers as its data-fetching `method` -- called by the widget the same way
a live query-backed chart would be, but since our chart data is a static
snapshot (not a live query), it's a pure passthrough of what was stored in
`custom_options` at save time, not a fresh computation.
"""

import json

import frappe


@frappe.whitelist()
def get_saved_chart_data(chart_name, filters=None, **kwargs):
	chart = frappe.get_doc("Dashboard Chart", chart_name)
	chart.check_permission("read")
	return json.loads(chart.custom_options or "{}")
