// Okno „Skin”: wybór pliku PNG, model ramion, obracany podgląd 3D i historia skinów.
// Korzysta z accountSkin, premiumAccount i drawHead z renderer.js.

(function () {
  const S = 8; // powiększenie podglądu: 1 piksel skina = 8 px
  let state = { premium: false, offline: false, history: [] };
  let chosen = null; // { data, gameData, slim } — skin w podglądzie
  let turn = -25, tilt = -8;

  const loadImage = src => new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Nie udało się odczytać obrazka"));
    img.src = src;
  });

  const canvasOf = (w, h) => {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    return c;
  };

  // ściany pudełka w teksturze skina: [x, y, szerokość, wysokość]
  const faces = (u, v, w, h, d) => ({
    top: [u + d, v, w, d],
    bottom: [u + d + w, v, w, d],
    right: [u, v + d, d, h],
    front: [u + d, v + d, w, h],
    left: [u + d + w, v + d, d, h],
    back: [u + d + w + d, v + d, w, h],
  });

  // Stary skin 64×32 -> 64×64 (lewa ręka i noga to lustro prawej), tak jak robi to gra.
  // Warstwa podstawowa zawsze jest nieprzezroczysta.
  async function toGameSkin(data) {
    const img = await loadImage(data);
    const c = canvasOf(64, 64);
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(img, 0, 0);
    if (img.height === 32) {
      const hat = ctx.getImageData(32, 0, 32, 16).data;
      let transparent = false;
      for (let i = 3; i < hat.length; i += 4) if (hat[i] < 128) { transparent = true; break; }
      if (!transparent) ctx.clearRect(32, 0, 32, 16);
      for (const [su, sv, du, dv] of [[0, 16, 16, 48], [40, 16, 32, 48]]) {
        const from = faces(su, sv, 4, 12, 4), to = faces(du, dv, 4, 12, 4);
        const pairs = { top: "top", bottom: "bottom", front: "front", back: "back", right: "left", left: "right" };
        for (const [a, b] of Object.entries(pairs)) {
          const [sx, sy, w, h] = from[a], [dx, dy] = to[b];
          ctx.save();
          ctx.translate(dx + w, dy);
          ctx.scale(-1, 1);
          ctx.drawImage(img, sx, sy, w, h, 0, 0, w, h);
          ctx.restore();
        }
      }
    }
    for (const [x, y, w, h] of [[0, 0, 32, 16], [0, 16, 64, 16], [16, 48, 32, 16]]) {
      const px = ctx.getImageData(x, y, w, h);
      for (let i = 3; i < px.data.length; i += 4) px.data[i] = 255;
      ctx.putImageData(px, x, y);
    }
    return c.toDataURL("image/png");
  }

  // smukłe ręce mają 3 px — w tym miejscu tekstury jest wtedy pusto
  async function looksSlim(data) {
    const img = await loadImage(data);
    if (img.height < 64) return false;
    const ctx = canvasOf(64, 64).getContext("2d");
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(54, 25, 1, 1).data[3] === 0;
  }

  // ---------- podgląd 3D (same ściany ułożone w CSS) ----------

  function box(img, u, v, w, h, d, x, y, grow) {
    const node = document.createElement("div");
    node.className = "skin3d-box";
    node.style.transform = `translate3d(${x * S}px, ${y * S}px, 0)`;
    const W = (w + grow) * S, H = (h + grow) * S, D = (d + grow) * S;
    const place = {
      front: [W, H, `translateZ(${D / 2}px)`],
      back: [W, H, `rotateY(180deg) translateZ(${D / 2}px)`],
      right: [D, H, `rotateY(-90deg) translateZ(${W / 2}px)`],
      left: [D, H, `rotateY(90deg) translateZ(${W / 2}px)`],
      top: [W, D, `rotateX(90deg) translateZ(${H / 2}px)`],
      bottom: [W, D, `rotateX(-90deg) translateZ(${H / 2}px)`],
    };
    for (const [name, [sx, sy, sw, sh]] of Object.entries(faces(u, v, w, h, d))) {
      const [fw, fh, transform] = place[name];
      const c = canvasOf(sw, sh);
      c.getContext("2d").drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
      c.style.width = `${fw}px`;
      c.style.height = `${fh}px`;
      c.style.left = `${-fw / 2}px`;
      c.style.top = `${-fh / 2}px`;
      c.style.transform = transform;
      node.appendChild(c);
    }
    return node;
  }

  function rotate() {
    const model = $("skin-model");
    model.style.transform = `rotateX(${tilt}deg) rotateY(${turn}deg)`;
  }

  async function preview() {
    const model = $("skin-model");
    const shown = chosen;
    if (!shown) {
      model.replaceChildren();
      $("skin-empty").hidden = false;
      return;
    }
    const img = await loadImage(shown.gameData);
    if (shown !== chosen) return;
    const arm = shown.slim ? 3 : 4;
    const ax = 4 + arm / 2;
    // [u, v, u2, v2 (druga warstwa), szer, wys, głęb, x, y]
    const parts = [
      [0, 0, 32, 0, 8, 8, 8, 0, -12],
      [16, 16, 16, 32, 8, 12, 4, 0, -2],
      [40, 16, 40, 32, arm, 12, 4, -ax, -2],
      [32, 48, 48, 48, arm, 12, 4, ax, -2],
      [0, 16, 0, 32, 4, 12, 4, -2, 10],
      [16, 48, 0, 48, 4, 12, 4, 2, 10],
    ];
    model.replaceChildren(...parts.flatMap(([u, v, u2, v2, w, h, d, x, y]) => [
      box(img, u, v, w, h, d, x, y, 0),
      box(img, u2, v2, w, h, d, x, y, v2 === 0 ? 1 : 0.5),
    ]));
    $("skin-empty").hidden = true;
    rotate();
  }

  // ---------- okno ----------

  function message(text, isError) {
    const node = $("skin-msg");
    node.textContent = text || "";
    node.classList.toggle("error", !!isError);
  }

  // błąd z procesu głównego przychodzi z dopiskiem Electrona — zostawiamy sam komunikat
  const reason = err => String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");

  function sync() {
    $("skin-slim").checked = !!(chosen && chosen.slim);
    $("skin-classic").checked = !(chosen && chosen.slim);
    $("skin-apply").disabled = !chosen || (state.premium && state.offline);
    $("skin-reset").disabled = state.premium && state.offline;
    $("skin-note").textContent = !state.premium
      ? "Konto non-premium: skina zobaczysz w grze tylko ty (mod Bobr Config z paczki). Inni gracze widzą domyślnego."
      : state.offline
        ? "Brak internetu — skina konta Microsoft można zmienić tylko online."
        : "Konto Microsoft: skin zapisze się na koncie i zobaczą go wszyscy.";
    const list = $("skin-history");
    list.replaceChildren(...state.history.map(entry => {
      const item = document.createElement("li");
      const pick = document.createElement("button");
      pick.className = "skin-thumb";
      pick.title = "Pokaż ten skin";
      pick.classList.toggle("active", !!chosen && chosen.data === entry.data);
      const head = canvasOf(8, 8);
      loadImage(entry.data).then(img => {
        const ctx = head.getContext("2d");
        ctx.drawImage(img, 8, 8, 8, 8, 0, 0, 8, 8);
        ctx.drawImage(img, 40, 8, 8, 8, 0, 0, 8, 8);
      }).catch(() => {});
      pick.appendChild(head);
      pick.onclick = () => { chosen = { data: entry.data, gameData: entry.gameData, slim: entry.slim }; message(""); sync(); preview(); };
      const del = document.createElement("button");
      del.className = "skin-del";
      del.textContent = "✕";
      del.title = "Usuń z historii";
      del.onclick = async () => { state = await window.api.removeSkin(entry.id); sync(); };
      item.append(pick, del);
      return item;
    }));
    $("skin-history-empty").hidden = state.history.length > 0;
  }

  // skin, który gracz ma teraz
  async function current() {
    if (!state.premium && state.local) return { data: state.local.data, gameData: state.local.gameData, slim: state.local.slim };
    const found = await window.api.getSkin(accountSkin ? { url: accountSkin } : { nick: $("nick").value.trim() });
    if (!found) return null;
    return { data: found.data, gameData: await toGameSkin(found.data), slim: found.slim || await looksSlim(found.data) };
  }

  async function open() {
    $("skins").hidden = false;
    message("");
    chosen = null;
    preview();
    try {
      state = await window.api.skinState();
      sync();
      const now = await current();
      if (!chosen) chosen = now;
    } catch (err) {
      message(reason(err), true);
    }
    sync();
    preview();
  }

  async function pick() {
    message("");
    try {
      const data = await window.api.pickSkin();
      if (!data) return;
      chosen = { data, gameData: await toGameSkin(data), slim: await looksSlim(data) };
      sync();
      preview();
    } catch (err) {
      message(reason(err), true);
    }
  }

  async function apply(action, done) {
    $("skin-apply").disabled = $("skin-reset").disabled = true;
    message("Zapisywanie…");
    try {
      state = await action();
      if (state.premium) accountSkin = state.skin;
      await refreshHead();
      Home.refresh("skin");
      message(done);
      sync();
    } catch (err) {
      sync();
      message(reason(err), true);
    }
  }

  // główka obok nicku: skin konta albo skin zapisany dla gry bez konta
  async function refreshHead() {
    if (premiumAccount) return drawHead(accountSkin);
    const now = await window.api.skinState();
    if (!premiumAccount) drawHead(now.local ? now.local.data : null); // w międzyczasie mogło zalogować się konto
  }

  $("btn-close-skins").onclick = () => { $("skins").hidden = true; };
  $("skins").addEventListener("keydown", e => { if (e.key === "Escape") $("skins").hidden = true; });
  $("home-skin").onclick = open;
  $("hero-skin").onclick = open;
  $("head").onclick = open;
  $("skin-pick").onclick = pick;
  for (const id of ["skin-classic", "skin-slim"]) {
    $(id).onchange = () => { if (chosen) { chosen = { ...chosen, slim: $("skin-slim").checked }; preview(); } };
  }
  $("skin-apply").onclick = () => chosen && apply(() => window.api.applySkin(chosen), "Skin zapisany.");
  $("skin-reset").onclick = () => apply(async () => {
    const next = await window.api.resetSkin();
    chosen = null;
    preview();
    return next;
  }, "Przywrócono domyślnego skina.");

  // obracanie myszą
  const stage = $("skin-stage");
  stage.onpointerdown = e => { stage.setPointerCapture(e.pointerId); };
  stage.onpointermove = e => {
    if (!stage.hasPointerCapture(e.pointerId)) return;
    turn += e.movementX * 0.8;
    tilt = Math.max(-45, Math.min(45, tilt - e.movementY * 0.4));
    rotate();
  };

  window.Skins = { open, refreshHead };
  refreshHead();
})();
