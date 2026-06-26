#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Export score_feedback into a training/evaluation JSONL dataset.

The export is read-only against MySQL and writes local files only.
By default resume text is redacted and truncated; use --include-raw only for
controlled local analysis.
"""

import argparse
import collections
import datetime as dt
import json
import os
import re
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

import pymysql


ERROR_RULES: List[Tuple[str, List[str]]] = [
    ("job_status", [r"在职", r"已入职", r"目前.*在职", r"状态"]),
    ("education_mismatch", [r"学历", r"第一学历", r"本科", r"大专", r"专科", r"硕士", r"学校", r"专业不"]),
    ("experience_age_mismatch", [r"年限", r"年龄", r"经验不足", r"经验.*多", r"太年轻", r"太老"]),
    ("location_mismatch", [r"地点", r"城市", r"工作地", r"base", r"不在.*(上海|北京|深圳|广州|无锡|苏州)"]),
    ("stability", [r"跳槽", r"稳定", r"频繁"]),
    ("must_have_missing", [r"没有", r"缺少", r"未体现", r"没做过", r"不具备", r"无.*经验", r"缺乏"]),
    ("product_mismatch", [
        r"产品.*不", r"产品方向", r"不是做", r"不.*产品", r"主要是", r"变速箱", r"车载电源", r"制动主缸",
        r"夹紧力", r"EMB", r"卡钳", r"EPB", r"ABS", r"ESP", r"onebox", r"自动驾驶模块", r"track", r"设备经验",
    ]),
    ("function_mismatch", [
        r"职能", r"核心能力不匹配", r"不是.*(软件|硬件|工艺|销售|运营|算法|测试|系统|集成|底层)",
        r"侧重", r"偏", r"应用策略", r"应用层", r"区域", r"新媒体", r"产品规划", r"系统工程",
    ]),
    ("company_background", [r"公司", r"主机厂", r"供应商", r"外包", r"背景", r"东风", r"华为", r"比亚迪"]),
    ("industry_mismatch", [r"行业不", r"跨行业", r"不是.*(汽车|半导体|医疗|金融|新能源)"]),
]

ERROR_PRIORITY = [
    "job_status",
    "education_mismatch",
    "experience_age_mismatch",
    "location_mismatch",
    "stability",
    "must_have_missing",
    "product_mismatch",
    "function_mismatch",
    "company_background",
    "industry_mismatch",
    "other",
]

HARD_NEGATIVE_RULES = [
    "JD要求车载电源/集成电源硬件时，变速箱、传动系统、普通电控不得判为产品匹配。",
    "JD要求AUTOSAR底层/集成软件时，应用策略、系统工程、整车系统方案不得判为Match。",
    "JD要求EMB夹紧力估计时，候选人必须明确具备EMB/电子机械制动/夹紧力估计算法经验；泛底盘域控或应用层算法不应高分。",
    "JD要求制动主缸/阀体/活塞/壳体/密封圈/机电液集成时，卡钳、EPB、ABS、ESP、onebox、转向系统只可视为相邻或不匹配。",
    "JD要求整车产品营销时，区域销售、直营销售、用户运营、新媒体运营、产品规划定义不等同于产品营销。",
    "半导体工艺岗位需区分设备经验和工艺经验；设备维护/设备经验不能直接等价为工艺开发/FAE工艺。",
]


def db_config() -> Dict[str, Any]:
    required = ["MYSQL_HOST", "MYSQL_USER", "MYSQL_PASSWORD", "MYSQL_DATABASE"]
    missing = [k for k in required if not os.environ.get(k)]
    if missing:
        raise SystemExit("missing env: " + ", ".join(missing) + " (did you source .env.local?)")
    return {
        "host": os.environ["MYSQL_HOST"],
        "port": int(os.environ.get("MYSQL_PORT", "3306")),
        "user": os.environ["MYSQL_USER"],
        "password": os.environ["MYSQL_PASSWORD"],
        "database": os.environ["MYSQL_DATABASE"],
        "charset": "utf8mb4",
        "cursorclass": pymysql.cursors.DictCursor,
    }


def redact_text(text: str) -> str:
    if not text:
        return ""
    s = text
    s = re.sub(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", "[EMAIL]", s)
    s = re.sub(r"(?<!\d)1[3-9]\d{9}(?!\d)", "[PHONE]", s)
    s = re.sub(r"(?<!\d)\d{17}[0-9Xx](?!\d)", "[ID_CARD]", s)
    s = re.sub(r"(?:微信|wechat|WeChat|wx|WX)[:：\s]*[A-Za-z0-9_\-]{5,}", "微信:[WECHAT]", s)
    s = re.sub(r"(?:QQ|qq)[:：\s]*\d{5,12}", "QQ:[QQ]", s)
    return s


def parse_json_maybe(value: Any) -> Any:
    if value is None:
        return None
    if isinstance(value, (dict, list)):
        return value
    if not isinstance(value, str):
        return value
    v = value.strip()
    if not v:
        return None
    try:
        return json.loads(v)
    except Exception:
        return value


def build_jd_text(row: Dict[str, Any]) -> str:
    jd_parts: List[str] = []
    if row.get("company_name"):
        jd_parts.append("公司名称：" + str(row["company_name"]))
    if row.get("job_title"):
        jd_parts.append("职位名称：" + str(row["job_title"]))
    if row.get("department"):
        jd_parts.append("需求部门：" + str(row["department"]))
    if row.get("work_location"):
        jd_parts.append("工作城市：" + str(row["work_location"]))
    if row.get("salary_range"):
        jd_parts.append("薪资范围：" + str(row["salary_range"]))
    if row.get("min_salary"):
        jd_parts.append("最低月薪：" + str(row["min_salary"]))
    if row.get("max_salary"):
        jd_parts.append("最高月薪：" + str(row["max_salary"]))
    if row.get("sex"):
        jd_parts.append("性别要求：" + str(row["sex"]))
    if row.get("rank_level"):
        jd_parts.append("职级：" + str(row["rank_level"]))

    must_parts: List[str] = []
    if row.get("industry"):
        must_parts.append("行业：" + str(row["industry"]))
    if row.get("product"):
        must_parts.append("产品：" + str(row["product"]))
    if row.get("min_experience_year") is not None:
        must_parts.append("最低工作年限：" + str(row["min_experience_year"]))
    if row.get("max_experience_year") is not None:
        must_parts.append("最高工作年限：" + str(row["max_experience_year"]))
    if row.get("min_age") is not None:
        must_parts.append("最小年龄：" + str(row["min_age"]))
    if row.get("max_age") is not None:
        must_parts.append("最大年龄：" + str(row["max_age"]))
    if row.get("education_level"):
        must_parts.append("学历要求：" + str(row["education_level"]))
    if row.get("education_major"):
        must_parts.append("专业要求：" + str(row["education_major"]))
    if row.get("hopping_time"):
        must_parts.append("跳槽频率：" + str(row["hopping_time"]))
    if row.get("deduct_percent"):
        must_parts.append("扣除比例：" + str(row["deduct_percent"]))
    if row.get("job_response"):
        must_parts.append("工作职责：" + str(row["job_response"]))
    if row.get("must_have"):
        must_parts.append("原始要求：" + str(row["must_have"]))

    full_jd = "【职位信息】\n" + "\n".join(jd_parts)
    if must_parts:
        full_jd += "\n\n【硬性要求】\n" + "\n".join(must_parts)
    if row.get("prefer"):
        full_jd += "\n\n【加分项】\n" + str(row["prefer"])
    if row.get("target_company"):
        full_jd += "\n\n【目标公司】\n" + str(row["target_company"])
    return full_jd


def classify_feedback(text: str) -> Tuple[str, List[str]]:
    tags: List[str] = []
    text = text or ""
    for tag, pats in ERROR_RULES:
        if any(re.search(p, text, re.I) for p in pats):
            tags.append(tag)
    if not tags:
        tags.append("other")
    for tag in ERROR_PRIORITY:
        if tag in tags:
            return tag, tags
    return tags[0], tags


def score_bucket(score: Optional[float]) -> str:
    if score is None:
        return "NULL"
    try:
        s = float(score)
    except Exception:
        return "NULL"
    if s >= 80:
        return "80-100"
    if s >= 60:
        return "60-79"
    if s >= 40:
        return "40-59"
    return "<40"


def chunks(items: List[str], size: int = 500) -> Iterable[List[str]]:
    for i in range(0, len(items), size):
        yield items[i : i + size]


def placeholders(n: int) -> str:
    return ",".join(["%s"] * n)


def fetch_rows(args: argparse.Namespace) -> List[Dict[str, Any]]:
    """Fetch feedback first, then hydrate related rows by ID.

    Avoid a single large join across resume_detail, which can time out on RDS
    even when LIMIT is small.
    """
    where = []
    params: List[Any] = []
    join_score = args.min_score is not None
    if args.since:
        where.append("sf.create_time >= %s")
        params.append(args.since + " 00:00:00" if re.fullmatch(r"\d{4}-\d{2}-\d{2}", args.since) else args.since)
    if args.min_score is not None:
        where.append("pmr.match_score >= %s")
        params.append(args.min_score)
    where_sql = "WHERE " + " AND ".join(where) if where else ""
    limit_sql = "LIMIT %s" if args.limit and args.limit > 0 else ""
    if limit_sql:
        params.append(args.limit)

    base_sql = f"""
        SELECT
            sf.id AS feedback_id,
            sf.create_by,
            sf.create_time,
            sf.match_id,
            sf.project_id,
            sf.resume_id,
            sf.user_id,
            sf.feedback_type,
            sf.feedback_content
        FROM score_feedback sf
        {'LEFT JOIN project_match_result pmr ON pmr.id = sf.match_id' if join_score else ''}
        {where_sql}
        ORDER BY sf.create_time DESC
        {limit_sql}
    """

    conn = pymysql.connect(**db_config())
    try:
        with conn.cursor() as cur:
            cur.execute(base_sql, params)
            rows = list(cur.fetchall())
            if not rows:
                return []

            match_ids = sorted({str(r["match_id"]) for r in rows if r.get("match_id")})
            resume_ids = sorted({str(r["resume_id"]) for r in rows if r.get("resume_id")})
            project_ids = sorted({str(r["project_id"]) for r in rows if r.get("project_id")})

            match_by_id: Dict[str, Dict[str, Any]] = {}
            for part in chunks(match_ids):
                cur.execute(
                    f"SELECT id, match_score, match_result FROM project_match_result WHERE id IN ({placeholders(len(part))})",
                    part,
                )
                for m in cur.fetchall():
                    match_by_id[str(m["id"])] = m

            resume_by_id: Dict[str, Dict[str, Any]] = {}
            for part in chunks(resume_ids):
                cur.execute(
                    f"SELECT resume_id, raw_resume_content FROM resume_detail WHERE resume_id IN ({placeholders(len(part))})",
                    part,
                )
                for rr in cur.fetchall():
                    resume_by_id[str(rr["resume_id"])] = rr

            project_by_id: Dict[str, Dict[str, Any]] = {}
            for part in chunks(project_ids):
                cur.execute(
                    f"""
                    SELECT
                        p.id AS project_id,
                        p.name AS project_name,
                        p.job_title AS project_job_title,
                        j.company_name, j.job_title, j.department, j.work_location,
                        j.salary_range, j.min_salary, j.max_salary, j.sex,
                        j.industry, j.product, j.min_experience_year, j.max_experience_year,
                        j.min_age, j.max_age, j.education_level, j.education_major,
                        j.hopping_time, j.deduct_percent, j.job_response, j.must_have,
                        j.prefer, j.target_company,
                        j.hard_skills, j.experience_requirement, j.similar_positions,
                        j.rank_level, j.function_label
                    FROM project p
                    LEFT JOIN jd_summary j ON p.jd_id = j.id
                    WHERE p.id IN ({placeholders(len(part))})
                    """,
                    part,
                )
                for p in cur.fetchall():
                    project_by_id[str(p["project_id"])] = p

            hydrated = []
            for row in rows:
                merged = dict(row)
                mid = str(row.get("match_id") or "")
                rid = str(row.get("resume_id") or "")
                pid = str(row.get("project_id") or "")
                merged.update(match_by_id.get(mid, {}))
                merged.update(resume_by_id.get(rid, {}))
                merged.update(project_by_id.get(pid, {}))
                hydrated.append(merged)
            return hydrated
    finally:
        conn.close()


def build_records(rows: List[Dict[str, Any]], args: argparse.Namespace) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for r in rows:
        error_type, error_tags = classify_feedback(r.get("feedback_content") or "")
        raw_resume = r.get("raw_resume_content") or ""
        redacted = redact_text(raw_resume)
        truncated = False
        if not args.include_raw and args.max_resume_chars and len(redacted) > args.max_resume_chars:
            redacted = redacted[: args.max_resume_chars]
            truncated = True

        match_score = r.get("match_score")
        try:
            match_score_num = float(match_score) if match_score is not None else None
        except Exception:
            match_score_num = None

        record: Dict[str, Any] = {
            "feedback_id": r.get("feedback_id"),
            "match_id": r.get("match_id"),
            "project_id": r.get("project_id"),
            "resume_id": r.get("resume_id"),
            "user_id": r.get("user_id"),
            "create_by": r.get("create_by"),
            "created_at": r.get("create_time").isoformat(sep=" ") if r.get("create_time") else None,
            "feedback_type": r.get("feedback_type"),
            "feedback_content": r.get("feedback_content"),
            "label": 1 if r.get("feedback_type") == "like" else 0 if r.get("feedback_type") == "dislike" else None,
            "error_type": error_type,
            "error_tags": error_tags,
            "match_score": match_score_num,
            "match_score_bucket": score_bucket(match_score_num),
            "match_result": parse_json_maybe(r.get("match_result")),
            "project": {
                "name": r.get("project_name"),
                "job_title": r.get("project_job_title") or r.get("job_title"),
                "industry": r.get("industry"),
                "product": r.get("product"),
                "function_label": r.get("function_label"),
            },
            "jd_text": build_jd_text(r),
            "resume_text_redacted": redacted,
            "resume_text_truncated": truncated,
        }
        if args.include_raw:
            record["resume_text_raw"] = raw_resume
        out.append(record)
    return out


def write_jsonl(records: List[Dict[str, Any]], path: Path) -> None:
    with path.open("w", encoding="utf-8") as f:
        for r in records:
            f.write(json.dumps(r, ensure_ascii=False, separators=(",", ":")) + "\n")


def pct(n: int, d: int) -> str:
    return "0.0%" if d == 0 else f"{n / d * 100:.1f}%"


def write_report(records: List[Dict[str, Any]], path: Path) -> None:
    total = len(records)
    by_type = collections.Counter(r.get("feedback_type") for r in records)
    by_error = collections.Counter(r.get("error_type") for r in records)
    by_day = collections.Counter((r.get("created_at") or "")[:10] for r in records)
    by_project: Dict[str, Dict[str, Any]] = {}
    score_buckets = collections.Counter()
    dislike_scores: List[float] = []
    like_scores: List[float] = []
    high_dislikes: List[Dict[str, Any]] = []

    for r in records:
        ft = r.get("feedback_type")
        score = r.get("match_score")
        if ft == "dislike":
            score_buckets[r.get("match_score_bucket")] += 1
            if isinstance(score, (int, float)):
                dislike_scores.append(float(score))
                if score >= 80:
                    high_dislikes.append(r)
        elif ft == "like" and isinstance(score, (int, float)):
            like_scores.append(float(score))

        pid = r.get("project_id") or "NULL"
        item = by_project.setdefault(pid, {
            "project_id": pid,
            "name": (r.get("project") or {}).get("name"),
            "total": 0,
            "like": 0,
            "dislike": 0,
        })
        item["total"] += 1
        if ft == "like":
            item["like"] += 1
        if ft == "dislike":
            item["dislike"] += 1

    lines: List[str] = []
    lines.append("# Score Feedback Export Report")
    lines.append("")
    lines.append(f"Generated at: {dt.datetime.now().strftime('%Y-%m-%d %H:%M:%S')}")
    lines.append("")
    lines.append("## Summary")
    lines.append("")
    lines.append(f"- Total records: {total}")
    lines.append(f"- Like: {by_type.get('like', 0)}")
    lines.append(f"- Dislike: {by_type.get('dislike', 0)}")
    if dislike_scores:
        lines.append(f"- Dislike avg score: {sum(dislike_scores)/len(dislike_scores):.2f}")
    if like_scores:
        lines.append(f"- Like avg score: {sum(like_scores)/len(like_scores):.2f}")
    lines.append(f"- High-score dislike (>=80): {len(high_dislikes)} / {by_type.get('dislike', 0)} ({pct(len(high_dislikes), by_type.get('dislike', 0))})")

    lines.append("\n## By Day")
    lines.append("| Day | Count |")
    lines.append("|---|---:|")
    for day, c in sorted(by_day.items(), reverse=True):
        lines.append(f"| {day or 'NULL'} | {c} |")

    lines.append("\n## Dislike Score Buckets")
    lines.append("| Bucket | Count |")
    lines.append("|---|---:|")
    for b in ["80-100", "60-79", "40-59", "<40", "NULL"]:
        lines.append(f"| {b} | {score_buckets.get(b, 0)} |")

    lines.append("\n## Error Type Distribution")
    lines.append("| Error Type | Count |")
    lines.append("|---|---:|")
    for k, c in by_error.most_common():
        lines.append(f"| {k} | {c} |")

    lines.append("\n## Top Projects")
    lines.append("| Project | Name | Total | Like | Dislike |")
    lines.append("|---|---|---:|---:|---:|")
    for item in sorted(by_project.values(), key=lambda x: x["total"], reverse=True)[:20]:
        lines.append(f"| {item['project_id']} | {item.get('name') or ''} | {item['total']} | {item['like']} | {item['dislike']} |")

    lines.append("\n## High-score Dislike Samples")
    lines.append("| Score | Project | Feedback |")
    lines.append("|---:|---|---|")
    for r in sorted(high_dislikes, key=lambda x: (x.get("match_score") or 0), reverse=True)[:50]:
        fb = (r.get("feedback_content") or "").replace("\n", " ")[:160]
        project = (r.get("project") or {}).get("name") or r.get("project_id")
        lines.append(f"| {r.get('match_score')} | {project} | {fb} |")

    lines.append("\n## Suggested Hard Negative Rules")
    for rule in HARD_NEGATIVE_RULES:
        lines.append(f"- {rule}")

    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Export score_feedback training/eval dataset")
    p.add_argument("--since", default=None, help="YYYY-MM-DD or datetime; only export feedback after this time")
    p.add_argument("--limit", type=int, default=0, help="max rows; 0 means no limit")
    p.add_argument("--output-dir", default="data/feedback")
    p.add_argument("--include-raw", action="store_true", help="include unredacted raw resume text (not recommended)")
    p.add_argument("--max-resume-chars", type=int, default=4000)
    p.add_argument("--min-score", type=float, default=None)
    return p.parse_args()


def main() -> None:
    args = parse_args()
    out_dir = Path(args.output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    stamp = dt.datetime.now().strftime("%Y%m%d_%H%M%S")
    jsonl_path = out_dir / f"score_feedback_{stamp}.jsonl"
    report_path = out_dir / f"score_feedback_{stamp}_report.md"

    rows = fetch_rows(args)
    records = build_records(rows, args)
    write_jsonl(records, jsonl_path)
    write_report(records, report_path)

    print(f"exported records: {len(records)}")
    print(f"jsonl: {jsonl_path}")
    print(f"report: {report_path}")


if __name__ == "__main__":
    main()
