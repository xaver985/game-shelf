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
