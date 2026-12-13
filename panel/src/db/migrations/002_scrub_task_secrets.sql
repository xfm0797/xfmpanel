-- 清除旧版本任务中持久化的证书内容与服务凭据。
-- 尚未执行的上传任务无法在没有私钥的情况下继续，明确标记失败后要求重新上传。
UPDATE certificates
SET status = 'failed',
    last_error = '安全升级已清除任务中的证书内容，请重新上传证书和私钥',
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id IN (
  SELECT json_extract(payload, '$.certId') FROM tasks
  WHERE type = 'cert.upload' AND status IN ('queued', 'running')
    AND instr(payload, '"keyPem"') > 0
);

UPDATE tasks
SET status = 'failed',
    error = '安全升级已清除任务中的证书内容，请重新上传证书和私钥',
    finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE type = 'cert.upload' AND status IN ('queued', 'running')
  AND instr(payload, '"keyPem"') > 0;

UPDATE tasks
SET payload = json_remove(payload, '$.certPem', '$.keyPem', '$.chainPem', '$.privateKey', '$.password', '$.passphrase', '$.credentials', '$.secret')
WHERE instr(payload, '"certPem"') > 0
   OR instr(payload, '"keyPem"') > 0
   OR instr(payload, '"chainPem"') > 0
   OR instr(payload, '"privateKey"') > 0
   OR instr(payload, '"password"') > 0
   OR instr(payload, '"passphrase"') > 0
   OR instr(payload, '"credentials"') > 0
   OR instr(payload, '"secret"') > 0;

UPDATE tasks
SET result = json_remove(result, '$.certPem', '$.keyPem', '$.chainPem', '$.privateKey', '$.password', '$.passphrase', '$.credentials', '$.secret')
WHERE result IS NOT NULL AND (
     instr(result, '"certPem"') > 0
  OR instr(result, '"keyPem"') > 0
  OR instr(result, '"chainPem"') > 0
  OR instr(result, '"privateKey"') > 0
  OR instr(result, '"password"') > 0
  OR instr(result, '"passphrase"') > 0
  OR instr(result, '"credentials"') > 0
  OR instr(result, '"secret"') > 0
);
