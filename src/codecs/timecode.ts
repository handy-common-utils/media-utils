import { readUInt32LE, readUtf8 } from './binary';

/**
 * @param value A number
 * @returns The number with at least two digits
 */
function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Formats a frame number as an SMPTE timecode, in the same way as ffprobe does.
 * @param frameNumber Number of frames since 00:00:00:00
 * @param framesPerSecond Nominal frame rate, which is a whole number, such as 30 for 29.97 fps
 * @param dropFrame Whether it is drop-frame timecode, which skips some frame numbers to keep up with the clock
 * @returns The timecode, such as "10:00:00:00" or "10:00:00;00" (drop-frame),
 *          or undefined if there is no such timecode, for example because drop-frame is not possible at the frame rate
 */
export function formatTimecode(frameNumber: number, framesPerSecond: number, dropFrame: boolean): string | undefined {
  if (!Number.isSafeInteger(frameNumber) || frameNumber < 0 || !Number.isSafeInteger(framesPerSecond) || framesPerSecond < 1) return undefined;
  if (dropFrame && framesPerSecond % 30 !== 0) return undefined;

  let displayed = frameNumber;
  if (dropFrame) {
    // Two frame numbers (at 30 fps) are skipped at the start of every minute, except every tenth minute
    const dropped = (framesPerSecond / 30) * 2;
    const framesPerTenMinutes = (framesPerSecond / 30) * 17982;
    const tens = Math.floor(frameNumber / framesPerTenMinutes);
    const rest = frameNumber % framesPerTenMinutes;
    const framesPerMinute = framesPerSecond * 60 - dropped;
    displayed += 9 * dropped * tens + dropped * Math.max(0, Math.floor((rest - dropped) / framesPerMinute));
  }

  const seconds = Math.floor(displayed / framesPerSecond);
  const time = [Math.floor(seconds / 3600) % 24, Math.floor(seconds / 60) % 60, seconds % 60].map((value) => pad(value)).join(':');
  return `${time}${dropFrame ? ';' : ':'}${pad(displayed % framesPerSecond)}`;
}

/**
 * Checks a timecode that is stored as text in the metadata of a file.
 * @param text The text
 * @returns The timecode without surrounding white spaces, or undefined if the text is not a timecode
 */
export function parseTimecodeText(text: string | undefined): string | undefined {
  // Some files have a null character at the end
  const timecode = text?.replace(/\0.*$/s, '').trim();
  return timecode && /^\d{2}:\d{2}:\d{2}[.:;]\d{2,3}$/.test(timecode) ? timecode : undefined;
}

/**
 * Finds the timecode in the content of a RIFF "INFO" list, which AVI and WAV files can have.
 * @param buffer The buffer
 * @param start Position of the first chunk in the list, which is after "INFO"
 * @param end Position of the end of the list
 * @returns The timecode in the "ISMP" chunk, or undefined if there is none
 */
export function findTimecodeInRiffInfo(buffer: Uint8Array, start: number, end: number): string | undefined {
  let offset = start;
  while (offset + 8 <= Math.min(end, buffer.length)) {
    const size = readUInt32LE(buffer, offset + 4);
    if (readUtf8(buffer, offset, 4) === 'ISMP') {
      return parseTimecodeText(readUtf8(buffer, offset + 8, Math.min(size, end - offset - 8, buffer.length - offset - 8)));
    }
    offset += 8 + size + (size % 2);
  }
  return undefined;
}
