app_name = "kashef_chat"
app_title = "Kashef Chat"
app_publisher = "KCSC"
app_description = "AI chat assistant for Frappe Desk"
app_email = "claude@kcsc.com.jo"
app_license = "mit"

# Apps
# ------------------

# kashef_chat's tool-calling agent loop is built entirely on Frappe
# Assistant Core's in-process ToolRegistry (see integrations/fac_bridge.py)
# -- without it installed, `bench install-app kashef_chat` would succeed but
# every chat would silently run with zero tools available. Declaring it
# here makes `bench install-app kashef_chat` install it first automatically
# (it must already be fetched into the bench via `bench get-app
# https://github.com/buildswithpaul/Frappe_Assistant_Core` -- required_apps
# installs an already-present app, it doesn't fetch new source) instead of
# failing quietly at runtime. Written as org/repo so a missing app fails with
# "App frappe_assistant_core not in apps.txt" rather than Frappe guessing the
# frappe/ and erpnext/ GitHub orgs and raising a bare InvalidRemoteException,
# and so `bench get-app --resolve-deps` knows where to fetch it from.
required_apps = ["buildswithpaul/frappe_assistant_core"]

app_logo_url = "/assets/kashef_chat/icons/kashef-chat.svg"
app_home = "/desk/kashef-chat"

# The Apps menu (sidebar header) and the apps screen list only apps that
# declare this; without it the app is installed but missing from both. The
# route opens the "Kashef Chat" workspace (kashef_chat/workspace/), whose
# sidebar ships as kashef_chat/sidebar/ (frappe 16.6x) and
# workspace_sidebar/ (earlier 16.x). See INTEGRATION_NOTES ("Apps menu entry
# and desk navigation").
add_to_apps_screen = [
	{
		"name": app_name,
		"logo": app_logo_url,
		"title": app_title,
		"route": app_home,
		"has_permission": "kashef_chat.api.permission.has_app_permission",
	}
]

# Includes in <head>
# ------------------

# include js, css files in header of desk.html
app_include_css = "kashef_chat.bundle.css"
app_include_js = "kashef_chat.bundle.js"

# include js, css files in header of web template
# web_include_css = "/assets/kashef_chat/css/kashef_chat.css"
# web_include_js = "/assets/kashef_chat/js/kashef_chat.js"

# include custom scss in every website theme (without file extension ".scss")
# website_theme_scss = "kashef_chat/public/scss/website"

# include js, css files in header of web form
# webform_include_js = {"doctype": "public/js/doctype.js"}
# webform_include_css = {"doctype": "public/css/doctype.css"}

# include js in page
# page_js = {"page" : "public/js/file.js"}

# include js in doctype views
# doctype_js = {"doctype" : "public/js/doctype.js"}
# doctype_list_js = {"doctype" : "public/js/doctype_list.js"}
# doctype_tree_js = {"doctype" : "public/js/doctype_tree.js"}
# doctype_calendar_js = {"doctype" : "public/js/doctype_calendar.js"}

# Svg Icons
# ------------------
# include app icons in desk
# app_include_icons = "kashef_chat/public/icons.svg"

# Home Pages
# ----------

# application home page (will override Website Settings)
# home_page = "login"

# website user home page (by Role)
# role_home_page = {
# 	"Role": "home_page"
# }

# Generators
# ----------

# automatically create page for each record of this doctype
# website_generators = ["Web Page"]

# automatically load and sync documents of this doctype from downstream apps
# importable_doctypes = [doctype_1]

# Jinja
# ----------

# add methods and filters to jinja environment
# jinja = {
# 	"methods": "kashef_chat.utils.jinja_methods",
# 	"filters": "kashef_chat.utils.jinja_filters"
# }

# Installation
# ------------

# before_install = "kashef_chat.install.before_install"
# after_install = "kashef_chat.install.after_install"

# Fixtures
# --------

fixtures = [
	{"doctype": "Dashboard Chart Source", "filters": {"name": ["in", ["Kashef Chat Chart"]]}},
]

# Migration
# ------------

# Fill empty settings with the shipped defaults and add the missing Providers
# rows (no keys); never changes a value a site has (setup/defaults.py).
after_install = ["kashef_chat.setup.seed_defaults.apply_install_defaults"]
after_migrate = ["kashef_chat.setup.seed_defaults.apply_defaults"]

# Settings defaults per app, for setup/defaults.py and `bench kashef-check-defaults`.
kashef_defaults = ["kashef_chat.setup.default_settings.spec"]

# Uninstallation
# ------------

# before_uninstall = "kashef_chat.uninstall.before_uninstall"
# after_uninstall = "kashef_chat.uninstall.after_uninstall"

# Integration Setup
# ------------------
# To set up dependencies/integrations with other apps
# Name of the app being installed is passed as an argument

# before_app_install = "kashef_chat.utils.before_app_install"
# after_app_install = "kashef_chat.utils.after_app_install"

# Integration Cleanup
# -------------------
# To clean up dependencies/integrations with other apps
# Name of the app being uninstalled is passed as an argument

# before_app_uninstall = "kashef_chat.utils.before_app_uninstall"
# after_app_uninstall = "kashef_chat.utils.after_app_uninstall"

# Build
# ------------------
# To hook into the build process

# after_build = "kashef_chat.build.after_build"

# Desk Notifications
# ------------------
# See frappe.core.notifications.get_notification_config

# notification_config = "kashef_chat.notifications.get_notification_config"

# Permissions
# -----------
# Permissions evaluated in scripted ways

