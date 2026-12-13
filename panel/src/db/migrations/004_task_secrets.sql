-- 任务敏感字段加密落盘：tasks 表保持零明文秘密，
-- 排队任务的私钥/密码等经 AES-256-GCM 加密后存于此，面板重启可恢复执行。
CREATE TABLE IF NOT EXISTS task_secrets (
  task_id    TEXT PRIMARY KEY,
  data       TEXT NOT NULL,
  created_at TEXT NOT NULL
);
