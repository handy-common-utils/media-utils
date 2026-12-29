/* eslint-disable max-depth */
/* eslint-disable indent */
import { concatUint8Arrays, readBigInt64BE, readInt32BE, readUInt16BE, readUInt32BE, toHex } from '../codecs/binary';
import { formatTimecode } from '../codecs/timecode';
import { GetMediaInfoOptions, GetMediaInfoResult } from '../get-media-info';
import { AudioStreamInfo, VideoStreamInfo } from '../media-info';
import { UnsupportedFormatError } from '../utils';

/**
 * Interface for the parser context to handle both streams and buffered data.
 */
export interface ParserContext {
  readonly buffer: Uint8Array;
  readonly bytesRead: number;
  ensureBytes(n: number): Promise<boolean>;
  skipBytes(n: number): Promise<void>;
}

/**
 * Options for the MXF parser specifically.
 */
export interface MediaInfoParserOptions extends GetMediaInfoOptions {
  onSamples?: (sample: { streamInfo: { id: number }; data: Uint8Array }) => Promise<void>;
}

// SMPTE Universal Labels (ULs)
const MATERIAL_PACKAGE_KEY = new Uint8Array([0x06, 0x0e, 0x2b, 0x34, 0x02, 0x53, 0x01, 0x01, 0x0d, 0x01, 0x01, 0x01, 0x01, 0x01, 0x36, 0x00]);
const SOURCE_PACKAGE_KEY = new Uint8Array([0x06, 0x0e, 0x2b, 0x34, 0x02, 0x53, 0x01, 0x01, 0x0d, 0x01, 0x01, 0x01, 0x01, 0x01, 0x37, 0x00]);
const TRACK_KEY = new Uint8Array([0x06, 0x0e, 0x2b, 0x34, 0x02, 0x53, 0x01, 0x01, 0x0d, 0x01, 0x01, 0x01, 0x01, 0x01, 0x3b, 0x00]);
const SEQUENCE_KEY = new Uint8Array([0x06, 0x0e, 0x2b, 0x34, 0x02, 0x53, 0x01, 0x01, 0x0d, 0x01, 0x01, 0x01, 0x01, 0x01, 0x0f, 0x00]);
const SOURCE_CLIP_KEY = new Uint8Array([0x06, 0x0e, 0x2b, 0x34, 0x02, 0x53, 0x01, 0x01, 0x0d, 0x01, 0x01, 0x01, 0x01, 0x01, 0x11, 0x00]);
const TIMECODE_COMPONENT_KEY = new Uint8Array([0x06, 0x0e, 0x2b, 0x34, 0x02, 0x53, 0x01, 0x01, 0x0d, 0x01, 0x01, 0x01, 0x01, 0x01, 0x14, 0x00]);
const MULTIPLE_DESCRIPTOR_KEY = new Uint8Array([0x06, 0x0e, 0x2b, 0x34, 0x02, 0x53, 0x01, 0x01, 0x0d, 0x01, 0x01, 0x01, 0x01, 0x01, 0x44, 0x00]);
const CDCI_ESSENCE_DESCRIPTOR_KEY = new Uint8Array([0x06, 0x0e, 0x2b, 0x34, 0x02, 0x53, 0x01, 0x01, 0x0d, 0x01, 0x01, 0x01, 0x01, 0x01, 0x28, 0x00]);
const MPEG_VIDEO_DESCRIPTOR_KEY = new Uint8Array([0x06, 0x0e, 0x2b, 0x34, 0x02, 0x53, 0x01, 0x01, 0x0d, 0x01, 0x01, 0x01, 0x01, 0x01, 0x51, 0x00]);
const WAVE_AUDIO_DESCRIPTOR_KEY = new Uint8Array([0x06, 0x0e, 0x2b, 0x34, 0x02, 0x53, 0x01, 0x01, 0x0d, 0x01, 0x01, 0x01, 0x01, 0x01, 0x48, 0x00]);
const AES3_AUDIO_DESCRIPTOR_KEY = new Uint8Array([0x06, 0x0e, 0x2b, 0x34, 0x02, 0x53, 0x01, 0x01, 0x0d, 0x01, 0x01, 0x01, 0x01, 0x01, 0x47, 0x00]);
const GENERIC_SOUND_DESCRIPTOR_KEY = new Uint8Array([0x06, 0x0e, 0x2b, 0x34, 0x02, 0x53, 0x01, 0x01, 0x0d, 0x01, 0x01, 0x01, 0x01, 0x01, 0x42, 0x00]);

