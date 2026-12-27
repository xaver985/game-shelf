CREATE TABLE IF NOT EXISTS vault (name TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL DEFAULT 0);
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
CREATE TRIGGER IF NOT EXISTS snapshot_registered_reserve BEFORE INSERT ON snapshot_attempts
WHEN EXISTS (SELECT 1 FROM snapshot_evidence WHERE attempt=NEW.attempt)
BEGIN
  SELECT RAISE(ABORT,'Inactive snapshot revision')
    WHERE (SELECT revision FROM snapshot_evidence WHERE attempt=NEW.attempt)
      IS NOT (SELECT revision FROM snapshot_active_revision);
  -- Keep the original reservation even for a replacing insert. The store
  -- checks the exact day, envelope and manifest on every replay.
  SELECT RAISE(IGNORE) WHERE EXISTS (SELECT 1 FROM snapshot_attempts WHERE attempt=NEW.attempt);
END;

CREATE TRIGGER IF NOT EXISTS snapshot_registered_block BEFORE INSERT ON snapshot_blocks
WHEN EXISTS (SELECT 1 FROM snapshot_evidence WHERE attempt=NEW.attempt)
BEGIN
  SELECT RAISE(ABORT,'Inactive snapshot revision')
    WHERE (SELECT revision FROM snapshot_evidence WHERE attempt=NEW.attempt)
      IS NOT (SELECT revision FROM snapshot_active_revision);
  SELECT RAISE(IGNORE) WHERE EXISTS (
    SELECT 1 FROM snapshot_blocks WHERE attempt=NEW.attempt AND part=NEW.part);
END;

CREATE TRIGGER IF NOT EXISTS snapshot_registered_update BEFORE UPDATE ON snapshot_attempts
WHEN (OLD.ready=0 OR NEW.attempt IS NOT OLD.attempt)
  AND EXISTS (SELECT 1 FROM snapshot_evidence WHERE attempt IN (OLD.attempt,NEW.attempt))
BEGIN
  SELECT RAISE(ABORT,'Immutable snapshot metadata')
    WHERE NEW.attempt IS NOT OLD.attempt OR NEW.envelope IS NOT OLD.envelope
      OR NEW.archive_day IS NOT OLD.archive_day OR NEW.version IS NOT OLD.version
      OR NEW.parts IS NOT OLD.parts OR NEW.manifest IS NOT OLD.manifest;
  SELECT RAISE(ABORT,'Inactive snapshot revision')
    WHERE NEW.ready=1 AND (SELECT revision FROM snapshot_evidence WHERE attempt=OLD.attempt)
      IS NOT (SELECT revision FROM snapshot_active_revision);
END;

CREATE VIEW IF NOT EXISTS snapshot_active_revision AS
  SELECT revision,edits FROM snapshot_revisions WHERE seq=(SELECT max(seq) FROM snapshot_revisions);
CREATE TABLE IF NOT EXISTS snapshot_floor (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  first_day TEXT NOT NULL CHECK(length(CAST(first_day AS BLOB))=10 AND
    first_day IS strftime('%Y-%m-%d',julianday(first_day)) AND first_day>='0001-01-01')
);

