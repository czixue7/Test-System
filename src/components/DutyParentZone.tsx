import { useState } from 'react';
import { newDutyRuleId, zoneSubtreeIds, type DutyRuleZone } from '../utils/dutyRules';

type Props = {
  zones: DutyRuleZone[];
  zone: DutyRuleZone;
  onSelect: (id?: string) => void;
  onCreate: (parent: DutyRuleZone) => void;
  inputClass?: string;
  buttonClass?: string;
};

export default function DutyParentZone({ zones, zone, onSelect, onCreate, inputClass, buttonClass = 'quiet' }: Props) {
  const [draft, setDraft] = useState<string | null>(null);
  const blocked = zoneSubtreeIds(zones, zone.id);
  const name = draft?.trim() ?? '';
  const error = !name ? '请输入上级区域名称'
    : zones.length >= 512 ? '区域已达 512 个上限'
    : new TextEncoder().encode(name).length > 200 ? '名称过长，请缩短'
    : zones.some(z => z.parentId === zone.parentId && z.name.trim() === name)
      ? '同级已有该名称，请选择已有区域或换个名称' : '';
  const confirm = () => {
    if (error) return;
    onCreate({ id: newDutyRuleId(), name });
    setDraft(null);
  };
  return (
    <div className="w-full min-w-0">
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}>
        {draft === null ? <>
          <select value={zone.parentId ?? ''} aria-label="上级区域" className={inputClass}
            title={zones.find(item => item.id === zone.parentId)?.name ?? '（顶层）'}
            style={{ flex: 1, minWidth: 0 }} onChange={e => onSelect(e.target.value || undefined)}>
            <option value="">（顶层）</option>
            {zones.filter(item => !blocked.has(item.id)).map(item =>
              <option key={item.id} value={item.id}>{item.name || item.id}</option>)}
          </select>
          <button type="button" className={buttonClass} onClick={() => setDraft('')}>新建上级</button>
        </> : <>
          <input autoFocus aria-label="上级区域名称" placeholder="上级区域名称" className={inputClass}
            style={{ flex: 1, minWidth: 0 }} value={draft} onChange={e => setDraft(e.target.value)}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Enter') { e.preventDefault(); confirm(); }
              if (e.key === 'Escape') setDraft(null);
            }} />
          <button type="button" className={buttonClass} disabled={!!error} onClick={confirm}>确定</button>
          <button type="button" className={buttonClass} onClick={() => setDraft(null)}>取消</button>
        </>}
      </div>
      {draft && error && <small role="alert">{error}</small>}
    </div>
  );
}
