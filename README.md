# foundry-mcp

Lets Claude Code create NPCs and scenes in Foundry VTT from generated images.

```
Claude Code ⇄ stdio ⇄ server/index.js ⇄ ws://127.0.0.1:7777 ⇄ foundry-mcp-bridge (GM browser tab) ⇄ Foundry
```

The module runs in the GM's browser, so the MCP server must run on the same machine as that browser. The Foundry server can be remote.

## Where things run

- Claude and the MCP server run on your machine.
- Foundry runs on a separate server, which you open over http.
- **The GM tab must be open in a browser on the same machine as Claude**: the module connects from it to `ws://127.0.0.1:7777`. Open Foundry over http, not https, so the browser doesn't block the connection. A new Chrome may also ask for permission to access the local network: allow it.

## How images reach Foundry

Images go into type-based folders under Foundry Data:

```
<uploadRoot>/<type folder>/<subfolder>/<file>
claude/npc/Леди 2.5/Бал — хозяин v2 04.png
claude/scenes/Леди 2.5/Бальный зал.png
```

The type folder comes from the actor type, or from `scene` for scenes (see `typeDirs`). The subfolder defaults to the Foundry folder (`folder`), and you can set it explicitly with `subfolder`.

`folder` (actors and scenes) is a name or a path:

- `"Бал"`: a folder with that name at any depth; if there's none, it's created at the top level.
- `"Леди 2.5/Бал"`: walked from the top; missing folders are created under the right parent. The image goes into `…/scenes/Леди 2.5/Бал/`.
- `"/Бал"`: a folder with that name at the top level only.

Foundry nests folders at most 4 levels deep; a longer path is an error.

There are two delivery modes, tried in this order:

1. **SSH copy**, used when the `ssh` section of the config is filled in. Images already sit on the Foundry machine through the sync, so the server runs `cp` over SSH from the synced copy into the right folder. Nothing goes over the network. Key authentication must work without a password (`BatchMode`).
2. **Upload through the GM browser**, the fallback. It's used when SSH isn't configured, the file hasn't synced yet, or SSH failed. The response says which mode was used (`via`) and, when it fell back, why (`sshFallback`).

Both modes use the same rule. If a file with the same name and the same content is already in the folder, it's reused. A different file with the same name is saved as `name-2.png`. Only `foundry_update_npc` with `overwriteImage=true` overwrites instead.

## Installation

1. `cd server && npm install`
2. `cp config.example.json config.json`, fill in the paths (see below) and set `token` to a long random string, e.g. from `openssl rand -hex 24`.
3. Copy `foundry-mcp-bridge/` into `Data/modules/` on the Foundry server, then enable the module in your world.
4. Connect it to Claude Code. This is needed once, and there are no settings in the command:
   ```
   claude mcp add foundry --scope user -- node /abs/path/foundry-mcp/server/index.js
   ```
5. Open the world as GM, and in the module's settings paste the same string into **MCP token**. The browser console should show `foundry-mcp-bridge | connected`.

## Configuration: `server/config.json`

The server re-reads the file whenever it changes, so edits apply without restarting Claude. The exception is `port`, which needs a restart. You can check what was picked up with `foundry_status` → `config`: `_file` is the path to the file and `_error` is a parse error. If the file is broken, the last good config is kept. To use a different file, set the `FOUNDRY_MCP_CONFIG` variable.

```json
{
  "port": 7777,
  "token": "<long random string>",
  "localImagesRoot": "~/…/Images",
  "uploadRoot": "claude",
  "typeDirs": { "npc": "npc", "character": "characters", "scene": "scenes" },
  "ssh": { "host": "user@foundry-host", "syncRoot": "/home/user/sync/Images", "dataRoot": "/home/user/foundrydata/Data" },
  "npc": { "actorType": "npc", "descriptionField": "system.description" },
  "music": { "localRoot": "~/…/Music", "syncRoot": "", "playlist": "Claude", "audioRoots": [] }
}
```

| Key | Default | Purpose |
|---|---|---|
| `port` | `7777` | WebSocket port. The module setting has to match it. |
| `token` | — | Shared secret. It must match the module's **MCP token** setting. Without it the server refuses every connection. |
| `localImagesRoot` | — | Local images folder. Relative paths are resolved against it. `~/` works. |
| `uploadRoot` | `claude` | Folder in Foundry Data where images are put |
| `typeDirs` | `npc→npc`, `character→characters`, `scene→scenes` | Type → folder map. It's merged with the defaults. A type not listed gets a folder with its own name. |
| `ssh.host` | — | `user@host` or a host alias from `~/.ssh/config`. Leave it empty to turn off SSH mode. |
| `ssh.syncRoot` | — | Path on the Foundry machine where the synced copy of `localImagesRoot` lives |
| `ssh.dataRoot` | — | Absolute path to Foundry's `Data` directory on that machine |
| `npc.actorType` | `npc` | Actor type for NPCs |
| `npc.descriptionField` | `system.description` | Path of the description field in the actor data |
| `music.localRoot` | — | Local music folder. Relative track paths are resolved against it. Tracks from it go to `<uploadRoot>/music/` (`typeDirs.music`). |
| `music.syncRoot` | — | Synced copy of `music.localRoot` on the Foundry machine, for SSH copy. Empty: local tracks go through the GM browser. |
| `music.playlist` | `Claude` | Playlist for single tracks played by `source`. Created when missing, in "each track on its own" mode. |
| `music.audioRoots` | first folder of `uploadRoot` | Data folders `foundry_find_audio` searches |

