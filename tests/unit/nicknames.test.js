import test from 'node:test';
import assert from 'node:assert/strict';
import { getBoardProfile, setBoardProfile, forgetBoardProfiles, serialOf, getNickname, setNickname, boardLabel, identifyPositions, resolveNickname, moveNickname, listNicknames, forgetNickname } from '../../src/board/nicknames.js';
import { AuroraBoard, MockTransport, decodeStream, encodeColor } from '../../src/board/aurora.js';

const mem = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) }; };

test('nicknames are kept per device id, not per advertised name', () => {
  const st = mem();
  setNickname('idA', 'Kilter left', 'Kilter Board 751215', st);
  setNickname('idB', '  Kilter   right ', 'Kilter Board 751215', st);
  assert.equal(getNickname('idA', st), 'Kilter left');
  assert.equal(getNickname('idB', st), 'Kilter right');
  assert.equal(getNickname('idC', st), '');
  assert.equal(getNickname(null, st), '');
  setNickname('idA', '', '', st);
  assert.equal(getNickname('idA', st), '');
  assert.equal(getNickname('idB', st), 'Kilter right');
  assert.equal(setNickname('idD', 'x'.repeat(80), '', st).length, 40);
});

test('broken storage does not throw', () => {
  const st = { getItem: () => '{not json', setItem: () => { throw new Error('quota'); } };
  assert.equal(getNickname('a', st), '');
  assert.equal(setNickname('a', 'Wall', '', st), 'Wall');
});

test('label shows own name with the advertised one for the picker', () => {
  assert.equal(boardLabel('Kilter left', 'Kilter Board 751215'), 'Kilter left (Kilter Board 751215)');
  assert.equal(boardLabel('', 'Kilter Board 751215'), 'Kilter Board 751215');
  assert.equal(boardLabel('', ''), 'Board');
});

test('identify uses the LEDs nearest each corner when mapped, else a spread over the range', () => {
  const leds = [];
  for (let y = 0; y < 10; y++) for (let x = 0; x < 10; x++) leds.push({ pos: y * 10 + x, x: x * 10, y: y * 10 });
  const pos = identifyPositions(leds, 1024);
  assert.equal(pos.length, 12);
  for (const corner of [0, 9, 90, 99]) assert.ok(pos.includes(corner), `corner ${corner}`);
  const spread = identifyPositions([], 100, 4);
  assert.equal(spread.length, 25);
  assert.equal(spread[24], 96);
});

test('identify blinks, switches off and restores the previous state', async () => {
  const frames = [];
  const board = new AuroraBoard(new MockTransport((b) => frames.push(...decodeStream(b))));
  await board.connect();
  await board.setLeds([{ pos: 5, r: 0, g: 255, b: 0 }]);
  frames.length = 0;
  await board.identify([1, 2], { flashes: 2, onMs: 1, offMs: 1 });
  const states = frames.map((f) => f.leds.map((l) => `${l.pos}:${l.color}`).join(','));
  const c = encodeColor(0, 255, 255), m = encodeColor(255, 0, 255), g = encodeColor(0, 255, 0);
  assert.deepEqual(states, [`1:${c},2:${c}`, '1:0,2:0', `1:${m},2:${m}`, '1:0,2:0', `5:${g}`]);
  frames.length = 0;
  await board.setLeds([{ pos: 5, r: 0, g: 255, b: 0 }]);
  assert.equal(frames.length, 0, 'state is still known after identify');
});

test('unknown id: same-named saved boards are offered, never picked silently', () => {
  const st = mem();
  setNickname('a', 'Left', 'Kilter Board 751215', st);
  setNickname('b', 'Middle', 'Kilter Board 751215', st);
  setNickname('c', 'Right', 'Kilter Board 751512', st);
  assert.deepEqual(resolveNickname('a', 'Kilter Board 751215', st), { nick: 'Left', choices: [] });
  assert.deepEqual(resolveNickname('new', 'Kilter Board 751215', st).choices.map((c) => c.nick), ['Left', 'Middle']);
  assert.deepEqual(resolveNickname('new', 'Kilter Board 751512', st).choices.map((c) => c.nick), ['Right']);
  assert.deepEqual(resolveNickname('new', 'Other', st), { nick: '', choices: [] });
  assert.equal(moveNickname('b', 'new', st), 'Middle');
  assert.equal(getNickname('b', st), '');
  assert.equal(getNickname('new', st), 'Middle');
  assert.deepEqual(listNicknames(st).map((b) => b.nick), ['Left', 'Middle', 'Right']);
  forgetNickname('a', st);
  assert.deepEqual(listNicknames(st).map((b) => [b.id, b.nick, b.name]), [['new', 'Middle', 'Kilter Board 751215'], ['c', 'Right', 'Kilter Board 751512']]);
});

test('profile per board: by device id, falling back to the serial in the Bluetooth name', () => {
  const st = mem();
  assert.equal(serialOf('Kilter Board#751215@3'), '751215'); assert.equal(serialOf('Kilter Board 751215'), '751215'); assert.equal(serialOf('Board'), '');
  setBoardProfile('idA', 'Kilter Board#751215@3', 'p1', st);
  assert.equal(getBoardProfile('idA', 'x', st), 'p1');
  assert.equal(getBoardProfile('newId', 'Kilter Board#751215@3', st), 'p1');   // Chrome gave the board a new id
  assert.equal(getBoardProfile('newId', 'Kilter Board#999999@3', st), '');
  setBoardProfile('idB', 'Kilter Board', 'p2', st);                            // no serial: id only
  assert.equal(getBoardProfile('idB', '', st), 'p2');
  forgetBoardProfiles('p1', st);
  assert.equal(getBoardProfile('idA', 'Kilter Board#751215@3', st), '');
  assert.equal(getBoardProfile('idB', '', st), 'p2');
});
