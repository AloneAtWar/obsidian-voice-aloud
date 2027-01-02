/**
 * MiMo 克隆音色的参考音频处理（纯函数，无平台依赖）。
 *
 * 小米自己的克隆参考样本规格：单声道 PCM16、24 kHz、约 10 秒（约 480 KB，base64 约 640 KB/句）。
 * 上传的 mp3 / 官方样例 wav 先由 Web Audio 解码成 Float32 PCM（解码器见 mimo-clone.ts），
 * 再在这里统一处理：
 *   混单声道 → 裁到约 10 秒（在低能量处下刀 + 淡出，避免切在字中间出爆音）
 *   → sinc 重采样到 24 kHz → Int16 → WAV。
 * 裁剪在重采样之前完成：无论源文件多长，需要重采样的只有十几秒。
 */

export const REFERENCE_SAMPLE_RATE = 24_000;
/** 目标时长（秒）：更长的样本裁到该长度附近；更短的原样保留。 */
export const REFERENCE_TARGET_SEC = 10;
/** 短于该时长视为无效样本（太短立不住音色）。 */
export const REFERENCE_MIN_SEC = 1;

/** 裁剪时向前搜索最安静切点的范围（秒）。 */
const CUT_SEARCH_SEC = 1.5;
/** 短时能量帧长（秒）：取窗口内能量最低的一帧作为切点。 */
const CUT_FRAME_SEC = 0.02;
/** 淡入很短：只削掉从波形中间开始/结束的咔哒声；淡出稍长：裁剪处听感更自然。 */
const FADE_IN_SEC = 0.005;
const FADE_OUT_SEC = 0.15;
/** 切点处这一帧的 RMS 低于该值（约 −40 dBFS）即视为已落在停顿里，无需再淡出。 */
const QUIET_RMS = 0.01;
/** sinc 重采样核半径（输入采样点）。 */
const SINC_RADIUS = 16;

/** 解码后的 PCM：每个声道一行 Float32（-1..1），各行等长、采样率相同。 */
export interface DecodedAudio {
  sampleRate: number;
  channels: Float32Array[];
}

export interface PreparedReference {
  pcm16: Int16Array;
  sampleRate: number;
  durationSec: number;
  /** 源音频超过目标时长，发生了裁剪。 */
  trimmed: boolean;
}

/** 多声道混为单声道（算术平均）。单声道输入原样返回。 */
export function mixdown(channels: Float32Array[]): Float32Array {
  if (channels.length === 1) return channels[0];
  if (channels.length === 0) return new Float32Array(0);
  let length = Infinity;
  for (const c of channels) length = Math.min(length, c.length);
  const out = new Float32Array(length);
  const gain = 1 / channels.length;
  for (let i = 0; i < length; i++) {
    let acc = 0;
    for (const c of channels) acc += c[i];
    out[i] = acc * gain;
  }
  return out;
}

/**
 * 在 [targetFrames − CUT_SEARCH_SEC, targetFrames] 内找能量最低的短时帧，返回切点（该帧末尾）。
 * 停顿处的帧能量最低，切在那里不会把一个字劈成两半；窗口内一直在说话时退化为「最轻的地方」。
 * 并列时取最早的一帧（能量严格更低才替换）。
 */
export function findCutIndex(
  samples: Float32Array,
  sampleRate: number,
  targetFrames: number,
): number {
  const frame = Math.max(1, Math.round(CUT_FRAME_SEC * sampleRate));
  const hop = Math.max(1, Math.floor(frame / 2));
  const start = Math.max(0, targetFrames - Math.round(CUT_SEARCH_SEC * sampleRate));
  let bestStart = targetFrames - frame;
  let bestEnergy = Infinity;
  for (let s = start; s + frame <= targetFrames; s += hop) {
    let energy = 0;
    for (let i = s; i < s + frame; i++) energy += samples[i] * samples[i];
    if (energy < bestEnergy) {
      bestEnergy = energy;
      bestStart = s;
    }
  }
  return Math.min(targetFrames, bestStart + frame);
}

/**
 * 加窗 sinc 重采样。降采样时线性插值会把高频折返成 aliasing，这里用 Blackman 窗 sinc 核
 * （截止频率压到输出 Nyquist 的 90%），并按核权重之和归一，保证直流增益为 1。
 * 采样率相同或输入为空时原样返回。
 *
 * 性能：核只取决于「输出点落在两个输入采样之间的小数位置」。整数采样率下这个小数位置
 * 只有有限个取值（44.1k→24k 为 80 个），按相位缓存归一化核后内层循环只是查表 + 乘加，
 * 处理十几秒参考音频从数百毫秒降到几十毫秒。只有核被数组边缘截断的输出点才逐点计算。
 */
