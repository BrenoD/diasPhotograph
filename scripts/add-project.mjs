#!/usr/bin/env node
// Adiciona (ou atualiza) um projeto no Dias Photographer.
//
//   npm run add -- --slug aniversario-ana --title "Aniversário da Ana" --date 2026-12-14
//
// Origem das fotos:
//   • sem --source: usa os originais que já estão no R2 em <slug>/original/
//   • --source <pasta>: envia os originais dessa pasta para o R2
//
// Para cada foto gera, sem tocar no original:
//   <slug>/thumb/<nome>.webp    (~800px, para a grade)
//   <slug>/preview/<nome>.webp  (~2400px, para a tela cheia)
// e um <slug>/<slug>.zip com todos os originais (sem compressão).
// No fim grava data/projects/<slug>.json e atualiza data/projects.json.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { once } from "node:events";
import { PassThrough, Readable } from "node:stream";
import { parseArgs } from "node:util";
import sharp from "sharp";
import archiver from "archiver";
import { S3Client, GetObjectCommand, PutObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { looksRaw, extractJpeg } from "./raw.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const EXT = /\.(jpe?g|png|tiff?|webp)$/i;
const sizes = new Map();
const MIME = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", tif: "image/tiff", tiff: "image/tiff", webp: "image/webp" };
const IMMUTABLE = "public, max-age=31536000, immutable";

// "impressão digital" de 16x16 em tons de cinza, para achar a capa por imagem
async function fingerprint(input) {
  const img = sharp(input, { failOn: "none" }).rotate();
  const { info } = await img.clone().resize(64).raw().toBuffer({ resolveWithObject: true });
  const px = await img.clone().resize(16, 16, { fit: "fill" }).greyscale().raw().toBuffer();
  return { px, portrait: info.height > info.width };
}
const decodeFp = (hex) => ({ px: Buffer.from(hex.slice(1), "hex"), portrait: hex[0] === "P" });
const fpDistance = (a, b) => {
  let d = 0;
  for (let i = 0; i < 256; i++) d += (a.px[i] - b.px[i]) ** 2;
  return a.portrait === b.portrait ? d : d * 4;
};

// node scripts/add-project.mjs fingerprint <imagem>  → imprime o código para --cover-match
if (process.argv[2] === "fingerprint") {
  const fp = await fingerprint(process.argv[3]);
  console.log((fp.portrait ? "P" : "L") + fp.px.toString("hex"));
  process.exit(0);
}

const { values: args } = parseArgs({
  options: {
    slug: { type: "string" },
    title: { type: "string" },
    date: { type: "string" },
    source: { type: "string" },
    cover: { type: "string" },
    "cover-match": { type: "string" },
    base: { type: "string" },
    "no-zip": { type: "boolean", default: false },
    concurrency: { type: "string", default: "6" },
  },
});

const die = (m) => { console.error(`\n✗ ${m}\n`); process.exit(1); };
const slugify = (s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/['’]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

if (!args.title && !args.slug) die('Informe pelo menos --title "Nome do projeto"');
// --slug é usado como está (é o nome da pasta no R2, que diferencia maiúsculas)
const slug = args.slug ? args.slug.trim().replace(/[^A-Za-z0-9._-]+/g, "-") : slugify(args.title);
let title = args.title || slug;
let date = args.date || new Date().toISOString().slice(0, 10);
if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) die("--date deve ser AAAA-MM-DD");
const CONC = Math.max(1, Number(args.concurrency) || 6);

// ---------- armazenamento: R2, ou uma pasta local para testes ----------
function makeStore() {
  if (process.env.LOCAL_BUCKET_DIR) {
    const dir = path.resolve(process.env.LOCAL_BUCKET_DIR);
    const full = (k) => path.join(dir, k);
    return {
      label: `pasta local ${dir}`,
      async list(prefix) {
        const d = full(prefix);
        if (!fs.existsSync(d)) return [];
        return (await fsp.readdir(d)).map((n) => prefix + n);
      },
      async get(key) { return fsp.readFile(full(key)); },
      async stream(key) { return fs.createReadStream(full(key)); },
      async put(key, body) { await fsp.mkdir(path.dirname(full(key)), { recursive: true }); await fsp.writeFile(full(key), body); },
      async putStream(key, stream) {
        await fsp.mkdir(path.dirname(full(key)), { recursive: true });
        const out = fs.createWriteStream(full(key));
        stream.pipe(out);
        await once(out, "finish");
      },
    };
  }

  const need = ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET"];
  const miss = need.filter((k) => !process.env[k]);
  if (miss.length) die(`Faltam variáveis de ambiente: ${miss.join(", ")} (veja o README)`);
  const Bucket = process.env.R2_BUCKET;
  const s3 = new S3Client({
    region: "auto",
    // o R2 não aceita os checksums automáticos das versões novas do SDK
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY },
  });
  const typeOf = (k) => MIME[k.split(".").pop().toLowerCase()] || (k.endsWith(".zip") ? "application/zip" : "application/octet-stream");

  return {
    label: `R2 bucket "${Bucket}"`,
    async canWrite() {
      try { await s3.send(new PutObjectCommand({ Bucket, Key: ".dias-check", Body: "ok" })); return true; }
      catch (e) { return e.name || e.Code || String(e); }
    },
    async list(prefix) {
      const keys = [];
      let ContinuationToken;
      do {
        const r = await s3.send(new ListObjectsV2Command({ Bucket, Prefix: prefix, ContinuationToken }));
        for (const o of r.Contents || []) { keys.push(o.Key); sizes.set(o.Key, o.Size); }
        ContinuationToken = r.IsTruncated ? r.NextContinuationToken : undefined;
      } while (ContinuationToken);
      return keys;
    },
    async get(key) {
      const r = await s3.send(new GetObjectCommand({ Bucket, Key: key }));
      return Buffer.from(await r.Body.transformToByteArray());
    },
    async stream(key) {
      const r = await s3.send(new GetObjectCommand({ Bucket, Key: key }));
      return r.Body instanceof Readable ? r.Body : Readable.fromWeb(r.Body);
    },
    async put(key, body, type) {
      await s3.send(new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: type || typeOf(key), CacheControl: IMMUTABLE }));
    },
    async putStream(key, stream) {
      const up = new Upload({
        client: s3,
        params: { Bucket, Key: key, Body: stream, ContentType: typeOf(key), ContentDisposition: `attachment; filename="${path.basename(key)}"` },
        partSize: 64 * 1024 * 1024,
        queueSize: 4,
      });
      await up.done();
    },
  };
}

