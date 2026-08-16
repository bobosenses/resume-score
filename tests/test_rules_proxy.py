"""rules_proxy.py 单元测试 — 规则热加载、落盘、注入、日志接口与 vLLM 代理"""

import json
from datetime import datetime

import pytest

pytest.importorskip("fastapi", reason="rules_proxy 依赖 fastapi")
pytest.importorskip("uvicorn", reason="rules_proxy 依赖 uvicorn")
from fastapi.testclient import TestClient  # noqa: E402

import rules_proxy  # noqa: E402


@pytest.fixture
def rules_file(tmp_path, monkeypatch):
    path = tmp_path / "config" / "scoring_rules.json"
    monkeypatch.setattr(rules_proxy, "RULES_FILE", str(path))
    return path


def write_rules(path, **overrides):
    payload = {"enabled": True, "version": "3.0", "system_prompt": "你是简历评分专家", "rules": "Layer0 四维门槛"}
    payload.update(overrides)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    return payload


@pytest.fixture
def client():
    with TestClient(rules_proxy.app) as test_client:
        yield test_client


class TestLoadScoringRules:
    def test_reads_json_file(self, rules_file):
        write_rules(rules_file, version="9.9")
        assert rules_proxy.load_scoring_rules()["version"] == "9.9"

    def test_missing_file_is_reported_as_disabled(self, rules_file):
        rules = rules_proxy.load_scoring_rules()
        assert rules == {"enabled": False, "error": "规则文件不存在"}

    def test_invalid_json_is_reported_as_disabled(self, rules_file):
        rules_file.parent.mkdir(parents=True, exist_ok=True)
        rules_file.write_text("{not json", encoding="utf-8")
        assert rules_proxy.load_scoring_rules() == {"enabled": False, "error": "规则文件格式错误"}


class TestSaveScoringRules:
    def test_creates_missing_directory_and_stamps_updated_at(self, rules_file):
        data = {"enabled": True, "rules": "R"}
        rules_proxy.save_scoring_rules(data)
        assert rules_file.exists()
        assert data["updated_at"].endswith("+08:00")

    def test_round_trips_unicode_without_escaping(self, rules_file):
        rules_proxy.save_scoring_rules({"rules": "职能不匹配封顶 30 分"})
        assert "职能不匹配封顶" in rules_file.read_text(encoding="utf-8")
        assert rules_proxy.load_scoring_rules()["rules"] == "职能不匹配封顶 30 分"


class TestInjectRulesIntoMessages:
    def test_prepends_system_message_with_rules(self):
        messages = [{"role": "user", "content": "简历"}]
        result = rules_proxy.inject_rules_into_messages(
            messages, {"enabled": True, "system_prompt": "P", "rules": "R"}
        )
        assert result[0] == {"role": "system", "content": "P\n\n=== 打分规则 ===\nR"}
        assert result[1:] == messages

    def test_drops_caller_supplied_system_messages(self):
        result = rules_proxy.inject_rules_into_messages(
            [{"role": "system", "content": "旧规则"}, {"role": "user", "content": "简历"}],
            {"system_prompt": "P", "rules": "R"},
        )
        assert [msg["role"] for msg in result] == ["system", "user"]
        assert "旧规则" not in result[0]["content"]

    def test_missing_enabled_defaults_to_injecting(self):
        result = rules_proxy.inject_rules_into_messages([{"role": "user", "content": "x"}], {"rules": "R"})
        assert result[0]["role"] == "system"

    def test_disabled_config_returns_messages_unchanged(self):
        messages = [{"role": "user", "content": "x"}]
        assert rules_proxy.inject_rules_into_messages(messages, {"enabled": False, "rules": "R"}) is messages

    def test_does_not_mutate_input_list(self):
        messages = [{"role": "user", "content": "x"}]
        rules_proxy.inject_rules_into_messages(messages, {"rules": "R"})
        assert messages == [{"role": "user", "content": "x"}]


class TestGetScoringRulesApi:
    def test_short_rules_are_returned_inline(self, client, rules_file):
        write_rules(rules_file, rules="短规则")
        body = client.get("/api/scoring-rules").json()
        assert body["rules"] == "短规则"
        assert "rules_preview" not in body

    def test_long_rules_are_truncated_into_preview(self, client, rules_file):
        write_rules(rules_file, rules="规" * 300)
        body = client.get("/api/scoring-rules").json()
        assert "rules" not in body
        assert body["rules_length"] == 300
        assert body["rules_preview"] == "规" * 200 + "..."


