'use strict';
// librsvg (used by sharp for the title cards) finds fonts via fontconfig. Serverless
// machines have no system fonts, so we ship one and point fontconfig at it.
const fs = require('fs');
const os = require('os');
const path = require('path');
let done = false;
module.exports = function setupFonts() {
  if (done) return; done = true;
  try {
    const dir = path.join(os.tmpdir(), 'wm-fontconfig');
    fs.mkdirSync(dir, { recursive: true });
    const fonts = path.join(__dirname, '..', 'fonts');
    fs.writeFileSync(path.join(dir, 'fonts.conf'),
      `<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd"><fontconfig><dir>${fonts}</dir><cachedir>${dir}/cache</cachedir></fontconfig>`);
    process.env.FONTCONFIG_PATH = dir;
    process.env.FONTCONFIG_FILE = path.join(dir, 'fonts.conf');
  } catch (e) { console.warn('font setup failed', e.message); }
};
