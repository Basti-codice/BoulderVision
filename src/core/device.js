// Device profile: one code base, two sets of defaults. The PC profile is exactly the behaviour the app always had; the
// phone profile trades accuracy for a smooth, sustainable frame rate (a phone runs camera, pose model and Bluetooth at once
// and throttles when it gets hot). Pure: the environment is passed in, so it can be unit tested.

export const DEVICE_CHOICES = ['auto', 'pc', 'mobile'];

export const PROFILES = {
  pc: {
    id: 'pc',
    camRes: 1080,               // default capture resolution (a stored choice wins)
    autoVariant: 'heavy',       // pose model "Auto" starts with; it steps down when the machine cannot keep up
    poseHz: 0,                  // cap on pose inferences per second (0 = as fast as frames arrive)
    searchRotations: 3,         // crop rotations tried per frame while searching for the climber
    screen: 'camera',           // live / games: what the stage shows ('camera' or 'wall' = black status screen)
    wakeLock: false,            // keep the display on while tracking
    lockOrientation: false,     // lock the screen orientation while tracking (needs fullscreen)
  },
  mobile: {
    id: 'mobile',
    camRes: 720,                // the pose model works at 256 px anyway; 720p saves copying and heat
    autoVariant: 'lite',        // heavy is a 30 MB download and far too slow on a phone
    poseHz: 20,                 // a constant load below the maximum avoids the thermal throttling cliff
    searchRotations: 1,         // one rotation per frame, cycling: searching must not stall the frame rate
    screen: 'wall',             // black screen: frees the GPU for the model and saves battery on OLED
    wakeLock: true,             // Android stops the camera when the display goes off
    lockOrientation: true,      // a flip to portrait would change the frame size and break the calibration
  },
};

/**
 * Is this a phone or tablet? env: {uaMobile, ua, coarse, shortSide}. uaMobile is navigator.userAgentData.mobile (Chromium),
 * coarse is matchMedia('(pointer: coarse)'), shortSide the shorter screen side in CSS px. A touch laptop is not a phone.
 */
export function isMobileEnv({ uaMobile, ua = '', coarse = false, shortSide = Infinity } = {}) {
  if (uaMobile === true) return true;
  if (/Android.+Mobile|iPhone|iPod|Windows Phone/i.test(ua)) return true;
  return coarse && shortSide < 820;
}

/** Current environment from the browser (empty outside one). */
export function browserEnv() {
  if (typeof navigator === 'undefined') return {};
  const scr = typeof screen !== 'undefined' ? screen : null;
  return {
    uaMobile: navigator.userAgentData?.mobile,
    ua: navigator.userAgent || '',
    coarse: typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches,
    shortSide: scr ? Math.min(scr.width, scr.height) : Infinity,
  };
}

/** The profile for a stored choice ('auto' | 'pc' | 'mobile'); unknown choices count as 'auto'. */
export function resolveProfile(choice = 'auto', env = browserEnv()) {
  if (choice === 'pc' || choice === 'mobile') return PROFILES[choice];
  return isMobileEnv(env) ? PROFILES.mobile : PROFILES.pc;
}

/** Which crop rotations to try in this search frame: all, or one per frame in turn (n counts the search frames). */
export function searchRotations(profile, n, current = 0) {
  const all = [0, 90, -90];
  if (profile.searchRotations >= 3) return all;
  const start = all.indexOf(current) < 0 ? 0 : all.indexOf(current);
  return [all[(start + n) % 3]];
}

/** getUserMedia video constraints for a camera choice. deviceId wins over lens ('back' | 'front' | ''). */
export function videoConstraints({ deviceId = '', lens = '', res = 1080 } = {}) {
  const [w, h] = res === 720 ? [1280, 720] : res === 2160 ? [3840, 2160] : [1920, 1080];
  const video = { width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: 30 } };
  if (deviceId) video.deviceId = { exact: deviceId };
  else if (lens === 'back') video.facingMode = { ideal: 'environment' };
  else if (lens === 'front') video.facingMode = { ideal: 'user' };
  return video;
}

/**
 * Detects thermal throttling from the pose rate alone (no browser reports the temperature). The baseline is the best
 * 10-second average seen so far; throttled when the average stays below 70 % of it for 20 s, cleared above 85 %.
 * At a fixed pose cap the rate only falls when the phone cannot keep up, which on a warm phone means throttling.
 */
export class ThrottleWatch {
  constructor({ windowMs = 10_000, holdMs = 20_000, low = 0.7, high = 0.85, warmupMs = 15_000 } = {}) {
    Object.assign(this, { windowMs, holdMs, low, high, warmupMs });
    this.reset();
  }
  reset() { this.samples = []; this.baseline = 0; this.lowSince = null; this.throttled = false; this.t0 = null; }
  /** fps: pose frames per second right now. Returns whether the phone counts as throttled. */
  update(now, fps) {
    this.t0 ??= now;
    this.samples.push([now, fps]);
    while (this.samples.length && now - this.samples[0][0] > this.windowMs) this.samples.shift();
    if (now - this.t0 < this.warmupMs) return this.throttled;
    const avg = this.samples.reduce((s, [, f]) => s + f, 0) / this.samples.length;
    this.baseline = Math.max(this.baseline, avg);
    if (avg < this.low * this.baseline) { this.lowSince ??= now; if (now - this.lowSince >= this.holdMs) this.throttled = true; }
    else { this.lowSince = null; if (avg >= this.high * this.baseline) this.throttled = false; }
    return this.throttled;
  }
}
