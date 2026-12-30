// Geplante, noch nicht bestätigte Termine aus Asana (nur für Planer).
// Der Browser fragt Asana direkt. Zugangsschlüssel und Termine bleiben auf diesem Gerät (localStorage),
// sie kommen weder in den Dienstplan in der Dropbox noch ins öffentliche Repo.

import * as K from './calc.js';
import { LS } from './storage.js';
import { esc } from './ui.js';
import { alive, shopEventsOn } from './model.js';

const PROJECT = '1201638145558866'; // Asana-Projekt „PR/Events Hive Games“
const API = 'https://app.asana.com/api/1.0';
const LS_KEY = 'dp.asana', LS_LIST = 'dp.asanaEvents';
const EVERY_MS = 10 * 60000;

const SKIP_SECTION = /allgemeine aufgaben|akquise|public relations/i;
const SKIP_TITLE = /\bdisplay\b|\b\d+ packs\b/i;      // Produkttermine
const REJECTED = /^\*\s*nicht genehmigt/i;            // abgelehnt (im Gegensatz zu „noch nicht genehmigt“)
const MAX_SPAN = 4;                                   // längere Zeiträume sind Vorbereitung, dann zählt nur das Enddatum

const GAMES = [
  ['mtg', /\bmtg\b|magic/i], ['ygo', /\bygo\b|yu-?gi-?oh/i], ['pkmn', /\bpkmn\b|pok[eé]mon/i], ['op', /one ?piece|^\W*op\b|\bop-?\d/i],
  ['riftbound', /riftbound/i], ['lorcana', /lorcana/i], ['fab', /flesh (and|&) blood|\bfab\b/i],
];
const gameOf = (s) => (GAMES.find(([, re]) => re.test(s)) || [null])[0];

// Wörter, die nichts darüber sagen, ob zwei Titel denselben Termin meinen
const GENERIC = new Set(('mtg magic the gathering ygo yu gi oh pkmn pokemon tcg card game trading one piece riftbound league legends lorcana disney flesh and blood fab '
  + 'event events turnier tournament und der die das ab uhr wegen samstag freitag jänner januar februar märz april mai juni juli august september oktober november dezember').split(' '));
const words = (s) => new Set(String(s).toLowerCase().replace(/é/g, 'e').split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2 && !/^\d+$/.test(w) && !GENERIC.has(w)));

export function cleanTitle(s) {
  return String(s).replace(/\*\s*(noch )?nicht (bestätigt|genehmigt)\s*\*/gi, '').replace(/\*([^*]+)\*/g, '($1)').replace(/\s+/g, ' ').trim();
}