CREATE TABLE IF NOT EXISTS snapshot_retired (
  attempt TEXT PRIMARY KEY, scope TEXT NOT NULL, archive_day TEXT NOT NULL,
  seq INTEGER NOT NULL, revision TEXT NOT NULL REFERENCES snapshot_revisions(revision),
  UNIQUE(scope,archive_day,seq)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS snapshot_official_attempt ON snapshot_official(attempt);

CREATE VIEW IF NOT EXISTS snapshot_boundary AS
  SELECT first_day,date('now','+8 hours') AS today FROM snapshot_floor;

CREATE TRIGGER IF NOT EXISTS snapshot_floor_once BEFORE INSERT ON snapshot_floor
WHEN EXISTS (SELECT 1 FROM snapshot_floor)
BEGIN
  SELECT RAISE(ABORT,'Closed snapshot');
END;

CREATE TRIGGER IF NOT EXISTS snapshot_floor_forward BEFORE UPDATE ON snapshot_floor
WHEN NEW.first_day<OLD.first_day
BEGIN
  SELECT RAISE(ABORT,'Closed snapshot');
END;

CREATE TRIGGER IF NOT EXISTS snapshot_floor_keep BEFORE DELETE ON snapshot_floor
WHEN 1
BEGIN
  SELECT RAISE(ABORT,'Closed snapshot');
END;

CREATE TRIGGER IF NOT EXISTS snapshot_retired_keep BEFORE DELETE ON snapshot_retired
WHEN EXISTS (SELECT 1 FROM snapshot_floor)
BEGIN
  SELECT RAISE(ABORT,'Closed snapshot');
END;

CREATE TRIGGER IF NOT EXISTS snapshot_retired_stable BEFORE UPDATE ON snapshot_retired
WHEN EXISTS (SELECT 1 FROM snapshot_floor)
BEGIN
  SELECT RAISE(ABORT,'Closed snapshot');
END;

CREATE TRIGGER IF NOT EXISTS snapshot_revisions_keep BEFORE DELETE ON snapshot_revisions
WHEN EXISTS (SELECT 1 FROM snapshot_floor)
BEGIN
  SELECT RAISE(ABORT,'Closed snapshot');
END;

CREATE TRIGGER IF NOT EXISTS snapshot_revisions_stable BEFORE UPDATE OF revision,seq ON snapshot_revisions
WHEN EXISTS (SELECT 1 FROM snapshot_floor)
BEGIN
  SELECT RAISE(ABORT,'Closed snapshot');
END;

CREATE TRIGGER IF NOT EXISTS snapshot_revision_once BEFORE INSERT ON snapshot_revisions
WHEN EXISTS (SELECT 1 FROM snapshot_floor) AND EXISTS (SELECT 1 FROM snapshot_revisions WHERE revision=NEW.revision OR seq=NEW.seq)
BEGIN
  SELECT RAISE(ABORT,'Closed snapshot');
END;

CREATE TRIGGER IF NOT EXISTS snapshot_window_attempts_insert BEFORE INSERT ON snapshot_attempts
WHEN EXISTS (SELECT 1 FROM snapshot_floor) AND (
    EXISTS (SELECT 1 FROM snapshot_boundary WHERE
      (NEW.archive_day>=first_day AND NEW.archive_day IS strftime('%Y-%m-%d',julianday(NEW.archive_day))
        AND julianday(today)-julianday(NEW.archive_day) BETWEEN 0 AND 29) IS NOT TRUE) OR
    EXISTS (SELECT 1 FROM snapshot_retired WHERE attempt=NEW.attempt) OR
    EXISTS (SELECT 1 FROM snapshot_attempts WHERE attempt=NEW.attempt AND archive_day<>NEW.archive_day))
BEGIN
  SELECT RAISE(ABORT,'Closed snapshot');
END;

CREATE TRIGGER IF NOT EXISTS snapshot_window_attempts_update BEFORE UPDATE ON snapshot_attempts
WHEN EXISTS (SELECT 1 FROM snapshot_floor) AND (
    EXISTS (SELECT 1 FROM snapshot_boundary WHERE
      (NEW.archive_day>=first_day AND NEW.archive_day IS strftime('%Y-%m-%d',julianday(NEW.archive_day))
        AND julianday(today)-julianday(NEW.archive_day) BETWEEN 0 AND 29) IS NOT TRUE) OR
    EXISTS (SELECT 1 FROM snapshot_retired WHERE attempt=NEW.attempt) OR
    EXISTS (SELECT 1 FROM snapshot_boundary WHERE
      (OLD.archive_day>=first_day AND OLD.archive_day IS strftime('%Y-%m-%d',julianday(OLD.archive_day))
        AND julianday(today)-julianday(OLD.archive_day) BETWEEN 0 AND 29) IS NOT TRUE) OR
    EXISTS (SELECT 1 FROM snapshot_retired WHERE attempt=OLD.attempt) OR
    EXISTS (SELECT 1 FROM snapshot_attempts WHERE attempt=NEW.attempt AND archive_day<>NEW.archive_day))
BEGIN
  SELECT RAISE(ABORT,'Closed snapshot');
END;

CREATE TRIGGER IF NOT EXISTS snapshot_window_blocks_insert BEFORE INSERT ON snapshot_blocks
WHEN EXISTS (SELECT 1 FROM snapshot_floor) AND (
    EXISTS (SELECT 1 FROM snapshot_boundary WHERE
      ((SELECT archive_day FROM snapshot_attempts WHERE attempt=NEW.attempt)>=first_day AND (SELECT archive_day FROM snapshot_attempts WHERE attempt=NEW.attempt) IS strftime('%Y-%m-%d',julianday((SELECT archive_day FROM snapshot_attempts WHERE attempt=NEW.attempt)))
        AND julianday(today)-julianday((SELECT archive_day FROM snapshot_attempts WHERE attempt=NEW.attempt)) BETWEEN 0 AND 29) IS NOT TRUE) OR
    EXISTS (SELECT 1 FROM snapshot_retired WHERE attempt=NEW.attempt))
BEGIN
  SELECT RAISE(ABORT,'Closed snapshot');
END;

CREATE TRIGGER IF NOT EXISTS snapshot_window_blocks_update BEFORE UPDATE ON snapshot_blocks
WHEN EXISTS (SELECT 1 FROM snapshot_floor) AND (
    EXISTS (SELECT 1 FROM snapshot_boundary WHERE
      ((SELECT archive_day FROM snapshot_attempts WHERE attempt=NEW.attempt)>=first_day AND (SELECT archive_day FROM snapshot_attempts WHERE attempt=NEW.attempt) IS strftime('%Y-%m-%d',julianday((SELECT archive_day FROM snapshot_attempts WHERE attempt=NEW.attempt)))
        AND julianday(today)-julianday((SELECT archive_day FROM snapshot_attempts WHERE attempt=NEW.attempt)) BETWEEN 0 AND 29) IS NOT TRUE) OR
    EXISTS (SELECT 1 FROM snapshot_retired WHERE attempt=NEW.attempt) OR
    EXISTS (SELECT 1 FROM snapshot_boundary WHERE
      ((SELECT archive_day FROM snapshot_attempts WHERE attempt=OLD.attempt)>=first_day AND (SELECT archive_day FROM snapshot_attempts WHERE attempt=OLD.attempt) IS strftime('%Y-%m-%d',julianday((SELECT archive_day FROM snapshot_attempts WHERE attempt=OLD.attempt)))
        AND julianday(today)-julianday((SELECT archive_day FROM snapshot_attempts WHERE attempt=OLD.attempt)) BETWEEN 0 AND 29) IS NOT TRUE) OR
    EXISTS (SELECT 1 FROM snapshot_retired WHERE attempt=OLD.attempt))
BEGIN
  SELECT RAISE(ABORT,'Closed snapshot');
END;

CREATE TRIGGER IF NOT EXISTS snapshot_window_official_insert BEFORE INSERT ON snapshot_official
WHEN EXISTS (SELECT 1 FROM snapshot_floor) AND (
    EXISTS (SELECT 1 FROM snapshot_boundary WHERE
      (NEW.archive_day>=first_day AND NEW.archive_day IS strftime('%Y-%m-%d',julianday(NEW.archive_day))
        AND julianday(today)-julianday(NEW.archive_day) BETWEEN 0 AND 29) IS NOT TRUE) OR
    EXISTS (SELECT 1 FROM snapshot_retired WHERE attempt=NEW.attempt) OR
    NEW.revision IS NOT (SELECT revision FROM snapshot_active_revision))
BEGIN
  SELECT RAISE(ABORT,'Closed snapshot');
END;

CREATE TRIGGER IF NOT EXISTS snapshot_window_official_update BEFORE UPDATE ON snapshot_official
WHEN EXISTS (SELECT 1 FROM snapshot_floor) AND (
    EXISTS (SELECT 1 FROM snapshot_boundary WHERE
      (NEW.archive_day>=first_day AND NEW.archive_day IS strftime('%Y-%m-%d',julianday(NEW.archive_day))
        AND julianday(today)-julianday(NEW.archive_day) BETWEEN 0 AND 29) IS NOT TRUE) OR
    EXISTS (SELECT 1 FROM snapshot_retired WHERE attempt=NEW.attempt) OR
    EXISTS (SELECT 1 FROM snapshot_boundary WHERE
      (OLD.archive_day>=first_day AND OLD.archive_day IS strftime('%Y-%m-%d',julianday(OLD.archive_day))
        AND julianday(today)-julianday(OLD.archive_day) BETWEEN 0 AND 29) IS NOT TRUE) OR
    EXISTS (SELECT 1 FROM snapshot_retired WHERE attempt=OLD.attempt) OR
    NEW.revision IS NOT (SELECT revision FROM snapshot_active_revision))
BEGIN
  SELECT RAISE(ABORT,'Closed snapshot');
END;

CREATE TRIGGER IF NOT EXISTS snapshot_window_evidence_insert BEFORE INSERT ON snapshot_evidence
WHEN EXISTS (SELECT 1 FROM snapshot_floor) AND (
    EXISTS (SELECT 1 FROM snapshot_boundary WHERE
      (NEW.archive_day>=first_day AND NEW.archive_day IS strftime('%Y-%m-%d',julianday(NEW.archive_day))
        AND julianday(today)-julianday(NEW.archive_day) BETWEEN 0 AND 29) IS NOT TRUE) OR
    EXISTS (SELECT 1 FROM snapshot_retired WHERE attempt=NEW.attempt) OR
    NEW.revision IS NOT (SELECT revision FROM snapshot_active_revision))
BEGIN
  SELECT RAISE(ABORT,'Closed snapshot');
END;

CREATE TRIGGER IF NOT EXISTS snapshot_window_evidence_update BEFORE UPDATE ON snapshot_evidence
WHEN EXISTS (SELECT 1 FROM snapshot_floor) AND (
    EXISTS (SELECT 1 FROM snapshot_boundary WHERE
      (NEW.archive_day>=first_day AND NEW.archive_day IS strftime('%Y-%m-%d',julianday(NEW.archive_day))
        AND julianday(today)-julianday(NEW.archive_day) BETWEEN 0 AND 29) IS NOT TRUE) OR
    EXISTS (SELECT 1 FROM snapshot_retired WHERE attempt=NEW.attempt) OR
    EXISTS (SELECT 1 FROM snapshot_boundary WHERE
      (OLD.archive_day>=first_day AND OLD.archive_day IS strftime('%Y-%m-%d',julianday(OLD.archive_day))
        AND julianday(today)-julianday(OLD.archive_day) BETWEEN 0 AND 29) IS NOT TRUE) OR
    EXISTS (SELECT 1 FROM snapshot_retired WHERE attempt=OLD.attempt) OR
    NEW.revision IS NOT (SELECT revision FROM snapshot_active_revision))
BEGIN
  SELECT RAISE(ABORT,'Closed snapshot');
END;

CREATE TRIGGER IF NOT EXISTS snapshot_window_evidence_days_insert BEFORE INSERT ON snapshot_evidence_days
WHEN EXISTS (SELECT 1 FROM snapshot_floor) AND (
    EXISTS (SELECT 1 FROM snapshot_boundary WHERE
      (NEW.archive_day>=first_day AND NEW.archive_day IS strftime('%Y-%m-%d',julianday(NEW.archive_day))
        AND julianday(today)-julianday(NEW.archive_day) BETWEEN 0 AND 29) IS NOT TRUE))
BEGIN
  SELECT RAISE(ABORT,'Closed snapshot');
END;

CREATE TRIGGER IF NOT EXISTS snapshot_window_evidence_days_update BEFORE UPDATE ON snapshot_evidence_days
WHEN EXISTS (SELECT 1 FROM snapshot_floor) AND (NEW.scope IS NOT OLD.scope OR NEW.archive_day IS NOT OLD.archive_day OR NEW.last_seq>OLD.last_seq) AND (
    EXISTS (SELECT 1 FROM snapshot_boundary WHERE
      (NEW.archive_day>=first_day AND NEW.archive_day IS strftime('%Y-%m-%d',julianday(NEW.archive_day))
        AND julianday(today)-julianday(NEW.archive_day) BETWEEN 0 AND 29) IS NOT TRUE) OR
    EXISTS (SELECT 1 FROM snapshot_boundary WHERE
      (OLD.archive_day>=first_day AND OLD.archive_day IS strftime('%Y-%m-%d',julianday(OLD.archive_day))
        AND julianday(today)-julianday(OLD.archive_day) BETWEEN 0 AND 29) IS NOT TRUE))
BEGIN
  SELECT RAISE(ABORT,'Closed snapshot');
END;

CREATE TRIGGER IF NOT EXISTS snapshot_revisions_identity BEFORE UPDATE ON snapshot_revisions
WHEN EXISTS (SELECT 1 FROM snapshot_floor)
  AND (NEW.seq IS NOT OLD.seq OR NEW.revision IS NOT OLD.revision)
BEGIN
  -- INTEGER PRIMARY KEY has rowid aliases that UPDATE OF does not match.
  SELECT RAISE(ABORT,'Closed snapshot');
END;

CREATE TRIGGER IF NOT EXISTS snapshot_revisions_append AFTER INSERT ON snapshot_revisions
WHEN EXISTS (SELECT 1 FROM snapshot_floor) AND NEW.seq<>(SELECT max(seq) FROM snapshot_revisions)
BEGIN
  -- Do not backfill a gap and change the predecessor of an existing revision.
  -- An automatically allocated rowid is available here, after insertion.
  SELECT RAISE(ABORT,'Closed snapshot');
END;

CREATE TRIGGER IF NOT EXISTS snapshot_retired_once BEFORE INSERT ON snapshot_retired
WHEN EXISTS (SELECT 1 FROM snapshot_floor) AND (
  EXISTS (SELECT 1 FROM snapshot_retired WHERE attempt=NEW.attempt)
  OR EXISTS (SELECT 1 FROM snapshot_retired
    WHERE scope=NEW.scope AND archive_day=NEW.archive_day AND seq=NEW.seq))
BEGIN
  -- REPLACE can delete a row without firing its DELETE trigger.
  SELECT RAISE(ABORT,'Closed snapshot');
END;

CREATE VIEW IF NOT EXISTS snapshot_cleanup_v6 AS SELECT first_day,today FROM snapshot_boundary;
