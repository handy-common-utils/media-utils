import { describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import { Readable } from 'node:stream';

import { findTimecodeInRiffInfo, formatTimecode, parseTimecodeText } from '../../src/codecs/timecode';
import { getMediaInfo, getMediaInfoFromFile } from '../../src/get-media-info';
import { sampleFile } from '../test-utils';

// The files were created by test/create-timecode-media-files.sh, and the timecodes are what ffprobe reports for them
const TIMECODES: Record<string, string> = {
  'track-25.mov': '10:00:00:00',
  'track-23.976.mov': '00:59:50:12',
  'track-29.97df-moov-first.mov': '01:01:00;02',
  'track-50.mov': '09:59:59:49',
  'track-59.94df.mov': '10:10:00;05',
  'track-29.97ndf.mp4': '01:00:00:00',
  'key.mov': '03:00:00:00',
  'key.mp4': '03:30:00:00',
  'material-25.mxf': '10:00:00:00',
  'material-29.97df.mxf': '00:59:59;28',
  // The tape starts at 04:00:00:00, and the video starts 250 frames later
  'tape.mxf': '04:00:10:00',
  'tag-file.mkv': '05:00:00:00',
  // The file has the tag of tag-file.mkv too
  'tag-stream.mkv': '06:00:00:00',
  'tag-at-end.mkv': '06:00:00:00',
  'info.avi': '07:00:00:00',
  'info.wav': '08:00:00;00',
};

const parser = { useParser: 'media-utils' } as const;

describe('timecode', () => {
  for (const [name, timecode] of Object.entries(TIMECODES)) {
    const path = sampleFile(`timecode_${name}`);

    it(`should be found in ${name}`, async () => {
      await expect(getMediaInfoFromFile(path, parser)).resolves.toHaveProperty('timecode', timecode);
      await expect(getMediaInfo(await fs.openAsBlob(path), parser)).resolves.toHaveProperty('timecode', timecode);
    });

    if (name !== 'tag-at-end.mkv') {
      it(`should be found in ${name} as a stream`, async () => {
        const stream = Readable.toWeb(fs.createReadStream(path)) as unknown as ReadableStream<Uint8Array>;
        await expect(getMediaInfo(stream, parser)).resolves.toHaveProperty('timecode', timecode);
      });
    }
  }

  it('should be absent when the file has none', async () => {
    for (const name of [
      'engine-start.h264.aac.mp4',
      'engine-start.h264.aac-mono.mkv',
      'engine-start.h264.pcms16le.avi',
      'engine-start.pcms16le.wav',
    ]) {
      await expect(getMediaInfoFromFile(sampleFile(name), parser)).resolves.not.toHaveProperty('timecode');
    }
  });

  it('should not make parsing fail when it can not be read', async () => {
    const bytes = fs.readFileSync(sampleFile('timecode_track-29.97df-moov-first.mov'));
    // Only the beginning of the file, which has all the metadata but not the media data with the timecode
    const beginning = bytes.subarray(0, bytes.indexOf('mdat') + 4);
    for (const input of [new Blob([beginning]), new Blob([beginning]).stream()]) {
      const info = await getMediaInfo(input, parser);
      expect(info.videoStreams).toHaveLength(1);
      expect(info).not.toHaveProperty('timecode');
    }
  });
});

describe('formatTimecode', () => {
  it('should skip frame numbers in drop-frame timecode, except every tenth minute', () => {
    expect(formatTimecode(1799, 30, true)).toBe('00:00:59;29');
    expect(formatTimecode(1800, 30, true)).toBe('00:01:00;02');
    expect(formatTimecode(17981, 30, true)).toBe('00:09:59;29');
    expect(formatTimecode(17982, 30, true)).toBe('00:10:00;00');
    expect(formatTimecode(3599, 60, true)).toBe('00:00:59;59');
    expect(formatTimecode(3600, 60, true)).toBe('00:01:00;04');
  });

  it('should give every frame of a day its own drop-frame timecode', () => {
    let previous = '';
    for (let frame = 0; frame < 24 * 6 * 17982; frame++) {
      const timecode = formatTimecode(frame, 30, true)!;
      if (timecode <= previous) throw new Error(`${timecode} is after ${previous}`);
      previous = timecode;
    }
    expect(previous).toBe('23:59:59;29');
  });

  it('should start again after 24 hours', () => {
    expect(formatTimecode(25 * 86400, 25, false)).toBe('00:00:00:00');
  });

  it('should reject what is not possible', () => {
    expect(formatTimecode(0, 25, true)).toBeUndefined();
    expect(formatTimecode(0, 0, false)).toBeUndefined();
    expect(formatTimecode(-1, 25, false)).toBeUndefined();
    expect(formatTimecode(NaN, 25, false)).toBeUndefined();
  });
});

describe('timecode in text', () => {
  it('should be trimmed, and ignored when it is something else', () => {
    expect(parseTimecodeText(' 10:00:00;00\0')).toBe('10:00:00;00');
    expect(parseTimecodeText('10:00:00')).toBeUndefined();
    expect(parseTimecodeText('unknown')).toBeUndefined();
    expect(parseTimecodeText(undefined)).toBeUndefined();
  });

  it('should not be read beyond the end of a RIFF list', () => {
    const list = new TextEncoder().encode('ISMP\v\0\0\u{0}10:00:00:00');
    expect(findTimecodeInRiffInfo(list, 0, list.length)).toBe('10:00:00:00');
    expect(findTimecodeInRiffInfo(list, 0, list.length - 4)).toBeUndefined();
  });
});
