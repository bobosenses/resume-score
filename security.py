#!/usr/bin/env python3
"""
公共安全工具（FastAPI 服务共用）
- CORS 白名单：ALLOWED_ORIGINS 环境变量，逗号分隔；默认仅本机
- 管理接口鉴权：ADMIN_TOKEN 环境变量
  * 已配置 → 必须携带 Authorization: Bearer <token> 或 X-Admin-Token
  * 未配置 → 仅允许来自回环/内网地址的调用
"""

import ipaddress
import os
import secrets

from fastapi import HTTPException, Request

DEFAULT_ALLOWED_ORIGINS = "http://localhost:3000,http://127.0.0.1:3000"


def allowed_origins() -> list:
    """CORS 白名单，逗号分隔；显式设为 * 时才放开全部来源"""
    raw = os.getenv("ALLOWED_ORIGINS", DEFAULT_ALLOWED_ORIGINS)
    return [origin.strip() for origin in raw.split(",") if origin.strip()]


def docs_url(path: str) -> str:
    """仅在 ENABLE_API_DOCS=true 时暴露 OpenAPI 文档"""
    return path if os.getenv("ENABLE_API_DOCS", "false").lower() == "true" else None


def _is_private(host: str) -> bool:
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        return False
    return addr.is_loopback or addr.is_private or addr.is_link_local


def _presented_token(request: Request) -> str:
    header = request.headers.get("authorization", "")
    if header.lower().startswith("bearer "):
        return header[7:].strip()
    return request.headers.get("x-admin-token", "")


def require_admin(request: Request) -> None:
    """管理/敏感接口鉴权，作为 FastAPI 依赖使用"""
    expected = os.getenv("ADMIN_TOKEN", "")
    if expected:
        if not secrets.compare_digest(_presented_token(request), expected):
            raise HTTPException(status_code=401, detail="管理接口需要有效的 ADMIN_TOKEN")
        return

    client_host = request.client.host if request.client else ""
    if not _is_private(client_host):
        raise HTTPException(
            status_code=403,
            detail="未配置 ADMIN_TOKEN，管理接口仅允许内网访问",
        )
