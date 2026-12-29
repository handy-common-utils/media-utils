/* eslint-disable max-depth */
import { getAacProfileName, parseAudioSpecificConfig } from '../codecs/aac';
import { BitReader, readUInt16BE as readUInt16BE_bin, readUInt32BE as readUInt32BE_bin, readUtf8, toHex } from '../codecs/binary';
import { parseMP3Header } from '../codecs/mp3';
import { formatTimecode, parseTimecodeText } from '../codecs/timecode';
import { GetMediaInfoOptions, GetMediaInfoResult } from '../get-media-info';
import { RandomAccessInput } from '../input-streams';
import { AudioCodecType, AudioStreamInfo, findAudioCodec, findVideoCodec } from '../media-info';
import { ensureBufferData, ParsingError, setupGlobalLogger, UnsupportedFormatError } from '../utils';

// Constants for Atom Types
const ATOM_FTYP = 'ftyp';
const ATOM_MOOV = 'moov';
const ATOM_MDAT = 'mdat';
const ATOM_MVHD = 'mvhd';
const ATOM_TRAK = 'trak';
const ATOM_TKHD = 'tkhd';
const ATOM_MDIA = 'mdia';
const ATOM_MDHD = 'mdhd';
const ATOM_HDLR = 'hdlr';
const ATOM_MINF = 'minf';
const ATOM_STBL = 'stbl';
const ATOM_STSD = 'stsd';
const ATOM_STTS = 'stts';
const ATOM_STSC = 'stsc';
const ATOM_STSZ = 'stsz';
const ATOM_STCO = 'stco';
const ATOM_CO64 = 'co64';
const _ATOM_MP4A = 'mp4a';
const ATOM_ESDS = 'esds';
const ATOM_TREF = 'tref';
const ATOM_TMCD = 'tmcd';
const ATOM_UDTA = 'udta';
const ATOM_META = 'meta';

/** Metadata boxes larger than this (they could have pictures) are not searched for a timecode */
const MAX_METADATA_SIZE = 4 * 1024 * 1024;

/**
 * When the input is a stream, this is how far ahead the sample of the timecode track is looked for.
 */
const MAX_BYTES_TO_READ_AHEAD_FOR_TIMECODE = 1024 * 1024;

/**
 * When random access is available, skipping at least this number of bytes beyond what has already been buffered
 * is done by opening a new stream at the target offset, instead of reading and discarding the bytes.
 */
const MIN_BYTES_TO_SKIP_BY_SEEKING = 256 * 1024;

export type OnMp4SamplesCallback = (trackId: number, samples: Uint8Array[]) => void | Promise<void>;

export interface ParseMp4Options extends GetMediaInfoOptions {
  /**
   * Callback to receive extracted samples during parsing.
   * Used for audio extraction - called with trackId and sample data.
   */
  onSamples?: OnMp4SamplesCallback;

  /**
   * Random access to the input, available when the input is a Blob.
   * When provided, large parts of the input that don't need to be parsed (such like the 'mdat' box
   * in front of the 'moov' box) are skipped without being read.
   * @internal
   */
  randomAccess?: RandomAccessInput;
}

export type Mp4AudioStreamInfo = AudioStreamInfo & {
  /**
   * Parsed MP4 sample table information (from the 'stbl' box) plus MDAT start and size.
   *
   * Contains the minimal set of sample table data required to extract samples
   * from the 'mdat' box. Only populated when parseMp4 is called with
   * sampleTables: true.
   */
  sampleTableInfo?: {
    /** Chunk offsets from 'stco' or 'co64' (absolute file offsets for each chunk) */
    chunkOffsets: number[];

    /** Sample sizes from 'stsz' (size of each sample in bytes, one entry per sample) */
    sampleSizes: number[];

    /** Sample-to-chunk mapping from 'stsc' */
    sampleToChunk: Array<{
      /** First chunk number where this mapping applies (1-based) */
      firstChunk: number;
      /** Number of samples per chunk for the affected chunk range */
      samplesPerChunk: number;
      /** Index into the sample description table ('stsd') */
      sampleDescriptionIndex: number;
    }>;

    /** Time-to-sample entries from 'stts' */
    timeToSample: Array<{
      /** Number of consecutive samples with this duration */
      sampleCount: number;
      /** Duration of each sample in timescale units */
      sampleDelta: number;
    }>;

    /** Byte offset in the file where the 'mdat' payload starts */
    mdatStart: number;

    /** Size of the 'mdat' box in bytes */
    mdatSize: number;
  };
};

export type Mp4MediaInfo = Omit<GetMediaInfoResult, 'parser' | 'audioStreams'> & {
  audioStreams: Mp4AudioStreamInfo[];
};

interface TrackContext {
  id: number;
  type?: 'video' | 'audio' | 'timecode';
  /** Track ID in the file, which other tracks use for referring to this track */
  trackId?: number;
  /** Track IDs of the timecode tracks for this track */
  timecodeTrackIds?: number[];
  /** Format of the timecode, only for a timecode track */
  timecodeFormat?: { dropFrame: boolean; framesPerSecond: number };
  codec?: string;
  codecDetail?: string;
  duration?: number;
  timeScale?: number;
  width?: number;
  height?: number;
  sampleRate?: number;
  channelCount?: number;
  bitsPerSample?: number;

  // Sample Tables for Audio Extraction
  stts?: { sampleCount: number; sampleDelta: number }[];
  stsc?: { firstChunk: number; samplesPerChunk: number; sampleDescriptionIndex: number }[];
  stsz?: { sampleSize: number; sampleCount: number; entries: number[] };
  stco?: number[];
  co64?: number[];

  // New metadata
  sampleCount?: number;
  bitrate?: number;
  totalBytes?: number;
  profile?: string;
  needsMp3Sniffing?: boolean;
  mp3Sniffed?: boolean;
}

interface ChunkInfo {
  trackId: number;
  offset: number;
  samplesPerChunk: number;
  sampleDescriptionIndex: number; // 1-based
  sampleSize?: number; // if constant
  sampleStartIndex: number; // Index in the global sample list
}

