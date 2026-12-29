import { readUInt32LE, readUtf8 } from '../codecs/binary';
import { findTimecodeInRiffInfo } from '../codecs/timecode';
import { mapWaveFormatTagToCodec, parseWaveFormatEx } from '../codecs/waveformatex';
import { GetMediaInfoOptions, GetMediaInfoResult } from '../get-media-info';
import { AudioStreamInfo } from '../media-info';
import { readBeginning, setupGlobalLogger, UnsupportedFormatError } from '../utils';

/**
 * Parses WAV file from a stream and extracts media information.
 * WAV files use RIFF container format with simple header structure.
 *
 * @param stream The input media stream
 * @param options Optional options for the parser
 * @returns Media information without the parser field
 * @throws {UnsupportedFormatError} if the stream is not a valid WAV file
 */
export async function parseWav(stream: ReadableStream<Uint8Array>, options?: GetMediaInfoOptions): Promise<Omit<GetMediaInfoResult, 'parser'>> {
  const logger = setupGlobalLogger(options);
  if (logger.isDebug) logger.debug('Starting parsing WAV');
  const reader = stream.getReader();
  const buffer = await readBeginning(reader);

  if (!buffer || buffer.length < 44) {
    throw new UnsupportedFormatError('Not a WAV file: insufficient data');
  }

  // Check RIFF header
  if (buffer[0] !== 0x52 || buffer[1] !== 0x49 || buffer[2] !== 0x46 || buffer[3] !== 0x46) {
    // "RIFF"
    throw new UnsupportedFormatError('Not a WAV file: missing RIFF header');
  }

  // Check WAVE format
  if (buffer[8] !== 0x57 || buffer[9] !== 0x41 || buffer[10] !== 0x56 || buffer[11] !== 0x45) {
    // "WAVE"
    throw new UnsupportedFormatError('Not a WAV file: missing WAVE format');
  }

  // Find fmt chunk
  let fmtOffset = 12;
  while (fmtOffset < buffer.length - 8) {
    // eslint-disable-next-line unicorn/prefer-code-point
    const chunkId = String.fromCharCode(buffer[fmtOffset], buffer[fmtOffset + 1], buffer[fmtOffset + 2], buffer[fmtOffset + 3]);
    if (chunkId === 'fmt ') {
      break;
    }

    const chunkSize = readUInt32LE(buffer, fmtOffset + 4);
    fmtOffset += 8 + chunkSize;
  }

  if (fmtOffset >= buffer.length - 8) {
    throw new UnsupportedFormatError('Not a WAV file: missing fmt chunk');
  }

  // Parse fmt chunk (must be at least 16 bytes)
  const fmtChunkSize = readUInt32LE(buffer, fmtOffset + 4);
  if (fmtChunkSize < 16 || fmtOffset + 8 + 16 > buffer.length) {
    throw new UnsupportedFormatError('Not a WAV file: invalid fmt chunk');
  }

  const fmtData = buffer.subarray(fmtOffset + 8, fmtOffset + 8 + fmtChunkSize);

  // Parse WAVEFORMATEX structure using the shared utility
  const { format } = parseWaveFormatEx(fmtData, 0, fmtChunkSize);

  const audioFormat = format.formatTag;
  const channelCount = format.channels;
  const sampleRate = format.samplesPerSec;
  const byteRate = format.avgBytesPerSec;
  const blockAlign = format.blockAlign;
  const bitsPerSample = format.bitsPerSample;
  const samplesPerBlock = format.adpcmDetails?.samplesPerBlock;

  // Map format tag to codec using the shared utility
  const { codec, codecDetail } = mapWaveFormatTagToCodec(audioFormat, bitsPerSample);

  // Find data chunk to calculate duration
  let dataOffset = fmtOffset + 8 + fmtChunkSize;
  let dataSize = 0;

  while (dataOffset < buffer.length - 8) {
    // eslint-disable-next-line unicorn/prefer-code-point
    const chunkId = String.fromCharCode(buffer[dataOffset], buffer[dataOffset + 1], buffer[dataOffset + 2], buffer[dataOffset + 3]);
    const chunkSize = readUInt32LE(buffer, dataOffset + 4);

    if (chunkId === 'data') {
      dataSize = chunkSize;
      break;
    }

    dataOffset += 8 + chunkSize;
  }

  // Calculate duration
  const durationInSeconds = byteRate > 0 ? dataSize / byteRate : undefined;

  const audioStream: AudioStreamInfo = {
    id: 1,
    codec: codec as any,
    codecDetail,
    channelCount,
    sampleRate,
    bitrate: byteRate * 8,
    bitsPerSample,
    durationInSeconds,
    // Expose codec-specific details (STREAM LEVEL properties)
    codecDetails: {
      formatTag: audioFormat,
      blockAlign,
      samplesPerBlock,
    },
  };

  let timecode: string | undefined;
  for (let offset = 12; !timecode && offset + 12 <= buffer.length;) {
    const chunkSize = readUInt32LE(buffer, offset + 4);
    if (readUtf8(buffer, offset, 4) === 'LIST' && readUtf8(buffer, offset + 8, 4) === 'INFO') {
      timecode = findTimecodeInRiffInfo(buffer, offset + 12, offset + 8 + chunkSize);
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }

  return {
    container: 'wav',
    containerDetail: 'wav',
    durationInSeconds,
    ...(timecode && { timecode }),
    videoStreams: [],
    audioStreams: [audioStream],
    bytesRead: buffer.length,
  };
}
