// Urlaubsplanung: Konto pro Person, Jahresübersicht, Anträge.

import { App, registerView, isAdmin, empDoc } from '../app.js';
import { esc, safeColor, act, openModal, toast, formData, confirmBox } from '../ui.js';
import * as K from '../calc.js';
import { tracked, employeesSorted, vacationAccount, requestDays, employed, entryKey, planEntry, alive, dayTarget, setEntry, sollDay, isWorkDay, sickDays, writeSick, undoSick } from '../model.js';
import { now } from '../store.js';
import { randomId } from '../crypto.js';
import { maybeJump, jumpToggleHtml } from '../jump.js';
import { LS } from '../storage.js';

App.vyear = K.parseIso(K.today()).y;

function ranges(days) {
  // aufeinanderfolgende Tage (Sonntage/Feiertage dürfen dazwischen liegen) zusammenfassen
  const out = [];
  let start = null, prev = null;
  for (const d of days) {
    if (prev && K.dayNum(d) - K.dayNum(prev) <= 2) { prev = d; continue; }
    if (start) out.push([start, prev]);
    start = d; prev = d;
  }
  if (start) out.push([start, prev]);
  return out.map(([a, b]) => a === b ? K.fmtDate(a) : `${K.fmtDate(a)}–${K.fmtDate(b)}`);
}

function allRequests() {
  const plan = App.plan.obj;
  const list = [];
  for (const e of employeesSorted(plan, true)) {
    const doc = empDoc(e.id);
    if (!doc || !doc.obj) continue;
    for (const [id, r] of Object.entries(doc.obj.requests || {})) if (alive(r)) list.push({ id, emp: e, ...r });
  }
  return list.sort((a, b) => (a.from < b.from ? -1 : 1));
}

function statusChip(s) {
  const c = { offen: '#c48a10', genehmigt: '#2e9d5b', gemeldet: '#c0392b', abgelehnt: '#c0392b', zurückgezogen: '#9aa3ad' }[s] || '#888';
  return `<span class="chip" style="--c:${c}">${esc(s)}</span>`;
}

// ---------- Urlaube im Team (für alle sichtbar) ----------
// Anträge liegen verschlüsselt im Mitarbeiter-Dokument. Damit Kollegen sehen, wer schon Urlaub beantragt hat,
// steht zusätzlich eine kurze, öffentliche Kopie im Plan: plan.vacPublic[id] = { emp, from, to, kind, status }.
// Ohne Notiz und Antwort des Planers.
const pubKey = (empId, reqId) => `${empId}-${reqId}`;
function setPublic(p, empId, reqId, r) {
  p.vacPublic = p.vacPublic || {};
  p.vacPublic[pubKey(empId, reqId)] = { emp: empId, from: r.from, to: r.to, kind: r.kind === 'ZA' ? 'ZA' : 'Urlaub', status: r.status, updatedAt: now() };
}

// Offene Anträge (aus der öffentlichen Kopie)
function openPublic(plan) {
  return Object.values(plan.vacPublic || {}).filter((r) => alive(r) && r.status === 'offen' && plan.employees[r.emp] && alive(plan.employees[r.emp]));
}

// Wer ist zwischen from und to auf Urlaub? Genehmigt = im Plan als Urlaub eingetragen, beantragt = offener Antrag.
// kind = 'Urlaub' oder 'ZA': Zeitausgleich steht getrennt, eingeklappt unter den Urlauben (Tommy, 2026-12-11).
// Liefert zusammenhängende Zeiträume pro Person (Sonntage/Feiertage dürfen dazwischen liegen).
export function teamAway(plan, from, to, exceptId, kind = 'Urlaub') {
  const out = [];
  for (const e of employeesSorted(plan)) {
    if (e.id === exceptId) continue;
    let cur = null;
    for (let d = from; d <= to; d = K.addDays(d, 1)) {
      const pe = planEntry(plan, d, e.id);
      const st = pe && pe.kind === 'status' && pe.status === kind ? pe.status : null;
      if (st && cur && cur.kind === st && K.dayNum(d) - K.dayNum(cur.to) <= 2) { cur.to = d; cur.days.push(d); continue; }
      if (st) { cur = { e, kind: st, status: 'genehmigt', from: d, to: d, days: [d] }; out.push(cur); }
    }
  }
  for (const r of openPublic(plan)) {
    if (r.emp === exceptId || (r.kind === 'ZA' ? 'ZA' : 'Urlaub') !== kind || r.to < from || r.from > to) continue;
    const e = { id: r.emp, ...plan.employees[r.emp] };
    const days = requestDays(plan, r.from, r.to).filter((d) => d >= from && d <= to && employed(e, d) && isWorkDay(e, d));
    if (days.length) out.push({ e, kind: r.kind, status: 'beantragt', from: r.from, to: r.to, days });
  }
  return out.sort((a, b) => a.from.localeCompare(b.from) || a.e.name.localeCompare(b.e.name));
}