/**
 * Lists the boxes in a buffer. It stops at the first one that is not valid, such as the terminator that some QuickTime files have.
 * @param data The buffer
 * @param start Position of the first box
 * @returns Types and contents of the boxes
 */
function listBoxes(data: Uint8Array, start = 0): Array<{ type: string; content: Uint8Array }> {
  const boxes: Array<{ type: string; content: Uint8Array }> = [];
  let position = start;
  while (position + 8 <= data.length) {
    const size = readUInt32BE_bin(data, position);
    if (size < 8 || position + size > data.length) break;
    boxes.push({ type: readUtf8(data, position + 4, 4), content: data.subarray(position + 8, position + size) });
    position += size;
  }
  return boxes;
}

/**
 * Finds the value of the `timecode` key in a metadata box.
 * @param meta Content of the 'meta' box
 * @returns The timecode, or undefined if there is none
 */
function findTimecodeInMeta(meta: Uint8Array): string | undefined {
  // It starts with version and flags in MP4 files, but not in QuickTime files
  const boxes = listBoxes(meta, meta.length >= 8 && readUtf8(meta, 4, 4) === ATOM_HDLR ? 0 : 4);
  const keys = boxes.find(({ type }) => type === 'keys')?.content;
  const items = boxes.find(({ type }) => type === 'ilst')?.content;
  if (!keys || !items) return undefined;

  // The type of an item is the number of its key, counted from 1. Entries of 'keys' have the structure of boxes.
  const keyNumber = listBoxes(keys, 8).findIndex(({ content }) => readUtf8(content).toLowerCase() === 'timecode') + 1;
  if (keyNumber === 0) return undefined;
  let position = 0;
  for (const { content } of listBoxes(items)) {
    if (readUInt32BE_bin(items, position + 4) === keyNumber) {
      const value = listBoxes(content).find(({ type }) => type === 'data')?.content;
      // The text is after the type and the locale
      return value && parseTimecodeText(readUtf8(value.subarray(8)));
    }
    position += content.length + 8;
  }
  return undefined;
}

/**
 * Parse MP4 files from a non-seekable ReadableStream.
 *
 * This parser implementation is designed to handle MP4/MOV files atom-by-atom
 * without requiring the entire file to be in memory. It supports:
 * 1. Metadata-first files (moov before mdat)
 * 2. Media-first files (mdat before moov) - by buffering initial mdat data for sniffing
 * 3. MP3 channel count sniffing - since container metadata is often unreliable for MP3
 *
 * @param stream - The readable stream of the MP4 file
 * @param options - Optional options for the parser
 * @returns Promise resolving to MediaInfo
 */
