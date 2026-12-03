/**
 * 节点标题排版适配：CJK 字符按约 1em、拉丁/数字按约 0.6em 估算宽度；
 * 横向放不下且节点为窄高矩形时改为竖排（旋转 90°）。
 * Canvas 与 SVG 导出共用，保证两处标题呈现一致。
 */

const CJK_RE = /[⺀-⻿　-〿一-鿿＀-￯]/;

export function isCJK(ch: string): boolean {
  return CJK_RE.test(ch);
}

/** 标题按 em 计的估算宽度 */
export function textEmWidth(title: string): number {
  let em = 0;
  for (const ch of title) em += isCJK(ch) ? 1 : 0.6;
  return em;
}

export interface TitleFit {
  fontSize: number;
  vertical: boolean;
}

const MIN_FONT = 1.1;
const MAX_FONT = 2.8;

export function fitNodeTitle(title: string, w: number, h: number): TitleFit {
  const em = Math.max(0.5, textEmWidth(title));
  // 优先横向：在可用宽度内取最大字号（封顶）
  const horizontalSize = Math.min(MAX_FONT, Math.max(MIN_FONT, (w - 1.4) / em));
  if (em * horizontalSize <= w - 0.6) {
    return { fontSize: horizontalSize, vertical: false };
  }
  // 横向最小字号仍放不下：若高度足够则竖排
  const verticalSize = Math.min(MAX_FONT, Math.max(MIN_FONT, (h - 1.4) / em));
  if (em * verticalSize <= h - 0.6) {
    return { fontSize: verticalSize, vertical: true };
  }
  return { fontSize: MIN_FONT, vertical: false };
}

/** 标题白色描边宽度（模型单位），用于压在网格/连线上时保持可读 */
export function titleHaloWidth(fontSize: number): number {
  return Math.max(0.28, fontSize * 0.16);
}
