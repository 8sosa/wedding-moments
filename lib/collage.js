'use strict';
const sharp = require('sharp');
const { titleCard } = require('./cards');

const pickEven = (arr, n) => arr.length <= n ? arr : Array.from({ length: n }, (_, i) => arr[Math.floor(i * arr.length / n)]);

// Clean grid collage with a title header. Tiles are cover-cropped squares.
async function buildCollage({ items, max, title, subtitle, out }) {
  const chosen = pickEven(items, max);
  const n = chosen.length;
  const cols = n <= 4 ? 2 : n <= 9 ? 3 : n <= 20 ? 4 : n <= 35 ? 5 : 6;
  const rows = Math.ceil(n / cols);
  const W = 3000, margin = 70, gap = 18, headerH = 460;
  const tile = Math.floor((W - margin * 2 - gap * (cols - 1)) / cols);
  const H = headerH + margin + rows * tile + (rows - 1) * gap + margin;

  const header = await titleCard({ width: W, height: headerH + 40, title, subtitle, kicker: 'Our wedding' });
  const layers = [{ input: header, left: 0, top: 0 }];
  const tiles = await Promise.all(chosen.map(async (it, i) => ({
    i, buf: await sharp(it.path).rotate().resize(tile, tile, { fit: 'cover', position: 'attention' }).jpeg({ quality: 88 }).toBuffer()
  })));
  for (const t of tiles) {
    const r = Math.floor(t.i / cols), c = t.i % cols;
    // centre a short last row
    const inRow = r === rows - 1 ? n - r * cols : cols;
    const offset = r === rows - 1 ? Math.floor((cols - inRow) * (tile + gap) / 2) : 0;
    layers.push({ input: t.buf, left: margin + c * (tile + gap) + offset, top: headerH + margin + r * (tile + gap) });
  }
  await sharp({ create: { width: W, height: H, channels: 3, background: '#faf5ee' } })
    .composite(layers).jpeg({ quality: 90 }).toFile(out);
}
module.exports = { buildCollage };