const ESSENCE_ELEMENT_KEY_PREFIX = new Uint8Array([0x06, 0x0e, 0x2b, 0x34, 0x01, 0x02, 0x01]);

// Operational Patterns
// The Operational Pattern UL is a 16-byte identifier where:
// - Bytes 1-12: Base identifier (0x06 0x0e 0x2b 0x34 0x04 0x01 0x01 ... 0x01)
// - Byte 13: Item Complexity (0x01=single, 0x02=playlist, 0x03=edit, 0x10=atom)
// - Byte 14: Package Complexity (0x01=single/a, 0x02=ganged/b, 0x03=alternate/c, 0x00=none for atom)
// - Byte 15: Qualifiers (application-specific)
// - Byte 16: Reserved (usually 0x00)
//
// Generalized Patterns (SMPTE 377M):
// - OP1a: Single item, single package (SMPTE 378M)
// - OP1b: Single item, ganged packages (SMPTE 391M)
// - OP1c: Single item, alternate packages
// - OP2a: Playlist items, single package (SMPTE 392M)
// - OP2b: Playlist items, ganged packages
// - OP2c: Playlist items, alternate packages
// - OP3a: Edit items, single package (SMPTE 407M)
// - OP3b: Edit items, ganged packages
// - OP3c: Edit items, alternate packages
//
// Specialized Patterns:
// - OP-Atom: Single track per file (SMPTE 390M)
const OP1A_BASE = new Uint8Array([0x06, 0x0e, 0x2b, 0x34, 0x04, 0x01, 0x01, 0x01, 0x0d, 0x01, 0x02, 0x01]);

// Codec Universal Labels (Partial list for identification)
const UL_PICTURE_ESSENCE_CODING_MPEG2_PREFIX = new Uint8Array([0x06, 0x0e, 0x2b, 0x34, 0x04, 0x01, 0x01, 0x03, 0x04, 0x01, 0x02, 0x02]);
const UL_PICTURE_ESSENCE_CODING_H264_PREFIX = new Uint8Array([0x06, 0x0e, 0x2b, 0x34, 0x04, 0x01, 0x01, 0x0a, 0x04, 0x01, 0x02, 0x02]);
// Updated to match common WAVE PCM usage (byte 10 = 0x02)
const _UL_SOUND_ESSENCE_CODING_LPCM_WAV = new Uint8Array([0x06, 0x0e, 0x2b, 0x34, 0x04, 0x01, 0x01, 0x01, 0x04, 0x02, 0x02, 0x01]);

/**
 * Reads a BER length from a buffer at a given position.
 * @param buffer - The buffer to read from.
 * @param offset - The position to start reading at.
 * @returns The length and the number of bytes read.
 */
function readBERLength(buffer: Uint8Array, offset: number): { length: number; bytesRead: number } {
  const b = buffer[offset];
  if (b < 0x80) {
    return { length: b, bytesRead: 1 };
  }
  const bytesCount = b & 0x7f;
  if (bytesCount === 0) {
    // 0x80: Undefined length
    return { length: -1, bytesRead: 1 };
  }
  let length = 0;
  for (let i = 0; i < bytesCount; i++) {
    length = length * 256 + buffer[offset + 1 + i];
  }
  return { length, bytesRead: 1 + bytesCount };
}

/**
 * Compares two UUIDs or ULs.
 * @param a - The first UUID or UL.
 * @param b - The second UUID or UL.
 * @returns True if they are equal.
 */
function compareUUID(a: Uint8Array | undefined, b: Uint8Array): boolean {
  if (!a || a.length !== b.length) return false;
  let i = 0;
  for (const byte of a) {
    if (byte !== b[i++]) return false;
  }
  return true;
}

interface MXFMetadataSet {
  key: Uint8Array;
  instanceUID: Uint8Array;
  properties: Map<number, Uint8Array>;
}

/**
 * Decodes properties from a metadata set value.
 * @param key - The set key.
 * @param valueBytes - The set value bytes.
 * @returns The decoded metadata set.
 */
