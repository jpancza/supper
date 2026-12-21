// Turns data/raw-events.json (written by scripts/scrape.mjs) into
// docs/events.json: parses Hungarian dates, filters to SUP/evezés-related
// titles, merges into every event ever seen (nothing is ever removed, only
// added/refreshed by URL), geocodes locations, and attaches a 7-day weather
// forecast. No Facebook access needed — safe to re-run any time the
// parsing/filtering/geocoding logic changes, without re-scraping.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RAW_EVENTS_PATH = path.join(ROOT, 'data', 'raw-events.json');
const EVENTS_PATH = path.join(ROOT, 'docs', 'events.json');
const GEOCODE_CACHE_PATH = path.join(ROOT, 'data', 'geocode-cache.json');

const MONTHS = {
  jan: 0, feb: 1, mar: 2, apr: 3, maj: 4, jun: 5,
  jul: 6, aug: 7, sze: 8, okt: 9, nov: 10, dec: 11,
};

const ACCENT_MAP = {
  á: 'a', é: 'e', í: 'i', ó: 'o', ö: 'o', ő: 'o', ú: 'u', ü: 'u', ű: 'u',
  Á: 'a', É: 'e', Í: 'i', Ó: 'o', Ö: 'o', Ő: 'o', Ú: 'u', Ü: 'u', Ű: 'u',
};

function stripAccents(s) {
  return s.replace(/[áéíóöőúüűÁÉÍÓÖŐÚÜŰ]/g, (c) => ACCENT_MAP[c] || c);
}

function parseHungarianEventDate(line, { now = new Date(), assumeUpcoming = true } = {}) {
  if (!line) return null;
  const yearMatch = line.match(/(\d{4})\./);
  const monthDayRe = /([A-Za-zÁÉÍÓÖŐÚÜŰáéíóöőúüű]+)\.?\s*(\d{1,2})\./g;
  const monthDayMatches = [...line.matchAll(monthDayRe)];
  const timeMatches = [...line.matchAll(/(\d{1,2}):(\d{2})/g)];
  if (monthDayMatches.length === 0) return null;

  const toMonthDay = (m) => {
    const monthWord = stripAccents(m[1].toLowerCase()).slice(0, 3);
    const monthIndex = MONTHS[monthWord];
    return monthIndex === undefined ? null : { monthIndex, day: parseInt(m[2], 10) };
  };

  const start = toMonthDay(monthDayMatches[0]);
  if (!start) return null;
  // Multi-day events ("júl. 23. – júl. 26.") list a second month/day after
  // the dash. Use the LATER of the two for the "has this passed" check below,
  // so a still-running event whose start day is yesterday doesn't get bumped
  // a full year forward just because its first day is technically in the past.
  const end = monthDayMatches.length > 1
    ? toMonthDay(monthDayMatches[monthDayMatches.length - 1])
    : null;

  let year = yearMatch ? parseInt(yearMatch[1], 10) : now.getFullYear();
  if (!yearMatch && assumeUpcoming) {
    // Only roll a year-less date into next year when we know we're reading
    // the "upcoming" tab — a date that looks like it's already passed there
    // must mean it hasn't happened yet, i.e. it's next year's occurrence.
    // On a fallback/past listing the same date-less line is far more likely
    // to just be this year's (already-happened) event, so leave it as-is.
    const reference = end || start;
    const candidate = new Date(year, reference.monthIndex, reference.day);
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (candidate < today) year += 1;
  }

  const pad = (n) => String(n).padStart(2, '0');
  const formatTime = (m) => (m ? `${pad(parseInt(m[1], 10))}:${m[2]}` : null);
  const dateISO = `${year}-${pad(start.monthIndex + 1)}-${pad(start.day)}`;
  const timeText = formatTime(timeMatches[0]);

  // End date/time, when the line actually states one: a second month/day
  // ("júl. 23. – júl. 26.") means a multi-day event; a second bare time on a
  // single-day line ("9:00–10:30") means a same-day end time only. Most
  // lines have neither — a single point-in-time event — so both stay null.
  let endDateISO = null;
  let endTimeText = null;
  if (end) {
    endDateISO = `${year}-${pad(end.monthIndex + 1)}-${pad(end.day)}`;
    endTimeText = formatTime(timeMatches[1]) || formatTime(timeMatches[0]);
  } else if (timeMatches.length > 1) {
    endTimeText = formatTime(timeMatches[1]);
  }

  return { dateISO, timeText, endDateISO, endTimeText };
}

