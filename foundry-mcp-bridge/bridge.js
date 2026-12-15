const MOD = "foundry-mcp-bridge";
let ws = null;

Hooks.once("init", () => {
  game.settings.register(MOD, "url", {
    name: "MCP server URL",
    hint: "WebSocket локального MCP-сервера (на машине, где открыт браузер GM).",
    scope: "client", config: true, type: String, default: "ws://127.0.0.1:7777",
    onChange: () => ws?.close(),
  });
  game.settings.register(MOD, "enabled", {
    name: "Подключаться к MCP", scope: "client", config: true, type: Boolean, default: true,
    onChange: (v) => (v ? game.user.isGM && connect() : ws?.close()),
  });
});

Hooks.once("ready", () => { if (game.user.isGM) connect(); });

function connect() {
  if (ws || !game.settings.get(MOD, "enabled")) return;
  try { ws = new WebSocket(game.settings.get(MOD, "url")); } catch { ws = null; return retry(); }
  ws.onopen = () => {
    console.log(`${MOD} | connected`);
    ws.send(JSON.stringify({
      type: "hello", world: game.world.title, system: game.system.id,
      systemVersion: game.system.version, foundry: game.version,
      actorTypes: (game.documentTypes?.Actor ?? Object.keys(game.model?.Actor ?? {})).filter((t) => t !== "base"),
    }));
  };
  ws.onmessage = async (ev) => {
    let id, action, params;
    try { ({ id, action, params } = JSON.parse(ev.data)); } catch { return; }
    try {
      const fn = ACTIONS[action];
      if (!fn) throw new Error(`unknown action ${action}`);
      ws.send(JSON.stringify({ id, ok: true, result: await fn(params) }));
    } catch (e) {
      console.error(`${MOD} |`, e);
      ws?.send(JSON.stringify({ id, ok: false, error: e.message ?? String(e) }));
    }
  };
  ws.onclose = () => { ws = null; retry(); };
}
function retry() { setTimeout(connect, 5000); }

async function getFolder(name, type) {
  if (!name) return null;
  return game.folders.find((f) => f.type === type && f.name === name)
    ?? (await Folder.create({ name, type }));
}

const fileUrl = (src) => (/^https?:/.test(src) ? src
  : foundry.utils.getRoute(src.split("/").map((p) => encodeURIComponent(decodeURIComponentSafe(p))).join("/")));
function decodeURIComponentSafe(s) { try { return decodeURIComponent(s); } catch { return s; } }

// Light from image-relative values (x, y, radius as fractions of the image) → AmbientLight data.
// Radii go from pixels to scene distance units (grid.distance per grid.size px).
function lightData(l, { width, height, sceneX = 0, sceneY = 0, size, distance }) {
  const units = (px) => Math.round(((px * distance) / size) * 100) / 100;
  const dimPx = l.radius * width;
  const config = { dim: units(dimPx), bright: units(dimPx * (l.bright ?? 0.5)), alpha: l.alpha ?? 0.5 };
  if (l.color) config.color = l.color;
  if (l.angle) config.angle = l.angle;
  if (l.animation) config.animation = { type: l.animation, speed: 3, intensity: 3 };
  return {
    x: Math.round(sceneX + l.x * width), y: Math.round(sceneY + l.y * height),
    rotation: l.rotation ?? 0, walls: true, config,
  };
}

function imageSize(src) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => rej(new Error(`Картинка не найдена на сервере Foundry: ${src}`));
    img.src = fileUrl(src);
  });
}

// Is the file at a Data path byte-identical to `bytes`?
async function sameFile(src, bytes) {
  const r = await fetch(fileUrl(src), { cache: "no-store" });
  if (!r.ok) return false;
  const buf = new Uint8Array(await r.arrayBuffer());
  if (buf.length !== bytes.length) return false;
  for (let i = 0; i < buf.length; i++) if (buf[i] !== bytes[i]) return false;
  return true;
}

const FP = () => foundry.applications?.apps?.FilePicker?.implementation ?? FilePicker;

const MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", svg: "image/svg+xml", avif: "image/avif" };
const baseName = (p) => decodeURIComponentSafe(p.split("/").pop()).normalize("NFC");

// Create every missing segment of a Data-relative directory.
async function ensureDir(dir) {
  let cur = "";
  for (const part of dir.split("/").filter(Boolean)) {
    const parent = cur;
    cur = cur ? `${cur}/${part}` : part;
    const r = await FP().browse("data", parent).catch(() => ({ dirs: [] }));
    if (!r.dirs.some((d) => baseName(d) === part)) await FP().createDirectory("data", cur, {});
  }
}