// ---------- utilidades ----------
const natural = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
const stem = (f) => f.replace(/\.[^.]+$/, "");

async function pool(items, n, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; await fn(items[k], k); }
  });
  await Promise.all(workers);
}

function bar(done, total, start) {
  const pct = Math.round((done / total) * 100);
  const secs = (Date.now() - start) / 1000;
  const eta = done ? Math.round((secs / done) * (total - done)) : 0;
  process.stdout.write(`\r  ${String(done).padStart(4)}/${total}  ${String(pct).padStart(3)}%  ~${Math.floor(eta / 60)}m${String(eta % 60).padStart(2, "0")}s restantes   `);
}

// ---------- principal ----------
const store = makeStore();
// nome, data e capa definidos na página enviar.html ficam em <slug>/projeto.json
let meta = {};
if (!args.source) {
  try {
    meta = JSON.parse((await store.get(`${slug}/projeto.json`)).toString("utf8"));
    if (!args.title && meta.title) title = String(meta.title);
    if (!args.date && /^\d{4}-\d{2}-\d{2}$/.test(meta.date || "")) date = meta.date;
    if (!args.cover && meta.cover) args.cover = String(meta.cover);
  } catch {}
}
console.log(`\nDias Photographer — projeto "${title}" (${slug})`);
console.log(`Destino: ${store.label}\n`);


const writeOk = store.canWrite ? await store.canWrite() : true;
console.log(writeOk === true ? "Permissão de escrita: ok" : `Permissão de escrita: RECUSADA (${writeOk})`);
const checkWrite = () => {
  if (writeOk !== true) die(`O R2 recusou gravar no bucket (${writeOk}). A chave precisa da permissão "Object Read & Write".`);
};

let files;
let readOriginal;
let origDir = "original";
let streamOriginal;

