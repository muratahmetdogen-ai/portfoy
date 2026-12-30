/*
 * Portföyüm — Hisse Kataloğu (IndexedDB: BIST + ABD), TR Normalize Arama (<10ms),
 * Otomatik Tamamlama, Manuel Fiyat Override ve Veri Kalitesi Paneli (v84)
 * Mevcut localStorage/PIN verilerine dokunmaz; ayrı IndexedDB (portfoy_catalog_db) kullanır.
 */
(function (global) {
  "use strict";

  const DB_NAME = "portfoy_catalog_db";
  const DB_VERSION = 1;
  const STORE_SYMS = "symbols";
  const STORE_META = "meta";
  const CATALOG_VERSION = 1;
  const CATALOG_TTL_MS = 7 * 24 * 3600 * 1000;

  const OVERRIDE_KEY = "portfoy_price_override";
  const META_KEY = "portfoy_price_meta";

  const BIST_URL = "https://raw.githubusercontent.com/cemsinano/pykap/master/pykap/data/bist_companies_general.json";
  const NASDAQ_URL = "https://www.nasdaqtrader.com/dynamic/symdir/nasdaqlisted.txt";
  const OTHER_URL = "https://www.nasdaqtrader.com/dynamic/symdir/otherlisted.txt";

  const PROXY_FALLBACKS = [
    (u) => "https://api.allorigins.win/raw?url=" + encodeURIComponent(u),
    (u) => "https://api.codetabs.com/v1/proxy?quest=" + encodeURIComponent(u),
    (u) => "https://api.cors.lol/?url=" + encodeURIComponent(u)
  ];

  let memCatalog = [];
  let memMeta = null;

  // ---------------------------------------------------------------------------
  // 1. TR Karakter Normalizasyonu (İ/ı, ş, ğ, ü, ö, ç -> ASCII küçük harf)
  // ---------------------------------------------------------------------------
  function trNorm(str) {
    return String(str || "")
      .replace(/İ/g, "i")
      .replace(/I/g, "i")
      .replace(/ı/g, "i")
      .replace(/Ş/g, "s")
      .replace(/ş/g, "s")
      .replace(/Ğ/g, "g")
      .replace(/ğ/g, "g")
      .replace(/Ü/g, "u")
      .replace(/ü/g, "u")
      .replace(/Ö/g, "o")
      .replace(/ö/g, "o")
      .replace(/Ç/g, "c")
      .replace(/ç/g, "c")
      .toLowerCase()
      .replace(/[^a-z0-9.\- ]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  // ---------------------------------------------------------------------------
  // 2. Katalog Ayrıştırıcıları (BIST pykap JSON + ABD NASDAQ Trader pipe-delimited)
  // ---------------------------------------------------------------------------
  function parseBistJson(data) {
    const arr = Array.isArray(data) ? data : [];
    const out = [];
    const seen = new Set();
    for (let i = 0; i < arr.length; i++) {
      const it = arr[i];
      if (!it) continue;
      const sym = String(it.ticker || it.code || it.symbol || "").trim().toUpperCase();
      const name = String(it.name || it.title || "").trim();
      if (!sym || seen.has("BIST:" + sym)) continue;
      seen.add("BIST:" + sym);
      out.push({
        id: "BIST:" + sym,
        sym,
        name,
        mkt: "BIST",
        cur: "TRY",
        sNorm: trNorm(sym),
        nNorm: trNorm(name)
      });
    }
    return out;
  }

  function parseNasdaqTxt(text, isOther) {
    const lines = String(text || "").split(/\r?\n/);
    const out = [];
    const seen = new Set();
    for (let i = 1; i < lines.length; i++) {
      const ln = lines[i].trim();
      if (!ln || ln.startsWith("File Creation Time")) continue;
      const cols = ln.split("|");
      if (cols.length < 5) continue;
      const sym = String(cols[0] || "").trim().toUpperCase();
      const name = String(cols[1] || "").trim();
      const testIssue = String(isOther ? cols[6] : cols[3] || "").trim().toUpperCase();
      if (!sym || testIssue === "Y" || /[^A-Z0-9.\-]/.test(sym)) continue;
      const key = "ABD:" + sym;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: key,
        sym,
        name,
        mkt: "ABD",
        cur: "USD",
        sNorm: trNorm(sym),
        nNorm: trNorm(name)
      });
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // 3. Arama Motoru (<10ms bellek-içi TR normalize arama)
  // ---------------------------------------------------------------------------
  function searchCatalog(query, list, mktFilter, limit) {
    const src = Array.isArray(list) ? list : memCatalog;
    const q = trNorm(query);
    if (!q) return [];
    const maxN = limit || 12;
    const exact = [];
    const prefix = [];
    const contains = [];
    for (let i = 0; i < src.length; i++) {
      const it = src[i];
      if (mktFilter && mktFilter !== "ALL" && it.mkt !== mktFilter) continue;
      const sn = it.sNorm || trNorm(it.sym);
      const nn = it.nNorm || trNorm(it.name);
      if (sn === q) exact.push(it);
      else if (sn.startsWith(q)) prefix.push(it);
      else if (sn.includes(q) || nn.includes(q)) contains.push(it);
      if (exact.length + prefix.length >= maxN * 2) break;
    }
    return exact.concat(prefix, contains).slice(0, maxN);
  }

  // ---------------------------------------------------------------------------
  // 4. Native CapacitorHttp Öncelikli + CORS Vekil Yedekli HTTP İstemcisi
  // ---------------------------------------------------------------------------
  async function fetchTextSmart(url, timeoutMs) {
    const tm = timeoutMs || 14000;
    // 1) Android CapacitorHttp (native, CORS yok)
    if (
      global.Capacitor &&
      global.Capacitor.Plugins &&
      global.Capacitor.Plugins.CapacitorHttp &&
      typeof global.Capacitor.Plugins.CapacitorHttp.get === "function"
    ) {
      try {
        const r = await global.Capacitor.Plugins.CapacitorHttp.get({
          url,
          headers: { Accept: "*/*" },
          connectTimeout: tm,
          readTimeout: tm
        });
        if (r && r.status >= 200 && r.status < 300 && r.data != null) {
          return typeof r.data === "string" ? r.data : JSON.stringify(r.data);
        }
      } catch (e) {}
    }

    // 2) Doğrudan fetch (CORS-açık uçlar için)
    const tryFetch = async (target) => {
      const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const id = ctrl ? setTimeout(() => ctrl.abort(), tm) : null;
      try {
        const res = await fetch(target, ctrl ? { signal: ctrl.signal } : undefined);
        if (!res.ok) throw new Error("HTTP " + res.status);
        return await res.text();
      } finally {
        if (id) clearTimeout(id);
      }
    };

    try {
      return await tryFetch(url);
    } catch (e) {
      // 3) Web PWA CORS vekil yedekleri
      for (let i = 0; i < PROXY_FALLBACKS.length; i++) {
        try {
          const txt = await tryFetch(PROXY_FALLBACKS[i](url));
          if (txt && txt.length > 20) return txt;
        } catch (err) {}
      }
      throw e;
    }
  }

  // ---------------------------------------------------------------------------
  // 5. IndexedDB Deposu (portfoy_catalog_db — ayrı store, mevcut veriye dokunmaz)
  // ---------------------------------------------------------------------------
  function openCatalogDb() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") return reject(new Error("IndexedDB yok"));
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (ev) => {
        const db = ev.target.result;
        if (!db.objectStoreNames.contains(STORE_SYMS)) {
          db.createObjectStore(STORE_SYMS, { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: "key" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("IDB açılamadı"));
    });
  }

  async function saveCatalogToDb(items, meta) {
    const db = await openCatalogDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_SYMS, STORE_META], "readwrite");
        const symStore = tx.objectStore(STORE_SYMS);
        symStore.clear();
        for (let i = 0; i < items.length; i++) symStore.put(items[i]);
        tx.objectStore(STORE_META).put({ key: "catalog", ...meta });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }

  async function loadCatalogFromDb() {
    const db = await openCatalogDb();
    try {
      const [items, meta] = await new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_SYMS, STORE_META], "readonly");
        const r1 = tx.objectStore(STORE_SYMS).getAll();
        const r2 = tx.objectStore(STORE_META).get("catalog");
        tx.oncomplete = () => resolve([r1.result || [], r2.result || null]);
        tx.onerror = () => reject(tx.error);
      });
      memCatalog = items;
      memMeta = meta;
      return { items, meta };
    } finally {
      db.close();
    }
  }

  async function updateCatalog(force) {
    if (!force && memMeta && Date.now() - (memMeta.updatedAt || 0) < CATALOG_TTL_MS && memCatalog.length > 0) {
      return { items: memCatalog, meta: memMeta, fromCache: true };
    }
    let bist = [];
    let us1 = [];
    let us2 = [];
    const errors = [];

    try {
      const rawBist = await fetchTextSmart(BIST_URL, 14000);
      bist = parseBistJson(JSON.parse(rawBist));
    } catch (e) {
      errors.push("BIST: " + (e.message || e));
    }
    try {
      const rawN = await fetchTextSmart(NASDAQ_URL, 14000);
      us1 = parseNasdaqTxt(rawN, false);
    } catch (e) {
      errors.push("NASDAQ: " + (e.message || e));
    }
    try {
      const rawO = await fetchTextSmart(OTHER_URL, 14000);
      us2 = parseNasdaqTxt(rawO, true);
    } catch (e) {
      errors.push("NYSE/Other: " + (e.message || e));
    }

    const mergedMap = new Map();
    bist.concat(us1, us2).forEach((it) => {
      if (!mergedMap.has(it.id)) mergedMap.set(it.id, it);
    });
    const merged = Array.from(mergedMap.values());
    if (!merged.length) {
      return { items: memCatalog, meta: memMeta, fromCache: true, errors };
    }
    const meta = {
      version: CATALOG_VERSION,
      updatedAt: Date.now(),
      bistCount: bist.length,
      usCount: merged.length - bist.length,
      total: merged.length
    };
    memCatalog = merged;
    memMeta = meta;
    try {
      await saveCatalogToDb(merged, meta);
    } catch (e) {}
    return { items: merged, meta, fromCache: false, errors };
  }

  // ---------------------------------------------------------------------------
  // 6. Manuel Fiyat Override & Veri Kalitesi (Bayat Eşiği: >24s sarı, >7g kırmızı)
  // ---------------------------------------------------------------------------
  function readJson(key) {
    try {
      const raw = global.localStorage && global.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : {};
    } catch (e) {
      return {};
    }
  }

  function writeJson(key, obj) {
    try {
      if (global.localStorage) global.localStorage.setItem(key, JSON.stringify(obj || {}));
    } catch (e) {}
  }

  function getOverride(sym) {
    if (!sym) return null;
    const all = readJson(OVERRIDE_KEY);
    const rec = all[String(sym).toUpperCase()];
    return rec && Number(rec.price) > 0 ? { price: Number(rec.price), ts: Number(rec.ts) || 0 } : null;
  }

  function setOverride(sym, price) {
    const k = String(sym || "").trim().toUpperCase();
    if (!k) return false;
    const all = readJson(OVERRIDE_KEY);
    const val = Number(price);
    if (!(val > 0) || !Number.isFinite(val)) {
      delete all[k];
    } else {
      all[k] = { price: val, ts: Date.now() };
    }
    writeJson(OVERRIDE_KEY, all);
    return true;
  }

  function clearOverride(sym) {
    const k = String(sym || "").trim().toUpperCase();
    if (!k) return;
    const all = readJson(OVERRIDE_KEY);
    delete all[k];
    writeJson(OVERRIDE_KEY, all);
  }

  function recordPriceMeta(sym, src, ts) {
    const k = String(sym || "").trim().toUpperCase();
    if (!k) return;
    const all = readJson(META_KEY);
    all[k] = { src: String(src || "Bilinmiyor"), ts: Number(ts) || Date.now() };
    writeJson(META_KEY, all);
  }

  function getPriceMeta(sym) {
    const all = readJson(META_KEY);
    return all[String(sym || "").toUpperCase()] || null;
  }

  function resolvePrice(sym, autoPrice) {
    const ov = getOverride(sym);
    if (ov && ov.price > 0) return { price: ov.price, manual: true, ts: ov.ts, src: "Manuel" };
    const ap = Number(autoPrice);
    if (ap > 0 && Number.isFinite(ap)) {
      const m = getPriceMeta(sym);
      return { price: ap, manual: false, ts: m ? m.ts : 0, src: m ? m.src : "" };
    }
    return { price: null, manual: false, ts: 0, src: "" };
  }

  function stalenessBadge(ts, nowMs) {
    const now = nowMs || Date.now();
    if (!ts || !Number.isFinite(Number(ts)) || ts <= 0) {
      return { level: "missing", label: "Veri yok", cls: "pf-badge-bad" };
    }
    const ageH = Math.max(0, (now - Number(ts)) / 3600000);
    if (ageH >= 168) {
      const d = Math.floor(ageH / 24);
      return { level: "critical", label: `${d} gün eski`, cls: "pf-badge-bad" };
    }
    if (ageH >= 24) {
      const d = Math.floor(ageH / 24);
      return { level: "stale", label: `${d}g bayat`, cls: "pf-badge-warn" };
    }
    const m = Math.floor(ageH * 60);
    const lbl = ageH >= 1 ? `${Math.floor(ageH)} sa önce` : m <= 1 ? "Az önce" : `${m} dk önce`;
    return { level: "fresh", label: lbl, cls: "pf-badge-ok" };
  }

  // ---------------------------------------------------------------------------
  // 7. UI: Otomatik Tamamlama (#sym), Ayarlar Katalog Kartı & Veri Kalitesi Paneli
  // ---------------------------------------------------------------------------
  function attachAutocomplete() {
    const symIn = document.getElementById("sym");
    const mktSel = document.getElementById("mkt2");
    const curSel = document.getElementById("cur");
    if (!symIn || symIn.dataset.pfAcAttached) return;
    symIn.dataset.pfAcAttached = "1";

    const wrap = symIn.parentElement;
    if (wrap) wrap.style.position = "relative";
    const listEl = document.createElement("div");
    listEl.id = "pfSymAc";
    listEl.className = "pf-ac-list";
    listEl.setAttribute("role", "listbox");
    listEl.hidden = true;
    wrap.appendChild(listEl);

    const hide = () => { listEl.hidden = true; };

    const pick = (sym, mkt, cur) => {
      symIn.value = sym;
      if (mktSel && (mkt === "BIST" || mkt === "ABD")) {
        mktSel.value = mkt;
        mktSel.dispatchEvent(new Event("change", { bubbles: true }));
      }
      if (curSel && (cur === "TRY" || cur === "USD")) {
        curSel.value = cur;
        curSel.dispatchEvent(new Event("change", { bubbles: true }));
      }
      symIn.dispatchEvent(new Event("input", { bubbles: true }));
      hide();
    };

    const renderList = () => {
      const val = symIn.value.trim();
      if (!val) { hide(); return; }
      const mkt = mktSel ? mktSel.value : "ALL";
      const filter = mkt === "BIST" || mkt === "ABD" ? mkt : "ALL";
      const hits = searchCatalog(val, memCatalog, filter, 8);
      const upper = val.toUpperCase();
      let html = "";
      if (hits.length) {
        html += hits
          .map(
            (h) =>
              `<button type="button" class="pf-ac-item" data-sym="${h.sym}" data-mkt="${h.mkt}" data-cur="${h.cur}">` +
              `<b>${h.sym}</b> <span class="pf-ac-tag">${h.mkt}</span>` +
              `<span class="pf-ac-name">${h.name.replace(/</g, "&lt;")}</span></button>`
          )
          .join("");
      } else if (!memCatalog.length) {
        html += `<div class="pf-ac-empty">Katalog henüz indirilmedi (Ayarlar → Hisse Listesini Güncelle).</div>`;
      }
      if (!hits.some((h) => h.sym === upper)) {
        html +=
          `<button type="button" class="pf-ac-item pf-ac-manual" data-sym="${upper}" data-mkt="" data-cur="">` +
          `+ <b>${upper.replace(/</g, "&lt;")}</b> — Katalogda yok, yine de ekle</button>`;
      }
      listEl.innerHTML = html;
      listEl.hidden = false;
    };

    symIn.addEventListener("input", renderList);
    symIn.addEventListener("focus", renderList);
    listEl.addEventListener("mousedown", (e) => {
      const btn = e.target.closest(".pf-ac-item");
      if (!btn) return;
      e.preventDefault();
      pick(btn.dataset.sym, btn.dataset.mkt, btn.dataset.cur);
    });
    document.addEventListener("click", (e) => {
      if (!wrap.contains(e.target)) hide();
    });
  }

  function renderQualityPanel() {
    const box = document.getElementById("pfQualityRows");
    if (!box) return;
    const snap = typeof global.__pfPriceSnapshot === "function" ? global.__pfPriceSnapshot() : null;
    if (!snap || !snap.open || !snap.open.length) {
      box.innerHTML = '<div class="mut sm">Açık pozisyon yok.</div>';
      return;
    }
    const now = Date.now();
    box.innerHTML = snap.open
      .map((s) => {
        const ov = getOverride(s.sym);
        const raw = s.raw || {};
        const meta = getPriceMeta(s.sym);
        const ts = ov ? ov.ts : raw.at || (meta ? meta.ts : 0);
        const src = ov ? "Manuel" : raw.src || (meta ? meta.src : "—");
        const st = ov ? { label: "Manuel", cls: "pf-badge-manual" } : stalenessBadge(ts, now);
        const prStr = s.price > 0 ? Number(s.price).toLocaleString("tr-TR", { maximumFractionDigits: 4 }) : "—";
        return (
          `<div class="pf-q-row">` +
          `<div class="pf-q-main"><b>${s.sym}</b> <span class="mut sm">${prStr} ${s.cur}</span>` +
          `<div class="mut sm">Kaynak: ${String(src).replace(/</g, "&lt;")} · <span class="pf-badge ${st.cls}">${st.label}</span></div></div>` +
          `<div class="pf-q-acts">` +
          `<button type="button" class="s pf-q-btn" data-ov-sym="${s.sym}">Manuel</button>` +
          (ov ? `<button type="button" class="s pf-q-btn" data-ov-clr="${s.sym}">Sıfırla</button>` : "") +
          `</div></div>`
        );
      })
      .join("");
  }

  function injectSettingsPanels() {
    const sheetEl = document.getElementById("sheet");
    if (!sheetEl || document.getElementById("pfCatalogCard")) return;
    const sheetCard = sheetEl.closest(".card");
    const target = sheetCard && sheetCard.previousElementSibling ? sheetCard.previousElementSibling : sheetCard;
    if (!target || !target.parentElement) return;

    const frag = document.createElement("div");
    frag.id = "pfCatalogCard";
    frag.innerHTML = [
      '<h3>Hisse Kataloğu (BIST + ABD)</h3>',
      '<div class="card">',
      '  <div id="pfCatStatus" class="mut sm">Katalog kontrol ediliyor…</div>',
      '  <div class="btns" style="margin-top:8px"><button type="button" class="s" id="pfCatRefreshBtn">🔄 Hisse Listesini Güncelle</button></div>',
      '</div>',
      '<h3>Veri Kalitesi Paneli &amp; Manuel Fiyat</h3>',
      '<div class="card">',
      '  <div class="mut sm" style="margin-bottom:8px">Her varlığın kaynak, güncellik ve manuel fiyat durumu. Manuel fiyat otomatik güncellemede ezilmez.</div>',
      '  <div id="pfQualityRows"><div class="mut sm">Yükleniyor…</div></div>',
      '</div>'
    ].join("\n");
    target.parentElement.insertBefore(frag, target);

    const updateStatusText = () => {
      const st = document.getElementById("pfCatStatus");
      if (!st) return;
      if (!memMeta || !memCatalog.length) {
        st.textContent = "Katalog henüz indirilmedi. İnternete bağlıyken 'Hisse Listesini Güncelle' butonuna dokunun (BIST 800+ ve ABD hisseleri).";
      } else {
        const dt = new Date(memMeta.updatedAt).toLocaleString("tr-TR");
        st.textContent = `Kayıtlı: ${memMeta.total} sembol (BIST: ${memMeta.bistCount || 0}, ABD: ${memMeta.usCount || 0}) · Son güncelleme: ${dt}`;
      }
    };

    const btn = document.getElementById("pfCatRefreshBtn");
    if (btn) {
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        btn.textContent = "⏳ Güncelleniyor…";
        try {
          const res = await updateCatalog(true);
          updateStatusText();
          if (res.errors && res.errors.length && !res.items.length) {
            const st = document.getElementById("pfCatStatus");
            if (st) st.textContent = "Katalog indirilemedi (çevrimdışı veya ağ hatası).";
          }
        } finally {
          btn.disabled = false;
          btn.textContent = "🔄 Hisse Listesini Güncelle";
        }
      });
    }

    const qBox = document.getElementById("pfQualityRows");
    if (qBox) {
      qBox.addEventListener("click", async (e) => {
        const setBtn = e.target.closest("[data-ov-sym]");
        const clrBtn = e.target.closest("[data-ov-clr]");
        const snap = typeof global.__pfPriceSnapshot === "function" ? global.__pfPriceSnapshot() : null;
        if (setBtn) {
          const sym = setBtn.dataset.ovSym;
          const curOv = getOverride(sym);
          let valStr = null;
          if (global.PortfoyGuard && global.PortfoyGuard.dialog) {
            valStr = await global.PortfoyGuard.dialog.prompt(
              sym + " — Manuel Fiyat",
              "Bu hisse için sabit fiyat girin (otomatik güncelleme bu değeri ezmez):",
              curOv ? String(curOv.price) : ""
            );
          }
          if (valStr !== null && valStr !== "") {
            const num = Number(String(valStr).replace(",", "."));
            if (num > 0 && Number.isFinite(num)) {
              setOverride(sym, num);
              renderQualityPanel();
              if (snap && typeof snap.render === "function") snap.render();
            }
          }
        } else if (clrBtn) {
          clearOverride(clrBtn.dataset.ovClr);
          renderQualityPanel();
          if (snap && typeof snap.render === "function") snap.render();
        }
      });
    }

    updateStatusText();
    renderQualityPanel();
  }

  async function bootCatalog() {
    attachAutocomplete();
    injectSettingsPanels();
    try {
      await loadCatalogFromDb();
    } catch (e) {}
    const st = document.getElementById("pfCatStatus");
    if (st && memMeta && memCatalog.length) {
      st.textContent = `Kayıtlı: ${memMeta.total} sembol (BIST: ${memMeta.bistCount || 0}, ABD: ${memMeta.usCount || 0}) · Son güncelleme: ${new Date(memMeta.updatedAt).toLocaleString("tr-TR")}`;
    }
    if (!memCatalog.length && typeof navigator !== "undefined" && navigator.onLine) {
      updateCatalog(false).then(() => {
        const s2 = document.getElementById("pfCatStatus");
        if (s2 && memMeta && memCatalog.length) {
          s2.textContent = `Kayıtlı: ${memMeta.total} sembol (BIST: ${memMeta.bistCount || 0}, ABD: ${memMeta.usCount || 0}) · Son güncelleme: ${new Date(memMeta.updatedAt).toLocaleString("tr-TR")}`;
        }
      }).catch(() => {});
    }
    renderQualityPanel();
  }

  global.PortfoyCatalog = {
    trNorm,
    parseBistJson,
    parseNasdaqTxt,
    searchCatalog,
    updateCatalog,
    loadCatalogFromDb,
    getOverride,
    setOverride,
    clearOverride,
    recordPriceMeta,
    getPriceMeta,
    resolvePrice,
    stalenessBadge,
    renderQualityPanel,
    getMemoryCatalog: () => memCatalog.slice()
  };

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", bootCatalog);
    } else {
      bootCatalog();
    }
  }
})(typeof window !== "undefined" ? window : globalThis);
