/*
 * Portföyüm — Hisse Kataloğu (IndexedDB: BIST + ABD + Avrupa), TR Normalize Arama (<10ms),
 * Uzantı Tabanlı Pazar Algılama (.DE/.PA/.L/.AS/.MI/.MC/.SW) ve Otomatik Tamamlama (v86)
 * Mevcut localStorage/PIN verilerine dokunmaz; ayrı IndexedDB (portfoy_catalog_db) kullanır.
 */
(function (global) {
  "use strict";

  const DB_NAME = "portfoy_catalog_db";
  const DB_VERSION = 1;
  const STORE_SYMS = "symbols";
  const STORE_META = "meta";
  const CATALOG_VERSION = 2;
  const CATALOG_TTL_MS = 7 * 24 * 3600 * 1000;

  const META_KEY = "portfoy_price_meta";

  const BIST_URL = "https://raw.githubusercontent.com/cemsinano/pykap/master/pykap/data/bist_companies_general.json";
  const NASDAQ_URL = "https://www.nasdaqtrader.com/dynamic/symdir/nasdaqlisted.txt";
  const OTHER_URL = "https://www.nasdaqtrader.com/dynamic/symdir/otherlisted.txt";

  const PROXY_FALLBACKS = [
    (u) => "https://api.allorigins.win/raw?url=" + encodeURIComponent(u),
    (u) => "https://api.codetabs.com/v1/proxy?quest=" + encodeURIComponent(u),
    (u) => "https://api.cors.lol/?url=" + encodeURIComponent(u)
  ];

  // Avrupa büyük borsaları statik seed kataloğu (XETRA, Euronext Paris/Amsterdam, Milano, Madrid, LSE, İsviçre)
  const EU_SEED_RAW = [
    ["SAP.DE", "SAP SE (XETRA)"], ["SIE.DE", "Siemens AG (XETRA)"], ["ALV.DE", "Allianz SE (XETRA)"],
    ["DTE.DE", "Deutsche Telekom AG (XETRA)"], ["MBG.DE", "Mercedes-Benz Group AG (XETRA)"],
    ["BMW.DE", "BMW AG (XETRA)"], ["VOW3.DE", "Volkswagen AG (XETRA)"], ["BAS.DE", "BASF SE (XETRA)"],
    ["ADS.DE", "Adidas AG (XETRA)"], ["IFX.DE", "Infineon Technologies AG (XETRA)"],
    ["MUV2.DE", "Munich Re (XETRA)"], ["RHM.DE", "Rheinmetall AG (XETRA)"], ["DHL.DE", "DHL Group (XETRA)"],
    ["DBK.DE", "Deutsche Bank AG (XETRA)"], ["EOAN.DE", "E.ON SE (XETRA)"], ["BAYN.DE", "Bayer AG (XETRA)"],
    ["MC.PA", "LVMH Moet Hennessy (Paris)"], ["OR.PA", "L'Oreal SA (Paris)"], ["RMS.PA", "Hermes International (Paris)"],
    ["TTE.PA", "TotalEnergies SE (Paris)"], ["SAN.PA", "Sanofi SA (Paris)"], ["AIR.PA", "Airbus SE (Paris)"],
    ["SU.PA", "Schneider Electric SE (Paris)"], ["BNP.PA", "BNP Paribas SA (Paris)"], ["AI.PA", "Air Liquide SA (Paris)"],
    ["EL.PA", "EssilorLuxottica SA (Paris)"], ["KER.PA", "Kering SA (Paris)"], ["DG.PA", "Vinci SA (Paris)"],
    ["CS.PA", "AXA SA (Paris)"], ["SAF.PA", "Safran SA (Paris)"],
    ["ASML.AS", "ASML Holding NV (Amsterdam)"], ["INGA.AS", "ING Groep NV (Amsterdam)"],
    ["ADYEN.AS", "Adyen NV (Amsterdam)"], ["UNA.AS", "Unilever PLC (Amsterdam)"],
    ["PHIA.AS", "Koninklijke Philips NV (Amsterdam)"], ["HEIA.AS", "Heineken NV (Amsterdam)"],
    ["PRX.AS", "Prosus NV (Amsterdam)"], ["WKL.AS", "Wolters Kluwer NV (Amsterdam)"],
    ["UCG.MI", "UniCredit SpA (Milano)"], ["ISP.MI", "Intesa Sanpaolo SpA (Milano)"],
    ["ENEL.MI", "Enel SpA (Milano)"], ["ENI.MI", "Eni SpA (Milano)"], ["RACE.MI", "Ferrari NV (Milano)"],
    ["STLAM.MI", "Stellantis NV (Milano)"], ["G.MI", "Assicurazioni Generali SpA (Milano)"],
    ["ITX.MC", "Inditex SA (Madrid)"], ["SAN.MC", "Banco Santander SA (Madrid)"],
    ["BBVA.MC", "BBVA SA (Madrid)"], ["IBE.MC", "Iberdrola SA (Madrid)"], ["TEF.MC", "Telefonica SA (Madrid)"],
    ["AMS.MC", "Amadeus IT Group SA (Madrid)"],
    ["AZN.L", "AstraZeneca PLC (LSE)"], ["SHEL.L", "Shell PLC (LSE)"], ["HSBA.L", "HSBC Holdings PLC (LSE)"],
    ["ULVR.L", "Unilever PLC (LSE)"], ["BP.L", "BP PLC (LSE)"], ["RIO.L", "Rio Tinto PLC (LSE)"],
    ["GSK.L", "GSK PLC (LSE)"], ["DGE.L", "Diageo PLC (LSE)"], ["BARC.L", "Barclays PLC (LSE)"],
    ["LLOY.L", "Lloyds Banking Group PLC (LSE)"], ["RR.L", "Rolls-Royce Holdings PLC (LSE)"],
    ["NESN.SW", "Nestle SA (İsviçre)"], ["ROG.SW", "Roche Holding AG (İsviçre)"],
    ["NOVN.SW", "Novartis AG (İsviçre)"], ["UBSG.SW", "UBS Group AG (İsviçre)"],
    ["ABBN.SW", "ABB Ltd (İsviçre)"], ["ZURN.SW", "Zurich Insurance Group (İsviçre)"],
    ["CFR.SW", "Richemont SA (İsviçre)"], ["SIKA.SW", "Sika AG (İsviçre)"]
  ];

  const EU_SUFFIX_MAP = {
    ".DE": { mkt: "Avrupa", cur: "EUR", exchange: "XETRA" },
    ".PA": { mkt: "Avrupa", cur: "EUR", exchange: "Euronext Paris" },
    ".AS": { mkt: "Avrupa", cur: "EUR", exchange: "Amsterdam" },
    ".MI": { mkt: "Avrupa", cur: "EUR", exchange: "Milano" },
    ".MC": { mkt: "Avrupa", cur: "EUR", exchange: "Madrid" },
    ".L":  { mkt: "Avrupa", cur: "EUR", exchange: "LSE", nativeCur: "GBP" },
    ".SW": { mkt: "Avrupa", cur: "EUR", exchange: "İsviçre", nativeCur: "CHF" }
  };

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

  function inferMarketFromSuffix(sym) {
    const up = String(sym || "").trim().toUpperCase();
    const dot = up.lastIndexOf(".");
    if (dot <= 0) return null;
    const suf = up.slice(dot);
    return EU_SUFFIX_MAP[suf] ? { ...EU_SUFFIX_MAP[suf] } : null;
  }

  // ---------------------------------------------------------------------------
  // 2. Katalog Ayrıştırıcıları (BIST pykap JSON + ABD NASDAQ Trader + Avrupa Seed)
  // ---------------------------------------------------------------------------
  function getEuSeedCatalog() {
    return EU_SEED_RAW.map(([sym, name]) => {
      const info = inferMarketFromSuffix(sym) || { mkt: "Avrupa", cur: "EUR", exchange: "Avrupa" };
      return {
        id: "Avrupa:" + sym,
        sym,
        name,
        mkt: "Avrupa",
        cur: info.cur,
        exchange: info.exchange,
        sNorm: trNorm(sym),
        nNorm: trNorm(name)
      };
    });
  }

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
      const baseSym = sn.includes(".") ? sn.split(".")[0] : sn;
      if (sn === q || baseSym === q) exact.push(it);
      else if (sn.startsWith(q) || baseSym.startsWith(q)) prefix.push(it);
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
      // Avrupa seed kayıtları eski önbellekte yoksa bellekte ekle
      const hasEu = items.some((x) => x.mkt === "Avrupa");
      memCatalog = hasEu ? items : items.concat(getEuSeedCatalog());
      memMeta = meta;
      return { items: memCatalog, meta };
    } finally {
      db.close();
    }
  }

  async function updateCatalog(force) {
    if (
      !force &&
      memMeta &&
      memMeta.version === CATALOG_VERSION &&
      Date.now() - (memMeta.updatedAt || 0) < CATALOG_TTL_MS &&
      memCatalog.length > 0
    ) {
      return { items: memCatalog, meta: memMeta, fromCache: true };
    }
    let bist = [];
    let us1 = [];
    let us2 = [];
    const eu = getEuSeedCatalog();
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
    bist.concat(us1, us2, eu).forEach((it) => {
      if (!mergedMap.has(it.id)) mergedMap.set(it.id, it);
    });
    const merged = Array.from(mergedMap.values());
    const meta = {
      version: CATALOG_VERSION,
      updatedAt: Date.now(),
      bistCount: bist.length,
      usCount: us1.length + us2.length,
      euCount: eu.length,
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
  // 6. Arka Plan Fiyat Meta Kaydı (panel yok, sessizce saklanır)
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

  // ---------------------------------------------------------------------------
  // 7. Programatik Seçim (setSymSelection): Pazar/Para Birimi + Input Değerini Doldurur
  // ---------------------------------------------------------------------------
  function setSymSelection(els, item) {
    const { symIn, mktSel, curSel } = els;
    if (!symIn || !item || !item.sym) return;
    const sym = String(item.sym).trim().toUpperCase();
    const sufInfo = inferMarketFromSuffix(sym);
    const mkt =
      item.mkt === "BIST" || item.mkt === "ABD" || item.mkt === "Avrupa"
        ? item.mkt
        : sufInfo
          ? sufInfo.mkt
          : "";
    const cur =
      item.cur === "TRY" || item.cur === "USD" || item.cur === "EUR"
        ? item.cur
        : sufInfo
          ? sufInfo.cur
          : mkt === "ABD"
            ? "USD"
            : mkt === "Avrupa"
              ? "EUR"
              : mkt === "BIST"
                ? "TRY"
                : "";

    // Önce pazarı değiştir (clearLower #sym'yi siler), SONRA #sym ve #cur değerlerini ata!
    if (mktSel && mkt && mktSel.value !== mkt) {
      mktSel.value = mkt;
      mktSel.dispatchEvent(new Event("change", { bubbles: true }));
    }
    symIn.value = sym;
    symIn.dataset.selectedSym = sym;
    if (item.name) symIn.dataset.selectedName = item.name;
    if (curSel && cur && curSel.value !== cur) {
      curSel.value = cur;
      curSel.dispatchEvent(new Event("change", { bubbles: true }));
    }
    symIn.dispatchEvent(new Event("input", { bubbles: true }));
    symIn.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // ---------------------------------------------------------------------------
  // 8. UI: Otomatik Tamamlama (#sym) & Ayarlar Katalog Kartı (Veri Kalitesi Paneli YOK)
  // ---------------------------------------------------------------------------
  function attachAutocomplete() {
    const symIn = document.getElementById("sym");
    const mktSel = document.getElementById("mkt2");
    const curSel = document.getElementById("cur");
    if (!symIn || symIn.dataset.pfAcAttached) return;
    symIn.dataset.pfAcAttached = "1";

    symIn.removeAttribute("list");
    symIn.setAttribute("autocomplete", "off");

    const wrap = symIn.parentElement;
    if (wrap) {
      wrap.style.position = "relative";
      wrap.style.overflow = "visible";
    }
    const card = symIn.closest(".card");
    if (card) card.style.overflow = "visible";

    const listEl = document.createElement("div");
    listEl.id = "pfSymAc";
    listEl.className = "pf-ac-list";
    listEl.setAttribute("role", "listbox");
    listEl.hidden = true;
    wrap.appendChild(listEl);

    let suppressNextInput = false;
    const hide = () => { listEl.hidden = true; };

    const positionDropdown = () => {
      if (!card || !wrap) return;
      const cRect = card.getBoundingClientRect();
      const wRect = wrap.getBoundingClientRect();
      if (cRect.width > 0 && wRect.width > 0) {
        const leftShift = Math.max(0, wRect.left - cRect.left - 12);
        listEl.style.left = (-leftShift) + "px";
        listEl.style.width = Math.max(wRect.width, cRect.width - 24) + "px";
      }
    };

    const pick = (sym, mkt, cur, name) => {
      suppressNextInput = true;
      setSymSelection({ symIn, mktSel, curSel }, { sym, mkt, cur, name });
      hide();
      setTimeout(() => { suppressNextInput = false; }, 50);
    };

    const renderList = () => {
      if (suppressNextInput) return;
      const val = symIn.value.trim();
      if (!val) { hide(); return; }
      const mkt = mktSel ? mktSel.value : "ALL";
      const sufInfo = inferMarketFromSuffix(val);
      const filter = sufInfo
        ? "Avrupa"
        : mkt === "BIST" || mkt === "ABD" || mkt === "Avrupa"
          ? mkt
          : "ALL";
      const activeList = memCatalog.length ? memCatalog : getEuSeedCatalog();
      const hits = searchCatalog(val, activeList, filter, 8);
      const upper = val.toUpperCase();
      let html = "";
      if (hits.length) {
        html += hits
          .map(
            (h) =>
              `<button type="button" class="pf-ac-item" data-sym="${h.sym}" data-mkt="${h.mkt}" data-cur="${h.cur}" data-name="${h.name.replace(/"/g, "&quot;")}">` +
              `<span class="pf-ac-sym">${h.sym}</span>` +
              `<span class="pf-ac-tag">${h.mkt}</span>` +
              `<span class="pf-ac-name">${h.name.replace(/</g, "&lt;")}</span></button>`
          )
          .join("");
      } else if (filter === "Avrupa") {
        html += `<div class="pf-ac-empty">Katalogda eşleşme yok; Avrupa için borsa uzantısıyla manuel girebilirsiniz (ör. SAP.DE, ASML.AS, MC.PA).</div>`;
      } else if (!memCatalog.length) {
        html += `<div class="pf-ac-empty">Katalog henüz indirilmedi (Ayarlar → Hisse Listesini Güncelle).</div>`;
      }
      if (!hits.some((h) => h.sym === upper)) {
        const manualMkt = sufInfo ? sufInfo.mkt : "";
        const manualCur = sufInfo ? sufInfo.cur : "";
        html +=
          `<button type="button" class="pf-ac-item pf-ac-manual" data-sym="${upper}" data-mkt="${manualMkt}" data-cur="${manualCur}" data-name="">` +
          `+ <b>${upper.replace(/</g, "&lt;")}</b> — Katalogda yok, yine de ekle</button>`;
      }
      listEl.innerHTML = html;
      positionDropdown();
      listEl.hidden = false;
    };

    symIn.addEventListener("input", renderList);
    symIn.addEventListener("focus", () => {
      renderList();
      try { symIn.scrollIntoView({ block: "nearest", behavior: "smooth" }); } catch (e) {}
    });
    if (typeof global.addEventListener === "function") {
      global.addEventListener("resize", () => {
        if (!listEl.hidden) positionDropdown();
      });
    }

    const onSelect = (e) => {
      const btn = e.target.closest(".pf-ac-item");
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      pick(btn.dataset.sym, btn.dataset.mkt, btn.dataset.cur, btn.dataset.name);
    };
    listEl.addEventListener("pointerdown", onSelect);
    listEl.addEventListener("click", onSelect);

    document.addEventListener("pointerdown", (e) => {
      if (!wrap.contains(e.target)) hide();
    });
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
      '<h3>Hisse Kataloğu (BIST + ABD + Avrupa)</h3>',
      '<div class="card">',
      '  <div id="pfCatStatus" class="mut sm">Katalog kontrol ediliyor…</div>',
      '  <div class="btns" style="margin-top:8px"><button type="button" class="s" id="pfCatRefreshBtn">🔄 Hisse Listesini Güncelle</button></div>',
      '</div>'
    ].join("\n");
    target.parentElement.insertBefore(frag, target);

    const updateStatusText = () => {
      const st = document.getElementById("pfCatStatus");
      if (!st) return;
      if (!memMeta || !memCatalog.length) {
        st.textContent = `Avrupa seed (${getEuSeedCatalog().length}) hazır; tam BIST+ABD listesi için 'Hisse Listesini Güncelle' butonuna dokunun.`;
      } else {
        const dt = new Date(memMeta.updatedAt).toLocaleString("tr-TR");
        st.textContent = `Kayıtlı: ${memMeta.total} sembol (BIST: ${memMeta.bistCount || 0}, ABD: ${memMeta.usCount || 0}, Avrupa: ${memMeta.euCount || getEuSeedCatalog().length}) · Son güncelleme: ${dt}`;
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

    updateStatusText();
  }

  async function bootCatalog() {
    memCatalog = getEuSeedCatalog();
    attachAutocomplete();
    injectSettingsPanels();
    try {
      await loadCatalogFromDb();
    } catch (e) {}
    const st = document.getElementById("pfCatStatus");
    if (st && memMeta && memCatalog.length) {
      st.textContent = `Kayıtlı: ${memMeta.total} sembol (BIST: ${memMeta.bistCount || 0}, ABD: ${memMeta.usCount || 0}, Avrupa: ${memMeta.euCount || getEuSeedCatalog().length}) · Son güncelleme: ${new Date(memMeta.updatedAt).toLocaleString("tr-TR")}`;
    }
    if ((!memMeta || memMeta.version !== CATALOG_VERSION) && typeof navigator !== "undefined" && navigator.onLine) {
      updateCatalog(false).then(() => {
        const s2 = document.getElementById("pfCatStatus");
        if (s2 && memMeta && memCatalog.length) {
          s2.textContent = `Kayıtlı: ${memMeta.total} sembol (BIST: ${memMeta.bistCount || 0}, ABD: ${memMeta.usCount || 0}, Avrupa: ${memMeta.euCount || getEuSeedCatalog().length}) · Son güncelleme: ${new Date(memMeta.updatedAt).toLocaleString("tr-TR")}`;
        }
      }).catch(() => {});
    }
  }

  global.PortfoyCatalog = {
    trNorm,
    inferMarketFromSuffix,
    getEuSeedCatalog,
    parseBistJson,
    parseNasdaqTxt,
    searchCatalog,
    updateCatalog,
    loadCatalogFromDb,
    setSymSelection,
    recordPriceMeta,
    getPriceMeta,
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
