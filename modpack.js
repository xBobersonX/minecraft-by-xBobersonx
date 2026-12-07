// Wbudowana paczka modów: pobiera mody z modpack.json z Modrinth,
// w wersji pasującej do wybranego Minecrafta, razem z wymaganymi zależnościami.
// Nowe wersje gry działają na Fabric; wersje z sekcji „forge” (np. 1.8.9) — na Forge z własną paczką.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const AdmZip = require("adm-zip");

const API = "https://api.modrinth.com/v2";
const HEADERS = { "User-Agent": "xBobersonx/minecraft-launcher/1.0.0" };
const PACK = require("./modpack.json");
const PARALLEL = 8;
const DISABLED = ".disabled";
const RECHECK_MS = 6 * 60 * 60 * 1000; // paczkę sprawdzamy w Modrinth najwyżej co 6 godzin
const PACK_LOGIC = 4; // zmiana sposobu składania paczki — wymusza jej ponowne sprawdzenie

// „Cel” paczki: sama wersja gry ("1.21.11" — Fabric albo stary Forge z sekcji „forge”)
// albo nowy Forge z dopiskiem ("forge:1.20.1" — sekcja „forgeModern”).
// "neoforge:1.21.1" — NeoForge (sekcja „neoforgeModern”).
function splitTarget(target) {
  const m = /^(forge|neoforge):(.+)$/.exec(target);
  return m ? { version: m[2], modern: true, kind: m[1] } : { version: target, modern: false, kind: null };
}

// Wersja gry na starym Forge (np. 1.8.9): { build, name, mods } z modpack.json, inaczej null
function forgePack(target) {
  const { version, modern } = splitTarget(target);
  return (!modern && PACK.forge && PACK.forge[version]) || null;
}

function loaderFor(target) {
  const { kind } = splitTarget(target);
  if (kind) return kind;
  return forgePack(target) ? "forge" : "fabric";
}

// Lista modów paczki dla danej wersji gry
function packFor(target) {
  const forge = forgePack(target);
  const { kind } = splitTarget(target);
  const modern = kind === "neoforge" ? PACK.neoforgeModern : kind === "forge" ? PACK.forgeModern : null;
  if (forge) return { name: forge.name, libraries: [], mods: forge.mods };
  if (modern) return { name: modern.name, libraries: modern.libraries || [], mods: modern.mods };
  return { name: PACK.name, libraries: PACK.libraries, mods: PACK.mods };
}

// Mody dołączone do launchera (np. Bobr Config — nie ma go w Modrinth) dla danej wersji gry.
// Plik jest w paczce aplikacji, więc mod aktualizuje się razem z launcherem.
function bundledFor(target) {
  const loader = loaderFor(target), { version } = splitTarget(target);
  return (PACK.bundled || [])
    .filter(b => b.versions.includes(version) && (b.loader || (forgePack(version) ? "forge" : "fabric")) === loader)
    .map(b => {
      const data = fs.readFileSync(path.join(__dirname, b.file)); // działa też z wnętrza app.asar
      return { name: path.basename(b.file), project: b.project, id: b.project, data, sha1: crypto.createHash("sha1").update(data).digest("hex") };
    });
}

// Folder modów paczki: Fabric dostaje go przez -Dfabric.addMods, stary Forge sam czyta mods/<wersja gry>/,
// a nowy Forge czyta tylko mods/ — tam mody paczki leżą obok modów gracza (rozróżnia je lista paczki)
function packModsDir(instanceDir, target) {
  if (splitTarget(target).modern) return path.join(instanceDir, "mods");
  return forgePack(target)
    ? path.join(instanceDir, "mods", target)
    : path.join(instanceDir, "mods", "preinstalled");
}

// Mody paczki leżą w mods/ razem z modami gracza (nowy Forge)
function sharesModsDir(target) {
  return splitTarget(target).modern;
}

