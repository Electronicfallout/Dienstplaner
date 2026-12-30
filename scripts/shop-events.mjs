// Holt Turniere und Sonder-Events (Prereleases, Liga-Cups …) von der Homepage und schreibt sie nach events.json.
// Läuft regelmäßig über .github/workflows/shop-events.yml. Die App kann die Homepage nicht direkt lesen (kein CORS).
// Quelle ist die öffentliche Terminliste der Events-Seite; Asana wird bewusst nicht gelesen (Repo ist öffentlich).

import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const FEED = 'https://hivegames.at/wp-admin/admin-ajax.php?action=wcs_get_events_json';
const FILE = new URL('../events.json', import.meta.url);
// Nur so markierte Termine sind einmalige Events. Die wöchentlichen Turniere haben auf der Homepage keine Markierung.
const TYPES = new Set(['single-event', 'special-event']);
const CLOSED = /shop\s+geschlossen/i; // Schließtage sind keine Events
const AHEAD_DAYS = 365;
const KEEP_DAYS = 400; // vergangene Events bleiben so lange im Plan sichtbar

const addDays = (s, n) => new Date(Date.parse(s + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e) => {
  if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? all;
  const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
});

export function cleanTitle(s) {
  return decode(String(s).replace(/<[^>]*>/g, ''))
    .replace(/Magic: The Gathering/g, 'MTG')
    .replace(/Riftbound \| League of Legends (Trading Card Game|TCG):?/g, 'Riftbound')
    .replace(/\s+/g, ' ').trim().slice(0, 100);
}

export function toEvents(feed) {
  const out = new Map();
  for (const e of feed) {
    const types = Object.values((e.terms && e.terms.wcs_type) || {});
    if (!types.some((t) => TYPES.has(t.slug)) || CLOSED.test(e.title)) continue;
    // Die Homepage liefert Ortszeit mit „+00:00“, daher nicht umrechnen
    const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(e.start || '');
    const title = cleanTitle(e.title || '');
    if (!m || !title) continue;
    const id = `${Number(e.id)}|${m[1]}`;
    out.set(id, { id, date: m[1], start: m[2] === '00:00' ? '' : m[2], title });
  }
  return [...out.values()];
}

// Ab heute gilt die Homepage (abgesagte Termine verschwinden), Vergangenes bleibt stehen
export function combine(old, fresh, today) {
  const past = old.filter((e) => e.date < today && e.date >= addDays(today, -KEEP_DAYS));
  return [...past, ...fresh.filter((e) => e.date >= today)]
    .sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start) || a.id.localeCompare(b.id));
}

async function load(url) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      // Leere oder unerwartete Antwort: lieber abbrechen als alle Events löschen
      if (!Array.isArray(j) || !j.length) throw new Error('keine Terminliste erhalten');
      return j;
    } catch (e) {
      if (i === 3) throw e;
      await new Promise((ok) => setTimeout(ok, i * 5000));
    }
  }
}

async function main() {
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Vienna' }).format(new Date());
  const old = JSON.parse(await readFile(FILE, 'utf8').catch((e) => { if (e.code === 'ENOENT') return '{"events":[]}'; throw e; })).events;
  const events = combine(old, toEvents(await load(`${FEED}&start=${today}&end=${addDays(today, AHEAD_DAYS)}`)), today);
  await writeFile(FILE, '{"events":[\n' + events.map((e) => JSON.stringify(e)).join(',\n') + '\n]}\n');
  console.log(`${events.length} Events, davon ${events.filter((e) => e.date >= today).length} ab heute`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
