// Skiny gracza. Konto Microsoft: skin idzie na konto przez oficjalne API Minecrafta (widzą go wszyscy).
// Nick bez konta: skin zostaje na dysku i mod Bobr Config pokazuje go w grze — tylko tobie.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const API = "https://api.minecraftservices.com/minecraft/profile/skins";
const MAX_BYTES = 1024 * 1024;
const HISTORY = 12;
const GAME_FILE = path.join("bobrmc", "skin.png");
const GAME_INFO = path.join("bobrmc", "skin.txt"); // "slim" albo "classic"

// Rozmiar obrazka z nagłówka PNG; rzuca błąd, gdy to nie jest skin
function checkSkin(data) {
  const png = data.length > 24 && data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
  if (!png) throw new Error("To nie jest plik PNG");
  const width = data.readUInt32BE(16), height = data.readUInt32BE(20);
  if (width !== 64 || (height !== 64 && height !== 32)) throw new Error(`Skin musi mieć 64×64 albo 64×32 piksele (ten ma ${width}×${height})`);
  if (data.length > MAX_BYTES) throw new Error("Plik skina jest za duży");
  return { width, height };
}

function fromDataUrl(url) {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(url || "");
  if (!m) throw new Error("To nie jest plik PNG");
  const data = Buffer.from(m[1], "base64");
  checkSkin(data);
  return data;
}

const toDataUrl = data => "data:image/png;base64," + data.toString("base64");

const folder = gameDir => path.join(gameDir, "skins");
const indexFile = gameDir => path.join(folder(gameDir), "skins.json");

function load(gameDir) {
  try {
    const data = JSON.parse(fs.readFileSync(indexFile(gameDir), "utf8"));
    return { local: data.local || null, history: Array.isArray(data.history) ? data.history : [] };
  } catch {
    return { local: null, history: [] };
  }
}

function save(gameDir, index) {
  fs.mkdirSync(folder(gameDir), { recursive: true });
  fs.writeFileSync(indexFile(gameDir), JSON.stringify(index, null, 2));
}

const filesOf = (gameDir, id) => ({
  original: path.join(folder(gameDir), `${id}.png`),
  game: path.join(folder(gameDir), `${id}-game.png`), // przerobiony na 64×64 dla moda
});

function read(gameDir, entry) {
  try {
    const f = filesOf(gameDir, entry.id);
    return { id: entry.id, slim: !!entry.slim, data: toDataUrl(fs.readFileSync(f.original)), gameData: toDataUrl(fs.readFileSync(f.game)) };
  } catch {
    return null;
  }
}

const history = gameDir => load(gameDir).history.map(e => read(gameDir, e)).filter(Boolean);

function localSkin(gameDir) {
  const index = load(gameDir);
  const entry = index.history.find(e => e.id === index.local);
  return entry ? read(gameDir, entry) : null;
}

// Zapisuje skina na początku historii; asLocal — to jest też skin dla gry bez konta
function remember(gameDir, { data, gameData, slim }, asLocal) {
  const original = fromDataUrl(data), game = fromDataUrl(gameData || data);
  const id = crypto.createHash("sha1").update(original).digest("hex").slice(0, 16);
  fs.mkdirSync(folder(gameDir), { recursive: true });
  const f = filesOf(gameDir, id);
  fs.writeFileSync(f.original, original);
  fs.writeFileSync(f.game, game);
  const index = load(gameDir);
  const list = [{ id, slim: !!slim }, ...index.history.filter(e => e.id !== id)];
  if (asLocal) index.local = id;
  // skin bez konta nie wypada z historii, nawet gdy jest stary
  const keep = list.filter((e, i) => i < HISTORY || e.id === index.local);
  for (const e of list.filter(e => !keep.includes(e))) removeFiles(gameDir, e.id);
  save(gameDir, { local: index.local, history: keep });
  return { id, original };
}

function removeFiles(gameDir, id) {
  const f = filesOf(gameDir, id);
  fs.rmSync(f.original, { force: true });
  fs.rmSync(f.game, { force: true });
}

function remove(gameDir, id) {
  const index = load(gameDir);
  if (!index.history.some(e => e.id === id)) return;
  removeFiles(gameDir, id);
  save(gameDir, { local: index.local === id ? null : index.local, history: index.history.filter(e => e.id !== id) });
}

function clearLocal(gameDir) {
  save(gameDir, { ...load(gameDir), local: null });
}

// Przed startem gry: kładzie skina dla moda w folderze instancji albo go zabiera
function syncToGame(gameDir, instanceDir, useLocal) {
  const target = path.join(instanceDir, GAME_FILE), info = path.join(instanceDir, GAME_INFO);
  const skin = useLocal ? localSkin(gameDir) : null;
  if (!skin) {
    fs.rmSync(target, { force: true });
    fs.rmSync(info, { force: true });
    return false;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, fromDataUrl(skin.gameData));
  fs.writeFileSync(info, skin.slim ? "slim" : "classic");
  return true;
}

async function call(url, options, fetchFn) {
  const res = await fetchFn(url, options);
  if (res.ok) return res.json();
  if (res.status === 401) throw new Error("Logowanie wygasło — zaloguj się ponownie na konto Microsoft");
  if (res.status === 429) throw new Error("Za dużo zmian skina naraz — spróbuj za minutę");
  throw new Error(`Serwery Minecrafta odrzuciły skina (błąd ${res.status})`);
}

// Wysyła skina na konto Microsoft; zwraca nowy profil
function upload(token, data, slim, fetchFn = fetch) {
  const form = new FormData();
  form.append("variant", slim ? "slim" : "classic");
  form.append("file", new Blob([data], { type: "image/png" }), "skin.png");
  return call(API, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form }, fetchFn);
}

// Przywraca na koncie domyślnego skina
function reset(token, fetchFn = fetch) {
  return call(`${API}/active`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } }, fetchFn);
}

module.exports = { checkSkin, fromDataUrl, toDataUrl, history, localSkin, remember, remove, clearLocal, syncToGame, upload, reset };
