import { EngineError } from './contract.ts';
import type { EngineVideoChunk, EngineVideoConfig } from './index.ts';

/** Options of `createAnnexBParser`. */
export interface AnnexBParserOptions {
  /** Receives each access unit in decode order, with `config` on the first keyframe and on each keyframe where it changes. */
  readonly onChunk: (chunk: EngineVideoChunk) => void;
  /** Encoded image pixels per logical unit, set on each `config`; 1 when undefined. */
  readonly scale?: number | undefined;
}

/** Turns an Annex-B H.264 byte stream into the AVCC chunks `startVideoStream` pushes. */
export interface AnnexBParser {
  /**
   * Takes the next bytes of the stream, split anywhere. An access unit is
   * stamped with the `timestamp` of the call its first NAL unit started in,
   * and pushed once the next one starts. Deltas before the first keyframe
   * with SPS and PPS are dropped. Throws an `ENGINE_FAILURE` on an SPS it
   * cannot read.
   */
  push(bytes: Uint8Array, timestamp: number): void;
  /** Ends the stream: pushes the access unit still open, if any. */
  flush(): void;
}

const NAL_SLICE = 1;
const NAL_IDR = 5;
const NAL_SEI = 6;
const NAL_SPS = 7;
const NAL_PPS = 8;
const NAL_AUD = 9;
const NAL_END_SEQUENCE = 10;
const NAL_END_STREAM = 11;

/** Creates a parser that splits an Annex-B H.264 stream (3- or 4-byte start codes) into AVCC access units for WebCodecs. */
export function createAnnexBParser({ onChunk, scale = 1 }: AnnexBParserOptions): AnnexBParser {
  let tail = new Uint8Array(0);
  let scanFrom = 0;
  let synced = false;
  let openStart = 0;
  let peeked = false;
  let units: Uint8Array[] = [];
  let unitStart: number | undefined;
  let hasSlice = false;
  let key = false;
  let sps: Uint8Array | undefined;
  let pps: Uint8Array | undefined;
  let config: EngineVideoConfig | undefined;
  let emitted: EngineVideoConfig | undefined;
  let keyed = false;

  const finishUnit = (): void => {
    const nals = units;
    const timestamp = unitStart;
    const isKey = key;
    const complete = hasSlice;
    units = [];
    unitStart = undefined;
    hasSlice = false;
    key = false;
    if (!complete || timestamp === undefined) return;
    if (isKey) {
      if (sps === undefined || pps === undefined) return;
      config ??= configOf(sps, pps, scale);
    } else if (!keyed) {
      return;
    }
    const data = avcc(nals);
    if (!isKey) {
      onChunk({ type: 'delta', data, timestamp });
      return;
    }
    keyed = true;
    const current = config;
    const changed = current !== undefined && (emitted === undefined || !sameVideoConfig(emitted, current));
    if (changed) emitted = current;
    onChunk(changed ? { type: 'key', data, timestamp, config: current } : { type: 'key', data, timestamp });
  };

  const startUnit = (timestamp: number): void => {
    unitStart ??= timestamp;
  };

  const opens = (header: number, next: number | undefined): boolean => {
    const type = header & 0x1f;
    if (type === NAL_SLICE || type === NAL_IDR) return next !== undefined && (next & 0x80) !== 0;
    return type === NAL_AUD || type === NAL_SEI || type === NAL_SPS || type === NAL_PPS || type === NAL_END_SEQUENCE || type === NAL_END_STREAM;
  };

  const take = (nal: Uint8Array, timestamp: number): void => {
    if (nal.byteLength === 0) return;
    if (hasSlice && opens(nal[0]!, nal[1])) finishUnit();
    const type = nal[0]! & 0x1f;
    switch (type) {
      case NAL_SLICE:
      case NAL_IDR:
        startUnit(timestamp);
        units.push(nal);
        hasSlice = true;
        if (type === NAL_IDR) key = true;
        return;
      case NAL_SPS:
        startUnit(timestamp);
        if (sps === undefined || !sameBytes(sps, nal)) config = undefined;
        sps = nal;
        return;
      case NAL_PPS:
        startUnit(timestamp);
        if (pps === undefined || !sameBytes(pps, nal)) config = undefined;
        pps = nal;
        return;
      case NAL_AUD:
        startUnit(timestamp);
        return;
      case NAL_SEI:
        startUnit(timestamp);
        units.push(nal);
        return;
      case NAL_END_SEQUENCE:
      case NAL_END_STREAM:
        finishUnit();
        return;
      default:
        return;
    }
  };

  const peek = (data: Uint8Array, nalStart: number): void => {
    if (peeked || data.byteLength - nalStart < 2) return;
    peeked = true;
    if (hasSlice && opens(data[nalStart]!, data[nalStart + 1])) finishUnit();
  };

  return {
    push(bytes, timestamp) {
      if (bytes.byteLength === 0) return;
      const data = new Uint8Array(tail.byteLength + bytes.byteLength);
      data.set(tail);
      data.set(bytes, tail.byteLength);
      let nalStart = synced ? 0 : -1;
      let i = scanFrom;
      while (i + 2 < data.byteLength) {
        if (data[i + 2]! > 1) {
          i += 3;
          continue;
        }
        if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
          if (nalStart >= 0) take(data.slice(nalStart, trimZeros(data, nalStart, i)), openStart);
          synced = true;
          nalStart = i + 3;
          openStart = timestamp;
          peeked = false;
          peek(data, nalStart);
          i += 3;
          continue;
        }
        i += 1;
      }
      if (nalStart < 0) {
        tail = data.slice(Math.max(0, data.byteLength - 2));
        scanFrom = 0;
        return;
      }
      peek(data, nalStart);
      tail = data.slice(nalStart);
      scanFrom = Math.max(0, tail.byteLength - 2);
    },
    flush() {
      if (synced) take(tail.slice(0, trimZeros(tail, 0, tail.byteLength)), openStart);
      tail = new Uint8Array(0);
      scanFrom = 0;
      synced = false;
      finishUnit();
    },
  };
}

