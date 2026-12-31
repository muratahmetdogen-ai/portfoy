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

test('11. evRow() renklendirme/yorum olmadan yalnızca ham veriyi (önceki/beklenti/açıklanan) gösterir', () => {
  const dictMatch = mainJs.match(/const EV_CUR_TR = [\s\S]*?function evTranslate\([\s\S]*?\n\}/);
  assert.ok(dictMatch, 'EV_CUR_TR / evTranslate bloğu bulunamadı');
  const code = `
    const esc = s => String(s || '');
    const imDot = () => '';
    const NFL = { USD: '🇺🇸', TRY: '🇹🇷' };
    ${dictMatch[0]}
    ${extractFn(mainJs, 'evRow')}
    globalThis.__evRow = evRow;
  `;
  const ctx = vm.createContext({ Date, Intl, String, RegExp });
  vm.runInContext(code, ctx);
  const past = Date.now() - 3600e3;
  const htmlActual = ctx.__evRow({ t: past, ti: 'CPI YoY', c: 'USD', im: 'High', f: '2.7%', p: '2.6%', a: '0%' }, true);
  assert.match(htmlActual, /açıklanan 0%/);
  assert.match(htmlActual, /ABD/);
  assert.match(htmlActual, /TÜFE \(Yıllık\)/);
  assert.doesNotMatch(htmlActual, /evg|evr|evy|▲ İyi|▼ Kötü|● Nötr/);
  const htmlWait = ctx.__evRow({ t: past, ti: 'CPI', c: 'USD', im: 'High', f: '2.7%', p: '2.6%', a: '' }, true);
  assert.match(htmlWait, /açıklanan bekleniyor/);
  const htmlNoAct = ctx.__evRow({ t: past, ti: 'CPI', c: 'USD', im: 'High', f: '2.7%', p: '2.6%', a: '', _noActual: true }, true);
  assert.match(htmlNoAct, /kaynak actual verisi sağlamıyor/);
});

test('12. evTranslate tam eşleşme, parçalı çeviri, I/ı güvenliği ve bilinmeyen kelime koruması', () => {
  const dictMatch = mainJs.match(/const EV_CUR_TR = [\s\S]*?function evTranslate\([\s\S]*?\n\}/);
  assert.ok(dictMatch);
  const ctx = vm.createContext({ String, RegExp });
  vm.runInContext(`${dictMatch[0]}; globalThis.__t = { evTranslate, EV_CUR_TR };`, ctx);
  const { evTranslate, EV_CUR_TR } = ctx.__t;
  // Tam ifade eşleşmeleri
  assert.equal(evTranslate('Non-Farm Payrolls'), 'Tarım Dışı İstihdam');
  assert.equal(evTranslate('Unemployment Rate'), 'İşsizlik Oranı');
  assert.equal(evTranslate('Initial Jobless Claims'), 'İlk İşsizlik Başvuruları');
  assert.equal(evTranslate('Core CPI (YoY)'), 'Çekirdek TÜFE (Yıllık)');
  assert.equal(evTranslate('Fed Interest Rate Decision'), 'Fed Faiz Kararı');
  assert.equal(evTranslate('EIA Crude Oil Inventories'), 'EIA Ham Petrol Stokları');
  // Kelime-bazlı parçalı çeviri (kompozisyon)
  assert.equal(evTranslate('Dallas Fed Manufacturing Index (MoM)'), 'Dallas Fed İmalat Endeksi (Aylık)');
  assert.equal(evTranslate('10-Year Treasury Bond Auction'), '10 Yıllık Hazine Tahvil İhalesi');
  assert.equal(evTranslate('BoC Monetary Policy Statement'), 'Kanada MB (BoC) Para Politikası Açıklaması');
  assert.equal(evTranslate('Industrial Production Prelim s.a.'), 'Sanayi Üretimi Öncü (Mevsimsellikten Arındırılmış)');
  // Bilinmeyen özel isim korunur, bilinen ekler çevrilir
  assert.equal(evTranslate('Kanto Regional Survey'), 'Kanto Bölgesel Anketi');
  assert.equal(evTranslate('ZetaXyz'), 'ZetaXyz');
  // Para birimi -> ülke
  assert.equal(EV_CUR_TR.USD, 'ABD');
  assert.equal(EV_CUR_TR.EUR, 'Euro Bölgesi');
  assert.equal(EV_CUR_TR.TRY, 'Türkiye');
});

function loadCatalog() {
  const catSrc = fs.readFileSync(path.join(rootDir, 'js/portfoy-catalog.js'), 'utf8');
  const store = new Map();
  const win = {
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k)
    }
  };
  const ctx = vm.createContext({
    window: win,
    Event: class { constructor(type) { this.type = type; } },
    Math, Date, Number, String, Array, Object, Set, Map, JSON, RegExp, Error, Promise
  });
  vm.runInContext(catSrc, ctx);
  return win.PortfoyCatalog;
}

test('13. Katalog ayrıştırma: BIST pykap JSON + ABD nasdaqlisted/otherlisted.txt', () => {
  const cat = loadCatalog();
  const bist = cat.parseBistJson([
    { ticker: 'THYAO', name: 'TÜRK HAVA YOLLARI A.O.' },
    { ticker: 'SASA', name: 'SASA POLYESTER SANAYİ A.Ş.' },
    { ticker: 'THYAO', name: 'DUPLICATE' }
  ]);
  assert.equal(bist.length, 2);
  assert.equal(bist[0].sym, 'THYAO');
  assert.equal(bist[0].mkt, 'BIST');
  assert.equal(bist[0].cur, 'TRY');

  const nasdaqTxt = [
    'Symbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares',
    'AAPL|Apple Inc. - Common Stock|Q|N|N|100|N|N',
    'ZTST|Test Stock|Q|Y|N|100|N|N',
    'File Creation Time: 1230202619:01|||||||'
  ].join('\n');
  const us1 = cat.parseNasdaqTxt(nasdaqTxt, false);
  assert.equal(us1.length, 1);
  assert.equal(us1[0].sym, 'AAPL');
  assert.equal(us1[0].mkt, 'ABD');

  const otherTxt = [
    'ACT Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue|NASDAQ Symbol',
    'SPY|SPDR S&P 500 ETF Trust|P|SPY|Y|100|N|SPY',
    'OTST|Test Other|N|OTST|N|100|Y|OTST'
  ].join('\n');
  const us2 = cat.parseNasdaqTxt(otherTxt, true);
  assert.equal(us2.length, 1);
  assert.equal(us2[0].sym, 'SPY');
  assert.equal(us2[0].cur, 'USD');
});

test('14. TR karakter normalize arama (<10ms, İ/ı, ş, ğ, ü, ö, ç)', () => {
  const cat = loadCatalog();
  assert.equal(cat.trNorm('İSTANBUL Şişecam ĞÜÖÇ'), 'istanbul sisecam guoc');
  const list = cat.parseBistJson([
    { ticker: 'THYAO', name: 'TÜRK HAVA YOLLARI A.O.' },
    { ticker: 'SISE', name: 'TÜRKİYE ŞİŞE VE CAM FABRİKALARI A.Ş.' },
    { ticker: 'BIMAS', name: 'BİM BİRLEŞİK MAĞAZALAR A.Ş.' }
  ]);
  const t0 = Date.now();
  const h1 = cat.searchCatalog('sise', list, 'BIST', 5);
  const h2 = cat.searchCatalog('magazalar', list, 'BIST', 5);
  const h3 = cat.searchCatalog('turk hava', list, 'BIST', 5);
  assert.ok(Date.now() - t0 < 50);
  assert.equal(h1[0].sym, 'SISE');
  assert.equal(h2[0].sym, 'BIMAS');
  assert.equal(h3[0].sym, 'THYAO');
});

