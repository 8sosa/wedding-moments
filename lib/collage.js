'use strict';
const sharp = require('sharp');
const { titleCard } = require('./cards');

const pickEven = (arr, n) => arr.length <= n ? arr : Array.from({ length: n }, (_, i) => arr[Math.floor(i * arr.length / n)]);

// Grid collage with a title header. `items` = [{ load: async () => Buffer }]. Returns a JPEG Buffer.
async function buildCollage({ items, max, title, subtitle }) {
  const chosen = pickEven(items, max);
  const n = chosen.length;
  const cols = n <= 4 ? 2 : n <= 9 ? 3 : n <= 20 ? 4 : n <= 35 ? 5 : 6;
  const rows = Math.ceil(n / cols);
  const W = 3000, margin = 70, gap = 18, headerH = 460;
  const tile = Math.floor((W - margin * 2 - gap * (cols - 1)) / cols);
  const H = headerH + margin + rows * tile + (rows - 1) * gap + margin;

  const header = await titleCard({ width: W, height: headerH + 40, title, subtitle, kicker: 'Our wedding' });
  const layers = [{ input: header, left: 0, top: 0 }];
  // a few at a time so memory stays small on serverless
  const tiles = new Array(n);
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < n) {
      const i = next++;
      const buf = await chosen[i].load();
      tiles[i] = await sharp(buf).rotate().resize(tile, tile, { fit: 'cover', position: 'attention' }).jpeg({ quality: 88 }).toBuffer();
    }
  }));
  tiles.forEach((buf, i) => {
    const r = Math.floor(i / cols), c = i % cols;
    const inRow = r === rows - 1 ? n - r * cols : cols;
    const offset = r === rows - 1 ? Math.floor((cols - inRow) * (tile + gap) / 2) : 0;
    layers.push({ input: buf, left: margin + c * (tile + gap) + offset, top: headerH + margin + r * (tile + gap) });
  });
  return sharp({ create: { width: W, height: H, channels: 3, background: '#faf5ee' } })
    .composite(layers).jpeg({ quality: 90 }).toBuffer();
}
module.exports = { buildCollage };