class TestUpdateScoringRulesApi:
    def test_persists_rules_and_keeps_existing_metadata(self, client, rules_file):
        write_rules(rules_file, version="3.0", description="旧描述")
        response = client.put("/api/scoring-rules", json={"rules": "新规则"})
        assert response.status_code == 200
        assert response.json()["rules_length"] == 3
        saved = rules_proxy.load_scoring_rules()
        assert saved["rules"] == "新规则"
        assert saved["version"] == "3.0"
        assert saved["description"] == "旧描述"

    def test_overrides_optional_metadata_when_provided(self, client, rules_file):
        write_rules(rules_file, version="3.0")
        client.put(
            "/api/scoring-rules",
            json={"rules": "R", "enabled": False, "system_prompt": "SP", "version": "4.0", "description": "D"},
        )
        saved = rules_proxy.load_scoring_rules()
        assert saved["enabled"] is False
        assert saved["system_prompt"] == "SP"
        assert saved["version"] == "4.0"
        assert saved["description"] == "D"

    def test_missing_rules_field_is_rejected(self, client, rules_file):
        response = client.put("/api/scoring-rules", json={"enabled": True})
        assert response.status_code == 400
        assert response.json()["detail"] == "缺少 rules 字段"

    def test_invalid_json_body_is_rejected(self, client, rules_file):
        response = client.put(
            "/api/scoring-rules", content=b"not json", headers={"Content-Type": "application/json"}
        )
        assert response.status_code == 400
        assert response.json()["detail"] == "无效的 JSON 格式"

    def test_works_when_rules_file_does_not_exist_yet(self, client, rules_file):
        response = client.put("/api/scoring-rules", json={"rules": "R"})
        assert response.status_code == 200
        assert rules_proxy.load_scoring_rules()["rules"] == "R"


class TestReloadScoringRulesApi:
    def test_reports_ok_for_valid_file(self, client, rules_file):
        write_rules(rules_file, rules="12345", enabled=True, version="3.0")
        assert client.post("/api/scoring-rules/reload").json() == {
            "status": "ok",
            "version": "3.0",
            "enabled": True,
            "rules_length": 5,
        }

    def test_reports_error_for_missing_file(self, client, rules_file):
        assert client.post("/api/scoring-rules/reload").json() == {
            "status": "error",
            "message": "规则文件不存在",
        }


# ========== vLLM 代理 / 日志接口测试 ==========
class FakeResponse:
    def __init__(self, status_code=200, json_data=None, text="", content_type="application/json"):
        self.status_code = status_code
        self._json = json_data
        self.text = text if text else json.dumps(json_data, ensure_ascii=False) if json_data else ""
        self.headers = {"content-type": content_type}

    def json(self):
        if self._json is None:
            raise ValueError("not json")
        return self._json


class FakeStream:
    def __init__(self, chunks):
        self._chunks = chunks

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def aiter_bytes(self):
        for chunk in self._chunks:
            yield chunk


class FakeHttpClient:
    """替代 app.state.http 的最小 httpx.AsyncClient 替身"""

    def __init__(self, response=None, chunks=(b"data: hi\n\n",), health_error=None):
        self.response = response or FakeResponse(json_data={"ok": True})
        self.chunks = list(chunks)
        self.health_error = health_error
        self.calls = []
        self.streams = []

    async def request(self, method, url, content=None, headers=None):
        self.calls.append({"method": method, "url": url, "content": content, "headers": headers or {}})
        return self.response

    async def get(self, url, timeout=None):
        if self.health_error:
            raise self.health_error
        self.calls.append({"method": "GET", "url": url, "content": None, "headers": {}})
        return self.response

    async def aclose(self):
        return None

    def stream(self, method, url, content=None, json=None, headers=None):
        self.streams.append({"method": method, "url": url, "content": content, "json": json})
        return FakeStream(self.chunks)

    @property
    def last_json_body(self):
        return json.loads(self.calls[-1]["content"].decode("utf-8"))


@pytest.fixture
def log_db_path(tmp_path, monkeypatch):
    import log_db

    monkeypatch.setattr(log_db, "DB_PATH", str(tmp_path / "logs" / "request_logs.db"))
    log_db.init_db()
    return log_db


@pytest.fixture
def http(client):
    fake = FakeHttpClient()
    client.app.state.http = fake
    return fake


