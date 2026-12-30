import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
const guardSrc = fs.readFileSync(path.join(rootDir, 'js/portfoy-guard.js'), 'utf8');

const mainJsMatch = html.match(/<script type="text\/plain" id="mainjs">([\s\S]*?)<\/script>/);
assert.ok(mainJsMatch, 'mainjs script bloğu index.html içinde bulunamadı');
const mainJs = mainJsMatch[1];

function extractFn(src, name) {
  const re = new RegExp(`function ${name}\\s*\\([^)]*\\)\\s*\\{`);
  const m = re.exec(src);
  if (!m) throw new Error(`Fonksiyon bulunamadı: ${name}`);
  let i = m.index + m[0].length - 1;
  let depth = 0;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(m.index, i + 1);
    }
  }
  throw new Error(`Kapanış parantezi bulunamadı: ${name}`);
}

function loadGuard() {
  const store = new Map();
  const win = {
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k),
      key: i => Array.from(store.keys())[i] ?? null,
      get length() { return store.size; }
    },
    addEventListener: () => {},
    print: () => {}
  };
  const ctx = vm.createContext({
    window: win,
    document: {
      readyState: 'complete',
      documentElement: { classList: { contains: () => false } },
      body: { appendChild: () => {} },
      addEventListener: () => {},
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => []
    },
    MutationObserver: class { observe() {} },
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    JSON,
    RegExp,
    Error
  });
  vm.runInContext(guardSrc, ctx);
  return win.PortfoyGuard;
}

const guard = loadGuard();

function loadMathHelpers(overrides = {}) {
  const localIsoMatch = mainJs.match(/const localISODate = [\s\S]*?;\nconst today = \(\) => localISODate\(\);/);
  assert.ok(localIsoMatch, 'localISODate tanımı bulunamadı');
  const code = `
    const window = globalThis.__win;
    const isCashSym = s => s === 'TRY' || s === 'USD' || s === 'EUR';
    const cashApply = () => {};
    ${localIsoMatch[0]}
    ${extractFn(mainJs, 'calc')}
    ${extractFn(mainJs, 'xirr')}
    ${extractFn(mainJs, 'riskRatioCalc')}
    ${extractFn(mainJs, 'betaCalc')}
    globalThis.__out = { localISODate, today, calc, xirr, riskRatioCalc, betaCalc };
  `;
  const ctx = vm.createContext({
    __win: { PortfoyGuard: guard },
    Math, Date, Number, String, Array, Object, Set, Map,
    ...overrides
  });
  vm.runInContext(code, ctx);
  return ctx.__out;
}

test('1. localISODate UTC+3 gece yarısı tarih kayması üretmez', () => {
  const { localISODate } = loadMathHelpers();
  // Yerel saatte 2026-06-15 01:30 oluştur; localISODate kesinlikle 2026-06-15 dönmeli
  const localMidnight = new Date(2026, 5, 15, 1, 30, 0);
  assert.equal(localISODate(localMidnight), '2026-06-15');
  assert.equal(guard.localISODate(localMidnight), '2026-06-15');
  // index.html içinde kalan raw .toISOString().slice(0, 10) sayısı yalnızca localISODate içindeki 1 satır olmalı
  const rawUtcCount = (mainJs.match(/\.toISOString\(\)\.slice\(0,\s*10\)/g) || []).length;
  assert.equal(rawUtcCount, 1, `Beklenen 1 (yalnızca localISODate içinde), bulunan: ${rawUtcCount}`);
});

test('2. calc() kısmi FIFO satış + çoklu lot maliyetini doğru hesaplar', () => {
  const { calc } = loadMathHelpers();
  const by = calc([
    { date: '2026-01-10', sym: 'THYAO', side: 'buy', qty: 10, price: 100, comm: 10, ts: 1 },
    { date: '2026-02-10', sym: 'THYAO', side: 'buy', qty: 10, price: 120, comm: 10, ts: 2 },
    { date: '2026-03-10', sym: 'THYAO', side: 'sell', qty: 15, price: 150, comm: 15, ts: 3 }
  ]);
  const s = by.THYAO;
  assert.equal(s.over, false);
  assert.equal(s.qty, 5);
  assert.ok(Math.abs(s.avg - 121) < 1e-6); // 2. lot birim maliyeti = 120 + 10/10 = 121
  // 10*(150-101) - 10 + 5*(150-121) - 5 = 490 - 10 + 145 - 5 = 620
  assert.ok(Math.abs(s.realized - 620) < 1e-6);
});