async function getJson(url) {
  const res = await fetch(url, { headers: HEADERS });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Modrinth: ${res.status} dla ${url}`);
  return res.json();
}

// Wszystkie wersje moda dla danej wersji gry, od najnowszej
async function listVersions(project, target) {
  const query = `loaders=${encodeURIComponent(`["${loaderFor(target)}"]`)}&game_versions=${encodeURIComponent(`["${splitTarget(target).version}"]`)}`;
  return (await getJson(`${API}/project/${project}/version?${query}`)) || [];
}

function toFile(version, project, versions) {
  const file = version.files.find(f => f.primary) || version.files[0];
  return { name: path.basename(file.filename), url: file.url, sha1: file.hashes.sha1, project, id: version.project_id, versions };
}

function sha1(file) {
  return crypto.createHash("sha1").update(fs.readFileSync(file)).digest("hex");
}

// Wykonuje fn dla każdego elementu, najwyżej `limit` naraz; wyniki w tej samej kolejności
async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Zwraca listę plików do pobrania: podane projekty + ich wymagane zależności.
// Sprawdza Modrinth falami: najpierw wszystkie projekty naraz, potem ich zależności itd.
// `skip` to id projektów, które już są zainstalowane (nie pobieramy ich drugi raz).
async function resolve(projects, gameVersion, log, skip = new Set()) {
  const files = new Map(); // project_id -> plik
  const seen = new Set();
  let wave = projects;

  while (wave.length) {
    const todo = [...new Set(wave)].filter(p => !seen.has(p));
    todo.forEach(p => seen.add(p));
    const found = await pool(todo, PARALLEL, p => listVersions(p, gameVersion));
    wave = [];

    todo.forEach((project, i) => {
      // „avoid” w modpack.json: wydania, o których wiemy, że wywracają grę (fragment numeru wersji)
      const avoid = (PACK.avoid && PACK.avoid[project]) || [];
      const versions = found[i].filter(v => !avoid.some(part => v.version_number.includes(part)));
      // preferuje wydania „release”; dokładne wymagania innych modów poprawia fixExactDeps
      const version = versions.find(v => v.version_type === "release") || versions[0];
      if (!version) {
        log(`[paczka] ${project}: brak wersji dla ${splitTarget(gameVersion).version}, pomijam`);
        return;
      }
      seen.add(version.project_id);
      if (files.has(version.project_id) || skip.has(version.project_id)) return;
      files.set(version.project_id, toFile(version, project, versions));

      for (const dep of version.dependencies || []) {
        if (dep.dependency_type === "required" && dep.project_id) wave.push(dep.project_id);
      }
    });
  }
  return [...files.values()];
}

function readModInfo(jarPath) {
  try {
    const info = JSON.parse(new AdmZip(jarPath).readAsText("fabric.mod.json"));
    return { id: info.id, version: info.version, depends: info.depends || {} };
  } catch {
    return null;
  }
}

async function download(f, modsDir, log) {
  const target = path.join(modsDir, f.name);
  if (fs.existsSync(target) && sha1(target) === f.sha1) return;
  log(`[paczka] Pobieranie ${f.name}`);
  const res = await fetch(f.url, { headers: HEADERS });
  if (!res.ok) throw new Error(`Nie udało się pobrać ${f.name} (${res.status})`);
  const data = Buffer.from(await res.arrayBuffer());
  // urwane pobieranie dałoby uszkodzony .jar, przez który gra się nie uruchomi
  if (crypto.createHash("sha1").update(data).digest("hex") !== f.sha1) throw new Error(`Uszkodzony plik ${f.name} — spróbuj ponownie`);
  fs.writeFileSync(target, data);
}

// Niektóre mody wymagają dokładnej wersji innego moda (np. nuit_interop -> nuit 1.0.0-beta.5).
// Sprawdza fabric.mod.json każdego moda i podmienia zależność na wymaganą wersję z Modrinth.
async function fixExactDeps(files, modsDir, log) {
  const infos = files.map(f => ({ file: f, info: readModInfo(path.join(modsDir, f.name)) }));
  const byId = new Map(infos.filter(x => x.info).map(x => [x.info.id, x]));

  for (const { info } of infos) {
    if (!info) continue;
    for (const [depId, req] of Object.entries(info.depends)) {
      if (typeof req !== "string" || /[<>=~^*x ]/.test(req)) continue;
      const dep = byId.get(depId);
      if (!dep || dep.info.version === req) continue;

      const core = req.split("+")[0];
      const match = dep.file.versions.find(v => v.version_number.includes(core));
      if (!match) {
        log(`[paczka] ${info.id} wymaga ${depId} ${req}, ale nie ma jej na Modrinth`);
        continue;
      }
      log(`[paczka] ${info.id} wymaga ${depId} ${req} — podmieniam ${dep.info.version}`);
      fs.rmSync(path.join(modsDir, dep.file.name), { force: true });
      Object.assign(dep.file, toFile(match, dep.file.project, dep.file.versions));
      await download(dep.file, modsDir, log);
      dep.info.version = req;
    }
  }
}

// ---------- Zgodność modów ----------

// "1.16.1", "0.28.0+build.1", "1.0.0-beta.5", "1.16.x"; null = format, którego nie umiemy porównać
function parseVersion(text) {
  const m = /^v?(\d+(?:\.(?:\d+|[xX*]))*)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(text.trim());
  return m && { parts: m[1].split("."), pre: m[2] || null };
}

function compareVersions(a, b) {
  for (let i = 0; i < Math.max(a.parts.length, b.parts.length); i++) {
    const x = a.parts[i] || "0", y = b.parts[i] || "0";
    if (/[xX*]/.test(x + y)) return 0;
    if (Number(x) !== Number(y)) return Number(x) - Number(y);
  }
  if (!a.pre || !b.pre) return (a.pre ? -1 : 0) + (b.pre ? 1 : 0);
  return a.pre.localeCompare(b.pre, undefined, { numeric: true });
}

function matchesPredicate(version, predicate) {
  const [, op, target] = /^(>=|<=|>|<|=|\^|~)?(.*)$/.exec(predicate);
  if (target === "*" || target === "") return true;
  const v = parseVersion(version), t = parseVersion(target);
  if (!v || !t) return true; // nieznany format: lepiej zostawić mod, niż wyrzucić dobry
  const c = compareVersions(v, t);
  switch (op) {
    case ">=": return c >= 0;
    case "<=": return c <= 0;
    case ">": return c > 0;
    case "<": return c < 0;
    case "^": return c >= 0 && Number(v.parts[0]) === Number(t.parts[0]);
    case "~": return c >= 0 && Number(v.parts[0]) === Number(t.parts[0]) && Number(v.parts[1] || 0) === Number(t.parts[1] || 0);
    default: return c === 0;
  }
}

// Wymaganie z fabric.mod.json: tekst albo lista alternatyw
function satisfies(version, requirement) {
  if (Array.isArray(requirement)) return requirement.some(r => satisfies(version, r));
  if (typeof requirement !== "string") return true;
  return requirement.split("||").some(alt => alt.trim().split(/\s+/).every(p => matchesPredicate(version, p)));
}

const NEW_MODMENU_API = "com/terraformersmc/modmenu/api/ModMenuApi";

// Dane moda i wszystkie identyfikatory, które dostarcza (także mody spakowane w środku)
function readJarInfo(zip) {
  const info = JSON.parse(zip.readAsText("fabric.mod.json"));
  const provided = [{ id: info.id, version: info.version }];
  for (const alias of info.provides || []) provided.push({ id: alias, version: info.version });
  for (const entry of zip.getEntries()) {
    if (!/^META-INF\/jars\/[^/]+\.jar$/.test(entry.entryName)) continue;
    try { provided.push(...readJarInfo(new AdmZip(entry.getData())).provided); } catch {}
  }
  return {
    id: info.id,
    depends: info.depends || {},
    provided,
    hasNewModMenuApi: !!zip.getEntry(`${NEW_MODMENU_API}.class`),
    usesNewModMenuApi: usesNewModMenuApi(zip, info),
  };
}

function usesNewModMenuApi(zip, info) {
  const entrypoints = (info.entrypoints && info.entrypoints.modmenu) || [];
  return entrypoints.some(e => {
    const name = String(typeof e === "string" ? e : e.value).split("::")[0];
    const entry = zip.getEntry(`${name.replace(/\./g, "/")}.class`);
    return !!entry && entry.getData().includes(NEW_MODMENU_API);
  });
}

// Co Fabric Loader zapewnia sam; gra i wersja Javy są sprawdzane osobno albo wcale
const BUILT_IN_DEPS = new Set(["java", "fabricloader", "mixinextras"]);

function incompatibility(mod, available, target) {
  const gameVersion = splitTarget(target).version;
  for (const [id, requirement] of Object.entries(mod.depends)) {
    if (BUILT_IN_DEPS.has(id)) continue;
    if (id === "minecraft") {
      if (!satisfies(gameVersion, requirement)) return `wymaga Minecrafta ${requirement}`;
      continue;
    }
    const versions = available.get(id);
    if (!versions) return `wymaga ${id}, którego nie ma dla tej wersji gry`;
    if (!versions.some(v => satisfies(v, requirement))) return `wymaga ${id} ${requirement}, a jest ${versions[0]}`;
  }
  return null;
}

// Modrinth bywa zbyt optymistyczny (mod od 1.16.5 oznaczony jako działający na 1.16.1), a jeden
// niespełniony wymóg blokuje start całej gry. Usuwa takie mody; powtarza, bo usunięcie może
// odebrać zależność kolejnym.
function dropIncompatible(files, modsDir, gameVersion, log) {
  const mods = [];
  for (const file of files) {
    try { mods.push({ file, ...readJarInfo(new AdmZip(path.join(modsDir, file.name))) }); } catch {}
  }

  const remove = (mod, reason) => {
    log(`[paczka] Pomijam ${mod.file.name}: ${reason}`);
    fs.rmSync(path.join(modsDir, mod.file.name), { force: true });
    files.splice(files.indexOf(mod.file), 1);
    mods.splice(mods.indexOf(mod), 1);
  };

  // Stary Mod Menu wczytuje wtyczki innych modów i wywraca grę na nowszym API, którego nie ma.
  // Tracimy tylko menu — mody działają dalej.
  const menu = mods.find(m => m.id === "modmenu");
  if (menu && !menu.hasNewModMenuApi && mods.some(m => m.usesNewModMenuApi)) {
    remove(menu, "za stary dla pozostałych modów");
  }

  for (;;) {
    const available = new Map();
    for (const { id, version } of mods.flatMap(m => m.provided)) {
      if (!available.has(id)) available.set(id, []);
      available.get(id).push(version);
    }
    let reason = null;
    const bad = mods.find(m => (reason = incompatibility(m, available, gameVersion)));
    if (!bad) return;
    remove(bad, reason);
  }
}

// Starsze wersje launchera trzymały mody paczki luzem w mods/ — przenosimy je do preinstalled/
function removeLegacyPack(instanceDir) {
  const legacyList = path.join(instanceDir, "mods", ".xbobersonx-pack.json");
  if (!fs.existsSync(legacyList)) return;
  try {
    for (const name of JSON.parse(fs.readFileSync(legacyList, "utf8"))) {
      fs.rmSync(path.join(instanceDir, "mods", name), { force: true });
    }
  } catch {}
  fs.rmSync(legacyList, { force: true });
}

// Instaluje paczkę do <instanceDir>/mods/preinstalled (Fabric) albo mods/<wersja> (Forge) i zwraca ten folder
// (Fabric dostaje go przez -Dfabric.addMods). W samym mods/ zostają tylko mody gracza.
// Stare wersje modów z paczki są usuwane (lista w .xbobersonx-pack.json).
async function installPack(instanceDir, gameVersion, { log, progress }) {
  removeLegacyPack(instanceDir);
  const pack = packFor(gameVersion);
  const forge = loaderFor(gameVersion) !== "fabric";
  const modsDir = packModsDir(instanceDir, gameVersion);
  // lista poza preinstalled/, bo Fabric ostrzega o plikach innych niż .jar w tym folderze
  const listFile = path.join(instanceDir, ".xbobersonx-pack.json");
  fs.mkdirSync(modsDir, { recursive: true });
  const oldListFile = path.join(modsDir, ".xbobersonx-pack.json");
  if (fs.existsSync(oldListFile)) fs.renameSync(oldListFile, listFile);

  // Paczka sprawdzana niedawno (i lista modów się nie zmieniła) — nie pytamy Modrinth znowu
  const checkFile = path.join(instanceDir, ".xbobersonx-pack-check.json");
  let bundled = [];
  try {
    bundled = bundledFor(gameVersion);
  } catch (err) {
    log(`[paczka] Nie udało się odczytać modów dołączonych do launchera: ${err.message}`);
  }
  // nowa wersja dołączonego moda (po aktualizacji launchera) też wymusza ponowne sprawdzenie
  const packHash = crypto.createHash("sha1")
    .update(JSON.stringify(pack) + JSON.stringify(PACK.avoid || {}) + PACK_LOGIC + bundled.map(b => b.sha1).join(","))
    .digest("hex");
  const complete = packComplete(instanceDir, modsDir);
  let check = {};
  try { check = JSON.parse(fs.readFileSync(checkFile, "utf8")); } catch {}
  if (complete && check.packHash === packHash && Date.now() - check.time < RECHECK_MS) {
    log("[paczka] Mody sprawdzane niedawno — pomijam sprawdzanie");
    return modsDir;
  }

  const loaderName = { forge: " (Forge)", neoforge: " (NeoForge)" }[loaderFor(gameVersion)] || "";
  log(`[paczka] Sprawdzanie modów dla ${splitTarget(gameVersion).version}${loaderName}...`);
  let files;
  try {
    files = await resolve([...pack.libraries, ...pack.mods], gameVersion, log);
  } catch (err) {
    // brak internetu albo Modrinth nie działa — gramy na tym, co już jest pobrane
    if (!complete) throw new Error("Brak połączenia z Modrinth — tę wersję trzeba raz uruchomić z internetem");
    log(`[paczka] Brak połączenia z Modrinth (${err.message}) — używam pobranych modów`);
    return modsDir;
  }

  // wyłączone mody wracają na czas aktualizacji, potem są wyłączane ponownie
  // (na nowym Forge w tym folderze są też mody gracza — ich nie ruszamy)
  const packNames = packFileNames(instanceDir, gameVersion);
  for (const name of fs.readdirSync(modsDir)) {
    if (name.endsWith(DISABLED) && (!sharesModsDir(gameVersion) || packNames.has(name.slice(0, -DISABLED.length)))) {
      fs.renameSync(path.join(modsDir, name), path.join(modsDir, name.slice(0, -DISABLED.length)));
    }
  }

  let done = 0;
  progress({ type: "mods", task: 0, total: files.length });
  await pool(files, PARALLEL, async f => {
    await download(f, modsDir, log);
    progress({ type: "mods", task: ++done, total: files.length });
  });

  // obie poprawki czytają fabric.mod.json — mody Forge go nie mają
  if (!forge) {
    await fixExactDeps(files, modsDir, log);
    dropIncompatible(files, modsDir, gameVersion, log);
  }

  // mody dołączone do launchera — kopiowane z aplikacji zamiast pobierania
  for (const b of bundled) {
    const target = path.join(modsDir, b.name);
    if (!fs.existsSync(target) || sha1(target) !== b.sha1) {
      fs.writeFileSync(target, b.data);
      log(`[paczka] Dodano ${b.name}`);
    }
    files.push({ name: b.name, project: b.project, id: b.id, sha1: b.sha1 });
  }

  // sprzątanie dopiero po fixExactDeps, żeby nie kasować podmienionych wersji
  const wanted = new Set(files.map(f => f.name));
  for (const old of readPackList(instanceDir)) {
    if (!wanted.has(old.name)) fs.rmSync(path.join(modsDir, old.name), { force: true });
  }

  // biblioteka = wpisana w „libraries” albo dobrana automatycznie jako zależność
  const own = new Set(bundled.map(b => b.project));
  const list = files.map(f => ({ name: f.name, project: f.project, id: f.id, library: !pack.mods.includes(f.project) && !own.has(f.project) }));
  fs.writeFileSync(listFile, JSON.stringify(list, null, 2));

  const disabled = readDisabled(instanceDir);
  for (const f of list) {
    if (disabled.has(f.project)) renameMod(modsDir, f.name, false);
  }
  fs.writeFileSync(checkFile, JSON.stringify({ time: Date.now(), packHash }));
  log(`[paczka] Gotowe: ${files.length} modów${disabled.size ? `, wyłączone: ${disabled.size}` : ""}`);
  return modsDir;
}

// Czy paczka jest kompletnie pobrana (każdy plik z listy istnieje, włączony albo wyłączony)
function packComplete(instanceDir, modsDir) {
  const list = readPackList(instanceDir);
  return list.length > 0 && list.every(f =>
    fs.existsSync(path.join(modsDir, f.name)) || fs.existsSync(path.join(modsDir, f.name + DISABLED)));
}

// ---------- Zarządzanie modami (okno „Własne mody”) ----------

const infoCache = new Map(); // ścieżka+mtime -> { name, version }

// Lista paczki; starsze wersje zapisywały same nazwy plików
function readPackList(instanceDir) {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(instanceDir, ".xbobersonx-pack.json"), "utf8"));
    return list.map(x => (typeof x === "string" ? { name: x, project: x, library: false } : x));
  } catch {
    return [];
  }
}

// Pliki paczki, gdy leżą w mods/ razem z modami gracza (nowy Forge); inaczej pusty zbiór
function packFileNames(instanceDir, target) {
  return sharesModsDir(target) ? new Set(readPackList(instanceDir).map(f => f.name)) : new Set();
}

function disabledFile(instanceDir) {
  return path.join(instanceDir, ".xbobersonx-disabled.json");
}

// Projekty z paczki wyłączone przez gracza (przetrwają aktualizacje paczki)
function readDisabled(instanceDir) {
  try { return new Set(JSON.parse(fs.readFileSync(disabledFile(instanceDir), "utf8"))); } catch { return new Set(); }
}

function renameMod(dir, jarName, enabled) {
  const on = path.join(dir, jarName);
  const off = on + DISABLED;
  if (enabled && fs.existsSync(off)) fs.renameSync(off, on);
  if (!enabled && fs.existsSync(on)) fs.renameSync(on, off);
}

// Ikona moda z pliku .jar jako data URL (małe PNG; duże pomijamy, żeby nie zapychać pamięci)
function jarIcon(zip, name) {
  if (!name || typeof name !== "string") return null;
  try {
    const e = zip.getEntry(name.replace(/^\//, ""));
    if (!e || e.header.size > 256 * 1024 || !/\.png$/i.test(name)) return null;
    return "data:image/png;base64," + e.getData().toString("base64");
  } catch {
    return null;
  }
}

function describe(file) {
  const stat = fs.statSync(file);
  const key = `${file}|${stat.mtimeMs}`;
  if (!infoCache.has(key)) {
    let info = null;
    try {
      const zip = new AdmZip(file);
      if (zip.getEntry("fabric.mod.json")) {
        const meta = JSON.parse(zip.readAsText("fabric.mod.json"));
        const icon = typeof meta.icon === "string" ? meta.icon : meta.icon && Object.values(meta.icon).pop();
        info = { title: meta.name || meta.id, version: meta.version, modId: meta.id, description: meta.description, icon: jarIcon(zip, icon) };
      } else if (zip.getEntry("mcmod.info")) {
        // Forge 1.8.9: lista modów albo { modList: [...] }
        const raw = JSON.parse(zip.readAsText("mcmod.info"));
        const meta = (Array.isArray(raw) ? raw : raw.modList || [])[0];
        if (meta) info = { title: meta.name || meta.modid, version: meta.version, modId: meta.modid, description: meta.description, icon: jarIcon(zip, meta.logoFile) };
      } else if (zip.getEntry("META-INF/mods.toml") || zip.getEntry("META-INF/neoforge.mods.toml")) {
        // nowy Forge i NeoForge: pierwszy [[mods]] z mods.toml; wersja bywa „${file.jarVersion}” — wtedy z MANIFEST.MF
        const toml = zip.readAsText(zip.getEntry("META-INF/neoforge.mods.toml") ? "META-INF/neoforge.mods.toml" : "META-INF/mods.toml");
        const block = toml.split(/^\s*\[\[mods\]\]\s*$/m)[1] || "";
        const field = name => (new RegExp(`^\\s*${name}\\s*=\\s*["']([^"']*)["']`, "m").exec(block) || [])[1];
        let version = field("version");
        if (!version || version.includes("${")) {
          const manifest = zip.getEntry("META-INF/MANIFEST.MF") ? zip.readAsText("META-INF/MANIFEST.MF") : "";
          version = (/^Implementation-Version:\s*(.+)$/m.exec(manifest) || [])[1] || "";
        }
        const modId = field("modId");
        const description = (/^\s*description\s*=\s*'''([\s\S]*?)'''/m.exec(block) || /^\s*description\s*=\s*"([^"]*)"/m.exec(block) || [])[1];
        const logo = field("logoFile") || (/^\s*logoFile\s*=\s*["']([^"']*)["']/m.exec(toml) || [])[1];
        if (modId) info = { title: field("displayName") || modId, version: version.trim(), modId, description: description && description.trim(), icon: jarIcon(zip, logo) };
      }
    } catch {}
    infoCache.set(key, info);
  }
  return infoCache.get(key);
}

function entry(dir, jarName, extra) {
  const enabled = fs.existsSync(path.join(dir, jarName));
  const file = path.join(dir, enabled ? jarName : jarName + DISABLED);
  if (!fs.existsSync(file)) return null;
  const info = describe(file) || { title: jarName.replace(/\.jar$/, ""), version: "" };
  return { file: jarName, enabled, ...info, ...extra };
}

// Mody gracza (mods/) i mody z paczki (mods/preinstalled albo mods/<wersja> na Forge) danej wersji
function listMods(instanceDir, gameVersion) {
  const ownDir = path.join(instanceDir, "mods");
  const preDir = packModsDir(instanceDir, gameVersion);
  const packNames = packFileNames(instanceDir, gameVersion);
  const own = fs.existsSync(ownDir)
    ? fs.readdirSync(ownDir)
        .filter(n => n.endsWith(".jar") || n.endsWith(".jar" + DISABLED))
        .map(n => n.endsWith(DISABLED) ? n.slice(0, -DISABLED.length) : n)
        .filter(n => !packNames.has(n))
        .map(n => entry(ownDir, n, { key: n }))
    : [];
  const pre = readPackList(instanceDir).map(f => entry(preDir, f.name, { key: f.project, library: f.library }));
  const byTitle = (a, b) => a.title.localeCompare(b.title);
  return { own: own.filter(Boolean).sort(byTitle), pre: pre.filter(Boolean).sort(byTitle) };
}

// Włącza/wyłącza mod. Wyłączony mod dostaje końcówkę .disabled — Fabric go pomija, plik zostaje.
function setModEnabled(instanceDir, tab, key, enabled, gameVersion) {
  const ownDir = path.join(instanceDir, "mods");
  try {
    if (tab === "own") {
      renameMod(ownDir, key, enabled);
      return;
    }
    const mod = readPackList(instanceDir).find(f => f.project === key);
    if (!mod) return;
    const disabled = readDisabled(instanceDir);
    if (enabled) disabled.delete(key);
    else disabled.add(key);
    renameMod(packModsDir(instanceDir, gameVersion), mod.name, enabled);
    fs.writeFileSync(disabledFile(instanceDir), JSON.stringify([...disabled], null, 2));
  } catch (err) {
    if (err.code === "EBUSY" || err.code === "EPERM") throw new Error("Zamknij grę, zanim zmienisz mody");
    throw err;
  }
}

// ---------- Wyszukiwarka modów (zakładka „Szukaj modów”) ----------

// Własne mody zainstalowane z wyszukiwarki: { nazwa pliku: id projektu na Modrinth }
function ownFile(instanceDir) {
  return path.join(instanceDir, ".xbobersonx-own.json");
}

function readOwn(instanceDir) {
  try { return JSON.parse(fs.readFileSync(ownFile(instanceDir), "utf8")); } catch { return {}; }
}

// Id projektów, które już są w paczce albo we własnych modach (te, których pliki wciąż istnieją)
function installedIds(instanceDir) {
  const modsDir = path.join(instanceDir, "mods");
  const exists = (dir, name) => fs.existsSync(path.join(dir, name)) || fs.existsSync(path.join(dir, name + DISABLED));
  const ids = new Set(readPackList(instanceDir).filter(f => f.id).map(f => f.id));
  for (const [name, id] of Object.entries(readOwn(instanceDir))) {
    if (exists(modsDir, name)) ids.add(id);
  }
  return ids;
}

async function searchMods(instanceDir, gameVersion, query) {
  const facets = JSON.stringify([[`categories:${loaderFor(gameVersion)}`], [`versions:${splitTarget(gameVersion).version}`], ["project_type:mod"]]);
  const index = query ? "relevance" : "downloads";
  const data = await getJson(`${API}/search?limit=30&index=${index}&query=${encodeURIComponent(query)}&facets=${encodeURIComponent(facets)}`);
  const installed = installedIds(instanceDir);
  return data.hits.map(h => ({
    id: h.project_id,
    title: h.title,
    description: h.description,
    author: h.author,
    downloads: h.downloads,
    icon: h.icon_url,
    installed: installed.has(h.project_id),
  }));
}

// Instaluje mod do mods/ razem z wymaganymi bibliotekami, których jeszcze nie ma
async function installOwnMod(instanceDir, gameVersion, projectId, log) {
  const modsDir = path.join(instanceDir, "mods");
  fs.mkdirSync(modsDir, { recursive: true });
  const skip = installedIds(instanceDir);
  if (skip.has(projectId)) throw new Error("Ten mod jest już zainstalowany");

  const files = await resolve([projectId], gameVersion, log, skip);
  if (!files.some(f => f.id === projectId)) throw new Error(`Ten mod nie ma wersji dla ${splitTarget(gameVersion).version}`);

  await pool(files, PARALLEL, f => download(f, modsDir, log));
  const own = readOwn(instanceDir);
  for (const f of files) own[f.name] = f.id;
  fs.writeFileSync(ownFile(instanceDir), JSON.stringify(own, null, 2));
  return files.map(f => f.name);
}

// ---------- Aktualizacje własnych modów ----------

async function postJson(url, body) {
  const res = await fetch(url, { method: "POST", headers: { ...HEADERS, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`Modrinth: ${res.status}`);
  return res.json();
}

// Rozpoznaje własne mody po sha1 (także te wrzucone ręcznie): { plik: wersja z Modrinth }
async function identifyOwn(modsDir, skipNames = new Set()) {
  const jars = fs.existsSync(modsDir)
    ? fs.readdirSync(modsDir)
        .filter(n => n.endsWith(".jar") || n.endsWith(".jar" + DISABLED))
        .filter(n => !skipNames.has(n.endsWith(DISABLED) ? n.slice(0, -DISABLED.length) : n))
    : [];
  if (jars.length === 0) return new Map();
  const byHash = new Map(jars.map(n => [sha1(path.join(modsDir, n)), n.endsWith(DISABLED) ? n.slice(0, -DISABLED.length) : n]));
  const versions = await postJson(`${API}/version_files`, { hashes: [...byHash.keys()], algorithm: "sha1" });
  const result = new Map();
  for (const [hash, name] of byHash) if (versions[hash]) result.set(name, versions[hash]);
  return result;
}

// Lista własnych modów, dla których jest nowsza wersja na tę wersję gry
async function checkOwnUpdates(instanceDir, gameVersion) {
  const known = await identifyOwn(path.join(instanceDir, "mods"), packFileNames(instanceDir, gameVersion));
  const entries = [...known];
  const latest = await pool(entries, PARALLEL, ([, current]) => listVersions(current.project_id, gameVersion));
  const updates = [];
  entries.forEach(([file, current], i) => {
    const versions = latest[i];
    const next = versions.find(v => v.version_type === "release") || versions[0];
    if (!next || next.id === current.id) return;
    if (new Date(next.date_published) <= new Date(current.date_published)) return; // nie cofamy do starszej
    updates.push({
      file,
      id: current.project_id,
      from: current.version_number,
      to: next.version_number,
      changelog: (next.changelog || "").replace(/[#*_`>]/g, "").trim().slice(0, 300),
    });
  });
  return updates;
}

