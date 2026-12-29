import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { extractAudioFromFileToFile } from '../../src/extract-audio';
import { getMediaInfoFromFile } from '../../src/get-media-info';
import { openFileAsMediaInput } from '../../src/input-streams';
import { sampleFile } from '../test-utils';

const GB = 1024 ** 3;

/**
 * Creates a copy of a MOV file (ftyp, wide, mdat, moov) with its mdat box enlarged to the specified size.
 * The added part is a hole, so that the file takes little space on the disk.
 * When the size doesn't fit in 32 bits, the 8 bytes of the wide box are used for the 64-bit size, as they are meant to be.
 * Positions of the media samples are not changed.
 * @param source Path of the source file
 * @param target Path of the file to be created
 * @param mdatSize Size of the new mdat box, counted from the position of the original one
 */
function enlargeMdat(source: string, target: string, mdatSize: number): void {
  const data = fs.readFileSync(source);
  const wideStart = data.readUInt32BE(0);
  const mdatStart = wideStart + 8;
  expect(data.toString('latin1', wideStart + 4, mdatStart)).toBe('wide');
  expect(data.toString('latin1', mdatStart + 4, mdatStart + 8)).toBe('mdat');
  const moov = data.subarray(mdatStart + data.readUInt32BE(mdatStart));

  const head = Buffer.from(data.subarray(0, data.length - moov.length));
  if (mdatSize > 0xffffffff) {
    head.writeUInt32BE(1, wideStart);
    head.write('mdat', wideStart + 4, 'latin1');
    head.writeBigUInt64BE(BigInt(mdatSize + 8), wideStart + 8);
  } else {
    head.writeUInt32BE(mdatSize, mdatStart);
  }

  const fd = fs.openSync(target, 'w');
  fs.writeSync(fd, head, 0, head.length, 0);
  fs.writeSync(fd, moov, 0, moov.length, mdatStart + mdatSize);
  fs.closeSync(fd);
}

describe('MOV files with a huge mdat before moov', () => {
  const source = sampleFile('engine-start.h264.aac.mov');
  let dir: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-utils-huge-'));
  });
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  for (const [name, mdatSize] of [
    ['just under 2 GB', 2 * GB - 1],
    ['2 GB', 2 * GB],
    ['3 GB', 3 * GB],
    ['5 GB', 5 * GB],
    ['6 GB', 6 * GB],
  ] as const) {
    it(`should be supported when mdat is ${name}`, async () => {
      const file = path.join(dir, `${mdatSize}.mov`);
      enlargeMdat(source, file, mdatSize);

      const { bytesRead: _expectedBytesRead, ...expected } = await getMediaInfoFromFile(source, { useParser: 'media-utils' });
      const { bytesRead, ...actual } = await getMediaInfoFromFile(file, { useParser: 'media-utils' });
      expect(actual).toEqual(expected);
      expect(bytesRead).toBeLessThan(2 * 1024 * 1024);

      await extractAudioFromFileToFile(source, path.join(dir, 'expected.aac'));
      await extractAudioFromFileToFile(file, path.join(dir, 'actual.aac'));
      const extracted = fs.readFileSync(path.join(dir, 'actual.aac'));
      expect(extracted.length).toBeGreaterThan(0);
      expect(extracted.equals(fs.readFileSync(path.join(dir, 'expected.aac')))).toBe(true);
      fs.rmSync(file);
    }, 60000);
  }
});

describe('openFileAsMediaInput', () => {
  const file = sampleFile('engine-start.h264.aac.mov');

  it('should read the same content as the file, from any position', async () => {
    const content = fs.readFileSync(file);
    const input = await openFileAsMediaInput(file);
    expect(input.size).toBe(content.length);
    for (const [start, end] of [[0], [100000], [-1000], [10, 70000], [500, 100], [content.length]] as [number, number?][]) {
      const slice = input.slice(start, end);
      const expected = content.subarray(start, Math.max(end ?? content.length, start, 0));
      const chunks: Uint8Array[] = await Array.fromAsync(slice.stream() as any);
      expect(slice.size).toBe(expected.length);
      expect(Buffer.concat(chunks).equals(expected)).toBe(true);
    }
  });

  it('should fail when the file does not exist', async () => {
    await expect(openFileAsMediaInput(`${file}.missing`)).rejects.toHaveProperty('code', 'ENOENT');
  });

  (process.platform === 'linux' ? it : it.skip)('should close the file when the stream is cancelled at any time', async () => {
    const countOpen = () =>
      fs.readdirSync('/proc/self/fd').filter((fd) => {
        try {
          return fs.readlinkSync(`/proc/self/fd/${fd}`) === fs.realpathSync(file);
        } catch {
          return false;
        }
      }).length;
    const input = await openFileAsMediaInput(file);

    const afterRead = input.stream().getReader();
    await afterRead.read();
    expect(countOpen()).toBe(1);
    await afterRead.cancel();

    const duringOpen = input.stream().getReader();
    const pending = duringOpen.read();
    await duringOpen.cancel();
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(countOpen()).toBe(0);
  });
});