const fmtSpan = (a, b) => (a === b ? `${K.WOCHENTAGE[K.weekday(a)]} ${K.fmtDate(a, true)}` : `${K.fmtDate(a)} – ${K.fmtDate(b, true)}`);

// Kurzer Hinweistext für den Zeitraum-Dialog
function overlapText(plan, from, to, exceptId) {
  const list = teamAway(plan, from, to, exceptId);
  if (!list.length) return '';
  return 'Gleichzeitig auf Urlaub: ' + list.map((r) => `${r.e.name} ${fmtSpan(r.days[0], r.days[r.days.length - 1])} (${r.status === 'beantragt' ? 'beantragt' : 'genehmigt'})`).join(', ');
}

// Planer: öffentliche Kopie mit den Anträgen abgleichen (auch für Anträge von vor diesem Update)
function syncPublic(reqs) {
  const plan = App.plan.obj;
  const pub = plan.vacPublic || {};
  const t = K.today();
  const todo = reqs.filter((r) => {
    const cur = pub[pubKey(r.emp.id, r.id)];
    if (!cur) return r.status === 'offen' && r.to >= t;
    return cur.status !== r.status || cur.from !== r.from || cur.to !== r.to;
  });
  if (!todo.length) return;
  setTimeout(() => App.plan.update((p) => { for (const r of todo) setPublic(p, r.emp.id, r.id, r); }), 0);
}