if (args.source) {
  const src = path.resolve(args.source.replace(/^~/, process.env.HOME || "~"));
  if (!fs.existsSync(src)) die(`Pasta não encontrada: ${src}`);
  files = (await fsp.readdir(src)).filter((f) => EXT.test(f) && !f.startsWith(".")).sort(natural);
  readOriginal = (f) => fsp.readFile(path.join(src, f));
  streamOriginal = async (f) => fs.createReadStream(path.join(src, f));
} else {
  // os originais podem estar em <slug>/original/ ou direto em <slug>/
  const photosIn = async (prefix) =>
    (await store.list(prefix)).map((k) => k.slice(prefix.length)).filter((f) => f && !f.includes("/") && EXT.test(f)).sort(natural);
  let prefix = `${slug}/original/`;
  files = await photosIn(prefix);
  if (!files.length) {
    prefix = `${slug}/`;
    files = await photosIn(prefix);
    if (files.length) origDir = "";
  }
  if (!files.length) {
    const all = await store.list("");
    console.log(`Nada em ${slug}/. O bucket tem ${all.length} arquivo(s), por exemplo:\n  ${all.slice(0, 15).map((k) => `${k}  (${((sizes.get(k) || 0) / 1e6).toFixed(2)} MB)`).join("\n  ")}`);
    die(`Nenhuma foto encontrada em ${slug}/original/ nem em ${slug}/`);
  }
  console.log(`Originais em: ${prefix}`);
  readOriginal = (f) => store.get(prefix + f);
  streamOriginal = (f) => store.stream(prefix + f);

  if (sizes.size) {
    const empty = files.filter((f) => sizes.get(prefix + f) === 0);
    const total = files.reduce((n, f) => n + (sizes.get(prefix + f) || 0), 0);
    const avg = total / Math.max(1, files.length - empty.length);
    console.log(`Tamanho total dos originais: ${(total / 1e9).toFixed(2)} GB (média ${(avg / 1e6).toFixed(2)} MB por foto)`);
    if (empty.length === files.length) die(`Todas as ${files.length} fotos estão com 0 bytes no R2 (o envio não completou). Envie de novo.`);
    if (empty.length) {
      console.warn(`⚠ ${empty.length} foto(s) com 0 bytes ficam de fora: ${empty.join(", ")}`);
      files = files.filter((f) => sizes.get(prefix + f) > 0);
    }
    if (avg < 1e6) console.warn("⚠ As fotos parecem comprimidas (menos de 1 MB cada, em média).");
  }
}
if (!files.length) die("Nenhuma foto (jpg/png/tif/webp) na pasta.");
checkWrite();

// reaproveita miniaturas de uma publicação anterior (envio em lotes)
const prevData = JSON.parse(await fsp.readFile(path.join(ROOT, `data/projects/${slug}.json`), "utf8").catch(() => "{}"));
const prevDims = new Map((prevData.photos || []).map((p) => [p.f, p]));
// fotos escondidas do site (lista "hidden" em data/projects/<slug>.json) continuam no R2, mas ficam de fora
const hidden = new Set(prevData.hidden || []);
if (hidden.size) {
  files = files.filter((f) => !hidden.has(f));
  console.log(`${hidden.size} foto(s) escondida(s) do site.`);
}
const haveThumb = new Set((await store.list(`${slug}/thumb/`)).map((k) => k.slice(`${slug}/thumb/`.length)));
const havePreview = new Set((await store.list(`${slug}/preview/`)).map((k) => k.slice(`${slug}/preview/`.length)));

const skipped = [];
const coverTarget = args["cover-match"] ? decodeFp(args["cover-match"]) : null;
const fps = new Map();
console.log(`${files.length} fotos. Gerando miniaturas${args.source ? " e enviando originais" : ""}…`);
const photos = new Array(files.length);
const t0 = Date.now();
let done = 0;
let raws = 0;

