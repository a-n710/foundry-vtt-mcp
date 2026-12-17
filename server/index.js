// MCP server <-> Foundry bridge.
// Claude Code talks to this over stdio; the Foundry module (running in the GM's
// browser tab) connects here over ws://127.0.0.1:PORT and executes commands.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebSocketServer } from "ws";
import { z } from "zod";
import { config } from "./config.js";
import path from "node:path";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";
import crypto from "node:crypto";

const PORT = config().port; // the only setting that needs a restart

let sock = null;
let hello = null;
let wsError = null;
let authError = null; // why the last connection attempt was refused
let seq = 0;
const pending = new Map();
// stdout is the MCP channel: diagnostics go to stderr only.
const log = (...a) => console.error("[foundry-mcp]", ...a);

function rejectAll(reason) {
  for (const [id, p] of pending) { pending.delete(id); p.reject(new Error(reason)); }
}

// Shared secret: the module connects to ws://…/?token=<config.token>. Checked during the handshake,
// so a refused client never replaces the connected bridge. No token configured → nobody gets in.
function verifyClient({ req }, done) {
  const want = config().token || "";
  const got = new URL(req.url, "ws://x").searchParams.get("token") || "";
  const ok = want && got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
  if (ok) return done(true);
  authError = want
    ? `отклонено подключение с неверным токеном (origin ${req.headers.origin || "?"})`
    : "token не задан в config.json: задай его и тот же в настройках модуля";
  log(authError);
  done(false, 401, "Unauthorized");
}

const wss = new WebSocketServer({ host: "127.0.0.1", port: PORT, verifyClient });
// E.g. EADDRINUSE when a second Claude session starts this server: keep MCP alive, report via foundry_status.
wss.on("error", (e) => { wsError = e.message; log("websocket server error:", e.message); });
wss.on("listening", () => log(`listening on ws://127.0.0.1:${PORT}`));
wss.on("connection", (ws, req) => {
  if (sock && sock !== ws) { log("new Foundry client replaces the old one"); sock.close(); rejectAll("Foundry переподключился"); }
  sock = ws; authError = null;
  log("Foundry connected from", req.headers.origin || "?");
  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.type === "hello") { hello = msg; return; }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    msg.ok ? p.resolve(msg.result) : p.reject(new Error(msg.error));
  });
  ws.on("close", () => {
    if (sock !== ws) return;
    sock = null; hello = null;
    rejectAll("Foundry отключился во время выполнения команды");
    log("Foundry disconnected");
  });
  ws.on("error", (e) => log("socket error:", e.message));
});

function call(action, params = {}, timeout = 30000) {
  if (!sock || sock.readyState !== 1) {
    throw new Error(wsError
      ? `WebSocket-сервер не запущен (${wsError}). Возможно, порт ${PORT} занят другой сессией Claude.`
      : "Foundry не подключён: открой мир под GM с включённым модулем foundry-mcp-bridge."
        + (authError ? ` Последняя попытка: ${authError}.` : ""));
  }
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    sock.send(JSON.stringify({ id, action, params }));
    setTimeout(() => { if (pending.delete(id)) reject(new Error(`timeout (${action}, ${timeout / 1000}s)`)); }, timeout);
  });
}