function render(main) {
  const plan = App.plan.obj;
  const admin = isAdmin();
  const y = App.vyear;
  const emps = admin ? employeesSorted(plan).filter(tracked).filter((e) => !e.endDate || e.endDate >= `${y}-01-01`) : [{ id: App.cfg.empId, ...plan.employees[App.cfg.empId] }];
  const acc = emps.map((e) => ({ e, v: vacationAccount(plan, e) }));
  const reqs = admin ? allRequests() : Object.entries((App.me.doc.obj.requests) || {}).filter(([, r]) => alive(r)).map(([id, r]) => ({ id, emp: emps[0], ...r })).sort((a, b) => (a.from < b.from ? 1 : -1));
  const open = reqs.filter((r) => r.status === 'offen');
  if (admin) syncPublic(reqs);

  const toolbar = `
    <div class="toolbar">
      <div class="nav-group">
        <button class="icon-btn" data-act="vyear" data-d="-1" aria-label="Voriges Jahr">‹</button>
        <div class="period"><b>Urlaub ${y}</b></div>
        <button class="icon-btn" data-act="vyear" data-d="1" aria-label="Nächstes Jahr">›</button>
      </div>
      <div class="nav-group">
        ${jumpToggleHtml()}
        ${admin ? '<button class="btn small ghost" data-act="vac-pdf">PDF</button>' : ''}
        ${admin ? '<button class="btn small primary" data-act="v-enter">Urlaub eintragen</button>' : '<button class="btn small" data-act="v-sick">Krank melden</button><button class="btn small primary" data-act="v-request">Urlaub beantragen</button>'}
      </div>
    </div>`;

  const T = (t) => `${K.fmtNum(Math.round(t * 10) / 10)} T`;
  const accTable = `
    <h3>Urlaubskonto heute (in Tagen)</h3>
    <div class="table-scroll"><table class="times">
      <thead><tr><th>Person</th><th>Urlaubsjahr</th><th class="num">Anspruch pro Jahr</th><th class="num">Stand heute</th><th class="num">Geplant</th><th class="num">Rest</th><th class="num">Kommt noch dazu</th></tr></thead>
      <tbody>${acc.map(({ e, v }) => `<tr><td class="nowrap"><span class="dot" style="background:${safeColor(e.color)}"></span>${esc(e.name)}${e.startDate ? '' : (admin ? ' <span class="gap" title="Eintrittsdatum fehlt">Eintritt?</span>' : '')}</td>
          <td class="nowrap">${K.fmtDate(v.ujFrom)}–${K.fmtDate(v.ujTo, true)}<small>+ ${K.fmtNum(Math.round(v.monatT * 100) / 100)} T pro Monat</small></td>
          <td class="num"><b>${K.fmtNum(v.jahrT)} Tage</b><small>${esc(plan.settings.vacationWeeks)} Wochen</small></td>
          <td class="num">${T(v.standT)}</td><td class="num">${T(v.geplantT)}</td>
          <td class="num"><b class="${v.restT < 0 ? 'neg' : ''}">${T(v.restT)}</b></td>
          <td class="num">${T(v.nochT)}<small>${v.next ? 'nächste am ' + K.fmtDate(v.next) : ''}</small></td></tr>`).join('')}</tbody>
    </table></div>
    <p class="hint">Urlaub wird in Tagen gerechnet: ${esc(plan.settings.vacationWeeks)} Wochen × Arbeitstage pro Woche (Vollzeit 25 Tage). Jeden Monat am Tag des Eintritts kommt ein Zwölftel dazu, das Urlaubsjahr beginnt jeweils am Eintrittstag. Stand heute = Resturlaub am Stichtag + bisher erworben − genommen. Rest = Stand heute − schon eingetragener künftiger Urlaub. Feiertage und freie Tage der Person zählen nicht als Urlaubstag. Im Dienstplan und in den Zeiten zählt ein Urlaubstag mit dem Tagessoll (Vollzeit 7,7 h = 7:42).${admin ? ' Eintritt, Stichtag und Resturlaub stellst du unter Einstellungen → Mitarbeiter ein.' : ''}</p>`;

  const reqList = (list, title) => list.length ? `
    <h3>${title}</h3>
    <ul class="req-list">${list.map((r) => {
      const sick = r.kind === 'Krankenstand';
      const n = sick ? Object.keys(r.prev || {}).length : requestDays(plan, r.from, r.to).filter((d) => employed(r.emp, d)).length;
      return `<li>
        <div><b>${admin ? esc(r.emp.name) + ': ' : ''}${esc(r.kind || 'Urlaub')} ${fmtSpan(r.from, r.to)}</b>
        <small>${n} ${n === 1 ? 'Tag' : 'Tage'}${r.retro ? ' · rückwirkend' : ''}${r.note ? ' · ' + esc(r.note) : ''}${r.reply ? ' · Antwort: ' + esc(r.reply) : ''}</small></div>
        <div class="req-actions">${statusChip(r.status)}
          ${admin && r.status === 'offen' ? `<button class="btn small primary" data-act="v-approve" data-e="${esc(r.emp.id)}" data-r="${esc(r.id)}">Genehmigen</button><button class="btn small" data-act="v-reject" data-e="${esc(r.emp.id)}" data-r="${esc(r.id)}">Ablehnen</button>` : ''}
          ${!admin && r.status === 'offen' ? `<button class="btn small" data-act="v-withdraw" data-r="${esc(r.id)}">Zurückziehen</button>` : ''}
          ${!admin && sick && r.status === 'gemeldet' ? `<button class="btn small" data-act="v-sick-undo" data-r="${esc(r.id)}">Zurücknehmen</button>` : ''}
        </div></li>`;
    }).join('')}</ul>` : '';

  // Jahresübersicht: Wochen × Personen
  const mon0 = K.mondayOf(`${y}-01-01`);
  const weeks = [];
  for (let w = mon0; w <= `${y}-12-31`; w = K.addDays(w, 7)) weeks.push(w);
  const pend = new Map(); // empId -> Set der beantragten Tage
  for (const r of openPublic(plan)) {
    if (r.kind === 'ZA' || r.to < `${y}-01-01` || r.from > `${y}-12-31`) continue;
    const s = pend.get(r.emp) || new Set();
    for (const d of requestDays(plan, r.from, r.to)) s.add(d);
    pend.set(r.emp, s);
  }
  const overview = `
    <h3>Wer ist wann weg?</h3>
    <div class="table-scroll"><table class="yearview">
      <thead><tr><th class="sticky"></th>${weeks.map((w) => { const p = K.parseIso(K.addDays(w, 3)); const first = p.d <= 7; return `<th title="KW ${K.isoWeek(w)}" class="${w === K.mondayOf(K.today()) ? 'today' : ''}">${first && p.y === y ? K.MONATE[p.m - 1].slice(0, 3) : ''}</th>`; }).join('')}</tr></thead>
      <tbody>${employeesSorted(plan).map((e) => `<tr class="${e.id === App.cfg.empId ? 'me' : ''}" style="--c:${safeColor(e.color, '#2e9d5b')}"><th class="sticky"><span class="dot" style="background:${safeColor(e.color)}"></span>${esc(e.name)}</th>${weeks.map((w) => {
        let u = 0, k = 0, b = 0;
        const ps = pend.get(e.id);
        for (let i = 0; i < 6; i++) {
          const d = K.addDays(w, i);
          const pe = planEntry(plan, d, e.id);
          if (pe && pe.kind === 'status' && (pe.status === 'Urlaub' || (admin && pe.status === 'ZA'))) u++;
          else if (ps && ps.has(d)) b++;
          if (admin && pe && pe.kind === 'status' && pe.status === 'Krankenstand') k++;
        }
        const cls = u >= 4 ? 'v3' : u >= 2 ? 'v2' : u ? 'v1' : b ? 'b' : k ? 'k' : '';
        return `<td class="${cls}" title="KW ${K.isoWeek(w)}: ${u ? u + (admin ? ' Tage Urlaub/ZA' : ' Tage Urlaub') : ''}${b ? ' ' + b + ' Tage beantragt' : ''}${k ? ' ' + k + ' Tage krank' : ''}"></td>`;
      }).join('')}</tr>`).join('')}</tbody>
    </table></div>
    <div class="legend" style="--c:#5b6b7d"><span><i class="v1"></i>1 Tag</span><span><i class="v2"></i>2–3 Tage</span><span><i class="v3"></i>ganze Woche</span><span><i class="b"></i>beantragt</span>${admin ? '<span><i class="k"></i>Krankenstand</span>' : ''}<span class="muted">(Urlaub in der Farbe der Person)</span></div>`;

  // Alle Urlaube des Jahres als Liste (zusammenhängende Tage zusammengefasst)
  const collect = (status) => {
    const out = [];
    for (const e of employeesSorted(plan)) {
      let cur = null;
      for (let d = `${y}-01-01`; d <= `${y}-12-31`; d = K.addDays(d, 1)) {
        const pe = planEntry(plan, d, e.id);
        const st = pe && pe.kind === 'status' && pe.status === status ? pe.status : null;
        if (st && cur && cur.st === st && K.dayNum(d) - K.dayNum(cur.to) <= 2) { cur.to = d; cur.n++; continue; }
        if (st) { cur = { e, st, from: d, to: d, n: 1 }; out.push(cur); }
      }
    }
    return out.sort((a, b) => a.from.localeCompare(b.from) || a.e.name.localeCompare(b.e.name));
  };
  const all = admin ? collect('Urlaub') : [];
  const allZA = admin ? collect('ZA') : [];
  const today = K.today();
  const fmtR = (r) => (r.from === r.to ? `${K.WOCHENTAGE[K.weekday(r.from)]} ${K.fmtDate(r.from, true)}` : `${K.fmtDate(r.from)} – ${K.fmtDate(r.to, true)}`);
  const allList = admin ? `<section class="card"><div class="card-head"><h2>Alle Urlaube ${y}</h2></div>
    ${all.length ? [['Geplant', all.filter((r) => r.to >= today)], ['Bereits genommen', all.filter((r) => r.to < today).reverse()]].filter(([, l]) => l.length).map(([h, l]) => `<h3>${h} (${l.reduce((a, r) => a + r.n, 0)} Tage)</h3><ul class="list vac-list">${l.map((r) => `<li class="${r.to < today ? 'past' : r.from <= today ? 'now' : ''}"><span class="dot" style="background:${safeColor(r.e.color)}"></span><div class="grow"><b>${esc(r.e.name)}</b><small>${fmtR(r)}</small></div><span class="small">${r.n} ${r.n === 1 ? 'Tag' : 'Tage'}${r.from <= today && r.to >= today ? ' · <b>jetzt</b>' : ''}</span><button class="btn small" data-act="v-edit" data-e="${esc(r.e.id)}" data-from="${esc(r.from)}" data-to="${esc(r.to)}" aria-label="Urlaub von ${esc(r.e.name)} bearbeiten">Bearbeiten</button></li>`).join('')}</ul>`).join('') : '<p class="muted">Noch keine Urlaube eingetragen.</p>'}
    ${allZA.length ? (() => {
      const fut = allZA.filter((r) => r.to >= today), past = allZA.filter((r) => r.to < today).reverse();
      return `<details class="saldo-detail za-fold"><summary><b>Zeitausgleich ${y}</b> <span class="muted small">(${fut.length} geplant, ${past.length} vorbei)</span></summary>
        ${[['Geplant', fut], ['Bereits genommen', past]].filter(([, l]) => l.length).map(([h, l]) => `<h3>${h} (${l.reduce((a, r) => a + r.n, 0)} Tage)</h3><ul class="list vac-list">${l.map((r) => `<li class="${r.to < today ? 'past' : r.from <= today ? 'now' : ''}"><span class="dot" style="background:${safeColor(r.e.color)}"></span><div class="grow"><b>${esc(r.e.name)}</b><small>${fmtR(r)}</small></div><span class="small">${r.n} ${r.n === 1 ? 'Tag' : 'Tage'}${r.from <= today && r.to >= today ? ' · <b>jetzt</b>' : ''}</span></li>`).join('')}</ul>`).join('')}</details>`;
    })() : ''}
  </section>` : '';

  // Mitarbeiter: Urlaube der Kollegen ab heute (genehmigt und beantragt), damit sich Urlaube nicht doppeln
  const teamFrom = today > `${y}-01-01` ? today : `${y}-01-01`;
  const team = !admin && teamFrom <= `${y}-12-31` ? teamAway(plan, teamFrom, `${y}-12-31`, App.cfg.empId) : [];
  const teamZA = !admin && teamFrom <= `${y}-12-31` ? teamAway(plan, teamFrom, `${y}-12-31`, App.cfg.empId, 'ZA') : [];
  const teamList = !admin ? `<h3>Urlaube der Kollegen ${y}</h3>
    ${team.length ? `<ul class="list vac-list">${team.map((r) => `<li class="${r.from <= today ? 'now' : ''}"><span class="dot" style="background:${safeColor(r.e.color)}"></span><div class="grow"><b>${esc(r.e.name)}</b><small>${fmtSpan(r.from, r.to)}</small></div>${statusChip(r.status)}</li>`).join('')}</ul>` : '<p class="muted">Ab heute hat sonst niemand Urlaub eingetragen oder beantragt.</p>'}
    ${teamZA.length ? `<details class="saldo-detail za-fold"><summary><b>Zeitausgleich der Kollegen</b> <span class="muted small">(${teamZA.length})</span></summary><ul class="list vac-list">${teamZA.map((r) => `<li class="${r.from <= today ? 'now' : ''}"><span class="dot" style="background:${safeColor(r.e.color)}"></span><div class="grow"><b>${esc(r.e.name)}</b><small>${fmtSpan(r.from, r.to)}</small></div>${statusChip(r.status)}</li>`).join('')}</ul></details>` : ''}
    <p class="hint">Hier siehst du nur Name, Zeitraum und ob der Urlaub genehmigt oder erst beantragt ist. Beim Beantragen zeigt die App, wer im gewählten Zeitraum schon weg ist.</p>` : '';

  const myDays = !admin ? `<h3>Eingetragene Urlaubstage ${y}</h3><p>${ranges(acc[0].v.tage).join(', ') || '<span class="muted">Keine</span>'}</p>` : '';

  // Planer: Urlaubskonten unter der Übersicht, eingeklappt (Zustand wird gemerkt)
  const accFold = admin ? `<details class="saldo-detail acc-fold" ${LS.get('dp.vacAcc') === 'open' ? 'open' : ''}><summary><b>Urlaubskonten aller Mitarbeiter</b> <span class="muted small">(${acc.length} Personen)</span></summary>${accTable.replace('<h3>Urlaubskonto heute (in Tagen)</h3>', '<p class="small muted">Stand heute, in Tagen</p>')}</details>` : '';
  main.innerHTML = toolbar
    + (admin && open.length ? reqList(open, `Offene Anträge (${open.length})`) : '')
    + (admin ? overview + accFold : accTable + myDays + teamList + overview)
    + (admin ? reqList(reqs.filter((r) => r.status !== 'offen' && r.to >= `${y}-01-01` && r.from <= `${y}-12-31`), 'Erledigte Anträge und Krankmeldungen') : reqList(reqs, 'Meine Anträge und Krankmeldungen'))
    + allList;
  maybeJump(main);
}

