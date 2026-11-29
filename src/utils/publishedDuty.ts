import type { DutyIndexItem, DutySchedule, JsonDutyScheduleData } from '../types';
import { parseJsonDutyData } from './dutyParsers/jsonTableParser';
import { parseDutyExcelFile } from './dutyParsers';
import { contentHash } from './questionBankSync';
import { fetchRemoteBytes, rawUrlCandidates } from './remoteRepo';
import { sourceRequestError } from './dataSourceRequest';

/** Download the published file itself; Excel uses the same parser as local import. */
export async function downloadPublishedDuty(
  item: Pick<DutyIndexItem, 'name' | 'filename' | 'downloadUrl' | 'sha'>,
  token?: string,
): Promise<Omit<DutySchedule, 'id' | 'createdAt' | 'updatedAt'>> {
  let bytes: ArrayBuffer;
  try { bytes = await fetchRemoteBytes(rawUrlCandidates(item.downloadUrl), token); }
  catch (error) { throw new Error(sourceRequestError(error)); }
  // Repository indexes can use Git blob SHA-1; service catalogs use raw SHA-256.
  if (/^[a-f0-9]{64}$/i.test(item.sha) && await contentHash(new Uint8Array(bytes)) !== item.sha.toLowerCase())
    throw new Error('公共资源完整性校验失败，请重新获取');
  const filename = item.filename.split(/[\\/]/).pop() || item.name;
  if (/\.xlsx?$/i.test(filename)) {
    const { schedule } = await parseDutyExcelFile(new File([bytes], filename));
    return { ...schedule, name: item.name || schedule.name };
  }
  let data: JsonDutyScheduleData;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new Error('值班表 JSON 格式无效'); }
  // 与本地 JSON 导入共用同一解析器，避免在线版丢掉演练、岗位划分与全年推算
  const { schedule } = parseJsonDutyData(data, item.name || filename);
  return { ...schedule, name: item.name || schedule.name };
}
