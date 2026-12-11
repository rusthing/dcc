import json
import tempfile
import threading
import unittest
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import migrate_msg_alert_rules as migrator


class ConditionConversionTests(unittest.TestCase):
    def assert_rule(self, op, params, expected):
        kind, actual = migrator.normal_rule_from_alert(op, params)
        self.assertEqual(kind, 2)
        self.assertEqual(actual, expected)

    def test_comparison_is_inverted(self):
        cases = [
            ("gt", [10], {"op": "lte", "valueType": "number", "value": "10"}),
            ("gte", [10], {"op": "lt", "valueType": "number", "value": "10"}),
            ("lt", [10], {"op": "gte", "valueType": "number", "value": "10"}),
            ("lte", [10], {"op": "gt", "valueType": "number", "value": "10"}),
            ("eq", [0], {"op": "ne", "valueType": "number", "value": "0"}),
            ("ne", [0], {"op": "eq", "valueType": "number", "value": "0"}),
        ]
        for op, params, expected in cases:
            with self.subTest(op=op):
                self.assert_rule(op, params, expected)

    def test_outside_range_becomes_normal_closed_range(self):
        self.assert_rule(
            "outside_range",
            [10, 20],
            {"op": "between", "valueType": "number", "min": "10", "max": "20"},
        )
        self.assert_rule(
            "outside_range",
            [20, 10],
            {"op": "between", "valueType": "number", "min": "10", "max": "20"},
        )

    def test_ranges_that_cannot_be_expressed_are_blocked(self):
        for op in ("within_range", "within_range_included", "outside_range_included"):
            with self.subTest(op=op), self.assertRaises(ValueError):
                migrator.normal_rule_from_alert(op, [10, 20])

    def test_missing_and_non_numeric_params_are_blocked(self):
        with self.assertRaises(ValueError):
            migrator.normal_rule_from_alert("gt", [])
        with self.assertRaises(ValueError):
            migrator.normal_rule_from_alert("gt", ["not-a-number"])


class IntervalAndCodeTests(unittest.TestCase):
    def test_interval_rounds_up_to_tick(self):
        value, issues = migrator.normalize_interval(45_000, 30_000, None)
        self.assertEqual(value, 60_000)
        self.assertEqual(issues[0]["code"], "INTERVAL_ROUNDED")

    def test_interval_below_tick_uses_tick(self):
        value, issues = migrator.normalize_interval(10_000, 30_000, None)
        self.assertEqual(value, 30_000)
        self.assertTrue(any(item["code"] == "INTERVAL_ROUNDED" for item in issues))

    def test_missing_interval_requires_explicit_default(self):
        value, issues = migrator.normalize_interval(None, 30_000, None)
        self.assertIsNone(value)
        self.assertEqual(issues[0]["severity"], "blocker")
        value, _ = migrator.normalize_interval(None, 30_000, 60_000)
        self.assertEqual(value, 60_000)

    def test_duplicate_codes_get_stable_unique_suffixes(self):
        counts = Counter({"DUP": 2})
        first, changed = migrator.make_code("DUP", "1001", counts)
        self.assertTrue(changed)
        second, changed = migrator.make_code(None, "1002", counts)
        self.assertTrue(changed)
        self.assertNotEqual(first, second)
        self.assertTrue(first.startswith("msg_alert_1001"))
        self.assertTrue(second.startswith("msg_alert_1002"))


