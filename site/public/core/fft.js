/**
 * Pure JavaScript Radix-2 Cooley-Tukey FFT / IFFT and window utilities.
 * Zero external dependencies; uses Float64Array for numerical precision.
 */

const planCache = new Map();

/**
 * Returns true if n is a positive integer power of two.
 * @param {number} n
 * @returns {boolean}
 */
export function isPowerOfTwo(n) {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

/**
 * Returns the smallest power of two >= n.
 * @param {number} n
 * @returns {number}
 */
export function nextPowerOfTwo(n) {
  if (!Number.isFinite(n) || n <= 1) return 1;
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/**
 * Memoized bit-reversal and twiddle table plan for FFT size N.
 * @param {number} n
 */
function getPlan(n) {
  let plan = planCache.get(n);
  if (plan) return plan;

  const bits = Math.log2(n) | 0;
  const bitRev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let x = i;
    let r = 0;
    for (let b = 0; b < bits; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    bitRev[i] = r;
  }

  const half = n >> 1;
  const cosTable = new Float64Array(half);
  const sinTable = new Float64Array(half);
  for (let k = 0; k < half; k++) {
    const angle = (-2 * Math.PI * k) / n;
    cosTable[k] = Math.cos(angle);
    sinTable[k] = Math.sin(angle);
  }

  plan = { n, bitRev, cosTable, sinTable };
  if (planCache.size > 16) planCache.clear();
  planCache.set(n, plan);
  return plan;
}

/**
 * In-place iterative Radix-2 Cooley-Tukey FFT.
 * @param {Float64Array} real
 * @param {Float64Array} imag
 */
export function fft(real, imag) {
  const n = real.length;
  if (!isPowerOfTwo(n)) {
    throw new Error(`FFT length must be a power of two (received ${n})`);
  }
  if (imag.length !== n) {
    throw new Error(`FFT real (${n}) and imag (${imag.length}) lengths must match`);
  }
  if (n <= 1) return;

  const { bitRev, cosTable, sinTable } = getPlan(n);

  for (let i = 0; i < n; i++) {
    const j = bitRev[i];
    if (j > i) {
      const tr = real[i];
      real[i] = real[j];
      real[j] = tr;
      const ti = imag[i];
      imag[i] = imag[j];
      imag[j] = ti;
    }
  }

  for (let size = 2; size <= n; size <<= 1) {
    const halfSize = size >> 1;
    const tableStep = n / size;
    for (let i = 0; i < n; i += size) {
      for (let j = 0, k = 0; j < halfSize; j++, k += tableStep) {
        const l = i + j;
        const r = l + halfSize;
        const wr = cosTable[k];
        const wi = sinTable[k];
        const xr = real[r];
        const xi = imag[r];
        const tr = wr * xr - wi * xi;
        const ti = wr * xi + wi * xr;
        real[r] = real[l] - tr;
        imag[r] = imag[l] - ti;
        real[l] += tr;
        imag[l] += ti;
      }
    }
  }
}

/**
 * In-place inverse Radix-2 Cooley-Tukey FFT (normalized by 1/N).
 * @param {Float64Array} real
 * @param {Float64Array} imag
 */
export function ifft(real, imag) {
  const n = real.length;
  for (let i = 0; i < n; i++) imag[i] = -imag[i];
  fft(real, imag);
  const invN = 1 / n;
  for (let i = 0; i < n; i++) {
    real[i] *= invN;
    imag[i] = -imag[i] * invN;
  }
}

/**
 * Periodic Hann window of given length.
 * @param {number} length
 * @returns {Float64Array}
 */
export function hannWindow(length) {
  const win = new Float64Array(length);
  if (length <= 1) {
    if (length === 1) win[0] = 1;
    return win;
  }
  const factor = (2 * Math.PI) / length;
  for (let i = 0; i < length; i++) {
    win[i] = 0.5 * (1 - Math.cos(factor * i));
  }
  return win;
}
