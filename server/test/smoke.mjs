// Smoke test without Foundry: starts index.js over stdio, plays the bridge with a fake WS client.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import WebSocket from "ws";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = 17777;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fmcp-"));
fs.mkdirSync(path.join(tmp, "Леди 2.5"));
fs.writeFileSync(path.join(tmp, "Леди 2.5", "a b.png"), Buffer.from([1, 2, 3]));

const cfgFile = path.join(tmp, "config.json");
const writeCfg = (extra = {}) => fs.writeFileSync(cfgFile, JSON.stringify({
  port: PORT, token: "t", localImagesRoot: tmp, uploadRoot: "/assets/claude/", typeDirs: { scene: "backdrops" }, ...extra,
}));
writeCfg();

const transport = new StdioClientTransport({
  command: process.execPath, args: [path.join(here, "..", "index.js")],
  env: { ...process.env, FOUNDRY_MCP_CONFIG: cfgFile },
  stderr: "ignore",
});
const client = new Client({ name: "smoke", version: "0" });
await client.connect(transport);
const callT = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { err: !!r.isError, body: r.content[0].text };
};
const check = (cond, msg) => { console.log(cond ? "ok  " : "FAIL", msg); if (!cond) process.exitCode = 1; };

const tools = (await client.listTools()).tools.map((t) => t.name);
check(tools.includes("foundry_upload") && tools.includes("foundry_create_npc"), `tools: ${tools.join(", ")}`);
let r = await callT("foundry_create_npc", { name: "X", image: "Леди 2.5/a b.png" });
check(r.err && r.body.includes("не подключён"), "error when Foundry is not connected");

// Auth: no token or a wrong one is refused during the handshake.
const tryConnect = (q) => new Promise((res) => {
  const w = new WebSocket(`ws://127.0.0.1:${PORT}/${q}`);
  w.on("open", () => { w.close(); res("open"); });
  w.on("unexpected-response", (_req, resp) => res(resp.statusCode));
  w.on("error", () => res("error"));
});
check(await tryConnect("") === 401 && await tryConnect("?token=x") === 401, "connection without / with wrong token → 401");
r = JSON.parse((await callT("foundry_status")).body);
check(!r.connected && /неверным токеном/.test(r.authError) && r.config.token === "***", `status shows authError, token masked`);

// Fake bridge.
const seen = [];
const ws = new WebSocket(`ws://127.0.0.1:${PORT}/?token=t`);
await new Promise((res) => ws.on("open", res));
ws.send(JSON.stringify({ type: "hello", world: "W", system: "blades-in-the-dark", actorTypes: ["character", "npc"] }));
ws.on("message", (raw) => {
  const m = JSON.parse(raw); seen.push(m);
  const result = m.action === "upload" ? { path: `${m.params.dir}/${m.params.name}`, uploaded: true }
    : m.action === "list" ? [{ name: "Old" }] : { echo: m.action };
  ws.send(JSON.stringify({ id: m.id, ok: true, result }));
});
await new Promise((res) => setTimeout(res, 100));
const last = (action) => seen.filter((m) => m.action === action).at(-1);

r = JSON.parse((await callT("foundry_status")).body);
check(!r.authError, "authError cleared after a good connection");
check(await tryConnect("?token=bad") === 401, "intruder refused");
r = JSON.parse((await callT("foundry_status")).body);
check(r.connected && r.system === "blades-in-the-dark" && r.config.uploadRoot === "assets/claude" && r.config.typeDirs.npc === "npc" && !r.config._error, "status shows hello + config");

await callT("foundry_create_npc", { name: "X", image: "Леди 2.5/a b.png", folder: "Леди 2.5" });
const up = last("upload");
check(up.params.dir === "assets/claude/npc/Леди 2.5" && up.params.name === "a b.png"
  && Buffer.from(up.params.data, "base64").equals(Buffer.from([1, 2, 3])), `npc image uploaded to ${up.params.dir}`);
check(last("createNpc").params.image === "assets/claude/npc/Леди 2.5/a b.png" && last("createNpc").params.actorType === "npc",
  "createNpc gets uploaded path");
check(!("subfolder" in last("createNpc").params), "upload-only args not forwarded to bridge");