// "SUP" at the start of a word (SUP, SUPpal, SUP-túra, SUPozás), but not
// "super", "support" and the like.
const SUP_WORD = /(?<!\p{L})sup(?!er|port|ply|reme|pl)/iu;

// The title may say "sup" or "evez" anywhere; the much longer description only
// counts if it mentions SUP itself ("evez" there would let in canoe trips).
function isSupRelated(title, description) {
  const t = (title || '').toLowerCase();
  return t.includes('sup') || t.includes('evez') || SUP_WORD.test(description || '');
}

async function loadExisting() {
  try {
    const raw = await readFile(EVENTS_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed.events) ? parsed.events : [];
  } catch {
    return [];
  }
}

async function loadGeocodeCache() {
  try {
    return JSON.parse(await readFile(GEOCODE_CACHE_PATH, 'utf-8'));
  } catch {
    return {};
  }
}

// Some European addresses prefix the postcode with an ISO country code
// ("HR-22243 Murter") — Nominatim's free-text search fails on that exact
// token even though the plain "22243 Murter" resolves fine. Strip it so a
// foreign-address fallback query has a chance too.
function stripCountryPostcodePrefix(s) {
  return s.replace(/\b[A-Z]{1,2}-(\d{4,6})\b/g, '$1');
}

// Nominatim's free-text search is picky about full Hungarian street
// addresses ("Petőfi Sándor utca 19, Szarvas 5540, Magyarország" finds
// nothing) but handles the town-level remainder fine. Build a list of
// progressively shorter fallback queries by dropping the leading (usually
// street-level) segment, without ever falling back to just the country name.
function buildGeocodeQueries(location) {
  const queries = queriesFor(location);
  // Remarks in parentheses ("(strand mellett)", "(Pest megye)") make
  // Nominatim find nothing, so retry without them.
  const plain = location.replace(/\s*\([^)]*\)/g, '').trim();
  return plain && plain !== location ? [...new Set([...queries, ...queriesFor(plain)])] : queries;
}

function queriesFor(location) {
  const parts = location.split(',').map((s) => s.trim()).filter(Boolean);
  const queries = [location];
  for (let i = 1; i < parts.length - 1; i++) {
    queries.push(parts.slice(i).join(', '));
  }
  const strippedPrefix = queries.map(stripCountryPostcodePrefix).filter((q, i) => q !== queries[i]);
  return [...new Set([...queries, ...strippedPrefix])];
}

async function nominatimSearch(query) {
  const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'supper-sup-tura-oldal/1.0 (https://github.com/jpancza/supper)' },
  });
  const results = await res.json();
  await new Promise((r) => setTimeout(r, 1100)); // Nominatim's usage policy caps requests at 1/sec
  return results[0] ? { lat: parseFloat(results[0].lat), lon: parseFloat(results[0].lon) } : null;
}

// Free geocoding via OpenStreetMap Nominatim — no API key, but its usage
// policy caps requests at 1/sec, so results are cached to data/geocode-cache.json
// and only genuinely new locations trigger a network call on later runs. A
// failed lookup is cached as null and never retried automatically — OSM data
// grows over time, so a location that fails today may resolve months later;
// delete its line from geocode-cache.json manually to force a retry.
async function geocode(location, cache) {
  if (!location || location in cache) return cache[location] ?? null;
  let coords = null;
  try {
    for (const query of buildGeocodeQueries(location)) {
      coords = await nominatimSearch(query);
      if (coords) break;
    }
    // A misidentified "location" string (a category tag, an organizer name,
    // ...) can still match *something* on Nominatim, just on another
    // continent — sanity-bound to Europe/Mediterranean and drop the rest
    // rather than plot a SUP tour in South Carolina.
    if (coords && (coords.lat < 33 || coords.lat > 72 || coords.lon < -12 || coords.lon > 45)) {
      console.warn(`  ! geokodolas eldobva, tul messze (${location}): ${coords.lat}, ${coords.lon}`);
      coords = null;
    }
  } catch (err) {
    console.warn(`  ! geokodolas sikertelen (${location}): ${err.message}`);
  }
  cache[location] = coords;
  return coords;
}

