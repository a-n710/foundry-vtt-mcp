const MODULE_ID = "my-scene-defaults";
const FALLBACK_COLOR = "#222222";
const IMPORT_TARGET = "CONFIG.Scene.documentClass.prototype.importFromJSON";
const IGNORE = "noop";
const SETTINGS_VERSION = 2;
const GRID_VALUES = {};
const MOVEMENT_VALUES = {};
const ACTOR_TYPE_VALUES = {};
const OPTIONAL_BOOLEAN = () => ({
  [IGNORE]: "my-scene-defaults.Choices.Ignore",
  enable: "my-scene-defaults.Choices.Enable",
  disable: "my-scene-defaults.Choices.Disable"
});
const convertOptionalBoolean = (v) => (v === IGNORE ? undefined : v === "enable");

const GRID_KEY = {
  GRIDLESS: "Gridless",
  SQUARE: "Square",
  HEXODDR: "HexOddR",
  HEXEVENR: "HexEvenR",
  HEXODDQ: "HexOddQ",
  HEXEVENQ: "HexEvenQ"
};

function localizeGridType(name) {
  const gridKey = GRID_KEY[name];
  const candidates = [
    `GRID.${name}`,
    ...(gridKey ? [`GRID.${gridKey}`, `SCENE.Grid${gridKey}`, `SCENES.Grid${gridKey}`] : [])
  ];
  for (const key of candidates) {
    if (game.i18n.has(key)) return game.i18n.localize(key);
  }
  log("warn", "no core label found for grid type", name, candidates);
  return name;
}

function getActorTypes() {
  return CONFIG.Actor.documentClass.TYPES
      .filter((type) => type !== CONST.BASE_DOCUMENT_TYPE);
}

function appliesToActorType(type) {
  return new Set(game.settings.get(MODULE_ID, "actorTypes")).has(type);
}

let importWrapperId = null;
let libWrapperMissing = false;
let sceneHasLevels = false;
let sceneHasBackgroundColor = false;


const SCENE_DEFAULTS = {
  color: {
    name: "my-scene-defaults.Settings.Scene.Color.Name",
    hint: "my-scene-defaults.Settings.Scene.Color.Hint",
    type: () => new foundry.data.fields.ColorField({ required: true, nullable: false }),
    default: FALLBACK_COLOR,
    gate: {
      key: "overrideColor",
      name: "my-scene-defaults.Settings.Scene.OverrideColor.Name",
      hint: "my-scene-defaults.Settings.Scene.OverrideColor.Hint",
      default: false
    },
    transform: getColorHex,
    apply: (changes, hex, data) => {
      const levels = recolorLevels(data, hex);
      if (levels) changes.levels = levels;
      else changes.backgroundColor = hex;
    }
  },
  tokenVision: {
    apply: (changes, value) => {
      changes["tokenVision"] = value;
    },
    name: "my-scene-defaults.Settings.Scene.TokenVision.Name",
    hint: "my-scene-defaults.Settings.Scene.TokenVision.Hint",
    type: () => String,
    choices: OPTIONAL_BOOLEAN,
    default: IGNORE,
    transform: convertOptionalBoolean
  },
  grid: {
    apply: (changes, type) => {
      changes.grid = { ...changes.grid, type };
    },
    name: "my-scene-defaults.Settings.Scene.Grid.Name",
    hint: "my-scene-defaults.Settings.Scene.Grid.Hint",
    type: () => String,
    choices: () => GRID_VALUES,
    default: IGNORE,
    transform: (v) => (v === IGNORE ? undefined : CONST.GRID_TYPES[v])
  },
  padding: {
    apply: (changes, value) => {
      changes["padding"] = value;
    },
    name: "my-scene-defaults.Settings.Scene.Padding.Name",
    hint: "my-scene-defaults.Settings.Scene.Padding.Hint",
    type: () => Number,
    default: 0,
    range: { min: 0, max: 50, step: 5 },
    gate: {
      key: "overridePadding",
      name: "my-scene-defaults.Settings.Scene.OverridePadding.Name",
      hint: "my-scene-defaults.Settings.Scene.OverridePadding.Hint",
      default: false
    },
    transform: (v) => Math.round(v) / 100
  }
};


