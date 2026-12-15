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
vm.runInContext(src + "\nglobalThis.ACTIONS = ACTIONS;", ctx);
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