act('vyear', ({ d }) => { App.vyear += +d; render(document.getElementById('main')); });

function writeDays(p, empId, days, status) {
  const t = now();
  const emp = p.employees[empId];
  for (const d of days) {
    if (!employed(emp, d)) continue;
    setEntry(p, d, empId, { kind: 'status', status }, t);
  }
}

// Tage im Zeitraum, für die schon Zeiten erfasst sind
function recordedDays(empId, from, to) {
  const doc = empDoc(empId);
  const times = (doc && doc.obj && doc.obj.times) || {};
  return requestDays(App.plan.obj, from, to).filter((d) => alive(times[d]));
}

// Aufruf aus dem Dialog eines Tages (Plan/Zeiten): diesen zuerst schließen
function closeModals() {
  document.querySelectorAll('.modal-wrap').forEach((w) => w.remove());
  document.body.classList.remove('modal-open');
}

async function rangeDialog(title, { withEmp, withNote, okLabel, initial, withDelete, empId, sick }) {
  const plan = App.plan.obj;
  const t = K.today();
  const kind0 = initial && initial.kind === 'ZA' ? 'ZA' : 'Urlaub';
  return openModal({
    title,
    body: `
      ${withEmp ? `<label class="field"><span>Mitarbeiter</span><select name="emp">${employeesSorted(plan).map((e) => `<option value="${esc(e.id)}">${esc(e.name)}</option>`).join('')}</select></label>` : ''}
      <input type="hidden" name="from" value=""><input type="hidden" name="to" value="">
      <p class="small muted rc-hint">Ersten Tag antippen, dann den letzten Tag. Für einen einzelnen Tag einfach zweimal antippen.${withNote ? ' Rückwirkend geht auch: mit ‹ zurückblättern.' : ''}${sick ? '' : ' Tage mit Punkt: da hat schon jemand anderer Urlaub.'}</p>
      <div class="rcal" id="rcal"></div>
      <div class="seg" ${sick ? 'hidden' : ''}><label><input type="radio" name="kind" value="Urlaub" ${kind0 === 'Urlaub' ? 'checked' : ''}><span>Urlaub</span></label><label><input type="radio" name="kind" value="ZA" ${kind0 === 'ZA' ? 'checked' : ''}><span>Zeitausgleich</span></label></div>
      ${withNote ? `<label class="field"><span>Notiz (optional, sieht nur der Planer)</span><input name="note" maxlength="120" placeholder="${sick ? 'z. B. Krankmeldung vom Arzt folgt' : 'z. B. Notfall in der Familie'}"></label>` : ''}
      <p class="calc" id="calc"></p>
      <p class="small overlap" id="overlap"></p>`,
    buttons: [{ label: 'Abbrechen', value: null }, ...(withDelete ? [{ label: 'Löschen', kind: 'danger', value: 'del' }] : []), { label: okLabel, kind: 'primary', value: 'ok' }],
    onOpen(root) {
      // Kalender zum Antippen: erster Tipp = Beginn, zweiter = Ende
      let from = (initial && initial.from) || '', to = (initial && initial.to) || '';
      let view = K.parseIso(from || t);
      const box = root.querySelector('#rcal');
      const who = () => (withEmp ? root.querySelector('[name=emp]').value : empId);
      const upd = () => {
        const ov = root.querySelector('#overlap');
        ov.textContent = from && !sick ? overlapText(plan, from, to || from, who()) : '';
        root.querySelector('[name=from]').value = from;
        root.querySelector('[name=to]').value = to || from;
        const calc = root.querySelector('#calc');
        if (!from) { calc.textContent = ''; return; }
        const b = to || from;
        const n = requestDays(plan, from, b).filter((d) => K.weekday(d) < 5).length;
        const retro = withNote && from < t ? ' · rückwirkend' : '';
        if (sick) {
          const s = sickDays(plan, empId, from, b);
          calc.textContent = `${fmtSpan(from, b)}: ${s.write.length} ${s.write.length === 1 ? 'Tag' : 'Tage'} Krankenstand${retro}${s.vacant.length ? ` · ${s.vacant.length} ${s.vacant.length === 1 ? 'Tag' : 'Tage'} Urlaub/Zeitausgleich bleiben vorerst, der Planer entscheidet` : ''}${to ? '' : ' · jetzt den letzten Tag antippen'}`;
          return;
        }
        calc.textContent = `${K.fmtDate(from, true)}${b !== from ? ` bis ${K.fmtDate(b, true)}` : ''}: ${n} Arbeitstage (Mo–Fr, ohne Feiertage)${retro}${to ? '' : ' · jetzt den letzten Tag antippen'}`;
      };
      const draw = () => {
        const { y, m } = view;
        const days = K.monthDays(y, m);
        const lead = K.weekday(days[0]);
        const b = to || from;
        // Tage, an denen Kollegen weg sind (genehmigt oder beantragt), markieren
        const busy = new Map();
        if (!sick) for (const r of teamAway(plan, days[0], days[days.length - 1], who())) for (const d of r.days) busy.set(d, [...(busy.get(d) || []), r.e.name]);
        box.innerHTML = `<div class="rc-head"><button type="button" class="icon-btn" data-rc="-1" aria-label="Voriger Monat">‹</button><b>${K.MONATE[m - 1]} ${y}</b><button type="button" class="icon-btn" data-rc="1" aria-label="Nächster Monat">›</button></div>
          <div class="rc-grid">${['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'].map((w) => `<span class="rc-wd">${w}</span>`).join('')}${'<span></span>'.repeat(lead)}${days.map((d) => {
            const wd = K.weekday(d);
            const cls = [wd >= 5 ? 'we' : '', K.holidayName(d, plan.settings) ? 'hol' : '', d === t ? 'now' : '',
              from && d >= from && d <= b ? 'sel' : '', d === from ? 'start' : '', d === b && from ? 'end' : '', busy.has(d) ? 'busy' : ''].filter(Boolean).join(' ');
            const bt = busy.has(d) ? ` title="Urlaub: ${esc(busy.get(d).join(', '))}"` : '';
            return `<button type="button" class="rc-day ${cls}" data-day="${d}"${bt}>${K.parseIso(d).d}</button>`;
          }).join('')}</div>`;
      };
      box.addEventListener('click', (e) => {
        const nav = e.target.closest('[data-rc]');
        if (nav) {
          let { y, m } = view; m += +nav.dataset.rc;
          if (m < 1) { m = 12; y--; } if (m > 12) { m = 1; y++; }
          view = { y, m }; draw(); return;
        }
        const b = e.target.closest('[data-day]');
        if (!b) return;
        const d = b.dataset.day;
        if (!from || to) { from = d; to = ''; } // neuer Zeitraum
        else if (d < from) { from = d; }
        else { to = d; }
        draw(); upd();
      });
      if (withEmp) root.querySelector('[name=emp]').addEventListener('change', () => { draw(); upd(); });
      draw(); upd();
    },
    onAction(v, root) {
      if (!v) return null;
      if (v === 'del') return { del: true };
      const f = formData(root);
      if (!f.from || !f.to || f.to < f.from) { toast('Zeitraum prüfen', 'error'); return false; }
      if (withNote) {
        // erfasste Arbeitszeit würde zusätzlich zählen: zuerst löschen
        const rec = recordedDays(empId, f.from, f.to);
        if (rec.length) { toast(`Am ${rec.map((d) => K.fmtDate(d)).join(', ')} sind schon Zeiten erfasst. Bitte zuerst unter „Zeiten“ löschen oder den Zeitraum ändern.`, 'error'); return false; }
      }
      if (sick) {
        const s = sickDays(App.plan.obj, empId, f.from, f.to);
        if (!s.write.length && !s.vacant.length) { toast('In diesem Zeitraum hast du keine Arbeitstage oder bist schon krank gemeldet', 'error'); return false; }
      }
      return f;
    },
  });
}