test('15. Autocomplete setSymSelection: mkt2 change clearLower çağırsa bile BIST THYAO ve ABD AAPL alanları tam dolar', () => {
  const cat = loadCatalog();
  const makeEl = (val = '') => {
    const listeners = {};
    return {
      value: val,
      dataset: {},
      addEventListener: (ev, fn) => { (listeners[ev] ||= []).push(fn); },
      dispatchEvent: (ev) => { (listeners[ev.type] || []).forEach(fn => fn(ev)); }
    };
  };
  const symIn = makeEl('thy');
  const mktSel = makeEl('ABD');
  const curSel = makeEl('USD');
  let inputFired = 0;
  // index.html'deki gerçek davranış: #mkt2 change olayı #sym'yi temizler!
  mktSel.addEventListener('change', () => { symIn.value = ''; curSel.value = mktSel.value === 'BIST' ? 'TRY' : 'USD'; });
  symIn.addEventListener('input', () => { inputFired++; });

  const EventCtor = class { constructor(type) { this.type = type; } };
  globalThis.Event = EventCtor;

  // BIST THYAO seçimi
  cat.setSymSelection({ symIn, mktSel, curSel }, { sym: 'THYAO', mkt: 'BIST', cur: 'TRY', name: 'TÜRK HAVA YOLLARI A.O.' });
  assert.equal(symIn.value, 'THYAO');
  assert.equal(mktSel.value, 'BIST');
  assert.equal(curSel.value, 'TRY');
  assert.equal(symIn.dataset.selectedSym, 'THYAO');
  assert.ok(inputFired >= 1);

  // ABD AAPL seçimi
  cat.setSymSelection({ symIn, mktSel, curSel }, { sym: 'AAPL', mkt: 'ABD', cur: 'USD', name: 'Apple Inc.' });
  assert.equal(symIn.value, 'AAPL');
  assert.equal(mktSel.value, 'ABD');
  assert.equal(curSel.value, 'USD');
  assert.equal(symIn.dataset.selectedSym, 'AAPL');
});

test('16. Manuel fiyat override kaldırıldı: eski portfoy_price_override yok sayılır, otomatik fiyat döner', () => {
  const cat = loadCatalog();
  assert.equal(cat.getOverride, undefined);
  assert.equal(cat.setOverride, undefined);
  const code = `
    const window = { PortfoyCatalog: __cat };
    const mk = () => 'BIST';
    const fx = () => 1;
    const prices = { THYAO: { price: 310 } };
    ${extractFn(mainJs, 'priceOf')}
    globalThis.__p = priceOf({ sym: 'THYAO' });
  `;
  const ctx = vm.createContext({ __cat: cat });
  vm.runInContext(code, ctx);
  assert.equal(ctx.__p, 310);
});

test('17. Avrupa kataloğu, uzantıdan pazar algılama (.DE/.PA/.AS/.L/.SW) ve bilinmeyen sembolde ABD zorlamaması', () => {
  const cat = loadCatalog();
  const eu = cat.getEuSeedCatalog();
  assert.ok(eu.length >= 60);
  // Avrupa araması: SAP ve ASML eşleşir
  const hSap = cat.searchCatalog('SAP', eu, 'Avrupa', 5);
  assert.equal(hSap[0].sym, 'SAP.DE');
  assert.equal(hSap[0].mkt, 'Avrupa');
  const hAsml = cat.searchCatalog('ASML', eu, 'Avrupa', 5);
  assert.equal(hAsml[0].sym, 'ASML.AS');

  // Uzantı algılama
  assert.equal(cat.inferMarketFromSuffix('SIE.DE').mkt, 'Avrupa');
  assert.equal(cat.inferMarketFromSuffix('MC.PA').cur, 'EUR');
  assert.equal(cat.inferMarketFromSuffix('AZN.L').exchange, 'LSE');
  assert.equal(cat.inferMarketFromSuffix('NESN.SW').mkt, 'Avrupa');
  assert.equal(cat.inferMarketFromSuffix('UNKNOWN'), null);

  // Bilinmeyen sembol seçilince kullanıcı pazarı korunur (ABD'ye zorlanmaz)
  const makeEl = (val = '') => {
    const l = {};
    return {
      value: val, dataset: {},
      addEventListener: (e, fn) => { (l[e] ||= []).push(fn); },
      dispatchEvent: (e) => { (l[e.type] || []).forEach(fn => fn(e)); }
    };
  };
  const symIn = makeEl(''), mktSel = makeEl('BIST'), curSel = makeEl('TRY');
  cat.setSymSelection({ symIn, mktSel, curSel }, { sym: 'SAP.DE' });
  assert.equal(symIn.value, 'SAP.DE');
  assert.equal(mktSel.value, 'Avrupa');
  assert.equal(curSel.value, 'EUR');

  mktSel.value = 'BIST'; curSel.value = 'TRY';
  cat.setSymSelection({ symIn, mktSel, curSel }, { sym: 'YENIHA' });
  assert.equal(symIn.value, 'YENIHA');
  assert.equal(mktSel.value, 'BIST'); // ABD'ye zorlanmadı!

  // Veri Kalitesi Paneli kaldırıldı
  assert.equal(cat.renderQualityPanel, undefined);
  assert.equal(cat.stalenessBadge, undefined);
});

test('18. saveTrade() QA doğrulaması: global parseDec, sıfır fiyat reddi ve gelecek tarih engeli', () => {
  assert.match(mainJs, /function parseDec\(v\)/);
  assert.match(mainJs, /if \(date > today\(\)\) return msg\('İşlem tarihi bugünden ileri olamaz', 1\);/);
  assert.match(mainJs, /if \(\(!isBo && !cashOp && !\(price > 0\)\) \|\| !\(price >= 0\) \|\| price > 1e12\)/);
  assert.doesNotMatch(mainJs, /renderQualityPanel/);
  // Android WebView virgül girişi için #qty ve #prc type="text" inputmode="decimal" olmalı
  assert.match(html, /<input id="qty" type="text" inputmode="decimal"/);
  assert.match(html, /<input id="prc" type="text" inputmode="decimal"/);
  assert.match(mainJs, /maximumFractionDigits:\s*8/);
});