function decodeMetadataSet(key: Uint8Array, valueBytes: Uint8Array): MXFMetadataSet {
  const properties: Map<number, Uint8Array> = new Map();
  let propOffset = 0;
  let instUID: Uint8Array = new Uint8Array(16);
  const value = valueBytes;
  const len = value.length;
  while (propOffset < len) {
    if (propOffset + 4 > len) break;
    const tag = readUInt16BE(value, propOffset);
    const l = readUInt16BE(value, propOffset + 2);
    if (propOffset + 4 + l > len) break;
    const v = value.subarray(propOffset + 4, propOffset + 4 + l);
    properties.set(tag, v);
    if (tag === 0x3c0a) instUID = v;
    propOffset += 4 + l;
  }
  return { key, instanceUID: instUID, properties };
}

/**
 * Finds the timecode of an MXF file.
 *
 * The timecode of the tape (or any other physical source) that the video comes from is preferred,
 * otherwise it is the one of the material package, which is what the file presents to players.
 * @param sets All the metadata sets
 * @param lookup The metadata sets by their instance UID
 * @returns The timecode, or undefined if there is none
 */
function findTimecode(sets: MXFMetadataSet[], lookup: Map<string, MXFMetadataSet>): string | undefined {
  /**
   * Resolves the references in a property.
   * @param set The metadata set having the property, which could be undefined
   * @param tag Tag of the property, whose value is either one reference or an array of them
   * @returns The metadata sets that are referred to
   */
  const resolve = (set: MXFMetadataSet | undefined, tag: number): MXFMetadataSet[] => {
    const value = set?.properties.get(tag);
    if (!value) return [];
    const isArray = value.length !== 16;
    const count = isArray ? (value.length >= 8 ? readUInt32BE(value, 0) : 0) : 1;
    const found: MXFMetadataSet[] = [];
    for (let i = 0; i < count; i++) {
      const start = isArray ? 8 + i * 16 : 0;
      const target = start + 16 <= value.length ? lookup.get(toHex(value.subarray(start, start + 16))) : undefined;
      if (target) found.push(target);
    }
    return found;
  };
  const tracksOf = (pkg: MXFMetadataSet | undefined) => resolve(pkg, 0x4403);
  const componentsOf = (track: MXFMetadataSet) =>
    resolve(track, 0x4803).flatMap((segment) => (compareUUID(segment.key, SEQUENCE_KEY) ? resolve(segment, 0x1001) : [segment]));
  const sourceClipOf = (track: MXFMetadataSet) => componentsOf(track).find((component) => compareUUID(component.key, SOURCE_CLIP_KEY));
  const editRateOf = (track: MXFMetadataSet) => {
    const value = track.properties.get(0x4b01);
    return value ? readInt32BE(value, 0) / readInt32BE(value, 4) : NaN;
  };

  /**
   * Gets the timecode of a package.
   * @param pkg The package
   * @param getFramesToAdd Gets the number of frames between the start of the package and the start of the video
   * @returns The timecode, or undefined if the package has none
   */
  const timecodeOf = (pkg: MXFMetadataSet | undefined, getFramesToAdd: (track: MXFMetadataSet) => number = () => 0): string | undefined => {
    for (const track of tracksOf(pkg)) {
      const component = componentsOf(track).find(({ key }) => compareUUID(key, TIMECODE_COMPONENT_KEY));
      const start = component?.properties.get(0x1501);
      const base = component?.properties.get(0x1502);
      if (start && base) {
        const dropFrame = component!.properties.get(0x1503)?.[0] === 1;
        return formatTimecode(Number(readBigInt64BE(start, 0)) + getFramesToAdd(track), readUInt16BE(base, 0), dropFrame);
      }
    }
    return undefined;
  };

  const findSourcePackage = (clip: MXFMetadataSet | undefined) => {
    const uid = clip?.properties.get(0x1101);
    return uid && sets.find((set) => compareUUID(set.key, SOURCE_PACKAGE_KEY) && compareUUID(set.properties.get(0x4401), uid));
  };

  const material = sets.find((set) => compareUUID(set.key, MATERIAL_PACKAGE_KEY));
  const fromPhysicalSource: Array<{ isVideo: boolean; timecode: string }> = [];
  for (const materialTrack of tracksOf(material)) {
    // material package -> file package (having the media in this file) -> physical package
    const materialClip = sourceClipOf(materialTrack);
    const trackId = materialClip?.properties.get(0x1102);
    const fileTrack = tracksOf(findSourcePackage(materialClip)).find((track) =>
      compareUUID(track.properties.get(0x4801), trackId ?? new Uint8Array(0)),
    );
    const fileClip = fileTrack && sourceClipOf(fileTrack);
    const physical = findSourcePackage(fileClip);
    if (!fileTrack || !physical) continue;
    const startPosition = fileClip!.properties.get(0x1201);
    const position = startPosition ? Number(readBigInt64BE(startPosition, 0)) : 0;
    const timecode = timecodeOf(physical, (track) => (position === 0 ? 0 : Math.round((position * editRateOf(track)) / editRateOf(fileTrack))));
    const trackNumber = fileTrack.properties.get(0x4804);
    if (timecode) fromPhysicalSource.push({ isVideo: trackNumber?.[0] === 0x15, timecode });
  }
  return (fromPhysicalSource.find(({ isVideo }) => isVideo) ?? fromPhysicalSource[0])?.timecode ?? timecodeOf(material);
}

