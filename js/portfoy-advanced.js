/* Portföyüm P1 Karar Destek Motoru (v90)
 * - Otomatik Reel Getiri (TÜFE / USD / Altın, önbellekli)
 * - Tarihsel VaR (%95 / %99) ve CVaR (Expected Shortfall)
 * - Bileşen Risk Katkısı (Marginal Risk Contribution)
 * - HHI Çeşitlendirme Skoru
 * Mevcut localStorage / IndexedDB / PIN anahtarlarına dokunmaz.
 */
(function (global) {
  "use strict";

  const MACRO_CACHE_KEY = "portfoy_macro_cache";
  const MACRO_TTL_MS = 12 * 60 * 60 * 1000; // 12 saat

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

  // ---------- Analiz Sekmesi UI Render (Reel Getiri + Risk) ----------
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
      if (typeof container.prepend === "function") container.prepend(host);
      else container.insertBefore(host, container.firstChild || null);
    }

    const pos = Array.isArray(snap && snap.posRows) ? snap.posRows : [];

    // 1) Reel Getiri (önce önbellekten anında çiz, sonra arka planda tazele)
    const cachedMacro = safeLSGet(MACRO_CACHE_KEY);
    const renderRealBox = (macro) => {
      const box = host.querySelector("#pfAdvRealBody");
      if (!box) return;
      const rr = computeRealReturns(snap && snap.nominalPct, macro);
      if (rr.insufficient) {
        box.innerHTML = '<div class="mut sm">Yetersiz veri — reel getiri için en az bir açık pozisyon ve güncel makro referans gerekir.</div>';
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

    // 2) Risk Kartı (VaR / CVaR / HHI / MRC mini-bar)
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
      riskRows.push(`<div class="pf-adv-row"><span title="Σw² (0-1 arası; 1=tek varlık, düşük=çeşitli). Etkin varlık sayısı: ${hhiRes.effectiveN.toFixed(1)}">HHI · Etkin ${hhiRes.effectiveN.toFixed(1).replace(".", ",")}</span><b>${hhiRes.hhi.toFixed(2).replace(".", ",")} · ${esc(hhiRes.label)}</b></div>`);
    }
    let mrcHtml = "";
    if (!mrcRes.insufficient && mrcRes.items.length) {
      const topItems = mrcRes.items.slice(0, 4);
      mrcHtml = `<div class="pf-mrc-list" aria-label="Bileşen risk katkısı">
        <div class="mut sm" style="margin-bottom:4px" title="Kovaryans matrisine göre portföy riskine marjinal katkı (toplam ≈ %100)">Bileşen Risk Katkısı</div>
        ${topItems
          .map(x => {
            const pctVal = Math.max(0, Math.min(100, x.contribPct));
            return `<div class="pf-mrc-item" aria-label="${esc(x.sym)} risk katkısı yüzde ${pctVal.toFixed(0)}">
              <span class="pf-mrc-sym">${esc(x.sym)}</span>
              <span class="pf-mrc-bar"><i class="pf-mrc-fill" style="width:${pctVal.toFixed(1)}%"></i></span>
              <b class="pf-mrc-val">%${pctVal.toFixed(0)}</b>
            </div>`;
          })
          .join("")}
      </div>`;
    } else {
      riskRows.push(`<div class="pf-adv-row"><span title="En az 20 ortak gün geçmişi olan varlıklardan hesaplanır">Risk Katkısı</span><span class="mut sm">Yetersiz veri (&lt;20 gün)</span></div>`);
    }

    host.innerHTML = [
      `<h3 class="pf-adv-sec-title">Özet</h3>`,
      `<div class="card pf-adv-card" id="pfAdvRealCard">
        <div class="row"><b>📈 Reel Getiri</b><button type="button" class="s pf-adv-mini-btn" id="pfAdvPrintBtn" aria-label="A4 PDF olarak yazdır">A4 PDF</button></div>
        <div id="pfAdvRealBody" style="margin-top:6px"></div>
      </div>`,
      `<div class="card pf-adv-card" id="pfAdvRiskCard">
        <div class="row"><b>🛡️ Risk</b><span class="mut sm">VaR · CVaR · HHI · Katkı</span></div>
        <div style="margin-top:6px">${riskRows.join("")}${mrcHtml}</div>
      </div>`
    ].join("");

    const printBtn = host.querySelector("#pfAdvPrintBtn");
    if (printBtn) printBtn.onclick = () => global.print && global.print();

    renderRealBox(cachedMacro);
    fetchMacroBenchmarks(false).then(m => { if (m) renderRealBox(m); }).catch(() => {});
  }

  global.PortfoyAdvanced = {
    MACRO_CACHE_KEY,
    realReturnFormula,
    computeRealReturns,
    parseTcmbTufeHtml,
    parseWorldBankCpiJson,
    parseYahooChartSeries,
    fetchMacroBenchmarks,
    computeHistoricalVaR,
    computeRiskContributions,
    computeHHI,
    renderAnalizCards
  };
})(typeof window !== "undefined" ? window : globalThis);
