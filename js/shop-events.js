// Turniere und Sonder-Events von der Homepage (events.json, alle paar Stunden von GitHub Actions aktualisiert).

import { setShopEvents } from './model.js';

let last = '';

// true, wenn sich etwas geändert hat
export async function loadShopEvents() {
  try {
    const r = await fetch('events.json');
    if (!r.ok) return false;
    const text = await r.text();
    if (text === last) return false;
    setShopEvents(JSON.parse(text).events);
    last = text;
    return true;
  } catch (e) { console.warn('Shop-Events nicht geladen', e); return false; }
}
