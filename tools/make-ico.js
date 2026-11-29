'use strict';
// Packs the PNG icons into a multi-size Windows icon: assets/icon.ico.
// Usage: node tools/make-ico.js
const fs = require('fs');
const path = require('path');

const SIZES = [16, 32, 48, 64, 128, 256];

function writeIco(assetsDir) {
  const images = SIZES.map((size) => ({
    size,
    data: fs.readFileSync(path.join(assetsDir, `icon-${size}.png`)),
  }));

  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(images.length, 4);

  let offset = header.length;
  images.forEach(({ size, data }, i) => {
    const at = 6 + 16 * i;
    header[at] = size === 256 ? 0 : size; // width, 0 means 256
    header[at + 1] = size === 256 ? 0 : size; // height
    header.writeUInt16LE(1, at + 4); // colour planes
    header.writeUInt16LE(32, at + 6); // bits per pixel
    header.writeUInt32LE(data.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += data.length;
  });

  const file = path.join(assetsDir, 'icon.ico');
  fs.writeFileSync(file, Buffer.concat([header, ...images.map((i) => i.data)]));
  return file;
}

module.exports = { writeIco };

if (require.main === module) {
  console.log('wrote', writeIco(path.join(__dirname, '..', 'assets')));
}
