import test from 'node:test';
import assert from 'node:assert/strict';
import { PROFILES, isMobileEnv, resolveProfile, searchRotations, videoConstraints } from '../../src/core/device.js';

const PIXEL = { uaMobile: true, ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 7a) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36', coarse: true, shortSide: 412 };
const DESKTOP = { uaMobile: false, ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131 Safari/537.36', coarse: false, shortSide: 1080 };
const TOUCH_LAPTOP = { uaMobile: false, ua: DESKTOP.ua, coarse: true, shortSide: 1080 };

test('device: phones are detected, desktops and touch laptops are not', () => {
  assert.equal(isMobileEnv(PIXEL), true);
  assert.equal(isMobileEnv({ ...PIXEL, uaMobile: undefined }), true); // no userAgentData: the UA string decides
  assert.equal(isMobileEnv(DESKTOP), false);
  assert.equal(isMobileEnv(TOUCH_LAPTOP), false);
  assert.equal(isMobileEnv({}), false);
});

test('device: the stored choice wins over detection; unknown choices mean auto', () => {
  assert.equal(resolveProfile('auto', PIXEL).id, 'mobile');
  assert.equal(resolveProfile('auto', DESKTOP).id, 'pc');
  assert.equal(resolveProfile('pc', PIXEL).id, 'pc');
  assert.equal(resolveProfile('mobile', DESKTOP).id, 'mobile');
  assert.equal(resolveProfile('nonsense', DESKTOP).id, 'pc');
});

test('device: the PC profile keeps the behaviour the app always had', () => {
  assert.deepEqual(PROFILES.pc, { id: 'pc', camRes: 1080, autoVariant: 'heavy', poseHz: 0, searchRotations: 3, screen: 'camera', wakeLock: false, lockOrientation: false });
  assert.equal(PROFILES.mobile.autoVariant, 'lite');
  assert.equal(PROFILES.mobile.camRes, 720);
});

test('device: phone search tries one rotation per frame, starting with the current one, and cycles through all three', () => {
  assert.deepEqual(searchRotations(PROFILES.pc, 5, 90), [0, 90, -90]);
  const seen = [0, 1, 2].map((n) => searchRotations(PROFILES.mobile, n, 90)[0]);
  assert.deepEqual(seen, [90, -90, 0]);
  assert.deepEqual(searchRotations(PROFILES.mobile, 0, 45), [0]); // unknown rotation: start upright
});

test('device: camera constraints pick a lens by facing direction unless a specific camera is chosen', () => {
  assert.deepEqual(videoConstraints({ res: 720, lens: 'back' }).facingMode, { ideal: 'environment' });
  assert.deepEqual(videoConstraints({ res: 720, lens: 'front' }).facingMode, { ideal: 'user' });
  const exact = videoConstraints({ deviceId: 'abc', lens: 'front' });
  assert.deepEqual(exact.deviceId, { exact: 'abc' });
  assert.equal(exact.facingMode, undefined);
  assert.equal(videoConstraints({}).facingMode, undefined); // PC default camera: unchanged
  assert.deepEqual([videoConstraints({ res: 720 }).width.ideal, videoConstraints({ res: 1080 }).width.ideal, videoConstraints({ res: 2160 }).width.ideal], [1280, 1920, 3840]);
});
