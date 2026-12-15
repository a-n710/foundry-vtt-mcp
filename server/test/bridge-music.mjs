// Runs bridge.js music actions against stub playlists (no Foundry needed).
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../foundry-mcp-bridge/bridge.js"), "utf8");
const check = (c, m) => { console.log(c ? "ok  " : "FAIL", m); if (!c) process.exitCode = 1; };

let n = 0;
const coll = (docs = []) => ({
  contents: docs, get: (id) => docs.find((d) => d.id === id), find: (f) => docs.find(f), getName: (k) => docs.find((d) => d.name === k),
});
function mkPlaylist({ name, mode = -1, sounds = [] }) {
  const pl = {
    id: `p${++n}`, name, mode, fade: 0, sounds: coll([]),
    get playing() { return this.sounds.contents.some((s) => s.playing); },
    async createEmbeddedDocuments(_, arr) { return arr.map((d) => addSound(pl, d)); },
    async playSound(s) { s.playing = true; },
    async stopSound(s) { s.playing = false; },
    async playAll() { pl.sounds.contents.forEach((s) => (s.playing = true)); },
    async playNext() {
      const i = pl.sounds.contents.findIndex((s) => s.playing);
      pl.sounds.contents.forEach((s) => (s.playing = false));
      pl.sounds.contents[(i + 1) % pl.sounds.contents.length].playing = true;
    },
    async update(u) { Object.assign(pl, u); },
  };
  sounds.forEach((d) => addSound(pl, d));
  return pl;
}
function addSound(pl, d) {
  const s = { id: `s${++n}`, volume: 0.5, repeat: false, fade: 0, playing: false, parent: pl, ...d,
    async update(u) { updates.push(u); Object.assign(s, u); } };
  pl.sounds.contents.push(s);
  return s;
}
const updates = [];
const playlists = [
  mkPlaylist({ name: "Бой", mode: 0, sounds: [{ name: "Drums", path: "assets/m/drums.mp3" }, { name: "Horns", path: "assets/m/horns.ogg" }] }),
  mkPlaylist({ name: "Таверна", mode: 1, sounds: [{ name: "Lute", path: "assets/m/lute.mp3", playing: true }] }),
];
const files = { "assets": { dirs: ["assets/Blades"], files: ["assets/Peaky%20Blinders.mp3", "assets/map.jpg"] },
  "assets/Blades": { dirs: ["assets/Blades/Music"], files: [] },
  "assets/Blades/Music": { dirs: [], files: ["assets/Blades/Music/R.%20Korsakov%20-%20Flight%20of%20the%20Bumblebee.mp3"] } };
const scene = { name: "Зал", async update(u) { Object.assign(scene, u); } };
const ctx = vm.createContext({
  Hooks: { once() {} }, console, encodeURIComponent, decodeURIComponent, Set, setTimeout,
  foundry: { utils: {} },
  FilePicker: { async browse(_, dir) { if (!files[dir]) throw new Error("no dir"); return files[dir]; } },
  Playlist: { async create(d) { const p = mkPlaylist(d); playlists.push(p); return p; } },
  game: { playlists: coll(playlists), scenes: coll([scene]) },
  canvas: { scene },
});
vm.runInContext(src + "\nglobalThis.ACTIONS = ACTIONS; globalThis.volumeSteps = volumeSteps;", ctx);
const A = ctx.ACTIONS;

const steps = ctx.volumeSteps(0.2, 0.8, 2);
check(steps.length === 10 && steps.at(-1) === 0.8 && steps.every((v, i) => !i || v > steps[i - 1]), "volumeSteps: monotone, ends on target");
check(ctx.volumeSteps(0.5, 0.1, 0).length === 1, "volumeSteps: no duration → one step");

let r = await A.findAudio({ query: "flight", roots: ["assets"] });
check(r.found.length === 1 && r.found[0].path === "assets/Blades/Music/R. Korsakov - Flight of the Bumblebee.mp3", "findAudio: recursive, decoded path");
r = await A.findAudio({ query: "", roots: ["assets", "nope"] });
check(r.found.length === 2 && !r.found.some((f) => f.name.endsWith(".jpg")), "findAudio: audio only, missing root ignored");

r = await A.addMusic({ playlist: "Claude", tracks: [{ path: "assets/Peaky%20Blinders.mp3" }, { path: "https://x.org/a.ogg?dl=1" }] });
const claude = playlists.find((p) => p.name === "Claude");
check(claude && claude.mode === -1 && r.tracks[0].name === "Peaky Blinders" && r.tracks[1].name === "a", "addMusic: creates playlist (disabled mode), names from path/URL");
r = await A.addMusic({ playlist: "Claude", tracks: [{ path: "assets/Peaky%20Blinders.mp3" }] });
check(r.tracks[0].reused && claude.sounds.contents.length === 2, "addMusic: same path not duplicated");

r = await A.playMusic({ playlist: "Claude", path: "assets/Peaky%20Blinders.mp3", volume: 0.7, fade: 2, repeat: true });
const peaky = claude.sounds.contents[0];
check(peaky.playing && peaky.volume === 0.7 && peaky.fade === 2000 && peaky.repeat, "playMusic by path: plays with volume/fade/repeat");
check(!playlists[1].sounds.contents[0].playing, "playMusic: stopOthers stops other playlists");
r = await A.playMusic({ playlist: "Бой", stopOthers: false });
check(playlists[0].sounds.contents.every((s) => s.playing) && peaky.playing, "playMusic playlist with stopOthers=false keeps the rest");
r = await A.playMusic({ playlist: "Бой", sound: "horn" });
check(playlists[0].sounds.contents[1].playing && !playlists[0].sounds.contents[0].playing && !peaky.playing,
  "playMusic sound by partial name, others stopped");
let err = await A.playMusic({ playlist: "Нет такого" }).catch((e) => e.message);
check(typeof err === "string" && err.includes("Нет такого"), "unknown playlist → error");

r = await A.musicNext({});
check(playlists[0].sounds.contents[0].playing && r.playlist === "Бой", "musicNext: the only playing playlist");
updates.length = 0;
r = await A.musicVolume({ volume: 0.3, duration: 0.4 });
check(updates.length === 2 && playlists[0].sounds.contents[0].volume === 0.3, "musicVolume: stepped to target on what plays");
r = await A.stopMusic({ fade: 1 });
check(!playingAny() && playlists[0].sounds.contents[0].fade === 1000, "stopMusic: everything, with fade");
function playingAny() { return playlists.some((p) => p.playing); }

r = await A.setPlaylist({ playlist: "Бой", mode: "shuffle", fade: 3 });
check(playlists[0].mode === 1 && playlists[0].fade === 3000 && r.mode === "shuffle", "setPlaylist: mode and fade");
r = await A.setSceneMusic({ playlist: "Таверна", sound: "Lute" });
check(scene.playlist === playlists[1].id && scene.playlistSound === playlists[1].sounds.contents[0].id, "setSceneMusic binds playlist and sound");
await A.setSceneMusic({ playlist: "" });
check(scene.playlist === null && scene.playlistSound === null, "setSceneMusic: empty playlist unbinds");
r = await A.musicStatus();
check(r.playlists.length === 3 && r.playlists[0].mode === "shuffle" && r.scene.playlist === null, "musicStatus");