export function resampleSinc(input: Float32Array, inRate: number, outRate: number): Float32Array {
  if (inRate === outRate || input.length === 0) return input;
  const ratio = outRate / inRate;
  const outLen = Math.max(1, Math.round(input.length * ratio));
  const out = new Float32Array(outLen);
  // 截止频率（每输入采样的周期数；0.5 = 输入 Nyquist）
  const twoFc = 0.9 * Math.min(1, ratio);
  const kernelAt = (d: number): number => {
    // Blackman 窗在 |d| = SINC_RADIUS + 1 处为 0，核在半径处已充分衰减
    const x = d / (SINC_RADIUS + 1);
    const win = 0.42 + 0.5 * Math.cos(Math.PI * x) + 0.08 * Math.cos(2 * Math.PI * x);
    const sinc = d === 0 ? twoFc : Math.sin(Math.PI * twoFc * d) / (Math.PI * d);
    return win * sinc;
  };
  // 键 = 小数位置 × outRate（整数）；值为该相位下已按权重和归一的 2R+1 阶核（下标 k+R 对应偏移 k）
  const kernels = new Map<number, Float32Array>();
  const R = SINC_RADIUS;
  for (let i = 0; i < outLen; i++) {
    // 用整数算术定位输出点：num = i × inRate，fracNum = 小数部分 × outRate，base = floor(center)
    const num = i * inRate;
    const fracNum = num % outRate;
    const base = (num - fracNum) / outRate;
    const lo = Math.max(0, base - R);
    const hi = Math.min(input.length - 1, base + R);
    if (lo === base - R && hi === base + R) {
      let kernel = kernels.get(fracNum);
      if (!kernel) {
        kernel = new Float32Array(2 * R + 1);
        const f = fracNum / outRate;
        let sum = 0;
        for (let k = -R; k <= R; k++) {
          const w = kernelAt(f - k);
          kernel[k + R] = w;
          sum += w;
        }
        for (let k = 0; k < kernel.length; k++) kernel[k] /= sum;
        kernels.set(fracNum, kernel);
      }
      let acc = 0;
      for (let k = -R; k <= R; k++) acc += input[base + k] * kernel[k + R];
      out[i] = acc;
    } else {
      // 边缘：核被截断，按实际用到的权重归一
      const center = base + fracNum / outRate;
      let acc = 0;
      let weightSum = 0;
      for (let j = lo; j <= hi; j++) {
        const w = kernelAt(center - j);
        acc += input[j] * w;
        weightSum += w;
      }
      out[i] = weightSum !== 0 ? acc / weightSum : 0;
    }
  }
  return out;
}

/** Float32（-1..1）→ Int16，超出范围的削波到满幅。 */
export function floatToInt16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    out[i] = Math.round(s * 32767);
  }
  return out;
}

/**
 * 解码结果 → 克隆参考音频 PCM：单声道、24 kHz、不超过约 REFERENCE_TARGET_SEC 秒。
 * 不做时长校验（太短由调用方按 durationSec 判断）。
 */
export function prepareReference(audio: DecodedAudio): PreparedReference {
  const inRate = audio.sampleRate;
  if (!Number.isFinite(inRate) || inRate <= 0) {
    return {
      pcm16: new Int16Array(0),
      sampleRate: REFERENCE_SAMPLE_RATE,
      durationSec: 0,
      trimmed: false,
    };
  }
  const mono = mixdown(audio.channels);
  const targetFrames = Math.round(REFERENCE_TARGET_SEC * inRate);
  let segment = mono;
  let trimmed = false;
  if (mono.length > targetFrames) {
    segment = mono.subarray(0, findCutIndex(mono, inRate, targetFrames));
    trimmed = true;
  }
  // resampleSinc 在采样率相同时返回入参本身：拷贝一份再做淡入淡出，避免改到解码器的缓冲区
  const samples = new Float32Array(resampleSinc(segment, inRate, REFERENCE_SAMPLE_RATE));
  const fadeIn = Math.min(samples.length, Math.round(FADE_IN_SEC * REFERENCE_SAMPLE_RATE));
  let fadeOut = 0;
  if (trimmed) {
    // 切点已经落在停顿里（尾部一帧很安静）就不淡出，保住最后一个字的自然收尾；
    // 切在说话声中（窗口内没有停顿）才线性淡出，避免爆音
    const frame = Math.min(
      samples.length,
      Math.max(1, Math.round(CUT_FRAME_SEC * REFERENCE_SAMPLE_RATE)),
    );
    let energy = 0;
    for (let i = samples.length - frame; i < samples.length; i++) energy += samples[i] ** 2;
    if (Math.sqrt(energy / frame) > QUIET_RMS) {
      fadeOut = Math.min(samples.length, Math.round(FADE_OUT_SEC * REFERENCE_SAMPLE_RATE));
    }
  }
  for (let i = 0; i < fadeIn; i++) samples[i] *= i / fadeIn;
  for (let i = 0; i < fadeOut; i++) samples[samples.length - 1 - i] *= i / fadeOut;
  return {
    pcm16: floatToInt16(samples),
    sampleRate: REFERENCE_SAMPLE_RATE,
    durationSec: samples.length / REFERENCE_SAMPLE_RATE,
    trimmed,
  };
}

/** 编码为 44 字节头的规范 WAV（PCM16，单声道）。 */
export function encodeWavPcm16(pcm16: Int16Array, sampleRate: number): ArrayBuffer {
  const dataBytes = pcm16.byteLength;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeStr = (offset: number, s: string): void => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // fmt 块长度
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // 单声道
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // 字节率 = 采样率 × 声道 × 2
  view.setUint16(32, 2, true); // 块对齐
  view.setUint16(34, 16, true); // 位深
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  new Uint8Array(buffer, 44).set(new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength));
  return buffer;
}

/** bytes → 纯 base64（分块展开，避免一次性传入几十万个参数）。 */
export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/** voiceclone 接口的 audio.voice：WAV 参考音频的 DataURL。 */
export function referenceDataUrl(wav: ArrayBuffer | Uint8Array): string {
  const bytes = wav instanceof Uint8Array ? wav : new Uint8Array(wav);
  return `data:audio/wav;base64,${bytesToBase64(bytes)}`;
}
