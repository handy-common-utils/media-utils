#!/bin/bash
# Creates the timecode_* files in test/sample-media-files, which have timecode in different places.
# They are in git, so this is only needed for changing them. Needs ffmpeg and python3.
set -euo pipefail
cd "$(dirname "$0")/sample-media-files"

# usage: create <file> <frame rate> <ffmpeg output options...>
create() {
  local file=$1 rate=$2
  shift 2
  ffmpeg -v error -y -f lavfi -i "testsrc=s=64x64:d=0.4:r=$rate" -f lavfi -i sine=d=0.4:r=48000 -map_metadata -1 -fflags +bitexact "$@" "timecode_$file"
}
h264=(-c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac)
mpeg2=(-c:v mpeg2video -c:a pcm_s16le)

# Timecode track, with moov after and before the media data
create track-25.mov 25 "${h264[@]}" -timecode 10:00:00:00
create track-23.976.mov 24000/1001 "${h264[@]}" -timecode 00:59:50:12
create track-29.97df-moov-first.mov 30000/1001 "${h264[@]}" -movflags +faststart -timecode "01:01:00;02"
create track-50.mov 50 "${h264[@]}" -timecode 09:59:59:49
create track-59.94df.mov 60000/1001 "${h264[@]}" -timecode "10:10:00;05"
create track-29.97ndf.mp4 30000/1001 "${h264[@]}" -timecode 01:00:00:00
# Metadata key
create key.mov 25 "${h264[@]}" -write_tmcd 0 -movflags use_metadata_tags -metadata timecode=03:00:00:00
create key.mp4 25 "${h264[@]}" -write_tmcd 0 -movflags use_metadata_tags -metadata timecode=03:30:00:00
# Material package
create material-25.mxf 25 "${mpeg2[@]}" -timecode 10:00:00:00
create material-29.97df.mxf 30000/1001 "${mpeg2[@]}" -timecode "00:59:59;28"
# Tags
create tag-file.mkv 25 "${h264[@]}" -metadata timecode=05:00:00:00
create tag-stream.mkv 25 "${h264[@]}" -metadata timecode=05:00:00:00 -metadata:s:v timecode=06:00:00:00
create info.avi 25 -c:v mpeg4 -c:a pcm_s16le -metadata timecode=07:00:00:00
create info.wav 25 -vn -c:a pcm_s16le -metadata "timecode=08:00:00;00"

# Tape as the physical source, with the video starting 250 frames after the start of the tape
ffmpeg -v error -y -f lavfi -i testsrc=s=1280x720:r=25 -frames:v 1 -c:v dnxhd -b:v 60M -pix_fmt yuv422p -fflags +bitexact \
  -f mxf_opatom -timecode 04:00:00:00 -metadata reel_name=TAPE1 timecode_tape.mxf

python3 - <<'PYTHON'
import re

# ffmpeg can't write a start position. Change it in the source clips that refer to the tape.
name = 'timecode_tape.mxf'
data = bytearray(open(name, 'rb').read())
prefix = bytes.fromhex('060e2b34025301010d0101010101')
packages, clips = [], []
for match in re.finditer(re.escape(prefix), data):
    kind, position = data[match.end()], match.end() + 2
    size, position = data[position], position + 1
    if size & 0x80:
        count = size & 0x7F
        size, position = int.from_bytes(data[position:position + count], 'big'), position + count
    end, properties = position + size, {}
    if kind not in (0x11, 0x37):
        continue
    while position < end:
        tag, length = int.from_bytes(data[position:position + 2], 'big'), int.from_bytes(data[position + 2:position + 4], 'big')
        properties[tag] = (position + 4, length)
        position += 4 + length
    if kind == 0x37 and 0x4401 in properties:
        start, length = properties[0x4401]
        packages.append(bytes(data[start:start + length]))
    if kind == 0x11 and 0x1101 in properties:
        clips.append(properties)
changed = 0
for clip in clips:
    start, length = clip[0x1101]
    # The tape is the package written last
    if bytes(data[start:start + length]) == packages[-1]:
        position, length = clip[0x1201]
        data[position:position + length] = (250).to_bytes(8, 'big')
        changed += 1
assert changed > 0
open(name, 'wb').write(data)

# Move the tags to the end of the file, which is where other tools than ffmpeg write them
data = open('timecode_tag-stream.mkv', 'rb').read()
tags_id, void = bytes.fromhex('1254c367'), 0xEC
def read_size(position):
    width = 9 - data[position].bit_length()
    return int.from_bytes(data[position:position + width], 'big') & ((1 << (7 * width)) - 1), width
segment = data.index(bytes.fromhex('18538067')) + 4
segment_size, width = read_size(segment)
segment_start = segment + width
seek = data.index(bytes.fromhex('53ab84') + tags_id)
# SeekID (7 bytes) is followed by SeekPosition (ID of 2 bytes, size of 1 byte, value)
length = data[seek + 9] & 0x7F
old = segment_start + int.from_bytes(data[seek + 10:seek + 10 + length], 'big')
assert data[old:old + 4] == tags_id
size, width = read_size(old + 4)
total = 4 + width + size
tags = data[old:old + total]
result = bytearray(data)
result[old:old + total] = bytes([void, 0x40 | (total - 3) >> 8, (total - 3) & 0xFF]) + bytes(total - 3)
new = len(result) - segment_start
result[seek + 10:seek + 10 + length] = new.to_bytes(length, 'big')
result += tags
width = segment_start - segment
result[segment:segment_start] = ((segment_size + total) | (1 << (7 * width))).to_bytes(width, 'big')
open('timecode_tag-at-end.mkv', 'wb').write(result)
PYTHON
