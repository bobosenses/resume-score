"""throttle/resume_stats.py 单元测试 — 窗口解析、轮次分类、耗时统计"""

import json
import sqlite3
import sys
from datetime import datetime, timedelta, timezone

import pytest

import resume_stats


def make_row(**overrides):
    row = {"duration_ms": 1000.0, "completion_tokens": 100, "request_body": "{}"}
    row.update(overrides)
    return row


def body(max_tokens, user_content=""):
    return json.dumps({
        "max_tokens": max_tokens,
        "messages": [
            {"role": "system", "content": "rules"},
            {"role": "user", "content": user_content},
        ],
    })


class TestParseWindow:
    def test_minutes(self):
        mode, where, label = resume_stats.parse_window("30m")
        assert mode == "time"
        assert "-30 minutes" in where
        assert label == "30m"

    def test_hours(self):
        mode, where, label = resume_stats.parse_window("2h")
        assert mode == "time"
        assert "-2 hours" in where
        assert label == "2h"

    def test_count(self):
        assert resume_stats.parse_window("50") == ("count", 50, "最近50条")

    def test_blank_and_none_default_to_10m(self):
        for arg in (None, "", "   "):
            mode, where, label = resume_stats.parse_window(arg)
            assert (mode, label) == ("time", "10m")
            assert "-10 minutes" in where

    def test_invalid_falls_back_to_10m(self):
        mode, where, label = resume_stats.parse_window("abc")
        assert (mode, label) == ("time", "10m")
        assert "-10 minutes" in where

    def test_surrounding_whitespace_is_stripped(self):
        assert resume_stats.parse_window("  5m  ")[2] == "5m"


class TestClassifyRow:
    @pytest.mark.parametrize("max_tokens,expected", [(600, "r1"), (720, "r4")])
    def test_by_max_tokens(self, max_tokens, expected):
        assert resume_stats.classify_row(make_row(request_body=body(max_tokens))) == expected

    def test_r3_when_user_content_mentions_function(self):
        row = make_row(request_body=body(360, "请判断职能是否匹配"))
        assert resume_stats.classify_row(row) == "r3"

    def test_r2_when_user_content_is_product(self):
        row = make_row(request_body=body(360, "请判断产品是否匹配"))
        assert resume_stats.classify_row(row) == "r2"

    def test_r3_detection_only_looks_at_first_80_chars(self):
        row = make_row(request_body=body(360, "产品" * 60 + "职能"))
        assert resume_stats.classify_row(row) == "r2"

    def test_r3_uses_first_user_message_only(self):
        request_body = json.dumps({
            "max_tokens": 360,
            "messages": [
                {"role": "user", "content": "产品匹配"},
                {"role": "user", "content": "职能匹配"},
            ],
        })
        assert resume_stats.classify_row(make_row(request_body=request_body)) == "r2"

    def test_missing_user_message_is_treated_as_r2(self):
        request_body = json.dumps({"max_tokens": 360, "messages": [{"role": "system", "content": "职能"}]})
        assert resume_stats.classify_row(make_row(request_body=request_body)) == "r2"

    def test_null_user_content_does_not_raise(self):
        request_body = json.dumps({"max_tokens": 360, "messages": [{"role": "user", "content": None}]})
        assert resume_stats.classify_row(make_row(request_body=request_body)) == "r2"

    def test_unknown_max_tokens_returns_none(self):
        assert resume_stats.classify_row(make_row(request_body=body(1024))) is None

    def test_missing_max_tokens_returns_none(self):
        assert resume_stats.classify_row(make_row(request_body=json.dumps({}))) is None

    def test_invalid_json_returns_none(self):
        assert resume_stats.classify_row(make_row(request_body="not json")) is None


class TestPctl:
    def test_empty_returns_zero(self):
        assert resume_stats.pctl([], 0.5) == 0

    def test_median(self):
        assert resume_stats.pctl([1, 2, 3, 4, 5], 0.5) == 3

    def test_unsorted_input_is_sorted(self):
        assert resume_stats.pctl([5, 1, 3], 0.5) == 3

    def test_high_percentile_clamps_to_last_element(self):
        assert resume_stats.pctl([1, 2, 3], 0.99) == 3

    def test_result_is_rounded_to_two_decimals(self):
        assert resume_stats.pctl([1.23456], 0.5) == 1.23


class TestStatsFor:
    def test_empty_returns_zeroed_stats(self):
        stats = resume_stats.stats_for([])
        assert stats["n"] == 0
        assert stats["avg"] == 0
        assert stats["distribution"] == []

    def test_aggregates_durations_and_tokens(self):
        rows = [
            make_row(duration_ms=1000, completion_tokens=100),
            make_row(duration_ms=3000, completion_tokens=200),
            make_row(duration_ms=11000, completion_tokens=300),
        ]
        stats = resume_stats.stats_for(rows)
        assert stats["n"] == 3
        assert stats["min"] == 1.0
        assert stats["max"] == 11.0
        assert stats["avg"] == 5.0
        assert stats["p50"] == 3.0
        assert stats["avgTok"] == 200

    def test_null_completion_tokens_count_as_zero(self):
        stats = resume_stats.stats_for([
            make_row(duration_ms=1000, completion_tokens=None),
            make_row(duration_ms=1000, completion_tokens=100),
        ])
        assert stats["avgTok"] == 50

    def test_default_buckets_always_present(self):
        stats = resume_stats.stats_for([make_row(duration_ms=1000)])
        labels = [bucket["range"] for bucket in stats["distribution"]]
        assert labels == ["<2s", "2-5s", "5-10s", "10-15s"]
        assert stats["distribution"][0]["count"] == 1

    def test_slow_buckets_appear_only_when_non_empty(self):
        stats = resume_stats.stats_for([make_row(duration_ms=1000), make_row(duration_ms=65000)])
        by_label = {bucket["range"]: bucket["count"] for bucket in stats["distribution"]}
        assert by_label[">60s"] == 1
        assert "15-30s" not in by_label

    def test_bucket_boundaries_are_left_inclusive(self):
        stats = resume_stats.stats_for([make_row(duration_ms=2000)])
        by_label = {bucket["range"]: bucket["count"] for bucket in stats["distribution"]}
        assert by_label["<2s"] == 0
        assert by_label["2-5s"] == 1