const ACTOR_DEFAULTS = {
  tokenScale: {
    name: "my-scene-defaults.Settings.Token.Scale.Name",
    hint: "my-scene-defaults.Settings.Token.Scale.Hint",
    type: () => Number,
    default: 1,
    range: { min: 0.2, max: 3, step: 0.1 },
    gate: {
      key: "overrideTokenScale",
      name: "my-scene-defaults.Settings.Token.OverrideScale.Name",
      hint: "my-scene-defaults.Settings.Token.OverrideScale.Hint",
      default: false
    },
    transform: (v) => {
      const scale = Number(v);
      return Number.isFinite(scale) && scale > 0 ? scale : undefined;
    },
    apply: (changes, scale) => {
      changes.prototypeToken = foundry.utils.mergeObject(
        changes.prototypeToken ?? {},
        { texture: { scaleX: scale, scaleY: scale } },
        { inplace: false }
      );
    }
  },
  tokenSize: {
    name: "my-scene-defaults.Settings.Token.Size.Name",
    hint: "my-scene-defaults.Settings.Token.Size.Hint",
    type: () => Number,
    default: 1,
    gate: {
      key: "overrideTokenSize",
      name: "my-scene-defaults.Settings.Token.OverrideSize.Name",
      hint: "my-scene-defaults.Settings.Token.OverrideSize.Hint",
      default: false
    },
    transform: (v) => {
      const size = Number(v);
      return Number.isFinite(size) && size > 0 ? size : undefined;
    },
    apply: (changes, size) => {
      changes.prototypeToken = foundry.utils.mergeObject(
          changes.prototypeToken ?? {},
          { width: size, height: size },
          { inplace: false }
      );
    }
  },
  movementAction: {
    name: "my-scene-defaults.Settings.Token.Movement.Name",
    hint: "my-scene-defaults.Settings.Token.Movement.Hint",
    type: () => String,
    choices: () => MOVEMENT_VALUES,
    default: IGNORE,
    transform: (v) => (v === IGNORE ? undefined : v),
    apply: (changes, action) => {
      changes.prototypeToken = foundry.utils.mergeObject(
        changes.prototypeToken ?? {},
        { movementAction: action },
        { inplace: false }
      );
    }
  }
};


function log(level, ...args) {
  if (level === "debug" && !game.settings.get(MODULE_ID, "debug")) return;
  const write = level === "debug" ? console.log : console[level];
  write(`${MODULE_ID} |`, ...args);
}


function registerDefault(key, cfg) {
  if (cfg.gate) {
    game.settings.register(MODULE_ID, cfg.gate.key, {
      name: cfg.gate.name,
      hint: cfg.gate.hint,
      scope: "world",
      config: true,
      type: Boolean,
      default: cfg.gate.default ?? false
    });
  }

  game.settings.register(MODULE_ID, key, {
    name: cfg.name,
    hint: cfg.hint,
    scope: "world",
    config: true,
    type: cfg.type(),
    default: cfg.default,
    ...(cfg.choices ? { choices: cfg.choices() } : {}),
    ...(cfg.range ? { range: cfg.range } : {})
  });
}


Hooks.once("init", () => {
  const fields = CONFIG.Scene.documentClass.schema.fields;
  sceneHasLevels = "levels" in fields; //V14+
  sceneHasBackgroundColor = "backgroundColor" in fields; //V13
 
  for (const [key, cfg] of Object.entries(SCENE_DEFAULTS)) registerDefault(key, cfg);

  game.settings.register(MODULE_ID, "actorTypes", {
    name: "my-scene-defaults.Settings.Token.ActorTypes.Name",
    hint: "my-scene-defaults.Settings.Token.ActorTypes.Hint",
    scope: "world",
    config: true,
    type: new foundry.data.fields.SetField(
        new foundry.data.fields.StringField({ choices: ACTOR_TYPE_VALUES }),
        { initial: getActorTypes() }
    ),
    default: getActorTypes()
  });

  for (const [key, cfg] of Object.entries(ACTOR_DEFAULTS)) registerDefault(key, cfg);

  game.settings.register(MODULE_ID, "tokenMinElevation1", {
    name: "my-scene-defaults.Settings.Token.MinElevation.Name",
    hint: "my-scene-defaults.Settings.Token.MinElevation.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: true
  });

  game.settings.register(MODULE_ID, "tokenRestrictsLight", {
    name: "my-scene-defaults.Settings.Token.RestrictsLight.Name",
    hint: "my-scene-defaults.Settings.Token.RestrictsLight.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: true,
    onChange: () => canvas.tokens?.placeables.forEach(applyLightBlock)
  });

  game.settings.register(MODULE_ID, "applyToImports", {
    name: "Apply to imported and duplicated scenes",
    hint: "When enabled, scenes brought in from compendiums, adventures or JSON are overridden too. When disabled, they keep their own settings.",
    scope: "world",
    config: true,
    type: Boolean,
    default: true,
    onChange: () => syncImportWrapper()
  });

  game.settings.register(MODULE_ID, "debug", {
    name: "Log decisions to the console",
    hint: "Prints what the module applies to each new scene. For troubleshooting.",
    scope: "world",
    config: true,
    type: Boolean,
    default: false
  });

  game.settings.register(MODULE_ID, "settingsVersion", {
    scope: "world",
    config: false,
    type: Number,
    default: 0
  });
});

