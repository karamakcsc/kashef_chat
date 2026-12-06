"""Pure tests of the install-time defaults (setup/defaults.py,
setup/default_settings.py) and of the missing-key message (llm/factory.py).
No site: the rules are plain functions, and a small in-memory Single stands
in for the database to check that applying twice equals applying once."""

import json
import os
import unittest
from unittest import mock

import frappe

from kashef_chat.llm import factory
from kashef_chat.setup import default_settings as ds
from kashef_chat.setup import defaults as d

TYPES = {"enable_chat": "Check", "max_agent_iterations": "Int", "file_reading_provider": "Data", "system_prompt": "Code"}


class Single:
	"""A Single in memory: `stored` is what tabSingles holds, `tables` the child rows."""

	def __init__(self, stored=None, tables=None):
		self.stored = dict(stored or {})
		self.tables = {k: [dict(r) for r in v] for k, v in (tables or {}).items()}

	def apply(self, spec, types, install=True):
		"""install=True: after_install or the v0_5 patch; False: a migrate."""
		changed = []
		for table, t in spec.get("tables", {}).items():
			if t.get("install_only") and not install:
				continue
			rows = self.tables.setdefault(table, [])
			for row in d.rows_to_add(rows, t["rows"], t["key"], t.get("mode", "missing")):
				rows.append(row)
				changed.append(row[t["key"]])
		todo = d.missing_fields(self.stored, spec["fields"], types, spec.get("keep_empty", ()))
		refs = spec.get("row_refs") or {}
		todo = d.drop_dangling(todo, refs, {f: {r[ref["key"]] for r in self.tables.get(ref["table"], [])} for f, ref in refs.items()})
		for field, value in todo.items():
			self.stored[field] = value
			changed.append(field)
		return changed


def chat_spec():
	return ds.spec()[0]