await pool(files, CONC, async (f, k) => {
  try {
    const name = `${stem(f)}.webp`;
    if (!args.source && prevDims.has(f) && haveThumb.has(name) && havePreview.has(name)) {
      photos[k] = prevDims.get(f);
      if (coverTarget) fps.set(f, await fingerprint(await store.get(`${slug}/thumb/${name}`)));
      bar(++done, files.length, t0);
      return;
    }
    let buf = await readOriginal(f);
    if (args.source) await store.put(`${slug}/original/${f}`, buf);
    // RAW: usa o JPEG da própria câmera, embutido no arquivo, como versão para download
    let o;
    if (looksRaw(buf)) {
      const x = await extractJpeg(buf, (j) => sharp(j).metadata());
      if (!x) throw new Error("arquivo RAW sem JPEG embutido");
      o = `jpeg/${stem(f)}.jpg`;
      await store.put(`${slug}/${o}`, x.jpeg, "image/jpeg");
      buf = x.jpeg;
      raws++;
    }
    const magic = buf.subarray(0, 16);
    const img = sharp(buf, { failOn: "none" }).rotate(); // respeita a orientação EXIF
    await img.metadata().catch((e) => {
      e.magic = `${magic.toString("hex")} "${magic.toString("latin1").replace(/[^\x20-\x7e]/g, ".")}"`;
      throw e;
    });
    const [thumb, preview] = await Promise.all([
      img.clone().resize({ width: 800, height: 800, fit: "inside", withoutEnlargement: true }).webp({ quality: 78 }).toBuffer({ resolveWithObject: true }),
      img.clone().resize({ width: 2400, height: 2400, fit: "inside", withoutEnlargement: true }).webp({ quality: 86 }).toBuffer(),
    ]);
    await Promise.all([
      store.put(`${slug}/thumb/${stem(f)}.webp`, thumb.data, "image/webp"),
      store.put(`${slug}/preview/${stem(f)}.webp`, preview, "image/webp"),
    ]);
    photos[k] = { f, w: thumb.info.width, h: thumb.info.height, ...(o ? { o } : {}) };
    if (coverTarget) fps.set(f, await fingerprint(thumb.data));
  } catch (e) {
    skipped.push(`${f}: ${e.message}${e.magic ? ` [início do arquivo: ${e.magic}]` : ""}`);
  }
  bar(++done, files.length, t0);
});
process.stdout.write("\n");
if (raws) console.log(`${raws} foto(s) RAW: usado o JPEG em tamanho real embutido pela câmera (o RAW continua guardado).`);

const ok = photos.filter(Boolean);
if (skipped.length) console.warn(`\n⚠ ${skipped.length} foto(s) ignorada(s):\n  ${skipped.join("\n  ")}`);

// zip com todos os originais, montado em streaming (não ocupa disco)
const zipName = `${slug}.zip`;
if (!args["no-zip"]) {
  console.log(`\nMontando ${zipName}…`);
  const archive = archiver("zip", { store: true });
  const body = new PassThrough();
  archive.pipe(body);
  const uploading = store.putStream(`${slug}/${zipName}`, body);
  const t1 = Date.now();
  let z = 0;
  for (const p of ok) {
    const stream = p.o ? await store.stream(`${slug}/${p.o}`) : await streamOriginal(p.f);
    archive.append(stream, { name: `${title}/${p.o ? `${stem(p.f)}.jpg` : p.f}` });
    await once(archive, "entry");
    bar(++z, ok.length, t1);
  }
  await archive.finalize();
  await uploading;
  process.stdout.write("\n");
}

// ---------- dados do site ----------
let cover = args.cover && ok.some((p) => p.f === args.cover) ? args.cover : ok[0].f;
if (coverTarget && fps.size) {
  const ranked = [...fps].map(([f, fp]) => [f, fpDistance(coverTarget, fp)]).sort((a, b) => a[1] - b[1]);
  cover = ranked[0][0];
  console.log(`\nCapa por imagem: ${ranked.slice(0, 3).map(([f, d]) => `${f} (${d})`).join(", ")}`);
}
const extra = args.base ? { base: args.base } : {};
const stamps = { publishedAt: new Date().toISOString(), ...(meta.publishRequestedAt ? { requestedAt: meta.publishRequestedAt } : {}) };
const project = { slug, title, date, cover, ...stamps, ...extra, ...(hidden.size ? { hidden: [...hidden] } : {}), ...(origDir === "" ? { orig: "" } : {}), ...(args["no-zip"] ? { zip: false } : { zip: zipName }), photos: ok };
await fsp.mkdir(path.join(ROOT, "data/projects"), { recursive: true });
await fsp.writeFile(path.join(ROOT, `data/projects/${slug}.json`), JSON.stringify(project) + "\n");

const listPath = path.join(ROOT, "data/projects.json");
const list = JSON.parse(await fsp.readFile(listPath, "utf8").catch(() => "[]")).filter((p) => p.slug !== slug);
list.push({ slug, title, date, cover, ...extra, count: ok.length });
list.sort((a, b) => b.date.localeCompare(a.date));
await fsp.writeFile(listPath, JSON.stringify(list, null, 2) + "\n");

console.log(`\n✓ "${title}" pronto: ${ok.length} fotos em ${Math.round((Date.now() - t0) / 1000)}s.\n`);