function getColorHex(raw) {
  if (!raw) return FALLBACK_COLOR;
  if (typeof raw === "string") return raw.startsWith("#") ? raw : `#${raw}`;
  try {
    return foundry.utils.Color.from(raw).css;
  } catch (err) {
    log("warn", "could not parse colour setting", raw, err);
    return FALLBACK_COLOR;
  }
}

function recolorLevels(sceneData, hex) {
  const levels = sceneData?.levels;
  if (!Array.isArray(levels) || !levels.length) return null;
 
  return levels.map((level) => ({
    ...level,
    background: { ...level.background, color: hex }
  }));
}

function isNew(data, options = {}) {
  const stats = data?._stats ?? {};
  log("debug", {options, stats})
  if (stats.compendiumSource || stats.duplicateSource) return false;
  if (options.fromCompendium || options.fromAdventure || options.fromImport) return false;
  return true;
}

function getDefaults(data, definitions) {
  const changes = {};
  for (const [key, cfg] of Object.entries(definitions)) {
    if (cfg.gate && !game.settings.get(MODULE_ID, cfg.gate.key)) {
      continue;
    }
    const raw = game.settings.get(MODULE_ID, key);
    const value = cfg.transform ? cfg.transform(raw) : raw;

    if (value === undefined) {
      continue;
    }

    if (cfg.apply) {
      cfg.apply(changes, value, data);
    }
  }
  return changes;
}

function processChanges(scene, data, options) {
  let changes = {};
  const isNewScene = isNew(data, options);
  if (isNewScene || game.settings.get(MODULE_ID, "applyToImports")) {
    changes = getDefaults(scene?._source ?? data, SCENE_DEFAULTS);
    const levels = changes.levels;
    log("debug", "processChanges input data", data);
    log("debug", isNewScene ? "new scene" : "re-applying after import", { name: data.name, changes, levels });
    if (scene) {
      // delete levels - in case of imports, this is not needed, as it will be merged, but 
      // in case of new data they should be handled separately
      delete changes.levels;
      if (!foundry.utils.isEmpty(changes)) scene.updateSource(changes);
   
      if (levels && sceneHasLevels) {
        for (const level of scene.levels) {
          const source = levels.find((l) => l._id === level.id);
          if (source) level.updateSource({ background: source.background });
        }
      }
    }
  }
  // Snapshot only when debugging: serializing the whole scene on every create is wasted work.
  if (game.settings.get(MODULE_ID, "debug")) log("debug", "doChanges done, scene = ", JSON.parse(JSON.stringify(scene)));
  return changes;
}

function processActorChanges(actor, data, options) {
  const type = actor?.type ?? data?.type;
  if (!appliesToActorType(type)) {
    log("debug", "actor type excluded, skipping", { name: data?.name, type });
    return {};
  }

  const isNewActor = isNew(data, options);
  if (!isNewActor && !game.settings.get(MODULE_ID, "applyToImports")) return {};

  const changes = getDefaults(actor?._source ?? data, ACTOR_DEFAULTS);
  log("debug", isNewActor ? "new actor" : "re-applying after import", { name: data?.name, changes });

  if (actor && !foundry.utils.isEmpty(changes)) actor.updateSource(changes);
  return changes;
}