class TestFillRules(unittest.TestCase):
	def test_an_empty_single_takes_every_default(self):
		s = Single()
		s.apply(chat_spec(), TYPES)
		for field, value in ds.CHAT_FIELDS.items():
			self.assertEqual(s.stored[field], value)
		self.assertEqual([r["provider_name"] for r in s.tables["providers"]], ["gpt-5-mini", "OpenAI File Reader", "Claude Reader"])

	def test_values_a_site_set_are_never_changed(self):
		s = Single(
			stored={"enable_chat": 0, "max_agent_iterations": 7, "file_reading_provider": "", "system_prompt": "my own"},
			tables={"providers": [{"provider_name": "Claude Reader", "provider_type": "Anthropic", "model": "claude-x", "is_enabled": 0}]},
		)
		s.apply(chat_spec(), TYPES)
		self.assertEqual(s.stored["enable_chat"], 0)  # a Check stored as 0 is a choice
		self.assertEqual(s.stored["max_agent_iterations"], 7)
		self.assertEqual(s.stored["system_prompt"], "my own")
		self.assertEqual(s.stored["file_reading_provider"], "")  # keep_empty: empty = the chat's provider
		claude = [r for r in s.tables["providers"] if r["provider_name"] == "Claude Reader"]
		self.assertEqual(claude, [{"provider_name": "Claude Reader", "provider_type": "Anthropic", "model": "claude-x", "is_enabled": 0}])

	def test_a_field_added_later_or_stored_empty_is_filled(self):
		s = Single(stored={"enable_chat": 1, "system_prompt": ""})
		changed = s.apply(chat_spec(), TYPES)
		self.assertIn("system_prompt", changed)
		self.assertIn("max_agent_iterations", changed)  # never stored
		self.assertNotIn("enable_chat", changed)

	def test_providers_come_without_a_key_and_existing_rows_stay(self):
		wanted = [*ds.PROVIDERS, {"provider_name": "x", "api_key": "sk-should-never-ship", "whisper_api_key": "y"}]
		add = d.rows_to_add([{"provider_name": "gpt-5-mini", "model": "mine"}], wanted, "provider_name")
		self.assertEqual([r["provider_name"] for r in add], ["OpenAI File Reader", "Claude Reader", "x"])
		for r in add:
			self.assertFalse([k for k in r if d.is_secret(k)])
		for r in ds.PROVIDERS:
			self.assertNotIn("api_key", r)

	def test_providers_are_added_at_install_only(self):
		s = Single(stored={"enable_chat": 1})
		s.apply(chat_spec(), TYPES, install=True)
		self.assertEqual(len(s.tables["providers"]), 3)
		# The site deletes Claude Reader on purpose: later migrates keep it deleted.
		s.tables["providers"] = [r for r in s.tables["providers"] if r["provider_name"] != "Claude Reader"]
		for _ in range(3):
			self.assertEqual(s.apply(chat_spec(), TYPES, install=False), [])
		self.assertNotIn("Claude Reader", [r["provider_name"] for r in s.tables["providers"]])

	def test_a_migrate_on_an_old_site_adds_no_rows_and_names_no_missing_row(self):
		# A site from before the defaults, before its v0_5 patch: no rows, so the
		# File Reading Provider default (a row name) is not filled either;
		# validate() would reject it and the migrate would fail.
		s = Single(stored={"enable_chat": 1})
		changed = s.apply(chat_spec(), TYPES, install=False)
		self.assertNotIn("providers", s.tables)
		self.assertNotIn("file_reading_provider", changed)
		self.assertIn("max_agent_iterations", changed)
		# The patch (install=True) then adds the rows and the name.
		changed = s.apply(chat_spec(), TYPES, install=True)
		self.assertIn("file_reading_provider", changed)
		self.assertEqual(s.stored["file_reading_provider"], "OpenAI File Reader")

	def test_the_patch_is_listed_once(self):
		path = os.path.join(os.path.dirname(os.path.dirname(__file__)), "patches.txt")
		with open(path, encoding="utf-8") as f:
			lines = [x.strip() for x in f]
		self.assertEqual(lines.count("kashef_chat.patches.v0_5.add_default_providers"), 1)

	def test_a_role_list_is_filled_only_while_empty(self):
		self.assertEqual(d.rows_to_add([], [{"role": "All"}], "role", "empty"), [{"role": "All"}])
		self.assertEqual(d.rows_to_add([{"role": "Accounts User"}], [{"role": "All"}], "role", "empty"), [])

	def test_running_twice_is_running_once(self):
		for start in (Single(), Single(stored={"enable_chat": 0}, tables={"providers": [{"provider_name": "gpt-5-mini"}]})):
			first = start.apply(chat_spec(), TYPES)
			snapshot = json.dumps([start.stored, start.tables], sort_keys=True)
			for _ in range(9):
				self.assertEqual(start.apply(chat_spec(), TYPES), [])
			self.assertEqual(json.dumps([start.stored, start.tables], sort_keys=True), snapshot)
			self.assertTrue(first)

	def test_secret_fields_are_never_filled_or_compared(self):
		types = {"whisper_api_key": "Password", "x_token": "Data"}
		self.assertEqual(d.missing_fields({}, {"whisper_api_key": "a", "x_token": "b"}, types), {})
		self.assertEqual(d.compare_values({}, {"whisper_api_key": "a"}, types), [])


class TestCompare(unittest.TestCase):
	def test_statuses(self):
		types = {"a": "Data", "b": "Int", "c": "Check", "m": "Data"}
		got = {f: st for f, _s, _d, st in d.compare_values({"a": "x", "b": "5", "c": 0, "m": ""}, {"a": "x", "b": 7, "c": 1, "m": "opus", "n": "new"}, types, keep_empty=("m",))}
		self.assertEqual(got, {"a": "same", "b": "different", "c": "different", "m": "kept empty", "n": "empty"})

	def test_loose_numbers(self):
		self.assertTrue(d.same_value("0.005", 0.005))
		self.assertTrue(d.same_value(1, "1"))
		self.assertTrue(d.same_value(None, ""))

	def test_rows(self):
		got = d.compare_rows([{**ds.PROVIDERS[0], "api_key": "****"}, {"provider_name": "mine"}], ds.PROVIDERS[:2], "provider_name")
		self.assertEqual([(k, st) for k, st, _ in got], [("gpt-5-mini", "same"), ("OpenAI File Reader", "missing"), ("mine", "site only")])


