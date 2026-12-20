// Dias Photographer — funções compartilhadas
import CONFIG from "../config.js";

export const $ = (s, el = document) => el.querySelector(s);

export async function loadJSON(path) {
  const r = await fetch(path, { cache: "no-cache" });
  if (!r.ok) throw new Error(`Não foi possível carregar ${path}`);
  return r.json();
}

export const loadProjects = () => loadJSON("data/projects.json");
export const loadProject = (slug) => loadJSON(`data/projects/${encodeURIComponent(slug)}.json`);

// ---------- URLs das fotos ----------
const baseOf = (p) => (p.base || CONFIG.photosBase).replace(/\/$/, "");
const stem = (f) => f.replace(/\.[^.]+$/, "");
const enc = (s) => s.split("/").map(encodeURIComponent).join("/");

export const thumbUrl = (p, f) => `${baseOf(p)}/${enc(p.slug)}/thumb/${enc(stem(f))}.webp`;
export const previewUrl = (p, f) => `${baseOf(p)}/${enc(p.slug)}/preview/${enc(stem(f))}.webp`;
// foto RAW: o download é o JPEG da câmera extraído (campo "o")
const photoOf = (p, f) => (p._byF ||= new Map(p.photos.map((ph) => [ph.f, ph]))).get(f);
export const originalUrl = (p, f) => {
  const ph = photoOf(p, f);
  if (ph?.o) return `${baseOf(p)}/${enc(p.slug)}/${enc(ph.o)}`;
  return `${baseOf(p)}/${enc(p.slug)}/${p.orig === "" ? "" : "original/"}${enc(f)}`;
};
export const downloadName = (p, f) => (photoOf(p, f)?.o ? stem(f) + ".jpg" : f).split("/").pop();
export const zipUrl = (p) => `${baseOf(p)}/${enc(p.slug)}/${enc(p.zip || p.slug + ".zip")}`;
export const coverUrl = (p) => `${baseOf(p)}/${enc(p.slug)}/thumb/${enc(stem(p.cover))}.webp`;

// ---------- datas ----------
export function fmtDate(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d || 1).toLocaleDateString("pt-BR", { day: "2-digit", month: "long", year: "numeric" });
}

// ---------- seleção <-> texto curto (bitset em base64url) ----------
export function encodeSelection(indices, total) {
  const bytes = new Uint8Array(Math.ceil(total / 8));
  for (const i of indices) bytes[i >> 3] |= 1 << (i & 7);
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  let bin = "";
  for (let i = 0; i < end; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeSelection(str) {
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "===".slice((b64.length + 3) % 4));
  const out = [];
  for (let i = 0; i < bin.length; i++) {
    const byte = bin.charCodeAt(i);
    for (let b = 0; b < 8; b++) if (byte & (1 << b)) out.push(i * 8 + b);
  }
  return out;
}

// ---------- download ----------
const isIOS = () =>
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

async function fetchBlob(url) {
  const r = await fetch(url, { mode: "cors" });
  if (!r.ok) throw new Error("download falhou");
  return r.blob();
}

function saveBlob(blob, filename) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
}

/** Baixa o arquivo original, com o nome original. No iPhone abre a folha
 *  de compartilhamento, onde "Salvar Imagem" manda direto pra Galeria. */
export async function downloadOriginal(p, f) {
  const url = originalUrl(p, f);
  const name = downloadName(p, f);
  try {
    const blob = await fetchBlob(url);
    if (isIOS() && navigator.canShare) {
      const file = new File([blob], name, { type: blob.type || "image/jpeg" });
      if (navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file] }); return; }
        catch (e) { if (e.name === "AbortError") return; }
      }
    }
    saveBlob(blob, name);
  } catch {
    window.open(url, "_blank"); // sem CORS: abre o original numa aba
  }
}

/** Baixa vários originais um a um (navegadores de computador). */
export async function downloadMany(p, files, onProgress) {
  let done = 0;
  for (const f of files) {
    try { saveBlob(await fetchBlob(originalUrl(p, f)), downloadName(p, f)); } catch {}
    onProgress?.(++done, files.length);
    await new Promise((r) => setTimeout(r, 350));
  }
}