act('v-enter', async () => {
  const f = await rangeDialog('Urlaub eintragen', { withEmp: true, okLabel: 'Eintragen' });
  if (!f) return;
  const days = requestDays(App.plan.obj, f.from, f.to);
  App.plan.update((p) => writeDays(p, f.emp, days, f.kind));
  toast(`${days.length} Tage eingetragen`);
});

// Eingetragenen Urlaub (zusammenhängender Zeitraum aus „Alle Urlaube“) ändern oder löschen
act('v-edit', async ({ e, from, to }) => {
  const plan = App.plan.obj;
  const emp = plan.employees[e];
  if (!emp || !from || !to) return;
  // nur die Tage, die wirklich als Urlaub eingetragen sind
  const oldDays = [];
  for (let d = from; d <= to; d = K.addDays(d, 1)) {
    const pe = planEntry(plan, d, e);
    if (pe && pe.kind === 'status' && pe.status === 'Urlaub') oldDays.push(d);
  }
  if (!oldDays.length) return;
  const f = await rangeDialog(`Urlaub bearbeiten: ${emp.name}`, { okLabel: 'Speichern', withDelete: true, empId: e, initial: { from, to, kind: 'Urlaub' } });
  if (!f) return;
  if (f.del) {
    if (!(await confirmBox(`Urlaub von ${emp.name} ${K.fmtDate(from, true)}${from !== to ? ' – ' + K.fmtDate(to, true) : ''} löschen (${oldDays.length} ${oldDays.length === 1 ? 'Tag' : 'Tage'})?`, 'Löschen', true))) return;
    App.plan.update((p) => { const t = now(); for (const d of oldDays) setEntry(p, d, e, null, t); });
    toast('Urlaub gelöscht');
    return;
  }
  const days = requestDays(App.plan.obj, f.from, f.to);
  App.plan.update((p) => {
    const t = now();
    const keep = new Set(days);
    for (const d of oldDays) if (!keep.has(d)) setEntry(p, d, e, null, t);
    writeDays(p, e, days, f.kind);
  });
  toast(`Geändert: ${K.fmtDate(f.from, true)}${f.from !== f.to ? ' – ' + K.fmtDate(f.to, true) : ''}`);
});

