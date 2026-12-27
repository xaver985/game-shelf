CREATE TABLE IF NOT EXISTS snapshot_attempts (
  attempt TEXT NOT NULL PRIMARY KEY CHECK (typeof(attempt)='text' AND length(attempt)=64
    AND length(CAST(attempt AS BLOB))=64 AND attempt NOT GLOB '*[^0-9a-f]*'),
  envelope TEXT NOT NULL CHECK (typeof(envelope)='text' AND length(envelope)=64
    AND length(CAST(envelope AS BLOB))=64 AND envelope NOT GLOB '*[^0-9a-f]*'),
  archive_day TEXT NOT NULL CHECK (typeof(archive_day)='text' AND length(CAST(archive_day AS BLOB))=10
    AND archive_day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  version INTEGER NOT NULL CHECK (version=1),
  parts INTEGER NOT NULL CHECK (typeof(parts)='integer' AND parts BETWEEN 1 AND 40),
  manifest BLOB NOT NULL CHECK (typeof(manifest)='blob' AND length(manifest)=110),
  ready INTEGER NOT NULL DEFAULT 0 CHECK (ready IN (0,1)),
  created_ms INTEGER NOT NULL CHECK (typeof(created_ms)='integer' AND created_ms BETWEEN 0 AND 8640000000000000),
  UNIQUE (attempt,envelope)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS snapshot_blocks (
  attempt TEXT NOT NULL CHECK (typeof(attempt)='text' AND length(CAST(attempt AS BLOB))=64),
  envelope TEXT NOT NULL CHECK (typeof(envelope)='text' AND length(CAST(envelope AS BLOB))=64),
  part INTEGER NOT NULL CHECK (typeof(part)='integer' AND part BETWEEN 0 AND 39),
  payload BLOB NOT NULL CHECK (typeof(payload)='blob' AND length(payload) BETWEEN 63 AND 524032),
  PRIMARY KEY (attempt,part),
  FOREIGN KEY (attempt,envelope) REFERENCES snapshot_attempts(attempt,envelope)
) WITHOUT ROWID;
