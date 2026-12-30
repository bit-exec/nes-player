import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const www = path.join(root, 'www');
const files = ['index.html', 'style.css', 'app.js'];
const requiredVendor = [
  'nostalgist.esm.js',
  'fceumm_libretro.js',
  'fceumm_libretro.wasm',
  'peerjs.min.js',
  'qrcode.esm.js',
  'dijkstrajs.esm.js',
];

fs.rmSync(www, { recursive: true, force: true });
fs.mkdirSync(path.join(www, 'vendor'), { recursive: true });

for (const file of files) {
  const src = path.join(root, file);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required file: ${file}`);
  }
  fs.copyFileSync(src, path.join(www, file));
}

const vendorSrc = path.join(root, 'vendor');
if (!fs.existsSync(vendorSrc)) {
  throw new Error('Missing vendor/ directory with offline runtime assets.');
}

for (const asset of requiredVendor) {
  const src = path.join(vendorSrc, asset);
  if (!fs.existsSync(src) || fs.statSync(src).size === 0) {
    throw new Error(`Missing or empty offline vendor asset: vendor/${asset}`);
  }
  fs.copyFileSync(src, path.join(www, 'vendor', asset));
}

console.log('Synced web assets and offline vendor runtime into www/:');
for (const asset of requiredVendor) {
  const size = fs.statSync(path.join(www, 'vendor', asset)).size;
  console.log(`  - www/vendor/${asset} (${(size / 1024).toFixed(1)} KB)`);
}
