// Copy Neon pictures the live board still points at into media/, named by
// their contents, and write promoted-board.json with the site address of each.
//
//   node scripts/mirror-media.mjs
//
// It does not change the online board and it does not commit anything.
// After it finishes: commit the new files in media/, push to main, then in
// the editor choose Import a file, pick promoted-board.json, and Save.
// Screens then load those pictures from this site instead of Neon.
//
// A new upload still goes to Neon first, so a picture can show before anyone
// runs this. Each device keeps that file after the first download. This step
// is only so the monthly Neon transfer stops including it.

import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { anonymousToken, readBoard } from '../js/cloud.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const mediaDir = join(root, 'media');
const outFile = join(root, 'promoted-board.json');
const host = 'br-winter-morning-beywmp3z.storage.c-9.us-east-2.aws.neon.tech';

const signatures = [
  ['image/jpeg', 'jpg', 'ffd8ff'], ['image/png', 'png', '89504e47'],
  ['image/gif', 'gif', '47494638'], ['application/pdf', 'pdf', '255044462d'],
  ['video/webm', 'webm', '1a45dfa3'],
].map(([type, ext, hex]) => ({ type, ext, magic: Buffer.from(hex, 'hex') }));

export function verifyMediaBytes(buf, contentType) {
  if (/^\s*<(?:svg|\?xml|html|!doctype|script)/i.test(buf.toString('utf8', 0, 128))) return null;
  let match = signatures.find(({ magic }) => buf.subarray(0, magic.length).equals(magic));
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    match = { type: 'image/webp', ext: 'webp' };
  } else if (buf.toString('latin1', 4, 8) === 'ftyp') {
    const brand = buf.toString('latin1', 8, 12);
    if (['avif', 'avis'].includes(brand)) match = { type: 'image/avif', ext: 'avif' };
    else if (brand === 'qt  ') match = { type: 'video/quicktime', ext: 'mov' };
    else if (/^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |dash)$/.test(brand)) match = { type: 'video/mp4', ext: 'mp4' };
  }
  if (!match || (contentType != null && contentType.split(';')[0].trim().toLowerCase() !== match.type)) return null;
  return match.ext;
}

async function main() {
  const token = await anonymousToken();
  const row = await readBoard(token);
  if (!row?.config) {
    console.error('The online board could not be read.');
    process.exit(1);
  }

  let text = JSON.stringify(row.config);
  const urls = [...new Set(text.match(/https?:\/\/[^"\\\s]+/g) || [])].filter((url) => {
    try { return new URL(url).hostname === host; } catch { return false; }
  });

  await mkdir(mediaDir, { recursive: true });
  let bytes = 0;
  for (const url of urls) {
    const response = await fetch(url);
    if (!response.ok) {
      console.error(`Skipped ${response.status} ${url}`);
      continue;
    }
    const buf = Buffer.from(await response.arrayBuffer());
    const ext = verifyMediaBytes(buf, response.headers.get('content-type'));
    if (!ext) {
      console.error(`Skipped unverified media: ${url}`);
      continue;
    }
    const hash = createHash('sha256').update(buf).digest('hex').slice(0, 16);
    const name = `${hash}.${ext}`;
    await writeFile(join(mediaDir, name), buf);
    text = text.split(url).join(`https://akronrabbi.github.io/shul-display/media/${name}`);
    bytes += buf.length;
    console.log(`${name}  ${buf.length}  ${url.split('/').pop()}`);
  }

  await writeFile(outFile, JSON.stringify(JSON.parse(text), null, 2));
  console.log(`Wrote ${urls.length} picture${urls.length === 1 ? '' : 's'} (${bytes} bytes) and ${outFile}`);
  console.log('Next: commit media/, push, then Import promoted-board.json in the editor and Save.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
