#!/usr/bin/env python3
"""将旧 msg/Grafana 报警规则盘点并转换为 DCC 检查项。

默认只生成 dry-run 报告，不连接 DCC 写入，也不修改 Grafana。报告不包含旧库
密码、Grafana Token 或数据源密码。只有显式传 --apply 才会逐条试跑并调用
DCC 新增接口；导入项始终为停用状态。

用法示例：
  python3 tools/migrate_msg_alert_rules.py \
    --input old-rules.json \
    --datasource-map datasource-map.json \
    --output migration-plan.json

  python3 tools/migrate_msg_alert_rules.py \
    --source-dsn 'postgresql://msg:***@old-db/msg' \
    --grafana-url 'https://grafana.example.com' \
    --datasource-map datasource-map.json \
    --output migration-plan.json \
    --test-drafts --dcc-url 'http://127.0.0.1:9000'
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sys
import urllib.error
import urllib.request
from collections import Counter
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any, Iterable

TOOL_VERSION = 1
DEFAULT_PREFIX = "msg_alert_"
SEVERITY_BY_NAME = {"general": 0, "minor": 1, "major": 2, "urgent": 3}


# ---------------------------------------------------------------------------
# 通用取值与输出
# ---------------------------------------------------------------------------


def norm_key(key: Any) -> str:
    return re.sub(r"[^a-z0-9]", "", str(key).lower())


def row_get(row: dict[str, Any], *names: str, default: Any = None) -> Any:
    """同时兼容数据库 snake_case、接口 camelCase 和导出时的大小写差异。"""
    if not isinstance(row, dict):
        return default
    def meaningful(value: Any) -> bool:
        return value is not None and not (isinstance(value, str) and not value.strip())

    for name in names:
        if name in row and meaningful(row[name]):
            return row[name]
    normalized = {norm_key(k): v for k, v in row.items()}
    for name in names:
        value = normalized.get(norm_key(name))
        if meaningful(value):
            return value
    return default


def as_text(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def as_bool(value: Any) -> bool | None:
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        return value
    text = str(value).strip().lower()
    if text in {"true", "1", "yes", "y", "paused"}:
        return True
    if text in {"false", "0", "no", "n", "running"}:
        return False
    return None


def as_int(value: Any) -> int | None:
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        return int(value)
    try:
        return int(value)
    except (TypeError, ValueError):
        try:
            return int(Decimal(str(value)))
        except (InvalidOperation, ValueError):
            return None


def ms_to_human(value: Any) -> str | None:
    text = as_text(value)
    if text is None:
        return None
    match = re.fullmatch(r"\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)\s*", text, re.I)
    if not match:
        return text
    number = Decimal(match.group(1))
    unit = match.group(2).lower()
    factor = {"ms": 1, "s": 1000, "m": 60_000, "h": 3_600_000, "d": 86_400_000}[unit]
    return str(int(number * factor))


def truncate(value: str, limit: int) -> str:
    return value if len(value) <= limit else value[: max(0, limit - 1)] + "…"


def issue(code: str, message: str, blocking: bool = False) -> dict[str, Any]:
    return {"severity": "blocker" if blocking else "warning", "code": code, "message": message}


def write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + ".tmp")
    temp.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(temp, path)


def load_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise SystemExit(f"文件不存在：{path}")
    except json.JSONDecodeError as exc:
        raise SystemExit(f"JSON 格式错误：{path}:{exc.lineno}:{exc.colno}: {exc.msg}")


# ---------------------------------------------------------------------------
# 旧库 / JSON 输入
# ---------------------------------------------------------------------------


def fetch_old_database(dsn: str) -> dict[str, list[dict[str, Any]]]:
    try:
        import psycopg2  # type: ignore
        from psycopg2.extras import RealDictCursor  # type: ignore
    except ImportError:
        raise SystemExit("读取 PostgreSQL 需要 psycopg2；也可以改用 --input 导入 JSON/CSV 转换后的 JSON。")

    try:
        conn = psycopg2.connect(dsn, connect_timeout=8)
        # 整个连接只读，避免迁移盘点误改旧库。
        conn.set_session(readonly=True, autocommit=True)
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            tables = {}
            for key, table in (
                ("rules", "msg_alert_rule"),
                ("policies", "msg_alert_policy"),
                ("conditionTypes", "msg_condition_type"),
                ("groups", "msg_alert_group"),
                ("points", "msg_alert_point"),
            ):
                cur.execute(f"SELECT * FROM {table}")
                tables[key] = [dict(row) for row in cur.fetchall()]
        conn.close()
        return tables
    except Exception as exc:
        raise SystemExit(f"读取旧 msg 库失败：{type(exc).__name__}: {exc}")


def normalize_input(payload: Any) -> dict[str, list[dict[str, Any]]]:
    if isinstance(payload, list):
        return {"rules": payload, "policies": [], "conditionTypes": [], "groups": [], "points": []}
    if not isinstance(payload, dict):
        raise SystemExit("--input 必须是规则数组，或包含 rules/policies/conditionTypes 的对象")

    result = {}
    for key in ("rules", "policies", "conditionTypes", "groups", "points"):
        aliases = {
            "rules": ("rules", "alertRules", "msg_alert_rule"),
            "policies": ("policies", "alertPolicies", "msg_alert_policy"),
            "conditionTypes": ("conditionTypes", "conditions", "msg_condition_type"),
            "groups": ("groups", "alertGroups", "msg_alert_group"),
            "points": ("points", "alertPoints", "msg_alert_point"),
        }[key]
        rows: Any = []
        for alias in aliases:
            if alias in payload:
                rows = payload[alias]
                break
        if rows is None:
            rows = []
        if not isinstance(rows, list):
            raise SystemExit(f"输入字段 {key} 必须是数组")
        result[key] = rows
    return result


def load_input_file(path: Path) -> dict[str, list[dict[str, Any]]]:
    payload = load_json(path)
    return normalize_input(payload)


# ---------------------------------------------------------------------------
# Grafana 实际规则
# ---------------------------------------------------------------------------


def http_json(
    method: str,
    url: str,
    *,
    headers: dict[str, str] | None = None,
    body: Any = None,
    timeout: float = 30.0,
) -> Any:
    request_headers = {"Accept": "application/json"}
    if headers:
        request_headers.update(headers)
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        request_headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, headers=request_headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read().decode("utf-8")
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {exc.code} {url}: {raw[:1500]}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"请求失败 {url}: {exc.reason}") from exc


def grafana_headers(token: str | None) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"} if token else {}


def flatten_grafana_rules(payload: Any) -> list[dict[str, Any]]:
    """兼容 provisioning 规则数组和 ruler 的按分组树结构。"""
    if isinstance(payload, list):
        return [row for row in payload if isinstance(row, dict)]
    if not isinstance(payload, dict):
        return []

    rules: list[dict[str, Any]] = []

    def walk(node: Any) -> None:
        if isinstance(node, list):
            for child in node:
                walk(child)
            return
        if not isinstance(node, dict):
            return
        alert = node.get("grafana_alert")
        if isinstance(alert, dict):
            merged = dict(node)
            merged.update(alert)
            rules.append(merged)
            return
        # provisioning 规则本身通常有 uid + data/title。
        if node.get("uid") and (node.get("data") is not None or node.get("title")):
            rules.append(node)
        for value in node.values():
            if isinstance(value, (dict, list)):
                walk(value)

    walk(payload)
    return rules


def load_grafana_rules(base_url: str, token: str | None) -> dict[str, dict[str, Any]]:
    base = base_url.rstrip("/")
    headers = grafana_headers(token)
    errors = []
    for path in ("/api/v1/provisioning/alert-rules", "/api/ruler/grafana/api/v1/rules"):
        try:
            payload = http_json("GET", base + path, headers=headers)
            rules = flatten_grafana_rules(payload)
            if rules:
                return {str(rule_get(rule, "uid", default="")): rule for rule in rules if rule_get(rule, "uid")}
            errors.append(f"{path} 返回 0 条规则")
        except RuntimeError as exc:
            errors.append(str(exc))
    raise SystemExit("读取 Grafana 规则失败：" + " | ".join(errors))


def deep_find(node: Any, predicate: Any) -> Iterable[dict[str, Any]]:
    if isinstance(node, list):
        for child in node:
            yield from deep_find(child, predicate)
    elif isinstance(node, dict):
        if predicate(node):
            yield node
        for value in node.values():
            if isinstance(value, (dict, list)):
                yield from deep_find(value, predicate)


def grafana_details(rule: dict[str, Any] | None) -> dict[str, Any]:
    if not rule:
        return {}

    sqls = []
    evaluators = []
    for model in deep_find(rule, lambda n: isinstance(n, dict)):
        raw_sql = row_get(model, "rawSql", "raw_sql")
        if raw_sql and str(raw_sql).strip():
            sqls.append(str(raw_sql).strip())
        evaluator = model.get("evaluator")
        if isinstance(evaluator, dict) and row_get(evaluator, "type"):
            evaluators.append(evaluator)

    distinct_sql = list(dict.fromkeys(sqls))
    thresholds = []
    for evaluator in evaluators:
        op = as_text(row_get(evaluator, "type"))
        params = row_get(evaluator, "params", default=[])
        if op and isinstance(params, list):
            thresholds.append((op, params))
    distinct_thresholds = list(dict.fromkeys((op, json.dumps(params, ensure_ascii=False)) for op, params in thresholds))

    return {
        "sql": distinct_sql[0] if len(distinct_sql) == 1 else None,
        "sqlCount": len(distinct_sql),
        "threshold": (distinct_thresholds[0][0], json.loads(distinct_thresholds[0][1]))
        if len(distinct_thresholds) == 1
        else None,
        # 条件出现次数不能按内容去重：两个相同 evaluator 仍是多条件组合。
        "thresholdCount": len(thresholds),
        "noDataState": as_text(row_get(rule, "noDataState", "no_data_state")),
        "execErrState": as_text(row_get(rule, "execErrState", "exec_err_state")),
        "for": as_text(row_get(rule, "for", "waitTime")),
        "keepFiringFor": as_text(row_get(rule, "keepFiringFor", "keep_firing_for")),
        "isPaused": row_get(rule, "isPaused", "paused"),
        "notificationSettings": row_get(rule, "notification_settings", "notificationSettings"),
        "intervalSeconds": as_int(row_get(rule, "intervalSeconds")),
        "ruleGroup": as_text(row_get(rule, "ruleGroup", "rule_group")),
        "folderUID": as_text(row_get(rule, "folderUID", "folder_uid")),
        "title": as_text(row_get(rule, "title")),
    }


# ---------------------------------------------------------------------------
# 数据源 / 分组配置
# ---------------------------------------------------------------------------


def load_mapping(path: Path | None) -> dict[str, Any]:
    if path is None:
        return {}
    value = load_json(path)
    if not isinstance(value, dict):
        raise SystemExit("数据源映射文件必须是 JSON 对象")
    return value


def lookup_source(mapping: dict[str, Any], source_id: Any, source_name: Any) -> dict[str, Any] | None:
    sources = mapping.get("sources", mapping)
    if not isinstance(sources, dict):
        return None
    candidates = [as_text(source_id), as_text(source_name)]
    for candidate in candidates:
        if candidate is None:
            continue
        value = sources.get(candidate)
        if value is None:
            continue
        if isinstance(value, (str, int)):
            return {"datasourceId": str(value)}
        if isinstance(value, dict):
            return value
    return None


def lookup_group(mapping: dict[str, Any], point_id: Any, group_id: Any) -> str | None:
    groups = mapping.get("groups")
    if not isinstance(groups, dict):
        return None
    for candidate in (f"point:{point_id}", f"group:{group_id}", as_text(point_id), as_text(group_id)):
        if candidate and candidate in groups and groups[candidate] is not None:
            return str(groups[candidate])
    return None


# ---------------------------------------------------------------------------
# 阈值与周期转换（核心纯函数，便于单测）
# ---------------------------------------------------------------------------


def normal_rule_from_alert(op: str, params: list[Any]) -> tuple[int, dict[str, Any]]:
    """把 Grafana 的「报警条件」反转成 DCC 的「正常条件」。

    返回 (expect_kind, expect_json)。无法用单一闭区间表达时抛 ValueError，
    由调用方转成人工处理项，而不是猜测边界。
    """
    normalized = op.strip().lower()

    def number(index: int = 0) -> str:
        if index >= len(params):
            raise ValueError(f"{op} 缺少阈值参数 #{index + 1}")
        raw = params[index]
        if raw is None or isinstance(raw, (dict, list)):
            raise ValueError(f"{op} 的阈值不是数字：{raw!r}")
        try:
            Decimal(str(raw))
        except InvalidOperation:
            raise ValueError(f"{op} 的阈值不是数字：{raw!r}")
        return str(raw)

    if normalized in {"gt", ">"}:
        return 2, {"op": "lte", "valueType": "number", "value": number()}
    if normalized in {"gte", ">="}:
        return 2, {"op": "lt", "valueType": "number", "value": number()}
    if normalized in {"lt", "<"}:
        return 2, {"op": "gte", "valueType": "number", "value": number()}
    if normalized in {"lte", "<="}:
        return 2, {"op": "gt", "valueType": "number", "value": number()}
    if normalized in {"eq", "="}:
        return 2, {"op": "ne", "valueType": "number", "value": number()}
    if normalized in {"ne", "!=", "<>"}:
        return 2, {"op": "eq", "valueType": "number", "value": number()}

    if normalized == "outside_range":
        low_text, high_text = number(0), number(1)
        low, high = Decimal(low_text), Decimal(high_text)
        if low > high:
            low, high = high, low
        # 旧字典把 outside_range 描述为严格在范围外报警，因此边界值正常，
        # 对应 DCC 的闭区间 [low, high]。
        return 2, {
            "op": "between",
            "valueType": "number",
            "min": str(low),
            "max": str(high),
        }

    if normalized in {"within_range", "within_range_included", "outside_range_included"}:
        raise ValueError(f"{op} 的正常区间在范围外或边界为开区间，不能直接映射为 DCC between")
    raise ValueError(f"暂不支持的 Grafana 条件类型：{op}")


def normalize_interval(
    raw_ms: Any,
    tick_ms: int,
    default_ms: int | None,
) -> tuple[int | None, list[dict[str, Any]]]:
    issues = []
    value = as_int(raw_ms)
    if value is None:
        if default_ms is None:
            return None, [issue("INTERVAL_MISSING", "旧规则和规则组都没有周期，且未显式提供 --default-interval-ms", True)]
        value = default_ms
        issues.append(issue("INTERVAL_DEFAULTED", f"周期缺失，按显式默认值 {value}ms 迁移"))
    if value <= 0:
        issues.append(issue("INTERVAL_INVALID", f"周期 {value}ms 必须大于 0", True))
        return value, issues
    if value < 1000:
        value = 1000
        issues.append(issue("INTERVAL_ROUNDED", "周期小于 DCC 下限 1000ms，已提升到 1000ms"))
    if value < tick_ms:
        value = tick_ms
        issues.append(issue("INTERVAL_ROUNDED", f"周期小于全局 tick，已提升到 {tick_ms}ms"))
    elif value % tick_ms:
        rounded = ((value + tick_ms - 1) // tick_ms) * tick_ms
        issues.append(issue("INTERVAL_ROUNDED", f"{value}ms 不是 {tick_ms}ms 的整数倍，已向上取整为 {rounded}ms"))
        value = rounded
    if value > 86_400_000:
        issues.append(issue("INTERVAL_TOO_LARGE", f"周期 {value}ms 超过 DCC 上限 86400000ms", True))
    return value, issues


def make_code(legacy_code: Any, old_id: str, used_codes: Counter[str]) -> tuple[str, bool]:
    original = as_text(legacy_code)
    cleaned = re.sub(r"[^A-Za-z0-9_.:-]+", "_", original or "").strip("._")
    if cleaned and len(cleaned) <= 50 and used_codes[cleaned.lower()] == 1:
        used_codes[cleaned.lower()] += 1
        return cleaned, False

    base = truncate(f"{DEFAULT_PREFIX}{re.sub(r'[^A-Za-z0-9_.:-]+', '_', old_id)}", 50)
    code = base
    suffix_number = 2
    while used_codes[code.lower()] > 0:
        suffix = f"_{suffix_number}"
        code = base[: 50 - len(suffix)] + suffix
        suffix_number += 1
    used_codes[code.lower()] += 1
    return code, True


def _legacy_condition_payload(raw: Any) -> dict[str, Any] | None:
    if raw is None:
        return None
    if isinstance(raw, str):
        try:
            value = json.loads(raw)
        except json.JSONDecodeError:
            return None
    else:
        value = raw
    return value if isinstance(value, dict) else None


def legacy_condition_column(raw: Any) -> str | None:
    """旧条件作用在哪一列（conditional_json 的 conditionName）。"""
    value = _legacy_condition_payload(raw)
    if value is None:
        return None
    return as_text(row_get(value, "conditionName", "column", "field"))


def parse_legacy_condition_json(raw: Any) -> tuple[str, list[Any]] | None:
    value = _legacy_condition_payload(raw)
    if value is None:
        return None
    op = as_text(row_get(value, "op", "type", "conditionTypeCode"))
    params = row_get(value, "params", "conditionList", "values")
    if op and isinstance(params, list):
        return op, params
    # 旧 msg 前端实际落库的格式（lhlj 生产库确认）：
    # {"conditionCode":"ne","hasConventionalValue":true,"conventionalValue":1,
    #  "hasMinValue":false,"hasMaxValue":false,...}
    op = op or as_text(row_get(value, "conditionCode"))
    if op:
        if as_bool(row_get(value, "hasMinValue")) or as_bool(row_get(value, "hasMaxValue")):
            params = [row_get(value, "minValue"), row_get(value, "maxValue")]
        elif as_bool(row_get(value, "hasConventionalValue")):
            params = [row_get(value, "conventionalValue")]
        if isinstance(params, list) and params and all(item is not None for item in params):
            return op, params
    evaluator = value.get("evaluator")
    if isinstance(evaluator, dict):
        op = as_text(row_get(evaluator, "type"))
        params = row_get(evaluator, "params", default=[])
        if op and isinstance(params, list):
            return op, params
    return None


def split_select_items(select_list: str) -> list[str]:
    """按顶层逗号切 SELECT 列表，括号内的逗号不切。"""
    items, depth, start = [], 0, 0
    for index, char in enumerate(select_list):
        if char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
        elif char == "," and depth == 0:
            items.append(select_list[start:index])
            start = index + 1
    items.append(select_list[start:])
    return [item.strip() for item in items if item.strip()]


def cast_condition_to_text(sql: str) -> tuple[str, int]:
    """把 `CAST(x AS DECIMAL(p,s))` 改成 `CAST(x AS TEXT)`。

    DCC 走 sqlx 的 Any 驱动，遇到 PostgreSQL 的 numeric/decimal 会直接报
    「Any driver does not support the Postgres type Numeric」，规则根本跑不起来。
    转成文本后，判据里的 `valueType: number` 仍按十进制比较，语义不变。
    """
    pattern = re.compile(
        r"CAST\s*\(\s*(.*?)\s+AS\s+(?:DECIMAL|NUMERIC)\s*\([^)]*\)\s*\)", re.I | re.S
    )

    def replace(match: re.Match[str]) -> str:
        return f"CAST({match.group(1)} AS TEXT)"

    return pattern.subn(replace, sql)


def project_select_list(sql: str, column: str) -> str | None:
    """把多列 SELECT 收敛成只含条件列的单列查询。

    DCC 的单值/计数等判据要求严格一行一列，而旧 msg 的 SQL 为了展示会带
    NAME/TITLE。这里只保留与条件列对应的那一项，其余列对判定没有作用，
    因此不改变「查哪些行、比较什么值」。找不到条件列时返回 None，交给人工。
    """
    match = re.match(r"\s*select\s+(.*?)\s+from\s+", sql, re.I | re.S)
    if not match:
        return None
    items = split_select_items(match.group(1))
    if len(items) <= 1:
        return None
    target = column.strip().lower()
    chosen = None
    for item in items:
        alias = re.search(r"\bas\s+([A-Za-z_][\w$]*)\s*$", item, re.I)
        name = alias.group(1).lower() if alias else item.strip().split(".")[-1].strip('"').lower()
        if name == target:
            chosen = item
            break
    if chosen is None:
        return None
    return sql[: match.start(1)] + chosen + sql[match.end(1) :]


# ---------------------------------------------------------------------------
# 单条规则转换
# ---------------------------------------------------------------------------


def convert_rule(
    rule: dict[str, Any],
    *,
    policies: dict[str, dict[str, Any]],
    condition_types: dict[str, dict[str, Any]],
    groups: dict[str, dict[str, Any]],
    grafana: dict[str, Any] | None,
    mapping: dict[str, Any],
    used_codes: Counter[str],
    tick_ms: int,
    default_interval_ms: int | None,
    severity: int | None,
    timeout_ms: int,
    sample_limit: int,
    project_column: bool = False,
    cast_text: bool = False,
) -> dict[str, Any]:
    old_id = as_text(row_get(rule, "id")) or "<unknown>"
    policy_id = as_text(row_get(rule, "alertPolicyId", "policyId"))
    policy = policies.get(policy_id or "", {})
    group_id = as_text(row_get(rule, "groupId"))
    group = groups.get(group_id or "", {})
    uid = as_text(row_get(rule, "grafanaRuleUid", "uid"))
    details = grafana_details(grafana)
    issues: list[dict[str, Any]] = []

    def block(code: str, message: str) -> None:
        issues.append(issue(code, message, True))

    def warn(code: str, message: str) -> None:
        issues.append(issue(code, message, False))

    if old_id == "<unknown>":
        block("RULE_ID_MISSING", "旧规则缺少 id，无法建立幂等迁移映射")

    if as_bool(row_get(rule, "isDeleted", "deleted")) is True:
        return {
            "oldRuleId": old_id,
            "status": "skipped-deleted",
            "issues": [issue("DELETED", "旧规则已删除，不迁移")],
        }

    source_id = row_get(rule, "sourceId", "dataSourceId")
    source_name = row_get(rule, "sourceName")
    source = lookup_source(mapping, source_id, source_name)
    datasource_id = as_text(row_get(source or {}, "datasourceId", "id"))
    if not datasource_id:
        block("DATASOURCE_UNMAPPED", f"旧数据源 {source_id!r} 未在 datasource-map 的 sources 中映射")

    sql = details.get("sql") or as_text(row_get(policy, "finalSql", "final_sql"))
    if not sql:
        block("SQL_MISSING", f"规则和报警策略 {policy_id!r} 都没有 finalSql/rawSql")
        sql = ""
    if details.get("sqlCount", 0) > 1:
        block("MULTIPLE_SQL_QUERIES", f"Grafana 规则包含 {details['sqlCount']} 条不同查询，DCC 一个检查项只支持一条 SQL")
    if re.search(r"\$__\w+", sql):
        block("GRAFANA_MACRO", "SQL 含 Grafana 宏（如 $__timeFilter），需改写成目标数据库原生时间表达式")
    if re.search(r"\bgroup\s+by\b", sql, re.I | re.S):
        block("MULTI_SERIES_REVIEW", "SQL 含 GROUP BY，可能返回多对象/多序列；需先确定聚合、明细合并或拆规则口径")

    threshold = details.get("threshold")
    condition_source = "grafana"
    if threshold is None:
        condition_type_id = as_text(row_get(policy, "conditionTypeId"))
        condition_type = condition_types.get(condition_type_id or "", {})
        op = as_text(row_get(condition_type, "code"))
        params = row_get(rule, "conditionList", "condition_list")
        if op and isinstance(params, list):
            threshold = (op, params)
            condition_source = "database"
        else:
            legacy = parse_legacy_condition_json(row_get(rule, "conditionalJson", "conditional_json"))
            if legacy:
                threshold = legacy
                condition_source = "conditionalJson"
    if details.get("thresholdCount", 0) > 1:
        block("MULTIPLE_CONDITIONS", "Grafana 中存在多个不同 evaluator，当前工具不会合并 AND/OR 条件")
    if threshold is None:
        block("THRESHOLD_MISSING", "未找到唯一阈值条件；请提供 Grafana 导出，或确认旧规则 conditionList/conditionalJson")
        expect_kind, expect_json = 2, None
    else:
        op, params = threshold
        try:
            expect_kind, expect_obj = normal_rule_from_alert(op, params)
            expect_json = json.dumps(expect_obj, ensure_ascii=False, separators=(",", ":"))
            if op.lower() == "outside_range":
                warn("RANGE_BOUNDARY_ASSUMPTION", "outside_range 按“严格在范围外报警、边界值正常”转换为闭区间；请对照 Grafana 实际边界复核")
        except ValueError as exc:
            block("CONDITION_UNSUPPORTED", str(exc))
            expect_kind, expect_json = 2, None
        warn("CONDITION_INVERTED", f"旧报警条件 {op} {params} 已反转为 DCC 正常条件；必须用真实数据试跑确认")

    if project_column and expect_json is not None:
        column = legacy_condition_column(row_get(rule, "conditionalJson", "conditional_json"))
        projected = project_select_list(sql, column) if column else None
        if projected:
            warn(
                "SQL_PROJECTED",
                f"已按条件列 {column} 把 SELECT 收敛为单列（DCC 单值判据要求严格一行一列）；原 SQL：{truncate(sql, 150)}",
            )
            sql = projected
        else:
            warn("SQL_PROJECTION_SKIPPED", "未能从 SELECT 列表定位条件列，SQL 保持原样；需人工改为单列查询")

    if cast_text:
        casted, replaced = cast_condition_to_text(sql)
        if replaced:
            warn(
                "SQL_CAST_TEXT",
                f"已把 {replaced} 处 CAST(... AS DECIMAL/NUMERIC) 改为 TEXT（DCC 的 Any 驱动不支持 numeric）；"
                "判据仍按数字比较",
            )
            sql = casted

    rule_interval_ms = as_int(row_get(rule, "intervalMs"))
    group_interval_ms = as_int(row_get(group, "intervalMs"))
    grafana_interval_ms = (
        int(details["intervalSeconds"]) * 1000
        if details.get("intervalSeconds") is not None
        else None
    )
    if rule_interval_ms and group_interval_ms and rule_interval_ms != group_interval_ms:
        warn(
            "INTERVAL_SOURCE_REVIEW",
            f"规则查询间隔 {rule_interval_ms}ms 与规则组评估周期 {group_interval_ms}ms 不一致；已优先采用 Grafana 实际周期或规则值，请确认口径",
        )
    if grafana_interval_ms is not None:
        if rule_interval_ms and rule_interval_ms != grafana_interval_ms:
            warn(
                "INTERVAL_SOURCE_REVIEW",
                f"库内 intervalMs={rule_interval_ms}ms 与 Grafana intervalSeconds={grafana_interval_ms}ms 不一致，以 Grafana 为准",
            )
        raw_interval = grafana_interval_ms
    elif rule_interval_ms is not None:
        raw_interval = rule_interval_ms
    else:
        raw_interval = group_interval_ms
    interval_ms, interval_issues = normalize_interval(raw_interval, tick_ms, default_interval_ms)
    issues.extend(interval_issues)

    name = as_text(row_get(rule, "name")) or f"旧报警规则 {old_id}"
    if len(name) > 100:
        warn("NAME_TRUNCATED", "名称超过 100 字符，已截断")
        name = truncate(name, 100)

    original_code = as_text(row_get(rule, "code"))
    code, code_changed = make_code(original_code, old_id, used_codes)
    if code_changed:
        warn("CODE_GENERATED", f"原事件编码 {original_code!r} 为空、非法、重复或超长，迁移编码改为 {code}")
    elif code != original_code:
        warn("CODE_SANITIZED", f"原编码中的非法字符已替换为 {code}")

    source_enabled = row_get(rule, "isEnabled", "is_enabled")
    paused = as_bool(details.get("isPaused"))
    if paused is not None:
        source_enabled = not paused
        enabled_source = "grafana-isPaused"
    else:
        enabled_source = "database-isEnabled-unverified"
        warn("ENABLED_STATE_UNVERIFIED", "未取得 Grafana isPaused，旧 isEnabled 的启用/暂停语义未核实；导入项固定为停用")

    no_data = details.get("noDataState") or row_get(rule, "noDataStateDic")
    exec_err = details.get("execErrState") or row_get(rule, "execErrStateDic")
    no_data_names = {"0": "Alerting", "1": "NoData", "2": "OK", "3": "KeepLast"}
    exec_err_names = {"0": "Alerting", "1": "OK", "2": "Error", "3": "KeepLast"}
    no_data = no_data_names.get(str(no_data), no_data)
    exec_err = exec_err_names.get(str(exec_err), exec_err)
    if no_data is not None and str(no_data).strip().lower() not in {"ok", "normal"}:
        warn("NO_DATA_SEMANTICS", f"旧无数据策略为 {no_data}；DCC 没有完全对应的通用策略，需用空结果样本确认")
    if exec_err is not None and str(exec_err).strip().lower() not in {"alerting", "error"}:
        warn("EXEC_ERROR_SEMANTICS", f"旧执行错误策略为 {exec_err}；DCC 执行错误固定按严重级别报警")

    wait_ms = ms_to_human(details.get("for") or row_get(rule, "waitTime"))
    hold_ms = ms_to_human(details.get("keepFiringFor") or row_get(rule, "keepFiringFor"))
    if wait_ms is not None or hold_ms is not None:
        warn("ALARM_POLICY_MANUAL", "等待/持续时间不会随检查项写入；导入后需在报警事件策略中核对 debounce_ms/hold_ms")

    if row_get(rule, "startTimestamp", "start_timestamp") is not None or row_get(rule, "endTimestamp", "end_timestamp") is not None:
        warn("SILENCE_WINDOW_NOT_MIGRATED", "旧 start/end 静默窗口未迁入；DCC 仅支持 silenceUntilMs，且旧服务未见实际使用")

    event_type_code = as_text(row_get(rule, "eventTypeCode", "event_type_code"))
    contact_name = None
    notification = details.get("notificationSettings")
    if isinstance(notification, dict):
        contact_name = as_text(row_get(notification, "receiver"))
    contact_name = contact_name or as_text(row_get(rule, "contactName"))
    if event_type_code or contact_name:
        warn("NOTIFICATION_ROUTE_REVIEW", "旧 eventTypeCode/联络点不会自动变成 DCC 消息事件或接收人；需在 alarm/msg 侧核对路由")

    group_id_new = lookup_group(mapping, row_get(rule, "alertPointId"), group_id)
    if group_id_new is None and (row_get(rule, "alertPointId") is not None or group_id is not None):
        warn("GROUP_NOT_MAPPED", "未配置分组映射，检查项将进入未分组；Grafana ruleGroup 不等同于 DCC 分组")

    remark_parts = [f"旧 msg_alert_rule:{old_id}"]
    if original_code:
        remark_parts.append(f"原事件:{truncate(original_code, 60)}")
    if event_type_code:
        remark_parts.append(f"分类:{truncate(event_type_code, 40)}")
    if contact_name:
        remark_parts.append(f"联络点:{truncate(contact_name, 40)}")
    old_remark = as_text(row_get(rule, "remark"))
    if old_remark:
        remark_parts.append(truncate(old_remark, 60))
    remark = truncate("；".join(remark_parts), 200)

    severity_value = severity
    source_severity = row_get(source or {}, "severity")
    if source_severity is not None:
        severity_name = as_text(source_severity)
        if severity_name and severity_name.lower() in SEVERITY_BY_NAME:
            severity_value = SEVERITY_BY_NAME[severity_name.lower()]
        else:
            severity_value = as_int(source_severity) or severity
    if severity_value is None:
        block("SEVERITY_REQUIRED", "未指定严重程度；请传 --severity，或在 sources.<旧数据源ID>.severity 中配置")

    item = {
        "code": code,
        "name": name,
        # 新增接口与前端约定：0 = 显式未分组，避免 null 在 DTO 双层 Option 中产生歧义。
        "groupId": group_id_new or "0",
        "datasourceId": datasource_id or None,
        "checkSql": sql,
        "expectKind": expect_kind,
        "expectJson": expect_json,
        "sampleLimit": sample_limit,
        "severity": severity_value,
        "intervalMs": interval_ms,
        "timeoutMs": timeout_ms,
        "enabled": False,
        "remark": remark,
    }
    if expect_json is None:
        item["expectJson"] = None

    blocking = any(issue["severity"] == "blocker" for issue in issues)
    return {
        "oldRuleId": old_id,
        "oldPolicyId": policy_id,
        "grafanaRuleUid": uid or None,
        "status": "blocked" if blocking else "ready",
        "sourceEnabled": source_enabled,
        "enabledStateSource": enabled_source,
        "conditionSource": condition_source if threshold else None,
        "issues": issues,
        "item": item,
        "alarmPolicyHints": {
            "debounceMs": int(wait_ms) if wait_ms and wait_ms.isdigit() else wait_ms,
            "holdMs": int(hold_ms) if hold_ms and hold_ms.isdigit() else hold_ms,
            "eventTypeCode": event_type_code,
            "contactName": contact_name,
            "noDataState": no_data,
            "execErrState": exec_err,
        },
    }


# ---------------------------------------------------------------------------
# DCC API 与状态文件
# ---------------------------------------------------------------------------


class DccClient:
    def __init__(self, base_url: str, user_id: str = "0"):
        self.base_url = base_url.rstrip("/")
        self.headers = {"X-User-Id": user_id}

    def request(self, method: str, path: str, body: Any = None) -> Any:
        try:
            payload = http_json(method, self.base_url + path, headers=self.headers, body=body, timeout=60)
        except RuntimeError as exc:
            raise RuntimeError(str(exc)) from exc
        if not isinstance(payload, dict) or payload.get("result") != 1:
            raise RuntimeError(f"DCC {method} {path} 失败：{json.dumps(payload, ensure_ascii=False)[:1800]}")
        return payload.get("extra")

    def test_draft(self, item: dict[str, Any]) -> dict[str, Any]:
        body = {
            "datasourceId": item["datasourceId"],
            "checkSql": item["checkSql"],
            "expectKind": item["expectKind"],
            "expectJson": item.get("expectJson"),
            "sampleLimit": item["sampleLimit"],
            "timeoutMs": item["timeoutMs"],
        }
        result = self.request("POST", "/dcc/check-item/test-draft", body)
        return result if isinstance(result, dict) else {}

    def add_item(self, item: dict[str, Any]) -> dict[str, Any]:
        result = self.request("POST", "/dcc/check-item", item)
        if not isinstance(result, dict):
            raise RuntimeError("新增接口未返回检查项对象")
        return result

    def list_items(self) -> list[dict[str, Any]]:
        result = self.request("GET", "/dcc/check-item/list")
        return result if isinstance(result, list) else []


def load_state(path: Path | None) -> dict[str, Any]:
    if path is None or not path.exists():
        return {"version": 1, "completed": {}}
    value = load_json(path)
    if not isinstance(value, dict) or not isinstance(value.get("completed"), dict):
        raise SystemExit("state 文件格式错误：需要 completed 对象")
    return value


def save_state(path: Path | None, state: dict[str, Any]) -> None:
    if path is not None:
        state["updatedAt"] = dt.datetime.now().astimezone().isoformat(timespec="seconds")
        write_json(path, state)


def verify_existing_code(client: DccClient, code: str, old_id: str) -> dict[str, Any] | None:
    try:
        existing = client.list_items()
    except RuntimeError:
        return None
    for item in existing:
        if as_text(row_get(item, "code")) != code:
            continue
        remark = as_text(row_get(item, "remark")) or ""
        if f"msg_alert_rule:{old_id}" in remark:
            return item
        raise RuntimeError(f"DCC 已存在同编码 {code}，但备注不含旧规则 ID {old_id}；为避免误判重复导入，已停止")
    return None


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="旧 msg_alert_rule/Grafana → DCC 检查项迁移工具")
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--input", type=Path, help="旧库导出的 JSON")
    source.add_argument("--source-dsn", default=os.getenv("OLD_MSG_DSN"), help="旧 msg PostgreSQL DSN，只读查询；也可用 OLD_MSG_DSN")
    parser.add_argument("--grafana-url", default=os.getenv("GRAFANA_URL"), help="Grafana 地址；不传则尝试使用库内条件")
    parser.add_argument("--grafana-token", default=os.getenv("GRAFANA_TOKEN"), help="Grafana Service Account Token；也可用 GRAFANA_TOKEN")
    parser.add_argument("--datasource-map", type=Path, help="旧 sourceId → DCC datasourceId 的 JSON 映射")
    parser.add_argument("--output", type=Path, required=True, help="完整 JSON 报告/迁移计划输出路径")
    parser.add_argument("--state", type=Path, help="导入成功状态文件；默认 <output>.state.json")
    parser.add_argument("--tick-ms", type=int, default=30_000, help="DCC jobx 全局 tick，默认 30000")
    parser.add_argument("--default-interval-ms", type=int, help="旧规则缺周期时使用的显式默认值；不提供则列为阻断")
    parser.add_argument("--severity", type=int, choices=(0, 1, 2, 3), help="默认严重程度（必填于导入）：0 一般/1 较重/2 严重/3 紧急；也可按数据源映射")
    parser.add_argument("--timeout-ms", type=int, default=10_000, help="新检查项 SQL 超时，默认 10000")
    parser.add_argument("--sample-limit", type=int, default=20, help="报警样本行数 1~200，默认 20")
    parser.add_argument("--dcc-url", default=os.getenv("DCC_URL"), help="DCC 服务地址，例如 http://127.0.0.1:9000")
    parser.add_argument("--dcc-user", default=os.getenv("DCC_USER_ID", "0"), help="写入请求 X-User-Id，默认 0")
    parser.add_argument("--test-drafts", action="store_true", help="对静态可转换项调用 test-draft，验证 SQL 与结果形态，不保存")
    parser.add_argument("--apply", action="store_true", help="试跑通过后调用新增接口；检查项仍为停用，不自动启用")
    parser.add_argument("--only", action="append", default=[], help="仅处理指定旧规则 ID 或 code，可重复传入")
    parser.add_argument(
        "--project-condition-column",
        action="store_true",
        help="把多列 SELECT 收敛为条件列单列（DCC 单值判据要求一行一列）；默认不改写 SQL",
    )
    parser.add_argument(
        "--cast-condition-text",
        action="store_true",
        help="把 SELECT 中的 CAST(... AS DECIMAL/NUMERIC) 改为 TEXT（DCC Any 驱动不支持 numeric）",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.tick_ms <= 0:
        raise SystemExit("--tick-ms 必须大于 0")
    if not 1 <= args.sample_limit <= 200 or not 100 <= args.timeout_ms <= 60_000:
        raise SystemExit("sample-limit 必须为 1~200，timeout-ms 必须为 100~60000")
    if (args.test_drafts or args.apply) and not args.dcc_url:
        raise SystemExit("--test-drafts/--apply 需要 --dcc-url 或 DCC_URL")

    if args.input:
        data = load_input_file(args.input)
    else:
        if not args.source_dsn:
            raise SystemExit("需要 --input 或 --source-dsn/OLD_MSG_DSN")
        data = fetch_old_database(args.source_dsn)

    mapping = load_mapping(args.datasource_map)
    policies = {str(row_get(row, "id")): row for row in data["policies"] if row_get(row, "id") is not None}
    condition_types = {str(row_get(row, "id")): row for row in data["conditionTypes"] if row_get(row, "id") is not None}
    groups = {str(row_get(row, "id")): row for row in data["groups"] if row_get(row, "id") is not None}

    grafana_rules = {}
    grafana_error = None
    if args.grafana_url:
        try:
            grafana_rules = load_grafana_rules(args.grafana_url, args.grafana_token)
        except SystemExit as exc:
            grafana_error = str(exc)
            print(grafana_error, file=sys.stderr)

    all_rules = data["rules"]
    # 编码冲突必须按完整数据集计算；否则 --only 单条预览与全量迁移可能生成不同编码。
    cleaned_counts = Counter()
    for row in all_rules:
        original = as_text(row_get(row, "code"))
        cleaned = re.sub(r"[^A-Za-z0-9_.:-]+", "_", original or "").strip("._")
        if cleaned and len(cleaned) <= 50:
            cleaned_counts[cleaned.lower()] += 1

    rules = all_rules
    if args.only:
        only = set(args.only)
        rules = [row for row in rules if as_text(row_get(row, "id")) in only or as_text(row_get(row, "code")) in only]

    results = []
    for rule in rules:
        uid = as_text(row_get(rule, "grafanaRuleUid"))
        converted = convert_rule(
            rule,
            policies=policies,
            condition_types=condition_types,
            groups=groups,
            grafana=grafana_rules.get(uid or ""),
            mapping=mapping,
            used_codes=cleaned_counts,
            tick_ms=args.tick_ms,
            default_interval_ms=args.default_interval_ms,
            severity=args.severity,
            timeout_ms=args.timeout_ms,
            sample_limit=args.sample_limit,
            project_column=args.project_condition_column,
            cast_text=args.cast_condition_text,
        )
        if grafana_error:
            converted["issues"].append(issue("GRAFANA_UNAVAILABLE", grafana_error, False))
        results.append(converted)

    state_path = args.state or args.output.with_name(args.output.name + ".state.json")
    state = load_state(state_path)
    client = DccClient(args.dcc_url, args.dcc_user) if args.dcc_url and (args.test_drafts or args.apply) else None

    if client:
        for result in results:
            if result.get("status") != "ready":
                continue
            old_id = result["oldRuleId"]
            if old_id in state["completed"]:
                result["status"] = "migrated"
                result["newItem"] = state["completed"][old_id]
                continue
            try:
                tested = client.test_draft(result["item"])
                error_msg = as_text(tested.get("errorMsg"))
                if error_msg or as_int(tested.get("status")) == 2:
                    result["status"] = "test-failed"
                    # 不保存 sampleJson/actualJson，避免把业务样本写进迁移报告。
                    result["runtimeTest"] = {
                        "status": tested.get("status"),
                        "rowCount": tested.get("rowCount"),
                        "durationMs": tested.get("durationMs"),
                        "errorMsg": error_msg,
                    }
                    result["issues"].append(
                        issue("DRAFT_TEST_FAILED", error_msg or "试跑返回执行失败状态", True)
                    )
                    continue
                result["runtimeTest"] = {
                    "status": tested.get("status"),
                    "rowCount": tested.get("rowCount"),
                    "durationMs": tested.get("durationMs"),
                }
            except RuntimeError as exc:
                result["status"] = "test-failed"
                result["issues"].append(issue("DRAFT_TEST_REQUEST_FAILED", str(exc), True))
                continue

            if not args.apply:
                continue
            try:
                code = result["item"]["code"]
                existing = verify_existing_code(client, code, old_id)
                created = existing or client.add_item(result["item"])
                new_item = {
                    "id": str(row_get(created, "id")),
                    "code": as_text(row_get(created, "code")) or code,
                    "eventCode": as_text(row_get(created, "eventCode")),
                }
                state["completed"][old_id] = new_item
                result["status"] = "migrated"
                result["newItem"] = new_item
                save_state(state_path, state)
            except RuntimeError as exc:
                result["status"] = "apply-failed"
                result["issues"].append(issue("APPLY_FAILED", str(exc), True))
                save_state(state_path, state)

    summary = Counter(row.get("status", "unknown") for row in results)
    issue_counts = Counter(
        item["code"]
        for row in results
        for item in row.get("issues", [])
        if item.get("severity") == "blocker" and row.get("status") == "blocked"
    )
    report = {
        "version": TOOL_VERSION,
        "generatedAt": dt.datetime.now().astimezone().isoformat(timespec="seconds"),
        "mode": "apply" if args.apply else "dry-run",
        "grafanaConnected": bool(grafana_rules),
        "summary": {
            "total": len(results),
            "ready": summary.get("ready", 0),
            "blocked": summary.get("blocked", 0),
            "testFailed": summary.get("test-failed", 0),
            "applyFailed": summary.get("apply-failed", 0),
            "migrated": summary.get("migrated", 0),
            "skippedDeleted": summary.get("skipped-deleted", 0),
        },
        "blockingIssueCounts": dict(issue_counts.most_common()),
        "rules": results,
    }
    write_json(args.output, report)
    save_state(state_path, state)

    print(json.dumps(report["summary"], ensure_ascii=False))
    if issue_counts:
        print("主要阻断原因：")
        for code, count in issue_counts.most_common(12):
            print(f"  {code}: {count}")
    print(f"完整报告：{args.output}")
    if args.apply:
        print(f"导入状态：{state_path}")
        print("新检查项均为停用；请先核对试跑结果与报警策略，再手工启用。")
        if summary.get("apply-failed") or summary.get("test-failed"):
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
