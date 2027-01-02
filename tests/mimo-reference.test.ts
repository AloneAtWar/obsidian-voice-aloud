import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  REFERENCE_MIN_SEC,
  REFERENCE_SAMPLE_RATE,
  REFERENCE_TARGET_SEC,
  bytesToBase64,
  encodeWavPcm16,
  findCutIndex,
  floatToInt16,
  mixdown,
  prepareReference,
  referenceDataUrl,
  resampleSinc,
} from '../src/core/providers/mimo-reference';
import { sha256Hex, sha256HexBytes } from '../src/util/hash';

/** 正弦波（Float32）。 */
function sine(freq: number, seconds: number, rate: number, amp = 0.5): Float32Array {
  const n = Math.round(seconds * rate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
}

/** 过零率估频：适合纯音，边缘若干周期不计。 */
function estimateFreq(samples: Float32Array, rate: number): number {
  const skip = 200;
  let crossings = 0;
  for (let i = skip + 1; i < samples.length - skip; i++) {
    if (samples[i - 1] < 0 && samples[i] >= 0) crossings++;
  }
  return (crossings * rate) / (samples.length - 2 * skip);
}

function peak(samples: Float32Array, skip = 0): number {
  let p = 0;
  for (let i = skip; i < samples.length - skip; i++) p = Math.max(p, Math.abs(samples[i]));
  return p;
}

/** 说话样信号：到 sec 秒一直是 1 kHz 纯音，之后静音。 */
function speechLike(sec: number, rate: number, totalSec: number): Float32Array {
  const out = new Float32Array(Math.round(totalSec * rate));
  out.set(sine(1000, sec, rate, 0.5));
  return out;
}

describe('mimo-reference / sha256HexBytes', () => {
  it('与 Node crypto 一致，文本与字节共用同一摘要', async () => {
    const bytes = randomBytes(1024);
    const expected = createHash('sha256').update(bytes).digest('hex');
    expect(await sha256HexBytes(bytes)).toBe(expected);
    expect(
      await sha256HexBytes(
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      ),
    ).toBe(expected);
    expect(await sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});

describe('mimo-reference / mixdown', () => {
  it('单声道原样返回，多声道取算术平均', () => {
    const s = sine(440, 0.1, 8000);
    expect(mixdown([s])).toBe(s);

    const same = mixdown([s, Float32Array.from(s)]);
    expect(Array.from(same)).toEqual(Array.from(s));

    const inverted = mixdown([s, Float32Array.from(s, (v) => -v)]);
    expect(peak(inverted)).toBeLessThan(1e-6);

    // 声道不等长时按最短的算
    const shorter = s.subarray(0, 100);
    expect(mixdown([s, shorter]).length).toBe(100);
    expect(mixdown([]).length).toBe(0);
  });
});

describe('mimo-reference / resampleSinc', () => {
  it('采样率相同或空输入时原样返回', () => {
    const s = sine(440, 0.1, 24000);
    expect(resampleSinc(s, 24000, 24000)).toBe(s);
    expect(resampleSinc(new Float32Array(0), 16000, 24000).length).toBe(0);
  });

  it('44.1k → 24k：长度、频率、幅度都保真', () => {
    const out = resampleSinc(sine(1000, 2, 44100, 0.5), 44100, 24000);
    expect(out.length).toBe(Math.round(2 * 44100 * (24000 / 44100)));
    expect(estimateFreq(out, 24000)).toBeCloseTo(1000, 0);
    expect(peak(out, 2000)).toBeCloseTo(0.5, 2);
  });

  it('16k → 24k 升采样：频率与幅度保真', () => {
    const out = resampleSinc(sine(1000, 1, 16000, 0.5), 16000, 24000);
    expect(out.length).toBe(24000);
    expect(estimateFreq(out, 24000)).toBeCloseTo(1000, 0);
    expect(peak(out, 1000)).toBeCloseTo(0.5, 2);
  });

  it('降采样带低通：高于输出 Nyquist 的成分被压掉（不混叠）', () => {
    // 18 kHz 在 44.1k 下合法，但高于 24k 输出的 12 kHz Nyquist
    const out = resampleSinc(sine(18000, 1, 44100, 0.5), 44100, 24000);
    expect(peak(out, 1000)).toBeLessThan(0.025);
  });

  it('直流信号处处保幅（含被截断核的边缘）；极短输入不崩溃', () => {
    const dc = resampleSinc(new Float32Array(44100).fill(0.3), 44100, 24000);
    expect(dc.length).toBe(24000);
    expect(dc.every((v) => Math.abs(v - 0.3) < 1e-5)).toBe(true);

    const tiny = resampleSinc(new Float32Array([0.5, 0.25, -0.25]), 16000, 24000);
    expect(tiny.length).toBe(Math.round(3 * 1.5));
    expect(Array.from(tiny).every(Number.isFinite)).toBe(true);
  });
});

describe('mimo-reference / findCutIndex', () => {
  it('在搜索窗口内挑最安静的位置下刀（落在停顿里）', () => {
    const rate = 8000;
    const samples = speechLike(9.0, rate, 30); // 9.0–30 s 静音
    const cut = findCutIndex(samples, rate, Math.round(REFERENCE_TARGET_SEC * rate));
    expect(cut / rate).toBeGreaterThanOrEqual(9.0 - 0.05);
    expect(cut / rate).toBeLessThanOrEqual(9.7);
  });

  it('停顿出现在窗口中段时也能命中', () => {
    const rate = 8000;
    const samples = new Float32Array(30 * rate);
    samples.set(sine(1000, 9.3, rate, 0.5)); // 0–9.3 s 说话
    samples.set(sine(1000, 0.4, rate, 0.5), Math.round(9.7 * rate)); // 9.7–10.1 s 说话
    const cut = findCutIndex(samples, rate, 10 * rate);
    expect(cut / rate).toBeGreaterThanOrEqual(9.3 - 0.05);
    expect(cut / rate).toBeLessThanOrEqual(9.7 + 0.05);
  });

  it('一直在说话时退化为窗口内最轻处，且不超过目标长度', () => {
    const rate = 8000;
    const samples = speechLike(30, rate, 30);
    const cut = findCutIndex(samples, rate, 10 * rate);
    expect(cut).toBeLessThanOrEqual(10 * rate);
    expect(cut).toBeGreaterThanOrEqual((REFERENCE_TARGET_SEC - 1.5) * rate);
  });
});

describe('mimo-reference / prepareReference', () => {
  it('短样本原样保留（仅转 24 kHz 单声道），输出符合官方规格', () => {
    const r = prepareReference({ sampleRate: 8000, channels: [sine(440, 2, 8000, 0.5)] });
    expect(r.sampleRate).toBe(REFERENCE_SAMPLE_RATE);
    expect(r.trimmed).toBe(false);
    expect(r.durationSec).toBeCloseTo(2, 2);
    expect(r.pcm16.length).toBe(48000);
    // 去掉边缘淡入后的幅度
    const pcm = Array.from(r.pcm16.slice(1000, -1000));
    expect(Math.max(...pcm.map(Math.abs)) / 32767).toBeCloseTo(0.5, 2);
    // 过零率估频的分辨率 ≈ 采样率 / 窗长 ≈ 0.5 Hz
    expect(
      Math.abs(estimateFreq(Float32Array.from(pcm), REFERENCE_SAMPLE_RATE) - 440),
    ).toBeLessThan(2);
  });

  it('长样本裁到约 10 秒，切在停顿处且不淡化最后一个字', () => {
    const rate = 16000;
    const r = prepareReference({ sampleRate: rate, channels: [speechLike(9.0, rate, 30)] });
    expect(r.trimmed).toBe(true);
    expect(r.durationSec).toBeGreaterThanOrEqual(9.0 - 0.05);
    expect(r.durationSec).toBeLessThanOrEqual(9.7);
    // 切点落在停顿里：尾采样≈0，且停顿前的语音保持满幅（没有多余淡出）
    expect(Math.abs(r.pcm16[r.pcm16.length - 1])).toBeLessThanOrEqual(1);
    const before = r.pcm16.slice(
      Math.round(8.7 * REFERENCE_SAMPLE_RATE),
      Math.round(8.95 * REFERENCE_SAMPLE_RATE),
    );
    expect(Math.max(...before.map(Math.abs)) / 32767).toBeCloseTo(0.5, 2);
  });

  it('一直在说话的样本裁在目标长度附近，尾部线性淡出到 0', () => {
    const rate = 24000;
    const r = prepareReference({ sampleRate: rate, channels: [sine(1000, 30, rate, 0.5)] });
    expect(r.trimmed).toBe(true);
    // 纯音的各帧能量相同 → 并列取最早 → 切在搜索窗口起点；真实信号不会出现这种并列
    expect(r.durationSec).toBeGreaterThanOrEqual(REFERENCE_TARGET_SEC - 1.5);
    expect(r.durationSec).toBeLessThanOrEqual(REFERENCE_TARGET_SEC);
    expect(r.pcm16[r.pcm16.length - 1]).toBe(0);

    // 从末尾往前每 10 ms（整 10 个周期）一段的 RMS：淡出区间内单调上升，淡出前恢复满幅
    const block = Math.round(0.01 * REFERENCE_SAMPLE_RATE);
    const rmsAt = (blocksFromEnd: number): number => {
      let energy = 0;
      const end = r.pcm16.length - (blocksFromEnd - 1) * block;
      for (let i = end - block; i < end; i++) energy += r.pcm16[i] ** 2;
      return Math.sqrt(energy / block) / 32767;
    };
    const rms = Array.from({ length: 15 }, (_, i) => rmsAt(i + 1));
    for (let i = 1; i < rms.length; i++) expect(rms[i]).toBeGreaterThan(rms[i - 1] * 0.9);
    expect(rms[0]).toBeLessThan(0.03);
    expect(rmsAt(16)).toBeCloseTo(0.5 / Math.SQRT2, 2);
  });

  it('多声道取平均', () => {
    const rate = 24000;
    const s = sine(440, 1, rate, 0.5);
    const both = prepareReference({ sampleRate: rate, channels: [s, Float32Array.from(s)] });
    expect(Math.max(...Array.from(both.pcm16))).toBeGreaterThan(16000);
    const cancel = prepareReference({
      sampleRate: rate,
      channels: [s, Float32Array.from(s, (v) => -v)],
    });
    expect(Math.max(...Array.from(cancel.pcm16.map(Math.abs)))).toBe(0);
  });

  it('不改写入参；采样率非法时得到空结果', () => {
    const rate = 24000;
    const source = speechLike(9.0, rate, 30);
    const snapshot = Float32Array.from(source);
    prepareReference({ sampleRate: rate, channels: [source] });
    expect(Array.from(source)).toEqual(Array.from(snapshot));

    const bad = prepareReference({ sampleRate: NaN, channels: [sine(440, 1, rate)] });
    expect(bad.durationSec).toBe(0);
    expect(bad.pcm16.length).toBe(0);
    expect(bad.durationSec).toBeLessThan(REFERENCE_MIN_SEC);
  });
});

describe('mimo-reference / WAV 编码', () => {
  it('floatToInt16：缩放、取整、削波', () => {
    // 负半值的取整跟随 Math.round（向 +∞）：-0.5 × 32767 = -16383.5 → -16383
    expect(Array.from(floatToInt16(new Float32Array([0, 1, -1, 0.5, -0.5, 1.5, -1.5])))).toEqual([
      0, 32767, -32767, 16384, -16383, 32767, -32767,
    ]);
  });

  it('44 字节规范头：PCM / 单声道 / 24 kHz / 16 bit，长度字段正确', () => {
    const pcm = new Int16Array([0, 1, -1, 32767, -32768]);
    const wav = encodeWavPcm16(pcm, REFERENCE_SAMPLE_RATE);
    expect(wav.byteLength).toBe(44 + 10);
    const view = new DataView(wav);
    const str = (o: number, n: number) => String.fromCharCode(...new Uint8Array(wav, o, n));
    expect(str(0, 4)).toBe('RIFF');
    expect(view.getUint32(4, true)).toBe(36 + 10);
    expect(str(8, 4)).toBe('WAVE');
    expect(str(12, 4)).toBe('fmt ');
    expect(view.getUint32(16, true)).toBe(16);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(REFERENCE_SAMPLE_RATE);
    expect(view.getUint32(28, true)).toBe(REFERENCE_SAMPLE_RATE * 2);
    expect(view.getUint16(32, true)).toBe(2);
    expect(view.getUint16(34, true)).toBe(16);
    expect(str(36, 4)).toBe('data');
    expect(view.getUint32(40, true)).toBe(10);
    expect(Array.from(new Int16Array(wav, 44))).toEqual(Array.from(pcm));
  });
});

describe('mimo-reference / DataURL', () => {
  it('bytesToBase64 分块结果与 Node 一致（跨多个 32K 块）', () => {
    const bytes = randomBytes(100_001);
    expect(bytesToBase64(bytes)).toBe(bytes.toString('base64'));
    expect(bytesToBase64(new Uint8Array(0))).toBe('');
  });

  it('referenceDataUrl 带 audio/wav 前缀，可原样解回', () => {
    const wav = encodeWavPcm16(new Int16Array(24000), REFERENCE_SAMPLE_RATE);
    const url = referenceDataUrl(wav);
    expect(url.startsWith('data:audio/wav;base64,')).toBe(true);
    const back = Buffer.from(url.slice('data:audio/wav;base64,'.length), 'base64');
    expect(back.equals(Buffer.from(wav))).toBe(true);
  });
});
