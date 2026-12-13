import type { DutyAnnotation, DutySchedule, SharedDutySnapshot } from '../types';
import { sourceRequest, sourceUrl } from './dataSourceRequest';
import { downloadPublishedDuty } from './publishedDuty';

type PublishedDuty = Pick<DutySchedule, 'drills' | 'roles' | 'shifts'>;
const pendingSnapshots = new Map<string, Promise<SharedDutySnapshot>>();
const pendingWorkbooks = new Map<string, Promise<PublishedDuty>>();

function shareRead<T>(pending: Map<string, Promise<T>>, key: string, read: () => Promise<T>) {
  const previous = pending.get(key);
  if (previous) return previous;
  const request = read().finally(() => { pending.delete(key); });
  pending.set(key, request);
  return request;
}

export function publishedApprovalValue(duty: PublishedDuty, key: string): DutyAnnotation {
  const [type, date, group, shift] = key.split('/');
  if (type === 'role') {
    return duty.roles?.find(row => row.date === date && row.group === group
      && (row.shiftType === 'night' ? 'night' : 'white') === shift) ?? null;
  }
  if (type === 'drill') return duty.drills?.filter(row => row.date === date && row.group === group) ?? [];
  return duty.shifts.filter(row => row.date === date);
}

export async function loadDutyApprovalOriginal(
  service: { url: string; token: string },
  resourceId: string,
  relative: string,
  keys: string[],
): Promise<Record<string, DutyAnnotation>> {
  const segments = relative.split('/');
  if (!/^[a-zA-Z0-9_-]+$/.test(resourceId)
    || segments.some(part => !part || part === '.' || part === '..' || part.includes('\\'))) {
    throw new Error('发布表路径无效');
  }
  const resource = [resourceId, ...segments.map(encodeURIComponent)].join('/');
  const requestKey = JSON.stringify([service.url, service.token, resource]);
  const snapshot = await shareRead(pendingSnapshots, requestKey, async () => {
    const { data } = await sourceRequest<SharedDutySnapshot>(`api/v1/duty-shared/sheet/${resource}`, {
      base: service.url,
      token: service.token,
    });
    return data;
  });
  if (!snapshot?.entries || typeof snapshot.entries !== 'object' || Array.isArray(snapshot.entries)) {
    throw new Error('共享标注格式无效');
  }
  // 已保存的空标注表示删除，只有从未写过的条目才读发布原表。
  const original: Record<string, DutyAnnotation> = {};
  const missing = keys.filter(key => {
    const entry = snapshot.entries[key];
    if (!entry) return true;
    original[key] = entry.value;
    return false;
  });
  if (missing.length) {
    const filename = segments[segments.length - 1];
    const published = await shareRead(pendingWorkbooks, requestKey, () => downloadPublishedDuty({
      filename, name: filename, downloadUrl: sourceUrl(`files/${resource}`, service.url), sha: '',
    }, service.token)).catch(() => undefined);
    if (published) for (const key of missing) original[key] = publishedApprovalValue(published, key);
  }
  return original;
}
