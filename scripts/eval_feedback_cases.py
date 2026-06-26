#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Run score feedback JSONL cases through /api/score-layered and report metrics.

Input is the JSONL produced by scripts/export_feedback_training_set.py.
By default it uses resume_text_redacted, so results are trend checks rather than
exact production scores unless the export included resume_text_raw.
"""

import argparse
import concurrent.futures
import glob
import json
import statistics
import sys
import time
import urllib.error
import urllib.request
from collections import Counter, defaultdict
from typing import Any, Dict, Iterable, List, Optional


def iter_records(patterns: List[str]) -> Iterable[Dict[str, Any]]:
    paths: List[str] = []
    for p in patterns:
        paths.extend(glob.glob(p))
    seen = set()
    for path in paths:
        if path in seen:
            continue
        seen.add(path)
        with open(path, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                yield json.loads(line)


def score_case(base: str, rec: Dict[str, Any], timeout: float, use_raw: bool) -> Dict[str, Any]:
    resume = rec.get("resume_text_raw") if use_raw else None
    if not resume:
        resume = rec.get("resume_text_redacted") or ""
    payload = {
        "jdText": rec.get("jd_text") or "",
        "resumeText": resume,
        "targetCompanies": "",
        "projectId": rec.get("project_id"),
    }
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        base.rstrip("/") + "/api/score-layered",
        data=data,
        method="POST",
        headers={"Content-Type": "application/json"},
    )
    t0 = time.time()
    out: Dict[str, Any] = {
        "feedback_id": rec.get("feedback_id"),
        "project_id": rec.get("project_id"),
        "project_name": (rec.get("project") or {}).get("name"),
        "feedback_type": rec.get("feedback_type"),
        "old_score": rec.get("match_score"),
        "new_score": None,
        "score_cap": None,
        "score_cap_reason": "",
        "feedback_rule_hits": [],
        "error": None,
        "elapsed_ms": None,
    }
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            cur_event = None
            for raw in resp:
                line = raw.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                if line.startswith("event: "):
                    cur_event = line[7:].strip()
                elif line.startswith("data: ") and cur_event == "done":
                    try:
                        d = json.loads(line[6:])
                    except Exception:
                        continue
                    final = d.get("finalScore") or {}
                    out["new_score"] = final.get("finalScore")
                    out["score_cap"] = final.get("scoreCap")
                    out["score_cap_reason"] = final.get("scoreCapReason") or ""
                    out["feedback_rule_hits"] = final.get("feedbackRuleHits") or []
        out["elapsed_ms"] = int((time.time() - t0) * 1000)
    except Exception as e:
        out["elapsed_ms"] = int((time.time() - t0) * 1000)
        out["error"] = repr(e)
    return out


def avg(values: List[float]) -> Optional[float]:
    return round(sum(values) / len(values), 2) if values else None


def write_jsonl(rows: List[Dict[str, Any]], path: str) -> None:
    with open(path, "w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False, separators=(",", ":")) + "\n")


def print_metrics(results: List[Dict[str, Any]]) -> None:
    ok = [r for r in results if r.get("error") is None and isinstance(r.get("new_score"), (int, float))]
    errors = [r for r in results if r.get("error")]
    dislikes = [r for r in ok if r.get("feedback_type") == "dislike"]
    likes = [r for r in ok if r.get("feedback_type") == "like"]
    cap_hits = [r for r in ok if r.get("score_cap") is not None]

    print("=== feedback regression ===")
    print(f"total={len(results)} ok={len(ok)} error={len(errors)} cap_hits={len(cap_hits)}")
    print(f"dislike_avg_new={avg([float(r['new_score']) for r in dislikes])}")
    print(f"like_avg_new={avg([float(r['new_score']) for r in likes])}")
    high_dislikes = [r for r in dislikes if float(r["new_score"]) >= 80]
    hdr = (len(high_dislikes) / len(dislikes) * 100) if dislikes else 0
    print(f"high_score_dislike_rate={len(high_dislikes)}/{len(dislikes)} ({hdr:.1f}%)")
    old_dislikes = [float(r["old_score"]) for r in dislikes if isinstance(r.get("old_score"), (int, float))]
    if old_dislikes:
        print(f"dislike_avg_old={avg(old_dislikes)}")
    if ok:
        print(f"latency_avg_ms={avg([float(r['elapsed_ms']) for r in ok if r.get('elapsed_ms') is not None])}")

    by_project: Dict[str, Dict[str, Any]] = defaultdict(lambda: {"name": "", "total": 0, "dislike": 0, "high_dislike": 0, "cap": 0, "scores": []})
    for r in ok:
        pid = str(r.get("project_id") or "NULL")
        item = by_project[pid]
        item["name"] = r.get("project_name") or item["name"]
        item["total"] += 1
        if r.get("score_cap") is not None:
            item["cap"] += 1
        if r.get("feedback_type") == "dislike":
            item["dislike"] += 1
            item["scores"].append(float(r["new_score"]))
            if float(r["new_score"]) >= 80:
                item["high_dislike"] += 1

    print("\nproject_id\tname\ttotal\tdislike\thigh_dislike\tcap_hits\tdislike_avg")
    for pid, item in sorted(by_project.items(), key=lambda kv: (kv[1]["dislike"], kv[1]["cap"]), reverse=True)[:20]:
        print(f"{pid}\t{item['name']}\t{item['total']}\t{item['dislike']}\t{item['high_dislike']}\t{item['cap']}\t{avg(item['scores'])}")

    if errors:
        print("\nerrors:")
        for r in errors[:5]:
            print(r.get("feedback_id"), r.get("error"))


def main() -> None:
    ap = argparse.ArgumentParser(description="Evaluate feedback JSONL against /api/score-layered")
    ap.add_argument("--input", nargs="+", required=True, help="JSONL path/glob from export_feedback_training_set.py")
    ap.add_argument("--web-base", default="http://127.0.0.1:3000")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--concurrency", type=int, default=3)
    ap.add_argument("--timeout", type=float, default=180.0)
    ap.add_argument("--type", choices=["like", "dislike"], default=None)
    ap.add_argument("--min-old-score", type=float, default=None)
    ap.add_argument("--use-raw", action="store_true", help="use resume_text_raw when present")
    ap.add_argument("--output", default="", help="write per-case JSONL result")
    args = ap.parse_args()

    records = list(iter_records(args.input))
    if args.type:
        records = [r for r in records if r.get("feedback_type") == args.type]
    if args.min_old_score is not None:
        records = [r for r in records if isinstance(r.get("match_score"), (int, float)) and float(r["match_score"]) >= args.min_old_score]
    records = [r for r in records if r.get("jd_text") and (r.get("resume_text_raw") or r.get("resume_text_redacted"))]
    if args.limit:
        records = records[: args.limit]
    if not records:
        raise SystemExit("no records to evaluate")

    results: List[Dict[str, Any]] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.concurrency)) as ex:
        futs = [ex.submit(score_case, args.web_base, r, args.timeout, args.use_raw) for r in records]
        for i, fut in enumerate(concurrent.futures.as_completed(futs), 1):
            r = fut.result()
            results.append(r)
            if i % 10 == 0 or i == len(futs):
                print(f"progress {i}/{len(futs)}", file=sys.stderr)

    if args.output:
        write_jsonl(results, args.output)
    print_metrics(results)


if __name__ == "__main__":
    main()