test('19. Ondalık lot/fiyat: parseDec (virgül/nokta, 6-8 hane) ve kesirli AAPL/THYAO alım doğrulaması', () => {
  const { calc } = loadMathHelpers();
  const fnMatch = mainJs.match(/function parseDec\(v\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fnMatch, 'parseDec fonksiyonu bulunmalı');
  const parseDec = new Function(`${fnMatch[0]}; return parseDec;`)();

  // Temel virgül ve nokta ondalık ayrıştırma (6-8 basamak hassasiyet)
  assert.equal(parseDec('0,484838'), 0.484838);
  assert.equal(parseDec('0.484838'), 0.484838);
  assert.equal(parseDec('0,12345678'), 0.12345678);
  assert.equal(parseDec('12,5'), 12.5);
  assert.equal(parseDec('1.250,75'), 1250.75);
  assert.equal(parseDec('1,250.75'), 1250.75);
  assert.ok(Number.isNaN(parseDec('')));
  assert.ok(Number.isNaN(parseDec('12abc')));
  assert.ok(Number.isNaN(parseDec('1,2,3')));

  // saveTrade miktar/fiyat doğrulama kuralı simülasyonu
  const validateLot = (qtyStr, prcStr) => {
    const qty = parseDec(qtyStr);
    const price = parseDec(prcStr);
    if (!(qty > 0) || qty > 1e12) return { ok: false, err: 'qty' };
    if (!(price > 0) || price > 1e12) return { ok: false, err: 'price' };
    return { ok: true, qty, price };
  };

  // ABD AAPL 0,484838 lot alımı + FIFO calc() hassasiyeti
  const aapl = validateLot('0,484838', '225,50');
  assert.equal(aapl.ok, true);
  assert.equal(aapl.qty, 0.484838);
  assert.equal(aapl.price, 225.5);
  const aaplPos = calc([{ id: '1', sym: 'AAPL', cur: 'USD', side: 'buy', qty: aapl.qty, price: aapl.price, comm: 0, date: '2026-12-30' }]).AAPL;
  assert.equal(aaplPos.qty, 0.484838);

  // TR BIST THYAO 10,5 lot alımı
  const thyao = validateLot('10,5', '310,25');
  assert.equal(thyao.ok, true);
  assert.equal(thyao.qty, 10.5);
  assert.equal(thyao.price, 310.25);
  const thyaoPos = calc([{ id: '2', sym: 'THYAO', cur: 'TRY', side: 'buy', qty: thyao.qty, price: thyao.price, comm: 0, date: '2026-12-30' }]).THYAO;
  assert.equal(thyaoPos.qty, 10.5);

  // 0, negatif ve aşırı değerler reddedilir
  assert.equal(validateLot('0', '100').ok, false);
  assert.equal(validateLot('0,0', '100').ok, false);
  assert.equal(validateLot('-0,5', '100').ok, false);
  assert.equal(validateLot('1000000000001', '100').ok, false);
  assert.equal(validateLot('1', '0').ok, false);
});

test('20. v88 UI: Ayarlarda Hisse Kataloğu paneli yok, Pazar yanındaki ↻ butonu güncellemeyi ve toast mesajını tetikler', async () => {
  const catSrc = fs.readFileSync(path.join(rootDir, 'js/portfoy-catalog.js'), 'utf8');
  assert.doesNotMatch(catSrc, /injectSettingsPanels|pfCatalogCard|pfCatRefreshBtn|pfCatStatus/);
  assert.match(html, /class="pf-mkt-row"[\s\S]*class="pf-mkt-lbl"[\s\S]*id="mkt2"[\s\S]*id="pfMktRefreshBtn"[\s\S]*aria-label="Hisse listesini güncelle"/);

  const cat = loadCatalog();
  let calls = 0;
  const toasts = [];
  const listeners = {};
  const clsSet = new Set();
  const fakeBtn = {
    disabled: false,
    dataset: {},
    classList: { add: c => clsSet.add(c), remove: c => clsSet.delete(c) },
    addEventListener: (ev, fn) => { (listeners[ev] ||= []).push(fn); }
  };
  cat.attachMarketRefreshButton(fakeBtn, {
    updateFn: async () => {
      calls++;
      assert.equal(fakeBtn.disabled, true);
      assert.equal(clsSet.has('is-spinning'), true);
      return { items: new Array(1200), bistCount: 800, usCount: 330, errors: [] };
    },
    toastFn: (msgText, bad) => toasts.push({ msgText, bad })
  });
  await listeners.click[0]();
  assert.equal(calls, 1);
  assert.equal(fakeBtn.disabled, false);
  assert.equal(clsSet.has('is-spinning'), false);
  assert.equal(toasts[0].msgText, 'Hisse listesi güncellendi — 1200 sembol');
  assert.equal(toasts[0].bad, false);

  // Hata durumunda önbellek mesajı
  const errToasts = [];
  const listeners2 = {};
  const fakeBtn2 = {
    disabled: false,
    dataset: {},
    classList: { add: () => {}, remove: () => {} },
    addEventListener: (ev, fn) => { (listeners2[ev] ||= []).push(fn); }
  };
  cat.attachMarketRefreshButton(fakeBtn2, {
    updateFn: async () => ({ items: new Array(70), bistCount: 0, usCount: 0, errors: ['bist', 'us'] }),
    toastFn: (msgText, bad) => errToasts.push({ msgText, bad })
  });
  await listeners2.click[0]();
  assert.equal(errToasts[0].msgText, 'Güncellenemedi, önbellek kullanılıyor');
  assert.equal(errToasts[0].bad, true);
});

function loadAdvanced() {
  const src = fs.readFileSync(path.join(rootDir, 'js/portfoy-advanced.js'), 'utf8');
  const store = new Map();
  const win = {
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k)
    }
  };
  const ctx = vm.createContext({
    window: win,
    globalThis: win,
    localStorage: win.localStorage,
    Math, Date, Number, String, Array, Object, JSON, RegExp, Error, Map, Set, console
  });
  vm.runInContext(src, ctx);
  return { adv: win.PortfoyAdvanced, store };
}

test('21. P1 Reel Getiri: TÜFE/USD/Altın formülü, TCMB/WB/Yahoo ayrıştırıcıları, eski manuel kart yok', () => {
  const { adv } = loadAdvanced();
  // Eski manuel TÜFE kartı kaldırıldı
  assert.doesNotMatch(guardSrc, /injectP1AnalyticsCard|pfP1RealCard|pfCpiPct/);

  // Formül: (1+0.50)/(1+0.25)-1 = +20%
  assert.ok(Math.abs(adv.realReturnFormula(50, 25) - 20) < 1e-9);
  const rr = adv.computeRealReturns(50, { cpiPct: 25, usdPct: 20, goldPct: 50, delayed: true });
  assert.equal(rr.insufficient, false);
  assert.equal(rr.delayed, true);
  assert.ok(Math.abs(rr.cpiReal - 20) < 1e-9);
  assert.ok(Math.abs(rr.usdReal - 25) < 1e-9);
  assert.ok(Math.abs(rr.goldReal - 0) < 1e-9);

  // Yetersiz veri: sessiz 0 dönmez
  const empty = adv.computeRealReturns(null, null);
  assert.equal(empty.insufficient, true);
  assert.equal(empty.cpiReal, null);

  // TCMB HTML + World Bank JSON + Yahoo chart ayrıştırma
  const tcmb = adv.parseTcmbTufeHtml('<table><tr><td>11-2026</td><td>31,07</td><td>1,25</td></tr></table>');
  assert.equal(tcmb.date, '11-2026');
  assert.equal(tcmb.cpiPct, 31.07);
  const wb = adv.parseWorldBankCpiJson([{}, [{ date: '2025', value: 34.5 }]]);
  assert.equal(wb.cpiPct, 34.5);
  const yh = adv.parseYahooChartSeries({ chart: { result: [{ indicators: { quote: [{ close: [30, 33, 36] }] } }] } });
  assert.ok(Math.abs(yh.changePct - 20) < 1e-9);
});