class RuleConversionTests(unittest.TestCase):
    def setUp(self):
        self.rule = {
            "id": 1001,
            "alertPolicyId": 2001,
            "alertPointId": 3001,
            "groupId": 4001,
            "grafanaRuleUid": "rule-uid",
            "sourceId": 5001,
            "name": "PLC 状态异常",
            "code": "PLC_STATUS",
            "eventTypeCode": "PLC",
            "intervalMs": 30_000,
            "waitTime": "1m",
            "keepFiringFor": "2m",
            "isEnabled": True,
        }
        self.policy = {
            "id": 2001,
            "finalSql": "SELECT value FROM plc_status WHERE id = 'ws-k37'",
            "conditionTypeId": 6001,
        }
        self.grafana = {
            "uid": "rule-uid",
            "data": [
                {"refId": "A", "model": {"rawSql": self.policy["finalSql"]}},
                {
                    "refId": "C",
                    "model": {
                        "type": "threshold",
                        "expression": "A",
                        "conditions": [
                            {"type": "query", "evaluator": {"type": "gt", "params": [100]}}
                        ],
                    },
                },
            ],
            "noDataState": "Alerting",
            "execErrState": "Error",
            "for": "1m",
            "keepFiringFor": "2m",
            "isPaused": False,
            "notification_settings": {"receiver": "ops-mail"},
        }
        self.mapping = {"sources": {"5001": 9001}, "groups": {"point:3001": 8001}}

    def convert(self, **overrides):
        rule = dict(self.rule, **overrides)
        return migrator.convert_rule(
            rule,
            policies={"2001": self.policy},
            condition_types={},
            groups={},
            grafana=self.grafana,
            mapping=self.mapping,
            used_codes=Counter({"plc_status": 1}),
            tick_ms=30_000,
            default_interval_ms=None,
            severity=1,
            timeout_ms=10_000,
            sample_limit=20,
        )

    def test_ready_rule_uses_grafana_threshold_and_disabled_import(self):
        result = self.convert()
        self.assertEqual(result["status"], "ready", result["issues"])
        item = result["item"]
        self.assertEqual(item["datasourceId"], "9001")
        self.assertEqual(item["groupId"], "8001")
        self.assertFalse(item["enabled"])
        self.assertEqual(item["expectKind"], 2)
        self.assertEqual(json.loads(item["expectJson"])["op"], "lte")
        self.assertIn("msg_alert_rule:1001", item["remark"])
        self.assertEqual(result["alarmPolicyHints"]["debounceMs"], 60_000)
        self.assertEqual(result["alarmPolicyHints"]["holdMs"], 120_000)

    def test_group_by_is_blocked_for_manual_dimension_review(self):
        policy = dict(self.policy, finalSql="SELECT plc_id, value FROM plc_status GROUP BY plc_id, value")
        result = migrator.convert_rule(
            self.rule,
            policies={"2001": policy},
            condition_types={},
            groups={},
            grafana=None,
            mapping=self.mapping,
            used_codes=Counter({"plc_status": 1}),
            tick_ms=30_000,
            default_interval_ms=None,
            severity=1,
            timeout_ms=10_000,
            sample_limit=20,
        )
        self.assertEqual(result["status"], "blocked")
        self.assertIn("MULTI_SERIES_REVIEW", [x["code"] for x in result["issues"]])

    def test_missing_datasource_and_threshold_are_blockers(self):
        result = self.convert(sourceId=9999)
        codes = {x["code"] for x in result["issues"]}
        self.assertEqual(result["status"], "blocked")
        self.assertIn("DATASOURCE_UNMAPPED", codes)

    def test_grafana_macro_is_blocked(self):
        grafana = json.loads(json.dumps(self.grafana))
        grafana["data"][0]["model"]["rawSql"] = "SELECT value FROM t WHERE $__timeFilter(ts)"
        result = self.convert()
        # 当前 convert 接收的是完整 Grafana rule，因此直接替换后重跑。
        result = migrator.convert_rule(
            self.rule,
            policies={"2001": self.policy},
            condition_types={},
            groups={},
            grafana=grafana,
            mapping=self.mapping,
            used_codes=Counter({"plc_status": 1}),
            tick_ms=30_000,
            default_interval_ms=None,
            severity=1,
            timeout_ms=10_000,
            sample_limit=20,
        )
        self.assertEqual(result["status"], "blocked")
        self.assertIn("GRAFANA_MACRO", [x["code"] for x in result["issues"]])

    def test_deleted_rule_is_skipped(self):
        result = self.convert(isDeleted=True)
        self.assertEqual(result["status"], "skipped-deleted")


class LegacyConditionJsonTests(unittest.TestCase):
    """旧 msg 前端落库的 conditional_json 格式。"""

    def test_condition_code_with_conventional_value(self):
        raw = json.dumps(
            {
                "conditionTypeId": "1423446866502090753",
                "conditionName": "VALUE",
                "conditionCode": "ne",
                "fieldType": "varchar(20)",
                "hasConventionalValue": True,
                "conventionalValue": 1,
                "hasMinValue": False,
                "hasMaxValue": False,
            }
        )
        self.assertEqual(migrator.parse_legacy_condition_json(raw), ("ne", [1]))

    def test_min_max_range(self):
        raw = json.dumps(
            {
                "conditionCode": "outside_range",
                "hasMinValue": True,
                "minValue": 10,
                "hasMaxValue": True,
                "maxValue": 20,
                "hasConventionalValue": False,
            }
        )
        self.assertEqual(migrator.parse_legacy_condition_json(raw), ("outside_range", [10, 20]))

    def test_absent_values_are_not_guessed(self):
        raw = json.dumps({"conditionCode": "gt", "hasConventionalValue": False})
        self.assertIsNone(migrator.parse_legacy_condition_json(raw))


