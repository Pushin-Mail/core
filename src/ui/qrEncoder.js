export function encodeQr(text) {
  const ECC_PER_BLOCK = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26];
  const BLOCK_COUNT = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16];
  const MASKS = [
    (x, y) => (x + y) % 2 === 0,
    (_x, y) => y % 2 === 0,
    (x) => x % 3 === 0,
    (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
    (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
    (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0
  ];
  const at = (list, index) => list[index] ?? 0;
  const bit = (value, index) => ((value >>> index) & 1) === 1;

  const alignmentPositions = (version) => {
    if (version === 1) return [];
    const count = Math.floor(version / 7) + 2;
    const step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
    return [6, ...Array.from({ length: count - 1 }, (_, i) => version * 4 + 10 - (count - 2 - i) * step)];
  };

  const codewordCapacity = (version) => {
    const aligned = version === 1 ? 0 : Math.floor(version / 7) + 2;
    const alignmentModules = aligned === 0 ? 0 : (25 * aligned - 10) * aligned - 55;
    const versionModules = version >= 7 ? 36 : 0;
    return Math.floor(((16 * version + 128) * version + 64 - alignmentModules - versionModules) / 8);
  };

  const dataCapacity = (version) => codewordCapacity(version) - at(ECC_PER_BLOCK, version - 1) * at(BLOCK_COUNT, version - 1);

  const multiply = (left, right) => {
    let product = 0;
    for (let i = 7; i >= 0; i--) {
      product = (product << 1) ^ ((product >>> 7) * 0x11d);
      if (bit(right, i)) product ^= left;
    }
    return product;
  };

  const buildDivisor = (degree) => {
    const divisor = new Array(degree).fill(0);
    divisor[degree - 1] = 1;
    let root = 1;
    for (let i = 0; i < degree; i++) {
      for (let j = 0; j < degree; j++) divisor[j] = multiply(at(divisor, j), root) ^ at(divisor, j + 1);
      root = multiply(root, 2);
    }
    return divisor;
  };

  const remainderOf = (data, divisor) => {
    const remainder = divisor.map(() => 0);
    for (const byte of data) {
      const factor = byte ^ at(remainder, 0);
      remainder.shift();
      remainder.push(0);
      divisor.forEach((coefficient, i) => { remainder[i] = at(remainder, i) ^ multiply(coefficient, factor); });
    }
    return remainder;
  };

  const buildDataCodewords = (bytes, version) => {
    const capacity = dataCapacity(version);
    const bits = [];
    const append = (value, length) => { for (let i = length - 1; i >= 0; i--) bits.push(bit(value, i) ? 1 : 0); };
    append(4, 4);
    append(bytes.length, version < 10 ? 8 : 16);
    bytes.forEach((byte) => append(byte, 8));
    append(0, Math.min(4, capacity * 8 - bits.length));
    append(0, (8 - (bits.length % 8)) % 8);
    for (let pad = 0xec; bits.length < capacity * 8; pad ^= 0xec ^ 0x11) append(pad, 8);
    return Array.from({ length: capacity }, (_, i) => parseInt(bits.slice(i * 8, i * 8 + 8).join(""), 2));
  };

  const interleave = (data, version) => {
    const count = at(BLOCK_COUNT, version - 1);
    const eccLength = at(ECC_PER_BLOCK, version - 1);
    const total = codewordCapacity(version);
    const shortCount = count - (total % count);
    const shortLength = Math.floor(total / count) - eccLength;
    const divisor = buildDivisor(eccLength);
    let offset = 0;
    const blocks = Array.from({ length: count }, (_, i) => {
      const block = data.slice(offset, offset + shortLength + (i < shortCount ? 0 : 1));
      offset += block.length;
      return { block, ecc: remainderOf(block, divisor) };
    });
    const pick = (length, select) => Array.from({ length }, (_, i) => blocks.map((entry) => select(entry)[i])).flat().filter((value) => value !== undefined);
    return [...pick(shortLength + 1, (entry) => entry.block), ...pick(eccLength, (entry) => entry.ecc)];
  };

  const withCheckBits = (value, length, generator) => {
    let remainder = value;
    for (let i = 0; i < length; i++) remainder = (remainder << 1) ^ ((remainder >>> (length - 1)) * generator);
    return (value << length) | remainder;
  };

  const penaltyOf = (modules) => {
    const size = modules.length;
    const columns = modules.map((_, x) => modules.map((row) => Boolean(row[x])));
    let penalty = 0;
    for (const line of [...modules, ...columns]) {
      const cells = line.map((dark) => (dark ? "1" : "0")).join("");
      for (const run of cells.match(/0{5,}|1{5,}/g) || []) penalty += run.length - 2;
      penalty += 40 * (cells.match(/(?=10111010000)|(?=00001011101)/g) || []).length;
    }
    for (let y = 1; y < size; y++) {
      for (let x = 1; x < size; x++) {
        const dark = modules[y]?.[x];
        if (dark === modules[y]?.[x - 1] && dark === modules[y - 1]?.[x] && dark === modules[y - 1]?.[x - 1]) penalty += 3;
      }
    }
    const darkCount = modules.flat().filter(Boolean).length;
    return penalty + 10 * Math.floor(Math.abs(darkCount * 20 - size * size * 10) / (size * size));
  };

  const drawFunctionPatterns = (version) => {
    const size = version * 4 + 17;
    const modules = Array.from({ length: size }, () => new Array(size).fill(false));
    const reserved = Array.from({ length: size }, () => new Array(size).fill(false));
    const set = (x, y, dark) => {
      const row = modules[y];
      const reservedRow = reserved[y];
      if (!row || !reservedRow || x < 0 || x >= size) return;
      row[x] = dark;
      reservedRow[x] = true;
    };
    for (let i = 0; i < size; i++) {
      set(6, i, i % 2 === 0);
      set(i, 6, i % 2 === 0);
    }
    for (const [centerX, centerY] of Object([[3, 3], [size - 4, 3], [3, size - 4]])) {
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const ring = Math.max(Math.abs(dx), Math.abs(dy));
          set(centerX + dx, centerY + dy, ring !== 2 && ring !== 4);
        }
      }
    }
    const centers = alignmentPositions(version);
    for (const centerY of centers) {
      for (const centerX of centers) {
        const last = size - 7;
        if ((centerX === 6 && centerY === 6) || (centerX === 6 && centerY === last) || (centerX === last && centerY === 6)) continue;
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) set(centerX + dx, centerY + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
    if (version >= 7) {
      const info = withCheckBits(version, 12, 0x1f25);
      for (let i = 0; i < 18; i++) {
        const near = Math.floor(i / 3);
        const far = size - 11 + (i % 3);
        set(far, near, bit(info, i));
        set(near, far, bit(info, i));
      }
    }
    return { size, modules, reserved, set };
  };

  const drawFormat = ({ size, set }, mask) => {
    const info = withCheckBits(mask, 10, 0x537) ^ 0x5412;
    for (let i = 0; i < 15; i++) {
      const dark = bit(info, i);
      if (i < 6) set(8, i, dark);
      else if (i < 8) set(8, i + 1, dark);
      else if (i === 8) set(7, 8, dark);
      else set(14 - i, 8, dark);
      if (i < 8) set(size - 1 - i, 8, dark);
      else set(8, size - 15 + i, dark);
    }
    set(8, size - 8, true);
  };

  const dataPath = ({ size, reserved }) => {
    const path = [];
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      const upward = ((right + 1) & 2) === 0;
      for (let step = 0; step < size; step++) {
        const y = upward ? size - 1 - step : step;
        for (const x of [right, right - 1]) if (!reserved[y]?.[x]) path.push({ x, y });
      }
    }
    return path;
  };

  const bytes = Array.from(new TextEncoder().encode(String(text)));
  const version = BLOCK_COUNT.findIndex((_, i) => bytes.length + (i < 9 ? 2 : 3) <= dataCapacity(i + 1)) + 1;
  if (version === 0) throw new RangeError("Text is too long for a QR code");

  const codewords = interleave(buildDataCodewords(bytes, version), version);
  const candidates = MASKS.map((isInverted, mask) => {
    const grid = drawFunctionPatterns(version);
    drawFormat(grid, mask);
    dataPath(grid).forEach(({ x, y }, i) => {
      const row = grid.modules[y];
      if (row) row[x] = bit(at(codewords, i >>> 3), 7 - (i & 7)) !== isInverted(x, y);
    });
    return { mask, version, size: grid.size, modules: grid.modules, penalty: penaltyOf(grid.modules) };
  });
  return candidates.reduce((best, candidate) => (candidate.penalty < best.penalty ? candidate : best));
}

export const settingsQrScript = `
  const encodeQr = (() => { const __name = (fn) => fn; return (${encodeQr.toString()}); })();
`;