test('3. calc() komisyon > satış tutarı, sıfır adet ve negatif fiyat sınır durumlarını korur', () => {
  const { calc } = loadMathHelpers();
  const by = calc([
    { date: '2026-01-01', sym: 'TEST', side: 'buy', qty: 0, price: 100, comm: 5, ts: 1 },
    { date: '2026-01-02', sym: 'TEST', side: 'buy', qty: 1, price: -50, comm: 0, ts: 2 },
    { date: '2026-01-03', sym: 'TEST', side: 'sell', qty: 1, price: 5, comm: 10, ts: 3 }
  ]);
  const s = by.TEST;
  assert.equal(Number.isFinite(s.realized), true);
  assert.equal(s.realized, -5); // gross 5 - comm 10 - cost 0 = -5
  assert.equal(s.sells[0].unitPrice, 5); // negatif birim fiyat oluşmaz
  assert.equal(s.sells[0].proceeds, 0);
  assert.equal(s.sells[0].netProceeds, -5);
  assert.equal(s.avg, 0);
});

test('4. calc() aynı gün buy + bonus + sell deterministik sıralar (bonus ts daha küçük olsa bile)', () => {
  const { calc } = loadMathHelpers();
  const by = calc([
    { date: '2026-04-01', sym: 'ASELS', side: 'sell', qty: 50, price: 60, comm: 0, ts: 1 },
    { date: '2026-04-01', sym: 'ASELS', side: 'bonus', qty: 100, price: 0, comm: 0, ts: 2 },
    { date: '2026-04-01', sym: 'ASELS', side: 'buy', qty: 100, price: 100, comm: 0, ts: 99 }
  ]);
  const s = by.ASELS;
  // Önce 100 lot @100 alınır, sonra %100 bedelsiz -> 200 lot @50, sonra 50 lot @60 satılır -> 150 lot @50 kalır, kâr 50*(60-50)=500
  assert.equal(s.over, false);
  assert.equal(s.qty, 150);
  assert.ok(Math.abs(s.avg - 50) < 1e-6);
  assert.ok(Math.abs(s.realized - 500) < 1e-6);
});

test('5. calc() oversell (eldekinden fazla satış) tespit eder ve uyarı üretir', () => {
  const { calc } = loadMathHelpers();
  const by = calc([
    { date: '2026-01-01', sym: 'EREGL', side: 'buy', qty: 10, price: 40, comm: 0, ts: 1 },
    { date: '2026-01-05', sym: 'EREGL', side: 'sell', qty: 15, price: 45, comm: 0, ts: 2 }
  ]);
  assert.equal(by.EREGL.over, true);
  assert.equal(by.EREGL.overQty, 5);
  assert.equal(by.EREGL.warnings.length, 1);
});

test('6. XIRR tekilleştirme: index.html xirr() ile PortfoyGuard.computeXIRR() birebir eşleşir', () => {
  const { xirr } = loadMathHelpers();
  const t0 = new Date('2025-01-01T00:00:00').getTime();
  const t1 = new Date('2026-01-01T00:00:00').getTime();
  const dec = xirr([{ t: t0, v: -1000 }, { t: t1, v: 1200 }]);
  const pct = guard.computeXIRR([{ date: '2025-01-01', amount: -1000 }, { date: '2026-01-01', amount: 1200 }]);
  assert.ok(Math.abs(dec * 100 - 20) < 0.05);
  assert.ok(Math.abs(dec * 100 - pct) < 1e-9);
});