await callT("foundry_create_npc", { name: "Y", image: path.join(tmp, "Леди 2.5/a b.png"), actorType: "character", subfolder: "a/../b" });
check(last("upload").params.dir === "assets/claude/characters/a_.._b", `type dir by actorType, subfolder sanitized: ${last("upload").params.dir}`);

let n = seen.length;
await callT("foundry_create_npc", { name: "Z", image: "icons/svg/mystery-man.svg" });
check(!seen.slice(n).some((m) => m.action === "upload") && seen.at(-1).params.image === "icons/svg/mystery-man.svg", "Foundry path used as-is, no upload");

r = await callT("foundry_create_npc", { name: "W", image: "/nope/missing.png" });
check(r.err && r.body.includes("не найден"), "missing absolute file is an error");

await callT("foundry_create_scene", { name: "S", image: "Леди 2.5/a b.png" });
check(last("upload").params.dir === "assets/claude/backdrops" && last("createScene").params.image === "assets/claude/backdrops/a b.png",
  "scene goes to FOUNDRY_TYPE_DIRS override, no subfolder");

await callT("foundry_upload", { image: "Леди 2.5/a b.png", type: "item", subfolder: "Лут" });
check(last("upload").params.dir === "assets/claude/item/Лут", "unknown type → folder named after type");
await callT("foundry_upload", { image: "Леди 2.5/a b.png", type: "../../x" });
check(last("upload").params.dir === "assets/claude/x", `type can't climb out of uploadRoot: ${last("upload").params.dir}`);
r = await callT("foundry_upload", { image: "Леди 2.5/a b.png", type: ".." });
check(r.err && r.body.includes("Недопустимый тип"), "type '..' is rejected");

// Split tools: create never touches an existing actor or overwrites; update/activate are separate.
n = seen.length;
r = await callT("foundry_create_npc", { name: "Old", image: "icons/a.svg" });
check(r.err && r.body.includes("foundry_update_npc") && !seen.slice(n).some((m) => m.action === "createNpc"),
  "create_npc refuses an existing actor");
check(last("createNpc").params.update === false && last("upload").params.overwrite !== true, "create_npc: update=false, no overwrite");
r = await callT("foundry_update_npc", { name: "Nope", image: "icons/a.svg" });
check(r.err && r.body.includes("foundry_create_npc"), "update_npc refuses a missing actor");
await callT("foundry_update_npc", { name: "Old", image: "Леди 2.5/a b.png", overwriteImage: true });
check(last("createNpc").params.update === true && last("createNpc").params.name === "Old" && last("upload").params.overwrite === true,
  "update_npc: update=true, overwriteImage passed to upload");
check(last("createScene").params.activate === false, "create_scene never activates");
await callT("foundry_create_scene", { name: "L", image: "icons/a.webp", darkness: 0.7,
  lights: [{ x: 0.25, y: 0.5, radius: 0.1, color: "#ff9329", animation: "torch" }] });
check(last("createScene").params.lights?.[0]?.animation === "torch" && last("createScene").params.darkness === 0.7,
  "create_scene forwards lights and darkness");
r = await callT("foundry_create_scene", { name: "L", image: "icons/a.webp", lights: [{ x: 1.5, y: 0, radius: 0.1 }] });
check(r.err, "light outside the image is rejected");
await callT("foundry_add_lights", { scene: "S", lights: [{ x: 0.5, y: 0.5, radius: 0.1 }] });
check(last("addLights").params.scene === "S" && last("addLights").params.lights.length === 1, "add_lights forwards scene and lights");
r = await callT("foundry_add_lights", { lights: [] });
check(r.err, "add_lights needs at least one light");
await callT("foundry_place_token", { actor: "Old", x: 0.3 });
check(last("placeToken").params.actor === "Old" && last("placeToken").params.x === 0.3, "place_token forwards actor and x");
r = await callT("foundry_set_atmosphere", { scene: "S" });
check(r.err && !seen.some((m) => m.action === "setAtmosphere"), "set_atmosphere refuses an empty change");
await callT("foundry_set_atmosphere", { weather: "rain", tint: { color: "#4060ff" }, darkness: 0.8, transition: 5 });
check(last("setAtmosphere").params.weather === "rain" && last("setAtmosphere").params.transition === 5, "set_atmosphere forwards changes");
r = await callT("foundry_remove_lights", { scene: "S" });
check(r.err && !seen.some((m) => m.action === "removeLights"), "remove_lights needs ids or all");
r = await callT("foundry_remove_tokens", { scene: "S", ids: [] });
check(r.err && !seen.some((m) => m.action === "removeTokens"), "remove_tokens needs ids, actor or all");
await callT("foundry_remove_tokens", { actor: "Old" });
check(last("removeTokens").params.actor === "Old", "remove_tokens by actor forwarded");
await callT("foundry_scene_info", {});
check(!!last("sceneInfo"), "scene_info forwarded");
await callT("foundry_activate_scene", { scene: "S" });

