-- R1 预解析缓存表
-- 执行前确认当前库是生产业务库: USE nexis_ai;

CREATE TABLE IF NOT EXISTS resume_r1_cache (
    resume_id       VARCHAR(64) PRIMARY KEY COMMENT 'resume_detail.resume_id',
    prompt_version  VARCHAR(32) NOT NULL COMMENT 'R1 prompt版本, 例如 r1-v20260626',
    r1_json         MEDIUMTEXT NOT NULL COMMENT 'R1 原始 JSON 输出',
    cost_ms         INT DEFAULT NULL COMMENT 'R1 调用耗时毫秒',
    output_chars    INT DEFAULT NULL COMMENT '模型输出字符数',
    created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_prompt_version (prompt_version),
    INDEX idx_updated_at (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='简历 R1 预解析缓存';

CREATE TABLE IF NOT EXISTS resume_r1_failed (
    resume_id       VARCHAR(64) PRIMARY KEY COMMENT 'resume_detail.resume_id',
    prompt_version  VARCHAR(32) NOT NULL,
    error_message   TEXT,
    retry_count     INT DEFAULT 0,
    last_cost_ms    INT DEFAULT NULL,
    created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_prompt_version (prompt_version),
    INDEX idx_updated_at (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='简历 R1 预解析失败记录';