test('22. P1 VaR/CVaR (tarihsel) ve HHI çeşitlendirme skoru', () => {
  const { adv } = loadAdvanced();
  // Bilinen 20 günlük seri: en kötü 2 gün -0.10 ve -0.05, diğer 18 gün +0.01
  const series = [-0.10, -0.05, ...new Array(18).fill(0.01)];
  const v = adv.computeHistoricalVaR(series, 20);
  assert.equal(v.insufficient, false);
  assert.ok(Math.abs(v.var95 - 10) < 1e-9);
  assert.ok(Math.abs(v.cvar95 - 10) < 1e-9);
  assert.ok(v.cvar95 >= v.var95);
  assert.equal(adv.computeHistoricalVaR([-0.01, 0.02], 20).insufficient, true);

  // HHI: tek varlık = 1.0, 10 eşit varlık = 0.1
  const h1 = adv.computeHHI([1000]);
  assert.ok(Math.abs(h1.hhi - 1) < 1e-9);
  const h10 = adv.computeHHI(new Array(10).fill(100));
  assert.ok(Math.abs(h10.hhi - 0.1) < 1e-9);
  assert.ok(Math.abs(h10.effectiveN - 10) < 1e-9);
  assert.equal(adv.computeHHI([]).insufficient, true);
});

test('23. P1 Bileşen Risk Katkısı (MRC): toplamı ≈ %100 ve yetersiz veri kontrolü', () => {
  const { adv } = loadAdvanced();
  const rA = Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? 0.02 : -0.015));
  const rB = Array.from({ length: 30 }, (_, i) => (i % 3 === 0 ? -0.01 : 0.008));
  const rC = Array.from({ length: 30 }, (_, i) => (i % 4 === 0 ? 0.03 : -0.005));
  const res = adv.computeRiskContributions([
    { sym: 'THYAO', weight: 0.5, returns: rA },
    { sym: 'AAPL', weight: 0.3, returns: rB },
    { sym: 'GRAM', weight: 0.2, returns: rC }
  ], 20);
  assert.equal(res.insufficient, false);
  const sumPct = res.items.reduce((s, x) => s + x.contribPct, 0);
  assert.ok(Math.abs(sumPct - 100) < 1e-6, `Risk katkısı toplamı 100 olmalı, gelen: ${sumPct}`);
  assert.equal(adv.computeRiskContributions([{ sym: 'X', weight: 1, returns: [0.01, 0.02] }], 20).insufficient, true);
});

test('24. v90 kaldırma doğrulaması: Rebalancing, Senaryo/Temettü ve Planlama KAP Temettü Bildirimleri yok, Reel Getiri & Risk korunuyor', () => {
  const { adv } = loadAdvanced();
  const advSrc = fs.readFileSync(path.join(rootDir, 'js/portfoy-advanced.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(rootDir, 'css/portfoy-ux.css'), 'utf8');

  // Rebalancing ve Senaryo/Temettü kaldırıldı
  assert.equal(adv.computeRebalancing, undefined);
  assert.equal(adv.loadTargetAlloc, undefined);
  assert.equal(adv.saveTargetAlloc, undefined);
  assert.equal(adv.computeDividendProjection, undefined);
  assert.equal(adv.simulateMacroShock, undefined);
  assert.doesNotMatch(advSrc, /portfoy_target_alloc|pfAdvRebalCard|pfAdvScenCard|pfShockOut/);
  assert.doesNotMatch(cssSrc, /pf-rebal-|pf-shock-/);

  // Planlama KAP Temettü Bildirimleri kaldırıldı; ana KAP sekmesi (#t-kap) korundu
  assert.doesNotMatch(mainJs, /dvIsKapDiv|divKapAll|KAP Temettü Bildirimleri|dvKapTog|data-dvkid/);
  assert.match(html, /id="t-kap"/);

  // Korunanlar: Reel Getiri & Risk
  assert.equal(typeof adv.computeRealReturns, 'function');
  assert.equal(typeof adv.computeHistoricalVaR, 'function');
  assert.equal(typeof adv.computeRiskContributions, 'function');
  assert.equal(typeof adv.computeHHI, 'function');
});

test('25. aiAskGemini(): 503/429 geçici hatada retry + yedek modele geçiş ve net Türkçe yoğunluk mesajı', async () => {
  const aiDefMatch = mainJs.match(/const AI_FALLBACK_MODELS = \[[^\]]+\];/);
  assert.ok(aiDefMatch);
  const fnSrc = extractFn(mainJs, 'aiAskGemini');
  const buildRunner = (fetchMock) => {
    const code = `
      ${aiDefMatch[0]}
      const aiSetCfg = () => {};
      async ${fnSrc}
      globalThis.__run = aiAskGemini;
    `;
    const ctx = vm.createContext({
      fetch: fetchMock,
      AbortController: globalThis.AbortController,
      setTimeout,
      clearTimeout,
      encodeURIComponent,
      JSON, Set, Array, Error, Promise
    });
    vm.runInContext(code, ctx);
    return ctx.__run;
  };

  // Senaryo 1: ilk model 2 kez 503 verir, yedek model 200 döner
  const calls = [];
  const runOk = buildRunner(async (url) => {
    calls.push(url);
    if (calls.length <= 2) return { ok: false, status: 503 };
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: 'Yedek model yanıtı' }] } }] }) };
  });
  const txt = await runOk({ test: 1 }, { key: 'k', model: 'gemini-flash-latest' }, 0);
  assert.equal(txt, 'Yedek model yanıtı');
  assert.equal(calls.length, 3);
  assert.match(calls[0], /gemini-flash-latest/);
  assert.match(calls[1], /gemini-flash-latest/);
  assert.match(calls[2], /gemini-flash-lite-latest/);

  // Senaryo 2: tüm modeller 503 döner -> ham 503 kodu yerine kullanıcı dostu Türkçe mesaj
  const runFail = buildRunner(async () => ({ ok: false, status: 503 }));
  await assert.rejects(
    () => runFail({ test: 1 }, { key: 'k', model: 'gemini-flash-latest' }, 0),
    /Gemini sunucuları geçici olarak yoğun, lütfen birkaç dakika sonra tekrar deneyin\./
  );
});

test('26. v91 Analiz Özet başlığı, üst yerleşim, Risk Katkısı mini-bar ve yetersiz veri durumu', () => {
  const advSrc = fs.readFileSync(path.join(rootDir, 'js/portfoy-advanced.js'), 'utf8');
  assert.match(advSrc, /container\.prepend\(host\)/);
  assert.match(advSrc, /<h3 class="pf-adv-sec-title">Özet<\/h3>/);
  assert.match(advSrc, /class="pf-mrc-list"/);
  assert.match(advSrc, /Yetersiz veri \(&lt;20 gün\)/);
  assert.match(advSrc, /aria-label="A4 PDF olarak yazdır"/);
});

