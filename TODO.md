# foundry-mcp — что доделать

MCP-сервер (`server/`) + модуль Foundry (`foundry-mcp-bridge/`): по команде из Claude создавать NPC и сцены из сгенерённых картинок.

Схема: Claude Code ⇄ (stdio) `server/index.js` ⇄ (ws://127.0.0.1:7777) модуль во вкладке GM ⇄ Foundry v14 на удалённом Linux.
Настройки — `server/config.json` (подхватывается на лету). Картинки кладутся в Data по типу: `<uploadRoot>/<npc|scenes|…>/<подпапка>/`. Сначала копирование по SSH из синхронизированной копии на машине Foundry, если не вышло — загрузка через браузер GM (см. README).

Состояние: зависимости стоят, `npm test` (три теста без Foundry: сервер, загрузка в модуле, SSH-режим) проходит. С настоящим Foundry ещё не запускалось.

## 1. Установка
- [x] `cd server && npm install` (локально в `server/node_modules`).
- [x] Проверить: `node -e "import('@modelcontextprotocol/sdk/server/mcp.js').then(()=>console.log('ok'))"`.
- [x] `npm test` — smoke-тест без Foundry.

## 2. Модуль на сервере Foundry
- [ ] Скопировать `foundry-mcp-bridge/` в `Data/modules/` на Linux-машине.
- [ ] Перезапустить Foundry, включить модуль в мире.
- [ ] Узнать на Linux: абсолютный путь к `Data` (→ `ssh.dataRoot`) и куда синхра кладёт `Images` (→ `ssh.syncRoot`).
- [ ] `ssh <host> true` с этого Mac проходит без пароля (ключ). Пользователь SSH может писать в `Data/claude/`, а Foundry — читать созданные файлы.
- [ ] Решить, куда класть картинки: `uploadRoot` (по умолчанию `claude` в корне Data) и при необходимости `typeDirs`.

## 3. Подключить к Claude Code
- [ ] `cp server/config.example.json server/config.json` и заполнить пути.
- [ ] Выполнить:
  ```
  claude mcp add foundry --scope user -- node /abs/path/foundry-mcp/server/index.js
  ```
- [ ] Перезапустить сессию Claude, убедиться, что инструменты `foundry_*` видны.

## 4. Проверка (открыта вкладка Foundry под GM на этом Mac)
- [ ] `foundry_status` → `connected: true`, в консоли браузера `foundry-mcp-bridge | connected`.
  - Если не подключается: страница Foundry по https и браузер блокирует `ws://127.0.0.1` — проверить консоль; в крайнем случае открыть Foundry по http.
- [ ] Сверить `actorTypes` из статуса: есть ли `npc` в blades-in-the-dark. Если нет — поменять `npc.actorType` в конфиге.
- [ ] Посмотреть шаблон NPC в системе (через `foundry_eval`: `return game.model?.Actor?.npc ?? Object.keys(CONFIG.Actor.dataModels.npc?.schema.fields ?? {})`) и выставить `npc.descriptionField` на реальное поле описания.
- [ ] `foundry_status` → `config.ssh` заполнен.
- [ ] Тестовый NPC: `Леди 2.5/Бал — хозяин v2 04.png`, folder `Леди 2.5` → в ответе `via: "ssh"`, файл в `claude/npc/Леди 2.5/`, портрет и токен на месте.
- [ ] Если `via: "browser"` — посмотреть `sshFallback` (путь синхры, права, имя с NFD).
- [ ] Тестовая сцена из любого бэкдропа с токеном этого NPC.
- [ ] Сцена со светом (`lights` + `darkness`): источники стоят там, где на картинке, радиусы адекватны (`grid.distance` системы), анимации работают. В v14 проверить, что свет попал на уровень сцены.
- [ ] `foundry_add_lights` на существующей сцене.
- [ ] `foundry_place_token`: низ картинки токена ровно на нижнем краю сцены (портрет, широкая картинка, токен со scale); без `x` встаёт в свободное место.
- [ ] `foundry_scene_info` показывает свет и токены в тех же долях, что на входе (радиус света сходится с заданным); `foundry_remove_lights` / `foundry_remove_tokens` убирают нужное.
- [ ] Музыка: «включи Peaky Blinders» (`foundry_find_audio` → `foundry_play_music`), прямая ссылка, трек из локальной папки (задать `music.localRoot`), `fade` при старте/остановке, плавная `foundry_music_volume`, `shuffle`, следующий трек, привязка плейлиста к сцене и запуск при активации. Проверить `playSound`/`stopSound`/`playNext` в v14 и что громкость 0..1 совпадает с ползунком.
- [ ] `foundry_set_atmosphere`: темнота с `transition` плавно меняется, погода из списка `CONFIG.weatherEffects` включается и убирается, оттенок виден (`environment.base.hue/intensity` в v14).
- [ ] Режим через браузер (временно очистить `ssh.host`): `foundry_upload` создаёт папку и файл (`createDirectory`/`upload` в v14).

## 5. Вероятные места поломки (v14)
- [ ] **Фон сцены.** В v14 появились уровни сцены; код ставит `background.src` и дублирует на первый уровень (`scene.levels`). Проверить, что фон реально виден; при ошибке валидации поправить `createScene` в `bridge.js`.
- [ ] **Пути с кириллицей и пробелами.** `imageSize()` кодирует путь сегментами; проверить, что картинка грузится, и что в документе путь хранится в нормальном виде.
- [ ] `FilePicker` (`foundry.applications.apps.FilePicker.implementation`) — проверить `browse`.
- [ ] `scene.createThumbnail()` — обёрнут в try; если превью нет, не критично.
- [ ] Юникод-нормализация (NFC/NFD): если синхра хранит «й»/«ё» в NFD, SSH-копирование не найдёт исходник и уйдёт в браузерную загрузку (работает, но медленнее). Тогда — нормализовать путь на удалённой стороне.
- [ ] Два открытых Claude-сессии: второй сервер не поднимет порт — `foundry_status` покажет `wsError`.

## 6. Потом (по желанию)
- [ ] Скилл в хранилище (`.claude/skills/`): «создай в Foundry NPC/сцену для <сессии>» — брать картинку из `Images/<стол>/`, описание из заметки NPC/сессии, папки Foundry по столам.
- [ ] Настройка папок актёров/сцен по умолчанию.
- [x] README. git init сделан, коммита нет.
- [x] Токен-секрет между сервером и модулем (`token` в config.json + настройка модуля «MCP token»).
