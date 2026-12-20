#!/usr/bin/env node
// Procura no R2 projetos com pedido de publicação feito pela página enviar.html
// (<pasta>/projeto.json com "publishRequestedAt") que ainda não foram publicados
// nesse pedido, e roda o add-project.mjs para cada um.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { S3Client, ListObjectsV2Command, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

const local = process.env.LOCAL_BUCKET_DIR && path.resolve(process.env.LOCAL_BUCKET_DIR);
const s3 = local ? null : new S3Client({
  region: "auto",
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY },
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
});
const Bucket = process.env.R2_BUCKET;

// status.json é lido pela página enviar.html para mostrar o resultado
async function writeStatus(slug, status) {
  const body = JSON.stringify(status);
  if (local) return fsp.writeFile(path.join(local, slug, "status.json"), body);
  await s3.send(new PutObjectCommand({ Bucket, Key: `${slug}/status.json`, Body: body, ContentType: "application/json", CacheControl: "no-cache" }));
}
async function readStatus(slug) {
  try {
    if (local) return JSON.parse(await fsp.readFile(path.join(local, slug, "status.json"), "utf8"));
    const r = await s3.send(new GetObjectCommand({ Bucket, Key: `${slug}/status.json` }));
    return JSON.parse(await r.Body.transformToString());
  } catch { return {}; }
}

async function pending() {
  const out = [];
  if (local) {
    const dir = local;
    for (const d of await fsp.readdir(dir)) {
      const f = path.join(dir, d, "projeto.json");
      if (fs.existsSync(f)) out.push([d, JSON.parse(await fsp.readFile(f, "utf8"))]);
    }
    return out;
  }
  let token;
  const folders = [];
  do {
    const r = await s3.send(new ListObjectsV2Command({ Bucket, Delimiter: "/", ContinuationToken: token }));
    for (const p of r.CommonPrefixes || []) folders.push(p.Prefix.replace(/\/$/, ""));
    token = r.IsTruncated ? r.NextContinuationToken : undefined;
  } while (token);
  for (const d of folders) {
    try {
      const r = await s3.send(new GetObjectCommand({ Bucket, Key: `${d}/projeto.json` }));
      out.push([d, JSON.parse(await r.Body.transformToString())]);
    } catch {}
  }
  return out;
}

let failed = 0, ran = 0;
for (const [slug, meta] of await pending()) {
  if (!meta.publishRequestedAt) continue;
  const data = JSON.parse(await fsp.readFile(path.join(ROOT, `data/projects/${slug}.json`), "utf8").catch(() => "{}"));
  if (data.requestedAt === meta.publishRequestedAt) continue; // já publicado neste pedido
  const st = await readStatus(slug);
  if (st.requestedAt === meta.publishRequestedAt && st.state === "erro") continue; // já falhou neste pedido: espera um novo
  console.log(`\n=== Publicando ${slug} (${meta.title || "sem nome"}) ===`);
  ran++;
  await writeStatus(slug, { state: "processando", requestedAt: meta.publishRequestedAt, at: new Date().toISOString() });
  const r = spawnSync(process.execPath, [path.join(ROOT, "scripts/add-project.mjs"), "--slug", slug, "--concurrency", "8"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  process.stdout.write(r.stdout || "");
  process.stderr.write(r.stderr || "");
  if (r.status === 0) {
    const count = (JSON.parse(await fsp.readFile(path.join(ROOT, `data/projects/${slug}.json`), "utf8")).photos || []).length;
    await writeStatus(slug, { state: "ok", requestedAt: meta.publishRequestedAt, at: new Date().toISOString(), count });
  } else {
    failed++;
    const msg = ((r.stderr || "") + (r.stdout || "")).split("\n").map((l) => l.trim()).filter((l) => l.startsWith("✗")).pop() || "erro no processamento";
    await writeStatus(slug, { state: "erro", requestedAt: meta.publishRequestedAt, at: new Date().toISOString(), message: msg.replace(/^✗\s*/, "") });
  }
}
console.log(ran ? `\n${ran} projeto(s) processado(s), ${failed} com erro.` : "Nada para publicar.");
