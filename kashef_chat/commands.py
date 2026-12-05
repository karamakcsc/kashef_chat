"""bench --site <site> kashef-check-defaults: compare a site's settings with
the defaults its Kashef apps ship (the `kashef_defaults` hook). Read only."""

import click
from frappe.commands import get_site, pass_context


@click.command("kashef-check-defaults")
@click.option("--all", "show_all", is_flag=True, help="Also list the settings that match.")
@pass_context
def kashef_check_defaults(context, show_all=False):
	import frappe

	from kashef_chat.setup.defaults import check_site

	site = get_site(context)
	frappe.init(site=site)
	frappe.connect()
	try:
		rows = check_site()
	finally:
		frappe.destroy()
	shown = [r for r in rows if show_all or r[5] != "same"]
	for app, kind, name, site_value, default, status in shown:
		sv, dv = _short(site_value), _short(default)
		click.echo(f"{status:<12} {app:<22} {kind:<18} {name:<34} site={sv:<28} default={dv}")
	same = sum(1 for r in rows if r[5] == "same")
	click.echo(f"{len(rows)} checked, {same} same, {len(rows) - same} not the default (secrets are never compared).")


def _short(v):
	s = "" if v is None else str(v).replace("\n", " ")
	return s if len(s) <= 40 else s[:37] + "..."


commands = [kashef_check_defaults]