class TestServiceEndpoints:
    def test_root_reports_backend(self, client):
        assert client.get("/").json() == {
            "service": "Rules Injection Proxy",
            "vllm_backend": rules_proxy.VLLM_BASE,
        }

    def test_health_all_ok(self, client, http, rules_file):
        write_rules(rules_file, enabled=True)
        assert client.get("/health").json() == {"proxy": "ok", "vllm": "ok", "scoring_rules": "ok"}

    def test_health_marks_vllm_unreachable_and_rules_disabled(self, client, rules_file):
        client.app.state.http = FakeHttpClient(health_error=RuntimeError("boom"))
        assert client.get("/health").json() == {
            "proxy": "ok",
            "vllm": "unreachable",
            "scoring_rules": "disabled",
        }


class TestLogsApi:
    def test_lists_logs_with_filters(self, client, log_db_path):
        log_db_path.insert_log(
            timestamp="2024-01-01 10:00:00", client_ip="10.0.0.1", method="POST",
            path="/v1/chat/completions", status_code=200, duration_ms=100.0,
        )
        body = client.get("/api/logs", params={"client_ip": "10.0.0.1", "page_size": 5}).json()
        assert body["total"] == 1
        assert body["page_size"] == 5
        assert body["data"][0]["client_ip"] == "10.0.0.1"

    def test_rejects_out_of_range_page_size(self, client, log_db_path):
        assert client.get("/api/logs", params={"page_size": 1000}).status_code == 422

    def test_log_detail_and_missing_log(self, client, log_db_path):
        log_id = log_db_path.insert_log(
            timestamp="2024-01-01 10:00:00", client_ip="10.0.0.1", method="POST",
            path="/v1/chat/completions", status_code=200, duration_ms=100.0,
        )
        assert client.get(f"/api/logs/{log_id}").json()["id"] == log_id
        missing = client.get("/api/logs/9999")
        assert missing.status_code == 404
        assert missing.json()["detail"] == "日志不存在"

    def test_stats_summary(self, client, log_db_path):
        log_db_path.insert_log(
            timestamp=datetime.now().strftime("%Y-%m-%d %H:%M:%S"), client_ip="10.0.0.1",
            method="POST", path="/v1/chat/completions", status_code=200, duration_ms=100.0,
        )
        body = client.get("/api/logs/stats/summary", params={"hours": 1}).json()
        assert body["total_requests"] == 1

    def test_stats_summary_rejects_invalid_hours(self, client, log_db_path):
        assert client.get("/api/logs/stats/summary", params={"hours": 0}).status_code == 422


class TestVllmProxy:
    def test_non_chat_requests_are_passed_through_and_logged(self, client, http, log_db_path):
        http.response = FakeResponse(json_data={"data": [{"id": "qwen3"}]})
        response = client.get("/v1/models")
        assert response.status_code == 200
        assert response.json() == {"data": [{"id": "qwen3"}]}
        assert http.calls[-1]["url"] == f"{rules_proxy.VLLM_BASE}/v1/models"
        logs = log_db_path.query_logs()["data"]
        assert logs[0]["path"] == "/v1/models"
        assert logs[0]["use_scoring_rules"] == 0

    def test_non_json_upstream_response_is_returned_as_text(self, client, http, log_db_path):
        http.response = FakeResponse(text="plain", content_type="text/plain")
        assert client.get("/v1/models").json() == "plain"

    def test_invalid_chat_json_is_rejected(self, client, http, log_db_path):
        response = client.post(
            "/v1/chat/completions", content=b"not json", headers={"Content-Type": "application/json"}
        )
        assert response.status_code == 400
        assert response.json()["detail"] == "无效的 JSON"

    def test_chat_completion_normalizes_body_and_logs_usage(self, client, http, log_db_path):
        http.response = FakeResponse(json_data={
            "choices": [{"message": {"role": "assistant", "content": "<think>推理</think>85 分"}}],
            "usage": {"prompt_tokens": 11, "completion_tokens": 22},
        })
        response = client.post("/v1/chat/completions", json={
            "model": "qwen3", "max_tokens": 9999, "multi_round": False,
            "messages": [{"role": "system", "content": "旧规则"}, {"role": "user", "content": "简历"}],
        })
        assert response.status_code == 200

        forwarded = http.last_json_body
        assert forwarded["max_tokens"] == 2048
        assert forwarded["chat_template_kwargs"] == {"enable_thinking": False}
        assert "use_scoring_rules" not in forwarded
        assert "multi_round" not in forwarded

        log = log_db_path.get_log_detail(log_db_path.query_logs()["data"][0]["id"])
        assert log["model"] == "qwen3"
        assert log["prompt_tokens"] == 11
        assert log["completion_tokens"] == 22
        assert "旧规则" not in log["request_body"]
        assert "<think>" not in log["response_body"]

    def test_chat_completion_injects_rules_when_requested(self, client, http, log_db_path, rules_file):
        write_rules(rules_file, system_prompt="SP", rules="R")
        client.post("/v1/chat/completions", json={
            "use_scoring_rules": True,
            "messages": [{"role": "user", "content": "简历"}],
        })
        forwarded = http.last_json_body
        assert forwarded["messages"][0] == {"role": "system", "content": "SP\n\n=== 打分规则 ===\nR"}
        assert log_db_path.query_logs()["data"][0]["use_scoring_rules"] == 1

    def test_chat_completion_fails_when_rules_cannot_be_loaded(self, client, http, log_db_path, rules_file):
        response = client.post("/v1/chat/completions", json={
            "use_scoring_rules": True, "messages": [{"role": "user", "content": "简历"}],
        })
        assert response.status_code == 500
        assert "规则文件不存在" in response.json()["detail"]

    def test_streaming_chat_completion_is_proxied_and_logged(self, client, http, log_db_path):
        http.chunks = [b"data: a\n\n", b"data: [DONE]\n\n"]
        response = client.post("/v1/chat/completions", json={
            "stream": True, "messages": [{"role": "user", "content": "简历"}],
        })
        assert response.status_code == 200
        assert response.text == "data: a\n\ndata: [DONE]\n\n"
        log = log_db_path.get_log_detail(log_db_path.query_logs()["data"][0]["id"])
        assert log["response_body"] == "[Stream Response]"

    def test_unparsable_upstream_chat_response_is_wrapped_as_error(self, client, http, log_db_path):
        http.response = FakeResponse(status_code=502, text="bad gateway", content_type="text/plain")
        response = client.post("/v1/chat/completions", json={"messages": [{"role": "user", "content": "x"}]})
        assert response.status_code == 502
        assert response.json() == {"error": "bad gateway"}


