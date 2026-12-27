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