class GrafanaParsingTests(unittest.TestCase):
    def test_flatten_ruler_tree(self):
        payload = {
            "folder": [
                {
                    "name": "group",
                    "rules": [
                        {
                            "grafana_alert": {
                                "uid": "abc",
                                "title": "rule",
                                "data": [{"refId": "A"}],
                            }
                        }
                    ],
                }
            ]
        }
        rules = migrator.flatten_grafana_rules(payload)
        self.assertEqual(len(rules), 1)
        self.assertEqual(rules[0]["uid"], "abc")

    def test_extracts_unique_sql_and_evaluator(self):
        rule = {
            "uid": "abc",
            "data": [
                {"model": {"rawSql": "SELECT 1"}},
                {
                    "model": {
                        "evaluator": {"type": "lt", "params": [3]}
                    }
                },
            ],
            "for": "30s",
        }
        details = migrator.grafana_details(rule)
        self.assertEqual(details["sql"], "SELECT 1")
        self.assertEqual(details["threshold"], ("lt", [3]))


class FakeDccHandler(BaseHTTPRequestHandler):
    created = []
    draft_bodies = []

    def log_message(self, *args):
        pass

    def send_ro(self, extra):
        raw = json.dumps({"result": 1, "extra": extra}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path == "/dcc/check-item/list":
            self.send_ro(self.created)
        else:
            self.send_response(404)
            self.end_headers()

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length) or b"{}")
        if self.path == "/dcc/check-item/test-draft":
            self.draft_bodies.append(body)
            self.send_ro({"status": 0, "rowCount": 1, "durationMs": 3})
        elif self.path == "/dcc/check-item":
            if self.headers.get("X-User-Id") != "0" or body["enabled"] is not False:
                self.send_response(400)
                self.end_headers()
                return
            created = dict(body, id="99001", eventCode="dcc.check.99001")
            self.created.append(created)
            self.send_ro(created)
        else:
            self.send_response(404)
            self.end_headers()


class ApplyWorkflowTests(unittest.TestCase):
    def setUp(self):
        FakeDccHandler.created = []
        FakeDccHandler.draft_bodies = []
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), FakeDccHandler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.temp = tempfile.TemporaryDirectory()
        self.dir = Path(self.temp.name)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.temp.cleanup()

    def write_fixture(self):
        rule = {
            "id": 1001,
            "alertPolicyId": 2001,
            "alertPointId": 3001,
            "sourceId": 5001,
            "name": "单值规则",
            "code": "OLD_OK",
            "conditionList": [100],
            "intervalMs": 30000,
        }
        policy = {"id": 2001, "finalSql": "SELECT 1", "conditionTypeId": 6001}
        (self.dir / "input.json").write_text(
            json.dumps({"rules": [rule], "policies": [policy], "conditionTypes": [{"id": 6001, "code": "gt"}]}),
            encoding="utf-8",
        )
        (self.dir / "map.json").write_text(json.dumps({"sources": {"5001": 9001}}), encoding="utf-8")

    def run_tool(self):
        url = f"http://127.0.0.1:{self.server.server_port}"
        return migrator.main([
            "--input", str(self.dir / "input.json"),
            "--datasource-map", str(self.dir / "map.json"),
            "--output", str(self.dir / "report.json"),
            "--severity", "1",
            "--dcc-url", url,
            "--test-drafts",
            "--apply",
        ])

    def test_apply_is_idempotent_with_state(self):
        self.write_fixture()
        self.assertEqual(self.run_tool(), 0)
        self.assertEqual(len(FakeDccHandler.draft_bodies), 1)
        self.assertEqual(len(FakeDccHandler.created), 1)
        report = json.loads((self.dir / "report.json").read_text())
        self.assertEqual(report["summary"]["migrated"], 1)
        state = json.loads((self.dir / "report.json.state.json").read_text())
        self.assertEqual(state["completed"]["1001"]["id"], "99001")

        self.assertEqual(self.run_tool(), 0)
        self.assertEqual(len(FakeDccHandler.created), 1, "第二次执行不得重复新增")
        report = json.loads((self.dir / "report.json").read_text())
        self.assertEqual(report["summary"]["migrated"], 1)


class SqlProjectionTests(unittest.TestCase):
    def test_keeps_only_condition_column(self):
        sql = "SELECT NAME, TITLE, CAST(VALUE AS DECIMAL(10, 2)) AS VALUE FROM PLC_STATUS WHERE (NAME = 'x' AND TITLE = 'y')"
        self.assertEqual(
            migrator.project_select_list(sql, "VALUE"),
            "SELECT CAST(VALUE AS DECIMAL(10, 2)) AS VALUE FROM PLC_STATUS WHERE (NAME = 'x' AND TITLE = 'y')",
        )

    def test_commas_inside_parentheses_are_not_split(self):
        sql = "SELECT COALESCE(a, b) AS v, c FROM t WHERE x = 1"
        self.assertEqual(migrator.project_select_list(sql, "v"), "SELECT COALESCE(a, b) AS v FROM t WHERE x = 1")

    def test_unknown_column_or_single_column_is_left_alone(self):
        self.assertIsNone(migrator.project_select_list("SELECT a, b FROM t", "value"))
        self.assertIsNone(migrator.project_select_list("SELECT a FROM t", "a"))

    def test_condition_column_comes_from_conditional_json(self):
        raw = json.dumps({"conditionCode": "ne", "conditionName": "VALUE", "conventionalValue": 1})
        self.assertEqual(migrator.legacy_condition_column(raw), "VALUE")

    def test_decimal_cast_becomes_text(self):
        sql = "SELECT CAST(VALUE AS DECIMAL(10, 2)) AS VALUE FROM PLC_STATUS WHERE NAME = 'x'"
        self.assertEqual(
            migrator.cast_condition_to_text(sql),
            ("SELECT CAST(VALUE AS TEXT) AS VALUE FROM PLC_STATUS WHERE NAME = 'x'", 1),
        )

    def test_text_sql_is_left_alone(self):
        sql = "SELECT CAST(VALUE AS TEXT) FROM t"
        self.assertEqual(migrator.cast_condition_to_text(sql), (sql, 0))


