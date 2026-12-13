-- 清理历史任务中泄漏的敏感字段（证书私钥、服务密码、凭据），
-- 避免升级后任务列表/详情继续对外暴露。依赖 SQLite JSON1（node:sqlite 内置）。

UPDATE tasks
SET payload = json_remove(
  payload,
  '$.certPem', '$.keyPem', '$.chainPem',
  '$.password', '$.credentials', '$.secret', '$.token', '$.privateKey'
)
WHERE payload IS NOT NULL AND payload <> '' AND json_valid(payload);

UPDATE tasks
SET result = json_remove(
  result,
  '$.certPem', '$.keyPem', '$.chainPem',
  '$.password', '$.credentials', '$.secret', '$.token', '$.privateKey'
)
WHERE result IS NOT NULL AND result <> '' AND json_valid(result);

-- 历史上传任务的私钥已被清除，无法继续执行：标记失败并提示用户重新上传。
UPDATE tasks
SET status = 'failed',
    error = '历史上传任务的私钥已被安全清除，请重新上传证书',
    finished_at = COALESCE(finished_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
WHERE type = 'cert.upload' AND status IN ('queued', 'running');
