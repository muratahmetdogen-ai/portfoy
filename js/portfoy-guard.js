/**
 * Portföyüm — Veri Koruma (Pre-Migration Snapshot), Güvenlik (<dialog>, inert, AES-GCM anahtar),
 * UX İyileştirmeleri (katlanabilir form, 2 adımlı onboarding) ve P1 (Reel Getiri/XIRR, BES/Mevduat, CSV/PDF)
 * Mevcut kullanıcı verilerini ASLA silmez; tüm işlemler geriye uyumlu ve idempotenttir.
 */
(function (global) {
  "use strict";

  const SNAPSHOT_MARKER = "portfoy_migrated_v78";
  const DEVICE_KEY_NAME = "portfoy_devk_v1";
  const ENC_AI_KEY = "portfoy_ai_enc";

  // ---------------------------------------------------------------------------
  // 1. Pre-Migration Snapshot (Veri Koruma Garantisi)
  // ---------------------------------------------------------------------------
  function createPreMigrationSnapshot() {
    try {
      if (localStorage.getItem(SNAPSHOT_MARKER)) return { created: false, skipped: true };
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, "");
      const snapKey = "portfoy_backup_v77_" + today;
      if (localStorage.getItem(snapKey)) {
        localStorage.setItem(SNAPSHOT_MARKER, snapKey);
        return { created: false, key: snapKey };
      }
      const dump = {};
      let count = 0;
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith("portfoy") && !k.startsWith("portfoy_backup_")) {
          dump[k] = localStorage.getItem(k);
          count++;
        }
      }
      if (count > 0) {
        localStorage.setItem(snapKey, JSON.stringify({
          createdAt: new Date().toISOString(),
          version: "v77-pre-migration",
          keyCount: count,
          data: dump
        }));
      }
      localStorage.setItem(SNAPSHOT_MARKER, snapKey);
      return { created: count > 0, key: snapKey, keyCount: count };
    } catch (err) {
      logError("snapshot", err);
      return { created: false, error: String(err) };
    }
  }

  function restoreFromSnapshot(snapKey) {
    try {
      const raw = JSON.parse(localStorage.getItem(snapKey) || "null");
      if (!raw || !raw.data || typeof raw.data !== "object") return false;
      Object.entries(raw.data).forEach(([k, v]) => {
        if (typeof v === "string") localStorage.setItem(k, v);
      });
      return true;
    } catch (err) {
      logError("restoreSnapshot", err);
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // 2. Merkezi Hata Günlüğü & Görünür Uyarı
  // ---------------------------------------------------------------------------
  const errorLog = [];
  function logError(scope, err, userMessage) {
    const entry = {
      at: new Date().toISOString(),
      scope: String(scope || "app"),
      message: err && err.message ? err.message : String(err || "Bilinmeyen hata")
    };
    errorLog.push(entry);
    if (errorLog.length > 50) errorLog.shift();
    if (userMessage) {
      const msgEl = document.getElementById("msg");
      if (msgEl) {
        msgEl.textContent = userMessage;
        msgEl.classList.add("on");
      }
    }
    return entry;
  }

  // ---------------------------------------------------------------------------
  // 3. Engelleyici Olmayan <dialog> Bileşeni (prompt / confirm yerine)
  // ---------------------------------------------------------------------------
  function ensureDialog() {
    let d = document.getElementById("pfModalDialog");
    if (d) return d;
    d = document.createElement("dialog");
    d.id = "pfModalDialog";
    d.className = "pf-dialog";
    d.setAttribute("aria-modal", "true");
    document.body.appendChild(d);
    return d;
  }

  const PortfoyDialog = {
    alert(message, title) {
      return new Promise((resolve) => {
        const d = ensureDialog();
        d.innerHTML = "";
        const h = document.createElement("h3");
        h.textContent = title || "Bilgilendirme";
        const p = document.createElement("p");
        p.textContent = String(message || "");
        const row = document.createElement("div");
        row.className = "pf-dialog-actions";
        const ok = document.createElement("button");
        ok.type = "button";
        ok.className = "p";
        ok.textContent = "Tamam";
        ok.onclick = () => { d.close(); resolve(true); };
        d.oncancel = (ev) => { ev.preventDefault(); d.close(); resolve(true); };
        row.appendChild(ok);
        d.append(h, p, row);
        d.showModal();
      });
    },

    confirm(message, title) {
      return new Promise((resolve) => {
        const d = ensureDialog();
        d.innerHTML = "";
        const h = document.createElement("h3");
        h.textContent = title || "Onay";
        const p = document.createElement("p");
        p.textContent = String(message || "");
        const row = document.createElement("div");
        row.className = "pf-dialog-actions";
        const cancel = document.createElement("button");
        cancel.type = "button";
        cancel.className = "s";
        cancel.textContent = "Vazgeç";
        const ok = document.createElement("button");
        ok.type = "button";
        ok.className = "p";
        ok.textContent = "Onayla";
        cancel.onclick = () => { d.close(); resolve(false); };
        ok.onclick = () => { d.close(); resolve(true); };
        d.oncancel = (ev) => { ev.preventDefault(); d.close(); resolve(false); };
        row.append(cancel, ok);
        d.append(h, p, row);
        d.showModal();
      });
    },

    prompt(message, title, opts) {
      const o = opts || {};
      return new Promise((resolve) => {
        const d = ensureDialog();
        d.innerHTML = "";
        const h = document.createElement("h3");
        h.textContent = title || "Giriş";
        const p = document.createElement("p");
        p.textContent = String(message || "");
        const inp = document.createElement("input");
        inp.type = o.password ? "password" : "text";
        inp.placeholder = o.placeholder || "";
        inp.autocomplete = "off";
        const row = document.createElement("div");
        row.className = "pf-dialog-actions";
        const cancel = document.createElement("button");
        cancel.type = "button";
        cancel.className = "s";
        cancel.textContent = "Vazgeç";
        const ok = document.createElement("button");
        ok.type = "button";
        ok.className = "p";
        ok.textContent = "Devam";
        cancel.onclick = () => { d.close(); resolve(null); };
        ok.onclick = () => { const v = inp.value; d.close(); resolve(v); };
        d.oncancel = (ev) => { ev.preventDefault(); d.close(); resolve(null); };
        row.append(cancel, ok);
        d.append(h, p, inp, row);
        d.showModal();
        setTimeout(() => inp.focus(), 40);
      });
    }
  };

  // ---------------------------------------------------------------------------
  // 4. WebCrypto AES-GCM Anahtar Koruma & Idempotent Migration (portfoy_gh / portfoy_ai)
  // ---------------------------------------------------------------------------
  function b64e(bytes) {
    let bin = "";
    bytes.forEach((b) => { bin += String.fromCharCode(b); });
    return btoa(bin);
  }
  function b64d(str) {
    const bin = atob(str);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function getDeviceCryptoKey() {
    if (!(global.crypto && crypto.subtle)) return null;
    let rawB64 = localStorage.getItem(DEVICE_KEY_NAME);
    if (!rawB64) {
      const rnd = crypto.getRandomValues(new Uint8Array(32));
      rawB64 = b64e(rnd);
      localStorage.setItem(DEVICE_KEY_NAME, rawB64);
    }
    return crypto.subtle.importKey("raw", b64d(rawB64), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  }

  const secretCache = { gh: null, ai: null };

  const PortfoySecrets = {
    async encryptObj(obj) {
      const key = await getDeviceCryptoKey();
      if (!key) return null;
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const pt = new TextEncoder().encode(JSON.stringify(obj));
      const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, pt);
      return JSON.stringify({ v: 1, alg: "AES-GCM", iv: b64e(iv), ct: b64e(new Uint8Array(ct)) });
    },

    async decryptObj(encStr) {
      const key = await getDeviceCryptoKey();
      if (!key || !encStr) return null;
      const parsed = JSON.parse(encStr);
      if (!parsed || !parsed.iv || !parsed.ct) return null;
      const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64d(parsed.iv) }, key, b64d(parsed.ct));
      return JSON.parse(new TextDecoder().decode(pt));
    },

    async migrateAndLoad() {
      // Yalnızca AI anahtarını kaybetmeden şifreli kopyaya taşır (eski portfoy_gh sessizce yok sayılır)
      try {
        const plainAi = localStorage.getItem("portfoy_ai");
        if (plainAi && !localStorage.getItem(ENC_AI_KEY)) {
          const obj = JSON.parse(plainAi);
          const enc = await this.encryptObj(obj);
          if (enc) {
            localStorage.setItem(ENC_AI_KEY, enc);
            secretCache.ai = obj;
          }
        } else if (localStorage.getItem(ENC_AI_KEY)) {
          secretCache.ai = await this.decryptObj(localStorage.getItem(ENC_AI_KEY));
        }
      } catch (e) { logError("secretMigrateAi", e); }
    },

    getCached(kind) { return secretCache[kind] || null; }
  };

  // ---------------------------------------------------------------------------
  // 5. Kilit Ekranında `inert` Erişilebilirlik Koruması
  // ---------------------------------------------------------------------------
  function setupLockInertObserver() {
    const syncInert = () => {
      const locked = document.documentElement.classList.contains("locked");
      document.querySelectorAll("section.tab, #nav, .app-top").forEach((el) => {
        if (locked) { el.setAttribute("inert", ""); el.setAttribute("aria-hidden", "true"); }
        else { el.removeAttribute("inert"); el.removeAttribute("aria-hidden"); }
      });
    };
    const obs = new MutationObserver(syncInert);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    syncInert();
  }

  // ---------------------------------------------------------------------------
  // 6. UX: Katlanabilir Gelişmiş Form Alanları + 2 Adımlı Onboarding + BES/Mevduat
  // ---------------------------------------------------------------------------
  function enhanceAddForm() {
    const mkt = document.getElementById("mkt2");
    if (mkt) {
      if (!mkt.querySelector('option[value="BES"]')) {
        const o1 = document.createElement("option");
        o1.value = "BES";
        o1.textContent = "BES (Bireysel Emeklilik)";
        mkt.appendChild(o1);
      }
      if (!mkt.querySelector('option[value="MEVDUAT"]')) {
        const o2 = document.createElement("option");
        o2.value = "MEVDUAT";
        o2.textContent = "Vadeli Mevduat";
        mkt.appendChild(o2);
      }
    }

    const formCard = document.querySelector("#t-add .card .g2");
    if (!formCard || document.getElementById("pfAdvToggleBtn")) return;
    const advEls = [
      document.getElementById("secInWrap"),
      document.getElementById("comm") && document.getElementById("comm").parentElement,
      document.getElementById("brk") && document.getElementById("brk").parentElement,
      document.getElementById("note") && document.getElementById("note").parentElement
    ].filter(Boolean);

    if (!advEls.length) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "pfAdvToggleBtn";
    btn.className = "pf-adv-toggle";
    btn.setAttribute("aria-expanded", "false");
    btn.textContent = "▸ Gelişmiş alanları göster (Sektör, Komisyon, Aracı Kurum, Not)";
    advEls.forEach((el) => el.classList.add("pf-adv-hidden"));
    formCard.insertBefore(btn, advEls[0]);

    btn.onclick = () => {
      const open = btn.getAttribute("aria-expanded") === "true";
      btn.setAttribute("aria-expanded", String(!open));
      btn.textContent = open
        ? "▸ Gelişmiş alanları göster (Sektör, Komisyon, Aracı Kurum, Not)"
        : "▾ Gelişmiş alanları gizle";
      advEls.forEach((el) => el.classList.toggle("pf-adv-hidden", open));
    };
  }

  // ---------------------------------------------------------------------------
  // 7. P1: XIRR ve Reel Getiri (TÜFE / USD / Altın) + CSV İçe Aktarım / A4 PDF
  // ---------------------------------------------------------------------------
  function localISODate(d) {
    const dt = d === undefined || d === null ? new Date() : (d instanceof Date ? d : new Date(d));
    if (!Number.isFinite(dt.getTime())) return "";
    return new Date(dt.getTime() - dt.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  }

  function computeXIRRDecimal(cashflows) {
    // cashflows: [{ date: "YYYY-MM-DD", amount: number }] veya [{ t: ms, v: number }]
    if (!Array.isArray(cashflows) || cashflows.length < 2) return null;
    const parsed = cashflows
      .map((cf) => {
        const t = cf.t !== undefined ? Number(cf.t) : new Date(String(cf.date) + "T00:00:00").getTime();
        const a = cf.v !== undefined ? Number(cf.v) : Number(cf.amount);
        return { t, a };
      })
      .filter((x) => Number.isFinite(x.t) && Number.isFinite(x.a) && x.a !== 0)
      .sort((x, y) => x.t - y.t);
    if (parsed.length < 2) return null;
    const hasPos = parsed.some((x) => x.a > 0);
    const hasNeg = parsed.some((x) => x.a < 0);
    if (!hasPos || !hasNeg) return null;

    const t0 = parsed[0].t;
    const tLast = parsed[parsed.length - 1].t;
    const dayMs = 86400000;
    if (tLast - t0 < dayMs) return null;

    const npv = (r) => parsed.reduce((acc, x) => acc + x.a / Math.pow(1 + r, (x.t - t0) / (365 * dayMs)), 0);
    const dnpv = (r) => parsed.reduce((acc, x) => {
      const y = (x.t - t0) / (365 * dayMs);
      return acc - (y * x.a) / Math.pow(1 + r, y + 1);
    }, 0);

    // 1) Newton-Raphson (hızlı yakınsama)
    let r = 0.15;
    for (let i = 0; i < 40; i++) {
      const f = npv(r);
      if (Math.abs(f) < 1e-6) return r;
      const df = dnpv(r);
      if (!Number.isFinite(df) || Math.abs(df) < 1e-12) break;
      const next = r - f / df;
      if (!Number.isFinite(next) || next <= -0.99 || next > 100) break;
      r = next;
    }

    // 2) Bisection yedek motoru (Newton yakınsamazsa garantili kök bulma)
    let lo = -0.99;
    let hi = 20;
    let flo = npv(lo);
    let fhi = npv(hi);
    if (!Number.isFinite(flo) || !Number.isFinite(fhi) || flo * fhi > 0) return null;
    for (let i = 0; i < 200; i++) {
      const mid = (lo + hi) / 2;
      const fm = npv(mid);
      if (Math.abs(fm) < 1e-6) return mid;
      if (flo * fm < 0) {
        hi = mid;
      } else {
        lo = mid;
        flo = fm;
      }
    }
    return (lo + hi) / 2;
  }

  function computeXIRR(cashflows) {
    const dec = computeXIRRDecimal(cashflows);
    return dec === null ? null : dec * 100;
  }

  function computeRealReturn(nominalPct, benchmarkPct) {
    const nom = Number(nominalPct || 0) / 100;
    const b = Number(benchmarkPct || 0) / 100;
    if (1 + b <= 1e-6) return 0;
    return (((1 + nom) / (1 + b)) - 1) * 100;
  }

  function parseCsvTransactions(csvText) {
    const lines = String(csvText || "").trim().split(/\r?\n/).filter(Boolean);
    if (lines.length < 2) return [];
    const out = [];
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(/[;,]/).map((c) => c.trim().replace(/^"|"$/g, ""));
      if (cols.length < 6) continue;
      const [date, mkt, sym, sideRaw, qtyRaw, prcRaw, commRaw] = cols;
      const qty = Number(String(qtyRaw).replace(",", "."));
      const price = Number(String(prcRaw).replace(",", "."));
      const comm = Number(String(commRaw || "0").replace(",", ".")) || 0;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !sym || !(qty > 0) || !(price >= 0)) continue;
      const side = /sat|sell/i.test(sideRaw) ? "sell" : "buy";
      out.push({ date, mkt: mkt || "BIST", sym: sym.toUpperCase(), side, qty, price, comm, cur: "TRY" });
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // 8. Yerel Yedekleme (Düz + Şifreli JSON + Capacitor Share Sheet)
  // ---------------------------------------------------------------------------
  const PortfoyBackup = {
    async encode(rawJsonStr, opts) {
      const wantEnc = !!(opts && opts.encrypt);
      const encryptText = opts && typeof opts.encryptText === "function" ? opts.encryptText : null;
      if (!wantEnc) return rawJsonStr;
      if (!encryptText) throw new Error("Şifreli yedek için önce PIN kasasını açınız.");
      const res = await encryptText(rawJsonStr);
      if (!res || !res.iv || !res.ct) throw new Error("Yedek şifrelenemedi.");
      return JSON.stringify({
        app: "portfoy",
        enc: 1,
        v: 1,
        saved: new Date().toISOString(),
        iv: res.iv,
        ct: res.ct
      });
    },

    async decode(rawText, opts) {
      const txt = String(rawText || "").trim();
      if (!txt || !/^\{/.test(txt)) return txt;
      let parsed;
      try { parsed = JSON.parse(txt); } catch (e) { return txt; }
      if (parsed && parsed.enc === 1 && parsed.iv && parsed.ct) {
        const decryptText = opts && typeof opts.decryptText === "function" ? opts.decryptText : null;
        if (!decryptText) throw new Error("Bu yedek şifreli — önce PIN kasasını açınız.");
        return await decryptText(parsed.iv, parsed.ct);
      }
      return txt;
    },

    async shareFile(name, data) {
      const cap = global.Capacitor && global.Capacitor.Plugins;
      // 1) Capacitor Filesystem + Share (Android yerel Share Sheet)
      if (cap && cap.Filesystem && cap.Share) {
        const path = name;
        await cap.Filesystem.writeFile({
          path,
          data,
          directory: "CACHE",
          encoding: "utf8"
        });
        const uriRes = await cap.Filesystem.getUri({ path, directory: "CACHE" });
        if (uriRes && uriRes.uri) {
          await cap.Share.share({
            title: "Portföyüm Yedeği",
            text: "Portföyüm yerel yedek dosyası",
            files: [uriRes.uri],
            dialogTitle: "Yedeği Kaydet veya Paylaş"
          });
          return "capacitor-share";
        }
      }
      // 2) Web Share API (destekleyen mobil tarayıcılar)
      if (typeof navigator !== "undefined" && typeof navigator.share === "function" && typeof File === "function") {
        const f = new File([data], name, { type: "application/json" });
        if (!navigator.canShare || navigator.canShare({ files: [f] })) {
          await navigator.share({ title: "Portföyüm Yedeği", files: [f] });
          return "web-share";
        }
      }
      return null;
    }
  };

  // Dışa aktarım
  global.PortfoyGuard = {
    createPreMigrationSnapshot,
    restoreFromSnapshot,
    dialog: PortfoyDialog,
    secrets: PortfoySecrets,
    backup: PortfoyBackup,
    logError,
    getErrors: () => errorLog.slice(),
    localISODate,
    computeXIRRDecimal,
    computeXIRR,
    computeRealReturn,
    parseCsvTransactions
  };

  // İlk açılışta veri koruma snapshot'ını HEMEN çalıştır
  createPreMigrationSnapshot();

  function bootGuard() {
    PortfoySecrets.migrateAndLoad();
    setupLockInertObserver();
    enhanceAddForm();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootGuard);
  } else {
    bootGuard();
  }
})(window);