class RealSchemaInputTests(unittest.TestCase):
    """按旧库真实列名（snake_case）跑完整 CLI。

    --source-dsn 走 psycopg2 的 RealDictCursor，拿到的就是 DDL 里的原名；这里
    用同一批列名构造输入，确保「字段名归一化 + 阈值回退 + 映射」在真实形态下成立。
    """

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.dir = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def write_input(self, rules):
        payload = {
            "msg_alert_rule": rules,
            "msg_alert_policy": [
                {
                    "id": 2001,
                    "final_sql": "SELECT value FROM plc_status WHERE id = 'ws-k37'",
                    "condition_type_id": 6001,
                }
            ],
            "msg_condition_type": [{"id": 6001, "code": "gt"}],
            "msg_alert_group": [{"id": 4001, "name": "默认组", "interval_ms": 60_000}],
            "msg_alert_point": [{"id": 3001, "name": "PLC 报警点"}],
        }
        path = self.dir / "input.json"
        path.write_text(json.dumps(payload), encoding="utf-8")
        (self.dir / "map.json").write_text(
            json.dumps(
                {
                    "sources": {"5001": {"datasourceId": "9001", "severity": 2}},
                    "groups": {"point:3001": "8001"},
                }
            ),
            encoding="utf-8",
        )
        return path

    def base_rule(self, **overrides):
        rule = {
            "id": 1001,
            "alert_policy_id": 2001,
            "alert_point_id": 3001,
            "contact_point_id": None,
            "grafana_rule_uid": None,
            "source_id": 5001,
            "name": "PLC 状态异常",
            "code": "PLC_STATUS",
            "event_type_code": "PLC",
            "keep_firing_for": "2m",
            "wait_time": "1m",
            "no_data_state_dic": 0,
            "exec_err_state_dic": 2,
            "remark": "旧备注",
            "is_enabled": True,
            "is_deleted": False,
            "interval_ms": 30_000,
            "group_id": 4001,
            "conditional_json": json.dumps({"evaluator": {"type": "gt", "params": [5]}}),
        }
        rule.update(overrides)
        return rule

    def run_tool(self, input_path):
        return migrator.main(
            [
                "--input", str(input_path),
                "--datasource-map", str(self.dir / "map.json"),
                "--output", str(self.dir / "report.json"),
            ]
        )

    def test_snake_case_rows_convert_without_grafana(self):
        input_path = self.write_input([self.base_rule(), self.base_rule(id=1002, is_deleted=True)])
        self.assertEqual(self.run_tool(input_path), 0)

        report = json.loads((self.dir / "report.json").read_text(encoding="utf-8"))
        self.assertFalse(report["grafanaConnected"])
        self.assertEqual(
            report["summary"],
            {
                "total": 2,
                "ready": 1,
                "blocked": 0,
                "testFailed": 0,
                "applyFailed": 0,
                "migrated": 0,
                "skippedDeleted": 1,
            },
        )

        ready = report["rules"][0]
        self.assertEqual(ready["status"], "ready", ready["issues"])
        self.assertEqual(ready["conditionSource"], "conditionalJson")
        item = ready["item"]
        self.assertEqual(item["datasourceId"], "9001")
        self.assertEqual(item["groupId"], "8001")
        self.assertEqual(item["severity"], 2, "映射里的 severity 应覆盖缺省值")
        self.assertEqual(item["intervalMs"], 30_000)
        self.assertFalse(item["enabled"])
        self.assertEqual(json.loads(item["expectJson"]), {"op": "lte", "valueType": "number", "value": "5"})
        self.assertIn("msg_alert_rule:1001", item["remark"])
        self.assertEqual(ready["alarmPolicyHints"]["debounceMs"], 60_000)
        self.assertEqual(ready["alarmPolicyHints"]["holdMs"], 120_000)


if __name__ == "__main__":
    unittest.main()
