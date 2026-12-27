CREATE TABLE IF NOT EXISTS snapshot_revisions (
  seq INTEGER PRIMARY KEY,
  revision TEXT NOT NULL UNIQUE CHECK (typeof(revision)='text' AND length(revision)=64
    AND length(CAST(revision AS BLOB))=64 AND revision NOT GLOB '*[^0-9a-f]*'),
  edits INTEGER NOT NULL DEFAULT 0 CHECK (typeof(edits)='integer' AND edits>=0)
);

CREATE TABLE IF NOT EXISTS snapshot_official (
  scope TEXT NOT NULL CHECK (typeof(scope)='text' AND length(scope)=64
    AND length(CAST(scope AS BLOB))=64 AND scope NOT GLOB '*[^0-9a-f]*'),
  archive_day TEXT NOT NULL CHECK (typeof(archive_day)='text' AND length(CAST(archive_day AS BLOB))=10
    AND archive_day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  revision TEXT NOT NULL CHECK (typeof(revision)='text' AND length(CAST(revision AS BLOB))=64),
  version INTEGER NOT NULL CHECK (version=1),
  attempt TEXT NOT NULL CHECK (typeof(attempt)='text' AND length(CAST(attempt AS BLOB))=64),
  envelope TEXT NOT NULL CHECK (typeof(envelope)='text' AND length(CAST(envelope AS BLOB))=64),
  reference BLOB NOT NULL CHECK (typeof(reference)='blob' AND length(reference) BETWEEN 29 AND 284),
  PRIMARY KEY (scope,archive_day),
  FOREIGN KEY (revision) REFERENCES snapshot_revisions(revision),
  FOREIGN KEY (attempt,envelope) REFERENCES snapshot_attempts(attempt,envelope)
) WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS snapshot_guard_attempt_insert AFTER INSERT ON snapshot_attempts WHEN NEW.ready=1
BEGIN
  UPDATE snapshot_revisions SET edits=edits+1 WHERE seq=(SELECT max(seq) FROM snapshot_revisions);
END;

CREATE TRIGGER IF NOT EXISTS snapshot_guard_attempt_update AFTER UPDATE ON snapshot_attempts WHEN OLD.ready=1
BEGIN
  UPDATE snapshot_revisions SET edits=edits+1 WHERE seq=(SELECT max(seq) FROM snapshot_revisions);
END;

CREATE TRIGGER IF NOT EXISTS snapshot_guard_attempt_delete AFTER DELETE ON snapshot_attempts
BEGIN
  UPDATE snapshot_revisions SET edits=edits+1 WHERE seq=(SELECT max(seq) FROM snapshot_revisions);
END;

CREATE TRIGGER IF NOT EXISTS snapshot_guard_block_update AFTER UPDATE ON snapshot_blocks
BEGIN
  UPDATE snapshot_revisions SET edits=edits+1 WHERE seq=(SELECT max(seq) FROM snapshot_revisions);
END;

CREATE TRIGGER IF NOT EXISTS snapshot_guard_block_delete AFTER DELETE ON snapshot_blocks
BEGIN
  UPDATE snapshot_revisions SET edits=edits+1 WHERE seq=(SELECT max(seq) FROM snapshot_revisions);
END;

CREATE TRIGGER IF NOT EXISTS snapshot_guard_block_insert AFTER INSERT ON snapshot_blocks
WHEN (SELECT ready FROM snapshot_attempts WHERE attempt=NEW.attempt)=1
BEGIN
  UPDATE snapshot_revisions SET edits=edits+1 WHERE seq=(SELECT max(seq) FROM snapshot_revisions);
END;
