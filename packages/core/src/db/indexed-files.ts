/**
 * How many FILES a card's dedupe index holds, as one SQL expression (a scalar subquery) for the Cards page and for the answer of
 * Forget history and Delete card. The index can hold a file under more than one key: a file recognised by its content after a clock
 * or time-zone change gets a second row under its new modified time (Task 196), and it is still one file. A file is therefore
 * counted by its path, size and checksum: rows with the same non-null checksum are one file; a row without a checksum is told apart by
 * its time, as before. A name re-used with other bytes has another checksum and counts as another file.
 *
 * `volume` is a SQL expression for the card's id (`v.id`, or a named parameter such as `@id`). With `withInstances`, a file only some of the
 * instances covered (a row in `imported_file_exporters` and none in `imported_files`) counts too; such a key is never a copy, since a
 * recognised file's second row is written to both tables together.
 */
export function indexedFilesSql(volume: string, withInstances: boolean): string {
  const files = `SELECT relpath, size, COALESCE(checksum, 'm' || mtime) AS identity FROM imported_files WHERE volume_id = ${volume}`;
  const subset = `SELECT e.relpath, e.size, 'm' || e.mtime FROM imported_file_exporters e
                   WHERE e.volume_id = ${volume}
                     AND NOT EXISTS (SELECT 1 FROM imported_files i WHERE i.volume_id = e.volume_id AND i.relpath = e.relpath AND i.size = e.size AND i.mtime = e.mtime)`;
  const rows = withInstances ? `${files} UNION ${subset}` : `${files} GROUP BY relpath, size, identity`;
  return `SELECT COUNT(*) FROM (${rows})`;
}
