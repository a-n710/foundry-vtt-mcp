// Settings from config.json (next to this file, or FOUNDRY_MCP_CONFIG). Re-read whenever the file
// changes, so edits apply without restarting Claude — except `port`, which is read once at start.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CONFIG_PATH = process.env.FOUNDRY_MCP_CONFIG
  || path.join(path.dirname(fileURLToPath(import.meta.url)), "config.json");

const DEFAULTS = {
  port: 7777,
  token: "", // shared secret with the module; required
  localImagesRoot: "",
  uploadRoot: "claude",
  typeDirs: { npc: "npc", character: "characters", scene: "scenes", music: "music" },
  ssh: { host: "", syncRoot: "", dataRoot: "" },
  npc: { actorType: "npc", descriptionField: "system.description" },
  // localRoot: music folder on this machine; syncRoot: its synced copy on the Foundry machine (optional,
  // without it local tracks go through the browser); playlist: where single tracks go;
  // audioRoots: Data folders foundry_find_audio searches (default: first folder of uploadRoot).
  music: { localRoot: "", syncRoot: "", playlist: "Claude", audioRoots: [] },
};

const home = (p) => (p?.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p || "");
const trim = (p) => (p || "").replace(/\/+$/, "");

function normalize(raw) {
  const c = {
    ...DEFAULTS, ...raw,
    typeDirs: { ...DEFAULTS.typeDirs, ...raw.typeDirs },
    ssh: { ...DEFAULTS.ssh, ...raw.ssh },
    npc: { ...DEFAULTS.npc, ...raw.npc },
    music: { ...DEFAULTS.music, ...raw.music },
  };
  c.port = Number(c.port);
  c.localImagesRoot = trim(home(c.localImagesRoot));
  c.uploadRoot = (c.uploadRoot || "").replace(/^\/+|\/+$/g, "");
  c.ssh.syncRoot = trim(c.ssh.syncRoot);
  c.ssh.dataRoot = trim(c.ssh.dataRoot);
  c.ssh.enabled = !!(c.ssh.host && c.ssh.syncRoot && c.ssh.dataRoot);
  c.music.localRoot = trim(home(c.music.localRoot));
  c.music.syncRoot = trim(c.music.syncRoot);
  c.music.audioRoots = (c.music.audioRoots?.length ? c.music.audioRoots : [c.uploadRoot.split("/")[0] || "."])
    .map((r) => r.replace(/^\/+|\/+$/g, ""));
  return c;
}

let cache = { mtime: -1, cfg: normalize({}), error: null };

// Current config. A broken file keeps the last good config and reports the error.
export function config() {
  let mtime;
  try { mtime = fs.statSync(CONFIG_PATH).mtimeMs; }
  catch { return { ...normalize({}), _file: CONFIG_PATH, _error: "файл не найден, используются значения по умолчанию" }; }
  if (mtime !== cache.mtime) {
    try {
      cache = { mtime, cfg: normalize(JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"))), error: null };
    } catch (e) {
      cache = { ...cache, mtime, error: `ошибка в ${CONFIG_PATH}: ${e.message}` };
    }
  }
  return { ...cache.cfg, _file: CONFIG_PATH, ...(cache.error ? { _error: cache.error } : {}) };
}