// Where uploaded images go inside Foundry Data: <uploadRoot>/<dir for type>/<subfolder>/<file>.
// One safe path segment: no slashes, no "..", NFC (macOS may hand out NFD names for Cyrillic).
const seg = (s) => s.normalize("NFC").replace(/[\\/:*?"<>|]+/g, "_").replace(/^\.+/, "").trim();
const joinDir = (...parts) => parts.filter(Boolean).flatMap((p) => p.split("/")).filter(Boolean).join("/");
// A relative path sanitized per segment ("a/../b" → "a/b"), so nothing can climb out of uploadRoot.
const safePath = (s) => joinDir(...String(s).split("/").map(seg));
const typeDir = (type) => safePath(config().typeDirs[type] ?? type);

// Local folder and its synced copy on the Foundry machine, for images or music.
const roots = (cfg, kind = "image") => kind === "music"
  ? { local: cfg.music.localRoot, sync: cfg.music.syncRoot, label: "music.localRoot" }
  : { local: cfg.localImagesRoot, sync: cfg.ssh.syncRoot, label: "localImagesRoot" };

// A local file for the argument, or null if it is a Foundry Data path / URL.
// Absolute or ~/ paths must exist; relative ones are local only if they exist under the kind's local root.
function toLocalPath(p, kind = "image") {
  if (!p || /^https?:\/\//.test(p)) return null;
  if (p.startsWith("~/")) p = path.join(os.homedir(), p.slice(2));
  if (path.isAbsolute(p)) {
    if (!existsSync(p)) throw new Error(`Локальный файл не найден: ${p}`);
    return p;
  }
  const root = roots(config(), kind).local;
  const abs = root ? path.join(root, p) : null;
  return abs && existsSync(abs) ? abs : null;
}

// Copies <sync copy> → <Data>/<dir>/<name> on the Foundry machine with the same dedupe rule as the
// browser upload (same bytes → reuse, other bytes → name-2…). Exit 3 = source not synced yet.
const REMOTE_COPY = `set -e
src=$1; dir=$2; name=$3; overwrite=$4; alt=$5
# Args arrive single-quoted, so expand a leading ~/ ourselves.
case $src in "~/"*) src="$HOME/\${src#??}";; esac
case $alt in "~/"*) alt="$HOME/\${alt#??}";; esac
case $dir in "~/"*) dir="$HOME/\${dir#??}";; esac
# Same name in the other Unicode form (macOS NFD vs Linux NFC).
[ -f "$src" ] || { [ -n "$alt" ] && [ -f "$alt" ] && src=$alt; }
[ -f "$src" ] || exit 3
mkdir -p "$dir"
stem=\${name%.*}; ext=; case $name in ?*.*) ext=".\${name##*.}";; esac
target=$name; i=2
if [ "$overwrite" != 1 ]; then
  while [ -e "$dir/$target" ]; do
    if cmp -s "$src" "$dir/$target"; then echo "REUSED $target"; exit 0; fi
    target="$stem-$i$ext"; i=$((i+1))
  done
fi
cp "$src" "$dir/$target"
chmod a+r "$dir/$target" || true
echo "COPIED $target"
`;
const shq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

function ssh(host, args, input, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const p = spawn("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host,
      `sh -s -- ${args.map(shq).join(" ")}`], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const t = setTimeout(() => p.kill(), timeout);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => { clearTimeout(t); reject(e); });
    p.on("close", (code) => { clearTimeout(t); resolve({ code, out: out.trim(), err: err.trim() }); });
    p.stdin.end(input);
  });
}

async function copyViaSsh(cfg, local, dir, name, overwrite, kind = "image") {
  const { local: root, sync, label } = roots(cfg, kind);
  if (!sync) return { skip: `не задан syncRoot для ${label}` };
  const rel = root ? path.relative(root, local) : "..";
  if (rel.startsWith("..") || path.isAbsolute(rel)) return { skip: `файл вне ${label}` };
  const remote = `${sync}/${rel.split(path.sep).join("/")}`;
  const src = remote.normalize("NFC");
  const r = await ssh(cfg.ssh.host,
    [src, `${cfg.ssh.dataRoot}/${dir}`, name, overwrite ? "1" : "0", remote.normalize("NFD")], REMOTE_COPY);
  if (r.code === 3) return { skip: `на сервере ещё нет ${src}` };
  const m = /^(REUSED|COPIED) (.+)$/m.exec(r.out);
  if (r.code !== 0 || !m) return { skip: `ssh: ${r.err || r.out || `exit ${r.code}`}` };
  return { path: `${dir}/${m[2]}`, uploaded: m[1] === "COPIED", reused: m[1] === "REUSED", via: "ssh" };
}

// Local file → put into the type folder (SSH copy if configured, else browser upload) and
// return its Data path; Foundry path → as is.
async function ensureUploaded(image, type, subfolder, overwrite = false, kind = "image") {
  const local = toLocalPath(image, kind);
  if (!local) return { path: image, uploaded: false };
  const cfg = config();
  const td = typeDir(type);
  if (!td) throw new Error(`Недопустимый тип: ${type}`);
  const dir = joinDir(cfg.uploadRoot, td, subfolder && safePath(subfolder));
  const name = seg(path.basename(local));
  let sshNote;
  if (cfg.ssh.host && cfg.ssh.dataRoot) {
    const r = await copyViaSsh(cfg, local, dir, name, overwrite, kind).catch((e) => ({ skip: `ssh: ${e.message}` }));
    if (r.path) return r;
    sshNote = r.skip;
    log("ssh copy skipped:", sshNote);
  }
  const data = await fs.readFile(local);
  const r = await call("upload", { dir, name, data: data.toString("base64"), overwrite }, 120000);
  return { ...r, via: "browser", ...(sshNote ? { sshFallback: sshNote } : {}) };
}

