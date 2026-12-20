// Fotos RAW (Canon CR3/CR2, Nikon NEF, Sony ARW, DNG…) trazem dentro delas o
// JPEG em tamanho real que a própria câmera gerou. Aqui ele é extraído byte a
// byte (sem recompressão) e recebe a orientação correta da foto.

/** Devolve os JPEGs completos (SOI…EOI) encontrados dentro do arquivo. */
function findJpegs(buf) {
  const out = [];
  let i = 0;
  while ((i = buf.indexOf(Buffer.from([0xff, 0xd8, 0xff]), i)) !== -1) {
    const end = jpegEnd(buf, i);
    if (end > 0) { out.push(buf.subarray(i, end)); i = end; } else i += 3;
  }
  return out;
}

/** Percorre os segmentos do JPEG a partir do SOI e devolve onde ele termina. */
function jpegEnd(buf, start) {
  let p = start + 2;
  while (p + 4 <= buf.length) {
    if (buf[p] !== 0xff) return -1;
    const m = buf[p + 1];
    if (m === 0xff) { p++; continue; }
    if (m === 0xd9) return p + 2;
    if (m >= 0xd0 && m <= 0xd7) { p += 2; continue; }
    const len = buf.readUInt16BE(p + 2);
    if (len < 2) return -1;
    p += 2 + len;
    if (m === 0xda) {
      // dados comprimidos: termina no primeiro FFD9 (FF00 e FFD0-D7 fazem parte dos dados)
      while (p + 1 < buf.length) {
        if (buf[p] === 0xff) {
          const n = buf[p + 1];
          if (n === 0xd9) return p + 2;
          if (n === 0x00 || (n >= 0xd0 && n <= 0xd7)) { p += 2; continue; }
          if (n === 0xff) { p++; continue; }
          // outro marcador (SOS seguinte em JPEG progressivo): volta ao laço de segmentos
          break;
        }
        p++;
      }
    }
  }
  return -1;
}

/** Lê a tag Orientation (0x0112) do primeiro cabeçalho TIFF (CMT1 no CR3, IFD0 nos outros). */
function rawOrientation(buf) {
  const candidates = [];
  const cmt1 = buf.indexOf("CMT1");
  if (cmt1 !== -1) candidates.push(cmt1 + 4);
  candidates.push(0);
  for (const t of candidates) {
    try {
      const le = buf.toString("latin1", t, t + 2) === "II";
      if (!le && buf.toString("latin1", t, t + 2) !== "MM") continue;
      const u16 = (o) => (le ? buf.readUInt16LE(t + o) : buf.readUInt16BE(t + o));
      const u32 = (o) => (le ? buf.readUInt32LE(t + o) : buf.readUInt32BE(t + o));
      if (u16(2) !== 42) continue;
      const ifd = u32(4);
      const n = u16(ifd);
      for (let k = 0; k < n; k++) {
        const e = ifd + 2 + k * 12;
        if (u16(e) === 0x0112) { const v = u16(e + 8); return v >= 1 && v <= 8 ? v : 1; }
      }
    } catch {}
  }
  return 1;
}

/** Segmento APP1/Exif mínimo só com a orientação. */
function exifOrientationSegment(o) {
  const tiff = Buffer.from([0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, o, 0, 0, 0, 0, 0, 0, 0]);
  const payload = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

/** true se o arquivo parece um RAW de câmera. */
export function looksRaw(buf) {
  const brand = buf.toString("latin1", 4, 12);
  if (brand.startsWith("ftypcrx")) return true;            // Canon CR3
  const h = buf.toString("latin1", 0, 4);
  return h === "II*\0" || h === "MM\0*" || h === "IIRO" || h === "IIU\0"; // CR2, NEF, ARW, DNG, ORF, RW2…
}

/**
 * Extrai o maior JPEG embutido. `measure(jpeg)` deve devolver {width,height}
 * (ou lançar erro se não for válido). Retorna {jpeg, width, height, orientation} ou null.
 */
export async function extractJpeg(buf, measure) {
  let best = null;
  for (const j of findJpegs(buf)) {
    if (j.length < 50_000) continue;
    try {
      const { width, height } = await measure(j);
      if (!best || width * height > best.width * best.height) best = { jpeg: j, width, height };
    } catch {}
  }
  if (!best) return null;
  const orientation = rawOrientation(buf);
  const jpeg = orientation === 1 ? Buffer.from(best.jpeg)
    : Buffer.concat([best.jpeg.subarray(0, 2), exifOrientationSegment(orientation), best.jpeg.subarray(2)]);
  return { ...best, jpeg, orientation };
}
