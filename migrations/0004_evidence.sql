CREATE TABLE IF NOT EXISTS snapshot_evidence_days (
  scope TEXT NOT NULL CHECK (typeof(scope)='text' AND length(scope)=64
    AND length(CAST(scope AS BLOB))=64 AND scope NOT GLOB '*[^0-9a-f]*'),
  archive_day TEXT NOT NULL CHECK (typeof(archive_day)='text' AND length(CAST(archive_day AS BLOB))=10
    AND archive_day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  last_seq INTEGER NOT NULL CHECK (typeof(last_seq)='integer' AND last_seq BETWEEN 1 AND 9007199254740991),
  damaged INTEGER NOT NULL DEFAULT 0 CHECK (damaged IN (0,1)),
  PRIMARY KEY (scope,archive_day)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS snapshot_evidence (
  scope TEXT NOT NULL CHECK (typeof(scope)='text' AND length(scope)=64
    AND length(CAST(scope AS BLOB))=64 AND scope NOT GLOB '*[^0-9a-f]*'),
  archive_day TEXT NOT NULL CHECK (typeof(archive_day)='text' AND length(CAST(archive_day AS BLOB))=10
    AND archive_day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  seq INTEGER NOT NULL CHECK (typeof(seq)='integer' AND seq BETWEEN 1 AND 9007199254740991),
  revision TEXT NOT NULL CHECK (typeof(revision)='text' AND length(CAST(revision AS BLOB))=64),
  version INTEGER NOT NULL CHECK (version=1),
  attempt TEXT NOT NULL UNIQUE CHECK (typeof(attempt)='text' AND length(attempt)=64
    AND length(CAST(attempt AS BLOB))=64 AND attempt NOT GLOB '*[^0-9a-f]*'),
  envelope TEXT NOT NULL CHECK (typeof(envelope)='text' AND length(envelope)=64
    AND length(CAST(envelope AS BLOB))=64 AND envelope NOT GLOB '*[^0-9a-f]*'),
  reference BLOB NOT NULL CHECK (typeof(reference)='blob' AND length(reference) BETWEEN 29 AND 284),
  PRIMARY KEY (scope,archive_day,seq),
  FOREIGN KEY (revision) REFERENCES snapshot_revisions(revision)
) WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS snapshot_evidence_advance AFTER INSERT ON snapshot_evidence
BEGIN
  INSERT INTO snapshot_evidence_days(scope,archive_day,last_seq)
    VALUES(NEW.scope,NEW.archive_day,NEW.seq)
    ON CONFLICT(scope,archive_day) DO UPDATE SET last_seq=NEW.seq
      WHERE last_seq=NEW.seq-1 AND damaged=0;
END;

CREATE TRIGGER IF NOT EXISTS snapshot_evidence_reserved BEFORE INSERT ON snapshot_attempts
WHEN EXISTS (SELECT 1 FROM snapshot_evidence WHERE attempt=NEW.attempt
  AND (envelope<>NEW.envelope OR archive_day<>NEW.archive_day))
  AND NOT EXISTS (SELECT 1 FROM snapshot_attempts WHERE attempt=NEW.attempt)
BEGIN
  SELECT RAISE(ABORT,'Conflicting snapshot reservation');
END;

CREATE TRIGGER IF NOT EXISTS snapshot_evidence_deleted AFTER DELETE ON snapshot_evidence
BEGIN
  UPDATE snapshot_evidence_days SET damaged=1 WHERE scope=OLD.scope AND archive_day=OLD.archive_day;
END;

CREATE TRIGGER IF NOT EXISTS snapshot_evidence_changed AFTER UPDATE ON snapshot_evidence
BEGIN
  UPDATE snapshot_evidence_days SET damaged=1 WHERE scope=OLD.scope AND archive_day=OLD.archive_day;
  UPDATE snapshot_evidence_days SET damaged=1 WHERE scope=NEW.scope AND archive_day=NEW.archive_day;
END;

CREATE TRIGGER IF NOT EXISTS snapshot_evidence_detached AFTER DELETE ON snapshot_attempts
BEGIN
  UPDATE snapshot_evidence_days SET damaged=1 WHERE (scope,archive_day)=(
    SELECT scope,archive_day FROM snapshot_evidence WHERE attempt=OLD.attempt);
END;

CREATE VIEW IF NOT EXISTS snapshot_inventory AS
  SELECT e.scope,e.archive_day,e.seq,e.revision,e.version,e.attempt,e.envelope,length(e.reference) AS size,
    CASE WHEN typeof(e.reference)='blob' AND length(e.reference) BETWEEN 29 AND 284 THEN e.reference END AS reference,
    a.ready,a.archive_day AS staged_day,a.envelope AS staged_envelope
  FROM snapshot_evidence e LEFT JOIN snapshot_attempts a ON a.attempt=e.attempt;
