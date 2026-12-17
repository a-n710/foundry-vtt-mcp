// SSH mode with a fake `ssh` that runs the remote command locally.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import WebSocket from "ws";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = 17778;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fmcp-ssh-"));
const local = path.join(tmp, "local"), synced = path.join(tmp, "synced"), data = path.join(tmp, "Data");
for (const root of [local, synced]) {
  fs.mkdirSync(path.join(root, "Леди 2.5"), { recursive: true });
  fs.writeFileSync(path.join(root, "Леди 2.5", "it's a b.png"), "AAA");
}
fs.writeFileSync(path.join(local, "only-local.png"), "L");
fs.mkdirSync(path.join(data, "claude/npc/Леди 2.5"), { recursive: true });
fs.writeFileSync(path.join(data, "claude/npc/Леди 2.5/it's a b.png"), "OTHER"); // same name, other content

const cfgFile = path.join(tmp, "config.json");
fs.writeFileSync(cfgFile, JSON.stringify({
  port: PORT, token: "t", localImagesRoot: local, ssh: { host: "fake", syncRoot: synced + "/", dataRoot: data },
}));

const transport = new StdioClientTransport({
  command: process.execPath, args: [path.join(here, "..", "index.js")],
  env: { ...process.env, PATH: `${path.join(here, "fake-ssh")}:${process.env.PATH}`, FOUNDRY_MCP_CONFIG: cfgFile },
  stderr: "ignore",
});
const client = new Client({ name: "smoke", version: "0" });
await client.connect(transport);
const ws = new WebSocket(`ws://127.0.0.1:${PORT}/?token=t`);
await new Promise((res) => ws.on("open", res));
const uploads = [];
ws.on("message", (raw) => {
  const m = JSON.parse(raw);
  if (m.action === "upload") uploads.push(m.params);
  const result = m.action === "upload" ? { path: `${m.params.dir}/${m.params.name}`, uploaded: true } : {};
  ws.send(JSON.stringify({ id: m.id, ok: true, result }));
});
await new Promise((res) => setTimeout(res, 100));
const up = async (image, type = "npc", subfolder) =>
  JSON.parse((await client.callTool({ name: "foundry_upload", arguments: { image, type, subfolder } })).content[0].text);
const check = (c, m) => { console.log(c ? "ok  " : "FAIL", m); if (!c) process.exitCode = 1; };

let r = await up("Леди 2.5/it's a b.png", "npc", "Леди 2.5");
check(r.via === "ssh" && r.path === "claude/npc/Леди 2.5/it's a b-2.png"
  && fs.readFileSync(path.join(data, r.path), "utf8") === "AAA", `ssh copy, name clash → ${r.path}`);
r = await up("Леди 2.5/it's a b.png", "npc", "Леди 2.5");
check(r.via === "ssh" && r.reused && r.path.endsWith("b-2.png"), "repeat → reused");
r = await up("Леди 2.5/it's a b.png", "scene");
check(r.via === "ssh" && r.uploaded && fs.existsSync(path.join(data, "claude/scenes/it's a b.png")), "scene folder");
r = await up("only-local.png");
check(r.via === "browser" && /ещё нет/.test(r.sshFallback) && uploads.length === 1, `not synced → browser fallback (${r.sshFallback})`);

await client.close(); ws.close();
fs.rmSync(tmp, { recursive: true });