const text = (o) => ({ content: [{ type: "text", text: typeof o === "string" ? o : JSON.stringify(o, null, 2) }] });
const wrap = (fn) => async (args) => {
  try { return text(await fn(args)); }
  catch (e) { return { ...text(`Ошибка: ${e.message}`), isError: true }; }
};

const server = new McpServer({ name: "foundry", version: "0.1.0" });

server.tool("foundry_status", "Подключён ли Foundry, мир, система, типы актёров и текущий config.json (путь к нему — config._file).", {},
  wrap(async () => ({
    connected: !!sock, ...(hello || {}),
    ...(wsError ? { wsError } : {}),
    ...(!sock && authError ? { authError } : {}),
    config: { ...config(), token: config().token ? "***" : "", ...(config().port !== PORT ? { portNote: `порт ${PORT}, смена порта — после перезапуска` } : {}) },
  })));

server.tool("foundry_list", "Список актёров / сцен / журналов (имя, id, папка).",
  { kind: z.enum(["Actor", "Scene", "JournalEntry"]), search: z.string().optional() },
  wrap((a) => call("list", a)));

server.tool("foundry_browse", "Посмотреть файлы в папке Foundry Data. Без path — корень загрузок.",
  { path: z.string().optional().describe("Путь в Foundry Data, по умолчанию uploadRoot из конфига") },
  wrap((a) => call("browse", { path: a.path || config().uploadRoot })));

// Tools are split by risk so permissions can be granted per tool name:
//   safe (only add things): foundry_create_npc, foundry_create_scene, foundry_upload,
//                           foundry_add_lights, foundry_place_token
//   changes existing data:  foundry_update_npc (may overwrite the image file), foundry_activate_scene,
//                           foundry_set_atmosphere, foundry_remove_lights, foundry_remove_tokens,
//                           foundry_play_music, foundry_stop_music, foundry_music_next, foundry_music_volume,
//                           foundry_set_playlist, foundry_set_scene_music
//   read-only also: foundry_scene_info, foundry_music_status, foundry_find_audio; adds also: foundry_add_music
const subfolderArg = { subfolder: z.string().optional().describe("Подпапка (можно путь a/b) внутри папки типа; по умолчанию = folder") };
const folderDesc = (kind) => `Папка ${kind} в Foundry. Имя — ищется на любом уровне, иначе создаётся в корне. ` +
  "Путь «Стол/Сессия 3» (или «/Имя» — от корня) — недостающие папки создаются с нужным родителем, до 4 уровней.";
const npcArgs = {
  name: z.string(),
  image: z.string().describe("Локальный путь (абсолютный или относительно localImagesRoot) — будет загружен; или путь в Foundry Data"),
  description: z.string().optional().describe("HTML/текст описания"),
  folder: z.string().optional().describe(folderDesc("актёров")),
  actorType: z.string().optional().describe("Тип актёра, по умолчанию npc.actorType из конфига"),
  descriptionField: z.string().optional().describe("Поле описания, по умолчанию npc.descriptionField из конфига"),
  ...subfolderArg,
};

async function npcCall({ subfolder, ...a }, { update, overwrite }) {
  const { npc } = config();
  const actorType = a.actorType || npc.actorType;
  const img = await ensureUploaded(a.image, actorType, subfolder ?? a.folder, overwrite);
  const r = await call("createNpc", {
    ...a, image: img.path, actorType, update,
    descriptionField: a.descriptionField ?? npc.descriptionField,
  });
  return { ...r, image: img };
}

const actorExists = async (name) =>
  (await call("list", { kind: "Actor", search: name })).some((d) => d.name === name);

server.tool("foundry_create_npc",
  "Создать НОВОГО NPC-актёра: одна картинка = портрет и токен. Ничего не перезаписывает: " +
  "если актёр с таким именем есть — ошибка (используй foundry_update_npc); файл с тем же именем, но другим содержимым сохранится как name-2.",
  npcArgs,
  wrap(async (a) => {
    if (await actorExists(a.name)) throw new Error(`Актёр «${a.name}» уже есть — для изменения используй foundry_update_npc.`);
    return npcCall(a, { update: false, overwrite: false });
  }));

