import type Database from 'better-sqlite3';

// Dual writes must be active before starting. NULL is the durable work queue.
export function backfillNames(
  db: Database.Database,
  batchSize = 500,
  report: (progress: { changed: number; remaining: number }) => void = console.log,
) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new RangeError('Invalid batch size');
  const update = db.prepare(`UPDATE person SET display_name = name WHERE id IN (
    SELECT id FROM person WHERE display_name IS NULL ORDER BY id LIMIT ?
  )`);
  const count = db.prepare('SELECT count(*) FROM person WHERE display_name IS NULL').pluck();
  const batch = db.transaction(() => {
    const changed = update.run(batchSize).changes;
    const remaining = Number(count.get());
    if (!changed && remaining) throw new Error('Backfill made no progress');
    return { changed, remaining };
  });
  for (;;) {
    const progress = batch.immediate();
    report(progress);
    if (!progress.remaining) return;
  }
}
