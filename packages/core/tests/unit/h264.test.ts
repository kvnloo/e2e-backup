import { describe, expect, it } from 'vitest';
import { createAnnexBParser, type EngineVideoChunk } from '../../src/engine/index.ts';

const SPS_322X242 = hex('6742c00cda05421e22230110000003001000000301e8f142aa');
const SPS_640X360 = hex('6742c016da0280bfe5c0440000030004000003007a3c58ba80');
const PPS = hex('68ce0fc8');
const IDR_FIRST = Uint8Array.of(0x65, 0x88, 0x84, 0x21);
const IDR_NEXT = Uint8Array.of(0x65, 0x04, 0x22, 0x10);
const SLICE_FIRST = Uint8Array.of(0x41, 0x9a, 0x21, 0x6c);
const SLICE_NEXT = Uint8Array.of(0x41, 0x02, 0x11, 0x08);
const AUD = Uint8Array.of(0x09, 0xf0);
const SEI = Uint8Array.of(0x06, 0x05, 0x01, 0x80);

function hex(text: string): Uint8Array {
  return Uint8Array.from(text.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
}

function annexB(nals: readonly Uint8Array[], long = true): Uint8Array {
  const parts = nals.flatMap((nal, index) => [long || index % 2 === 0 ? Uint8Array.of(0, 0, 0, 1) : Uint8Array.of(0, 0, 1), nal]);
  const out = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

function avcc(nals: readonly Uint8Array[]): Uint8Array {
  return Uint8Array.from(nals.flatMap((nal) => [0, 0, nal.byteLength >> 8, nal.byteLength & 0xff, ...nal]));
}

function parse(pushes: readonly (readonly [Uint8Array, number])[], scale?: number): EngineVideoChunk[] {
  const chunks: EngineVideoChunk[] = [];
  const parser = createAnnexBParser({ onChunk: (chunk) => chunks.push(chunk), ...(scale === undefined ? {} : { scale }) });
  for (const [bytes, timestamp] of pushes) parser.push(bytes, timestamp);
  parser.flush();
  return chunks;
}

describe('createAnnexBParser', () => {
  it('turns an Annex-B stream split anywhere into AVCC access units with a WebCodecs config on the keyframe', () => {
    const stream = annexB([AUD, SPS_322X242, PPS, SEI, IDR_FIRST, IDR_NEXT, AUD, SLICE_FIRST, SLICE_NEXT, SLICE_FIRST], false);
    const whole = parse([[stream, 10]], 2);
    expect(whole).toEqual([
      {
        type: 'key',
        data: avcc([SEI, IDR_FIRST, IDR_NEXT]),
        timestamp: 10,
        config: {
          codec: 'avc1.42C00C',
          description: Uint8Array.of(1, 0x42, 0xc0, 0x0c, 0xff, 0xe1, 0, SPS_322X242.byteLength, ...SPS_322X242, 1, 0, PPS.byteLength, ...PPS),
          width: 322,
          height: 242,
          scale: 2,
        },
      },
      { type: 'delta', data: avcc([SLICE_FIRST, SLICE_NEXT]), timestamp: 10 },
      { type: 'delta', data: avcc([SLICE_FIRST]), timestamp: 10 },
    ]);

    for (const size of [1, 2, 3, 5, 7]) {
      const pushes: [Uint8Array, number][] = [];
      for (let at = 0; at < stream.byteLength; at += size) pushes.push([stream.subarray(at, at + size), 10]);
      expect(parse(pushes, 2)).toEqual(whole);
    }
  });

  it('stamps each access unit with the push it started in and drops deltas before the first configured keyframe', () => {
    const chunks = parse([
      [annexB([SLICE_FIRST, IDR_FIRST]), 1],
      [annexB([SPS_640X360, PPS, IDR_FIRST]), 2],
      [annexB([SLICE_FIRST]), 3],
      [annexB([SLICE_FIRST]), 4],
    ]);
    expect(chunks.map(({ type, timestamp, config }) => ({ type, timestamp, config: config?.codec }))).toEqual([
      { type: 'key', timestamp: 2, config: 'avc1.42C016' },
      { type: 'delta', timestamp: 3, config: undefined },
      { type: 'delta', timestamp: 4, config: undefined },
    ]);
    expect(chunks[0]?.config).toMatchObject({ width: 640, height: 360, scale: 1 });
  });

  it('sends the config again only on the keyframe where the SPS or size changes', () => {
    const chunks = parse([
      [annexB([SPS_322X242, PPS, IDR_FIRST, SLICE_FIRST]), 1],
      [annexB([SPS_322X242, PPS, IDR_FIRST, SLICE_FIRST]), 2],
      [annexB([SPS_640X360, PPS, IDR_FIRST]), 3],
    ]);
    expect(chunks.map(({ type, config }) => [type, config === undefined ? undefined : `${String(config.width)}x${String(config.height)}`])).toEqual([
      ['key', '322x242'],
      ['delta', undefined],
      ['key', undefined],
      ['delta', undefined],
      ['key', '640x360'],
    ]);
  });
});