// Known Hungarian SUP/watersport towns — used as a last-resort geocoding
// query when the scraped "location" is missing or too mangled to geocode
// (e.g. a description paragraph), but the town name shows up in the title
// anyway ("Naplementés SUP túra Balatonszemesen").
// Maps a substring that shows up in scraped text to the canonical name to
// geocode — usually identical, but a few towns get referenced by a shorter
// or colloquial form that isn't itself a resolvable Nominatim query (e.g.
// "Káptalanfüred" without its "Balaton" prefix).
const KNOWN_TOWNS = {
  Balatonszemes: 'Balatonszemes', Balatonföldvár: 'Balatonföldvár', Balatonfüred: 'Balatonfüred',
  Balatonalmádi: 'Balatonalmádi', Balatonvilágos: 'Balatonvilágos', Balatonlelle: 'Balatonlelle',
  Balatonboglár: 'Balatonboglár', Balatonakarattya: 'Balatonakarattya', Alsóörs: 'Alsóörs',
  Csopak: 'Csopak', Zamárdi: 'Zamárdi', Siófok: 'Siófok', Keszthely: 'Keszthely',
  Fonyód: 'Fonyód', Badacsony: 'Badacsony', Révfülöp: 'Révfülöp', Tihany: 'Tihany',
  Poroszló: 'Poroszló', Tiszafüred: 'Tiszafüred', Szarvas: 'Szarvas', Visegrád: 'Visegrád',
  Dunaharaszti: 'Dunaharaszti', Szentendre: 'Szentendre', Vác: 'Vác', Göd: 'Göd',
  Dunakiliti: 'Dunakiliti', Esztergom: 'Esztergom', Győr: 'Győr', Szolnok: 'Szolnok',
  Gemenc: 'Gemenc', Szeged: 'Szeged', Tata: 'Tata', Dunaújváros: 'Dunaújváros',
  // Balatonkáptalanfüred isn't its own entry in Nominatim (it's a district of
  // Balatonfüred, not a separate settlement) — fall back to the parent town.
  Balatonkáptalanfüred: 'Balatonfüred', Káptalanfüred: 'Balatonfüred',
  Margitsziget: 'Margitsziget',
  // funrafting.hu calendar locations ("Csepel - Molnár-sziget", "Ráckeve -
  // Angyali-sziget", "Rácalmási-szigetek") name a district/town plus an
  // unresolvable island name — geocode the town part instead.
  Csepel: 'Csepel', Ráckeve: 'Ráckeve', Rácalmás: 'Rácalmás',
  // Rivers/lakes named directly in the title when the scraped "location" is
  // just the event description (no real address was found on the page).
  Bodrog: 'Bodrog', 'Tisza-tó': 'Tisza-tó', 'Tisza-tavon': 'Tisza-tó',
};

// Towns outside Hungary that still show up in Hungarian-organized event
// titles/descriptions — mapped to the full geocode query (not just ", Magyarország")
// since a bare town name would otherwise geocode ambiguously or to the wrong country.
const FOREIGN_TOWNS = {
  Hallstatt: 'Hallstatt, Ausztria',
  Bled: 'Bled, Szlovénia',
  Málta: 'Málta',
};

// Case/inflection-insensitive substring match — Hungarian titles reference towns
// in inflected forms ("Fonyódi", "Balatonkáptalanfüredi"), and the raw scraped
// text's capitalization isn't guaranteed to match the canonical town name's.
function includesTown(text, town) {
  return text.toLowerCase().includes(town.toLowerCase());
}

function findKnownTown(text) {
  if (!text) return null;
  const match = Object.keys(KNOWN_TOWNS).find((town) => includesTown(text, town));
  return match ? KNOWN_TOWNS[match] : null;
}

function findForeignTown(text) {
  if (!text) return null;
  return Object.keys(FOREIGN_TOWNS).find((town) => includesTown(text, town)) || null;
}

async function geocodeEvents(events) {
  const cache = await loadGeocodeCache();
  let newLookups = 0;

  for (const e of events) {
    // A foreign town named in the title (Hallstatt, Bled, ...) is trusted over
    // e.location even when the latter already geocodes fine — organizers often
    // post trips abroad under their home-club's default address.
    const foreignTown = findForeignTown(e.title);
    if (foreignTown) {
      const query = FOREIGN_TOWNS[foreignTown];
      const isNew = !(query in cache);
      const coords = await geocode(query, cache);
      if (isNew) newLookups += 1;
      if (coords) {
        e.lat = coords.lat;
        e.lon = coords.lon;
        continue;
      }
    }

    if (!e.location) continue;
    const isNew = !(e.location in cache);
    const coords = await geocode(e.location, cache);
    if (isNew) newLookups += 1;
    if (coords) {
      e.lat = coords.lat;
      e.lon = coords.lon;
    }
  }

  let fallbackResolved = 0;
  for (const e of events) {
    if (e.lat != null) continue;
    const town = findKnownTown(e.title) || findKnownTown(e.location);
    if (!town) continue;
    const query = `${town}, Magyarország`;
    const isNew = !(query in cache);
    const coords = await geocode(query, cache);
    if (isNew) newLookups += 1;
    if (coords) {
      e.lat = coords.lat;
      e.lon = coords.lon;
      if (!e.location) e.location = town;
      fallbackResolved += 1;
    }
  }

  await writeFile(GEOCODE_CACHE_PATH, JSON.stringify(cache, null, 2));
  return { newLookups, fallbackResolved };
}