test('27. v92 UX: Hızlı Başlangıç onboarding ve Ayarlar Rehberi Göster kaldırıldı; 44px hedefler, boş durumlar ve reduced-motion korunuyor', () => {
  const gSrc = fs.readFileSync(path.join(rootDir, 'js/portfoy-guard.js'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(rootDir, 'css/portfoy-ux.css'), 'utf8');

  // Onboarding, Rehberi Göster ve sabit v77 sürüm etiketi tamamen kaldırıldı
  assert.doesNotMatch(gSrc, /enhanceOnboarding|showOnboarding|bindReopenOnboarding|pfOnboardCard|pfOnboardClose|portfoy_onboard_done/);
  assert.doesNotMatch(html, /pfReopenOnboardBtn|Rehberi Göster|Hızlı Başlangıç|id="appVer"|>v77</);
  assert.doesNotMatch(cssSrc, /\.pf-onboard/);
  assert.equal(guard.showOnboarding, undefined);

  // 44px dokunma hedefleri ve reduced-motion korunuyor
  assert.match(cssSrc, /\.pf-mkt-refresh[\s\S]*min-width:\s*44px[\s\S]*min-height:\s*44px/);
  assert.match(cssSrc, /\.pf-adv-mini-btn[\s\S]*min-height:\s*44px/);
  assert.match(cssSrc, /prefers-reduced-motion:\s*reduce/);

  // Yönlendirici boş durum metinleri korunuyor
  assert.match(mainJs, /Al\/Sat sekmesinden ilk işlemini ekleyebilirsin/);
  assert.match(mainJs, /Harita için Al\/Sat sekmesinden en az bir pozisyon ekle/);
});

test('28. v94 Local-First: Google Sheets ve GitHub eşitleme tamamen kaldırıldı', () => {
  const gSrc = fs.readFileSync(path.join(rootDir, 'js/portfoy-guard.js'), 'utf8');

  // Google Sheets tamamen yok
  assert.doesNotMatch(html, /id="sheet"|id="sheetBtn"|id="tplBtn"|id="kapTplBtn"|docs\.google\.com\/spreadsheets/);
  assert.doesNotMatch(mainJs, /gvizJSONP|sheetCandidates|getSheetTable|sheetUrl|GOOGLEFINANCE|saveSheet|copyTpl|copyKapTpl/);

  // GitHub eşitleme tamamen yok (portfoy_gh okuma/yazma yok)
  assert.doesNotMatch(html, /id="ghRepo"|id="ghTok"|id="ghEnc"|id="ghSave"|id="ghNow"|id="ghOff"|id="ghSt"|GitHub ile otomatik yedek/);
  assert.doesNotMatch(mainJs, /api\.github\.com|ghCfg|ghSetCfg|ghGet|ghPut|initSync|syncNow|GitHub ile eşit/);
  assert.doesNotMatch(gSrc, /portfoy_gh_enc|ENC_GH_KEY/);

  // Yerel yedekleme UI öne alındı
  assert.match(html, /<h3>Yerel Yedekleme<\/h3>[\s\S]*id="bakEncChk"[\s\S]*id="exJ"/);
});

test('29. v94 Yerel Yedekleme: düz ve şifreli JSON round-trip + Android Share Sheet', async () => {
  const raw = JSON.stringify({ trades: [{ sym: 'THYAO', side: 'buy', qty: 10, price: 300, date: '2026-12-30' }] });

  // 1) Düz JSON round-trip
  const plainOut = await guard.backup.encode(raw, { encrypt: false });
  assert.equal(plainOut, raw);
  const plainIn = await guard.backup.decode(plainOut, {});
  assert.equal(plainIn, raw);

  // 2) Şifreli JSON round-trip (mock AES-GCM encryptText/decryptText)
  const fakeEncrypt = async (s) => ({ iv: 'IV123', ct: Buffer.from(s, 'utf8').toString('base64') });
  const fakeDecrypt = async (iv, ct) => {
    assert.equal(iv, 'IV123');
    return Buffer.from(ct, 'base64').toString('utf8');
  };
  const encOut = await guard.backup.encode(raw, { encrypt: true, encryptText: fakeEncrypt });
  const encParsed = JSON.parse(encOut);
  assert.equal(encParsed.enc, 1);
  assert.equal(encParsed.iv, 'IV123');
  const decIn = await guard.backup.decode(encOut, { decryptText: fakeDecrypt });
  assert.equal(decIn, raw);

  // 3) Kasa kilitliyken şifreli yedek reddedilir
  await assert.rejects(() => guard.backup.encode(raw, { encrypt: true }), /PIN kasasını açınız/);
  await assert.rejects(() => guard.backup.decode(encOut, {}), /PIN kasasını açınız/);
});

test('30. v95 Fiyat eşleme (SHELL->SHEL), Tablo etiket temizliği ve otomatik KAP takip', () => {
  // 1) HTML & JS'te eski "Google Tablo" veya manuel KAP takip kartı kalmadı
  assert.doesNotMatch(html, /id="kapAl"|id="kapAlSave"|KAP Takip Listesi|Google Tablo/);
  assert.doesNotMatch(mainJs, /function kapAlUI|kapAlSave|Google Tablo/);

  // 2) YBUILT önceliği (SHELL -> SHEL) ve normPriceSrc
  assert.match(mainJs, /const YBUILT = \{[^}]*SHELL:\s*'SHEL'/);
  assert.match(mainJs, /const ySym = [\s\S]*?YBUILT\[sym\][\s\S]*?meta\[sym\]/);

  const normMatch = mainJs.match(/function normPriceSrc\(raw\)\s*\{[\s\S]*?\n\}/);
  assert.ok(normMatch, 'normPriceSrc fonksiyonu bulunamadı');
  const normPriceSrc = new Function('raw', normMatch[0].replace(/^function normPriceSrc\(raw\)\s*\{/, '').replace(/\}$/, ''));
  assert.equal(normPriceSrc('Tablo'), 'Önbellek');
  assert.equal(normPriceSrc('Google Tablo'), 'Önbellek');
  assert.equal(normPriceSrc('manual'), 'Manuel');
  assert.equal(normPriceSrc('Yahoo'), 'Yahoo');
  assert.equal(normPriceSrc(''), 'Önbellek');

  // 3) catalog getPriceMeta legacy Tablo normalizasyonu
  const catSrc = fs.readFileSync(path.join(rootDir, 'js/portfoy-catalog.js'), 'utf8');
  assert.match(catSrc, /tablo[\s\S]{0,80}Önbellek/i);

  // 4) syncKapWatchlist otomatik ekleme / sıfır pozisyonda çıkarma
  const syncMatch = mainJs.match(/function syncKapWatchlist\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(syncMatch, 'syncKapWatchlist fonksiyonu bulunamadı');
  const mockKap = { items: [{ id: '1', sym: 'THYAO' }, { id: '2', sym: 'ASELS' }] };
  let saved = 0;
  const ctx = vm.createContext({
    trades: [
      { id: 't1', date: '2026-01-05', sym: 'THYAO', side: 'buy', qty: 10, price: 300, market: 'BIST' },
      { id: 't2', date: '2026-01-05', sym: 'ASELS', side: 'buy', qty: 5, price: 80, market: 'BIST' },
      { id: 't3', date: '2026-01-06', sym: 'ASELS', side: 'sell', qty: 5, price: 85, market: 'BIST' },
      { id: 't4', date: '2026-01-06', sym: 'AAPL', side: 'buy', qty: 2, price: 200, market: 'ABD' }
    ],
    calc: () => ({
      THYAO: { sym: 'THYAO', qty: 10, market: 'BIST' },
      ASELS: { sym: 'ASELS', qty: 0, market: 'BIST' },
      AAPL: { sym: 'AAPL', qty: 2, market: 'ABD' }
    }),
    mk: s => s.market,
    kap: mockKap,
    kapSave: () => { saved++; },
    Set, Object, Array
  });
  vm.runInContext(syncMatch[0], ctx);
  const held = ctx.syncKapWatchlist();
  assert.deepEqual(held, ['THYAO']);
  assert.deepEqual(mockKap.items.map(x => x.sym), ['THYAO']);
  assert.equal(saved, 1);
  // Idempotent ikinci çağrı
  ctx.syncKapWatchlist();
  assert.equal(saved, 1);
});

test('31. v95 Gerçek WebCrypto AES-GCM sentetik yedek round-trip (düz + şifreli + hatalı PIN/bozuk JSON)', async () => {
  const { webcrypto } = await import('node:crypto');
  const subtle = webcrypto.subtle;

  async function deriveAesKey(pin, salt) {
    const base = await subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveKey']);
    return subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }
  const b64 = u8 => Buffer.from(u8).toString('base64');
  const unb64 = s => new Uint8Array(Buffer.from(s, 'base64'));

  const salt = webcrypto.getRandomValues(new Uint8Array(16));
  const goodKey = await deriveAesKey('246810', salt);
  const wrongKey = await deriveAesKey('999999', salt);

  const encryptText = async (plain) => {
    const iv = webcrypto.getRandomValues(new Uint8Array(12));
    const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, goodKey, new TextEncoder().encode(plain));
    return { iv: b64(iv), ct: b64(new Uint8Array(ct)) };
  };
  const decryptWith = (key) => async (iv, ct) => {
    const pt = await subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, key, unb64(ct));
    return new TextDecoder().decode(pt);
  };

  const syntheticPortfolio = {
    v: 95,
    trades: [
      { id: 'syn-1', date: '2026-02-10', sym: 'THYAO', side: 'buy', qty: 12.5, price: 312.4, market: 'BIST' },
      { id: 'syn-2', date: '2026-03-01', sym: 'AVGO', side: 'buy', qty: 0.484838, price: 393.69, market: 'ABD' }
    ],
    prices: { THYAO: { price: 325.1, src: 'Yahoo' }, AVGO: { price: 393.69, src: 'Yahoo' } }
  };
  const raw = JSON.stringify(syntheticPortfolio);

  // 1) Düz JSON round-trip sayısal eşitlik
  const plainOut = await guard.backup.encode(raw, { encrypt: false });
  const plainBack = JSON.parse(await guard.backup.decode(plainOut, {}));
  assert.equal(plainBack.trades.length, 2);
  assert.equal(plainBack.trades[1].qty, 0.484838);
  assert.equal(plainBack.prices.AVGO.price, 393.69);

  // 2) Gerçek AES-GCM-256 şifreli round-trip
  const encOut = await guard.backup.encode(raw, { encrypt: true, encryptText });
  const env = JSON.parse(encOut);
  assert.equal(env.enc, 1);
  assert.ok(env.iv && env.ct);
  assert.doesNotMatch(encOut, /THYAO|AVGO|393\.69/);
  const decRaw = await guard.backup.decode(encOut, { decryptText: decryptWith(goodKey) });
  assert.deepEqual(JSON.parse(decRaw), syntheticPortfolio);

  // 3) Yanlış PIN ile çözme reddedilir
  await assert.rejects(() => guard.backup.decode(encOut, { decryptText: decryptWith(wrongKey) }));

  // 4) Kasa kilitliyken şifreli yedek reddedilir
  await assert.rejects(() => guard.backup.decode(encOut, {}), /PIN kasasını açınız/);

  // 5) Bozuk JSON şifre zarfı reddedilir
  await assert.rejects(() => guard.backup.decode('{"enc":1,"iv":"BAD","ct":"BAD"}', { decryptText: decryptWith(goodKey) }));
});

