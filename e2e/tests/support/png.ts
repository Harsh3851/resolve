import { crc32, deflateSync } from 'node:zlib';

/**
 * A real, decodable RGB PNG of `width` x `height` with a diagonal two-colour gradient and a
 * frame, so thumbnails and the viewer show something recognisable (a 1x1 pixel proves nothing
 * about aspect ratio or fitting). Pure Node: zlib for the IDAT stream and the chunk CRCs.
 */
export function gradientPng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // colour type: RGB
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    rows[row] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const t = (x / width + y / height) / 2;
      const frame = x < 4 || y < 4 || x >= width - 4 || y >= height - 4;
      const at = row + 1 + x * 3;
      rows[at] = frame ? 15 : Math.round(20 + 200 * t);
      rows[at + 1] = frame ? 118 : Math.round(120 - 60 * t);
      rows[at + 2] = frame ? 110 : Math.round(200 - 120 * t);
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
