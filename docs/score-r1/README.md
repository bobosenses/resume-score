# R1 预解析缓存部署与跑批

目标：把 `resume_detail.raw_resume_content` 中的简历提前跑一遍 R1，写入 `resume_r1_cache`。线上打分时按 `resume_id` 命中缓存即可跳过 R1，直接进入 R23/R4。

适用场景：

- 同一份简历会匹配多个 JD；
- `raw_resume_content` 不会更新，只会新增；
- 有独立 GPU 服务器可离线跑批；32GB 显存可跑，RTX PRO 6000 96GB / A100 可更激进。

## 目录

```text
docs/score-r1/
├── README.md                 # 本文档
├── create_tables.sql          # MySQL 建表 SQL
└── pre_parse_r1_worker.py     # R1 跑批 worker
```

## 整体链路

```text
生产 RDS.resume_detail
        │
        │ SELECT 未缓存 resume_id/raw_resume_content
        ▼
pre_parse_r1_worker.py
        │
        │ POST /v1/chat/completions，只跑 R1 prompt
        ▼
独立 vLLM(Qwen3-8B-AWQ)
        │
        │ 返回 R1 JSON
        ▼
生产 RDS.resume_r1_cache
```

线上打分后续改造：

```text
/api/score-layered
  ├─ request 带 resume_id
  ├─ SELECT resume_r1_cache WHERE resume_id=? AND prompt_version=?
  ├─ 命中：跳过 R1，直接 R23/R4
  └─ 未命中：实时跑 R1，并写入 cache
```

## 1. 新 GPU 机器部署 vLLM

### 1.1 基础目录

```bash
mkdir -p /root/vLLM/models /root/vLLM/logs /root/vLLM/docs/score-r1
cd /root/vLLM
```

### 1.2 安装依赖

```bash
python3 -m venv venv
source venv/bin/activate
pip install -U pip
pip install vllm pymysql httpx orjson tqdm
```

如果使用当前项目完整环境，也可以直接：

```bash
pip install -r requirements.txt
pip install httpx orjson tqdm
```

### 1.3 准备模型

```bash
HF_ENDPOINT=https://hf-mirror.com huggingface-cli download \
  Qwen/Qwen3-8B-AWQ \
  --local-dir /root/vLLM/models/Qwen3-8B-AWQ
```

### 1.4 启动 vLLM

#### 32GB 显存服务器推荐参数

先用保守参数启动，确认稳定后再上调：

```bash
source /root/vLLM/venv/bin/activate

nohup vllm serve /root/vLLM/models/Qwen3-8B-AWQ \
  --host 0.0.0.0 \
  --port 8003 \
  --served-model-name /root/vLLM/models/Qwen3-8B-AWQ \
  --max-model-len 4096 \
  --gpu-memory-utilization 0.88 \
  --max-num-seqs 128 \
  --max-num-batched-tokens 32768 \
  --enable-prefix-caching \
  > /root/vLLM/logs/vllm-r1.log 2>&1 &
```

如果 `kv_cache_usage_perc` 长期低于 60%、`num_requests_waiting` 长期为 0，可尝试上调：

```bash
--gpu-memory-utilization 0.90 \
--max-num-seqs 192 \
--max-num-batched-tokens 49152
```

如果出现 OOM、preemption 明显、长尾严重，降回：

```bash
--gpu-memory-utilization 0.85 \
--max-num-seqs 64 \
--max-num-batched-tokens 16384
```

#### RTX PRO 6000 96GB / A100 80GB 参数

大显存机器可用以下参数：

```bash
source /root/vLLM/venv/bin/activate

nohup vllm serve /root/vLLM/models/Qwen3-8B-AWQ \
  --host 0.0.0.0 \
  --port 8003 \
  --served-model-name /root/vLLM/models/Qwen3-8B-AWQ \
  --max-model-len 4096 \
  --gpu-memory-utilization 0.90 \
  --max-num-seqs 512 \
  --max-num-batched-tokens 131072 \
  --enable-prefix-caching \
  > /root/vLLM/logs/vllm-r1.log 2>&1 &
```

如果是 A100 40GB / 48GB 显存机器，建议先保守：

```bash
--max-num-seqs 256 \
--max-num-batched-tokens 65536 \
--gpu-memory-utilization 0.90
```

健康检查：

```bash
curl http://127.0.0.1:8003/health
curl http://127.0.0.1:8003/v1/models
```

## 2. 配置数据库环境变量

不要把真实密码写进 git。新机器上创建 `/root/vLLM/.env.local`：

```bash
cat > /root/vLLM/.env.local << 'EOF'
export MYSQL_HOST='rm-xxx.mysql.rds.aliyuncs.com'
export MYSQL_PORT='3306'
export MYSQL_USER='xxx'
export MYSQL_PASSWORD='xxx'
export MYSQL_DATABASE='nexis_ai'
EOF
chmod 600 /root/vLLM/.env.local
```

跑批前加载：

```bash
cd /root/vLLM
set -a
source .env.local
set +a
```

RDS 需要把新机器公网 IP 加入白名单。

## 3. 建表

在生产 RDS 执行：

```bash
mysql -h "$MYSQL_HOST" -P "${MYSQL_PORT:-3306}" -u "$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE" \
  < /root/vLLM/docs/score-r1/create_tables.sql
```