test('32. v95 Google Drive appDataFolder (portfoy-drive.js): varsayılan kapalı 0 ağ çağrısı + mock bağlan/yedekle/geri yükle/kes', async () => {
  const driveSrc = fs.readFileSync(path.join(rootDir, 'js/portfoy-drive.js'), 'utf8');
  const store = new Map();
  let fetchCalls = 0;
  const uploaded = { body: '', url: '', method: '' };
  const mockFetch = async (url, init = {}) => {
    fetchCalls++;
    const u = String(url);
    if (u.includes('/drive/v3/files?spaces=appDataFolder')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ files: uploaded.body ? [{ id: 'file-1', name: 'portfoy-backup.json' }] : [] })
      };
    }
    if (u.includes('/upload/drive/v3/files')) {
      uploaded.url = u;
      uploaded.method = init.method || 'POST';
      uploaded.body = String(init.body || '');
      return { ok: true, status: 200, json: async () => ({ id: 'file-1' }) };
    }
    if (u.includes('/drive/v3/files/file-1?alt=media')) {
      // Multipart gövdeden son JSON parçasını çıkar
      const parts = uploaded.body.split('\r\n\r\n');
      const payload = parts[parts.length - 1].replace(/\r\n--portfoy_drv_[\s\S]*$/, '');
      return { ok: true, status: 200, text: async () => payload };
    }
    return { ok: false, status: 404, text: async () => '' };
  };

  const win = {
    PortfoyGuard: guard,
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k)
    },
    fetch: mockFetch
  };
  const ctx = vm.createContext({
    window: win,
    globalThis: win,
    localStorage: win.localStorage,
    fetch: mockFetch,
    encodeURIComponent, Date, Object, JSON, Error, String, Boolean, console
  });
  vm.runInContext(driveSrc, ctx);
  const drv = win.PortfoyDrive;

  // 1) Varsayılan kapalı: 0 ağ çağrısı
  assert.equal(drv.isConnected(), false);
  assert.equal(drv.DRIVE_SCOPE, 'https://www.googleapis.com/auth/drive.appdata');
  assert.equal(fetchCalls, 0);

  // 2) Mock OAuth ile bağlan
  const mockAuth = {
    signIn: async () => ({ authentication: { accessToken: 'tok-test-123' }, email: 'test@example.com' }),
    signOut: async () => {}
  };
  const conn = await drv.connect({ authProvider: mockAuth, clientId: 'test-client-id' });
  assert.equal(conn.connected, true);
  assert.equal(drv.isConnected(), true);
  assert.equal(fetchCalls, 0);

  // 3) Şifreli yedekle -> appDataFolder
  const raw = JSON.stringify({ trades: [{ sym: 'THYAO', qty: 5, price: 300 }] });
  const fakeEnc = async s => ({ iv: 'IV_DRV', ct: Buffer.from(s, 'utf8').toString('base64') });
  const fakeDec = async (iv, ct) => {
    assert.equal(iv, 'IV_DRV');
    return Buffer.from(ct, 'base64').toString('utf8');
  };
  const bak = await drv.backupToDrive(raw, { encrypt: true, encryptText: fakeEnc, fetchFn: mockFetch });
  assert.equal(bak.ok, true);
  assert.equal(bak.encrypted, true);
  assert.match(uploaded.body, /"parents":\["appDataFolder"\]/);
  assert.ok(fetchCalls >= 2);

  // 4) Drive'dan geri yükle + şifre çöz
  const restored = await drv.restoreFromDrive({ decryptText: fakeDec, fetchFn: mockFetch });
  assert.equal(restored, raw);

  // 5) Bağlantıyı kes -> durum ve token temizlenir
  await drv.disconnect();
  assert.equal(drv.isConnected(), false);
  assert.equal(store.get(drv.TOKEN_KEY), undefined);
});

