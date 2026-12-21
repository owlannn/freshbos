/**
 * Every stored file the business's records name, for backups and restores: `files` rows, and signed
 * agreement PDFs, which only their agreement names. Use as `FROM (${STORED_FILES_SQL})`.
 * `backupSqlLines` (src/scripts/lib/backup-file.ts) picks the same keys from the rows it exports.
 */
export const STORED_FILES_SQL = `
  SELECT local_path AS key, byte_length AS size, sha256, media_type FROM files
  WHERE local_path IS NOT NULL AND local_path != ''
  UNION ALL
  SELECT signed_pdf_key, NULL, signed_pdf_hash, 'application/pdf' FROM agreements
  WHERE signed_pdf_key IS NOT NULL`;
