/**
 * İsim Şehir — Türkçe Kelime Havuzu Otomasyon Scripti
 * Wikidata SPARQL + Türkçe Vikipedi kategorilerinden 10 kategori için
 * sıkı kalite filtresinden geçmiş kelimeleri çeker.
 *
 * Modlar:
 *   node fetch-dictionary.js          -> Sadece `dictionary.json` üretir
 *   node fetch-dictionary.js --push   -> Mevcut Firebase /dictionary ile kıyaslayıp
 *                                        YALNIZCA yeni kelimeleri PATCH ile ekler
 *
 * Ortam Değişkenleri (--push için):
 *   FIREBASE_DB_URL     (varsayılan: https://isimsehir-3df7a-default-rtdb.europe-west1.firebasedatabase.app)
 *   FIREBASE_AUTH_TOKEN (Firebase Database Secret veya Google Service Account OAuth token)
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_DB_URL = 'https://isimsehir-3df7a-default-rtdb.europe-west1.firebasedatabase.app';

const ALL_LETTERS = new Set([
  'A','B','C','Ç','D','E','F','G','H','I','İ','J','K','L','M',
  'N','O','Ö','P','R','S','Ş','T','U','Ü','V','Y','Z'
]);

const GENERIC_META_WORDS = new Set([
  'isim', 'şehir', 'hayvan', 'bitki', 'ülke', 'eşya', 'yemek', 'film', 'ünlü', 'meslek',
  'memeliler', 'kuşlar', 'sürüngenler', 'balıklar', 'böcekler', 'amfibiler',
  'meyveler', 'sebzeler', 'baharatlar', 'ağaçlar', 'çiçekler', 'bitkiler',
  'sebze', 'meyve', 'baharat', 'ağaç', 'çiçek', 'hayvanlar', 'meslekler',
  'ev aletleri', 'mobilyalar', 'mutfak gereçleri', 'giysiler'
]);

const CATEGORY_DENY_PATTERNS = {
  bitki: /(listesi|çorbası|yemeği|ezmesi|salatası|reçeli|suyu|turşusu|kızartması|pilavı|bahçesi|buketi|hastalığı|müzesi|bayramı)/i,
  hayvan: /(listesi|familyası|takımı|sınıfı|şubesi|alemi|müzesi|heykeli|hastalığı|yemeği)/i,
  meslek: /(listesi|dalları|mühendisliği|fakültesi|bölümü|eğitimi|derneği|odası|sendikası)/i,
  esya: /(listesi|müzesi|mağazası|fabrikası|şirketi|markası)/i,
  yemek: /(listesi|restoranı|festivali|müzesi)/i,
  sehir: /(listesi|tarihi|ekonomisi|iklimi|ilçeleri|mahalleleri|köyleri)/i,
  ulke: /(listesi|tarihi|bayrağı|ekonomisi|ordusu)/i,
  isim: /(listesi|anlamı|kökeni)/i,
  film: /(listesi|karakterleri|bölümleri|müzikleri|ödülleri)/i,
  unlu: /(listesi|diskografisi|filmografisi|kariyeri|istatistikleri)/i
};

function trUpper(str) {
  return String(str || '').trim().toLocaleUpperCase('tr-TR');
}

function trLower(str) {
  return String(str || '').trim().toLocaleLowerCase('tr-TR');
}

function looksLikeLatinTaxon(str) {
  // e.g. "Microtus dogramacii", "Salvia yangii", "Canis lupus"
  const parts = str.trim().split(/\s+/);
  if (parts.length !== 2) return false;
  if (/[çğıöşüÇĞİÖŞÜ]/.test(str)) return false;
  const second = parts[1].toLowerCase();
  return /(ii|ae|ensis|oides|acea|inae|idae|orum|arum)$/.test(second);
}

function cleanWord(raw, catId) {
  let s = String(raw || '').trim();
  s = s.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  if (/^(liste|kategori|şablon|dosya|vikipedi|portal|taslak|türkiye'de|dünya)/i.test(s)) return '';
  if (s.includes(':') || s.includes('/') || s.includes(',') || s.includes('"')) return '';
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length < 2 || s.length > 34) return '';
  if (!/^[a-zA-ZçÇğĞıİöÖşŞüÜ0-9\-' ]+$/.test(s)) return '';
  if (/^\d+$/.test(s) || /(.)\1{2,}/i.test(s)) return '';
  if (!/[aeıioöuüAEIİOÖUÜ]/.test(s)) return '';
  if (GENERIC_META_WORDS.has(trLower(s))) return '';
  if (catId !== 'film' && /\d/.test(s)) return '';
  if ((catId === 'hayvan' || catId === 'bitki') && looksLikeLatinTaxon(s)) return '';
  const deny = CATEGORY_DENY_PATTERNS[catId];
  if (deny && deny.test(s)) return '';
  // Reject overly long phrase titles (> 3 words) except films/countries
  if (catId !== 'film' && catId !== 'ulke' && s.split(' ').length > 3) return '';
  return s;
}

function toDictKey(str) {
  const norm = trLower(str);
  if (norm.length < 2 || norm.length > 40) return '';
  if (!/^[a-zçğıöşü0-9 ]+$/i.test(norm)) return '';
  return norm.replace(/\s+/g, '_');
}

function formatTitleCase(str) {
  const lowerWords = new Set(['ve', 'ile', 'de', 'da', 'ki']);
  return str
    .split(' ')
    .filter(Boolean)
    .map((part, idx) => {
      const low = trLower(part);
      if (idx > 0 && lowerWords.has(low)) return low;
      return trUpper(low.charAt(0)) + low.slice(1);
    })
    .join(' ');
}

async function fetchJson(url, options = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  try {
    const res = await fetch(url, {
      ...options,
      headers: {
        'User-Agent': 'IsimSehirDictBot/1.1 (https://github.com)',
        'Accept': 'application/json',
        ...(options.headers || {})
      },
      signal: ctrl.signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWikidataLabels(sparqlQuery) {
  const url = `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparqlQuery)}`;
  const data = await fetchJson(url, { headers: { 'Accept': 'application/sparql-results+json' } });
  const bindings = data?.results?.bindings || [];
  return bindings.map(b => b.label?.value).filter(Boolean);
}

async function fetchWikiCategoryMembers(categoryTitles, limitPerCat = 250) {
  const words = [];
  for (const catTitle of categoryTitles) {
    try {
      const url = `https://tr.wikipedia.org/w/api.php?action=query&list=categorymembers&cmtitle=${encodeURIComponent(catTitle)}&cmtype=page&cmlimit=${limitPerCat}&format=json`;
      const data = await fetchJson(url);
      const members = data?.query?.categorymembers || [];
      for (const m of members) {
        if (m.title) words.push(m.title);
      }
    } catch (err) {
      console.warn(`  [Uyarı] ${catTitle} çekilemedi: ${err.message}`);
    }
  }
  return words;
}

const SOURCES = {
  ulke: async () => fetchWikidataLabels(`
    SELECT DISTINCT ?label WHERE {
      ?item wdt:P31 wd:Q6256 .
      ?item rdfs:label ?label .
      FILTER(LANG(?label) = "tr")
    } LIMIT 300
  `),

  sehir: async () => {
    const [trCities, worldCities] = await Promise.all([
      fetchWikiCategoryMembers(['Kategori:Türkiye\'nin_illeri', 'Kategori:Türkiye\'nin_ilçeleri'], 400),
      fetchWikidataLabels(`
        SELECT DISTINCT ?label WHERE {
          ?item wdt:P31/wdt:P279* wd:Q515 .
          ?item wdt:P1082 ?pop .
          FILTER(?pop > 500000)
          ?item rdfs:label ?label .
          FILTER(LANG(?label) = "tr")
        } LIMIT 450
      `)
    ]);
    return [...trCities, ...worldCities];
  },

  isim: async () => {
    const [male, female, wdNames] = await Promise.all([
      fetchWikiCategoryMembers(['Kategori:Türkçe_erkek_adları'], 350),
      fetchWikiCategoryMembers(['Kategori:Türkçe_kadın_adları'], 350),
      fetchWikidataLabels(`
        SELECT DISTINCT ?label WHERE {
          ?item wdt:P31/wdt:P279* wd:Q202444 .
          ?item rdfs:label ?label .
          FILTER(LANG(?label) = "tr")
        } LIMIT 400
      `)
    ]);
    return [...male, ...female, ...wdNames];
  },

  hayvan: async () => {
    const [wikiAnimals, wdAnimals] = await Promise.all([
      fetchWikiCategoryMembers([
        'Kategori:Memeliler',
        'Kategori:Kuşlar',
        'Kategori:Sürüngenler',
        'Kategori:Türkiye\'deki_kuşlar',
        'Kategori:Türkiye\'deki_memeliler'
      ], 140),
      fetchWikidataLabels(`
        SELECT DISTINCT ?label WHERE {
          ?item wdt:P31 wd:Q16521 .
          ?item wdt:P105 wd:Q7432 .
          ?item wdt:P1843 ?label .
          FILTER(LANG(?label) = "tr")
        } LIMIT 450
      `)
    ]);
    return [...wikiAnimals, ...wdAnimals];
  },

  bitki: async () => fetchWikiCategoryMembers([
    'Kategori:Meyveler',
    'Kategori:Sebzeler',
    'Kategori:Baharatlar',
    'Kategori:Ağaçlar',
    'Kategori:Çiçekler',
    'Kategori:Şifalı_bitkiler'
  ], 130),

  esya: async () => fetchWikiCategoryMembers([
    'Kategori:Ev_aletleri',
    'Kategori:Mobilyalar',
    'Kategori:Mutfak_gereçleri',
    'Kategori:El_aletleri',
    'Kategori:Müzik_aletleri',
    'Kategori:Giysiler'
  ], 110),

  yemek: async () => fetchWikiCategoryMembers([
    'Kategori:Türk_mutfağındaki_yemekler',
    'Kategori:Türk_tatlıları',
    'Kategori:Çorbalar',
    'Kategori:Kebaplar',
    'Kategori:Türk_içecekleri',
    'Kategori:Peynirler',
    'Kategori:Hamur_işleri'
  ], 120),

  film: async () => {
    const [wikiFilms, wdFilms, wdSeries] = await Promise.all([
      fetchWikiCategoryMembers([
        'Kategori:2023_çıkışlı_Türk_filmleri',
        'Kategori:2022_çıkışlı_Türk_filmleri',
        'Kategori:2021_çıkışlı_Türk_filmleri',
        'Kategori:2020_çıkışlı_Türk_filmleri',
        'Kategori:2019_çıkışlı_Türk_filmleri',
        'Kategori:Yeşilçam_filmleri',
        'Kategori:TRT_dizileri',
        'Kategori:Show_TV_dizileri',
        'Kategori:Kanal_D_dizileri',
        'Kategori:Star_TV_dizileri',
        'Kategori:ATV_dizileri'
      ], 100),
      fetchWikidataLabels(`
        SELECT DISTINCT ?label WHERE {
          ?item wdt:P31 wd:Q11424 .
          ?item wdt:P495 wd:Q43 .
          ?item rdfs:label ?label .
          FILTER(LANG(?label) = "tr")
        } LIMIT 300
      `),
      fetchWikidataLabels(`
        SELECT DISTINCT ?label WHERE {
          ?item wdt:P31 wd:Q5398426 .
          ?item wdt:P495 wd:Q43 .
          ?item rdfs:label ?label .
          FILTER(LANG(?label) = "tr")
        } LIMIT 250
      `)
    ]);
    return [...wikiFilms, ...wdFilms, ...wdSeries];
  },

  unlu: async () => fetchWikiCategoryMembers([
    'Kategori:Türk_futbolcular',
    'Kategori:Türk_erkek_oyuncular',
    'Kategori:Türk_kadın_oyuncular',
    'Kategori:Türk_pop_şarkıcıları',
    'Kategori:Süper_Lig_futbolcuları'
  ], 130),

  meslek: async () => fetchWikiCategoryMembers([
    'Kategori:Meslekler',
    'Kategori:Sağlık_meslekleri',
    'Kategori:Sanat_meslekleri'
  ], 180)
};

async function buildDictionary() {
  const dictionary = {};
  let totalAccepted = 0;

  for (const [catId, loader] of Object.entries(SOURCES)) {
    process.stdout.write(`Çekiliyor: ${catId}... `);
    let rawList = [];
    try {
      rawList = await loader();
    } catch (err) {
      console.log(`HATA (${err.message})`);
      continue;
    }

    dictionary[catId] = {};
    let catCount = 0;

    for (const raw of rawList) {
      const cleaned = cleanWord(raw, catId);
      if (!cleaned) continue;

      const firstLetter = trUpper(cleaned.charAt(0));
      if (!ALL_LETTERS.has(firstLetter)) continue;

      const key = toDictKey(cleaned);
      if (!key) continue;

      if (!dictionary[catId][firstLetter]) dictionary[catId][firstLetter] = {};
      if (!dictionary[catId][firstLetter][key]) {
        dictionary[catId][firstLetter][key] = {
          word: formatTitleCase(cleaned),
          approvals: 5,
          source: 'auto'
        };
        catCount++;
        totalAccepted++;
      }
    }

    console.log(`${catCount} kelime`);
  }

  return { dictionary, totalAccepted };
}

async function pushDiffToFirebase(dictionary) {
  const dbUrl = (process.env.FIREBASE_DB_URL || DEFAULT_DB_URL).replace(/\/+$/, '');
  const token = process.env.FIREBASE_AUTH_TOKEN || '';
  if (!token) {
    throw new Error('FIREBASE_AUTH_TOKEN tanımlı değil! (GitHub Secrets veya env üzerinden verilmeli)');
  }

  const authParam = token.startsWith('ya29.') ? `access_token=${encodeURIComponent(token)}` : `auth=${encodeURIComponent(token)}`;
  console.log('\nFirebase mevcut sözlük kontrol ediliyor...');

  let existing = {};
  try {
    const res = await fetchJson(`${dbUrl}/dictionary.json?${authParam}`);
    if (res && typeof res === 'object') existing = res;
  } catch (err) {
    console.warn('Mevcut sözlük okunamadı veya boş:', err.message);
  }

  let newWordsCount = 0;
  const patchTasks = [];

  for (const [catId, lettersObj] of Object.entries(dictionary)) {
    for (const [letter, wordsObj] of Object.entries(lettersObj)) {
      const existingBucket = existing?.[catId]?.[letter] || {};
      const delta = {};
      for (const [key, entry] of Object.entries(wordsObj)) {
        if (!existingBucket[key]) {
          delta[key] = entry;
          newWordsCount++;
        }
      }
      if (Object.keys(delta).length > 0) {
        patchTasks.push({ catId, letter, delta });
      }
    }
  }

  if (newWordsCount === 0) {
    console.log('Yeni kelime yok — Firebase yazma işlemi yapılmadı (0 yazma).');
    return;
  }

  console.log(`${newWordsCount} yeni kelime (${patchTasks.length} grup) Firebase'e PATCH ediliyor...`);
  for (const task of patchTasks) {
    const url = `${dbUrl}/dictionary/${encodeURIComponent(task.catId)}/${encodeURIComponent(task.letter)}.json?${authParam}`;
    await fetchJson(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(task.delta)
    });
  }
  console.log('Firebase senkronizasyonu başarıyla tamamlandı!');
}

async function main() {
  const shouldPush = process.argv.includes('--push');
  const { dictionary, totalAccepted } = await buildDictionary();

  const outPath = path.join(__dirname, 'dictionary.json');
  fs.writeFileSync(outPath, JSON.stringify(dictionary, null, 2), 'utf8');
  console.log(`\nTamamlandı! Toplam ${totalAccepted} temiz kelime -> ${outPath}`);

  if (shouldPush) {
    await pushDiffToFirebase(dictionary);
  }
}

main().catch(err => {
  console.error('Hata:', err.message || err);
  process.exit(1);
});
