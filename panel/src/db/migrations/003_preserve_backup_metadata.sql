-- 备份是可独立追溯的运维资产：站点删除后保留元数据与站点快照。
CREATE TABLE backups_new (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id    INTEGER REFERENCES sites(id) ON DELETE SET NULL,
  site_slug  TEXT NOT NULL DEFAULT '',
  site_name  TEXT NOT NULL DEFAULT '',
  site_domain TEXT NOT NULL DEFAULT '',
  path       TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  status     TEXT NOT NULL DEFAULT 'success',
  created_at TEXT NOT NULL
);

INSERT INTO backups_new (id, site_id, site_slug, site_name, site_domain, path, size_bytes, status, created_at)
SELECT b.id, b.site_id, COALESCE(s.slug, ''), COALESCE(s.name, ''), COALESCE(s.domain, ''),
       b.path, b.size_bytes, b.status, b.created_at
FROM backups b LEFT JOIN sites s ON s.id = b.site_id;

DROP TABLE backups;
ALTER TABLE backups_new RENAME TO backups;
CREATE INDEX idx_backups_site ON backups(site_id, created_at);
CREATE INDEX idx_backups_path ON backups(path);
