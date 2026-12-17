// Runs bridge.js ACTIONS.upload against a stubbed FilePicker/fetch (no Foundry needed).
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../foundry-mcp-bridge/bridge.js"), "utf8");
const store = new Map([["assets/claude/npc/a.png", Buffer.from([9, 9])]]); // pre-existing file
const dirs = new Set(["assets", "assets/claude"]);
const FilePicker = {
  async browse(_, dir) {
    if (dir && !dirs.has(dir)) throw new Error("no dir");
    const kids = (set) => [...set].filter((p) => path.posix.dirname(p) === (dir || ".")).map(encodeURI);
    return { dirs: kids(dirs), files: kids(new Set(store.keys())) };
  },
  async createDirectory(_, dir) { dirs.add(dir); },
  async upload(_, dir, file) { store.set(`${dir}/${file.name}`, Buffer.from(await file.arrayBuffer())); return { status: "success", path: `${dir}/${file.name}` }; },
};
const ctx = vm.createContext({
  Hooks: { once() {} }, FilePicker, File, atob, console, encodeURIComponent, decodeURIComponent, Uint8Array, Set,
  foundry: { utils: { getRoute: (p) => p } },
  fetch: async (url) => {
    const b = store.get(decodeURIComponent(url));
    return { ok: !!b, arrayBuffer: async () => b };
  },
});
vm.runInContext(src + "\nglobalThis.ACTIONS = ACTIONS; globalThis.lightData = lightData; globalThis.getFolder = getFolder; Object.assign(globalThis, { tokenImageHeight, yForBottom, freeSpotX, hexHue });", ctx);
const up = (bytes, name = "a.png") => ctx.ACTIONS.upload({ dir: "assets/claude/npc", name, data: Buffer.from(bytes).toString("base64") });
const check = (c, m) => { console.log(c ? "ok  " : "FAIL", m); if (!c) process.exitCode = 1; };

let r = await up([9, 9]);
check(r.reused && r.path === "assets/claude/npc/a.png", "same bytes → reuse existing");
r = await up([1, 2, 3]);
check(r.uploaded && r.path === "assets/claude/npc/a-2.png", `different bytes → ${r.path}`);
r = await up([1, 2, 3]);
check(r.reused && r.path === "assets/claude/npc/a-2.png", "repeat → reuse a-2");
r = await up([7], "Хозяин бала.png");
check(r.uploaded && store.has("assets/claude/npc/Хозяин бала.png"), "cyrillic name uploaded");
r = await up([7], "Хозяин бала.png");
check(r.reused, "cyrillic name recognised after browse (URL-encoded listing)");

// Folders: bare name anywhere, path walked from the top with the right parents.
const folders = [];
const mkFolder = (name, type, parent = null) => {
  const f = { id: `f${folders.length}`, name, type, get folder() { return parent; } };
  folders.push(f); return f;
};
const deep = mkFolder("Бал", "Scene", mkFolder("Леди 2.5", "Scene"));
ctx.game = { folders: { find: (fn) => folders.find(fn) } };
ctx.Folder = { create: async ({ name, type, folder }) => mkFolder(name, type, folders.find((f) => f.id === folder) ?? null) };
check(await ctx.getFolder("Бал", "Scene") === deep, "bare name finds a nested folder");
check(await ctx.getFolder(" Леди 2.5 / Бал ", "Scene") === deep, "path finds the same folder");
let n = folders.length;
const top = await ctx.getFolder("/Бал", "Scene");
check(top !== deep && top.folder === null && folders.length === n + 1, "'/Бал' creates a top-level folder");
const made = await ctx.getFolder("Леди 2.5/Сессия 3/Сцены", "Scene");
check(made.name === "Сцены" && made.folder.name === "Сессия 3" && made.folder.folder === deep.folder && folders.length === n + 3,
  "missing levels created under the right parents");
check((await ctx.getFolder("Леди 2.5", "Actor")).type === "Actor", "folders are per document type");
check(await ctx.getFolder("", "Scene") === null && await ctx.getFolder(undefined, "Scene") === null, "no folder → null");
check(await ctx.getFolder("a/b/c/d/e", "Scene").then(() => false, (e) => /4/.test(e.message)), "deeper than 4 levels → error");

// Light placement: image fractions → scene px, radius → distance units (5 ft per 100 px).
const L = ctx.lightData({ x: 0.25, y: 0.5, radius: 0.1, color: "#ff9329", animation: "torch" },
  { width: 2000, height: 1000, sceneX: 0, sceneY: 0, size: 100, distance: 5 });
