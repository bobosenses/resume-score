import os
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]

# log_db 在 import 时会创建数据库，指向临时目录避免污染仓库
os.environ.setdefault("LOG_DB_PATH", str(REPO_ROOT / "tests" / ".tmp" / "request_logs.db"))

for path in (REPO_ROOT, REPO_ROOT / "throttle"):
    if str(path) not in sys.path:
        sys.path.insert(0, str(path))