test('7. Sharpe/Sortino geometrik yıllık getiri kullanır (yüksek oynaklıkta aritmetik şişme yok)', () => {
  // +10% ve -9.0909% dönüşümlü 40 gün: gerçek bileşik getiri %0, aritmetik ortalama > %0
  const r = [];
  for (let i = 0; i < 20; i++) r.push(0.10, -1 / 11);
  const { riskRatioCalc } = loadMathHelpers({
    riskReturnSeries: () => ({ pts: [], r, n: r.length, cur: 'TRY', src: 'test', fromHist: true, fxNote: '', v0: 1000 }),
    rfRateFor: () => 0
  });
  const res = riskRatioCalc();
  assert.equal(res.insufficient, false);
  assert.ok(Math.abs(res.annRet) < 1e-6, `Geometrik yıllık getiri 0 olmalı, çıkan: ${res.annRet}`);
  assert.ok(Math.abs(res.sharpe) < 1e-6, `Sharpe 0 olmalı, çıkan: ${res.sharpe}`);
});

test('8. betaCalc() ABD ağırlıklı portföyde XU100 yerine GSPC benchmarkını seçer', () => {
  const days = 70;
  const ts = Array.from({ length: days }, (_, i) => Date.UTC(2026, 0, 1 + i));
  const mkSeries = step => ts.map((_, i) => 100 * Math.pow(1 + step + ((i % 2 === 0 ? 0.01 : -0.008)), i));
  const gspc = mkSeries(0.001);
  const xu100 = mkSeries(-0.0005);
  const portSer = ts.map((t, i) => ({ d: new Date(t).toISOString().slice(0, 10), v: gspc[i] * 1.2 }));

  const { betaCalc } = loadMathHelpers({
    benchLoad: () => ({ XU100: { t: ts, c: xu100 }, GSPC: { t: ts, c: gspc } }),
    BENCH: { XU100: { n: 'BIST100' }, GSPC: { n: 'S&P 500' } },
    HIST: { AAPL: { t: ts, c: gspc } },
    posRows: () => [{ sym: 'AAPL', m: 'ABD', val: 50000 }],
    portSeries: () => portSer,
    alignRet: (ta, ca, tb, cb) => {
      const ra = [], rb = [];
      for (let i = 1; i < Math.min(ca.length, cb.length); i++) {
        ra.push(ca[i] / ca[i - 1] - 1);
        rb.push(cb[i] / cb[i - 1] - 1);
      }
      return { ra, rb };
    },
    regr: (ra, rb) => ({ beta: 1.0, corr: 0.99, n: ra.length })
  });
  const res = betaCalc();
  assert.ok(res.port);
  assert.equal(res.port.bkey, 'GSPC');
  assert.equal(res.port.bn, 'S&P 500');
});

test('9. aiCfg() emekliye ayrılmış gemini-2.5-flash modelini otomatik gemini-flash-latest yapar', () => {
  const store = new Map([['portfoy_ai', JSON.stringify({ key: 'TEST_KEY', model: 'gemini-2.5-flash' })]]);
  const code = `
    const localStorage = {
      getItem: k => __store.has(k) ? __store.get(k) : null,
      setItem: (k, v) => __store.set(k, String(v)),
      removeItem: k => __store.delete(k)
    };
    const window = {};
    const AI_KEY = 'portfoy_ai';
    const AI_DEF_MODEL = 'gemini-flash-latest';
    const AI_RETIRED_MODELS = new Set(['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash', 'gemini-2.0-flash-lite', 'gemini-1.5-flash', 'gemini-1.5-pro']);
    const AI_MODEL_RE = /^[a-zA-Z0-9._-]+$/;
    ${extractFn(mainJs, 'aiSetCfg')}
    ${extractFn(mainJs, 'aiCfg')}
    globalThis.__cfg = aiCfg();
  `;
  const ctx = vm.createContext({ __store: store, Set, JSON, RegExp });
  vm.runInContext(code, ctx);
  assert.equal(ctx.__cfg.model, 'gemini-flash-latest');
  assert.equal(JSON.parse(store.get('portfoy_ai')).model, 'gemini-flash-latest');
});

