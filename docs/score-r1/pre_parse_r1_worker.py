#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
R1 预解析跑批 worker

功能：
- 从 resume_detail 读取未缓存简历
- 调用 vLLM OpenAI-compatible /v1/chat/completions 只跑 R1
- 将 R1 JSON 写入 resume_r1_cache
- 失败写入 resume_r1_failed
- 支持 limit、断点续跑、失败重试、并发控制、ETA 日志

示例：
python docs/score-r1/pre_parse_r1_worker.py \
  --vllm-url http://127.0.0.1:8003/v1/chat/completions \
  --model /root/vLLM/models/Qwen3-8B-AWQ \
  --prompt-version r1-v20260626 \
  --limit 1000 \
  --batch-size 200 \
  --concurrency 100
"""

import argparse
import asyncio
import json
import os
import re
import signal
import sys
import time
from typing import Any, Dict, List, Optional, Tuple

import httpx
import pymysql


DEFAULT_MODEL = "/root/vLLM/models/Qwen3-8B-AWQ"

R1_SYS_PROMPT = (
    "你是简历信息提取专家。输出紧凑JSON（无空格无换行），不要额外文字。\n\n"
    "提取要点：\n"
    "- 行业：从公司业务/产品领域推断\n"
    "- mainProduct：最近工作核心产品名，20字内\n"
    "- mainProductDetail：1句话描述产品做什么，50字内\n"
    "- mainFunction：核心职能方向（非Title），15字内\n"
    "- mainFunctionDetail：职能内容+技术栈，50字内\n"
    "- otherProducts：历史其他产品，最多5个\n"
    "- experiences：按时间倒序的工作经历数组，最多5段，每段含：\n"
    "  · company公司名、title职位\n"
    "  · start/end 起止时间(YYYY-MM 格式；end为\"至今\"也可)\n"
    "  · description 该段工作描述(简历原文摘录，120字内，包含职责动词如\"负责/主导/参与\"等)\n"
    "- 无法确定填\"未知\"\n\n"
    'JSON格式：{"industry":"","mainProduct":"","mainProductDetail":"","otherProducts":[],"mainFunction":"","mainFunctionDetail":"","totalYears":0,"age":0,"latestCompany":"","latestPosition":"","education":"","school":"","jobCount":0,"avgTenure":0,"hasGap":false,"spcMention":false,"workLocation":"","willingToRelocate":false,"experiences":[{"company":"","title":"","start":"","end":"","description":""}]}'
)

STOP = False


def _handle_stop(signum, frame):
    global STOP
    STOP = True
    print(f"\n[signal] received {signum}, will stop after current batch...", flush=True)


signal.signal(signal.SIGINT, _handle_stop)
signal.signal(signal.SIGTERM, _handle_stop)


def db_config() -> Dict[str, Any]:
    return {
        "host": os.environ["MYSQL_HOST"],
        "port": int(os.environ.get("MYSQL_PORT", "3306")),
        "user": os.environ["MYSQL_USER"],
        "password": os.environ["MYSQL_PASSWORD"],
        "database": os.environ["MYSQL_DATABASE"],
        "charset": "utf8mb4",
        "autocommit": False,
    }


def get_conn():
    return pymysql.connect(**db_config())


def extract_json_obj(text: str) -> Dict[str, Any]:
    """从模型输出中提取 JSON object。"""
    if not text:
        raise ValueError("empty model output")
    text = text.strip()
    try:
        obj = json.loads(text)
        if isinstance(obj, dict):
            return obj
        raise ValueError("json is not object")
    except Exception:
        pass

    s = text.find("{")
    e = text.rfind("}")
    if s >= 0 and e > s:
        obj = json.loads(text[s : e + 1])
        if isinstance(obj, dict):
            return obj
    raise ValueError("cannot parse json object from model output")


def normalize_r1(obj: Dict[str, Any]) -> Dict[str, Any]:
    """补默认字段，减少线上读取时的空值风险。"""
    defaults = {
        "industry": "未知",
        "mainProduct": "未知",
        "mainProductDetail": "未知",
        "otherProducts": [],
        "mainFunction": "未知",
        "mainFunctionDetail": "未知",
        "totalYears": 0,
        "age": 0,
        "latestCompany": "未知",
        "latestPosition": "未知",
        "education": "未知",
        "school": "未知",
        "jobCount": 0,
        "avgTenure": 0,
        "hasGap": False,
        "spcMention": False,
        "workLocation": "",
        "willingToRelocate": False,
        "experiences": [],
    }
    out = dict(defaults)
    out.update({k: v for k, v in obj.items() if v is not None})
    if not isinstance(out.get("otherProducts"), list):
        out["otherProducts"] = []
    if not isinstance(out.get("experiences"), list):
        out["experiences"] = []
    # 限制 experiences 字段，避免极端输出撑爆
    norm_exps = []
    for e in out["experiences"][:8]:
        if not isinstance(e, dict):
            continue
        norm_exps.append({
            "company": str(e.get("company", ""))[:80],
            "title": str(e.get("title", ""))[:80],
            "start": str(e.get("start", ""))[:20],
            "end": str(e.get("end", ""))[:20],
            "description": str(e.get("description", ""))[:240],
        })
    out["experiences"] = norm_exps
    return out


def count_total_todo(prompt_version: str, retry_failed: bool = False) -> int:
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            if retry_failed:
                cur.execute(
                    "SELECT COUNT(*) FROM resume_r1_failed f "
                    "LEFT JOIN resume_r1_cache c ON c.resume_id=f.resume_id AND c.prompt_version=%s "
                    "WHERE f.prompt_version=%s AND c.resume_id IS NULL",
                    (prompt_version, prompt_version),
                )
            else:
                cur.execute(
                    "SELECT COUNT(*) FROM resume_detail r "
                    "LEFT JOIN resume_r1_cache c ON c.resume_id=r.resume_id AND c.prompt_version=%s "
                    "WHERE r.raw_resume_content IS NOT NULL AND r.raw_resume_content<>'' AND c.resume_id IS NULL",
                    (prompt_version,),
                )
            return int(cur.fetchone()[0])
    finally:
        conn.close()


def fetch_batch(prompt_version: str, batch_size: int, retry_failed: bool = False) -> List[Tuple[str, str]]:
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            if retry_failed:
                cur.execute(
                    "SELECT r.resume_id, r.raw_resume_content "
                    "FROM resume_r1_failed f "
                    "JOIN resume_detail r ON r.resume_id=f.resume_id "
                    "LEFT JOIN resume_r1_cache c ON c.resume_id=f.resume_id AND c.prompt_version=%s "
                    "WHERE f.prompt_version=%s AND c.resume_id IS NULL "
                    "ORDER BY f.updated_at ASC LIMIT %s",
                    (prompt_version, prompt_version, batch_size),
                )
            else:
                cur.execute(
                    "SELECT r.resume_id, r.raw_resume_content "
                    "FROM resume_detail r "
                    "LEFT JOIN resume_r1_cache c ON c.resume_id=r.resume_id AND c.prompt_version=%s "
                    "WHERE r.raw_resume_content IS NOT NULL AND r.raw_resume_content<>'' AND c.resume_id IS NULL "
                    "ORDER BY r.create_time ASC LIMIT %s",
                    (prompt_version, batch_size),
                )
            return [(str(rid), txt or "") for rid, txt in cur.fetchall()]
    finally:
        conn.close()


def write_success(rows: List[Tuple[str, str, int, int, str]]) -> None:
    """rows: (resume_id, r1_json_str, cost_ms, output_chars, prompt_version)"""
    if not rows:
        return
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.executemany(
                "INSERT INTO resume_r1_cache "
                "(resume_id, r1_json, cost_ms, output_chars, prompt_version) "
                "VALUES (%s,%s,%s,%s,%s) "
                "ON DUPLICATE KEY UPDATE "
                "r1_json=VALUES(r1_json), cost_ms=VALUES(cost_ms), output_chars=VALUES(output_chars), "
                "prompt_version=VALUES(prompt_version), updated_at=CURRENT_TIMESTAMP",
                rows,
            )
            # 成功后删除失败记录
            cur.executemany(
                "DELETE FROM resume_r1_failed WHERE resume_id=%s AND prompt_version=%s",
                [(rid, pv) for rid, _, _, _, pv in rows],
            )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def write_failed(rows: List[Tuple[str, str, str, int]]) -> None:
    """rows: (resume_id, prompt_version, error_message, cost_ms)"""
    if not rows:
        return
    conn = get_conn()
    try:
        with conn.cursor() as cur:
            cur.executemany(
                "INSERT INTO resume_r1_failed "
                "(resume_id, prompt_version, error_message, retry_count, last_cost_ms) "
                "VALUES (%s,%s,%s,1,%s) "
                "ON DUPLICATE KEY UPDATE "
                "error_message=VALUES(error_message), retry_count=retry_count+1, "
                "last_cost_ms=VALUES(last_cost_ms), updated_at=CURRENT_TIMESTAMP",
                rows,
            )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


async def call_r1(client: httpx.AsyncClient, args: argparse.Namespace, resume_text: str) -> Tuple[Dict[str, Any], int, int]:
    payload = {
        "model": args.model,
        "messages": [
            {"role": "system", "content": R1_SYS_PROMPT},
            {"role": "user", "content": "提取简历信息：\n\n" + resume_text},
        ],
        "stream": False,
        "max_tokens": args.max_tokens,
        "temperature": 0,
        "frequency_penalty": 0.3,
        "chat_template_kwargs": {"enable_thinking": False},
        "seed": 42,
    }
    t0 = time.time()
    resp = await client.post(args.vllm_url, json=payload)
    cost_ms = int((time.time() - t0) * 1000)
    resp.raise_for_status()
    data = resp.json()
    content = data.get("choices", [{}])[0].get("message", {}).get("content", "")
    obj = normalize_r1(extract_json_obj(content))
    return obj, cost_ms, len(content)


async def process_batch(args: argparse.Namespace, batch: List[Tuple[str, str]]) -> Tuple[int, int, List[int]]:
    sem = asyncio.Semaphore(args.concurrency)
    timeout = httpx.Timeout(args.timeout)
    limits = httpx.Limits(max_connections=args.concurrency + 20, max_keepalive_connections=args.concurrency + 20)
    success_rows: List[Tuple[str, str, int, int, str]] = []
    failed_rows: List[Tuple[str, str, str, int]] = []
    costs: List[int] = []

    async with httpx.AsyncClient(timeout=timeout, limits=limits) as client:
        async def one(resume_id: str, text: str):
            async with sem:
                if STOP:
                    return
                t0 = time.time()
                try:
                    obj, cost_ms, out_chars = await call_r1(client, args, text)
                    costs.append(cost_ms)
                    success_rows.append((resume_id, json.dumps(obj, ensure_ascii=False, separators=(",", ":")), cost_ms, out_chars, args.prompt_version))
                except Exception as e:
                    cost_ms = int((time.time() - t0) * 1000)
                    msg = repr(e)
                    if len(msg) > 2000:
                        msg = msg[:2000]
                    failed_rows.append((resume_id, args.prompt_version, msg, cost_ms))

        await asyncio.gather(*(one(rid, txt) for rid, txt in batch))

    write_success(success_rows)
    write_failed(failed_rows)
    return len(success_rows), len(failed_rows), costs


def fmt_seconds(sec: float) -> str:
    if sec < 60:
        return f"{sec:.0f}s"
    if sec < 3600:
        return f"{sec/60:.1f}m"
    if sec < 86400:
        return f"{sec/3600:.1f}h"
    return f"{sec/86400:.1f}d"


async def main_async(args: argparse.Namespace) -> None:
    print("=== R1 pre-parse worker ===", flush=True)
    print(f"vllm_url       = {args.vllm_url}", flush=True)
    print(f"model          = {args.model}", flush=True)
    print(f"prompt_version = {args.prompt_version}", flush=True)
    print(f"batch_size     = {args.batch_size}", flush=True)
    print(f"concurrency    = {args.concurrency}", flush=True)
    print(f"limit          = {args.limit or 'none'}", flush=True)
    print(f"retry_failed   = {args.retry_failed}", flush=True)

    total_todo = count_total_todo(args.prompt_version, args.retry_failed)
    if args.limit:
        total_todo = min(total_todo, args.limit)
    print(f"todo           = {total_todo}", flush=True)

    started = time.time()
    done = 0
    ok_total = 0
    fail_total = 0
    last_log_done = 0
    all_recent_costs: List[int] = []

    while not STOP:
        if args.limit and done >= args.limit:
            break
        remain_limit = args.limit - done if args.limit else args.batch_size
        size = min(args.batch_size, remain_limit)
        if size <= 0:
            break

        batch = fetch_batch(args.prompt_version, size, args.retry_failed)
        if not batch:
            print("no more rows", flush=True)
            break

        t0 = time.time()
        ok, fail, costs = await process_batch(args, batch)
        batch_sec = time.time() - t0
        done += ok + fail
        ok_total += ok
        fail_total += fail
        all_recent_costs.extend(costs)
        if len(all_recent_costs) > 2000:
            all_recent_costs = all_recent_costs[-2000:]

        if done - last_log_done >= args.log_every or done >= total_todo or fail:
            elapsed = time.time() - started
            speed = ok_total / elapsed * 60 if elapsed > 0 else 0
            eta = (total_todo - done) / (speed / 60) if speed > 0 and total_todo else 0
            avg_cost = sum(all_recent_costs) / len(all_recent_costs) if all_recent_costs else 0
            batch_speed = ok / batch_sec * 60 if batch_sec > 0 else 0
            print(
                f"progress done={done}/{total_todo} ok={ok_total} fail={fail_total} "
                f"speed={speed:.1f}/min batch={batch_speed:.1f}/min "
                f"avg_r1={avg_cost:.0f}ms eta={fmt_seconds(eta)}",
                flush=True,
            )
            last_log_done = done

    elapsed = time.time() - started
    speed = ok_total / elapsed * 60 if elapsed > 0 else 0
    print("=== finished ===", flush=True)
    print(f"ok={ok_total} fail={fail_total} elapsed={fmt_seconds(elapsed)} speed={speed:.1f}/min", flush=True)


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="R1 pre-parse worker")
    p.add_argument("--vllm-url", default="http://127.0.0.1:8003/v1/chat/completions")
    p.add_argument("--model", default=DEFAULT_MODEL)
    p.add_argument("--prompt-version", required=True)
    p.add_argument("--batch-size", type=int, default=200)
    p.add_argument("--concurrency", type=int, default=50)
    p.add_argument("--limit", type=int, default=0, help="最多处理多少条; 0=不限")
    p.add_argument("--retry-failed", action="store_true", help="从 resume_r1_failed 重试")
    p.add_argument("--max-tokens", type=int, default=800)
    p.add_argument("--timeout", type=float, default=120.0)
    p.add_argument("--log-every", type=int, default=500)
    args = p.parse_args()
    if args.concurrency <= 0:
        raise SystemExit("--concurrency must be > 0")
    if args.batch_size < args.concurrency:
        print("[warn] batch-size < concurrency; concurrency cannot be fully used", flush=True)
    return args


def main() -> None:
    args = parse_args()
    for k in ["MYSQL_HOST", "MYSQL_USER", "MYSQL_PASSWORD", "MYSQL_DATABASE"]:
        if not os.environ.get(k):
            raise SystemExit(f"missing env {k}; did you source .env.local?")
    asyncio.run(main_async(args))


if __name__ == "__main__":
    main()