const ACTIONS = {
  async list({ kind, search }) {
    return game.collections.get(kind).contents
      .filter((d) => !search || d.name.toLowerCase().includes(search.toLowerCase()))
      .map((d) => ({ id: d.id, name: d.name, folder: d.folder?.name ?? null, type: d.type }));
  },

  async browse({ path }) {
    const r = await FP().browse("data", path);
    return { dirs: r.dirs, files: r.files };
  },

  async createNpc({ name, image, description, folder, actorType, descriptionField, update }) {
    await imageSize(image); // fail early if the file hasn't synced yet
    const f = await getFolder(folder, "Actor");
    const data = {
      name, img: image,
      prototypeToken: { name, texture: { src: image }, actorLink: true },
    };
    if (f) data.folder = f.id;
    if (description && descriptionField) foundry.utils.setProperty(data, descriptionField, description);
    const existing = update ? game.actors.getName(name) : null;
    if (!existing && game.actors.getName(name)) {
      throw new Error(`Актёр «${name}» уже есть. Передай update=true, чтобы обновить его.`);
    }
    let actor;
    if (existing) { await existing.update(data); actor = existing; }
    else actor = await Actor.create({ ...data, type: actorType });
    return { id: actor.id, name: actor.name, type: actor.type, updated: !!existing };
  },

  async createScene({ name, image, folder, gridSize = 100, gridless = true, tokens = [], lights = [], darkness, activate, notes }) {
    const { width, height } = await imageSize(image);
    const f = await getFolder(folder, "Scene");
    const data = {
      name, width, height, padding: 0,
      background: { src: image },
      grid: { type: gridless ? 0 : 1, size: gridSize },
      tokenVision: false,
    };
    if (darkness != null) data.environment = { darknessLevel: darkness };
    if (f) data.folder = f.id;
    const scene = await Scene.create(data);

    // v14 scene levels: make sure the background also landed on the first level.
    const lvl = scene.levels?.contents?.[0];
    if (lvl && !lvl.background?.src) await lvl.update({ background: { src: image } });

    const placed = [];
    for (const [i, an] of tokens.entries()) {
      const actor = game.actors.getName(an);
      if (!actor) { placed.push({ name: an, error: "actor not found" }); continue; }
      const td = await actor.getTokenDocument({
        x: Math.round((width * (i + 1)) / (tokens.length + 1) - gridSize / 2),
        y: Math.round(height / 2 - gridSize / 2),
      });
      await scene.createEmbeddedDocuments("Token", [td.toObject()]);
      placed.push({ name: an });
    }

    let lightCount = 0;
    if (lights.length) {
      const dims = {
        width, height, sceneX: scene.dimensions?.sceneX ?? 0, sceneY: scene.dimensions?.sceneY ?? 0,
        size: scene.grid?.size ?? gridSize, distance: scene.grid?.distance ?? 1,
      };
      const made = await scene.createEmbeddedDocuments("AmbientLight", lights.map((l) => lightData(l, dims)));
      lightCount = made.length;
    }

    if (notes) {
      const j = await JournalEntry.create({ name, pages: [{ name, type: "text", text: { content: notes } }] });
      await scene.update({ journal: j.id });
    }
    try {
      const t = await scene.createThumbnail();
      await scene.update({ thumb: t.thumb });
    } catch {}
    if (activate) await scene.activate();
    return { id: scene.id, name: scene.name, width, height, tokens: placed, lights: lightCount };
  },

  // Same name + same bytes → reuse; same name + other bytes → name-2, name-3… (unless overwrite).
  async upload({ dir, name, data, overwrite }) {
    await ensureDir(dir);
    const bin = atob(data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);

    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    let target = name;
    if (!overwrite) {
      const existing = new Set((await FP().browse("data", dir)).files.map(baseName));
      for (let i = 2; existing.has(target); i++) {
        if (await sameFile(`${dir}/${target}`, bytes)) return { path: `${dir}/${target}`, uploaded: false, reused: true };
        target = `${stem}-${i}${ext}`;
      }
    }
    const file = new File([bytes], target, { type: MIME[ext.slice(1).toLowerCase()] ?? "application/octet-stream" });
    const r = await FP().upload("data", dir, file, {}, { notify: false });
    if (!r || r.status === "error" || r.status === "failure") throw new Error(r?.message ?? "upload failed");
    return { path: r.path ?? `${dir}/${target}`, uploaded: true, bytes: bytes.length };
  },

  async eval({ code }) {
    const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
    const r = await new AsyncFn(code)();
    try { return JSON.parse(JSON.stringify(r ?? null)); } catch { return String(r); }
  },
};