class TestDoctypeDefaultsAgree(unittest.TestCase):
	def test_permission_defaults_match_the_doctype(self):
		path = os.path.join(os.path.dirname(os.path.dirname(__file__)), "kashef_chat", "doctype", "kashef_chat_permissions", "kashef_chat_permissions.json")
		with open(path, encoding="utf-8") as f:
			fields = {x["fieldname"]: x.get("default") for x in json.load(f)["fields"]}
		for field, value in ds.PERMISSION_FIELDS.items():
			self.assertEqual(str(fields[field]), str(value), field)

	def test_provider_name_fields_are_autocomplete_not_link(self):
		# A Link would store the child row's hash name and break get_provider_row.
		path = os.path.join(os.path.dirname(os.path.dirname(__file__)), "kashef_chat", "doctype", "kashef_chat_settings", "kashef_chat_settings.json")
		with open(path, encoding="utf-8") as f:
			fields = {x["fieldname"]: x for x in json.load(f)["fields"]}
		for field in ("default_provider", "file_reading_provider"):
			self.assertEqual(fields[field]["fieldtype"], "Autocomplete", field)
		self.assertNotIn("default", fields["default_provider"])
		self.assertEqual(ds.CHAT_FIELDS["file_reading_provider"], "OpenAI File Reader")

	def test_the_shipped_prompt_is_the_default_prompt(self):
		from kashef_chat.default_system_prompt import DEFAULT_SYSTEM_PROMPT

		self.assertEqual(ds.CHAT_FIELDS["system_prompt"], DEFAULT_SYSTEM_PROMPT)

	def test_nothing_site_specific_ships(self):
		text = json.dumps(ds.spec(), ensure_ascii=False, default=str)
		for bad in ("kcsc.com.jo", "demo-reconcile", "sk-", "api_key\": \""):
			self.assertNotIn(bad, text.replace(ds.CHAT_FIELDS["system_prompt"], ""))


@mock.patch.object(factory, "_", lambda s: s)
class TestMissingKey(unittest.TestCase):
	def row(self, **kw):
		return frappe._dict({"provider_name": "Claude Reader", "provider_type": "Anthropic", "api_key": None, "base_url": None, "model": "m", **kw})

	def test_a_row_without_a_key_raises_a_message_in_both_languages(self):
		with self.assertRaises(factory.MissingAPIKey) as cm:
			factory.get_provider(self.row())
		msg = str(cm.exception)
		self.assertIn("أضف API key لـ Claude Reader بـ Kashef Chat Settings", msg)
		self.assertIn("Add an API key for Claude Reader in Kashef Chat Settings", msg)
		self.assertTrue(issubclass(factory.MissingAPIKey, frappe.ValidationError))

	def test_a_custom_endpoint_may_have_no_key(self):
		self.assertTrue(factory.has_key(self.row(provider_type="Custom", base_url="http://local:11434/v1")))
		self.assertFalse(factory.has_key(self.row(provider_type="OpenAI")))
		self.assertTrue(factory.has_key(self.row(api_key="********")))

	def test_the_chat_shows_the_message_itself(self):
		from kashef_chat.api import agent

		with mock.patch.object(agent, "_", lambda s: s):
			self.assertIn("Kashef Chat Settings", agent.friendly_error(factory.MissingAPIKey(factory.missing_key_message("gpt-5-mini"))))


if __name__ == "__main__":
	unittest.main()