test('33. v96 Google Drive Android OAuth Client ID, SocialLogin lazy init/login/logout, pre-restore snapshot ve build-apk.yml', async () => {
  const driveSrc = fs.readFileSync(path.join(rootDir, 'js/portfoy-drive.js'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const wf = fs.readFileSync(path.join(rootDir, '.github/workflows/build-apk.yml'), 'utf8');

  // 1) Paket ve Android workflow doğrulaması (Web OAuth Client ID — 28444 koruması)
  const WEB_CLIENT_ID = '129294410434-lq4236bpo0540u2vcrt7viagm4ac95ni.apps.googleusercontent.com';
  const ANDROID_CLIENT_ID = '129294410434-u519c07fjr8o028glakdo8o5oeoqf8q0.apps.googleusercontent.com';
  assert.ok(pkg.dependencies['@capgo/capacitor-social-login'], 'capacitor-social-login bağımlılığı olmalı');
  assert.match(wf, /ModifiedMainActivityForSocialLoginPlugin/);
  assert.match(wf, /handleGoogleLoginIntent/);
  assert.ok(wf.includes(WEB_CLIENT_ID), 'build-apk.yml default_web_client_id Web Client ID olmalı');
  assert.ok(!driveSrc.includes(ANDROID_CLIENT_ID), 'Android Client ID webClientId olarak kullanılmamalı');
  assert.doesNotMatch(driveSrc, /GOCSPX-|client_secret/i);

  // 2) SocialLogin lazy initialize + login + logout mock testi
  const store = new Map();
  let initCalls = 0, loginCalls = 0, logoutCalls = 0;
  let capturedInit = null, capturedLogin = null;
  const mockSocial = {
    initialize: async (cfg) => { initCalls++; capturedInit = cfg; },
    login: async (req) => {
      loginCalls++;
      capturedLogin = req;
      return { result: { accessToken: { token: 'sl-tok-99' }, profile: { email: 'user@gmail.com' } } };
    },
    logout: async () => { logoutCalls++; }
  };

  const win = {
    PortfoyGuard: guard,
    Capacitor: { Plugins: { SocialLogin: mockSocial } },
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k)
    }
  };
  const ctx = vm.createContext({
    window: win,
    globalThis: win,
    localStorage: win.localStorage,
    encodeURIComponent, Date, Object, JSON, Error, String, Boolean, console
  });
  vm.runInContext(driveSrc, ctx);
  const drv = win.PortfoyDrive;

  // Açılışta 0 çağrı ve varsayılan Web Client ID yüklü
  assert.equal(drv.getClientId(), WEB_CLIENT_ID);
  assert.notEqual(drv.getClientId(), ANDROID_CLIENT_ID);
  assert.equal(initCalls, 0);
  assert.equal(loginCalls, 0);

  // Bağlan -> lazy initialize + Web Client ID + drive.appdata scope
  const meta = await drv.connect();
  assert.equal(initCalls, 1);
  assert.equal(loginCalls, 1);
  assert.equal(capturedInit.google.webClientId, WEB_CLIENT_ID);
  assert.deepEqual(Array.from(capturedLogin.options.scopes), ['https://www.googleapis.com/auth/drive.appdata']);
  assert.equal(meta.connected, true);
  assert.equal(meta.email, 'user@gmail.com');

  // Pre-restore snapshot anahtarı oluşur
  const snapKey = drv.createPreRestoreSnapshot('{"trades":[{"sym":"THYAO"}]}');
  assert.match(snapKey, /^portfoy_backup_pre_drive_/);
  assert.equal(store.get(snapKey), '{"trades":[{"sym":"THYAO"}]}');

  // Bağlantıyı kes -> logout çağrılır
  await drv.disconnect();
  assert.equal(logoutCalls, 1);
  assert.equal(drv.isConnected(), false);
});