// Asana-Aufgaben -> [{ date, start, title, game }]
export function toPlanned(tasks) {
  const out = [];
  for (const t of tasks) {
    if (t.completed || !t.due_on || !t.name || REJECTED.test(t.name) || SKIP_TITLE.test(t.name)) continue;
    const mem = (t.memberships || []).find((m) => m.project && m.project.gid === PROJECT);
    const section = (mem && mem.section && mem.section.name) || '';
    if (SKIP_SECTION.test(section)) continue;
    const at = t.due_at ? new Date(t.due_at) : null;
    const start = at ? at.toLocaleTimeString('de-AT', { timeZone: 'Europe/Vienna', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : '';
    const span = t.start_on && t.start_on < t.due_on ? K.dayNum(t.due_on) - K.dayNum(t.start_on) : 0;
    const from = span && span < MAX_SPAN ? t.start_on : t.due_on;
    for (let d = from; d <= t.due_on; d = K.addDays(d, 1)) {
      out.push({ date: d, start, title: cleanTitle(t.name), game: gameOf(t.name) || gameOf(section) });
    }
  }
  return out;
}

// Was schon auf der Homepage (oder von Hand im Plan) steht, ist nicht mehr „geplant“
export function unconfirmed(planned, confirmed) {
  const rest = [...planned];
  for (const title of confirmed) {
    const game = gameOf(title), w = words(title);
    let best = -1, score = 0;
    rest.forEach((p, i) => {
      if (game && p.game && game !== p.game) return;
      const n = [...words(p.title)].filter((x) => w.has(x)).length;
      if (n > score) { score = n; best = i; }
    });
    if (best >= 0) rest.splice(best, 1);
  }
  return rest;
}

// ---------- Laden ----------

let byDate = new Map();
let lastLoad = 0;
export let asanaError = '';

function setList(list) {
  byDate = new Map();
  for (const e of list) byDate.set(e.date, [...(byDate.get(e.date) || []), e]);
}

export const asanaConnected = () => !!LS.get(LS_KEY);

async function fetchTasks(token) {
  const tasks = [];
  let offset = '';
  do {
    const q = new URLSearchParams({ completed_since: 'now', limit: '100', opt_fields: 'name,completed,start_on,due_on,due_at,memberships.project.gid,memberships.section.name' });
    if (offset) q.set('offset', offset);
    const r = await fetch(`${API}/projects/${PROJECT}/tasks?${q}`, { headers: { Authorization: 'Bearer ' + token } });
    if (r.status === 401) throw new Error('Asana lehnt den Zugangsschlüssel ab');
    if (r.status === 403 || r.status === 404) throw new Error('Dieses Asana-Konto sieht das Projekt „PR/Events Hive Games“ nicht');
    if (!r.ok) throw new Error('Asana-Fehler ' + r.status);
    const j = await r.json();
    tasks.push(...j.data);
    offset = j.next_page ? j.next_page.offset : '';
  } while (offset);
  return tasks;
}

// true, wenn sich etwas geändert hat
export async function loadPlanned(force = false) {
  const token = LS.get(LS_KEY);
  if (!token) return false;
  let changed = false;
  if (!lastLoad) { // zuerst der letzte Stand, auch offline
    try { setList(JSON.parse(LS.get(LS_LIST) || '[]')); changed = byDate.size > 0; } catch { /* unlesbar */ }
  }
  if (!force && Date.now() - lastLoad < EVERY_MS) return changed;
  lastLoad = Date.now();
  try {
    const list = toPlanned(await fetchTasks(token));
    if (!asanaConnected()) return false; // inzwischen getrennt
    const text = JSON.stringify(list);
    if (text !== LS.get(LS_LIST) || asanaError) changed = true;
    asanaError = '';
    LS.set(LS_LIST, text);
    setList(list);
  } catch (e) {
    const msg = e instanceof TypeError ? '' : e.message; // TypeError: offline
    if (msg !== asanaError) changed = true;
    asanaError = msg;
  }
  return changed;
}

// Schlüssel prüfen und erst dann speichern; wirft bei falschem Schlüssel
export async function connectAsana(token) {
  const list = toPlanned(await fetchTasks(token));
  LS.set(LS_KEY, token);
  LS.set(LS_LIST, JSON.stringify(list));
  setList(list);
  asanaError = '';
  lastLoad = Date.now();
}

export function disconnectAsana() {
  LS.del(LS_KEY); LS.del(LS_LIST);
  setList([]);
  asanaError = '';
  lastLoad = 0;
}

// ---------- Anzeige ----------

function confirmedOn(plan, date) {
  const day = plan.days[date];
  const manual = alive(day) && day.event ? day.event.split(' · ').filter(Boolean) : [];
  const shop = shopEventsOn(plan, date);
  return { titles: [...shop.map((e) => e.title), ...manual], count: manual.length + shop.filter((e) => !e.hidden && !e.dup).length };
}

export function plannedOn(plan, date) {
  return byDate.has(date) ? unconfirmed(byDate.get(date), confirmedOn(plan, date).titles) : [];
}

export function plannedCount(plan) {
  const t = K.today();
  return [...byDate.keys()].filter((d) => d >= t).reduce((n, d) => n + plannedOn(plan, d).length, 0);
}

// Geplante Termine und Hinweis auf mehrfach belegte Samstage (nur im Planer-Bereich verwenden)
export function plannedHtml(plan, date) {
  const list = plannedOn(plan, date);
  const busy = K.weekday(date) === 5 && confirmedOn(plan, date).count + list.length > 1;
  return list.map((e) => `<span class="planned noprint"><b>geplant:</b> ${esc([e.title, e.start].filter(Boolean).join(' '))}</span>`).join('')
    + (busy ? '<span class="busy noprint">⚠ mehrfach belegt</span>' : '');
}