class TestCatchAll:
    def test_unknown_path_is_proxied(self, client, http, log_db_path):
        http.response = FakeResponse(json_data={"pong": True})
        assert client.get("/ping").json() == {"pong": True}
        assert http.calls[-1]["url"] == f"{rules_proxy.VLLM_BASE}/ping"

    def test_non_json_upstream_response_is_wrapped(self, client, http, log_db_path):
        http.response = FakeResponse(text="hello", content_type="text/plain")
        assert client.get("/ping").json() == {"text": "hello"}

    def test_internal_api_paths_are_not_proxied(self, client, http, log_db_path):
        response = client.get("/api/logs-export")
        assert response.status_code == 404
        assert response.json()["detail"] == "Not Found"


def sse(event, payload):
    return f"event: {event}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n".encode("utf-8")


class TestMultiRoundScoring:
    def test_body_fields_are_forwarded_to_node(self, client, http, log_db_path):
        http.chunks = [sse("done", {"finalScore": {"total": 82}})]
        response = client.post("/v1/chat/completions", json={
            "multi_round": True,
            "model": "qwen3",
            "jd_text": "职位描述",
            "resume_text": "简历正文",
            "rules": "打分规则",
            "target_companies": "A公司",
            "max_tokens": 9999,
            "messages": [],
        })
        assert response.status_code == 200
        forwarded = http.streams[-1]["json"]
        assert forwarded == {
            "jdText": "职位描述",
            "resumeText": "简历正文",
            "rules": "打分规则",
            "targetCompanies": "A公司",
            "temperature": 0,
            "max_tokens": 2048,
        }
        body = response.json()
        assert json.loads(body["choices"][0]["message"]["content"]) == {"total": 82}
        assert body["model"] == "qwen3"
        assert body["usage"]["completion_tokens"] > 0

        log = log_db_path.get_log_detail(log_db_path.query_logs()["data"][0]["id"])
        assert log["response_body"] == "[Multi-Round Stream]"
        assert json.loads(log["request_body"])["multi_round"] is True

    def test_sections_are_extracted_from_messages(self, client, http, log_db_path):
        http.chunks = [sse("done", {"finalScore": {"total": 70}})]
        client.post("/v1/chat/completions", json={
            "multi_round": True,
            "messages": [
                {"role": "system", "content": "系统规则"},
                {"role": "user", "content": (
                    "- 职位描述（JD）：做毫米波雷达\n"
                    "- MustHave内容：5 年经验\n"
                    "- Prefer内容：有量产经验\n"
                    "- 候选人简历：张三，雷达结构工程师\n"
                    "- 目标公司内容：[华为, 大疆]"
                )},
            ],
        })
        forwarded = http.streams[-1]["json"]
        assert forwarded["jdText"] == "做毫米波雷达\n5 年经验\n【加分项】\n有量产经验"
        assert forwarded["resumeText"] == "张三，雷达结构工程师"
        assert forwarded["rules"] == "系统规则"
        assert forwarded["targetCompanies"] == "华为, 大疆"

    def test_two_user_messages_are_split_by_jd_markers(self, client, http, log_db_path):
        http.chunks = [sse("done", {"finalScore": {}})]
        client.post("/v1/chat/completions", json={
            "multi_round": True,
            "messages": [
                {"role": "user", "content": "职位名称：结构工程师"},
                {"role": "user", "content": "李四，三年结构设计经验"},
                {"role": "user", "content": "   "},
            ],
        })
        forwarded = http.streams[-1]["json"]
        assert forwarded["jdText"] == "职位名称：结构工程师"
        assert forwarded["resumeText"] == "李四，三年结构设计经验"

    def test_single_unstructured_message_is_used_for_both_fields(self, client, http, log_db_path):
        http.chunks = [sse("done", {"finalScore": {}})]
        client.post("/v1/chat/completions", json={
            "multi_round": True,
            "messages": [{"role": "user", "content": "一段没有任何标记的文本"}],
        })
        forwarded = http.streams[-1]["json"]
        assert forwarded["jdText"] == "一段没有任何标记的文本"
        assert forwarded["resumeText"] == "一段没有任何标记的文本"

    def test_prompt_field_is_used_when_only_resume_is_found(self, client, http, log_db_path):
        http.chunks = [sse("done", {"finalScore": {}})]
        client.post("/v1/chat/completions", json={
            "multi_round": True,
            "prompt": "兜底提示词",
            "messages": [{"role": "user", "content": "候选人简历：王五"}],
        })
        forwarded = http.streams[-1]["json"]
        assert forwarded["resumeText"] == "王五"
        assert forwarded["jdText"] == "兜底提示词"

    def test_missing_content_is_rejected(self, client, http, log_db_path):
        response = client.post("/v1/chat/completions", json={"multi_round": True, "messages": []})
        assert response.status_code == 400
        assert "多轮打分需要简历和JD内容" in response.json()["detail"]

    def test_streaming_mode_emits_openai_chunks(self, client, http, log_db_path):
        http.chunks = [sse("done", {"finalScore": {"total": 91}})]
        response = client.post("/v1/chat/completions", json={
            "multi_round": True, "stream": True, "resume_text": "简历", "jd_text": "JD", "messages": [],
        })
        assert response.text.endswith("data: [DONE]\n\n")
        first = json.loads(response.text.split("\n")[0][6:])
        assert first["object"] == "chat.completion.chunk"
        assert json.loads(first["choices"][0]["delta"]["content"]) == {"total": 91}

    def test_upstream_error_event_is_surfaced(self, client, http, log_db_path):
        http.chunks = [sse("error", {"message": "Agent1 超时"})]
        response = client.post("/v1/chat/completions", json={
            "multi_round": True, "resume_text": "简历", "jd_text": "JD", "messages": [],
        })
        content = json.loads(response.json()["choices"][0]["message"]["content"])
        assert content == {"error": "Agent1 超时"}

    def test_malformed_sse_data_is_ignored(self, client, http, log_db_path):
        http.chunks = [b"event: done\ndata: {broken\n\n", sse("progress", {"step": 1})]
        response = client.post("/v1/chat/completions", json={
            "multi_round": True, "resume_text": "简历", "jd_text": "JD", "messages": [],
        })
        assert response.json()["choices"][0]["message"]["content"] == ""


class TestScoreMultiRoundProxy:
    def test_streams_sse_from_node_backend(self, client, http):
        http.chunks = [b"event: progress\n", b"data: {}\n\n"]
        response = client.post("/api/score-multi-round", json={"resumeText": "简历"})
        assert response.status_code == 200
        assert response.headers["content-type"].startswith("text/event-stream")
        assert response.text == "event: progress\ndata: {}\n\n"
        assert http.streams[-1]["url"] == f"{rules_proxy.WEB_BASE}/api/score-multi-round"
        assert json.loads(http.streams[-1]["content"]) == {"resumeText": "简历"}
