'use strict';
require('./fonts')();
const sharp = require('sharp');
const esc = s => String(s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Fit long names across lines so they never overflow the card.
function wrap(text, maxChars) {
  const words = String(text).split(/\s+/); const lines = []; let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > maxChars && cur) { lines.push(cur); cur = w; } else cur = (cur + ' ' + w).trim();
  }
  if (cur) lines.push(cur);
  // Never drop words: if it needs more than 3 lines, allow longer lines (font shrinks to fit).
  return lines.length > 3 ? wrap(text, maxChars + 4) : lines;
}

async function titleCard({ width, height, title, subtitle, kicker, out }) {
  const lines = wrap(title, Math.max(12, Math.floor(width / 46)));
  // Size by the tighter of width/height so wide, short headers and tall cards both fit
  // the whole block (kicker + title lines + subtitle).
  const longest = Math.max(...lines.map(l => l.length), 1);
  const size = Math.round(Math.min(
    width / (lines.length > 1 ? 11 : 9),
    height / (lines.length * 1.15 + 3.6),
    (width * 0.8) / (longest * 0.56)   // longest line must fit inside the frame
  ));
  const startY = height / 2 + size * 0.25 - ((lines.length - 1) * size * 1.15) / 2;
  const tspans = lines.map((l, i) => `<text x="50%" y="${startY + i * size * 1.15}" text-anchor="middle" font-size="${size}" font-family="Gelasio, Georgia, 'DejaVu Serif', serif" fill="#3b2f2a">${esc(l)}</text>`).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="100%" height="100%" fill="#faf5ee"/>
    <rect x="${width * 0.04}" y="${height * 0.03}" width="${width * 0.92}" height="${height * 0.94}" fill="none" stroke="#c9a87c" stroke-width="3"/>
    ${kicker ? `<text x="50%" y="${startY - size * 1.6}" text-anchor="middle" font-size="${size * 0.32}" letter-spacing="${size * 0.08}" font-family="Gelasio, Georgia, 'DejaVu Serif', serif" fill="#a07f52">${esc(kicker.toUpperCase())}</text>` : ''}
    ${tspans}
    ${subtitle ? `<text x="50%" y="${startY + (lines.length - 1) * size * 1.15 + size * 1.1}" text-anchor="middle" font-size="${size * 0.36}" font-family="Gelasio, Georgia, 'DejaVu Serif', serif" fill="#7a6a5f">${esc(subtitle)}</text>` : ''}
  </svg>`;
  const img = sharp(Buffer.from(svg)).jpeg({ quality: 92 });
  if (out) await img.toFile(out); else return img.toBuffer();
}
module.exports = { titleCard, esc };
