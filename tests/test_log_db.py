"""log_db.py 单元测试 — 日志写入、筛选分页、详情、统计"""

from datetime import datetime, timedelta

import pytest

import log_db


@pytest.fixture
def db(tmp_path, monkeypatch):
    monkeypatch.setattr(log_db, "DB_PATH", str(tmp_path / "logs" / "request_logs.db"))
    log_db.init_db()
    return log_db


def ts(**delta):
    return (datetime.now() - timedelta(**delta)).strftime("%Y-%m-%d %H:%M:%S")


def add(db, **overrides):
    payload = {
        "timestamp": ts(minutes=1),
        "client_ip": "10.0.0.1",
        "method": "POST",
        "path": "/v1/chat/completions",
        "status_code": 200,
        "duration_ms": 1200.0,
    }
    payload.update(overrides)
    return db.insert_log(**payload)


class TestInsertLog:
    def test_returns_incrementing_row_ids(self, db):
        first = add(db)
        second = add(db)
        assert first == 1
        assert second == 2

    def test_persists_all_fields(self, db):
        log_id = add(
            db,
            request_body='{"resume": "a"}',
            response_body='{"score": 80}',
            use_scoring_rules=True,
            model="Qwen/Qwen3-8B-AWQ",
            prompt_tokens=120,
            completion_tokens=60,
            error_message=None,
        )
        detail = db.get_log_detail(log_id)
        assert detail["request_body"] == '{"resume": "a"}'
        assert detail["response_body"] == '{"score": 80}'
        assert detail["use_scoring_rules"] == 1
        assert detail["model"] == "Qwen/Qwen3-8B-AWQ"
        assert detail["prompt_tokens"] == 120
        assert detail["completion_tokens"] == 60
        assert detail["created_at"]

    def test_optional_fields_default_to_null(self, db):
        detail = db.get_log_detail(add(db))
        assert detail["request_body"] is None
        assert detail["error_message"] is None
        assert detail["use_scoring_rules"] == 0

    def test_returns_minus_one_when_insert_fails(self, db):
        # dict 无法被 sqlite3 绑定，插入失败时不应抛异常，只返回 -1
        assert add(db, model={"unsupported": "type"}) == -1
        assert db.query_logs()["total"] == 0

    def test_init_db_is_idempotent(self, db):
        add(db)
        db.init_db()
        assert db.query_logs()["total"] == 1


class TestGetLogDetail:
    def test_missing_id_returns_none(self, db):
        assert db.get_log_detail(4242) is None