check(L.x === 500 && L.y === 500 && L.config.dim === 10 && L.config.bright === 5
  && L.config.color === "#ff9329" && L.config.animation.type === "torch", `light → ${JSON.stringify(L)}`);
const L2 = ctx.lightData({ x: 0, y: 1, radius: 0.05, bright: 0, angle: 90, rotation: 180 },
  { width: 1000, height: 800, sceneX: 250, sceneY: 200, size: 50, distance: 1 });
check(L2.x === 250 && L2.y === 1000 && L2.config.dim === 1 && L2.config.bright === 0 && L2.config.angle === 90
  && L2.rotation === 180 && !L2.config.color, "light with padding offset, cone, no colour");

// Token on the bottom edge: box 100×100 at the scene bottom 1000.
const fullH = ctx.tokenImageHeight({ wPx: 100, hPx: 100, imgRatio: 0.5 }); // tall portrait, contain → full height
check(fullH === 100 && ctx.yForBottom(1000, 100, fullH) === 900, "tall image: box bottom on the scene bottom");
const wideH = ctx.tokenImageHeight({ wPx: 100, hPx: 100, imgRatio: 2 }); // wide image, contain → 50 px high
check(wideH === 50 && ctx.yForBottom(1000, 100, wideH) === 925, "wide image: image bottom (not box) on the scene bottom");
check(ctx.yForBottom(1000, 100, ctx.tokenImageHeight({ wPx: 100, hPx: 100, imgRatio: 0.5, scaleY: 2 })) === 850,
  "scaled image: bottom still on the edge");
check(ctx.freeSpotX(0, 1000, []) === 500 && ctx.freeSpotX(0, 1000, [[450, 550]]) === 225
  && ctx.freeSpotX(0, 1000, [[0, 100], [800, 1000]]) === 450, "free spot = middle of the widest gap");
check(ctx.hexHue("#ff0000") === 0 && ctx.hexHue("#0000ff") === 0.667 && ctx.hexHue("#808080") === 0, "hex → hue");

// Scene info / removal against a stub scene (padding 100, 100 px = 5 ft).
const coll = (docs) => ({ contents: docs, get: (id) => docs.find((d) => d.id === id) });
const deleted = [];
const scene = {
  id: "s1", name: "Зал", active: false, weather: "", environment: { darknessLevel: 0.4 },
  dimensions: { sceneX: 100, sceneY: 100, sceneWidth: 2000, sceneHeight: 1000 }, grid: { size: 100, distance: 5 },
  tokens: coll([
    { id: "t1", name: "Хозяин", actorId: "a1", actor: { name: "Хозяин" }, x: 400, y: 900, width: 1 },
    { id: "t2", name: "Стража", actorId: "a2", actor: { name: "Стража" }, x: 1500, y: 900, width: 1 },
    { id: "t3", name: "Стража", actorId: "a2", actor: { name: "Стража" }, x: 1700, y: 900, width: 1 },
  ]),
  lights: coll([{ id: "l1", x: 600, y: 600, config: { dim: 10, color: { css: "#ff9329" }, animation: { type: "torch" } } }]),
  async deleteEmbeddedDocuments(type, ids) { deleted.push([type, ids]); return ids; },
};
ctx.game = { scenes: { get: (k) => (k === "s1" ? scene : undefined), getName: (k) => (k === "Зал" ? scene : undefined) } };
ctx.canvas = { scene };
const info = await ctx.ACTIONS.sceneInfo({});
check(info.tokens[0].x === 0.175 && info.lights[0].x === 0.25 && info.lights[0].y === 0.5 && info.lights[0].radius === 0.1
  && info.lights[0].color === "#ff9329" && info.darkness === 0.4, "scene_info: fractions match the input units");
r = await ctx.ACTIONS.removeTokens({ scene: "Зал", actor: "Стража" });
check(r.removed === 2 && deleted.at(-1)[1].join() === "t2,t3", "remove_tokens by actor removes all its tokens");
r = await ctx.ACTIONS.removeLights({ all: true });
check(r.removed === 1 && deleted.at(-1)[0] === "AmbientLight", "remove_lights all");
let err = await ctx.ACTIONS.removeTokens({ ids: ["t1", "nope"] }).catch((e) => e.message);
check(typeof err === "string" && err.includes("nope") && deleted.length === 2, "unknown id → error, nothing deleted");
err = await ctx.ACTIONS.removeTokens({ actor: "Никто" }).catch((e) => e.message);
check(typeof err === "string" && err.includes("Никто"), "actor without tokens → error");