def seed_db(path, rows):
    conn = sqlite3.connect(path)
    conn.execute("""
        CREATE TABLE request_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp TEXT, path TEXT, status_code INTEGER,
            duration_ms REAL, request_body TEXT, completion_tokens INTEGER
        )
    """)
    for row in rows:
        conn.execute(
            "INSERT INTO request_logs (timestamp, path, status_code, duration_ms, request_body, completion_tokens)"
            " VALUES (?,?,?,?,?,?)",
            row,
        )
    conn.commit()
    conn.close()


def beijing_now():
    """DB 时间戳按东八区存储（SQL 里用 datetime('now','+8 hours')）"""
    return (datetime.now(timezone.utc) + timedelta(hours=8)).strftime("%Y-%m-%d %H:%M:%S")


def log_row(max_tokens, timestamp="2024-01-01 10:00:00", duration_ms=1000, user_content=""):
    return (timestamp, "/v1/chat/completions", 200, duration_ms, body(max_tokens, user_content), 100)


def run_main(monkeypatch, capsys, arg, db_path):
    monkeypatch.setattr(resume_stats, "DB_PATH", str(db_path))
    monkeypatch.setattr(sys, "argv", ["resume_stats.py", arg] if arg else ["resume_stats.py"])
    resume_stats.main()
    return json.loads(capsys.readouterr().out)


class TestMain:
    def test_time_window_aggregates_four_rounds(self, tmp_path, monkeypatch, capsys):
        db_path = tmp_path / "logs.db"
        now = beijing_now()
        seed_db(db_path, [
            log_row(600, now, 1000),
            log_row(360, now, 2000, "产品匹配"),
            log_row(360, now, 3000, "职能匹配"),
            log_row(720, now, 4000),
        ])
        result = run_main(monkeypatch, capsys, "1h", db_path)
        assert result["window"] == "1h"
        assert result["totalResumes"] == 1
        assert result["totalCalls"] == {"r1": 1, "r2": 1, "r3": 1, "r4": 1}
        assert result["fullResumeAvg"] == 10.0
        assert result["windowSec"] == 1
        assert result["perMinute"][0]["count"] == 1

    def test_rows_outside_window_are_excluded(self, tmp_path, monkeypatch, capsys):
        db_path = tmp_path / "logs.db"
        seed_db(db_path, [log_row(600, "2000-01-01 00:00:00")])
        result = run_main(monkeypatch, capsys, "10m", db_path)
        assert result["totalCalls"]["r1"] == 0
        assert result["timeRange"] is None
        assert result["windowSec"] == 0
        assert result["throughputPerMin"] == 0
        assert result["fullResumeAvg"] == 0

    def test_fast_and_failed_requests_are_ignored(self, tmp_path, monkeypatch, capsys):
        db_path = tmp_path / "logs.db"
        now = beijing_now()
        seed_db(db_path, [
            (now, "/v1/chat/completions", 200, 50, body(600), 100),
            (now, "/v1/chat/completions", 500, 5000, body(600), 100),
            (now, "/v1/models", 200, 5000, body(600), 100),
        ])
        result = run_main(monkeypatch, capsys, "1h", db_path)
        assert result["totalCalls"]["r1"] == 0

    def test_count_window_keeps_only_latest_n_per_round(self, tmp_path, monkeypatch, capsys):
        db_path = tmp_path / "logs.db"
        now = beijing_now()
        seed_db(db_path, [log_row(600, now, ms) for ms in (1000, 2000, 3000)])
        result = run_main(monkeypatch, capsys, "2", db_path)
        assert result["window"] == "最近2条"
        assert result["totalCalls"]["r1"] == 2
        assert result["perRound"]["r1"]["avg"] == 2.5

    def test_default_window_when_no_argument(self, tmp_path, monkeypatch, capsys):
        db_path = tmp_path / "logs.db"
        seed_db(db_path, [])
        result = run_main(monkeypatch, capsys, None, db_path)
        assert result["window"] == "10m"

    def test_db_error_reports_json_and_exits_nonzero(self, tmp_path, monkeypatch, capsys):
        db_path = tmp_path / "missing.db"
        db_path.write_text("not a database")
        monkeypatch.setattr(resume_stats, "DB_PATH", str(db_path))
        monkeypatch.setattr(sys, "argv", ["resume_stats.py", "10m"])
        with pytest.raises(SystemExit) as exc:
            resume_stats.main()
        assert exc.value.code == 1
        assert "error" in json.loads(capsys.readouterr().out)
