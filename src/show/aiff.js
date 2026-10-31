// Minimal AIFF / AIFF-C reader (Chromium can't decode AIFF natively).
// Supports uncompressed PCM 8/16/24/32-bit (big or little endian 'sowt') and 32/64-bit float.

export function looksLikeAiff(ab) {
  if (ab.byteLength < 12) return false;
  const v = new DataView(ab);
  const id = fourcc(v, 0);
  const form = fourcc(v, 8);
  return id === 'FORM' && (form === 'AIFF' || form === 'AIFC');
}

function fourcc(v, o) {
  return String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
}

// IEEE 754 80-bit extended precision (sample rate field).
function readExtended(v, o) {
  const expon = v.getUint16(o) & 0x7fff;
  const sign = v.getUint16(o) & 0x8000 ? -1 : 1;
  const hi = v.getUint32(o + 2);
  const lo = v.getUint32(o + 6);
  if (expon === 0 && hi === 0 && lo === 0) return 0;
  const mant = hi * 2 ** 32 + lo;
  return sign * mant * 2 ** (expon - 16383 - 63);
}

export function decodeAiff(ab) {
  const v = new DataView(ab);
  const isAifc = fourcc(v, 8) === 'AIFC';
  let off = 12;
  let comm = null;
  let ssnd = null;
  while (off + 8 <= v.byteLength) {
    const id = fourcc(v, off);
    const size = v.getUint32(off + 4);
    const body = off + 8;
    if (id === 'COMM') {
      comm = {
        channels: v.getInt16(body),
        frames: v.getUint32(body + 2),
        bits: v.getInt16(body + 6),
        rate: readExtended(v, body + 8),
        compression: isAifc && size >= 22 ? fourcc(v, body + 18) : 'NONE',
      };
    } else if (id === 'SSND') {
      const dataOffset = v.getUint32(body);
      ssnd = { start: body + 8 + dataOffset, end: Math.min(v.byteLength, body + size) };
    }
    off = body + size + (size % 2);
  }
  if (!comm || !ssnd) throw new Error('Unable to decode: AIFF file is missing audio data');
  const comp = comm.compression.toLowerCase();
  let little = false;
  let float = false;
  if (comp === 'sowt') little = true;
  else if (comp === 'fl32' || comp === 'fl64') float = true;
  else if (comp !== 'none' && comp !== 'twos' && comp !== 'in24' && comp !== 'in32') {
    throw new Error(`Unable to decode: compressed AIFF-C (${comm.compression}) isn't supported`);
  }
  const bits = comp === 'fl64' ? 64 : comp === 'fl32' ? 32 : comm.bits;
  const bytes = Math.ceil(bits / 8);
  const frameSize = bytes * comm.channels;
  const frames = Math.min(comm.frames, Math.floor((ssnd.end - ssnd.start) / frameSize));
  const data = [];
  for (let c = 0; c < comm.channels; c++) data.push(new Float32Array(frames));
  let p = ssnd.start;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < comm.channels; c++) {
      let s;
      if (float) {
        s = bytes === 8 ? v.getFloat64(p, little) : v.getFloat32(p, little);
      } else if (bytes === 1) {
        s = v.getInt8(p) / 128;
      } else if (bytes === 2) {
        s = v.getInt16(p, little) / 32768;
      } else if (bytes === 3) {
        const b0 = v.getUint8(p); const b1 = v.getUint8(p + 1); const b2 = v.getUint8(p + 2);
        let x = little ? (b2 << 16) | (b1 << 8) | b0 : (b0 << 16) | (b1 << 8) | b2;
        if (x & 0x800000) x -= 0x1000000;
        s = x / 8388608;
      } else {
        s = v.getInt32(p, little) / 2147483648;
      }
      data[c][i] = s;
      p += bytes;
    }
  }
  return { sampleRate: comm.rate, channels: data, frames };
}

export function parseAiff(ab, ctx) {
  const d = decodeAiff(ab);
  const buf = ctx.createBuffer(d.channels.length, Math.max(1, d.frames), d.sampleRate);
  d.channels.forEach((ch, i) => buf.copyToChannel(ch, i));
  return buf;
}