# Row-level visibility for the Collaborate feature's doctypes -- all grant
# the "All" role a broad DocType-level read/write/create (see their own
# .json permissions), narrowed per-row here, plus System Manager. See
# kashef_chat/collaborate/permissions.py. "Kashef Chat Direct Message" is
# the pre-room-model doctype, kept wired even though nothing writes to it
# anymore (see that module's docstring); the Room/Room Member/Message
# hooks are the room-based model that replaced it.
permission_query_conditions = {
	"Kashef Chat Direct Message": "kashef_chat.collaborate.permissions.direct_message_permission_query_conditions",
	"Kashef Chat Department Request": "kashef_chat.collaborate.permissions.department_request_permission_query_conditions",
	"Kashef Chat Room": "kashef_chat.collaborate.permissions.room_permission_query_conditions",
	"Kashef Chat Room Member": "kashef_chat.collaborate.permissions.room_member_permission_query_conditions",
	"Kashef Chat Message": "kashef_chat.collaborate.permissions.message_permission_query_conditions",
}

has_permission = {
	"Kashef Chat Direct Message": "kashef_chat.collaborate.permissions.direct_message_has_permission",
	"Kashef Chat Department Request": "kashef_chat.collaborate.permissions.department_request_has_permission",
	"Kashef Chat Room": "kashef_chat.collaborate.permissions.room_has_permission",
	"Kashef Chat Room Member": "kashef_chat.collaborate.permissions.room_member_has_permission",
	"Kashef Chat Message": "kashef_chat.collaborate.permissions.message_has_permission",
}

# Document Events
# ---------------
# Hook on document methods and events

# Pending Approvals notifications (see kashef_chat/approvals/notifications.py
# for the full story). Workflow Action's own on_update isn't a reliable
# completion trigger -- Frappe's workflow engine completes it via a raw
# query-builder update that bypasses the ORM/doc_events entirely -- so the
# real live "resolved" push comes from the "*" hooks below, which fire on
# every document with an active workflow (registered on the same three
# events Frappe core's own process_workflow_actions uses, so it's guaranteed
# to have already run by the time these fire -- see
# on_workflow_document_saved's own docstring for why).
doc_events = {
	"Workflow Action": {
		"after_insert": "kashef_chat.approvals.notifications.notify_new_pending_action",
		"on_update": "kashef_chat.approvals.notifications.notify_resolved_pending_action",
	},
	"*": {
		"on_update": "kashef_chat.approvals.notifications.on_workflow_document_saved",
		"on_cancel": "kashef_chat.approvals.notifications.on_workflow_document_saved",
		"on_update_after_submit": "kashef_chat.approvals.notifications.on_workflow_document_saved",
	},
}

# Scheduled Tasks
# ---------------

# scheduler_events = {
# 	"all": [
# 		"kashef_chat.tasks.all"
# 	],
# 	"daily": [
# 		"kashef_chat.tasks.daily"
# 	],
# 	"hourly": [
# 		"kashef_chat.tasks.hourly"
# 	],
# 	"weekly": [
# 		"kashef_chat.tasks.weekly"
# 	],
# 	"monthly": [
# 		"kashef_chat.tasks.monthly"
# 	],
# }

# Testing
# -------

# before_tests = "kashef_chat.install.before_tests"

# Extend DocType Class
# ------------------------------
#
# Specify custom mixins to extend the standard doctype controller.
# extend_doctype_class = {
# 	"Task": "kashef_chat.custom.task.CustomTaskMixin"
# }

# Overriding Methods
# ------------------------------
#
# override_whitelisted_methods = {
# 	"frappe.desk.doctype.event.event.get_events": "kashef_chat.event.get_events"
# }
#
# each overriding function accepts a `data` argument;
# generated from the base implementation of the doctype dashboard,
# along with any modifications made in other Frappe apps
# override_doctype_dashboards = {
# 	"Task": "kashef_chat.task.get_dashboard_data"
# }

# exempt linked doctypes from being automatically cancelled
#
# auto_cancel_exempted_doctypes = ["Auto Repeat"]

# Ignore links to specified DocTypes when deleting documents
# -----------------------------------------------------------

# ignore_links_on_delete = ["Communication", "ToDo"]

# Request Events
# ----------------
# before_request = ["kashef_chat.utils.before_request"]
# after_request = ["kashef_chat.utils.after_request"]

# Job Events
# ----------
# before_job = ["kashef_chat.utils.before_job"]
# after_job = ["kashef_chat.utils.after_job"]

# User Data Protection
# --------------------

# user_data_fields = [
# 	{
# 		"doctype": "{doctype_1}",
# 		"filter_by": "{filter_by}",
# 		"redact_fields": ["{field_1}", "{field_2}"],
# 		"partial": 1,
# 	},
# 	{
# 		"doctype": "{doctype_2}",
# 		"filter_by": "{filter_by}",
# 		"partial": 1,
# 	},
# 	{
# 		"doctype": "{doctype_3}",
# 		"strict": False,
# 	},
# 	{
# 		"doctype": "{doctype_4}"
# 	}
# ]

# Authentication and authorization
# --------------------------------

# auth_hooks = [
# 	"kashef_chat.auth.validate"
# ]

# Automatically update python controller files with type annotations for this app.
# export_python_type_annotations = True

# default_log_clearing_doctypes = {
# 	"Logging DocType Name": 30  # days to retain logs
# }

# Translation
# ------------
# List of apps whose translatable strings should be excluded from this app's translations.
# ignore_translatable_strings_from = []