// Music.
fs.writeFileSync(path.join(tmp, "song.mp3"), Buffer.from([4, 5, 6]));
await callT("foundry_play_music", { source: path.join(tmp, "song.mp3"), volume: 0.4 });
check(last("upload").params.dir === "assets/claude/music" && last("playMusic").params.path === "assets/claude/music/song.mp3"
  && last("playMusic").params.playlist === "Claude" && last("playMusic").params.volume === 0.4, "play_music: local track uploaded to music folder, default playlist");
await callT("foundry_play_music", { source: "https://x.org/a.ogg", playlist: "Бой" });
check(last("playMusic").params.path === "https://x.org/a.ogg" && last("playMusic").params.playlist === "Бой", "play_music: URL as is");
r = await callT("foundry_play_music", {});
check(r.err, "play_music needs playlist or source");
await new Promise((res) => setTimeout(res, 20));
writeCfg({ music: { localRoot: tmp, playlist: "Фон" } });
await callT("foundry_add_music", { playlist: "Фон", tracks: [{ source: "song.mp3" }, { source: "assets/x.mp3", name: "X" }] });
check(last("addMusic").params.tracks[0].path === "assets/claude/music/song.mp3" && last("addMusic").params.tracks[1].path === "assets/x.mp3",
  "add_music: relative to music.localRoot uploaded, Data path as is");
await callT("foundry_find_audio", { query: "peaky" });
check(last("findAudio").params.roots.join() === "assets", "find_audio: default roots from uploadRoot");
r = await callT("foundry_stop_music", { sound: "x" });
check(r.err && !seen.some((m) => m.action === "stopMusic"), "stop_music: sound needs playlist");
await callT("foundry_music_volume", { volume: 0.2, duration: 3 });
check(last("musicVolume").params.duration === 3, "music_volume forwarded");
await callT("foundry_set_scene_music", { playlist: "Бой" });
check(last("setSceneMusic").params.playlist === "Бой", "set_scene_music forwarded");
writeCfg();
check(last("eval").params.code.includes('"S"') && last("eval").params.code.includes("activate()"), "activate_scene evals activate");

// Config edits apply without restart; a broken file keeps the last good config.
await new Promise((res) => setTimeout(res, 20)); // distinct mtime
writeCfg({ uploadRoot: "other", npc: { actorType: "character" } });
await callT("foundry_create_npc", { name: "H", image: "Леди 2.5/a b.png" });
check(last("upload").params.dir === "other/characters" && last("createNpc").params.actorType === "character",
  "config hot reload (uploadRoot, npc.actorType)");
await new Promise((res) => setTimeout(res, 20));
fs.writeFileSync(cfgFile, "{ broken");
r = JSON.parse((await callT("foundry_status")).body);
check(r.config._error?.includes("ошибка") && r.config.uploadRoot === "other", "broken config → error shown, last good kept");

// Disconnect mid-call must fail fast, not wait for timeout.
const ws2 = new WebSocket(`ws://127.0.0.1:${PORT}/?token=t`);
await new Promise((res) => ws2.on("open", res));
ws2.on("message", () => setTimeout(() => ws2.close(), 50));
await new Promise((res) => setTimeout(res, 100));
const t0 = Date.now();
r = await callT("foundry_list", { kind: "Actor" });
check(r.err && Date.now() - t0 < 5000, `disconnect rejects pending: ${r.body}`);

await client.close();
ws.close();
fs.rmSync(tmp, { recursive: true });
