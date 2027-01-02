/**
 * 二进制内容的 SHA-256（桌面/移动一致，替代 Node crypto）。
 * 用途：克隆音色参考音频的内容哈希——既定位存储记录，也参与音频缓存键。
 */
export async function sha256HexBytes(data: ArrayBuffer | Uint8Array<ArrayBuffer>): Promise<string> {
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** 文本的 SHA-256。 */
export async function sha256Hex(input: string): Promise<string> {
  return sha256HexBytes(new TextEncoder().encode(input));
}

/** 简短随机 id（账号 id 用）。 */
export function randomId(prefix = ''): string {
  const core =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return prefix ? `${prefix}-${core}` : core;
}