server.tool("foundry_update_npc",
  "Обновить существующего NPC (по имени): портрет/токен, описание, папку. " +
  "overwriteImage=true — перезаписать файл картинки с тем же именем на сервере.",
  { ...npcArgs, overwriteImage: z.boolean().optional() },
  wrap(async ({ overwriteImage, ...a }) => {
    if (!(await actorExists(a.name))) throw new Error(`Актёра «${a.name}» нет — используй foundry_create_npc.`);
    return npcCall(a, { update: true, overwrite: !!overwriteImage });
  }));

const lightArg = z.object({
  x: z.number().min(0).max(1).describe("Центр по горизонтали, доля ширины картинки (0 — левый край, 1 — правый)"),
  y: z.number().min(0).max(1).describe("Центр по вертикали, доля высоты картинки (0 — верх, 1 — низ)"),
  radius: z.number().gt(0).max(2).describe("Радиус тусклого света, доля ширины картинки (свеча ~0.03, факел ~0.08, костёр ~0.15)"),
  bright: z.number().min(0).max(1).optional().describe("Радиус яркого света как доля radius, по умолчанию 0.5"),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe("Цвет #rrggbb (огонь ~#ff9329, луна ~#a8c8ff); без цвета — белый"),
  alpha: z.number().min(0).max(1).optional().describe("Интенсивность окраски, по умолчанию 0.5"),
  animation: z.string().optional().describe("Анимация Foundry: torch, flame, pulse, fog, wave, ghost, energy, … Без неё — ровный свет"),
  angle: z.number().gt(0).max(360).optional().describe("Угол конуса в градусах (окно, прожектор); по умолчанию 360"),
  rotation: z.number().optional().describe("Направление конуса в градусах"),
});

server.tool("foundry_create_scene",
  "Создать сцену с фоном из картинки (размер берётся из картинки), опционально поставить токены актёров и свет. " +
  "Чтобы расставить свет по картинке: посмотри картинку, найди источники (факелы, лампы, окна, костры, магию) " +
  "и передай lights с координатами в долях картинки; для тёмной сцены задай darkness. " +
  "Сцена не активируется (для этого foundry_activate_scene), файлы не перезаписываются.",
  {
    name: z.string(),
    image: z.string(),
    folder: z.string().optional().describe(folderDesc("сцен")),
    gridSize: z.number().optional().describe("px на клетку, по умолчанию 100"),
    gridless: z.boolean().optional().describe("Без сетки (по умолчанию true)"),
    tokens: z.array(z.string()).optional().describe("Имена актёров, чьи токены поставить на сцену"),
    notes: z.string().optional().describe("Текст в журнал, привязанный к сцене"),
    lights: z.array(lightArg).optional().describe("Источники света на сцене"),
    darkness: z.number().min(0).max(1).optional().describe("Темнота сцены: 0 — день, 1 — ночь; без света источники почти не видны"),
    playlist: z.string().optional().describe("Плейлист, который Foundry включит при активации сцены"),
    sound: z.string().optional().describe("Конкретный трек этого плейлиста"),
    ...subfolderArg,
  },
  wrap(async ({ subfolder, ...a }) => {
    const img = await ensureUploaded(a.image, "scene", subfolder ?? a.folder, false);
    const r = await call("createScene", { ...a, activate: false, image: img.path }, 60000);
    return { ...r, image: img };
  }));

server.tool("foundry_activate_scene",
  "Активировать сцену (показать игрокам) по имени или id.",
  { scene: z.string().describe("Имя или id сцены") },
  wrap((a) => call("eval", {
    code: `const k = ${JSON.stringify(a.scene)};
      const s = game.scenes.get(k) ?? game.scenes.getName(k);
      if (!s) throw new Error("Сцена не найдена: " + k);
      await s.activate(); return { id: s.id, name: s.name, active: s.active };`,
  })));

const sceneArg = { scene: z.string().optional().describe("Имя или id сцены; по умолчанию — сцена, открытая у GM") };

server.tool("foundry_add_lights",
  "Добавить свет на существующую сцену (старый свет не трогается). Посмотри фон сцены, найди источники " +
  "и передай их в долях картинки — как lights в foundry_create_scene.",
  { ...sceneArg, lights: z.array(lightArg).min(1) },
  wrap((a) => call("addLights", a)));

server.tool("foundry_place_token",
  "Поставить токен актёра на сцену так, чтобы низ его картинки стоял на нижнем краю сцены. " +
  "Без x — в самое свободное место между уже стоящими токенами.",
  {
    actor: z.string().describe("Имя или id актёра"),
    ...sceneArg,
    x: z.number().min(0).max(1).optional().describe("Центр токена по горизонтали, доля ширины сцены (0 — левый край, 1 — правый)"),
    hidden: z.boolean().optional().describe("Скрыть токен от игроков"),
  },
  wrap((a) => call("placeToken", a)));

