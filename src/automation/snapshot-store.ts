import { getStore } from '@netlify/blobs';
import type { EventRecord, PredictionSnapshot } from '../core/domain';

const SNAPSHOT_STORE_NAME = 'lotto535-snapshots';
const HISTORY_STORE_NAME = 'lotto535-history';
const SNAPSHOT_PREFIX = 'snapshots/';
const MERGED_DRAWS_KEY = 'merged-draws';

export interface SnapshotStoreAdapter {
  getSnapshot(key: string): Promise<PredictionSnapshot | null>;
  saveSnapshot(snapshot: PredictionSnapshot): Promise<boolean>;
  listRecentSnapshots(limit?: number): Promise<PredictionSnapshot[]>;
  loadPersistedDraws(): Promise<EventRecord[]>;
  savePersistedDraws(draws: EventRecord[]): Promise<boolean>;
}

const fullSnapshotKey = (key: string) =>
  key.startsWith(SNAPSHOT_PREFIX) ? key : `${SNAPSHOT_PREFIX}${key}`;

export class NetlifyBlobSnapshotStore implements SnapshotStoreAdapter {
  public async getSnapshot(key: string): Promise<PredictionSnapshot | null> {
    try {
      const store = getStore({ name: SNAPSHOT_STORE_NAME, consistency: 'strong' });
      const data = (await store.get(fullSnapshotKey(key), {
        type: 'json',
      })) as PredictionSnapshot | null;
      return data ?? null;
    } catch {
      return null;
    }
  }

  public async saveSnapshot(snapshot: PredictionSnapshot): Promise<boolean> {
    try {
      const store = getStore({ name: SNAPSHOT_STORE_NAME, consistency: 'strong' });
      await store.setJSON(fullSnapshotKey(snapshot.key), snapshot);
      return true;
    } catch {
      return false;
    }
  }

  public async listRecentSnapshots(limit = 60): Promise<PredictionSnapshot[]> {
    try {
      const store = getStore({ name: SNAPSHOT_STORE_NAME, consistency: 'strong' });
      const listed = await store.list({ prefix: SNAPSHOT_PREFIX });
      const keys = listed.blobs
        .map((blob) => blob.key)
        .sort((a, b) => b.localeCompare(a))
        .slice(0, limit);
      const items = await Promise.all(
        keys.map(
          async (key) =>
            ((await store.get(key, { type: 'json' })) as PredictionSnapshot | null) ?? null,
        ),
      );
      return items.filter((item): item is PredictionSnapshot => item !== null);
    } catch {
      return [];
    }
  }

  public async loadPersistedDraws(): Promise<EventRecord[]> {
    try {
      const store = getStore({ name: HISTORY_STORE_NAME, consistency: 'strong' });
      const data = (await store.get(MERGED_DRAWS_KEY, { type: 'json' })) as EventRecord[] | null;
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }

  public async savePersistedDraws(draws: EventRecord[]): Promise<boolean> {
    try {
      const store = getStore({ name: HISTORY_STORE_NAME, consistency: 'strong' });
      const deduped = [...new Map(draws.map((record) => [record.drawId, record])).values()].sort(
        (a, b) => a.timestamp.localeCompare(b.timestamp),
      );
      await store.setJSON(MERGED_DRAWS_KEY, deduped);
      return true;
    } catch {
      return false;
    }
  }
}