act('v-request', async ({ d }) => {
  closeModals();
  const f = await rangeDialog('Urlaub beantragen', { withNote: true, okLabel: 'Beantragen', empId: App.cfg.empId, initial: d ? { from: d, to: d } : null });
  if (!f) return;
  const id = randomId(8);
  const req = { from: f.from, to: f.to, kind: f.kind, note: f.note || '', status: 'offen', retro: f.from < K.today(), createdAt: now(), updatedAt: now() };
  App.me.doc.update((o) => { o.requests[id] = req; });
  App.plan.update((p) => setPublic(p, App.cfg.empId, id, req));
  toast('Antrag gestellt. Der Planer sieht ihn beim nächsten Öffnen.');
});

act('v-withdraw', async ({ r }) => {
  if (!(await confirmBox('Antrag zurückziehen?', 'Zurückziehen'))) return;
  App.me.doc.update((o) => { o.requests[r] = { ...o.requests[r], status: 'zurückgezogen', updatedAt: now() }; });
  const req = App.me.doc.obj.requests[r];
  if (req) App.plan.update((p) => setPublic(p, App.cfg.empId, r, req));
});

// Krank melden (Mitarbeiter): steht sofort im Plan, der Planer bekommt einen Hinweis.
// Die Meldung selbst (mit Notiz und den bisherigen Einträgen) liegt verschlüsselt im Mitarbeiter-Dokument.
act('v-sick', async ({ d }) => {
  closeModals();
  const empId = App.cfg.empId;
  const f = await rangeDialog('Krank melden', { withNote: true, okLabel: 'Krank melden', empId, sick: true, initial: d ? { from: d, to: d } : null });
  if (!f) return;
  const id = randomId(8);
  const t = now();
  const { write, vacant } = sickDays(App.plan.obj, empId, f.from, f.to);
  let prev = {};
  App.plan.update((p) => { prev = writeSick(p, empId, write, t); });
  App.me.doc.update((o) => { o.requests[id] = { from: f.from, to: f.to, kind: 'Krankenstand', note: f.note || '', status: 'gemeldet', retro: f.from < K.today(), prev, vacant, createdAt: t, updatedAt: t }; });
  toast('Krank gemeldet. Gute Besserung!');
});