Hooks.on("preCreateScene", (scene, data, options) => void processChanges(scene, data, options));
Hooks.on("preCreateActor", (actor, data, options) => void processActorChanges(actor, data, options));

// New tokens of the selected actor types are raised to elevation 1; a higher elevation is kept.
Hooks.on("preCreateToken", (doc, data) => {
  if (!game.settings.get(MODULE_ID, "tokenMinElevation1")) return;
  if (!appliesToActorType(doc.actor?.type)) return;
  if ((data.elevation ?? 0) < 1) doc.updateSource({ elevation: 1 });
});

// restrictsLight lives on the token's mesh, not in the document: it isn't saved, so it is set again
// on every draw, on every client. Per-token opt-out: flags.my-scene-defaults.noLightBlock.
function applyLightBlock(token) {
  if (!token?.mesh) return;
  // v14 hover-fades any primary object above the cursor's elevation (the level base), like a roof.
  // Core never turns that off for tokens, so tokens raised to elevation 1 would fade under the mouse.
  if (token.mesh.hoverFade) token.mesh.hoverFade = false;
  const enabled = game.settings.get(MODULE_ID, "tokenRestrictsLight")
    && appliesToActorType(token.actor?.type)
    && !token.document.getFlag(MODULE_ID, "noLightBlock");
  if (token.mesh.restrictsLight !== enabled) token.mesh.restrictsLight = enabled;
}
Hooks.on("drawToken", applyLightBlock);
Hooks.on("refreshToken", applyLightBlock);
Hooks.on("canvasReady", () => canvas.tokens?.placeables.forEach(applyLightBlock));

function sceneImportWrapper(wrapped, json, ...rest) {
  let payload = json;
  try {
    const parsed = JSON.parse(payload);
    const changes = processChanges(null, parsed, {fromImport: true});
    if (!foundry.utils.isEmpty(changes)) {
      payload = JSON.stringify(foundry.utils.mergeObject(parsed, changes, { inplace: false }));
    }
  } catch (err) {
    log("error", "could not pre-process imported scene JSON", err);
  }
  return wrapped(payload, ...rest);
}

//Handle moulinette import, which is happening without hooks
function syncImportWrapper() {
  if (libWrapperMissing) return;
  const wanted = game.settings.get(MODULE_ID, "applyToImports");

  if (wanted && importWrapperId === null) {
    importWrapperId = libWrapper.register(MODULE_ID, IMPORT_TARGET, sceneImportWrapper, "WRAPPER");
    log("debug", "import wrapper registered");
  } else if (!wanted && importWrapperId !== null) {
    libWrapper.unregister(MODULE_ID, IMPORT_TARGET, false);
    importWrapperId = null;
    log("debug", "import wrapper removed");
  }
}

Hooks.once("setup", () => {
  GRID_VALUES[IGNORE] = game.i18n.localize("my-scene-defaults.Choices.Ignore");
  for (const name of Object.keys(CONST.GRID_TYPES)) {
    GRID_VALUES[name] = localizeGridType(name);
  }

  MOVEMENT_VALUES[IGNORE] = game.i18n.localize("my-scene-defaults.Choices.Ignore");
  for (const [id, action] of Object.entries(CONFIG.Token.movement.actions)) {
    MOVEMENT_VALUES[id] = game.i18n.localize(action.label);
  }

  for (const type of getActorTypes()) {
    ACTOR_TYPE_VALUES[type] = game.i18n.localize(CONFIG.Actor.typeLabels[type]);
  }

  if (!globalThis.libWrapper) {
    libWrapperMissing = true;
    log("warn", "libWrapper not found, scenes imported from JSON will not be modified");
    return;
  }

  syncImportWrapper();
});

Hooks.once("ready", async () => {
  if (!game.user.isGM) return;

  if (game.settings.get(MODULE_ID, "settingsVersion") < SETTINGS_VERSION) {
    await game.settings.set(MODULE_ID, "settingsVersion", SETTINGS_VERSION);
    log("debug", "migrated settings - initial");
  }

  if (libWrapperMissing) {
    ui.notifications.warn("my-scene-defaults.Warnings.NoLibWrapper", {
      localize: true,
      permanent: true
    });
  }
});

