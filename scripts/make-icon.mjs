// Renders Sweep's icon: a rounded gradient tile with sparkles. Writes images/icon.png (256 px,
// the Orca plugin icon) and windows/sweep.ico (16–256 px, the Explorer menu icon).
//   node scripts/make-icon.mjs
import { writeFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'

const SS = 4 // supersamples per axis
const mix = (a, b, t) => a + (b - a) * t
const c1 = [56, 189, 248] // sky
const c2 = [99, 102, 241] // indigo

function roundedRect(x, y, size, r, pad) {
  const lo = pad + r, hi = size - pad - r
  const dx = Math.max(lo - x, 0, x - hi), dy = Math.max(lo - y, 0, y - hi)
  return Math.hypot(dx, dy) <= r
}
// Four-point star: |dx|^p + |dy|^p <= 1 with p < 1 gives concave arms.
function star(x, y, cx, cy, R, p = 0.55) {
  return (Math.abs(x - cx) / R) ** p + (Math.abs(y - cy) / R) ** p <= 1
}

function render(size) {
  const k = size / 256
  // Small icons: one bold sparkle reads better than three thin ones.
  const stars = size <= 32
    ? [[128, 128, 100]]
    : [[118, 136, 78], [190, 70, 30], [186, 190, 18]]
  const px = Buffer.alloc(size * size * 4)
  for (let py = 0; py < size; py++) {
    for (let pxl = 0; pxl < size; pxl++) {
      let a = 0, r = 0, g = 0, b = 0
      for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
        const x = (pxl + (sx + 0.5) / SS) / k, y = (py + (sy + 0.5) / SS) / k
        if (!roundedRect(x, y, 256, size <= 32 ? 48 : 56, size <= 32 ? 4 : 8)) continue
        const t = (x + y) / 512
        let col = [mix(c1[0], c2[0], t), mix(c1[1], c2[1], t), mix(c1[2], c2[2], t)]
        if (stars.some(([cx, cy, R]) => star(x, y, cx, cy, R))) col = [255, 255, 255]
        a++; r += col[0]; g += col[1]; b += col[2]
      }
      const i = (py * size + pxl) * 4
      if (a) { px[i] = r / a; px[i + 1] = g / a; px[i + 2] = b / a }
      px[i + 3] = Math.round((a / (SS * SS)) * 255)
    }
  }
  return png(size, px)
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc(buf) {
  let c = 0xffffffff
  for (const x of buf) c = crcTable[(c ^ x) & 255] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type), data])
  const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body))
  return Buffer.concat([len, body, sum])
}
function png(size, rgba) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))
  ])
}
// ICO with PNG-compressed entries (supported since Windows Vista).
function ico(images) {
  const header = Buffer.alloc(6); header.writeUInt16LE(1, 2); header.writeUInt16LE(images.length, 4)
  const dir = Buffer.alloc(16 * images.length)
  let offset = 6 + dir.length
  images.forEach(({ size, data }, i) => {
    const e = i * 16
    dir[e] = size >= 256 ? 0 : size; dir[e + 1] = size >= 256 ? 0 : size
    dir.writeUInt16LE(1, e + 4); dir.writeUInt16LE(32, e + 6)
    dir.writeUInt32LE(data.length, e + 8); dir.writeUInt32LE(offset, e + 12)
    offset += data.length
  })
  return Buffer.concat([header, dir, ...images.map((im) => im.data)])
}

const root = new URL('..', import.meta.url)
writeFileSync(new URL('images/icon.png', root), render(256))
const sizes = [16, 20, 24, 32, 40, 48, 64, 256]
writeFileSync(new URL('windows/sweep.ico', root), ico(sizes.map((size) => ({ size, data: render(size) }))))
// Logos for the Windows app package (AppxManifest.xml).
for (const size of [44, 50, 150]) writeFileSync(new URL(`windows/logo-${size}.png`, root), render(size))
console.log('wrote images/icon.png, windows/sweep.ico and windows/logo-*.png')