An image path can be absolute (`~/` works too), relative to `localImagesRoot`, or a path in Foundry Data (`icons/...`). A path in Data is used as is, with nothing uploaded.

The address of the MCP server for the module is set in Foundry itself: Configure Settings → MCP Bridge → MCP server URL. The default is `ws://127.0.0.1:7777`.

## Tools

- `foundry_status`: connection, world, system, actor types, config
- `foundry_list`: actors, scenes, journals
- `foundry_browse`: list files in a Data folder (defaults to `uploadRoot`)
- `foundry_create_npc`: create a new actor whose portrait and token use the same image. The image goes into the folder for the actor's type. Fails if an actor with that name exists; never overwrites files.
- `foundry_update_npc`: update an existing actor (image, description, folder). `overwriteImage=true` overwrites the image file.
- `foundry_create_scene`: create a scene sized to its image, optionally with tokens, lights and a journal note. The image goes into the scene folder. Never activates the scene or overwrites files.
  Lights (`lights`) are placed by Claude from the image: it finds torches, lamps, windows and fires and passes their position and radius as fractions of the image (0..1), with optional colour, animation (`torch`, `flame`, `pulse`, …) and cone angle. `darkness` (0..1) sets the scene's darkness level so the lights show.
- `foundry_add_lights`: add lights to an existing scene, the same way as `lights` above. Existing lights stay.
- `foundry_place_token`: put an actor's token on a scene so the bottom of its image stands on the bottom edge of the scene; at `x` (fraction of the scene width) or, without it, in the widest gap between the tokens already there. Without `scene`, uses the scene the GM has open.
- `foundry_set_atmosphere`: change a scene's darkness (optionally with a smooth `transition`), weather (`rain`, `snow`, `fog`, …; empty string clears it) and colour tint. Only what is passed changes.
- `foundry_scene_info`: what is on a scene: tokens and lights with ids and positions in the same fractions as the input, darkness, weather
- `foundry_remove_lights`: remove lights by id, or all of them
- `foundry_remove_tokens`: remove tokens by id, every token of an actor, or all of them. Actors themselves stay.
- `foundry_activate_scene`: activate a scene (show it to players) by name or id
- `foundry_music_status`: playlists with their tracks, mode, what is playing and at what volume, the current scene's music
- `foundry_find_audio`: find audio files in Data by part of the name
- `foundry_add_music`: add tracks (local file, Data path or direct mp3/ogg URL) to a playlist, creating it if needed; a track with the same path isn't added twice
- `foundry_play_music`: play a whole playlist, one of its tracks, or any track by `source`; with `volume`, `fade`, `repeat`. Other music stops unless `stopOthers=false`.
- `foundry_stop_music`: stop a track, a playlist, or everything; optional `fade`
- `foundry_music_next`: next track of a playlist
- `foundry_music_volume`: volume of a track, a playlist or everything playing; `duration` changes it smoothly
- `foundry_set_playlist`: playlist mode (`sequential`, `shuffle`, `simultaneous`, `disabled`) and fade
- `foundry_set_scene_music`: bind a playlist (and optionally a track) to a scene; Foundry starts it when the scene is activated. `foundry_create_scene` takes `playlist` and `sound` too.

All music goes through Foundry playlists, so every client hears it and the Playlists sidebar shows it. Volumes are the 0..1 value of Foundry's volume slider. YouTube and Spotify aren't supported: Foundry plays only direct audio files.

- `foundry_upload`: put a local image into the folder for a given type, without creating a document; never overwrites
- `foundry_eval`: run arbitrary JS in the GM client

Tools are split by risk so they can be auto-approved by name. Only adding things: `foundry_create_npc`, `foundry_create_scene`, `foundry_upload`, `foundry_add_lights`, `foundry_place_token`, `foundry_add_music` (plus the read-only `foundry_status`, `foundry_list`, `foundry_browse`, `foundry_scene_info`, `foundry_music_status`, `foundry_find_audio`). Changing existing data: `foundry_update_npc`, `foundry_activate_scene`, `foundry_set_atmosphere`, `foundry_remove_lights`, `foundry_remove_tokens`, `foundry_play_music`, `foundry_stop_music`, `foundry_music_next`, `foundry_music_volume`, `foundry_set_playlist`, `foundry_set_scene_music`, `foundry_eval`. Music tools are in the second group because players hear the result at once.

## Test without Foundry

`cd server && npm test` runs four tests:

- the MCP server with a mock module;
- the module's upload, light, token and scene logic with a stubbed FilePicker and scene;
- the module's music actions with stub playlists;
- SSH mode with an `ssh` stub that runs commands locally.

## Security

The WebSocket listens only on 127.0.0.1, and `foundry_eval` runs any code with GM permissions. Because a WebSocket isn't bound by CORS, any page open in the browser could otherwise connect to the port. So the server requires the shared `token`: the module sends it as `?token=` when it connects, and the server checks it during the handshake. A connection without the right token gets a 401 and never replaces the connected module. If no token is configured, nothing can connect. `foundry_status` shows why the last attempt was refused (`authError`) and masks the token in `config`.

Image paths are cleaned segment by segment, including the type folder, so no argument can write outside `uploadRoot`.