class TestQueryLogs:
    def test_empty_database(self, db):
        result = db.query_logs()
        assert result == {"total": 0, "page": 1, "page_size": 20, "total_pages": 0, "data": []}

    def test_orders_by_timestamp_desc(self, db):
        add(db, timestamp="2026-01-01 10:00:00", client_ip="1.1.1.1")
        add(db, timestamp="2026-01-02 10:00:00", client_ip="2.2.2.2")
        rows = db.query_logs()["data"]
        assert [row["client_ip"] for row in rows] == ["2.2.2.2", "1.1.1.1"]

    def test_response_body_is_excluded_from_list(self, db):
        add(db, response_body="huge payload")
        assert "response_body" not in db.query_logs()["data"][0]

    def test_time_range_filter(self, db):
        add(db, timestamp="2026-01-01 10:00:00")
        add(db, timestamp="2026-01-05 10:00:00")
        add(db, timestamp="2026-01-10 10:00:00")
        result = db.query_logs(start_time="2026-01-02 00:00:00", end_time="2026-01-06 00:00:00")
        assert result["total"] == 1
        assert result["data"][0]["timestamp"] == "2026-01-05 10:00:00"

    def test_client_ip_filter_is_exact(self, db):
        add(db, client_ip="10.0.0.1")
        add(db, client_ip="10.0.0.10")
        assert db.query_logs(client_ip="10.0.0.1")["total"] == 1

    def test_status_code_filter_matches_zero_and_errors(self, db):
        add(db, status_code=200)
        add(db, status_code=503)
        assert db.query_logs(status_code=503)["total"] == 1
        assert db.query_logs(status_code=200)["total"] == 1

    @pytest.mark.parametrize("flag,expected", [(True, 1), (False, 2), (None, 3)])
    def test_use_scoring_rules_filter(self, db, flag, expected):
        add(db, use_scoring_rules=True)
        add(db, use_scoring_rules=False)
        add(db, use_scoring_rules=False)
        assert db.query_logs(use_scoring_rules=flag)["total"] == expected

    def test_keyword_matches_request_or_response_body(self, db):
        add(db, request_body="结构化提取 简历A")
        add(db, response_body="职能匹配 简历B")
        add(db, request_body="unrelated")
        assert db.query_logs(keyword="简历")["total"] == 2
        assert db.query_logs(keyword="职能匹配")["total"] == 1

    def test_combined_filters_are_anded(self, db):
        add(db, client_ip="10.0.0.1", status_code=200, request_body="hit")
        add(db, client_ip="10.0.0.1", status_code=503, request_body="hit")
        add(db, client_ip="10.0.0.2", status_code=200, request_body="hit")
        result = db.query_logs(client_ip="10.0.0.1", status_code=200, keyword="hit")
        assert result["total"] == 1

    def test_pagination(self, db):
        for index in range(5):
            add(db, timestamp=f"2026-01-0{index + 1} 10:00:00")
        page1 = db.query_logs(page=1, page_size=2)
        page2 = db.query_logs(page=2, page_size=2)
        page3 = db.query_logs(page=3, page_size=2)
        assert page1["total"] == 5
        assert page1["total_pages"] == 3
        assert len(page1["data"]) == 2
        assert page3["page"] == 3
        assert len(page3["data"]) == 1
        assert {row["id"] for row in page1["data"]}.isdisjoint({row["id"] for row in page2["data"]})

    def test_page_beyond_range_returns_empty_data(self, db):
        add(db)
        assert db.query_logs(page=9, page_size=20)["data"] == []


class TestGetStats:
    def test_empty_database(self, db):
        stats = db.get_stats()
        assert stats["hours"] == 24
        assert stats["total_requests"] == 0
        assert stats["success_rate"] == 0
        assert stats["avg_duration_ms"] == 0
        assert stats["hourly_stats"] == []

    def test_counts_success_rate_and_avg_duration(self, db):
        add(db, status_code=200, duration_ms=1000)
        add(db, status_code=200, duration_ms=3000)
        add(db, status_code=503, duration_ms=500)
        stats = db.get_stats()
        assert stats["total_requests"] == 3
        assert stats["success_requests"] == 2
        assert stats["success_rate"] == 66.67
        assert stats["avg_duration_ms"] == 1500.0

    def test_counts_requests_with_scoring_rules(self, db):
        add(db, use_scoring_rules=True)
        add(db, use_scoring_rules=False)
        assert db.get_stats()["with_scoring_rules"] == 1

    def test_ignores_rows_outside_the_time_window(self, db):
        add(db, timestamp=ts(minutes=5))
        add(db, timestamp=ts(hours=48))
        assert db.get_stats(hours=24)["total_requests"] == 1
        assert db.get_stats(hours=72)["total_requests"] == 2

    def test_null_durations_are_skipped_in_average(self, db):
        add(db, duration_ms=None)
        add(db, duration_ms=2000)
        assert db.get_stats()["avg_duration_ms"] == 2000.0

    def test_groups_by_hour_ip_and_status(self, db):
        add(db, timestamp=ts(minutes=1), client_ip="10.0.0.1", status_code=200)
        add(db, timestamp=ts(minutes=2), client_ip="10.0.0.1", status_code=200)
        add(db, timestamp=ts(minutes=3), client_ip="10.0.0.2", status_code=503)
        stats = db.get_stats()
        assert sum(row["count"] for row in stats["hourly_stats"]) == 3
        assert stats["top_ips"][0] == {"client_ip": "10.0.0.1", "count": 2}
        assert {row["status_code"]: row["count"] for row in stats["status_distribution"]} == {200: 2, 503: 1}
