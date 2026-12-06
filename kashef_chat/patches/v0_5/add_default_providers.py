"""Once per site that had kashef_chat before the install-time defaults: add the
shipped Providers rows that are missing (no keys), and fill the empty settings.

New sites get the rows from after_install, and frappe marks this patch as done
when the app is installed. Migrate never adds the rows again, so a row a site
deletes later stays deleted (INTEGRATION_NOTES, "Install-time defaults")."""

from kashef_chat.setup.seed_defaults import apply_defaults


def execute():
	apply_defaults(install=True)