// Open-Meteo — free, no API key. One call per unique location covers all 7
// forecast days at once, so events sharing a venue don't multiply requests.
async function fetchWeatherForLocation(lat, lon) {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,windspeed_10m_max,winddirection_10m_dominant` +
    `&timezone=Europe%2FBudapest&forecast_days=7`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const byDate = {};
  data.daily.time.forEach((date, i) => {
    byDate[date] = {
      tempMax: data.daily.temperature_2m_max[i],
      tempMin: data.daily.temperature_2m_min[i],
      precipProbability: data.daily.precipitation_probability_max[i],
      windSpeed: data.daily.windspeed_10m_max[i],
      windDirection: data.daily.winddirection_10m_dominant[i],
    };
  });
  return byDate;
}

async function addWeather(events) {
  const todayISO = new Date().toISOString().slice(0, 10);
  const weekAheadISO = new Date(Date.now() + 6 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  const upcoming = events.filter(
    (e) => e.lat != null && e.lon != null && e.dateISO >= todayISO && e.dateISO <= weekAheadISO
  );

  const locationKey = (e) => `${e.lat.toFixed(3)},${e.lon.toFixed(3)}`;
  const uniqueLocations = [...new Map(upcoming.map((e) => [locationKey(e), { lat: e.lat, lon: e.lon }])).values()];

  const forecastsByLocation = {};
  for (const loc of uniqueLocations) {
    try {
      forecastsByLocation[`${loc.lat.toFixed(3)},${loc.lon.toFixed(3)}`] = await fetchWeatherForLocation(loc.lat, loc.lon);
    } catch (err) {
      console.warn(`  ! idojaras lekerdezes sikertelen (${loc.lat}, ${loc.lon}): ${err.message}`);
    }
  }

  let attached = 0;
  for (const e of upcoming) {
    const forecast = forecastsByLocation[locationKey(e)];
    if (forecast && forecast[e.dateISO]) {
      e.weather = forecast[e.dateISO];
      attached += 1;
    }
  }
  return attached;
}

function toProcessedEvent(raw) {
  if (raw.source === 'rss') {
    const dateISO = raw.rawWhen ? new Date(raw.rawWhen).toISOString().slice(0, 10) : null;
    return {
      id: raw.id,
      title: raw.title,
      organizerId: raw.organizerId,
      organizerName: raw.organizerName,
      organizerUrl: raw.organizerUrl,
      dateISO,
      timeText: null,
      rawWhen: raw.rawWhen,
      location: raw.location,
      url: raw.url,
      source: 'rss',
    };
  }

  if (raw.source === 'funrafting') {
    // Booking already closed ("Foglalás lezárult") — the calendar keeps
    // showing these, but they're no longer something a visitor can join.
    if (raw.available === false) return null;
    // Dates here are already unambiguous ("2026.08.23", or "2026.08.14-16"
    // for a multi-day trip) — no month-name/year-guessing needed, just pull
    // the leading YYYY.MM.DD out.
    const m = (raw.rawWhen || '').match(/^(\d{4})\.(\d{2})\.(\d{2})/);
    if (!m) return null;
    // A multi-day trip's end day shares the same year/month ("2026.08.14-16"),
    // unlike Facebook's cross-month "júl. 23. – júl. 26." format.
    const endDayMatch = (raw.rawWhen || '').match(/^\d{4}\.\d{2}\.\d{2}-(\d{2})/);
    return {
      id: raw.id,
      title: raw.title,
      organizerId: raw.organizerId,
      organizerName: raw.organizerName,
      organizerUrl: raw.organizerUrl,
      dateISO: `${m[1]}-${m[2]}-${m[3]}`,
      timeText: null,
      endDateISO: endDayMatch ? `${m[1]}-${m[2]}-${endDayMatch[1]}` : null,
      endTimeText: null,
      rawWhen: raw.rawWhen,
      location: raw.location,
      url: raw.url,
      source: 'funrafting',
    };
  }

  const dateInfo = parseHungarianEventDate(raw.rawWhen, { assumeUpcoming: raw.assumeUpcoming });
  if (!dateInfo) return null;

  return {
    id: raw.id,
    title: raw.title,
    organizerId: raw.organizerId,
    organizerName: raw.organizerName,
    organizerUrl: raw.organizerUrl,
    dateISO: dateInfo.dateISO,
    timeText: dateInfo.timeText,
    endDateISO: dateInfo.endDateISO,
    endTimeText: dateInfo.endTimeText,
    rawWhen: raw.rawWhen,
    location: raw.location,
    url: raw.url,
    source: 'facebook',
  };
}

// Flags events that are probably the same real-world trip listed twice —
// same organizer, same date+time, neither already hidden. This happens when
// an organizer creates a fresh Facebook event instead of editing the old
// one (see the byUrl merge loop above). Only warns; nothing is hidden
// automatically, since we can't tell from scraped data alone which of the
// two is the stale one — a human has to look at both URLs and decide.
function findPossibleDuplicates(events) {
  const groups = new Map();
  for (const e of events) {
    if (e.hidden || !e.dateISO) continue;
    const key = `${e.organizerId}|${e.dateISO}|${e.timeText || ''}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  return [...groups.values()].filter((group) => group.length > 1);
}