test('34. v96 KAP sessiz önbellek / manuel hata bannerı ve heroErr önbellek vs alınamadı ayrımı', () => {
  // 1) KAP: manual flag + hasFreshCache koruması
  assert.match(mainJs, /async function kapDirect\(manual = false\)/);
  assert.match(mainJs, /const hasFreshCache = !!\(kap && Array\.isArray\(kap\.items\)/);
  assert.match(mainJs, /if \(manual \|\| !hasFreshCache\)/);
  assert.match(mainJs, /kapRefBtn'\)\?\.addEventListener\('click', \(\) => kapDirect\(true\)\)/);
  assert.doesNotMatch(mainJs, /Ayarlar → KAP’tan kısa ad ekle/);

  // 2) heroErr: önbellekte fiyatı olan semboller "önbellekten gösteriliyor", olmayanlar "canlı fiyat yok" ("alınamadı" yok)
  const heroInfoMatch = mainJs.match(/function heroErrInfo\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(heroInfoMatch, 'heroErrInfo fonksiyonu bulunamadı');
  const runHero = (fail, pricesObj) => {
    const ctx = vm.createContext({
      LASTERR: { fail, dbg: [] },
      HERR_OPEN: false,
      prices: pricesObj,
      esc: s => String(s),
      Date, String, RegExp
    });
    vm.runInContext(heroInfoMatch[0], ctx);
    return ctx.heroErrInfo();
  };

  // Tümü önbellekten: missingCount = 0, "alınamadı" yok
  const hCached = runHero(['AVGO', 'SHELL'], {
    AVGO: { price: 393.69, at: Date.now() - 3600e3, src: 'Önbellek' },
    SHELL: { price: 98.8, at: Date.now() - 3600e3, src: 'Önbellek' }
  });
  assert.equal(hCached.missingCount, 0);
  assert.equal(hCached.cachedCount, 2);
  assert.match(hCached.html, /ℹ 2 fiyat önbellekten gösteriliyor/);
  assert.doesNotMatch(hCached.html, /alınamadı|Alınamayan/i);
  assert.match(hCached.html, /AVGO — canlı fiyat yok, önbellekten gösteriliyor/);

  // 1 canlı fiyat yok + 1 önbellekten
  const hMixed = runHero(['AVGO', 'XYZ'], {
    AVGO: { price: 393.69, at: Date.now() - 3600e3, src: 'Önbellek' }
  });
  assert.equal(hMixed.missingCount, 1);
  assert.equal(hMixed.cachedCount, 1);
  assert.match(hMixed.html, /⚠ 1 hissede canlı fiyat yok · 1 önbellekten/);
  assert.doesNotMatch(hMixed.html, /alınamadı|Alınamayan/i);
  assert.match(hMixed.html, /XYZ — canlı fiyat yok/);
});

test('35. v98 Midas tamamen kaldırıldı, KAP doğrudan RSS (KAP Haberleri + Yedek Arama) zinciri ve açılışta otomatik çekim', () => {
  // 1) HTML ve JS içinde Midas kalmadı
  assert.doesNotMatch(html, /getmidas|midasItems|Midas KAP|placeholder="Midas"/i);
  assert.doesNotMatch(mainJs, /getmidas|midasItems|Midas KAP|\['midas'/i);

  // 2) kapSrc varsayılan { kap: 1, yedek: 1 } ve Midas/Tablo temizlenir
  assert.match(mainJs, /Object\.assign\(\{ kap: 1, yedek: 1 \}, raw\)/);
  assert.match(mainJs, /\['kap', 'KAP Haberleri'\]/);
  assert.match(mainJs, /\['yedek', 'Yedek Arama'\]/);

  // 3) KAP birincil + yedek doğrudan newsFetch (r.jina.ai yok)
  const fetchMatch = mainJs.match(/async function kapFetchForSym[\s\S]*?\n\}/);
  assert.ok(fetchMatch, 'kapFetchForSym bulunamadı');
  assert.doesNotMatch(fetchMatch[0], /r\.jina\.ai|getmidas/i);
  assert.match(fetchMatch[0], /news\.google\.com\/rss\/search/);
  assert.match(fetchMatch[0], /bing\.com\/news\/search/);

  // 4) İlk açılışta otomatik KAP çekimi
  assert.match(mainJs, /setTimeout\(\(\) => kapDirect\(false\), 1800\)/);
});

test('36. v99 Para birimine duyarlı AVGO/SHELL eşlemesi (SHELL:EUR->SHELL.AS, SHELL:USD->SHEL, AVGO:EUR->1YD.DE) ve FX kur dönüşümü', () => {
  assert.match(mainJs, /'SHELL:EUR':\s*'SHELL\.AS'/);
  assert.match(mainJs, /'SHELL:USD':\s*'SHEL'/);
  assert.match(mainJs, /'AVGO:EUR':\s*'1YD\.DE'/);
  assert.match(mainJs, /'AVGO:USD':\s*'AVGO'/);

  const convMatch = mainJs.match(/function convertPxCurrency\(px, pv, fromCur, toCur\)\s*\{[\s\S]*?\n\}/);
  assert.ok(convMatch, 'convertPxCurrency fonksiyonu bulunamadı');
  const ctx = vm.createContext({
    prices: { FX_USD: { price: 36 }, FX_EUR: { price: 40 } },
    String
  });
  vm.runInContext(convMatch[0], ctx);
  // 100 USD -> EUR = 100 * (36 / 40) = 90 EUR
  const rEur = ctx.convertPxCurrency(100, 95, 'USD', 'EUR');
  assert.ok(Math.abs(rEur.price - 90) < 1e-9);
  assert.ok(Math.abs(rEur.prev - 85.5) < 1e-9);
  // 100 USD -> TRY = 3600 TRY
  const rTry = ctx.convertPxCurrency(100, null, 'USD', 'TRY');
  assert.ok(Math.abs(rTry.price - 3600) < 1e-9);
  assert.equal(rTry.prev, null);
});

test('37. v100 Günlük K/Z: ASELS (55 adet, 406.75 vs 395.85 -> +599.50 TL ~%2.75), Yahoo range=5d önceki işlem günü kapanışı ve bayat veri koruması', () => {
  const exMatch = mainJs.match(/function extractYahooPrevClose\(res0\)\s*\{[\s\S]*?\n\}/);
  const staleMatch = mainJs.match(/function isPrevStale\(p, nowMs\)\s*\{[\s\S]*?\n\}/);
  assert.ok(exMatch, 'extractYahooPrevClose bulunamadı');
  assert.ok(staleMatch, 'isPrevStale bulunamadı');

  const ctx = vm.createContext({ Map, Array, Number, Date });
  vm.runInContext(exMatch[0] + '\n' + staleMatch[0], ctx);

  // 1) ASELS.IS range=5d gerçek Yahoo yapısı: chartPreviousClose=364.25 (5 gün önce), önceki işlem günü=395.85, güncel=406.75
  const aselsRes = {
    meta: {
      regularMarketPrice: 406.75,
      chartPreviousClose: 364.25,
      regularMarketTime: Math.floor(Date.parse('2026-12-31T15:09:57Z') / 1000)
    },
    timestamp: [
      Math.floor(Date.parse('2026-12-25T07:00:00Z') / 1000),
      Math.floor(Date.parse('2026-12-28T07:00:00Z') / 1000),
      Math.floor(Date.parse('2026-12-29T07:00:00Z') / 1000),
      Math.floor(Date.parse('2026-12-30T07:00:00Z') / 1000),
      Math.floor(Date.parse('2026-12-31T15:09:57Z') / 1000)
    ],
    indicators: { quote: [{ close: [364.25, 365.0, 397.5, 395.85, 406.75] }] }
  };
  const exAsels = ctx.extractYahooPrevClose(aselsRes);
  assert.equal(exAsels.price, 406.75);
  assert.equal(exAsels.prev, 395.85, '5 gün önceki chartPreviousClose (364.25) değil bir önceki işlem günü (395.85) seçilmeli');
  const qty = 55;
  const dayPnl = (exAsels.price - exAsels.prev) * qty;
  const dayPct = ((exAsels.price - exAsels.prev) / exAsels.prev) * 100;
  assert.ok(Math.abs(dayPnl - 599.5) < 1e-6, `Günlük K/Z 599.50 olmalı, gelen: ${dayPnl}`);
  assert.ok(Math.abs(dayPct - 2.753568) < 0.01, `Günlük % ~2.75 olmalı, gelen: ${dayPct}`);

  // 2) Resmi regularMarketPreviousClose varsa önceliklidir (ABD/Avrupa/BIST)
  const usRes = {
    meta: { regularMarketPrice: 385.8, regularMarketPreviousClose: 393.69, chartPreviousClose: 399.65 },
    timestamp: [Math.floor(Date.parse('2026-12-30T14:30:00Z') / 1000), Math.floor(Date.parse('2026-12-31T16:30:00Z') / 1000)],
    indicators: { quote: [{ close: [393.69, 385.8] }] }
  };
  assert.equal(ctx.extractYahooPrevClose(usRes).prev, 393.69);

  // 3) Bayat veri koruması: prevAt'siz eski Yahoo önbelleği veya >10 günlük prevAt bayat sayılır
  const now = Date.parse('2026-12-31T16:00:00Z');
  assert.equal(ctx.isPrevStale({ price: 406.75, prev: 364.25, src: 'Yahoo', at: now }, now), true);
  assert.equal(ctx.isPrevStale({ price: 406.75, prev: 395.85, src: 'Yahoo', at: now, prevAt: now - 12 * 864e5 }, now), true);
  assert.equal(ctx.isPrevStale({ price: 406.75, prev: 395.85, src: 'Yahoo', at: now, prevAt: now - 2 * 864e5 }, now), false);
  assert.match(mainJs, /günlük değişim hesaplanamıyor \(bayat veri\)/);
});











