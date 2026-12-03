// Windows' Western encoding (code page 1252): Latin-1, with quotes, dashes
// and a few letters in the places 0x80 to 0x9F that Latin-1 leaves to
// control characters. Decoded here rather than by TextDecoder, as some
// versions of Node read "windows-1252" as plain Latin-1 and turn those
// quotes into control characters. Pure: both processes and tests load it.

/** What each byte from 0x80 to 0x9F stands for; the five Windows leaves
 *  unused stay as they are, as browsers read them. */
const HIGH = [
  0x20ac, 0x81, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030,
  0x0160, 0x2039, 0x0152, 0x8d, 0x017d, 0x8f, 0x90, 0x2018, 0x2019, 0x201c,
  0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x9d,
  0x017e, 0x0178,
];

/** `bytes` read as Windows' Western encoding. */
export function decodeWindows1252(bytes: Uint8Array): string {
  const parts: string[] = [];
  // In slices, so a long file never needs one huge argument list.
  for (let start = 0; start < bytes.length; start += 8192) {
    const codes = Array.from(bytes.subarray(start, start + 8192), (byte) =>
      byte >= 0x80 && byte <= 0x9f ? HIGH[byte - 0x80] : byte,
    );
    parts.push(String.fromCharCode(...codes));
  }
  return parts.join('');
}
