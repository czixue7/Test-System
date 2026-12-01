/**
 * 值班表岗位标签配色。
 *
 * 配色优先取自值班表 JSON 里的 tagColors（随表下发，换表即换色）；
 * 表格没配的类型再回退到 src/config/dutyTagColors.json 的内置默认值。
 * 样式表只引用 --duty-tag-* 变量，改色只需要改表，不必改软件。
 */
import builtin from '../config/dutyTagColors.json';
import type { DutyTagColors, DutyTagColorValue } from '../types';

export type DutyTagColorKey = 'neutral' | 'leader' | 'patrol' | 'cleaning' | 'report' | 'rest' | 'cross' | 'swap';

interface Palette {
  light: Record<string, DutyTagColorValue>;
  dark: Record<string, DutyTagColorValue>;
}

const KEYS: DutyTagColorKey[] = ['neutral', 'leader', 'patrol', 'cleaning', 'report', 'rest', 'cross', 'swap'];

// swap（跨组交换）默认沿用 cross 的配色，只有显式配置时才单独定义
const pick = (source: Record<string, DutyTagColorValue>, key: DutyTagColorKey): DutyTagColorValue | undefined =>
  source[key] ?? (key === 'swap' ? source.cross : undefined);

const declarations = (source: Record<string, DutyTagColorValue>) =>
  KEYS.flatMap((key) => {
    const value = pick(source, key);
    if (!value) return [];
    return [
      `--duty-tag-${key}: ${value.color};`,
      `--duty-tag-${key}-border: ${value.border};`,
      `--duty-tag-${key}-bg: ${value.background};`,
    ];
  }).join(' ');

/** 把表格下发的配色叠在内置配色之上，表格未覆盖的键保留内置值 */
export const resolvePalette = (custom?: DutyTagColors): Palette => {
  const base = builtin as Palette;
  if (!custom) return base;
  return {
    light: { ...base.light, ...(custom.light ?? {}) },
    dark: { ...base.dark, ...(custom.dark ?? {}) },
  };
};

export const dutyTagColorCss = (config: Palette = builtin as Palette): string =>
  `:root { ${declarations(config.light)} }\n.dark { ${declarations(config.dark)} }`;

/** 把配色挂到文档根节点；传入表格配色则覆盖内置默认值 */
export const applyDutyTagColors = (custom?: DutyTagColors): void => {
  if (typeof document === 'undefined') return;
  const id = 'duty-tag-colors';
  let style = document.getElementById(id) as HTMLStyleElement | null;
  if (!style) {
    style = document.createElement('style');
    style.id = id;
    document.head.appendChild(style);
  }
  style.textContent = dutyTagColorCss(resolvePalette(custom));
};
