-- 备份元数据独立于站点生命周期：站点删除后仍保留备份记录与站点快照，
-- 避免出现“备份文件还在磁盘、面板里却找不到记录”的孤儿数据。

ALTER TABLE backups RENAME TO backups_old;
DROP INDEX IF EXISTS idx_backups_site;

CREATE TABLE backups (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id      INTEGER REFERENCES sites(id) ON DELETE SET NULL,
  site_slug    TEXT,
  site_name    TEXT,
  site_domains TEXT,
  path         TEXT    NOT NULL,
  size_bytes   INTEGER NOT NULL DEFAULT 0,
  status       TEXT    NOT NULL DEFAULT 'success',
  created_at   TEXT    NOT NULL
);
CREATE INDEX idx_backups_site ON backups(site_id, created_at);

INSERT INTO backups (id, site_id, path, size_bytes, status, created_at)
SELECT id, site_id, path, size_bytes, status, created_at FROM backups_old;

DROP TABLE backups_old;