或者在任意 MySQL 客户端里执行 `create_tables.sql`。

## 4. 先跑 1000 条 smoke test

```bash
cd /root/vLLM
set -a && source .env.local && set +a
source venv/bin/activate

python docs/score-r1/pre_parse_r1_worker.py \
  --vllm-url http://127.0.0.1:8003/v1/chat/completions \
  --model /root/vLLM/models/Qwen3-8B-AWQ \
  --prompt-version r1-v20260626 \
  --limit 1000 \
  --batch-size 100 \
  --concurrency 50 \
  --log-every 100
```

观察：

- JSON 成功率；
- R1 平均耗时；
- 吞吐/min；
- vLLM GPU util / KV usage；
- RDS 写入是否正常。

查看进度：

```sql
SELECT COUNT(*) FROM resume_r1_cache WHERE prompt_version='r1-v20260626';
SELECT COUNT(*) FROM resume_r1_failed WHERE prompt_version='r1-v20260626';
```

## 5. 全量跑批

### 5.1 32GB 显存服务器

先按并发 50 跑 1000 条 smoke test。稳定后再全量跑：

```bash
python docs/score-r1/pre_parse_r1_worker.py \
  --vllm-url http://127.0.0.1:8003/v1/chat/completions \
  --model /root/vLLM/models/Qwen3-8B-AWQ \
  --prompt-version r1-v20260626 \
  --batch-size 200 \
  --concurrency 80 \
  --log-every 1000
```

如果 vLLM metrics 显示 KV 低、无 waiting，可试探：

```bash
--concurrency 100
# 或 --concurrency 120，但要观察 OOM / timeout / failed 表增长
```

判断标准：

- `kv_cache_usage_perc < 0.55` 且 GPU util 没满：可以加并发；
- `kv_cache_usage_perc 0.65-0.80`：比较合适；
- `kv_cache_usage_perc > 0.85`：太激进，降并发；
- `num_requests_waiting` 长期 > 0：worker 并发过高或 `max-num-seqs` 太小；
- `resume_r1_failed` 增长快：先看错误类型，通常是 timeout / JSON parse / OOM。

### 5.2 RTX PRO 6000 96GB / A100 80GB

大显存机器建议阶梯压测：

```bash
# 第一档：并发 150
python docs/score-r1/pre_parse_r1_worker.py \
  --vllm-url http://127.0.0.1:8003/v1/chat/completions \
  --model /root/vLLM/models/Qwen3-8B-AWQ \
  --prompt-version r1-v20260626 \
  --batch-size 500 \
  --concurrency 150 \
  --log-every 500

# 稳定后：并发 250-400
python docs/score-r1/pre_parse_r1_worker.py \
  --vllm-url http://127.0.0.1:8003/v1/chat/completions \
  --model /root/vLLM/models/Qwen3-8B-AWQ \
  --prompt-version r1-v20260626 \
  --batch-size 1000 \
  --concurrency 300 \
  --log-every 1000
```

建议用 `tmux` 或 `systemd` 跑：

```bash
tmux new -s r1-worker
# 粘贴启动命令
# Ctrl-b d 退出 tmux
```

## 6. 失败重试

worker 会把失败写入 `resume_r1_failed`。全量跑完后可以重试失败：

```bash
python docs/score-r1/pre_parse_r1_worker.py \
  --vllm-url http://127.0.0.1:8003/v1/chat/completions \
  --model /root/vLLM/models/Qwen3-8B-AWQ \
  --prompt-version r1-v20260626 \
  --retry-failed \
  --batch-size 200 \
  --concurrency 80
```

## 7. 预计耗时

以 1,113,420 份简历估算：

| 机器 / 吞吐 | 总耗时 |
|---:|---:|
| 32GB 保守 100/min | 185.6 小时 / 7.7 天 |
| 32GB 中性 150/min | 123.7 小时 / 5.2 天 |
| 32GB 乐观 220/min | 84.4 小时 / 3.5 天 |
| 大显存 300/min | 61.9 小时 / 2.6 天 |
| 大显存 500/min | 37.1 小时 / 1.5 天 |
| 大显存 800/min | 23.2 小时 / 1.0 天 |

真实值需要先跑 1000/10000 条测出来。32GB 服务器先按 100-180/min 规划更稳；RTX PRO 6000 96GB / A100 80GB 如果参数合适，可先按 500/min 左右估算。

## 8. 注意事项

1. `prompt_version` 必须固定。后续 R1 prompt 改了，就换版本号，例如 `r1-v20260701`。
2. `raw_resume_content` 不更新，所以 cache key 用 `resume_id` 即可。
3. 写入用 `ON DUPLICATE KEY UPDATE`，worker 可反复启动，不会重复污染数据。
4. 不要把 `.env.local`、真实简历、导出 CSV 提交 git。
5. 32GB 显存机器不要直接套用大显存参数；先 `--limit 1000 --concurrency 50`。
6. smoke test 通过后再全量跑。
7. 如果新机器直连生产 RDS，务必限制 MySQL 账号权限：只需要 `SELECT resume_detail`、`INSERT/UPDATE resume_r1_cache/resume_r1_failed`。