// Podmienia własny mod na najnowszą wersję (z brakującymi bibliotekami); wyłączony zostaje wyłączony
async function updateOwnMod(instanceDir, gameVersion, file, log) {
  const modsDir = path.join(instanceDir, "mods");
  const known = await identifyOwn(modsDir, packFileNames(instanceDir, gameVersion));
  const current = known.get(file);
  if (!current) throw new Error("Nie rozpoznano tego moda na Modrinth");

  const skip = installedIds(instanceDir);
  for (const v of known.values()) skip.add(v.project_id);
  skip.delete(current.project_id);
  const files = await resolve([current.project_id], gameVersion, log, skip);
  const main = files.find(f => f.id === current.project_id);
  if (!main) throw new Error(`Brak wersji dla ${splitTarget(gameVersion).version}`);

  const wasDisabled = fs.existsSync(path.join(modsDir, file + DISABLED));
  await pool(files, PARALLEL, f => download(f, modsDir, log));
  if (main.name !== file) {
    fs.rmSync(path.join(modsDir, file), { force: true });
    fs.rmSync(path.join(modsDir, file + DISABLED), { force: true });
  }
  if (wasDisabled) {
    fs.rmSync(path.join(modsDir, main.name + DISABLED), { force: true });
    renameMod(modsDir, main.name, false);
  }

  const own = readOwn(instanceDir);
  delete own[file];
  for (const f of files) own[f.name] = f.id;
  fs.writeFileSync(ownFile(instanceDir), JSON.stringify(own, null, 2));
  return main.name;
}

