/* Portföyüm P1 Karar Destek Motoru (v89)
 * - Otomatik Reel Getiri (TÜFE / USD / Altın, önbellekli)
 * - Tarihsel VaR (%95 / %99) ve CVaR (Expected Shortfall)
 * - Bileşen Risk Katkısı (Marginal Risk Contribution)
 * - HHI Çeşitlendirme Skoru
 * - Hedef Dağılım & Rebalancing (Yeni nakitle satışsız + Satış gerektiren ayrı)
 * - Temettü Nakit Akışı Projeksiyonu
 * - Makro Şok Simülatörü
 * Mevcut localStorage / IndexedDB / PIN anahtarlarına dokunmaz.
 */
(function (global) {
  "use strict";

  const MACRO_CACHE_KEY = "portfoy_macro_cache";
  const TARGET_ALLOC_KEY = "portfoy_target_alloc";
  const MACRO_TTL_MS = 12 * 60 * 60 * 1000; // 12 saat

  const CATEGORIES = [
    "Hisse TR",
    "Hisse ABD/Avrupa",
    "Altın",
    "Döviz",
    "Kripto",
    "Fon",
    "Nakit"
  ];

  const DEFAULT_TARGETS = {
    "Hisse TR": 40,
    "Hisse ABD/Avrupa": 25,
    "Altın": 15,
    "Döviz": 5,
    "Kripto": 5,
    "Fon": 5,
    "Nakit": 5
  };

  function safeLSGet(key) {
    try {
      const raw = global.localStorage && global.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function safeLSSet(key, val) {
    try {
      if (global.localStorage) global.localStorage.setItem(key, JSON.stringify(val));
    } catch (e) {}
  }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtPct(v, digits) {
    if (!Number.isFinite(v)) return "Yetersiz veri";
    const d = digits == null ? 2 : digits;
    return (v >= 0 ? "+" : "") + v.toFixed(d).replace(".", ",") + "%";
  }

  function fmtTL(v) {
    if (!Number.isFinite(v)) return "—";
    return Math.round(v).toLocaleString("tr-TR") + " ₺";
  }

  // ---------- 1. Otomatik Reel Getiri Motoru ----------
  function realReturnFormula(nominalPct, benchmarkPct) {
    const n = Number(nominalPct);
    const b = Number(benchmarkPct);
    if (!Number.isFinite(n) || !Number.isFinite(b) || 1 + b / 100 <= 1e-9) return null;
    return ((1 + n / 100) / (1 + b / 100) - 1) * 100;
  }

  function computeRealReturns(nominalPct, macro) {
    if (!Number.isFinite(Number(nominalPct)) || !macro) {
      return { insufficient: true, cpiReal: null, usdReal: null, goldReal: null, delayed: false };
    }
    const nom = Number(nominalPct);
    const cpiReal = Number.isFinite(Number(macro.cpiPct)) ? realReturnFormula(nom, macro.cpiPct) : null;
    const usdReal = Number.isFinite(Number(macro.usdPct)) ? realReturnFormula(nom, macro.usdPct) : null;
    const goldReal = Number.isFinite(Number(macro.goldPct)) ? realReturnFormula(nom, macro.goldPct) : null;
    return {
      insufficient: cpiReal === null && usdReal === null && goldReal === null,
      nominalPct: nom,
      cpiReal,
      usdReal,
      goldReal,
      cpiPct: Number.isFinite(Number(macro.cpiPct)) ? Number(macro.cpiPct) : null,
      usdPct: Number.isFinite(Number(macro.usdPct)) ? Number(macro.usdPct) : null,
      goldPct: Number.isFinite(Number(macro.goldPct)) ? Number(macro.goldPct) : null,
      delayed: !!macro.delayed,
      updatedAt: macro.updatedAt || null,
      sources: macro.sources || {}
    };
  }

  function parseTcmbTufeHtml(htmlText) {
    if (!htmlText || typeof htmlText !== "string") return null;
    // TCMB TÜFE tablosu satırları: <td>MM-YYYY</td><td>Yıllık %</td><td>Aylık %</td>
    const m = htmlText.match(/<tr[^>]*>\s*<td[^>]*>\s*(\d{2}-\d{4})\s*<\/td>\s*<td[^>]*>\s*([0-9]+[.,][0-9]+)\s*<\/td>/i);
    if (!m) return null;
    const val = Number(m[2].replace(",", "."));
    return Number.isFinite(val) && val > -50 && val < 500 ? { date: m[1], cpiPct: val } : null;
  }

  function parseWorldBankCpiJson(data) {
    if (!Array.isArray(data) || !Array.isArray(data[1])) return null;
    for (const row of data[1]) {
      if (row && row.value != null && Number.isFinite(Number(row.value))) {
        return { date: String(row.date || ""), cpiPct: Number(row.value) };
      }
    }
    return null;
  }

  function parseYahooChartSeries(json) {
    const res = json && json.chart && json.chart.result && json.chart.result[0];
    const closes = res && res.indicators && res.indicators.quote && res.indicators.quote[0] && res.indicators.quote[0].close;
    if (!Array.isArray(closes)) return null;
    const valid = closes.filter(v => Number.isFinite(Number(v)) && Number(v) > 0).map(Number);
    if (valid.length < 2) return null;
    const first = valid[0];
    const last = valid[valid.length - 1];
    return { first, last, changePct: (last / first - 1) * 100 };
  }

  async function fetchTextSmart(url, timeoutMs) {
    const capHttp =
      global.Capacitor &&
      global.Capacitor.Plugins &&
      global.Capacitor.Plugins.CapacitorHttp;
    if (capHttp && typeof capHttp.get === "function") {
      const r = await capHttp.get({ url, connectTimeout: timeoutMs || 8000, readTimeout: timeoutMs || 8000 });
      if (r && r.status >= 200 && r.status < 300) {
        return typeof r.data === "string" ? r.data : JSON.stringify(r.data);
      }
      throw new Error("CapHttp " + (r && r.status));
    }
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs || 8000) : null;
    try {
      const res = await fetch(url, ctrl ? { signal: ctrl.signal } : undefined);
      if (!res.ok) throw new Error("HTTP " + res.status);
      return await res.text();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function fetchTextWithProxyFallback(url) {
    try {
      return await fetchTextSmart(url, 8000);
    } catch (e) {
      const proxied = "https://api.allorigins.win/raw?url=" + encodeURIComponent(url);
      return await fetchTextSmart(proxied, 9000);
    }
  }

  async function fetchMacroBenchmarks(force) {
    const cached = safeLSGet(MACRO_CACHE_KEY);
    const now = Date.now();
    if (!force && cached && cached.updatedAt && now - cached.updatedAt < MACRO_TTL_MS) {
      return { ...cached, delayed: false };
    }

    const sources = {};
    let cpiPct = null;
    let usdSeries = null;
    let goldSeries = null;

    // 1) TÜFE: TCMB HTML birincil -> World Bank yedek
    try {
      const tcmbUrl = "https://www.tcmb.gov.tr/wps/wcm/connect/TR/TCMB+TR/Main+Menu/Istatistikler/Enflasyon+Verileri/Tuketici+Fiyatlari";
      const html = await fetchTextWithProxyFallback(tcmbUrl);
      const parsed = parseTcmbTufeHtml(html);
      if (parsed) {
        cpiPct = parsed.cpiPct;
        sources.cpi = "TCMB (" + parsed.date + ")";
      }
    } catch (e) {}

    if (cpiPct === null) {
      try {
        const wbUrl = "https://api.worldbank.org/v2/country/TUR/indicator/FP.CPI.TOTL.ZG?format=json&per_page=5";
        const txt = await fetchTextSmart(wbUrl, 8000);
        const parsed = parseWorldBankCpiJson(JSON.parse(txt));
        if (parsed) {
          cpiPct = parsed.cpiPct;
          sources.cpi = "World Bank (" + parsed.date + ")";
        }
      } catch (e) {}
    }

    // 2) USD/TRY (1Y)
    try {
      const usdUrl = "https://query1.finance.yahoo.com/v8/finance/chart/USDTRY=X?range=1y&interval=1mo";
      const txt = await fetchTextWithProxyFallback(usdUrl);
      usdSeries = parseYahooChartSeries(JSON.parse(txt));
      if (usdSeries) sources.usd = "Yahoo USDTRY=X";
    } catch (e) {}

    // 3) Altın (GC=F / 31.1035 * USDTRY)
    try {
      const gcUrl = "https://query1.finance.yahoo.com/v8/finance/chart/GC=F?range=1y&interval=1mo";
      const txt = await fetchTextWithProxyFallback(gcUrl);
      goldSeries = parseYahooChartSeries(JSON.parse(txt));
      if (goldSeries && usdSeries) {
        const gramFirst = (goldSeries.first / 31.1035) * usdSeries.first;
        const gramLast = (goldSeries.last / 31.1035) * usdSeries.last;
        goldSeries.gramChangePct = (gramLast / gramFirst - 1) * 100;
        sources.gold = "Yahoo GC=F × USDTRY";
      }
    } catch (e) {}

    const usdPct = usdSeries ? usdSeries.changePct : null;
    const goldPct = goldSeries && Number.isFinite(goldSeries.gramChangePct) ? goldSeries.gramChangePct : null;

    const hasAnyFresh = cpiPct !== null || usdPct !== null || goldPct !== null;
    if (hasAnyFresh) {
      const merged = {
        cpiPct: cpiPct !== null ? cpiPct : (cached ? cached.cpiPct : null),
        usdPct: usdPct !== null ? usdPct : (cached ? cached.usdPct : null),
        goldPct: goldPct !== null ? goldPct : (cached ? cached.goldPct : null),
        sources: { ...(cached && cached.sources ? cached.sources : {}), ...sources },
        updatedAt: now,
        delayed: cpiPct === null || usdPct === null || goldPct === null
      };
      safeLSSet(MACRO_CACHE_KEY, merged);
      return merged;
    }

    if (cached) {
      return { ...cached, delayed: true };
    }
    return null;
  }

  // ---------- 2. Tarihsel VaR (%95, %99) & CVaR ----------
  function computeHistoricalVaR(returns, minObs) {
    const need = minObs == null ? 20 : minObs;
    const clean = Array.isArray(returns)
      ? returns.map(Number).filter(Number.isFinite)
      : [];
    if (clean.length < need) {
      return { insufficient: true, n: clean.length, minRequired: need };
    }
    const sorted = clean.slice().sort((a, b) => a - b);
    const n = sorted.length;

    const calcAlpha = alpha => {
      const k = Math.max(1, Math.floor((1 - alpha) * n));
      const varLoss = Math.max(0, -sorted[k - 1]) * 100;
      let tailSum = 0;
      for (let i = 0; i < k; i++) tailSum += sorted[i];
      const cvarLoss = Math.max(0, -(tailSum / k)) * 100;
      return { varPct: varLoss, cvarPct: cvarLoss, tailCount: k };
    };

    const r95 = calcAlpha(0.95);
    const r99 = calcAlpha(0.99);
    return {
      insufficient: false,
      n,
      var95: r95.varPct,
      cvar95: r95.cvarPct,
      var99: r99.varPct,
      cvar99: r99.cvarPct
    };
  }

  // ---------- 3. Bileşen Risk Katkısı (Marginal Risk Contribution) ----------
  function computeRiskContributions(assets, minObs) {
    const need = minObs == null ? 20 : minObs;
    const valid = (Array.isArray(assets) ? assets : []).filter(
      a => a && a.sym && Number(a.weight) > 0 && Array.isArray(a.returns) && a.returns.length >= need
    );
    if (!valid.length) return { insufficient: true, items: [], portVolAnn: null };

    const wSum = valid.reduce((s, a) => s + Number(a.weight), 0);
    if (!(wSum > 0)) return { insufficient: true, items: [], portVolAnn: null };
    const w = valid.map(a => Number(a.weight) / wSum);

    const n = Math.min(...valid.map(a => a.returns.length));
    if (n < need) return { insufficient: true, items: [], portVolAnn: null };

    const series = valid.map(a => a.returns.slice(-n).map(Number));
    const means = series.map(arr => arr.reduce((s, x) => s + x, 0) / n);
    const m = valid.length;

    // Kovaryans matrisi (örneklem n-1)
    const cov = Array.from({ length: m }, () => new Array(m).fill(0));
    const denom = Math.max(1, n - 1);
    for (let i = 0; i < m; i++) {
      for (let j = i; j < m; j++) {
        let sum = 0;
        for (let t = 0; t < n; t++) {
          sum += (series[i][t] - means[i]) * (series[j][t] - means[j]);
        }
        const c = sum / denom;
        cov[i][j] = c;
        cov[j][i] = c;
      }
    }

    // Sigma * w
    const sw = new Array(m).fill(0);
    for (let i = 0; i < m; i++) {
      let s = 0;
      for (let j = 0; j < m; j++) s += cov[i][j] * w[j];
      sw[i] = s;
    }

    let portVar = 0;
    for (let i = 0; i < m; i++) portVar += w[i] * sw[i];
    if (!(portVar > 1e-18)) {
      return { insufficient: true, items: [], portVolAnn: 0 };
    }
    const portVolDaily = Math.sqrt(portVar);
    const items = valid.map((a, i) => ({
      sym: a.sym,
      weightPct: w[i] * 100,
      mrc: sw[i] / portVolDaily,
      contribPct: ((w[i] * sw[i]) / portVar) * 100
    }));
    items.sort((a, b) => b.contribPct - a.contribPct);

    return {
      insufficient: false,
      n,
      portVolAnn: portVolDaily * Math.sqrt(252) * 100,
      items
    };
  }

  // ---------- 4. HHI Çeşitlendirme Skoru ----------
  function computeHHI(values) {
    const pos = (Array.isArray(values) ? values : [])
      .map(Number)
      .filter(v => Number.isFinite(v) && v > 0);
    if (!pos.length) return { insufficient: true, hhi: null, effectiveN: null, label: "Yetersiz veri" };
    const total = pos.reduce((a, b) => a + b, 0);
    if (!(total > 0)) return { insufficient: true, hhi: null, effectiveN: null, label: "Yetersiz veri" };
    let hhi = 0;
    for (const v of pos) {
      const w = v / total;
      hhi += w * w;
    }
    const effectiveN = hhi > 0 ? 1 / hhi : 0;
    const label =
      hhi < 0.15
        ? "İyi çeşitlendirilmiş"
        : hhi <= 0.25
          ? "Orta konsantrasyon"
          : "Yüksek konsantrasyon";
    return { insufficient: false, hhi, effectiveN, count: pos.length, label };
  }

  // ---------- 5. Hedef Dağılım & Rebalancing ----------
  function categorizeAsset(row) {
    if (!row) return "Hisse TR";
    const m = String(row.m || row.mkt || "").trim();
    if (m === "BIST") return "Hisse TR";
    if (m === "ABD" || m === "Avrupa") return "Hisse ABD/Avrupa";
    if (m === "Altın") return "Altın";
    if (m === "Döviz") return "Döviz";
    if (m === "Kripto") return "Kripto";
    if (m === "Fon") return "Fon";
    if (m === "Nakit") return "Nakit";
    return "Hisse TR";
  }

  function loadTargetAlloc() {
    const saved = safeLSGet(TARGET_ALLOC_KEY);
    if (!saved || typeof saved !== "object") return { ...DEFAULT_TARGETS };
    const out = {};
    for (const c of CATEGORIES) out[c] = Number.isFinite(Number(saved[c])) ? Number(saved[c]) : 0;
    return out;
  }

  function saveTargetAlloc(targets) {
    const clean = {};
    for (const c of CATEGORIES) clean[c] = Math.max(0, Number(targets[c]) || 0);
    safeLSSet(TARGET_ALLOC_KEY, clean);
    return clean;
  }

  function computeRebalancing(categoryValues, targetPcts, newCash) {
    const cats = CATEGORIES.slice();
    const curMap = {};
    let total = 0;
    for (const c of cats) {
      const v = Math.max(0, Number((categoryValues && categoryValues[c]) || 0));
      curMap[c] = v;
      total += v;
    }
    const targetSum = cats.reduce((s, c) => s + Math.max(0, Number((targetPcts && targetPcts[c]) || 0)), 0);
    if (!(total > 0) || !(targetSum > 0)) {
      return { insufficient: true, total, targetSum, rows: [], newCash: Math.max(0, Number(newCash) || 0) };
    }

    const cash = Math.max(0, Number(newCash) || 0);
    const futureTotal = total + cash;

    // Satışsız yeni nakit dağıtımı: sadece hedef altında kalan (deficit > 0) kategorilere orantılı dağıt
    const deficits = {};
    let deficitSum = 0;
    for (const c of cats) {
      const tw = Math.max(0, Number(targetPcts[c]) || 0) / targetSum;
      const d = Math.max(0, tw * futureTotal - curMap[c]);
      deficits[c] = d;
      deficitSum += d;
    }

    const rows = cats
      .map(c => {
        const twPct = (Math.max(0, Number(targetPcts[c]) || 0) / targetSum) * 100;
        const curVal = curMap[c];
        const curPct = (curVal / total) * 100;
        const targetVal = (twPct / 100) * total;
        const tradeDiffTL = targetVal - curVal; // >0 al, <0 sat (tam dengeleme)
        const newCashBuyTL =
          cash > 0 && deficitSum > 0 ? cash * (deficits[c] / deficitSum) : 0;
        return {
          cat: c,
          curVal,
          curPct,
          targetPct: twPct,
          diffPct: twPct - curPct,
          tradeDiffTL,
          newCashBuyTL
        };
      })
      .filter(r => r.curVal > 0 || r.targetPct > 0);

    return {
      insufficient: false,
      total,
      targetSum,
      newCash: cash,
      rows,
      note: "Vergi ve komisyon dahil değildir."
    };
  }

  // ---------- 6. Temettü Nakit Akışı Projeksiyonu ----------
  function computeDividendProjection(trades, fxMap, refDateISO) {
    const divs = (Array.isArray(trades) ? trades : []).filter(
      t => t && t.side === "div" && Number(t.price) > 0 && t.date
    );
    if (!divs.length) {
      return { insufficient: true, annual: 0, quarterly: 0, monthly: 0, count: 0, bySymbol: [] };
    }
    const fxOf = cur => {
      if (!cur || cur === "TRY") return 1;
      if (fxMap && Number(fxMap[cur]) > 0) return Number(fxMap[cur]);
      return 1;
    };
    const refMs = refDateISO ? new Date(refDateISO + "T00:00:00Z").getTime() : Date.now();
    const oneYearMs = 365 * 86400000;
    const recent = divs.filter(t => {
      const ms = new Date(t.date + "T00:00:00Z").getTime();
      return Number.isFinite(ms) && ms <= refMs && refMs - ms <= oneYearMs;
    });

    const used = recent.length ? recent : divs;
    const bySym = {};
    let sumTL = 0;
    let minMs = Infinity;
    let maxMs = -Infinity;
    for (const t of used) {
      const amt = Number(t.price) * (Number(t.qty) || 1) * fxOf(t.cur);
      sumTL += amt;
      bySym[t.sym] = (bySym[t.sym] || 0) + amt;
      const ms = new Date(t.date + "T00:00:00Z").getTime();
      if (ms < minMs) minMs = ms;
      if (ms > maxMs) maxMs = ms;
    }

    // Son 12 ay içindeyse doğrudan yıllık toplam; değilse yıllandırılmış ortalama
    let annual = sumTL;
    if (!recent.length && maxMs > minMs) {
      const years = Math.max(1, (maxMs - minMs) / oneYearMs);
      annual = sumTL / years;
    }

    const bySymbol = Object.entries(bySym)
      .map(([sym, totalTL]) => ({ sym, totalTL }))
      .sort((a, b) => b.totalTL - a.totalTL);

    return {
      insufficient: false,
      count: used.length,
      usedRecent12m: recent.length > 0,
      annual,
      quarterly: annual / 4,
      monthly: annual / 12,
      bySymbol
    };
  }

  // ---------- 7. Makro Şok Simülatörü ----------
  function simulateMacroShock(positions, shocks) {
    const list = (Array.isArray(positions) ? positions : []).filter(p => p && Number(p.val) > 0);
    if (!list.length) {
      return { insufficient: true, baseTotal: 0, shockedTotal: 0, diffTL: 0, diffPct: 0, byCat: {} };
    }
    const s = {
      bistPct: Number((shocks && shocks.bistPct) || 0),
      usdPct: Number((shocks && shocks.usdPct) || 0),
      goldPct: Number((shocks && shocks.goldPct) || 0),
      ratePct: Number((shocks && shocks.ratePct) || 0)
    };

    let baseTotal = 0;
    let shockedTotal = 0;
    const byCat = {};

    for (const p of list) {
      const val = Number(p.val);
      const cat = p.cat || categorizeAsset(p);
      const cur = p.cur || "TRY";
      let pctDelta = 0;
      if (cat === "Hisse TR") {
        // BIST doğrudan + faiz artışının hisse değerlemesine ters etkisi (-0.5x)
        pctDelta = s.bistPct - 0.5 * s.ratePct;
      } else if (cat === "Hisse ABD/Avrupa") {
        pctDelta = s.usdPct;
      } else if (cat === "Altın") {
        pctDelta = s.goldPct;
      } else if (cat === "Döviz" || cat === "Kripto") {
        pctDelta = s.usdPct;
      } else if (cat === "Fon") {
        pctDelta = 0.5 * s.bistPct - 0.25 * s.ratePct;
      } else if (cat === "Nakit") {
        pctDelta = cur === "TRY" ? 0 : s.usdPct;
      }
      const mult = Math.max(0, 1 + pctDelta / 100);
      const nextVal = val * mult;
      baseTotal += val;
      shockedTotal += nextVal;
      if (!byCat[cat]) byCat[cat] = { base: 0, shocked: 0, diff: 0 };
      byCat[cat].base += val;
      byCat[cat].shocked += nextVal;
      byCat[cat].diff += nextVal - val;
    }

    const diffTL = shockedTotal - baseTotal;
    const diffPct = baseTotal > 0 ? (diffTL / baseTotal) * 100 : 0;
    return { insufficient: false, baseTotal, shockedTotal, diffTL, diffPct, byCat };
  }

  // ---------- Analiz Sekmesi UI Render ----------
  function buildAssetReturnInputs(posRows, hist) {
    if (!Array.isArray(posRows) || !hist) return [];
    const total = posRows.reduce((s, r) => s + (Number(r.val) || 0), 0);
    if (!(total > 0)) return [];
    return posRows
      .filter(r => hist[r.sym] && Array.isArray(hist[r.sym].c) && hist[r.sym].c.length >= 21)
      .slice(0, 12)
      .map(r => {
        const c = hist[r.sym].c.filter(x => x > 0);
        const rets = [];
        for (let i = 1; i < c.length; i++) rets.push(c[i] / c[i - 1] - 1);
        return { sym: r.sym, weight: r.val / total, returns: rets.slice(-90) };
      });
  }

  function renderAnalizCards(container, snap) {
    if (!container || typeof document === "undefined") return;
    let host = container.querySelector("#pfAdvHost");
    if (!host) {
      host = document.createElement("div");
      host.id = "pfAdvHost";
      host.className = "pf-adv-host";
      container.appendChild(host);
    }

    const pos = Array.isArray(snap && snap.posRows) ? snap.posRows : [];
    const cash = Array.isArray(snap && snap.cashRows) ? snap.cashRows : [];
    const allPos = pos
      .map(r => ({ sym: r.sym, cat: categorizeAsset(r), cur: r.cur || "TRY", val: Number(r.val) || 0 }))
      .concat(cash.map(c => ({ sym: c.sym, cat: "Nakit", cur: c.cur || "TRY", val: Number(c.val) || 0 })));

    const catVals = {};
    for (const p of allPos) catVals[p.cat] = (catVals[p.cat] || 0) + p.val;

    // 1) Reel Getiri (önce önbellekten anında çiz, sonra arka planda tazele)
    const cachedMacro = safeLSGet(MACRO_CACHE_KEY);
    const renderRealBox = (macro) => {
      const box = host.querySelector("#pfAdvRealBody");
      if (!box) return;
      const rr = computeRealReturns(snap && snap.nominalPct, macro);
      if (rr.insufficient) {
        box.innerHTML = '<div class="mut sm">Yetersiz veri — reel getiri için portföy maliyeti ve güncel makro referans gerekir.</div>';
        return;
      }
      const badge = rr.delayed ? '<span class="pf-adv-tag warn">veri gecikmeli</span>' : "";
      const rowHtml = (lbl, val, tip) =>
        `<div class="pf-adv-row"><span title="${esc(tip)}">${esc(lbl)}</span><b class="${val == null ? "mut" : val >= 0 ? "up" : "dn"}">${val == null ? "Yetersiz veri" : fmtPct(val)}</b></div>`;
      box.innerHTML =
        rowHtml("TL Reel (TÜFE)", rr.cpiReal, "Formül: (1+nominal)/(1+TÜFE)-1" + (rr.cpiPct != null ? " · TÜFE %" + rr.cpiPct.toFixed(1) : "")) +
        rowHtml("USD Bazlı Reel", rr.usdReal, "Formül: (1+TL getiri)/(1+USD/TRY değişimi)-1") +
        rowHtml("Altın Bazlı Reel", rr.goldReal, "Formül: (1+TL getiri)/(1+Gram Altın değişimi)-1") +
        `<div class="mut sm" style="margin-top:6px">${badge} Otomatik kaynaklar: ${esc(Object.values(rr.sources || {}).join(" · ") || "Önbellek")}</div>`;
    };

    // 2) Risk Kartı (VaR / CVaR / HHI / MRC)
    const varRes = computeHistoricalVaR(snap && snap.returns, 20);
    const hhiRes = computeHHI(pos.map(r => r.val));
    const mrcRes = computeRiskContributions(buildAssetReturnInputs(pos, snap && snap.hist), 20);

    const riskRows = [];
    if (varRes.insufficient) {
      riskRows.push(`<div class="pf-adv-row"><span title="Tarihsel simülasyon için en az 20 işlem günü gerekir">VaR (%95 / %99)</span><span class="mut sm">Yetersiz veri (${varRes.n}/20 gün)</span></div>`);
    } else {
      riskRows.push(`<div class="pf-adv-row"><span title="Günlük kaybın %95 / %99 olasılıkla aşmayacağı eşik (tarihsel simülasyon)">VaR (%95 / %99)</span><b>−${varRes.var95.toFixed(2).replace(".", ",")}% / −${varRes.var99.toFixed(2).replace(".", ",")}%</b></div>`);
      riskRows.push(`<div class="pf-adv-row"><span title="En kötü %5 / %1 günlerdeki ortalama kayıp (Expected Shortfall)">CVaR (%95 / %99)</span><b class="dn">−${varRes.cvar95.toFixed(2).replace(".", ",")}% / −${varRes.cvar99.toFixed(2).replace(".", ",")}%</b></div>`);
    }
    if (hhiRes.insufficient) {
      riskRows.push(`<div class="pf-adv-row"><span title="Herfindahl-Hirschman Endeksi: 0-1 arası, yüksek=konsantre">HHI Çeşitlendirme</span><span class="mut sm">Yetersiz veri</span></div>`);
    } else {
      riskRows.push(`<div class="pf-adv-row"><span title="Σw² (0-1 arası; 1=tek varlık, düşük=çeşitli). Etkin varlık sayısı: ${hhiRes.effectiveN.toFixed(1)}">HHI Çeşitlendirme</span><b>${hhiRes.hhi.toFixed(2).replace(".", ",")} · ${esc(hhiRes.label)}</b></div>`);
    }
    if (!mrcRes.insufficient && mrcRes.items.length) {
      const top3 = mrcRes.items.slice(0, 3).map(x => `${esc(x.sym)} %${x.contribPct.toFixed(0)}`).join(" · ");
      riskRows.push(`<div class="pf-adv-row"><span title="Kovaryans matrisine göre portföy riskine marjinal katkı (toplam ≈ %100)">Risk Katkısı (İlk 3)</span><b>${top3}</b></div>`);
    } else {
      riskRows.push(`<div class="pf-adv-row"><span title="En az 20 ortak gün geçmişi olan varlıklardan hesaplanır">Risk Katkısı</span><span class="mut sm">Yetersiz veri</span></div>`);
    }

    // 3) Temettü Projeksiyonu
    const divRes = computeDividendProjection(
      snap && snap.trades,
      { USD: (snap && snap.fxUsd) || 1, EUR: (snap && snap.fxEur) || 1 }
    );

    const targets = loadTargetAlloc();

    host.innerHTML = [
      // Kart 1: Otomatik Reel Getiri
      `<div class="card pf-adv-card" id="pfAdvRealCard">
        <div class="row"><b>📈 Reel Getiri</b><button type="button" class="s pf-adv-mini-btn" id="pfAdvPrintBtn">A4 PDF</button></div>
        <div id="pfAdvRealBody" style="margin-top:6px"></div>
      </div>`,
      // Kart 2: Risk Metrikleri
      `<div class="card pf-adv-card" id="pfAdvRiskCard">
        <div class="row"><b>🛡️ Risk</b><span class="mut sm">VaR · CVaR · HHI · Katkı</span></div>
        <div style="margin-top:6px">${riskRows.join("")}</div>
      </div>`,
      // Kart 3: Hedef Dağılım & Rebalancing
      `<div class="card pf-adv-card" id="pfAdvRebalCard">
        <div class="row"><b>⚖️ Hedef Dağılım &amp; Dengeleme</b><span class="mut sm" id="pfRebalSumLbl"></span></div>
        <div class="pf-rebal-inputs" id="pfRebalInputs">
          ${CATEGORIES.map(c => `<label class="pf-rebal-cell"><span>${esc(c)}</span><input type="text" inputmode="decimal" data-tcat="${esc(c)}" value="${targets[c] ?? 0}"></label>`).join("")}
        </div>
        <div class="pf-adv-row" style="margin-top:8px">
          <label for="pfRebalCash" class="mut sm">Yeni Nakit (₺ · satışsız öneri)</label>
          <input id="pfRebalCash" type="text" inputmode="decimal" placeholder="örn. 25000" style="width:120px;margin:0">
        </div>
        <div id="pfRebalOut" style="margin-top:8px"></div>
        <div class="mut sm" style="margin-top:6px">⚠️ Dengeleme önerilerine vergi ve komisyon dahil değildir.</div>
      </div>`,
      // Kart 4: Senaryo & Temettü
      `<div class="card pf-adv-card" id="pfAdvScenCard">
        <div class="row"><b>🎛️ Senaryo &amp; Temettü</b><span class="mut sm">Makro Şok Simülatörü</span></div>
        <div class="pf-adv-divbox" style="margin-top:6px">
          ${
            divRes.insufficient
              ? '<div class="mut sm">Temettü projeksiyonu: Yetersiz veri (henüz temettü kaydı yok).</div>'
              : `<div class="pf-adv-row"><span title="Son 12 ay temettü kayıtlarından yıllık/çeyreklik/aylık tahmin">Temettü Projeksiyonu</span><b>${fmtTL(divRes.annual)}/yıl</b></div>
                 <div class="mut sm">Çeyreklik ≈ ${fmtTL(divRes.quarterly)} · Aylık ≈ ${fmtTL(divRes.monthly)} (${divRes.count} kayıt)</div>`
          }
        </div>
        <div class="pf-shock-grid" style="margin-top:8px">
          <label class="pf-shock-row"><span>BIST</span><input type="range" id="pfShBist" min="-50" max="50" step="5" value="-20"><b id="pfShBistV">-20%</b></label>
          <label class="pf-shock-row"><span>USD/TRY</span><input type="range" id="pfShUsd" min="-30" max="60" step="5" value="20"><b id="pfShUsdV">+20%</b></label>
          <label class="pf-shock-row"><span>Altın</span><input type="range" id="pfShGold" min="-40" max="50" step="5" value="-15"><b id="pfShGoldV">-15%</b></label>
          <label class="pf-shock-row"><span>Faiz</span><input type="range" id="pfShRate" min="-15" max="20" step="1" value="5"><b id="pfShRateV">+5%</b></label>
        </div>
        <div id="pfShockOut" style="margin-top:8px"></div>
      </div>`
    ].join("");

    // PDF Yazdır
    const printBtn = host.querySelector("#pfAdvPrintBtn");
    if (printBtn) printBtn.onclick = () => global.print && global.print();

    // Reel Getiri çiz + arka planda tazele
    renderRealBox(cachedMacro);
    fetchMacroBenchmarks(false).then(m => { if (m) renderRealBox(m); }).catch(() => {});

    // Rebalancing canlı güncelleme
    const renderRebal = () => {
      const tMap = {};
      host.querySelectorAll("[data-tcat]").forEach(inp => {
        const v = parseFloat(String(inp.value || "0").replace(",", "."));
        tMap[inp.dataset.tcat] = Number.isFinite(v) && v >= 0 ? v : 0;
      });
      saveTargetAlloc(tMap);
      const sumT = Object.values(tMap).reduce((a, b) => a + b, 0);
      const sumLbl = host.querySelector("#pfRebalSumLbl");
      if (sumLbl) sumLbl.textContent = `Toplam %${sumT.toFixed(0)}`;
      const cashRaw = host.querySelector("#pfRebalCash");
      const cashVal = cashRaw ? Math.max(0, parseFloat(String(cashRaw.value || "0").replace(",", ".")) || 0) : 0;
      const res = computeRebalancing(catVals, tMap, cashVal);
      const outEl = host.querySelector("#pfRebalOut");
      if (!outEl) return;
      if (res.insufficient) {
        outEl.innerHTML = '<div class="mut sm">Yetersiz veri — hedef dağılım için en az bir varlık ve pozitif hedef % girin.</div>';
        return;
      }
      const rowsHtml = res.rows
        .map(r => {
          const diffCls = r.tradeDiffTL >= 0 ? "up" : "dn";
          const action = r.tradeDiffTL >= 0 ? "Al" : "Sat";
          const newCashCol = cashVal > 0 ? `<td>${r.newCashBuyTL > 0 ? fmtTL(r.newCashBuyTL) : "—"}</td>` : "";
          return `<tr><td>${esc(r.cat)}</td><td>%${r.curPct.toFixed(1)}</td><td>%${r.targetPct.toFixed(1)}</td><td class="${diffCls}">${action} ${fmtTL(Math.abs(r.tradeDiffTL))}</td>${newCashCol}</tr>`;
        })
        .join("");
      outEl.innerHTML = `<div style="overflow-x:auto"><table class="pf-adv-tbl"><tr><th>Kategori</th><th>Mevcut</th><th>Hedef</th><th>Satışlı Fark</th>${cashVal > 0 ? "<th>Yeni Nakit</th>" : ""}</tr>${rowsHtml}</table></div>`;
    };
    host.querySelectorAll("[data-tcat], #pfRebalCash").forEach(el => el.addEventListener("input", renderRebal));
    renderRebal();

    // Makro Şok canlı güncelleme
    const renderShock = () => {
      const getS = id => Number((host.querySelector("#" + id) || {}).value || 0);
      const sh = {
        bistPct: getS("pfShBist"),
        usdPct: getS("pfShUsd"),
        goldPct: getS("pfShGold"),
        ratePct: getS("pfShRate")
      };
      const setV = (id, v) => {
        const el = host.querySelector("#" + id);
        if (el) el.textContent = (v >= 0 ? "+" : "") + v + "%";
      };
      setV("pfShBistV", sh.bistPct);
      setV("pfShUsdV", sh.usdPct);
      setV("pfShGoldV", sh.goldPct);
      setV("pfShRateV", sh.ratePct);

      const sim = simulateMacroShock(allPos, sh);
      const outEl = host.querySelector("#pfShockOut");
      if (!outEl) return;
      if (sim.insufficient) {
        outEl.innerHTML = '<div class="mut sm">Yetersiz veri — şok simülasyonu için en az bir pozisyon gerekir.</div>';
        return;
      }
      outEl.innerHTML = `<div class="pf-adv-row"><span>Simüle Portföy Değeri</span><b>${fmtTL(sim.shockedTotal)}</b></div>
        <div class="pf-adv-row"><span>Tahmini Etki</span><b class="${sim.diffTL >= 0 ? "up" : "dn"}">${sim.diffTL >= 0 ? "+" : ""}${fmtTL(sim.diffTL)} (${fmtPct(sim.diffPct)})</b></div>`;
    };
    ["pfShBist", "pfShUsd", "pfShGold", "pfShRate"].forEach(id => {
      const el = host.querySelector("#" + id);
      if (el) el.addEventListener("input", renderShock);
    });
    renderShock();
  }

  global.PortfoyAdvanced = {
    MACRO_CACHE_KEY,
    TARGET_ALLOC_KEY,
    CATEGORIES,
    realReturnFormula,
    computeRealReturns,
    parseTcmbTufeHtml,
    parseWorldBankCpiJson,
    parseYahooChartSeries,
    fetchMacroBenchmarks,
    computeHistoricalVaR,
    computeRiskContributions,
    computeHHI,
    categorizeAsset,
    loadTargetAlloc,
    saveTargetAlloc,
    computeRebalancing,
    computeDividendProjection,
    simulateMacroShock,
    renderAnalizCards
  };
})(typeof window !== "undefined" ? window : globalThis);
