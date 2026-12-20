// Own names for boards ("Kilter left"), kept per Web Bluetooth device id. The advertised name is not unique
// (two controllers in one gym can both send "Kilter Board 751215"), the device id Chrome assigns per site is.

const KEY = 'bv.boardNames';
const MAX_LEN = 40;

function read(storage) {
  try { const v = JSON.parse(storage?.getItem(KEY) || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
}

/** Own name for this device id, or '' when none was given. */
export function getNickname(id, storage = globalThis.localStorage) {
  if (!id) return '';
  return read(storage)[id]?.nick || '';
}

/** Store (or with an empty name: forget) the own name for a device id. Returns the cleaned name. */
export function setNickname(id, nick, advertised = '', storage = globalThis.localStorage) {
  if (!id) return '';
  const clean = String(nick ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_LEN);
  const all = read(storage);
  if (clean) all[id] = { nick: clean, name: advertised || all[id]?.name || '', at: new Date().toISOString() };
  else delete all[id];
  try { storage?.setItem(KEY, JSON.stringify(all)); } catch { /* private mode: name lives for this session only */ }
  return clean;
}

/**
 * Own name for a board that just connected. Chrome keeps a device id only while it remembers the permission (without
 * the new permissions backend possibly only until Chrome restarts). Unknown id: saved boards with the same advertised
 * name are returned as `choices`, so the person confirms which one it is (names can repeat, so never guess silently).
 */
export function resolveNickname(id, advertised, storage = globalThis.localStorage) {
  const nick = getNickname(id, storage);
  if (nick || !id) return { nick, choices: [] };
  return { nick: '', choices: listNicknames(storage).filter((b) => b.name && b.name === advertised) };
}

/** Give a saved name to a new device id (same board, new id). */
export function moveNickname(fromId, toId, storage = globalThis.localStorage) {
  const all = read(storage);
  if (!all[fromId] || fromId === toId) return getNickname(toId, storage);
  all[toId] = { ...all[fromId], at: new Date().toISOString() };
  delete all[fromId];
  try { storage?.setItem(KEY, JSON.stringify(all)); } catch { /* ignore */ }
  return all[toId].nick;
}

/** Forget a saved board. */
export function forgetNickname(id, storage = globalThis.localStorage) { return setNickname(id, '', '', storage); }

/** All boards with an own name, sorted by it: [{ id, nick, name }]. */
export function listNicknames(storage = globalThis.localStorage) {
  return Object.entries(read(storage)).filter(([, v]) => v?.nick).map(([id, v]) => ({ id, nick: v.nick, name: v.name || '' })).sort((a, b) => a.nick.localeCompare(b.nick));
}

/** What to show for a board: own name first, the advertised name in brackets so the picker entry can still be matched. */
export function boardLabel(nick, advertised) {
  if (nick && advertised && nick !== advertised) return `${nick} (${advertised})`;
  return nick || advertised || 'Board';
}

/**
 * LED positions for the "Identify" blink: the `perCorner` mapped LEDs nearest each wall corner when enough are mapped,
 * otherwise every `stride`-th position of the range, so the whole wall flashes without any LED scan.
 */
export function identifyPositions(leds = [], range = 1024, stride = 4, perCorner = 3) {
  if (leds.length >= 4 * perCorner) {
    const score = [(l) => l.x + l.y, (l) => -l.x + l.y, (l) => l.x - l.y, (l) => -l.x - l.y]; // top-left, top-right, bottom-left, bottom-right
    const pick = new Set(score.flatMap((f) => [...leds].sort((a, b) => f(a) - f(b)).slice(0, perCorner).map((l) => l.pos)));
    if (pick.size === 4 * perCorner) return [...pick].sort((a, b) => a - b);
  }
  const out = [];
  for (let p = 0; p < Math.min(range, 4096); p += stride) out.push(p);
  return out;
}

// ---------- which saved profile (wall setup) belongs to which board ----------
const PKEY = 'bv.boardProfiles';
const readP = (storage) => { try { const v = JSON.parse(storage?.getItem(PKEY) || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };

/** The serial in a Bluetooth name such as "Kilter Board#751215@3" or "Kilter Board 751215" ('' when there is none). */
export function serialOf(name = '') { const m = /#\s*(\d{4,})/.exec(name) || /(\d{5,})/.exec(name); return m ? m[1] : ''; }

/** Profile id remembered for this board: by device id first, else by the serial in its name (survives a new device id). */
export function getBoardProfile(id, name = '', storage = globalThis.localStorage) {
  const all = readP(storage), s = serialOf(name);
  return (id && all[`id:${id}`]) || (s && all[`serial:${s}`]) || '';
}
/** Remember `profileId` for this board under both keys. */
export function setBoardProfile(id, name, profileId, storage = globalThis.localStorage) {
  const all = readP(storage), s = serialOf(name);
  if (id) all[`id:${id}`] = profileId;
  if (s) all[`serial:${s}`] = profileId;
  try { storage?.setItem(PKEY, JSON.stringify(all)); } catch { /* private mode: remembered for this session only */ }
}
/** Forget every board that pointed at this profile (profile deleted). */
export function forgetBoardProfiles(profileId, storage = globalThis.localStorage) {
  const all = readP(storage);
  for (const k of Object.keys(all)) if (all[k] === profileId) delete all[k];
  try { storage?.setItem(PKEY, JSON.stringify(all)); } catch { /* ignore */ }
}
