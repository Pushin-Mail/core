import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { encodeQr, settingsQrScript } from "../src/ui/qrEncoder.js";

const REFERENCE_SYMBOLS = [
  [1, 2, 14, 1, "0f1bf646be01211f9508b03516332cb8"],
  [2, 1, 15, 1, "cdf6dc204554384da1f53cabf80e6709"],
  [3, 3, 42, 1, "c559530dcd97d5a3fed9c4f0c08fa79b"],
  [4, 6, 43, 2, "6ba9d4beffa82e565e00a846420922c3"],
  [5, 0, 84, 2, "c18a4f1273f51e0e135aae640ca956b3"],
  [6, 7, 85, 3, "974126add6e9040e34823874abaa1eb2"],
  [7, 5, 122, 2, "e563128ecf43520d697087336018d879"],
  [8, 4, 123, 2, "e00581c48944f9885110f47e8867a5b5"],
  [9, 1, 180, 1, "9d16f56db236b9fd24f39f42eba66967"],
  [10, 3, 181, 1, "d3bdd929447e191e655bf762cd5f0f7e"],
  [11, 2, 251, 1, "2fbdb1b255a5ebd40a14fe2eaef8222e"],
  [12, 4, 252, 5, "a7c5fbe013889fccc9b6c800f4dc2273"],
  [13, 6, 331, 1, "85adb0d87506bd17c957b38a1864bf8f"],
  [14, 7, 332, 16, "4158f0d3316fb46b71e46a02ba829f16"],
  [15, 0, 412, 2, "9e9112bb9ebdea58d328d134414f8826"],
  [16, 5, 413, 17, "5c9b92094b2e5cf954951ccb787b0bd8"],
  [17, 1, 504, 1, "7b30904de0c1e96f5754bbd4eb123f95"],
  [18, 3, 505, 2, "a175c9ce16d7434e6a073b9734b52331"],
  [19, 0, 624, 2, "1cecfbfa009c208368b606311af3bd33"],
  [20, 5, 625, 2, "478daf25196e6f11e64b98c38835e84d"]
];

const KNOWN_SYMBOL = [
  "111111100101101111111",
  "100000100001101000001",
  "101110101100001011101",
  "101110101101001011101",
  "101110101111101011101",
  "100000101010101000001",
  "111111101010101111111",
  "000000001011100000000",
  "101111100010101111100",
  "100001000110100100100",
  "000110100001010011110",
  "100011010100000111100",
  "111001100011010010100",
  "000000001001111000010",
  "111111100110101101110",
  "100000101111111001100",
  "101110101100100101110",
  "101110101110100100100",
  "101110101001010010000",
  "100000100100000110100",
  "111111101111010010110"
];

const sampleText = (length, seed) => Array.from({ length }, (_, i) => String.fromCharCode(33 + ((i * i + i * seed) % 90))).join("");
const rowsOf = ({ modules }) => modules.map((row) => row.map(Number).join(""));
const digest = (symbol) => createHash("sha256").update(rowsOf(symbol).join("")).digest("hex").slice(0, 32);

test("the encoder draws a known symbol exactly", () => {
  assert.deepEqual(rowsOf(encodeQr("PAIR")), KNOWN_SYMBOL);
});

test("every version and mask matches symbols drawn by the qrcode 1.5.4 package at level M", () => {
  for (const [version, mask, length, seed, expected] of REFERENCE_SYMBOLS) {
    const symbol = encodeQr(sampleText(length, seed));
    assert.deepEqual([symbol.version, symbol.mask, digest(symbol)], [version, mask, expected], `version ${version}`);
  }
  assert.equal(new Set(REFERENCE_SYMBOLS.map(([, mask]) => mask)).size, 8);
});

test("text beyond the largest supported symbol is rejected instead of cut short", () => {
  assert.equal(encodeQr("a".repeat(666)).version, 20);
  assert.throws(() => encodeQr("a".repeat(667)), RangeError);
});

test("the copy of the encoder sent to the page gives the same result", () => {
  const pageEncoder = new Function(`${settingsQrScript}\nreturn encodeQr;`)();
  assert.deepEqual(pageEncoder("Synthetic 🔐"), encodeQr("Synthetic 🔐"));
});