// Usuwa z instancji mody paczki (po wyłączeniu paczki w profilu albo zmianie wersji/loadera).
// Mody gracza i ustawienia zostają; przy następnym starcie paczka zainstaluje się od nowa, jeśli jest włączona.
function removePack(instanceDir, target) {
  const modsDir = packModsDir(instanceDir, target);
  let removed = 0;
  for (const f of readPackList(instanceDir)) {
    for (const name of [f.name, f.name + DISABLED]) {
      const file = path.join(modsDir, name);
      if (fs.existsSync(file)) {
        fs.rmSync(file, { force: true });
        removed++;
      }
    }
  }
  for (const name of [".xbobersonx-pack.json", ".xbobersonx-pack-check.json"]) {
    fs.rmSync(path.join(instanceDir, name), { force: true });
  }
  // pusty folder paczki (preinstalled/ albo mods/<wersja>) nie jest potrzebny
  if (modsDir !== path.join(instanceDir, "mods")) {
    try { if (!fs.readdirSync(modsDir).length) fs.rmdirSync(modsDir); } catch {}
  }
  return removed;
}

module.exports = {
  installPack, removePack, packName: PACK.name, forgePack, loaderFor, packFor, packModsDir, listMods, setModEnabled, searchMods, installOwnMod,
  checkOwnUpdates, updateOwnMod, pool, sha1, readPackList,
};