server.tool("foundry_scene_info",
  "Что стоит на сцене: токены и свет с id и позициями в долях картинки, темнота, погода. " +
  "Используй перед удалением, чтобы найти нужные id.",
  { ...sceneArg },
  wrap((a) => call("sceneInfo", a)));

server.tool("foundry_remove_lights",
  "Убрать свет со сцены: по id (из foundry_scene_info) или весь (all=true).",
  { ...sceneArg, ids: z.array(z.string()).optional(), all: z.boolean().optional() },
  wrap((a) => {
    if (!a.all && !a.ids?.length) throw new Error("Укажи ids или all=true");
    return call("removeLights", a);
  }));

server.tool("foundry_remove_tokens",
  "Убрать токены со сцены: по id (из foundry_scene_info), все токены актёра (actor) или все (all=true). Актёры не удаляются.",
  {
    ...sceneArg,
    ids: z.array(z.string()).optional(),
    actor: z.string().optional().describe("Имя или id актёра (или имя токена)"),
    all: z.boolean().optional(),
  },
  wrap((a) => {
    if (!a.all && !a.actor && !a.ids?.length) throw new Error("Укажи ids, actor или all=true");
    return call("removeTokens", a);
  }));

server.tool("foundry_set_atmosphere",
  "Изменить атмосферу сцены: темноту, погоду, цветовой оттенок. Меняет только переданное.",
  {
    ...sceneArg,
    darkness: z.number().min(0).max(1).optional().describe("Темнота: 0 — день, 1 — ночь"),
    weather: z.string().optional().describe("Погода Foundry: rain, rainStorm, snow, blizzard, fog, leaves, …; пустая строка — убрать"),
    tint: z.object({
      color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe("Оттенок #rrggbb (холодная ночь ~#4060ff, закат ~#ff8040)"),
      intensity: z.number().min(0).max(1).optional().describe("Сила оттенка, по умолчанию 0.5; 0 — убрать оттенок"),
    }).optional(),
    transition: z.number().min(0).max(60).optional().describe("Плавный переход темноты, секунды"),
  },
  wrap((a) => {
    if (a.darkness == null && a.weather == null && !a.tint) throw new Error("Нечего менять: передай darkness, weather или tint");
    return call("setAtmosphere", a);
  }));

// ---- Music: everything goes through Foundry playlists, so all clients hear it. ----
// Track source: local file (music.localRoot or absolute) → uploaded to <uploadRoot>/music; URL or Data path → as is.
async function audioPath(source) {
  const r = await ensureUploaded(source, "music", undefined, false, "music");
  return r.path;
}
const volumeArg = z.number().min(0).max(1).describe("Громкость 0..1, как ползунок Foundry");
const fadeArg = z.number().min(0).max(30).describe("Плавное появление/затухание, секунды");
const sourceArg = z.string().describe(
  "Трек: локальный файл (абсолютный путь или относительно music.localRoot) — загрузится на сервер; путь в Foundry Data; или прямой URL на mp3/ogg");

server.tool("foundry_music_status",
  "Плейлисты Foundry с треками (режим, что играет, громкость 0..1) и музыка текущей сцены.",
  {}, wrap(() => call("musicStatus")));

server.tool("foundry_find_audio",
  "Найти аудиофайлы в Foundry Data по части имени (в папках music.audioRoots из конфига или в указанных).",
  {
    query: z.string().optional().describe("Часть имени файла; пусто — все"),
    roots: z.array(z.string()).optional().describe("Папки в Data, где искать"),
  },
  wrap((a) => call("findAudio", { query: a.query ?? "", roots: a.roots ?? config().music.audioRoots }, 60000)));

server.tool("foundry_add_music",
  "Добавить треки в плейлист (создаст его, если нет). Трек с тем же путём не дублируется. Ничего не включает.",
  {
    playlist: z.string().describe("Имя плейлиста"),
    tracks: z.array(z.object({ source: sourceArg, name: z.string().optional().describe("Название трека; по умолчанию из имени файла") })).min(1),
    mode: z.enum(["sequential", "shuffle", "simultaneous", "disabled"]).optional()
      .describe("Режим, если плейлист создаётся: подряд, вперемешку, все сразу (эмбиент), каждый трек отдельно (по умолчанию)"),
  },
  wrap(async (a) => {
    const tracks = [];
    for (const t of a.tracks) tracks.push({ path: await audioPath(t.source), name: t.name });
    return call("addMusic", { playlist: a.playlist, mode: a.mode, tracks }, 60000);
  }));