export async function parseMp4(stream: ReadableStream<Uint8Array>, options?: ParseMp4Options): Promise<Mp4MediaInfo> {
  const logger = setupGlobalLogger(options);
  if (logger.isDebug) logger.debug('Starting parsing MP4');

  let reader = stream.getReader();
  let buffer: Uint8Array = new Uint8Array(0);
  let bufferOffset = 0;
  let offset = 0;
  const randomAccess = options?.randomAccess;
  // Number of bytes skipped by seeking (they are not read)
  let bytesSkippedBySeeking = 0;

  let mdatStart = 0;
  let mdatSize = 0;
  // Buffering for "mdat before moov" scenario:
  // We keep the first few KB of mdat in memory to sniff audio headers once track metadata (moov) is parsed at the end.
  let mdatInitialData: Uint8Array | undefined;
  let mdatInitialDataOffset = 0;

  const tracks: TrackContext[] = [];
  let currentTrack: TrackContext | undefined;
  let metadataTimecode: string | undefined;

  const mediaInfo: Mp4MediaInfo = {
    container: 'mp4',
    containerDetail: '',
    videoStreams: [],
    audioStreams: [],
  };

  /**
   * Helper to ensure we have enough data in the buffer to perform a contiguous read.
   * If the buffer is insufficient, it refills from the underlying stream reader.
   *
   * @param needed - Number of bytes required in the buffer
   * @returns Promise resolving to true if bytes are available, false if EOF reached
   */
  async function ensureBytes(needed: number): Promise<boolean> {
    while (buffer.length - bufferOffset < needed) {
      const result = await ensureBufferData(reader, buffer, bufferOffset, needed);
      buffer = result.buffer as Uint8Array;
      bufferOffset = result.bufferOffset;
      if (result.done) {
        return false;
      }
    }
    return true;
  }

  // Helper functions to read data
  function readUInt32BE(): number {
    const value = readUInt32BE_bin(buffer, bufferOffset);
    bufferOffset += 4;
    offset += 4;
    return value;
  }

  function readUInt16BE(): number {
    const value = readUInt16BE_bin(buffer, bufferOffset);
    bufferOffset += 2;
    offset += 2;
    return value;
  }

  function readUInt8(): number {
    const value = buffer[bufferOffset];
    bufferOffset += 1;
    offset += 1;
    return value;
  }

  // eslint-disable-next-line unicorn/no-unnecessary-parameters
  function readString(length: number): string {
    const str = readUtf8(buffer, bufferOffset, length);
    bufferOffset += length;
    offset += length;
    return str;
  }

  function readDescriptorHeader(): { tag: number; length: number; headerSize: number } {
    const tag = readUInt8();
    let length = 0;
    let headerSize = 1;
    let byte = readUInt8();
    headerSize++;
    while (byte & 0x80) {
      length = (length << 7) | (byte & 0x7f);
      byte = readUInt8();
      headerSize++;
    }
    length = (length << 7) | (byte & 0x7f);
    return { tag, length, headerSize };
  }

  /**
   * Moves to the target offset by opening a new stream from there.
   * Only possible when random access is available.
   * @param target - The absolute offset to move to
   */
  async function seek(target: number) {
    const available = buffer.length - bufferOffset;
    bytesSkippedBySeeking += target - offset - available;
    if (logger.isDebug) logger.debug(`Seeking from ${offset} to ${target}`);
    reader.cancel().catch(() => {});
    reader.releaseLock();
    reader = randomAccess!.streamFrom(target).getReader();
    buffer = new Uint8Array(0);
    bufferOffset = 0;
    offset = target;
  }

  // Skip bytes, either from buffer or by refilling, or by seeking when random access is available
  async function skip(bytes: number) {
    if (randomAccess) {
      const available = buffer.length - bufferOffset;
      if (bytes === Infinity) {
        if (randomAccess.size - offset - available >= MIN_BYTES_TO_SKIP_BY_SEEKING) {
          await seek(randomAccess.size);
          return;
        }
      } else if (bytes - available >= MIN_BYTES_TO_SKIP_BY_SEEKING) {
        if (offset + bytes > randomAccess.size) {
          throw new UnsupportedFormatError('Unexpected EOF while skipping');
        }
        await seek(offset + bytes);
        return;
      }
    }
    if (bytes === Infinity) {
      // Skip until EOF
      while (await ensureBytes(1)) {
        const available = buffer.length - bufferOffset;
        bufferOffset += available;
        offset += available;
      }
      return;
    }
    while (bytes > 0) {
      if (buffer.length - bufferOffset >= bytes) {
        bufferOffset += bytes;
        offset += bytes;
        bytes = 0;
      } else {
        const available = buffer.length - bufferOffset;
        bufferOffset += available;
        offset += available;
        bytes -= available;
        // Refill to skip more
        if (!(await ensureBytes(1))) {
          throw new UnsupportedFormatError('Unexpected EOF while skipping');
        }
      }
    }
  }

  try {
    let isAtVeryBeginning = true;
    let shouldKeepParsing = true;

    /**
     * Helper to sniff the first MP3 frame header to determine authoritative channel count.
     * Some MP4 containers report 2 channels for mono MP3 streams in their 'stsd' box.
     *
     * @param track - The track to sniff
     * @param startOffset - The start offset of the current atom
     * @param endOffset - The end offset of the current atom
     */
    const sniffMp3At = async (track: TrackContext, startOffset: number, endOffset: number) => {
      if (track.codec !== 'mp3' || track.mp3Sniffed || !track.stco || track.stco.length === 0) return;
      const firstSampleOffset = track.stco[0];
      if (!(firstSampleOffset >= startOffset && firstSampleOffset < endOffset)) {
        return;
      }

      if (firstSampleOffset > offset) await skip(firstSampleOffset - offset);
      if (await ensureBytes(10)) {
        try {
          const mp3Header = buffer.slice(bufferOffset, bufferOffset + 10);
          const mp3Info = parseMP3Header(mp3Header);
          track.channelCount = mp3Info.channelCount;
          if (!track.sampleRate || track.sampleRate === 0) track.sampleRate = mp3Info.sampleRate;
          track.mp3Sniffed = true;
        } catch {
          // Failed to parse MP3 header
        }
      }
    };

    // Top level parsing loop: iterating over atoms
    while (shouldKeepParsing && (await ensureBytes(8))) {
      const atomStart = offset;
      let atomSize = readUInt32BE();
      const atomType = readString(4);

      if (isAtVeryBeginning) {
        if (atomType !== ATOM_FTYP) throw new UnsupportedFormatError('Not valid MP4/MOV: Expected FTYP atom at the very beginning');
        isAtVeryBeginning = false;
      }

      // Handle extended size (64-bit)
      if (atomSize === 0) {
        // Extends to EOF
        atomSize = Infinity;
      } else if (atomSize === 1 && (await ensureBytes(8))) {
        const high = readUInt32BE();
        const low = readUInt32BE();
        atomSize = high * 0x100000000 + low;
      }

      switch (atomType) {
        case ATOM_FTYP: {
          if (atomSize !== Infinity && atomSize < 8) throw new UnsupportedFormatError('Invalid FTYP atom');
          const majorBrand = readString(4);
          const _minorVersion = readUInt32BE();
          const compatibleBrands: string[] = [];
          let remaining = atomSize === Infinity ? Infinity : atomSize - 16;

          if (remaining !== Infinity) {
            while (remaining >= 4) {
              compatibleBrands.push(readString(4));
              remaining -= 4;
            }
          }
          if (remaining > 0) await skip(remaining);

          mediaInfo.containerDetail = [majorBrand, ...compatibleBrands].join(', ');
          if (majorBrand.trim() === 'qt') {
            mediaInfo.container = 'mov';
          }
          break;
        }
        case ATOM_MOOV: {
          if (logger.isDebug) logger.debug(`Found MOOV at ${atomStart}`);
          // Continue to parse children
          // We do NOT skip here, so the loop continues and reads the first child atom
          break;
        }

        case ATOM_TRAK: {
          currentTrack = { id: tracks.length + 1 };
          tracks.push(currentTrack);
          break;
        }

        case ATOM_MDAT: {
          if (logger.isDebug) logger.debug(`Found MDAT at ${atomStart}`);

          if (mdatStart === 0) {
            mdatStart = atomStart;
            mdatSize = atomSize;
          }

          const hasMp3Track = tracks.some((t) => t.codec === 'mp3');

          // If moov has already been parsed (all the sample tables are in it), we don't need to extract samples,
          // and we don't need to sniff MP3, we can stop early to save bandwidth/time.
          if (!hasMp3Track && tracks.length > 0 && !options?.onSamples) {
            if (logger.isDebug) logger.debug(`Stop parsing when having ${tracks.length} tracks and seeing MDAT at ${atomStart}`);
            shouldKeepParsing = false;
            break;
          }

          const extractableTracks = tracks.filter((t) => (t.stco || t.co64) && t.stsz && t.stsc && t.stts && t.type === 'audio');

          if (extractableTracks.length > 0 && options?.onSamples) {
            if (logger.isDebug) logger.debug(`Extracting samples from MDAT at ${atomStart}`);

            const chunks: ChunkInfo[] = [];

            for (const track of extractableTracks) {
              const stsc = track.stsc!;
              const stco = track.stco;
              const co64 = track.co64;

              let currentChunkIndex = 1; // 1-based
              let stscIndex = 0;
              let sampleStartIndex = 0;

              const totalChunks = stco ? stco.length : co64!.length;

              while (currentChunkIndex <= totalChunks) {
                const entry = stsc[stscIndex];
                const nextEntry = stsc[stscIndex + 1];
                const endChunk = nextEntry ? nextEntry.firstChunk : totalChunks + 1;

                for (let i = currentChunkIndex; i < endChunk; i++) {
                  let chunkOffset = 0;
                  chunkOffset = stco ? stco[i - 1] : co64![i - 1];

                  chunks.push({
                    trackId: track.id,
                    offset: chunkOffset,
                    samplesPerChunk: entry.samplesPerChunk,
                    sampleDescriptionIndex: entry.sampleDescriptionIndex,
                    sampleStartIndex: sampleStartIndex,
                    sampleSize: track.stsz!.sampleSize,
                  });

                  sampleStartIndex += entry.samplesPerChunk;
                }

                currentChunkIndex = endChunk;
                if (nextEntry) stscIndex++;
              }
            }

            chunks.sort((a, b) => a.offset - b.offset);

            for (const chunk of chunks) {
              // Check if chunk is before current offset (already passed?)
              if (chunk.offset < offset) continue;

              // Check if chunk is outside this MDAT atom
              if (atomSize !== Infinity && chunk.offset >= atomStart + atomSize) break;

              const gap = chunk.offset - offset;
              if (gap > 0) await skip(gap);

              const track = tracks.find((t) => t.id === chunk.trackId)!;
              const samples: Uint8Array[] = [];

              for (let i = 0; i < chunk.samplesPerChunk; i++) {
                let size = chunk.sampleSize || 0;
                if (size === 0) {
                  const entry = track.stsz?.entries[chunk.sampleStartIndex + i];
                  if (!entry) {
                    throw new UnsupportedFormatError(`Missing sample size for index ${chunk.sampleStartIndex + i}`);
                  }
                  size = entry;
                }

                if (await ensureBytes(size)) {
                  const sampleData = buffer.slice(bufferOffset, bufferOffset + size);
                  samples.push(sampleData);

                  bufferOffset += size;
                  offset += size;
                } else {
                  throw new UnsupportedFormatError('Unexpected EOF reading sample');
                }
              }

              if (samples.length > 0) {
                await options!.onSamples!(chunk.trackId, samples);
              }
            }
          }

          // Sniff MP3 if needed
          if (hasMp3Track && !options?.onSamples) {
            for (const track of tracks) {
              await sniffMp3At(track, offset, atomStart + atomSize);
            }

            // Optimization: If moov was already parsed and we've finished sniffing, stop now.
            if (tracks.length > 0 && tracks.every((t) => t.codec !== 'mp3' || t.mp3Sniffed)) {
              if (logger.isDebug) logger.debug(`Stop parsing after sniffing all MP3 tracks in MDAT at ${atomStart}`);
              shouldKeepParsing = false;
              break;
            }
          }

          // If moov hasn't been seen yet (media-first file), buffer the start of mdat.
          // This allows us to sniff the audio header later after we've parsed the moov atom.
          if (!mdatInitialData && tracks.length === 0) {
            const dataToBuffer = Math.min(atomSize - 8, 4096);
            if (dataToBuffer > 0 && (await ensureBytes(dataToBuffer))) {
              mdatInitialData = buffer.slice(bufferOffset, bufferOffset + dataToBuffer);
              mdatInitialDataOffset = atomStart + 8;
            }
          }

          // Advance past the MDAT payload if we haven't already stopped or switched to sample extraction.
          const parsedSoFar = offset - atomStart;
          if (atomSize === Infinity) {
            await skip(Infinity);
          } else if (parsedSoFar < atomSize) {
            await skip(atomSize - parsedSoFar);
          }
          break;
        }

        case ATOM_TKHD: {
          if (!(await ensureBytes(1))) throw new UnsupportedFormatError('EOF');
          const version = readUInt8();
          await skip(3); // flags

          if (version === 1) {
            await skip(16); // creation, modification
            if (!(await ensureBytes(4))) throw new UnsupportedFormatError('EOF');
            if (currentTrack) currentTrack.trackId = readUInt32BE();
            else await skip(4);
            await skip(12); // reserved, duration
          } else {
            await skip(8); // creation, modification
            if (!(await ensureBytes(4))) throw new UnsupportedFormatError('EOF');
            if (currentTrack) currentTrack.trackId = readUInt32BE();
            else await skip(4);
            await skip(8); // reserved, duration
          }

          await skip(8 + 2 + 2 + 2 + 2 + 36); // various fields

          if (!(await ensureBytes(8))) throw new UnsupportedFormatError('EOF');
          const width = readUInt32BE() / 65536;
          const height = readUInt32BE() / 65536;

          if (currentTrack) {
            currentTrack.width = width;
            currentTrack.height = height;
          }

          const parsedSoFar = offset - atomStart;
          if (parsedSoFar < atomSize) await skip(atomSize - parsedSoFar);
          break;
        }

        case ATOM_MDHD: {
          if (!(await ensureBytes(1))) throw new UnsupportedFormatError('EOF');
          const version = readUInt8();
          await skip(3); // flags

          let timeScale = 0;
          let duration = 0;

          if (version === 1) {
            await skip(16);
            if (!(await ensureBytes(12))) throw new UnsupportedFormatError('EOF');
            timeScale = readUInt32BE();
            const durHigh = readUInt32BE();
            const durLow = readUInt32BE();
            // All bits set means that the duration is unknown
            duration = durHigh === 0xffffffff && durLow === 0xffffffff ? 0 : durHigh * 0x100000000 + durLow;
          } else {
            await skip(8);
            if (!(await ensureBytes(8))) throw new UnsupportedFormatError('EOF');
            timeScale = readUInt32BE();
            duration = readUInt32BE();
            // All bits set means that the duration is unknown
            if (duration === 0xffffffff) duration = 0;
          }

          if (currentTrack) {
            currentTrack.timeScale = timeScale;
            currentTrack.duration = timeScale > 0 ? duration / timeScale : 0;
          }

          const parsedSoFar = offset - atomStart;
          if (parsedSoFar < atomSize) await skip(atomSize - parsedSoFar);
          break;
        }

        case ATOM_HDLR: {
          await skip(8); // version/flags, pre_defined
          if (!(await ensureBytes(4))) throw new UnsupportedFormatError('EOF');
          const handlerType = readString(4);

          if (currentTrack) {
            switch (handlerType) {
              case 'vide': {
                currentTrack.type = 'video';
                break;
              }
              case 'soun': {
                currentTrack.type = 'audio';
                break;
              }
              case 'tmcd': {
                currentTrack.type = 'timecode';
                break;
              }
              // No default
            }
          }

          const parsedSoFar = offset - atomStart;
          if (parsedSoFar < atomSize) await skip(atomSize - parsedSoFar);
          break;
        }

        case ATOM_MDIA:
        case ATOM_MINF:
        case ATOM_STBL:
        case ATOM_TREF: {
          // Container atoms, do nothing, loop proceeds to children
          break;
        }

        case ATOM_TMCD: {
          // In 'tref', it is the list of timecode tracks. (The ones in other atoms are not visited by this loop.)
          if (currentTrack) {
            currentTrack.timecodeTrackIds = [];
            while (offset - atomStart + 4 <= atomSize && (await ensureBytes(4))) {
              currentTrack.timecodeTrackIds.push(readUInt32BE());
            }
          }
          const parsedSoFar = offset - atomStart;
          if (parsedSoFar < atomSize) await skip(atomSize - parsedSoFar);
          break;
        }

        case ATOM_UDTA:
        case ATOM_META: {
          const contentSize = atomSize - (offset - atomStart);
          if (contentSize <= MAX_METADATA_SIZE && (await ensureBytes(contentSize))) {
            const content = buffer.subarray(bufferOffset, bufferOffset + contentSize);
            const metas = atomType === ATOM_META ? [content] : listBoxes(content).flatMap((box) => (box.type === ATOM_META ? [box.content] : []));
            for (const meta of metas) {
              metadataTimecode ??= findTimecodeInMeta(meta);
            }
          }
          if (contentSize > 0) await skip(contentSize);
          break;
        }

        case ATOM_STTS: {
          if (currentTrack && (options?.onSamples || options?.sampleTableInfo)) {
            await skip(4); // version, flags
            if (!(await ensureBytes(4))) throw new UnsupportedFormatError('EOF');
            const count = readUInt32BE();
            currentTrack.stts = [];
            for (let i = 0; i < count; i++) {
              if (await ensureBytes(8)) {
                currentTrack.stts.push({
                  sampleCount: readUInt32BE(),
                  sampleDelta: readUInt32BE(),
                });
              }
            }
          }
          const parsedSoFar = offset - atomStart;
          if (parsedSoFar < atomSize) await skip(atomSize - parsedSoFar);
          break;
        }

        case ATOM_STSC: {
          if (currentTrack && (options?.onSamples || options?.sampleTableInfo)) {
            await skip(4); // version, flags
            if (!(await ensureBytes(4))) throw new UnsupportedFormatError('EOF');
            const count = readUInt32BE();
            currentTrack.stsc = [];
            for (let i = 0; i < count; i++) {
              if (await ensureBytes(12)) {
                currentTrack.stsc.push({
                  firstChunk: readUInt32BE(),
                  samplesPerChunk: readUInt32BE(),
                  sampleDescriptionIndex: readUInt32BE(),
                });
              }
            }
          }
          const parsedSoFar = offset - atomStart;
          if (parsedSoFar < atomSize) await skip(atomSize - parsedSoFar);
          break;
        }

        case ATOM_STSZ: {
          if (currentTrack) {
            await skip(4); // version, flags
            if (!(await ensureBytes(8))) throw new UnsupportedFormatError('EOF');
            const sampleSize = readUInt32BE();
            const sampleCount = readUInt32BE();
            currentTrack.sampleCount = sampleCount;
            if (sampleSize > 0) {
              currentTrack.totalBytes = sampleSize * sampleCount;
              if (options?.onSamples || options?.sampleTableInfo) {
                currentTrack.stsz = { sampleSize, sampleCount, entries: [] };
              }
            } else {
              // Read entries if we need them for samples OR if we need to calculate bitrate
              const needSizes = options?.onSamples || options?.sampleTableInfo || !currentTrack.bitrate;

              if (needSizes) {
                let totalBytes = 0;
                const entries: number[] | undefined = options?.onSamples || options?.sampleTableInfo ? [] : undefined;

                for (let i = 0; i < sampleCount; i++) {
                  if (!(await ensureBytes(4))) {
                    continue;
                  }

                  const size = readUInt32BE();
                  totalBytes += size;
                  if (entries) entries.push(size);
                }
                currentTrack.totalBytes = totalBytes;

                if (entries) {
                  currentTrack.stsz = { sampleSize, sampleCount, entries };
                }
              }
            }
          }

          const parsedSoFar = offset - atomStart;
          if (parsedSoFar < atomSize) await skip(atomSize - parsedSoFar);
          break;
        }

        case ATOM_STCO: {
          // We always parse STCO/CO64 for MP3 tracks to find the first sample for sniffing,
          // even if options.onSamples is false.
          const needsStco = !!(
            options?.onSamples ||
            options?.sampleTableInfo ||
            currentTrack?.type === 'timecode' ||
            tracks.some((t) => t.codec === 'mp3')
          );
          if (currentTrack && needsStco) {
            await skip(4); // version, flags
            if (!(await ensureBytes(4))) throw new UnsupportedFormatError('EOF');
            const count = readUInt32BE();
            currentTrack.stco = [];
            for (let i = 0; i < count; i++) {
              if (await ensureBytes(4)) {
                currentTrack.stco.push(readUInt32BE());
              }
            }
          }
          const parsedSoFar = offset - atomStart;
          if (parsedSoFar < atomSize) await skip(atomSize - parsedSoFar);
          break;
        }

        case ATOM_CO64: {
          const needsCo64 = !!(
            options?.onSamples ||
            options?.sampleTableInfo ||
            currentTrack?.type === 'timecode' ||
            tracks.some((t) => t.codec === 'mp3')
          );
          if (currentTrack && needsCo64) {
            await skip(4); // version, flags
            if (!(await ensureBytes(4))) throw new UnsupportedFormatError('EOF');
            const count = readUInt32BE();
            currentTrack.co64 = [];
            for (let i = 0; i < count; i++) {
              if (!(await ensureBytes(8))) {
                continue;
              }

              const high = readUInt32BE();
              const low = readUInt32BE();
              currentTrack.co64.push(high * 0x100000000 + low);
            }
          }
          const parsedSoFar = offset - atomStart;
          if (parsedSoFar < atomSize) await skip(atomSize - parsedSoFar);
          break;
        }

        case ATOM_STSD: {
          await skip(4); // version/flags
          if (!(await ensureBytes(4))) throw new UnsupportedFormatError('EOF');
          const entryCount = readUInt32BE();

          for (let i = 0; i < entryCount; i++) {
            if (!(await ensureBytes(8))) throw new UnsupportedFormatError('EOF');
            const entryStart = offset;
            const entrySize = readUInt32BE();
            const format = readString(4);

            await skip(6); // reserved
            await skip(2); // data_reference_index

            const isTimecode = format === ATOM_TMCD && currentTrack?.type === 'timecode' && (await ensureBytes(Math.min(entrySize - 16, 17)));
            if (isTimecode && entrySize >= 33) {
              await skip(4); // reserved
              const flags = readUInt32BE();
              const timeScale = readUInt32BE();
              const frameDuration = readUInt32BE();
              const numberOfFrames = readUInt8();
              currentTrack!.timecodeFormat = {
                dropFrame: (flags & 1) !== 0,
                framesPerSecond: timeScale > 0 && frameDuration > 0 ? Math.round(timeScale / frameDuration) : numberOfFrames,
              };
            }
            if (currentTrack?.type === 'video') {
              const videoCodec = findVideoCodec(format);
              currentTrack.codec = videoCodec ? videoCodec.code : format;
              currentTrack.codecDetail = format;
              await skip(16); // pre_defined, reserved, pre_defined
              if (!(await ensureBytes(4))) throw new UnsupportedFormatError('EOF');
              const width = readUInt16BE();
              const height = readUInt16BE();

              if (!currentTrack.width) currentTrack.width = width;
              if (!currentTrack.height) currentTrack.height = height;

              // Skip remaining visual sample entry fields:
              // horiz res (4), vert res (4), reserved (4), frame count (2), compressor (32), depth (2), pre_defined (2)
              await skip(50);

              // Children parsing for codec details and bitrate
              const consumed = offset - entryStart;
              let remaining = entrySize - consumed;

              while (remaining >= 8) {
                if (!(await ensureBytes(8))) break;
                const subAtomSize = readUInt32BE();
                if (subAtomSize < 8 || subAtomSize > remaining) break;
                const subAtomType = readString(4);

                if (subAtomType === 'avcC') {
                  // AVC Configuration Box
                  if (await ensureBytes(4)) {
                    await skip(1); // config version
                    const profile = readUInt8();
                    const compatibility = readUInt8();
                    const level = readUInt8();
                    if (currentTrack.codecDetail && !currentTrack.codecDetail.includes('.')) {
                      currentTrack.codecDetail += `.${toHex(new Uint8Array([profile, compatibility, level]))}`;
                    }
                    await skip(subAtomSize - 12);
                  }
                } else if (subAtomType === 'bitr') {
                  // BitRate Box
                  if (await ensureBytes(12)) {
                    await skip(4); // bufferSizeDB
                    const maxBitrate = readUInt32BE();
                    const avgBitrate = readUInt32BE();
                    currentTrack.bitrate = avgBitrate > 0 ? avgBitrate : maxBitrate;
                    await skip(subAtomSize - 8 - 12);
                  }
                } else {
                  await skip(subAtomSize - 8);
                }
                remaining -= subAtomSize;
              }
            } else if (currentTrack?.type === 'audio') {
              const track = currentTrack; // Capture non-null reference
              let detailedFormat = format;
              await skip(8); // reserved(6), data_ref(2)
              if (!(await ensureBytes(12))) throw new UnsupportedFormatError('EOF');
              const channelCount = readUInt16BE();
              track.bitsPerSample = readUInt16BE();
              await skip(4); // pre_defined, reserved
              const sampleRate = readUInt16BE();
              await skip(2);

              track.channelCount = channelCount;
              track.sampleRate = sampleRate;

              // Refine PCM format based on 4CC and bits per sample
              switch (format) {
                case 'sowt': {
                  detailedFormat = 'pcm_s16le';
                  track.bitsPerSample = 16;
                  break;
                }
                case 'twos': {
                  detailedFormat = 'pcm_s16be';
                  track.bitsPerSample = 16;
                  break;
                }
                case 'in24': {
                  detailedFormat = 'pcm_s24be';
                  track.bitsPerSample = 24;
                  break;
                }
                case 'in32': {
                  detailedFormat = 'pcm_s32be';
                  track.bitsPerSample = 32;
                  break;
                }
                case 'fl32': {
                  detailedFormat = 'pcm_f32be';
                  track.bitsPerSample = 32;
                  break;
                }
                case 'fl64': {
                  detailedFormat = 'pcm_f64be';
                  track.bitsPerSample = 64;
                  break;
                }
                case 'raw ': {
                  detailedFormat = 'pcm_u8';
                  track.bitsPerSample = 8;
                  break;
                }
                case 'lpcm': {
                  // Generic lpcm - use sample size to guess common types
                  if (track.bitsPerSample === 24) {
                    detailedFormat = 'pcm_s24le';
                  } else if (track.bitsPerSample === 32) {
                    detailedFormat = 'pcm_s32le';
                  } else {
                    detailedFormat = 'pcm_s16le';
                  }
                  break;
                }
              }

              // Parse children for esds
              const consumed = offset - entryStart;
              let remainingInMp4a = entrySize - consumed;

              // Helper to parse ESDS (Elementary Stream Descriptor) atom content.
              // This is where AAC and MP3 codec details (objectTypeIndication) are found.
              const parseEsds = async (_atomSize: number) => {
                await skip(4); // version/flags

                if (!(await ensureBytes(20))) return;

                const esDesc = readDescriptorHeader();
                if (esDesc.tag !== 0x03) {
                  await skip(esDesc.length);
                  return;
                }

                // Object Descriptor
                await skip(2); // ES_ID
                const flags = readUInt8();
                if (flags & 0x80) await skip(2);
                if (flags & 0x40) {
                  const urlLen = readUInt8();
                  await skip(urlLen);
                }
                if (flags & 0x20) await skip(2);

                const decConfig = readDescriptorHeader();
                if (decConfig.tag !== 0x04) {
                  await skip(decConfig.length);
                  return;
                }

                // ES Descriptor
                // Header is 13 bytes: objectTypeIndication(1) + streamType(1) + bufferSizeDb(3) + maxBitrate(4) + avgBitrate(4)
                if (!(await ensureBytes(13))) {
                  await skip(decConfig.length);
                  return;
                }

                const objectTypeIndication = readUInt8();
                const _streamType = readUInt8();
                const _bufferSizeDb = (readUInt8() << 16) | readUInt16BE();
                const maxBitrate = readUInt32BE();
                const avgBitrate = readUInt32BE();
                track.bitrate = avgBitrate > 0 ? avgBitrate : maxBitrate;

                detailedFormat = `mp4a.${toHex(objectTypeIndication)}`;
                if (objectTypeIndication === 0x6b || objectTypeIndication === 0x69) {
                  track.codec = 'mp3';
                  track.needsMp3Sniffing = true;
                  // MP3 decodes to 16-bit PCM
                  track.bitsPerSample = 16;
                } else if (objectTypeIndication === 0x40) {
                  // AAC (MPEG-4 Audio): decoded output is 16-bit PCM
                  track.bitsPerSample = 16;
                }

                let remainingInDecConfig = decConfig.length - 13;
                while (remainingInDecConfig > 0) {
                  const childDesc = readDescriptorHeader();
                  remainingInDecConfig -= childDesc.headerSize + childDesc.length;

                  if (childDesc.tag === 0x05 && (await ensureBytes(childDesc.length))) {
                    // DecoderSpecificInfo (AudioSpecificConfig for AAC)
                    const ascData = buffer.slice(bufferOffset, bufferOffset + childDesc.length);
                    const br = new BitReader(ascData);
                    const ascInfo = parseAudioSpecificConfig(br);

                    if (ascInfo.channelCount) track.channelCount = ascInfo.channelCount;
                    if (ascInfo.sampleRate) track.sampleRate = ascInfo.sampleRate;
                    detailedFormat += `.${toHex(ascInfo.audioObjectType)}`;

                    // AAC: set bits per sample (decoded output is 16-bit PCM) and profile
                    if (objectTypeIndication === 0x40) {
                      track.bitsPerSample = 16;
                      const profileName = getAacProfileName(ascInfo.audioObjectType);
                      if (profileName) track.profile = profileName;
                    }
                    await skip(childDesc.length);
                  } else {
                    await skip(childDesc.length);
                  }
                }
              };

              while (remainingInMp4a >= 8) {
                if (!(await ensureBytes(8))) break;
                const subAtomStart = offset;
                const subAtomSize = readUInt32BE();
                if (subAtomSize < 8 || subAtomSize > remainingInMp4a) break;
                const subAtomType = readString(4);

                if (subAtomType === ATOM_ESDS) {
                  await parseEsds(subAtomSize);
                } else if (subAtomType === 'wave') {
                  // recurse into wave atom
                  let remainingInWave = subAtomSize - 8;
                  while (remainingInWave >= 8) {
                    if (!(await ensureBytes(8))) break;
                    const waveSubStart = offset;
                    const waveSubSize = readUInt32BE();
                    if (waveSubSize < 8 || waveSubSize > remainingInWave) break;
                    const waveSubtype = readString(4);

                    if (waveSubtype === ATOM_ESDS) {
                      await parseEsds(waveSubSize);
                    } else {
                      const parsedWaveSub = offset - waveSubStart;
                      if (parsedWaveSub < waveSubSize) await skip(waveSubSize - parsedWaveSub);
                    }
                    remainingInWave -= waveSubSize;
                  }
                }

                const parsedSubAtom = offset - subAtomStart;
                if (parsedSubAtom < subAtomSize) {
                  await skip(subAtomSize - parsedSubAtom);
                }
                remainingInMp4a -= subAtomSize;
              }
              const audioCodec = findAudioCodec(detailedFormat);
              track.codec = audioCodec ? audioCodec.code : detailedFormat;
              track.codecDetail = detailedFormat;
            }

            const parsedEntry = offset - entryStart;
            await skip(entrySize - parsedEntry);
          }

          const parsedSoFar = offset - atomStart;
          if (parsedSoFar < atomSize) await skip(atomSize - parsedSoFar);
          break;
        }

        case ATOM_MVHD: {
          if (!(await ensureBytes(1))) throw new UnsupportedFormatError('EOF');
          const version = readUInt8();
          await skip(3); // flags

          let timeScale = 0;
          let duration = 0;

          if (version === 1) {
            await skip(16);
            if (!(await ensureBytes(12))) throw new UnsupportedFormatError('EOF');
            timeScale = readUInt32BE();
            const durHigh = readUInt32BE();
            const durLow = readUInt32BE();
            // All bits set means that the duration is unknown
            duration = durHigh === 0xffffffff && durLow === 0xffffffff ? 0 : durHigh * 0x100000000 + durLow;
          } else {
            await skip(8);
            if (!(await ensureBytes(8))) throw new UnsupportedFormatError('EOF');
            timeScale = readUInt32BE();
            duration = readUInt32BE();
            // All bits set means that the duration is unknown
            if (duration === 0xffffffff) duration = 0;
          }

          if (timeScale > 0) mediaInfo.durationInSeconds = duration / timeScale;

          const parsedSoFar = offset - atomStart;
          if (parsedSoFar < atomSize) await skip(atomSize - parsedSoFar);
          break;
        }

        default: {
          // Unknown atom, just skip
          const parsedSoFar = offset - atomStart;
          if (atomSize === Infinity) {
            await skip(Infinity);
          } else {
            const remaining = atomSize - parsedSoFar;
            if (remaining > 0) {
              await skip(remaining);
            }
          }
          break;
        }
      }
    }

    // Deferred MP3 sniffing logic:
    // If mdat was encountered before moov, we used the buffered initial data to
    // find the first MP3 sample and determine the actual channel count.
    if (mdatInitialData) {
      for (const track of tracks) {
        if (!(track.codec === 'mp3' && !track.mp3Sniffed && track.stco && track.stco.length > 0)) {
          continue;
        }

        const firstSampleOffset = track.stco[0];
        if (firstSampleOffset < mdatInitialDataOffset || firstSampleOffset >= mdatInitialDataOffset + mdatInitialData.length) {
          continue;
        }

        const bufferStart = firstSampleOffset - mdatInitialDataOffset;
        if (bufferStart + 10 > mdatInitialData.length) {
          continue;
        }

        try {
          const mp3Header = mdatInitialData.slice(bufferStart, bufferStart + 10);
          const mp3Info = parseMP3Header(mp3Header);
          track.channelCount = mp3Info.channelCount;
          if (!track.sampleRate || track.sampleRate === 0) track.sampleRate = mp3Info.sampleRate;
          track.mp3Sniffed = true;
        } catch {
          // Ignore
        }
      }
    }

    /**
     * Reads the only sample of a timecode track, which is the number of the first frame.
     * @param track The timecode track
     * @returns The timecode, or undefined if it can't be read
     */
    const readTimecode = async (track: TrackContext): Promise<string | undefined> => {
      const sampleOffset = (track.stco ?? track.co64)?.[0];
      if (sampleOffset === undefined || !track.timecodeFormat) return undefined;
      let sample: Uint8Array | undefined;
      if (randomAccess) {
        sample = await randomAccess.read(sampleOffset, 4);
      } else if (mdatInitialData && sampleOffset >= mdatInitialDataOffset && sampleOffset + 4 <= mdatInitialDataOffset + mdatInitialData.length) {
        sample = mdatInitialData.subarray(sampleOffset - mdatInitialDataOffset);
      } else if (sampleOffset >= offset && sampleOffset - offset <= MAX_BYTES_TO_READ_AHEAD_FOR_TIMECODE) {
        try {
          await skip(sampleOffset - offset);
          if (await ensureBytes(4)) sample = buffer.subarray(bufferOffset, bufferOffset + 4);
        } catch (error) {
          // Everything else is known already, so neither a limit nor a truncated file should make it fail
          const { isMaxBytesExceededError, isUnsupportedFormatError } = error as ParsingError;
          if (!isMaxBytesExceededError && !isUnsupportedFormatError) throw error;
        }
      }
      return sample && formatTimecode(readUInt32BE_bin(sample, 0), track.timecodeFormat.framesPerSecond, track.timecodeFormat.dropFrame);
    };

    const bytesRead = offset - bytesSkippedBySeeking;
    if (!options?.onSamples) {
      const timecodeTracks = tracks.filter((t) => t.type === 'timecode');
      const isForVideo = ({ trackId }: TrackContext) => tracks.some((t) => t.type === 'video' && t.timecodeTrackIds?.includes(trackId!));
      const timecodeTrack = timecodeTracks.find((t) => isForVideo(t)) ?? timecodeTracks[0];
      const timecode = (timecodeTrack && (await readTimecode(timecodeTrack))) ?? metadataTimecode;
      if (timecode) mediaInfo.timecode = timecode;
    }

    // Process tracks into mediaInfo
    mediaInfo.videoStreams = tracks
      .filter((t) => t.type === 'video')
      .map((t) => ({
        id: t.id,
        codec: t.codec as any,
        codecDetail: t.codecDetail,
        width: t.width || undefined,
        height: t.height || undefined,
        bitrate: t.bitrate || (t.totalBytes && t.duration ? Math.round((t.totalBytes * 8) / t.duration) : undefined),
        fps: t.sampleCount && t.duration ? t.sampleCount / t.duration : undefined,
        durationInSeconds: t.duration || mediaInfo.durationInSeconds,
      }));

    mediaInfo.audioStreams = tracks
      .filter((t) => t.type === 'audio')
      .map((t) => {
        const audioStream: Mp4AudioStreamInfo = {
          id: t.id,
          codec: t.codec as AudioCodecType,
          codecDetail: t.codecDetail,
          channelCount: t.channelCount || undefined,
          sampleRate: t.sampleRate || undefined,
          bitsPerSample: t.bitsPerSample || undefined,
          bitrate: t.bitrate || (t.totalBytes && t.duration ? Math.round((t.totalBytes * 8) / t.duration) : undefined),
          durationInSeconds: t.duration || mediaInfo.durationInSeconds,
          ...(t.profile && { profile: t.profile }),
        };

        // Include sample tables if requested
        if (options?.sampleTableInfo && (t.stco || t.co64) && t.stsz && t.stsc && t.stts) {
          const chunkOffsets = (t.stco || t.co64)!;
          const sampleSizes = t.stsz!.sampleSize === 0 ? t.stsz!.entries : Array.from({ length: t.stsz!.sampleCount }, () => t.stsz!.sampleSize);

          audioStream.sampleTableInfo = {
            chunkOffsets,
            sampleSizes,
            sampleToChunk: t.stsc,
            timeToSample: t.stts,
            mdatStart,
            mdatSize,
          };
        }

        return audioStream;
      });

    return { ...mediaInfo, bytesRead };
  } finally {
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