act('v-sick-undo', async ({ r }) => {
  const req = App.me.doc.obj.requests[r];
  if (!req || req.status !== 'gemeldet') return;
  if (!(await confirmBox(`Krankmeldung ${fmtSpan(req.from, req.to)} zurücknehmen? Deine bisherigen Dienste kommen wieder in den Plan.`, 'Zurücknehmen'))) return;
  const t = now();
  App.plan.update((p) => undoSick(p, App.cfg.empId, req.prev, t));
  App.me.doc.update((o) => { o.requests[r] = { ...o.requests[r], status: 'zurückgezogen', updatedAt: t }; });
  toast('Krankmeldung zurückgenommen');
});

act('v-approve', async ({ e, r }) => {
  const doc = empDoc(e);
  const req = doc.obj.requests[r];
  const plan = App.plan.obj;
  const days = requestDays(plan, req.from, req.to);
  // Konflikte zeigen: wer ist an diesen Tagen schon weg?
  const away = [];
  for (const d of days) {
    for (const o of employeesSorted(plan)) {
      if (o.id === e) continue;
      const pe = planEntry(plan, d, o.id);
      if (pe && pe.kind === 'status' && ['Urlaub', 'ZA', 'Krankenstand'].includes(pe.status)) away.push(`${o.name} ${K.fmtDate(d)}`);
    }
  }
  for (const o of openPublic(plan)) {
    if (o.emp === e || o.to < req.from || o.from > req.to) continue;
    away.push(`${plan.employees[o.emp].name} beantragt ${K.fmtDate(o.from > req.from ? o.from : req.from)}–${K.fmtDate(o.to < req.to ? o.to : req.to)}`);
  }
  const empE = { id: e, ...plan.employees[e] };
  const v = vacationAccount(plan, empE);
  const nT = req.kind === 'ZA' ? 0 : days.filter((d) => !K.holidayName(d, plan.settings) && isWorkDay(empE, d)).length;
  const worked = recordedDays(e, req.from, req.to);
  const msg = `${plan.employees[e].name}: ${req.kind || 'Urlaub'} ${K.fmtDate(req.from, true)}–${K.fmtDate(req.to, true)} genehmigen?${req.from < K.today() ? ' Der Antrag gilt rückwirkend.' : ''}${worked.length ? ` Achtung: Am ${worked.map((d) => K.fmtDate(d)).join(', ')} sind Arbeitszeiten erfasst.` : ''}${nT ? ` Rest danach ${K.fmtNum(Math.round((v.restT - nT) * 10) / 10)} Tage.` : ''}`
    + (away.length ? ` Gleichzeitig weg: ${away.slice(0, 8).join(', ')}${away.length > 8 ? ' …' : ''}` : '');
  if (!(await confirmBox(msg, 'Genehmigen'))) return;
  App.plan.update((p) => writeDays(p, e, days, req.kind || 'Urlaub'));
  doc.update((o) => { o.requests[r] = { ...o.requests[r], status: 'genehmigt', updatedAt: now() }; });
  App.plan.update((p) => setPublic(p, e, r, { ...req, status: 'genehmigt' }));
  toast('Genehmigt und im Plan eingetragen');
});

act('v-reject', async ({ e, r }) => {
  const doc = empDoc(e);
  const reason = await openModal({
    title: 'Antrag ablehnen',
    body: '<label class="field"><span>Begründung (optional, sieht der Mitarbeiter)</span><input name="reply" maxlength="120"></label>',
    buttons: [{ label: 'Abbrechen', value: null }, { label: 'Ablehnen', kind: 'danger', value: 'ok' }],
    onAction(v, root) { return v ? root.querySelector('[name=reply]').value : null; },
  });
  if (reason === null) return;
  doc.update((o) => { o.requests[r] = { ...o.requests[r], status: 'abgelehnt', reply: reason, updatedAt: now() }; });
  App.plan.update((p) => setPublic(p, e, r, { ...doc.obj.requests[r] }));
});

registerView('vacation', { title: 'Urlaub', icon: '🌴', roles: ['admin', 'employee'], render });

document.addEventListener('toggle', (e) => {
  if (e.target.classList && e.target.classList.contains('acc-fold')) LS.set('dp.vacAcc', e.target.open ? 'open' : 'closed');
}, true);
