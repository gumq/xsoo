import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { JsonHistoryRepository } from '../src/database/history-repository.ts';
import { JsonFileStore } from '../src/database/json-file-store.ts';
import { StatisticsService } from '../src/statistics/statistics-service.ts';
import { EventValidator } from '../src/sync/event-validator.ts';
import { Lotto535Source } from '../src/sync/lotto535-source.ts';
import { defaultRules, SynchronizationService } from '../src/sync/synchronization-service.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const store = new JsonFileStore();
const repository = new JsonHistoryRepository(store, resolve(root, 'data/history.json'));
const sync = new SynchronizationService(
  repository,
  new EventValidator(defaultRules),
  new StatisticsService(defaultRules),
  store,
  resolve(root, 'data/metadata.json'),
  resolve(root, 'data/cache.json'),
);

const existing = await repository.load();
const latestExistingDate = existing.reduce(
  (latest, record) => (record.date > latest ? record.date : latest),
  '2025-12-15',
);
console.log(`Latest local draw date before sync: ${latestExistingDate} (${existing.length} draws)`);

const source = new Lotto535Source();
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const MAX_PAGES = 60;

let anchor = new Date();
let pages = 0;
const collected: typeof existing = [];

while (pages < MAX_PAGES) {
  const batch = await source.fetchBatch(anchor);
  pages += 1;
  if (!batch.length) {
    console.log(`Page ${pages}: no draws returned for ${anchor.toISOString().slice(0, 10)}, stopping.`);
    break;
  }

  collected.push(...batch);
  const oldestDate = batch.map((event) => event.date).sort()[0];
  console.log(`Page ${pages}: fetched ${batch.length} draws (oldest: ${oldestDate}).`);

  if (oldestDate <= latestExistingDate) {
    console.log(`Reached existing history boundary (${latestExistingDate}).`);
    break;
  }

  const nextAnchor = new Date(`${oldestDate}T00:00:00.000Z`);
  nextAnchor.setUTCDate(nextAnchor.getUTCDate() - 1);
  if (nextAnchor >= anchor) {
    // Safety against infinite loop if a page doesn't move backwards
    nextAnchor.setUTCDate(anchor.getUTCDate() - 1);
  }
  anchor = nextAnchor;
  await pause(300);
}

const deduped = [...new Map(collected.map((record) => [record.drawId, record])).values()].sort(
  (a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0),
);
const result = await sync.synchronize(deduped);

console.log(
  `Backfill sync complete: ${result.added} added, ${result.rejected.length} rejected across ${pages} pages.`,
);
