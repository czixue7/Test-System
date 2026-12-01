/**
 * 值班表岗位标签配色：唯一来源是 src/config/dutyTagColors.json。
 * 启动时把 JSON 里的 light / dark 两套颜色注入成 CSS 变量，
 * 样式表只引用变量，改色只需改 JSON 后重新构建。
 */
import palette from '../config/dutyTagColors.json';

export type DutyTagColorKey = 'neutral' | 'leader' | 'patrol' | 'cleaning' | 'report' | 'rest' | 'cross' | 'swap';

interface TagColor {
  color: string;
  border: string;
  background: string;
}

interface Palette {
  light: Record<string, TagColor>;
  dark: Record<string, TagColor>;
}

const KEYS: DutyTagColorKey[] = ['neutral', 'leader', 'patrol', 'cleaning', 'report', 'rest', 'cross', 'swap'];

// swap（跨组交换）默认沿用 cross 的配色，只有显式配置时才单独定义
const pick = (source: Record<string, TagColor>, key: DutyTagColorKey): TagColor | undefined =>
  source[key] ?? (key === 'swap' ? source.cross : undefined);

const declarations = (source: Record<string, TagColor>) =>
  KEYS.flatMap((key) => {
    const value = pick(source, key);
    if (!value) return [];
    return [
      `--duty-tag-${key}: ${value.color};`,
      `--duty-tag-${key}-border: ${value.border};`,
      `--duty-tag-${key}-bg: ${value.background};`,
    ];
  }).join(' ');

export const dutyTagColorCss = (config: Palette = palette as Palette): string =>
  `:root { ${declarations(config.light)} }\n.dark { ${declarations(config.dark)} }`;

/** 在首次渲染前调用，把 JSON 配色挂到文档根节点上 */
export const applyDutyTagColors = (): void => {
  if (typeof document === 'undefined') return;
  const id = 'duty-tag-colors';
  let style = document.getElementById(id) as HTMLStyleElement | null;
  if (!style) {
    style = document.createElement('style');
    style.id = id;
    document.head.appendChild(style);
  }
  style.textContent = dutyTagColorCss();
};