async function main() {
  const raw = JSON.parse(await readFile(RAW_EVENTS_PATH, 'utf-8'));
  const existing = await loadExisting();

  // Filtered on the raw records: processed events don't carry the description.
  const relevant = raw.events.filter((e) => isSupRelated(e.title, e.description));
  const droppedByKeyword = raw.events.length - relevant.length;

  let scraped = relevant.map(toProcessedEvent).filter(Boolean);
  const droppedByDate = relevant.length - scraped.length;

  // Every event ever seen (kezi/manual or scraped) stays forever, keyed by
  // URL — a URL missing from today's scrape (event already happened and its
  // organizer moved on to "upcoming_hosted_events" mode, Facebook rate-limited
  // the runner, ...) must never delete it. Today's scrape only adds brand-new
  // URLs or refreshes ones it still sees; nothing is ever dropped just for
  // being absent from one run.
  const byUrl = new Map(existing.map((e) => [e.url, e]));
  for (const e of scraped) {
    // An organizer sometimes recreates a Facebook event instead of editing
    // the original (same trip, new event ID) — the stale one never
    // disappears from scraping since it's still a live FB event, just not
    // the one people should book. Manually mark it `"hidden": true` in
    // docs/events.json once identified (see findPossibleDuplicates below,
    // and the "Duplikátum-események" section in README.md); preserve that
    // flag across re-scrapes here, since this loop otherwise fully replaces
    // the record for any URL still seen.
    if (byUrl.get(e.url)?.hidden) e.hidden = true;
    byUrl.set(e.url, e);
  }

  const merged = [...byUrl.values()].sort((a, b) => (a.dateISO || '9999').localeCompare(b.dateISO || '9999'));
  const newUrls = scraped.filter((e) => !existing.some((old) => old.url === e.url)).length;

  const { newLookups, fallbackResolved } = await geocodeEvents(merged);
  const withWeather = await addWeather(merged);

  await mkdir(path.dirname(EVENTS_PATH), { recursive: true });
  await writeFile(
    EVENTS_PATH,
    JSON.stringify({ lastUpdated: new Date().toISOString(), events: merged }, null, 2)
  );

  console.log(
    `Kesz: ${merged.length} esemeny (${existing.length} korabban ismert, ${newUrls} uj a mai scrapelesbol, ` +
    `${droppedByDate} kihagyva datum hianya/lezart foglalas miatt, ${droppedByKeyword} kiszurve mert nem SUP/evezes, ` +
    `${newLookups} uj geokodolas, ${fallbackResolved} telepules-nev alapjan, ${withWeather} idojaras-adat).`
  );

  const duplicateGroups = findPossibleDuplicates(merged);
  if (duplicateGroups.length > 0) {
    console.warn(`\nFigyelem: ${duplicateGroups.length} lehetseges duplikatum (ugyanaz a szervezo+datum+idopont):`);
    for (const group of duplicateGroups) {
      console.warn(`  ${group[0].organizerName}, ${group[0].dateISO} ${group[0].timeText || ''}:`);
      for (const e of group) console.warn(`    - ${e.title} — ${e.url}`);
    }
    console.warn('  A valodi duplikatumot kezzel jelold "hidden": true mezovel a docs/events.json-ban.');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