test('10. fxsVal / fxsParse FXStreet actual, consensus, previous, 0/null ve alternatif alan adlarını doğru ayrıştırır', () => {
  const code = `
    ${extractFn(mainJs, 'fxsVal')}
    ${extractFn(mainJs, 'fxsParse')}
    globalThis.__fxs = { fxsVal, fxsParse };
  `;
  const ctx = vm.createContext({ Set, Array, Number, String, Date });
  vm.runInContext(code, ctx);
  const { fxsVal, fxsParse } = ctx.__fxs;
  assert.equal(fxsVal(0, '%', 'ZERO'), '0%');
  assert.equal(fxsVal(-162.7, '$', 'B'), '$-162.7B');
  assert.equal(fxsVal(null, '%', 'ZERO'), '');
  assert.equal(fxsVal('3.2%', null, null), '3.2%');
  const rows = fxsParse([
    { name: 'Economic Confidence Index', currencyCode: 'TRY', dateUtc: '2026-12-28T07:00:00Z', actual: 95.9, consensus: null, previous: 98.4, unit: null, potency: null, volatility: 'LOW' },
    { name: 'CPI YoY', currencyCode: 'USD', dateUtc: '2026-12-31T13:30:00Z', actual: null, consensus: 2.7, previous: 2.6, unit: '%', potency: 'ZERO', volatility: 'HIGH' },
    { title: 'Industrial Production', country: 'EUR', date: '2026-12-29T09:00:00Z', actual: 0, forecast: 0.2, previous: -0.1, unit: '%', potency: 'ZERO', impact: 'MEDIUM' }
  ]);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].a, '95.9');
  assert.equal(rows[0].p, '98.4');
  assert.equal(rows[0].src, 'fxstreet');
  assert.equal(rows[1].a, '');
  assert.equal(rows[1].f, '2.7%');
  assert.equal(rows[1].im, 'High');
  assert.equal(rows[2].a, '0%');
  assert.equal(rows[2].f, '0.2%');
  assert.equal(rows[2].im, 'Medium');
});

test('11. evRow() actual doluysa gösterir, boşsa Bekleniyor veya _noActual uyarısı verir', () => {
  const dictMatch = mainJs.match(/const EV_CUR_TR = [\s\S]*?function evTranslate\([\s\S]*?\n\}/);
  assert.ok(dictMatch, 'EV_CUR_TR / evTranslate bloğu bulunamadı');
  const code = `
    const esc = s => String(s || '');
    const fnum = s => { const m = String(s || '').match(/-?\\d+(?:\\.\\d+)?/); return m ? parseFloat(m[0]) : null; };
    const imDot = () => '';
    const NFL = { USD: '🇺🇸', TRY: '🇹🇷' };
    ${dictMatch[0]}
    ${extractFn(mainJs, 'evClassify')}
    ${extractFn(mainJs, 'evVerdict')}
    ${extractFn(mainJs, 'evRow')}
    globalThis.__evRow = evRow;
  `;
  const ctx = vm.createContext({ Date, Intl, Math, String, RegExp, parseFloat });
  vm.runInContext(code, ctx);
  const past = Date.now() - 3600e3;
  const htmlActual = ctx.__evRow({ t: past, ti: 'CPI YoY', c: 'USD', im: 'High', f: '2.7%', p: '2.6%', a: '0%' }, true);
  assert.match(htmlActual, /açıklanan 0%/);
  assert.match(htmlActual, /ABD/);
  assert.match(htmlActual, /TÜFE \(Yıllık\)/);
  const htmlWait = ctx.__evRow({ t: past, ti: 'CPI', c: 'USD', im: 'High', f: '2.7%', p: '2.6%', a: '' }, true);
  assert.match(htmlWait, /açıklanan bekleniyor/);
  const htmlNoAct = ctx.__evRow({ t: past, ti: 'CPI', c: 'USD', im: 'High', f: '2.7%', p: '2.6%', a: '', _noActual: true }, true);
  assert.match(htmlNoAct, /kaynak actual verisi sağlamıyor/);
});

