const MOD = "foundry-mcp-bridge";
let ws = null;

Hooks.once("init", () => {
  game.settings.register(MOD, "url", {
    name: "MCP server URL",
    hint: "WebSocket локального MCP-сервера (на машине, где открыт браузер GM).",
    scope: "client", config: true, type: String, default: "ws://127.0.0.1:7777",
    onChange: () => ws?.close(),
  });
  game.settings.register(MOD, "token", {
    name: "MCP token",
    hint: "Тот же секрет, что token в server/config.json. Без него сервер не примет подключение.",
    scope: "client", config: true, type: String, default: "",
    onChange: () => ws?.close(),
  });
  game.settings.register(MOD, "enabled", {
    name: "Подключаться к MCP", scope: "client", config: true, type: Boolean, default: true,
    onChange: (v) => (v ? game.user.isGM && connect() : ws?.close()),
  });
});

Hooks.once("ready", () => { if (game.user.isGM) connect(); });

let warnedNoToken = false;
function connect() {
  if (ws || !game.settings.get(MOD, "enabled")) return;
  const token = game.settings.get(MOD, "token");
  if (!token) {
    if (!warnedNoToken) ui.notifications.warn(`${MOD}: задай MCP token в настройках модуля (тот же, что в config.json)`);
    warnedNoToken = true;
    return retry();
  }
  try {
    const url = new URL(game.settings.get(MOD, "url"));
    url.searchParams.set("token", token);
    ws = new WebSocket(url);
  } catch { ws = null; return retry(); }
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

// Folder by name or path. A bare name ("Бал") matches a folder of that name at any depth, else
// one is created at the top. A path ("Леди 2.5/Бал", or "/Бал" for the top level) is walked from the
// top, creating what's missing under the right parent.
async function getFolder(spec, type) {
  const parts = (spec ?? "").split("/").map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  if (parts.length === 1 && !spec.trim().startsWith("/")) {
    return game.folders.find((f) => f.type === type && f.name === parts[0])
      ?? (await Folder.create({ name: parts[0], type }));
  }
  const max = globalThis.CONST?.FOLDER_MAX_DEPTH ?? 4;
  if (parts.length > max) throw new Error(`Папки Foundry вкладываются не глубже ${max} уровней: ${spec}`);
  let parent = null;
  for (const name of parts) {
    parent = game.folders.find((f) => f.type === type && f.name === name && (f.folder?.id ?? null) === (parent?.id ?? null))
      ?? (await Folder.create({ name, type, folder: parent?.id ?? null }));
  }
  return parent;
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

// Scene by id or name; without a key, the scene the GM is looking at.
function findScene(key) {
  const s = key ? (game.scenes.get(key) ?? game.scenes.getName(key)) : canvas?.scene;
  if (!s) throw new Error(key ? `Сцена не найдена: ${key}` : "У GM не открыта сцена — укажи scene");
  return s;
}

// The image area of a scene in canvas px (without padding) and its grid scale.
function sceneDims(scene) {
  const d = scene.dimensions ?? {};
  return {
    width: d.sceneWidth ?? scene.width, height: d.sceneHeight ?? scene.height,
    sceneX: d.sceneX ?? 0, sceneY: d.sceneY ?? 0,
    size: scene.grid?.size ?? 100, distance: scene.grid?.distance ?? 1,
  };
}

const addLights = (scene, lights) =>
  scene.createEmbeddedDocuments("AmbientLight", lights.map((l) => lightData(l, sceneDims(scene))));

// Height in px of a token's visible image: its w×h box, the texture fit mode and scaleY.
function tokenImageHeight({ wPx, hPx, imgRatio, fit = "contain", scaleY = 1 }) {
  const byWidth = wPx / imgRatio;
  const h = fit === "fill" || fit === "height" ? hPx
    : fit === "width" ? byWidth
    : fit === "cover" ? Math.max(hPx, byWidth)
    : Math.min(hPx, byWidth); // contain (default)
  return h * Math.abs(scaleY);
}

// Top-left y of a token box so the bottom of its image sits on `bottom`.
// The image hangs on the box centre at anchorY: it spans centre - anchorY*imgH … centre + (1-anchorY)*imgH.
const yForBottom = (bottom, hPx, imgH, anchorY = 0.5) => Math.round(bottom - (1 - anchorY) * imgH - hPx / 2);

// Centre x of the widest free stretch of [left, right], given occupied [a, b] spans.
function freeSpotX(left, right, taken) {
  let best = { len: -1, x: (left + right) / 2 }, cur = left;
  for (const [a, b] of [...taken].sort((p, q) => p[0] - q[0])) {
    if (a - cur > best.len) best = { len: a - cur, x: (cur + a) / 2 };
    cur = Math.max(cur, b);
  }
  if (right - cur > best.len) best = { len: right - cur, x: (cur + right) / 2 };
  return best.x;
}

// The given ids, all of which must exist in the collection.
function pickIds(collection, ids = [], what) {
  const missing = ids.filter((id) => !collection.get(id));
  if (missing.length) throw new Error(`${what} не найден: ${missing.join(", ")}`);
  return ids;
}

// ---- Music ----
// Volumes come in and go out as the 0..1 slider value of Foundry's UI; documents store the linear gain.
const AH = () => foundry.audio?.AudioHelper;
const toGain = (x) => AH()?.inputToVolume?.(x) ?? x;
const toSlider = (v) => Math.round((AH()?.volumeToInput?.(v) ?? v) * 100) / 100;
const MODES = { disabled: -1, sequential: 0, shuffle: 1, simultaneous: 2 };
const modeName = (m) => Object.keys(MODES).find((k) => MODES[k] === m) ?? String(m);

// Values for a smooth change from → to over `duration` s at `rate` steps a second; ends exactly on `to`.
function volumeSteps(from, to, duration = 0, rate = 5) {
  const n = Math.max(1, Math.round(duration * rate));
  return Array.from({ length: n }, (_, i) => (i === n - 1 ? to : from + ((to - from) * (i + 1)) / n));
}

// Track title from a path or URL: last segment, decoded, without extension.
const trackName = (p) => baseName(p.split(/[?#]/)[0]).replace(/\.[^.]+$/, "");

function findPlaylist(key) {
  const p = game.playlists.get(key) ?? game.playlists.getName(key);
  if (!p) throw new Error(`Плейлист не найден: ${key}`);
  return p;
}

async function getPlaylist(name, mode = "disabled") {
  return game.playlists.get(name) ?? game.playlists.getName(name)
    ?? (await Playlist.create({ name, mode: MODES[mode] ?? MODES.disabled }));
}

function findSound(playlist, key) {
  const k = String(key).toLowerCase();
  const s = playlist.sounds.get(key) ?? playlist.sounds.find((x) => x.name === key || x.path === key)
    ?? playlist.sounds.find((x) => x.name.toLowerCase().includes(k));
  if (!s) throw new Error(`В плейлисте «${playlist.name}» нет трека «${key}»`);
  return s;
}

// The playlist's sound with this path, or a new one.
async function soundFor(playlist, path, name) {
  const s = playlist.sounds.find((x) => x.path === path);
  if (s) return { sound: s, reused: true };
  const [made] = await playlist.createEmbeddedDocuments("PlaylistSound", [{ name: name || trackName(path), path, volume: toGain(0.5) }]);
  return { sound: made, reused: false };
}

const soundInfo = (s) => ({ id: s.id, name: s.name, path: s.path, playing: s.playing, volume: toSlider(s.volume), repeat: s.repeat });
const playingSounds = () => game.playlists.contents.flatMap((p) => p.sounds.contents.filter((s) => s.playing));

async function fadeVolume(sounds, volume, duration) {
  const target = toGain(volume);
  const from = sounds.map((s) => s.volume);
  const steps = volumeSteps(0, 1, duration);
  for (const [i, t] of steps.entries()) {
    await Promise.all(sounds.map((s, j) => s.update({ volume: from[j] + (target - from[j]) * t })));
    if (i < steps.length - 1) await new Promise((r) => setTimeout(r, 200));
  }
}

// "#rrggbb" → hue 0..1, as Scene environment.base.hue expects.
function hexHue(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b), d = max - Math.min(r, g, b);
  if (!d) return 0;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return Math.round((((h * 60) + 360) % 360) / 360 * 1000) / 1000;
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

const MIME = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", svg: "image/svg+xml", avif: "image/avif",
  mp3: "audio/mpeg", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", wav: "audio/wav", m4a: "audio/mp4",
  flac: "audio/flac", webm: "audio/webm",
};
const AUDIO_EXT = ["mp3", "ogg", "oga", "opus", "wav", "m4a", "flac", "webm"];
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

  async createScene({ name, image, folder, gridSize = 100, gridless = true, tokens = [], lights = [], darkness, activate, notes, playlist, sound }) {
    const pl = playlist ? findPlaylist(playlist) : null; // fail before creating anything
    const ps = pl && sound ? findSound(pl, sound) : null;
    const { width, height } = await imageSize(image);
    const f = await getFolder(folder, "Scene");
    const data = {
      name, width, height, padding: 0,
      background: { src: image },
      grid: { type: gridless ? 0 : 1, size: gridSize },
      tokenVision: false,
    };
    if (darkness != null) data.environment = { darknessLevel: darkness };
    if (pl) Object.assign(data, { playlist: pl.id, playlistSound: ps?.id ?? null });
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

    const lightIds = lights.length ? (await addLights(scene, lights)).map((l) => l.id) : [];

    if (notes) {
      const j = await JournalEntry.create({ name, pages: [{ name, type: "text", text: { content: notes } }] });
      await scene.update({ journal: j.id });
    }
    try {
      const t = await scene.createThumbnail();
      await scene.update({ thumb: t.thumb });
    } catch {}
    if (activate) await scene.activate();
    return { id: scene.id, name: scene.name, width, height, tokens: placed, lights: lightIds };
  },

  async addLights({ scene: key, lights }) {
    const scene = findScene(key);
    const made = await addLights(scene, lights);
    return { scene: scene.name, lights: made.map((l) => l.id) };
  },

  // Token whose image stands on the bottom edge of the scene, at x (fraction of the scene width)
  // or, without x, in the widest gap between the tokens already there.
  async placeToken({ scene: key, actor: who, x, hidden }) {
    const scene = findScene(key);
    const actor = game.actors.get(who) ?? game.actors.getName(who);
    if (!actor) throw new Error(`Актёр не найден: ${who}`);
    const d = sceneDims(scene);
    const proto = actor.prototypeToken;
    const tex = proto.texture ?? {};
    const wPx = (proto.width ?? 1) * d.size, hPx = (proto.height ?? 1) * d.size;
    let imgRatio = 1;
    try { const s = await imageSize(tex.src || actor.img); imgRatio = s.width / s.height; } catch {}
    const imgH = tokenImageHeight({ wPx, hPx, imgRatio, fit: tex.fit, scaleY: tex.scaleY ?? 1 });

    const left = d.sceneX, right = d.sceneX + d.width;
    const taken = scene.tokens.contents.map((t) => [t.x, t.x + (t.width ?? 1) * d.size]);
    let cx = x != null ? left + x * d.width : freeSpotX(left, right, taken);
    if (wPx < d.width) cx = Math.min(Math.max(cx, left + wPx / 2), right - wPx / 2);

    const td = await actor.getTokenDocument({
      x: Math.round(cx - wPx / 2), y: yForBottom(d.sceneY + d.height, hPx, imgH, tex.anchorY ?? 0.5), hidden: !!hidden,
    });
    const [t] = await scene.createEmbeddedDocuments("Token", [td.toObject()]);
    return { id: t.id, scene: scene.name, actor: actor.name, x: t.x, y: t.y };
  },

  // What is on a scene, positions as fractions of the scene image (same units as lights / x on input).
  async sceneInfo({ scene: key }) {
    const scene = findScene(key);
    const d = sceneDims(scene);
    const fx = (px) => Math.round(((px - d.sceneX) / d.width) * 1000) / 1000;
    const fy = (px) => Math.round(((px - d.sceneY) / d.height) * 1000) / 1000;
    const env = scene.environment ?? {};
    return {
      id: scene.id, name: scene.name, active: scene.active,
      darkness: env.darknessLevel, weather: scene.weather || null,
      tokens: scene.tokens.contents.map((t) => ({
        id: t.id, name: t.name, actor: t.actor?.name ?? null,
        x: fx(t.x + ((t.width ?? 1) * d.size) / 2), hidden: !!t.hidden,
      })),
      lights: scene.lights.contents.map((l) => ({
        id: l.id, x: fx(l.x), y: fy(l.y),
        radius: Math.round(((l.config.dim * d.size) / d.distance / d.width) * 1000) / 1000,
        color: l.config.color ? (l.config.color.css ?? String(l.config.color)) : null,
        animation: l.config.animation?.type || null,
      })),
    };
  },

  async removeLights({ scene: key, ids, all }) {
    const scene = findScene(key);
    const del = all ? scene.lights.contents.map((l) => l.id) : pickIds(scene.lights, ids, "Свет");
    if (del.length) await scene.deleteEmbeddedDocuments("AmbientLight", del);
    return { scene: scene.name, removed: del.length };
  },

  // By token ids, by actor (every token of that actor, or token name), or all.
  async removeTokens({ scene: key, ids, actor, all }) {
    const scene = findScene(key);
    let del;
    if (all) del = scene.tokens.contents.map((t) => t.id);
    else if (actor) {
      del = scene.tokens.contents
        .filter((t) => t.actorId === actor || t.actor?.name === actor || t.name === actor).map((t) => t.id);
      if (!del.length) throw new Error(`На сцене «${scene.name}» нет токенов «${actor}»`);
    } else del = pickIds(scene.tokens, ids, "Токен");
    if (del.length) await scene.deleteEmbeddedDocuments("Token", del);
    return { scene: scene.name, removed: del.length };
  },

  async musicStatus() {
    const sc = canvas?.scene;
    return {
      playlists: game.playlists.contents.map((p) => ({
        id: p.id, name: p.name, mode: modeName(p.mode), playing: p.playing, fade: p.fade ? p.fade / 1000 : 0,
        sounds: p.sounds.contents.map(soundInfo),
      })),
      playing: playingSounds().map((s) => ({ playlist: s.parent.name, ...soundInfo(s) })),
      scene: sc ? { name: sc.name, playlist: sc.playlist?.name ?? null, sound: sc.playlistSound?.name ?? null } : null,
    };
  },

  // Audio files under the given Data folders whose name contains `query`.
  async findAudio({ query = "", roots = [], depth = 5, limit = 50 }) {
    const q = query.normalize("NFC").toLowerCase();
    const found = [];
    let queue = roots.map((r) => [r, 0]), browsed = 0;
    while (queue.length && found.length < limit && browsed < 300) {
      const [dir, d] = queue.shift();
      browsed++;
      const r = await FP().browse("data", dir).catch(() => null);
      if (!r) continue;
      for (const f of r.files) {
        const name = baseName(f);
        const ext = name.split(".").pop().toLowerCase();
        if (AUDIO_EXT.includes(ext) && name.toLowerCase().includes(q)) {
          found.push({ name, path: `${dir}/${name}` });
          if (found.length >= limit) break;
        }
      }
      if (d < depth) queue.push(...r.dirs.map((x) => [`${dir}/${baseName(x)}`, d + 1]));
    }
    return { query, found, truncated: found.length >= limit };
  },

  async addMusic({ playlist, tracks, mode }) {
    const pl = await getPlaylist(playlist, mode);
    const added = [];
    for (const t of tracks) {
      const { sound, reused } = await soundFor(pl, t.path, t.name);
      added.push({ ...soundInfo(sound), reused });
    }
    return { playlist: pl.name, mode: modeName(pl.mode), tracks: added };
  },

  // A track by path (added to `playlist` if needed), a track of a playlist, or a whole playlist.
  async playMusic({ playlist, sound, path, name, volume, fade, repeat, stopOthers = true }) {
    let pl, s = null;
    if (path) { pl = await getPlaylist(playlist); s = (await soundFor(pl, path, name)).sound; }
    else { pl = findPlaylist(playlist); if (sound) s = findSound(pl, sound); }
    const targets = s ? [s] : pl.sounds.contents;

    const upd = {};
    if (volume != null) upd.volume = toGain(volume);
    if (fade != null) upd.fade = fade * 1000;
    if (repeat != null && s) upd.repeat = repeat;
    if (Object.keys(upd).length) await Promise.all(targets.map((x) => x.update(upd)));

    if (stopOthers) {
      for (const x of playingSounds()) {
        if (x.parent === pl && (!s || x === s)) continue;
        if (fade != null) await x.update({ fade: fade * 1000 });
        await x.parent.stopSound(x);
      }
    }
    if (s) await pl.playSound(s); else await pl.playAll();
    return { playlist: pl.name, playing: s ? soundInfo(s) : pl.sounds.contents.filter((x) => x.playing).map(soundInfo) };
  },

  async stopMusic({ playlist, sound, fade }) {
    const pl = playlist ? findPlaylist(playlist) : null;
    const targets = pl && sound ? [findSound(pl, sound)]
      : playingSounds().filter((x) => !pl || x.parent === pl);
    for (const x of targets) {
      if (fade != null) await x.update({ fade: fade * 1000 });
      await x.parent.stopSound(x);
    }
    return { stopped: targets.map((x) => `${x.parent.name}: ${x.name}`) };
  },

  async musicNext({ playlist }) {
    let pl;
    if (playlist) pl = findPlaylist(playlist);
    else {
      const on = game.playlists.contents.filter((p) => p.playing);
      if (on.length !== 1) throw new Error(on.length ? `Играет несколько плейлистов: ${on.map((p) => p.name).join(", ")} — укажи playlist` : "Ничего не играет");
      pl = on[0];
    }
    await pl.playNext();
    return { playlist: pl.name, playing: pl.sounds.contents.filter((x) => x.playing).map(soundInfo) };
  },

  // Volume of a track, of every track of a playlist, or of everything playing; smooth over `duration` s.
  async musicVolume({ playlist, sound, volume, duration = 0 }) {
    const pl = playlist ? findPlaylist(playlist) : null;
    const sounds = pl ? (sound ? [findSound(pl, sound)] : pl.sounds.contents) : playingSounds();
    if (!sounds.length) throw new Error("Ничего не играет — укажи playlist");
    await fadeVolume(sounds, volume, duration);
    return { volume, sounds: sounds.map((s) => `${s.parent.name}: ${s.name}`) };
  },

  async setPlaylist({ playlist, mode, fade }) {
    const pl = findPlaylist(playlist);
    const upd = {};
    if (mode) upd.mode = MODES[mode];
    if (fade != null) upd.fade = fade * 1000;
    await pl.update(upd);
    return { playlist: pl.name, mode: modeName(pl.mode), fade: pl.fade ? pl.fade / 1000 : 0 };
  },

  // Music Foundry starts when the scene is activated; empty playlist unbinds.
  async setSceneMusic({ scene: key, playlist, sound }) {
    const scene = findScene(key);
    const pl = playlist ? findPlaylist(playlist) : null;
    const s = pl && sound ? findSound(pl, sound) : null;
    await scene.update({ playlist: pl?.id ?? null, playlistSound: s?.id ?? null });
    return { scene: scene.name, playlist: pl?.name ?? null, sound: s?.name ?? null };
  },

  async setAtmosphere({ scene: key, darkness, weather, tint, transition }) {
    const scene = findScene(key);
    const upd = {};
    if (weather != null) {
      const known = Object.keys(CONFIG.weatherEffects ?? {});
      if (weather && known.length && !known.includes(weather)) {
        throw new Error(`Неизвестная погода «${weather}». Есть: ${known.join(", ")}`);
      }
      upd.weather = weather;
    }
    if (tint) {
      if (tint.color) upd["environment.base.hue"] = hexHue(tint.color);
      upd["environment.base.intensity"] = tint.intensity ?? (tint.color ? 0.5 : 0);
    }
    if (darkness != null) upd["environment.darknessLevel"] = darkness;
    await scene.update(upd, transition ? { animateDarkness: transition * 1000 } : {});
    const env = scene.environment ?? {};
    return {
      scene: scene.name, darkness: env.darknessLevel, weather: scene.weather || null,
      tint: { hue: env.base?.hue, intensity: env.base?.intensity },
    };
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
