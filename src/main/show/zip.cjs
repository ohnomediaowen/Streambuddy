// Minimal ZIP writer/reader for show packages (no dependencies).
// Writes uncompressed ("stored") entries, since audio and video are already compressed.
// Reads stored and deflated entries, so packages re-zipped by Finder or Explorer still open.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crcUpdate(crc, buf) {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function crcOfFile(file) {
  let crc = 0;
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1 << 20 })) crc = crcUpdate(crc, chunk);
  return crc;
}

function dosTime(d = new Date()) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

const LIMIT = 0xffffffff;

// entries: [{ name: 'Show.cueline', data: Buffer } | { name: 'Media/a.wav', file: '/abs/a.wav' }]
async function writeZip(dest, entries, onProgress = () => {}) {
  const tmp = `${dest}.part`;
  const out = await fsp.open(tmp, 'w');
  let offset = 0;
  const central = [];
  const { time, date } = dosTime();
  const write = async (buf) => { await out.write(buf, 0, buf.length, offset); offset += buf.length; };
  try {
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const nameBuf = Buffer.from(e.name.replace(/\\/g, '/'), 'utf8');
      let size;
      let crc;
      if (e.data) { size = e.data.length; crc = crcUpdate(0, e.data); } else {
        size = (await fsp.stat(e.file)).size;
        if (size >= LIMIT || offset >= LIMIT) throw new Error(`${path.basename(e.file)} is too large for a show package (4 GB limit). Copy the show folder instead.`);
        crc = await crcOfFile(e.file);
      }
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0x0800, 6); // UTF-8 names
      local.writeUInt16LE(0, 8); // stored
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(date, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(size, 18);
      local.writeUInt32LE(size, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      local.writeUInt16LE(0, 28);
      const headerOffset = offset;
      await write(local);
      await write(nameBuf);
      if (e.data) await write(e.data);
      else {
        for await (const chunk of fs.createReadStream(e.file, { highWaterMark: 1 << 20 })) await write(chunk);
      }
      central.push({ nameBuf, crc, size, headerOffset });
      onProgress(i + 1, entries.length);
    }
    const cdStart = offset;
    for (const c of central) {
      const h = Buffer.alloc(46);
      h.writeUInt32LE(0x02014b50, 0);
      h.writeUInt16LE(20, 4);
      h.writeUInt16LE(20, 6);
      h.writeUInt16LE(0x0800, 8);
      h.writeUInt16LE(0, 10);
      h.writeUInt16LE(time, 12);
      h.writeUInt16LE(date, 14);
      h.writeUInt32LE(c.crc, 16);
      h.writeUInt32LE(c.size, 20);
      h.writeUInt32LE(c.size, 24);
      h.writeUInt16LE(c.nameBuf.length, 28);
      h.writeUInt32LE(c.headerOffset, 42);
      await write(h);
      await write(c.nameBuf);
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(central.length, 8);
    end.writeUInt16LE(central.length, 10);
    end.writeUInt32LE(offset - cdStart, 12);
    end.writeUInt32LE(cdStart, 16);
    await write(end);
  } catch (err) {
    await out.close();
    await fsp.rm(tmp, { force: true });
    throw err;
  }
  await out.close();
  await fsp.rename(tmp, dest);
}

async function readEntries(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const size = (await fh.stat()).size;
    const tailLen = Math.min(size, 65557);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('This is not a zip file.');
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);
    const entries = [];
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('The zip file is damaged.');
      const method = cd.readUInt16LE(p + 10);
      const csize = cd.readUInt32LE(p + 20);
      const usize = cd.readUInt32LE(p + 24);
      const nlen = cd.readUInt16LE(p + 28);
      const xlen = cd.readUInt16LE(p + 30);
      const clen = cd.readUInt16LE(p + 32);
      const lho = cd.readUInt32LE(p + 42);
      const name = cd.toString('utf8', p + 46, p + 46 + nlen);
      entries.push({ name, method, csize, usize, lho });
      p += 46 + nlen + xlen + clen;
    }
    for (const e of entries) {
      const lh = Buffer.alloc(30);
      await fh.read(lh, 0, 30, e.lho);
      e.dataStart = e.lho + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
    }
    return entries;
  } finally {
    await fh.close();
  }
}

// Extracts into destDir; refuses paths that would escape it.
async function extractZip(file, destDir, onProgress = () => {}) {
  const entries = await readEntries(file);
  const root = path.resolve(destDir);
  let n = 0;
  for (const e of entries) {
    n++;
    if (e.name.endsWith('/') || e.name.startsWith('__MACOSX/') || path.basename(e.name) === '.DS_Store') continue;
    const target = path.resolve(root, e.name);
    if (!target.startsWith(root + path.sep)) throw new Error(`Unsafe path in package: ${e.name}`);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    if (e.csize === 0) { await fsp.writeFile(target, ''); continue; }
    const src = fs.createReadStream(file, { start: e.dataStart, end: e.dataStart + e.csize - 1 });
    if (e.method === 0) await pipeline(src, fs.createWriteStream(target));
    else if (e.method === 8) await pipeline(src, zlib.createInflateRaw(), fs.createWriteStream(target));
    else throw new Error(`Unsupported compression in package for ${e.name}`);
    onProgress(n, entries.length);
  }
  return entries.map((e) => e.name);
}

module.exports = { writeZip, extractZip, readEntries };