function trimZeros(data: Uint8Array, start: number, end: number): number {
  let last = end;
  while (last > start && data[last - 1] === 0) last -= 1;
  return last;
}

function avcc(nals: readonly Uint8Array[]): Uint8Array {
  let size = 0;
  for (const nal of nals) size += 4 + nal.byteLength;
  const data = new Uint8Array(size);
  const view = new DataView(data.buffer);
  let at = 0;
  for (const nal of nals) {
    view.setUint32(at, nal.byteLength);
    data.set(nal, at + 4);
    at += 4 + nal.byteLength;
  }
  return data;
}

function configOf(sps: Uint8Array, pps: Uint8Array, scale: number): EngineVideoConfig {
  if (sps.byteLength < 4) throw new EngineError('ENGINE_FAILURE', 'the H.264 stream has an SPS shorter than 4 bytes', { retryable: false });
  const { width, height } = spsSize(sps);
  const hex = (byte: number): string => byte.toString(16).padStart(2, '0').toUpperCase();
  const description = new Uint8Array(11 + sps.byteLength + pps.byteLength);
  description.set([1, sps[1]!, sps[2]!, sps[3]!, 0xff, 0xe1, sps.byteLength >> 8, sps.byteLength & 0xff]);
  description.set(sps, 8);
  description.set([1, pps.byteLength >> 8, pps.byteLength & 0xff], 8 + sps.byteLength);
  description.set(pps, 11 + sps.byteLength);
  return { codec: `avc1.${hex(sps[1]!)}${hex(sps[2]!)}${hex(sps[3]!)}`, description, width, height, scale };
}

export function sameVideoConfig(one: EngineVideoConfig, other: EngineVideoConfig): boolean {
  return one.codec === other.codec && one.width === other.width && one.height === other.height && (one.scale ?? 1) === (other.scale ?? 1) && sameBytes(one.description, other.description);
}

