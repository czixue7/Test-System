import { DutySchedule, DutyIndex, DutyIndexItem } from '../types';
import { fetchConfiguredIndex, IndexFetchOptions } from './sourceCatalog';

/**
 * 获取值班表索引文件
 * 合并已启用来源的静态值班表索引和动态目录，同仓库镜像去重。
 */
let lastBackgroundError = '';
export async function fetchDutyIndex(options?: IndexFetchOptions, onError?: (message: string) => void): Promise<DutyIndex | null> {
  try {
    const index = await fetchConfiguredIndex('duty', options);
    if (options?.serviceOnly) lastBackgroundError = '';
    return index;
  } catch (error) {
    const message = error instanceof Error ? error.message : '无法获取值班表索引';
    if (options?.serviceOnly && !onError && message !== lastBackgroundError) {
      lastBackgroundError = message;
      console.warn('值班表后台更新暂缓：', message);
    }
    onError?.(message);
    return null;
  }
}

/**
 * 从索引中查找值班表信息
 */
export function findDutyInIndex(
  index: DutyIndex,
  filename: string,
  source: 'system' | 'user'
): DutyIndexItem | undefined {
  const list = source === 'system' ? index.systemDuties : index.userDuties;
  return list.find((d) => d.filename === filename);
}

/**
 * 查找值班表对应的发布条目。
 * 有来源标记时按文件名精确匹配；旧数据没有来源标记时，仅在发布名称唯一时认领，
 * 避免把同名的自定义值班表误当成发布版本。
 */
export function findPublishedDuty(
  index: DutyIndex,
  duty: Pick<DutySchedule, 'name' | 'sourceFilename' | 'sourceType'>
): { item: DutyIndexItem; source: 'system' | 'user' } | null {
  if (duty.sourceFilename && duty.sourceType) {
    const item = findDutyInIndex(index, duty.sourceFilename, duty.sourceType);
    if (item) return { item, source: duty.sourceType };
    // A published workbook can switch format without changing its service, mount or path stem.
    const oldStem = serviceDutyStem(duty.sourceFilename);
    if (!oldStem) return null;
    const items = duty.sourceType === 'system' ? index.systemDuties : index.userDuties;
    const replacements = items.filter(entry => serviceDutyStem(entry.filename) === oldStem);
    return replacements.length === 1 ? { item: replacements[0], source: duty.sourceType } : null;
  }
  const matches: { item: DutyIndexItem; source: 'system' | 'user' }[] = [
    ...index.systemDuties.map((item) => ({ item, source: 'system' as const })),
    ...index.userDuties.map((item) => ({ item, source: 'user' as const })),
  ].filter((entry) => entry.item.name === duty.name);
  return matches.length === 1 ? matches[0] : null;
}

function serviceDutyStem(filename: string) {
  if (!filename.startsWith('service:') || !/\.(?:xlsx?|json)$/i.test(filename)) return undefined;
  return filename.replace(/\.(?:xlsx?|json)$/i, '');
}

export interface DutyStatus {
  exists: boolean;
  hasUpdate: boolean;
  isBuiltIn: boolean;
}

/**
 * 检查值班表状态（用于下载页面）
 */
export function checkDutyStatus(
  dutyName: string,
  remoteSha: string,
  filename: string,
  source: 'system' | 'user',
  localDuties: DutySchedule[]
): DutyStatus {
  // 同一份值班表可能由不同镜像主机提供，文件名里的主机前缀不同但仍是同一张表，
  // 因此除文件名外还按名称匹配，避免面板判定「未下载」而重复新建一份。
  const existingDuty = localDuties.find(
    (d) => d.sourceFilename === filename || d.name === dutyName
  );

  if (!existingDuty) {
    return { exists: false, hasUpdate: false, isBuiltIn: false };
  }

  // 没有来源标记的本地记录是用户自己上传的表格，内容可能与云端发布版本不同，
  // 无法用哈希比对，按「有更新」处理，由下载流程按实际内容核对。
  if (!existingDuty.sourceSha) {
    return { exists: true, hasUpdate: true, isBuiltIn: false };
  }

  // 哈希算法可能不同（仓库是 40 位 Git blob SHA-1、电脑服务是 64 位 SHA-256），
  // 不能用长度否定更新，否则旧 sha 永远对不上、点下载也不会刷新内容。
  // 只要值不同就按「需要刷新」处理，由下载流程拿到文件后按实际内容比对，
  // 内容一致时只更新 sha，不提示有更新。
  // 本地表格被改动过（locallyEdited）同样算「有更新」，需要重新与发布版本对齐。
  const hasUpdate = existingDuty.locallyEdited === true || existingDuty.sourceSha !== remoteSha;

  return {
    exists: true,
    hasUpdate,
    isBuiltIn: false
  };
}

/**
 * 检查值班表是否有更新（用于管理页面）
 */
export function checkDutyUpdate(
  duty: DutySchedule,
  index: DutyIndex | null
): { hasUpdate: boolean; remoteSha: string | null } {
  if (!duty.sourceSha || !duty.sourceFilename || !index) {
    return { hasUpdate: false, remoteSha: null };
  }

  const remoteDuty = findDutyInIndex(index, duty.sourceFilename, duty.sourceType || 'user');

  if (!remoteDuty) {
    return { hasUpdate: false, remoteSha: null };
  }

  // 同 checkDutyStatus：值不同即视为需要刷新（哈希算法可能不同，不能只看长度）
  const hasUpdate = remoteDuty.sha !== duty.sourceSha;

  return { hasUpdate, remoteSha: remoteDuty.sha };
}