// ---------- UI ----------
export function toast(msg) {
  let t = $(".toast");
  if (!t) { t = document.createElement("div"); t.className = "toast"; document.body.appendChild(t); }
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove("show"), 2400);
}

export const ICON_DL =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 19h14"/></svg>';
export const ICON_CHECK =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';

/** Monta a galeria em colunas. Retorna os elementos na ordem. */
export function renderGallery(container, project, indices, { onOpen, onDownload, onToggle } = {}) {
  const frag = document.createDocumentFragment();
  const els = indices.map((idx, pos) => {
    const ph = project.photos[idx];
    const el = document.createElement("figure");
    el.className = "photo";
    el.style.setProperty("--r", (ph.w / ph.h).toFixed(4));
    el.dataset.idx = idx;
    el.innerHTML = `
      <img loading="lazy" decoding="async" width="${ph.w}" height="${ph.h}" alt="">
      <span class="check">${ICON_CHECK}</span>
      <button class="dl" title="Baixar original" aria-label="Baixar original">${ICON_DL}</button>`;
    const img = el.querySelector("img");
    img.onload = () => img.classList.add("loaded");
    img.src = thumbUrl(project, ph.f);
    el.addEventListener("click", (e) => {
      if (e.target.closest(".dl")) { e.stopPropagation(); onDownload?.(idx); return; }
      if (container.classList.contains("selecting")) onToggle?.(idx, el);
      else onOpen?.(pos);
    });
    frag.appendChild(el);
    return el;
  });
  container.appendChild(frag);
  return els;
}

/** Lightbox simples com teclado e swipe. */
export function createLightbox(project, indices) {
  const lb = document.createElement("div");
  lb.className = "lightbox";
  lb.innerHTML = `
    <button class="lb-btn lb-close" aria-label="Fechar">Fechar</button>
    <button class="lb-btn lb-prev" aria-label="Anterior">‹</button>
    <img alt="">
    <button class="lb-btn lb-next" aria-label="Próxima">›</button>
    <div class="lb-bottom"><span class="lb-count"></span><button class="lb-btn lb-dl">Baixar original</button></div>`;
  document.body.appendChild(lb);
  const img = lb.querySelector("img");
  let pos = 0, seq = 0;

  const show = (p) => {
    pos = (p + indices.length) % indices.length;
    const ph = project.photos[indices[pos]];
    img.src = thumbUrl(project, ph.f);           // aparece rápido…
    const token = ++seq, hi = new Image();
    hi.onload = () => { if (token === seq) img.src = hi.src; };
    hi.src = previewUrl(project, ph.f);          // …e troca pela versão grande
    lb.querySelector(".lb-count").textContent = `${pos + 1} / ${indices.length}`;
    // pré-carrega a próxima
    const nx = project.photos[indices[(pos + 1) % indices.length]];
    new Image().src = previewUrl(project, nx.f);
  };
  const close = () => { lb.classList.remove("open"); document.body.style.overflow = ""; };

  lb.querySelector(".lb-close").onclick = close;
  lb.querySelector(".lb-prev").onclick = () => show(pos - 1);
  lb.querySelector(".lb-next").onclick = () => show(pos + 1);
  lb.querySelector(".lb-dl").onclick = () => downloadOriginal(project, project.photos[indices[pos]].f);
  lb.addEventListener("click", (e) => { if (e.target === lb) close(); });
  document.addEventListener("keydown", (e) => {
    if (!lb.classList.contains("open")) return;
    if (e.key === "Escape") close();
    if (e.key === "ArrowLeft") show(pos - 1);
    if (e.key === "ArrowRight") show(pos + 1);
  });
  let x0 = null;
  lb.addEventListener("touchstart", (e) => (x0 = e.touches[0].clientX), { passive: true });
  lb.addEventListener("touchend", (e) => {
    if (x0 === null) return;
    const dx = e.changedTouches[0].clientX - x0;
    if (Math.abs(dx) > 50) show(pos + (dx < 0 ? 1 : -1));
    x0 = null;
  });

  return { open(p) { lb.classList.add("open"); document.body.style.overflow = "hidden"; show(p); } };
}