function sameBytes(one: Uint8Array, other: Uint8Array): boolean {
  if (one.byteLength !== other.byteLength) return false;
  for (let i = 0; i < one.byteLength; i++) if (one[i] !== other[i]) return false;
  return true;
}

const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

function spsSize(sps: Uint8Array): { readonly width: number; readonly height: number } {
  try {
    const bits = new BitReader(unescape(sps.subarray(1)));
    const profile = bits.bits(8);
    bits.bits(16);
    bits.ue();
    let chromaFormat = 1;
    let separatePlanes = false;
    if (HIGH_PROFILES.has(profile)) {
      chromaFormat = bits.ue();
      if (chromaFormat === 3) separatePlanes = bits.bits(1) === 1;
      bits.ue();
      bits.ue();
      bits.bits(1);
      if (bits.bits(1) === 1) {
        for (let list = 0; list < (chromaFormat === 3 ? 12 : 8); list++) if (bits.bits(1) === 1) skipScalingList(bits, list < 6 ? 16 : 64);
      }
    }
    bits.ue();
    const pocType = bits.ue();
    if (pocType === 0) {
      bits.ue();
    } else if (pocType === 1) {
      bits.bits(1);
      bits.se();
      bits.se();
      const cycle = bits.ue();
      for (let n = 0; n < cycle; n++) bits.se();
    }
    bits.ue();
    bits.bits(1);
    const widthMbs = bits.ue() + 1;
    const heightUnits = bits.ue() + 1;
    const frameMbsOnly = bits.bits(1);
    if (frameMbsOnly === 0) bits.bits(1);
    bits.bits(1);
    let [left, right, top, bottom] = [0, 0, 0, 0];
    if (bits.bits(1) === 1) [left, right, top, bottom] = [bits.ue(), bits.ue(), bits.ue(), bits.ue()];
    const chroma = separatePlanes ? 0 : chromaFormat;
    const cropX = chroma === 1 || chroma === 2 ? 2 : 1;
    const cropY = (chroma === 1 ? 2 : 1) * (2 - frameMbsOnly);
    const width = widthMbs * 16 - cropX * (left + right);
    const height = (2 - frameMbsOnly) * heightUnits * 16 - cropY * (top + bottom);
    if (width > 0 && height > 0) return { width, height };
  } catch {
    throw new EngineError('ENGINE_FAILURE', 'the H.264 stream has an SPS whose picture size cannot be read', { retryable: false });
  }
  throw new EngineError('ENGINE_FAILURE', 'the H.264 stream has an SPS with an empty picture size', { retryable: false });
}

function skipScalingList(bits: BitReader, size: number): void {
  let last = 8;
  let next = 8;
  for (let j = 0; j < size; j++) {
    if (next !== 0) next = (last + bits.se() + 256) % 256;
    last = next === 0 ? last : next;
  }
}

function unescape(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.byteLength);
  let size = 0;
  let zeros = 0;
  for (const byte of data) {
    if (zeros >= 2 && byte === 3) {
      zeros = 0;
      continue;
    }
    out[size++] = byte;
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  return out.subarray(0, size);
}

class BitReader {
  private at = 0;

  constructor(private readonly data: Uint8Array) {}

  bits(count: number): number {
    let value = 0;
    for (let n = 0; n < count; n++) {
      const byte = this.data[this.at >> 3];
      if (byte === undefined) throw new RangeError('read past the SPS');
      value = value * 2 + ((byte >> (7 - (this.at & 7))) & 1);
      this.at += 1;
    }
    return value;
  }

  ue(): number {
    let zeros = 0;
    while (this.bits(1) === 0) {
      zeros += 1;
      if (zeros > 31) throw new RangeError('exp-Golomb code too long');
    }
    return 2 ** zeros - 1 + this.bits(zeros);
  }

  se(): number {
    const code = this.ue();
    return code % 2 === 1 ? (code + 1) / 2 : -code / 2;
  }
}