test('12. evClassify / evVerdict metrik tipine göre renk sınıflandırması (INVERSE/NORMAL/NEUTRAL)', () => {
  const code = `
    const fnum = s => { const m = String(s || '').match(/-?\\d+(?:\\.\\d+)?/); return m ? parseFloat(m[0]) : null; };
    ${extractFn(mainJs, 'evClassify')}
    ${extractFn(mainJs, 'evVerdict')}
    globalThis.__ev = { evClassify, evVerdict };
  `;
  const ctx = vm.createContext({ Math, String, RegExp, parseFloat });
  vm.runInContext(code, ctx);
  const { evClassify, evVerdict } = ctx.__ev;
  // İşsizlik düşük -> olumlu (yeşil)
  assert.equal(evClassify('Unemployment Rate'), 'INVERSE');
  assert.equal(evVerdict({ ti: 'Unemployment Rate', a: '3.8%', f: '4.1%' }).v, 'olumlu');
  assert.equal(evVerdict({ ti: 'Initial Jobless Claims', a: '210K', f: '225K' }).v, 'olumlu');
  // Enflasyon yüksek -> olumsuz (kırmızı)
  assert.equal(evVerdict({ ti: 'Core CPI YoY', a: '3.4%', f: '3.1%' }).v, 'olumsuz');
  // GDP yüksek -> olumlu (yeşil)
  assert.equal(evClassify('GDP Growth Rate QoQ'), 'NORMAL');
  assert.equal(evVerdict({ ti: 'GDP Growth Rate QoQ', a: '3.1%', f: '2.6%' }).v, 'olumlu');
  // Faiz kararı, petrol stokları ve bilinmeyen -> nötr (sarı/gri)
  assert.equal(evClassify('Fed Interest Rate Decision'), 'NEUTRAL');
  assert.equal(evVerdict({ ti: 'Fed Interest Rate Decision', a: '4.50%', f: '4.25%' }).v, 'nötr');
  assert.equal(evClassify('EIA Crude Oil Inventories'), 'NEUTRAL');
  assert.equal(evVerdict({ ti: 'EIA Crude Oil Inventories', a: '-3.2M', f: '1.0M' }).v, 'nötr');
  assert.equal(evClassify('Some Custom Exotic Indicator'), 'NEUTRAL');
  assert.equal(evVerdict({ ti: 'Some Custom Exotic Indicator', a: '55', f: '50' }).v, 'nötr');
});

test('13. evTranslate popüler metrikleri Türkçeleştirir, eşleşmeyeni İngilizce bırakır', () => {
  const dictMatch = mainJs.match(/const EV_CUR_TR = [\s\S]*?function evTranslate\([\s\S]*?\n\}/);
  assert.ok(dictMatch);
  const ctx = vm.createContext({ String, RegExp });
  vm.runInContext(`${dictMatch[0]}; globalThis.__t = { evTranslate, EV_CUR_TR };`, ctx);
  const { evTranslate, EV_CUR_TR } = ctx.__t;
  assert.equal(evTranslate('Non-Farm Payrolls'), 'Tarım Dışı İstihdam');
  assert.equal(evTranslate('Unemployment Rate'), 'İşsizlik Oranı');
  assert.equal(evTranslate('Initial Jobless Claims'), 'İlk İşsizlik Başvuruları');
  assert.equal(evTranslate('Core CPI (YoY)'), 'Çekirdek TÜFE (Yıllık)');
  assert.equal(evTranslate('Fed Interest Rate Decision'), 'Fed Faiz Kararı');
  assert.equal(evTranslate('EIA Crude Oil Inventories'), 'Ham Petrol Stokları');
  assert.equal(evTranslate('Some Rare Regional Survey'), 'Some Rare Regional Survey');
  assert.equal(EV_CUR_TR.USD, 'ABD');
  assert.equal(EV_CUR_TR.EUR, 'Euro Bölgesi');
  assert.equal(EV_CUR_TR.TRY, 'Türkiye');
});