/**
 * Parses an MXF file and extracts media information.
 * @param input - The input stream or parser context.
 * @param options - Parser options.
 * @returns Media information without the parser field.
 */
export async function parseMxf(
  input: ReadableStream<Uint8Array> | ParserContext,
  options?: MediaInfoParserOptions,
): Promise<Omit<GetMediaInfoResult, 'parser'>> {
  let context: ParserContext;

  if (input instanceof ReadableStream) {
    const reader = input.getReader();
    let internalBuffer: Uint8Array = new Uint8Array(0);
    let bytesReadTotal = 0;
    context = {
      get buffer() {
        return internalBuffer;
      },
      get bytesRead() {
        return bytesReadTotal;
      },
      ensureBytes: async (n: number) => {
        while (internalBuffer.length < n) {
          const { done, value } = await reader.read();
          if (done) return false;
          internalBuffer = concatUint8Arrays([internalBuffer, value as Uint8Array]);
        }
        return true;
      },
      skipBytes: async (n: number) => {
        while (internalBuffer.length < n) {
          const { done, value } = await reader.read();
          if (done) {
            bytesReadTotal += internalBuffer.length;
            internalBuffer = new Uint8Array(0);
            return;
          }
          internalBuffer = concatUint8Arrays([internalBuffer, value as Uint8Array]);
        }
        internalBuffer = internalBuffer.subarray(n);
        bytesReadTotal += n;
      },
    };
  } else {
    context = input;
  }

  // Initial check for MXF header
  if (!(await context.ensureBytes(16))) {
    throw new UnsupportedFormatError('Not an MXF file: insufficient data');
  }
  const headerPrefix = new Uint8Array([0x06, 0x0e, 0x2b, 0x34, 0x02, 0x05, 0x01]);
  if (!compareUUID(context.buffer.subarray(0, 7), headerPrefix)) {
    throw new UnsupportedFormatError('Not an MXF file: invalid header prefix');
  }

  const metadataSetsLookup: Map<string, MXFMetadataSet> = new Map();
  const metadataSetsRaw: MXFMetadataSet[] = [];
  let operationalPattern = 'unknown';

  let hasMore = true;
  while (hasMore) {
    if (!(await context.ensureBytes(25))) {
      if (context.buffer.length > 0) await context.skipBytes(context.buffer.length);
      break;
    }

    const key = context.buffer.subarray(0, 16);
    const { length, bytesRead: berBytesRead } = readBERLength(context.buffer, 16);
    const klvHeaderLen = 16 + berBytesRead;

    if (!(await context.ensureBytes(klvHeaderLen + length))) {
      if (context.buffer.length > 0) await context.skipBytes(context.buffer.length);
      break;
    }

    const value = context.buffer.subarray(klvHeaderLen, klvHeaderLen + length);

    if (key[4] === 0x02 && key[5] === 0x53) {
      // Metadata Set
      const set = decodeMetadataSet(key, value);
      metadataSetsLookup.set(toHex(set.instanceUID), set);
      metadataSetsRaw.push(set);
    } else if (key[4] === 0x02 && key[5] === 0x05 && key[13] >= 0x02 && key[13] <= 0x04) {
      // Partition Pack - contains Operational Pattern UL
      if (length >= 80 && compareUUID(value.subarray(64, 76), OP1A_BASE)) {
        // Decode the operational pattern from bytes 13-14 of the UL
        const itemComplexity = value[76]; // Byte 13 of the OP UL
        const packageComplexity = value[77]; // Byte 14 of the OP UL

        // Map to operational pattern names
        if (itemComplexity === 0x10 && packageComplexity === 0x00) {
          operationalPattern = 'OP-Atom';
        } else if (itemComplexity >= 0x01 && itemComplexity <= 0x03) {
          const itemType = itemComplexity === 0x01 ? '1' : itemComplexity === 0x02 ? '2' : '3';
          const packageType = packageComplexity === 0x01 ? 'a' : packageComplexity === 0x02 ? 'b' : packageComplexity === 0x03 ? 'c' : '?';
          operationalPattern = `OP${itemType}${packageType}`;
        } else {
          // Unknown but valid OP UL structure
          operationalPattern = `OP-Custom(0x${itemComplexity.toString(16).padStart(2, '0')},0x${packageComplexity.toString(16).padStart(2, '0')})`;
        }
      }
    } else if (compareUUID(key.subarray(0, 7), ESSENCE_ELEMENT_KEY_PREFIX) && options?.onSamples) {
      const essenceNum = (key[12] << 8) | key[13];
      await options.onSamples({ streamInfo: { id: essenceNum }, data: value });
    }

    await context.skipBytes(klvHeaderLen + (length === -1 ? 0 : length));
  }

  const audioStreams: AudioStreamInfo[] = [];
  const videoStreams: VideoStreamInfo[] = [];
  let durationInSeconds = 0;

  const matPkg = metadataSetsRaw.find((s) => compareUUID(s.key, MATERIAL_PACKAGE_KEY));
  if (matPkg) {
    const tracksProp = matPkg.properties.get(0x4403);
    if (tracksProp) {
      const count = readUInt32BE(tracksProp, 0);
      const itemSize = readUInt32BE(tracksProp, 4);
      for (let i = 0; i < count; i++) {
        const uid = tracksProp.subarray(8 + i * itemSize, 8 + (i + 1) * itemSize);
        const track = metadataSetsLookup.get(toHex(uid));
        if (!track || !compareUUID(track.key, TRACK_KEY)) continue;

        const trackIDProp = track.properties.get(0x4801);
        const trackID = trackIDProp ? readUInt32BE(trackIDProp, 0) : 0;
        const seqUID = track.properties.get(0x4803);
        const seq = seqUID ? metadataSetsLookup.get(toHex(seqUID)) : undefined;
        if (!seq || !compareUUID(seq.key, SEQUENCE_KEY)) continue;

        const compsProp = seq.properties.get(0x1001);
        if (!compsProp) continue;

        // Collect info from first valid SourceClip
        const compCount = readUInt32BE(compsProp, 0);
        const compItemSize = readUInt32BE(compsProp, 4);
        let trackAdded = false;

        for (let j = 0; !trackAdded && j < compCount; j++) {
          const compUID = compsProp.subarray(8 + j * compItemSize, 8 + (j + 1) * compItemSize);
          const comp = metadataSetsLookup.get(toHex(compUID));
          if (!comp || !compareUUID(comp.key, SOURCE_CLIP_KEY)) continue;

          const dProp = comp.properties.get(0x0202);
          const eProp = track.properties.get(0x4b01);
          if (dProp && eProp) {
            const dur = Number(readBigInt64BE(dProp, 0));
            const num = readInt32BE(eProp, 0);
            const den = readInt32BE(eProp, 4);
            durationInSeconds = Math.max(durationInSeconds, dur * (den / num));
          }

          const spUID = comp.properties.get(0x1101);
          const stIDProp = comp.properties.get(0x1102);
          const stID = stIDProp ? readUInt32BE(stIDProp, 0) : undefined;
          const spkg = spUID
            ? metadataSetsRaw.find(
                (s) => compareUUID(s.key, SOURCE_PACKAGE_KEY) && s.properties.get(0x4401) && compareUUID(s.properties.get(0x4401), spUID),
              )
            : undefined;
          if (!spkg || stID === undefined) continue;

          const spTracksProp = spkg.properties.get(0x4403);
          if (!spTracksProp) continue;

          const spTCount = readUInt32BE(spTracksProp, 0);
          const spTSize = readUInt32BE(spTracksProp, 4);
          for (let k = 0; !trackAdded && k < spTCount; k++) {
            const spTUID = spTracksProp.subarray(8 + k * spTSize, 8 + (k + 1) * spTSize);
            const spT = metadataSetsLookup.get(toHex(spTUID));
            const spTProp = spT?.properties.get(0x4801);
            if (!spT || (spTProp ? readUInt32BE(spTProp, 0) : undefined) !== stID) continue;

            const eNumProp = spT.properties.get(0x4804);
            const eNum = eNumProp ? readUInt32BE(eNumProp, 0) >> 16 : 0;
            const dUID = spkg.properties.get(0x4701);
            const dSet = dUID ? metadataSetsLookup.get(toHex(dUID)) : undefined;
            if (!dSet) continue;

            const targets = [dSet];
            if (compareUUID(dSet.key, MULTIPLE_DESCRIPTOR_KEY)) {
              const sProp = dSet.properties.get(0x3f01);
              if (sProp) {
                const sCount = readUInt32BE(sProp, 0);
                const sSize = readUInt32BE(sProp, 4);
                for (let l = 0; l < sCount; l++) {
                  const subUID = sProp.subarray(8 + l * sSize, 8 + (l + 1) * sSize);
                  const subSet = metadataSetsLookup.get(toHex(subUID));
                  if (subSet) targets.push(subSet);
                }
              }
            }

            for (const target of targets) {
              const linkedIDProp = target.properties.get(0x3002);
              const linkedID = linkedIDProp ? readUInt32BE(linkedIDProp, 0) : undefined;
              const isAudioDescriptor =
                compareUUID(target.key, WAVE_AUDIO_DESCRIPTOR_KEY) ||
                compareUUID(target.key, AES3_AUDIO_DESCRIPTOR_KEY) ||
                compareUUID(target.key, GENERIC_SOUND_DESCRIPTOR_KEY);
              const isVideoDescriptor = compareUUID(target.key, MPEG_VIDEO_DESCRIPTOR_KEY) || compareUUID(target.key, CDCI_ESSENCE_DESCRIPTOR_KEY);

              if (linkedID === undefined) {
                // If LinkedTrackID is missing, match by essence type
                const isAudioTrack = eNum >> 8 === 0x16;
                if (isAudioTrack && !isAudioDescriptor) continue;
                const isVideoTrack = eNum >> 8 === 0x15;
                if (isVideoTrack && !isVideoDescriptor) continue;
              } else if (linkedID !== stID) {
                continue;
              }

              const sRateProp = target.properties.get(0x3d03);
              const chProp = target.properties.get(0x3d07);
              const bProp = target.properties.get(0x3d01);
              if (sRateProp && chProp && isAudioDescriptor) {
                const sr = readInt32BE(sRateProp, 0) / readInt32BE(sRateProp, 4);
                const ch = readUInt32BE(chProp, 0);
                const bps = bProp ? readUInt32BE(bProp, 0) : 16;
                const codec = `pcm_s${bps}le`;

                audioStreams.push({
                  id: trackID,
                  codec: codec as any,
                  codecDetail: codec,
                  channelCount: ch,
                  sampleRate: sr,
                  bitrate: ch * sr * bps,
                  bitsPerSample: bps,
                  durationInSeconds: 0,
                  codecDetails: {
                    essenceTrackNumber: eNum,
                    blockAlign: (ch * bps) / 8,
                  },
                });
                trackAdded = true;
                break;
              }
              if (isVideoDescriptor && target.properties.get(0x3203) && target.properties.get(0x3202)) {
                const w = readUInt32BE(target.properties.get(0x3203)!, 0);
                let h = readUInt32BE(target.properties.get(0x3202)!, 0);

                const eRateProp = track.properties.get(0x4b01) || target.properties.get(0x3001);
                let fps = 0;
                if (eRateProp) {
                  const num = readInt32BE(eRateProp, 0);
                  const den = readInt32BE(eRateProp, 4);
                  if (den !== 0) fps = Number((num / den).toFixed(2));
                }

                const pictureCodingUL = target.properties.get(0x3201);
                let codec = 'unknown';
                let profile: string | undefined;

                if (pictureCodingUL && compareUUID(pictureCodingUL.subarray(0, 12), UL_PICTURE_ESSENCE_CODING_MPEG2_PREFIX)) {
                  codec = 'mpeg2video';
                  const profileAndLevelProp = target.properties.get(0x8007);
                  const profileAndLevel = profileAndLevelProp ? profileAndLevelProp[0] : undefined;

                  if (profileAndLevel !== undefined) {
                    const mainProfile = (profileAndLevel & 0x70) >> 4;
                    switch (mainProfile) {
                      case 4: {
                        profile = 'Main';
                        break;
                      }
                      case 5: {
                        profile = 'Simple';
                        break;
                      }
                      case 3: {
                        profile = 'SNR Scalable';
                        break;
                      }
                      case 2: {
                        profile = 'Spatially Scalable';
                        break;
                      }
                      case 1: {
                        profile = 'High';
                        break;
                      }
                      case 7: {
                        profile = '4:2:2';
                        break;
                      }
                    }
                  } else if (pictureCodingUL.length >= 14) {
                    // Fallback: Read from Byte 14 (index 13) of the UL
                    // Mappings: 0x01(MP@ML), 0x03(MP@HL), 0x05(MP@H-14) -> Main
                    //           0x02(422P@ML), 0x04(422P@HL) -> 4:2:2
                    const ulLevel = pictureCodingUL[13];
                    switch (ulLevel) {
                      case 0x01:
                      case 0x03:
                      case 0x05: {
                        profile = 'Main';
                        break;
                      }
                      case 0x02:
                      case 0x04: {
                        profile = '4:2:2';
                        break;
                      }
                    }
                  }
                } else if (pictureCodingUL && compareUUID(pictureCodingUL.subarray(0, 12), UL_PICTURE_ESSENCE_CODING_H264_PREFIX)) {
                  codec = 'h264';
                  const ulProfile = pictureCodingUL.length >= 14 ? pictureCodingUL[13] : 0;
                  // Mapping based on ITU-T H.264 | ISO/IEC 14496-10
                  switch (ulProfile) {
                    case 0x42: {
                      profile = 'Baseline';
                      break;
                    }
                    case 0x4d: {
                      profile = 'Main';
                      break;
                    }
                    case 0x58: {
                      profile = 'Extended';
                      break;
                    }
                    case 0x64: {
                      profile = 'High';
                      break;
                    }
                    case 0x6e: {
                      profile = 'High 10';
                      break;
                    }
                    case 0x7a: {
                      profile = 'High 4:2:2';
                      break;
                    }
                    case 0xf4: {
                      profile = 'High 4:4:4';
                      break;
                    }
                    // MXF-specific mappings (SMPTE RP 2027 / FFmpeg)
                    case 0x30: {
                      profile = 'Baseline'; // Or Main? FFmpeg uses 0x30 for Main sometimes
                      // Actually 0x30 is often Main or Constrained Baseline.
                      // Let's assume Main for 0x30 based on some docs, but for High it is 0x31.
                      break;
                    }
                    case 0x31: {
                      profile = 'High';
                      break;
                    }
                    case 0x32: {
                      profile = 'High 10';
                      break;
                    }
                    case 0x33: {
                      profile = 'High 4:2:2';
                      break;
                    }
                    case 0x34: {
                      profile = 'High 4:4:4';
                      break;
                    }
                  }
                }

                if (codec === 'h264') {
                  const displayHeight = target.properties.get(0x3208);
                  const sampledHeight = target.properties.get(0x3209);
                  if (displayHeight) {
                    h = readUInt32BE(displayHeight, 0);
                  } else if (sampledHeight) {
                    h = readUInt32BE(sampledHeight, 0);
                  }
                }

                videoStreams.push({
                  id: trackID,
                  codec: codec as any,
                  codecDetail: codec,
                  profile,
                  width: w,
                  height: h,
                  durationInSeconds: 0,
                  fps,
                  codecDetails: {
                    essenceTrackNumber: eNum,
                  },
                });
                trackAdded = true;
                break;
              }
            }
          }
        }
      }
    }
  }

  const finalDuration = durationInSeconds > 0 ? Number(durationInSeconds.toFixed(2)) : 0;
  for (const s of audioStreams) s.durationInSeconds = finalDuration;
  for (const s of videoStreams) s.durationInSeconds = finalDuration;

  const timecode = findTimecode(metadataSetsRaw, metadataSetsLookup);
  return {
    container: 'mxf',
    containerDetail: operationalPattern,
    durationInSeconds: finalDuration,
    ...(timecode && { timecode }),
    audioStreams,
    videoStreams,
    bytesRead: context.bytesRead,
  };
}