server.tool("foundry_play_music",
  "Включить музыку у всех: плейлист целиком (в его режиме), трек плейлиста (playlist + sound) или любой трек по source " +
  "(добавится в playlist, по умолчанию music.playlist из конфига). По умолчанию остальная музыка останавливается.",
  {
    playlist: z.string().optional().describe("Имя или id плейлиста"),
    sound: z.string().optional().describe("Трек плейлиста: имя, часть имени или id"),
    source: sourceArg.optional(),
    volume: volumeArg.optional(),
    fade: fadeArg.optional(),
    repeat: z.boolean().optional().describe("Повторять трек"),
    stopOthers: z.boolean().optional().describe("Остановить остальную музыку (по умолчанию true)"),
  },
  wrap(async ({ source, ...a }) => {
    if (!a.playlist && !source) throw new Error("Укажи playlist или source");
    if (source && a.sound) throw new Error("Укажи либо sound, либо source");
    const p = source ? { path: await audioPath(source), playlist: a.playlist || config().music.playlist } : {};
    return call("playMusic", { ...a, ...p }, 60000);
  }));

server.tool("foundry_stop_music",
  "Остановить музыку: трек (playlist + sound), плейлист или всё, что играет (без аргументов).",
  { playlist: z.string().optional(), sound: z.string().optional(), fade: fadeArg.optional() },
  wrap((a) => {
    if (a.sound && !a.playlist) throw new Error("Для sound укажи playlist");
    return call("stopMusic", a);
  }));

server.tool("foundry_music_next",
  "Следующий трек плейлиста (по умолчанию — того, что сейчас играет).",
  { playlist: z.string().optional() },
  wrap((a) => call("musicNext", a)));

server.tool("foundry_music_volume",
  "Громкость трека, всех треков плейлиста или всего, что играет; duration — плавно за столько секунд.",
  {
    playlist: z.string().optional(), sound: z.string().optional(), volume: volumeArg,
    duration: z.number().min(0).max(20).optional().describe("Плавное изменение, секунды"),
  },
  wrap((a) => {
    if (a.sound && !a.playlist) throw new Error("Для sound укажи playlist");
    return call("musicVolume", a, ((a.duration ?? 0) + 30) * 1000);
  }));

server.tool("foundry_set_playlist",
  "Режим плейлиста и затухание при смене треков.",
  {
    playlist: z.string(),
    mode: z.enum(["sequential", "shuffle", "simultaneous", "disabled"]).optional()
      .describe("Подряд, вперемешку, все сразу (эмбиент), каждый трек отдельно"),
    fade: fadeArg.optional(),
  },
  wrap((a) => {
    if (!a.mode && a.fade == null) throw new Error("Нечего менять: передай mode или fade");
    return call("setPlaylist", a);
  }));

server.tool("foundry_set_scene_music",
  "Привязать к сцене плейлист (и, необязательно, трек): Foundry включит его при активации сцены. Пустой playlist — отвязать.",
  { ...sceneArg, playlist: z.string().describe("Имя или id плейлиста; пустая строка — убрать"), sound: z.string().optional() },
  wrap((a) => call("setSceneMusic", a)));

server.tool("foundry_upload",
  "Загрузить локальную картинку на сервер Foundry в папку по типу: <uploadRoot>/<папка типа>/<subfolder>/. " +
  "Возвращает путь в Data. Ничего не перезаписывает: тот же файл переиспользуется, другой с тем же именем сохраняется как name-2.",
  {
    image: z.string().describe("Локальный путь (абсолютный или относительно localImagesRoot)"),
    type: z.string().describe("Тип: npc, character, scene или любой другой (папка — из typeDirs в конфиге, иначе = имя типа)"),
    subfolder: z.string().optional(),
  },
  wrap(async (a) => {
    if (!toLocalPath(a.image)) throw new Error(`Не локальный файл: ${a.image}`);
    return ensureUploaded(a.image, a.type, a.subfolder, false);
  }));

server.tool("foundry_eval", "Выполнить произвольный JS в клиенте GM (async; результат через return). Для нестандартных случаев.",
  { code: z.string() },
  wrap((a) => call("eval", a, 60000)));

await server.connect(new StdioServerTransport());
