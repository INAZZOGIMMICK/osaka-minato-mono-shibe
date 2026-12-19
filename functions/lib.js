"use strict";

// もの×しべ Cloud Functions 共通ヘルパー。
// Firebase に依存しない純粋な関数だけを置き、単体テストしやすくする。

const crypto = require("crypto");

const CATEGORIES = [
  "家具・家電",
  "衣類",
  "本・メディア",
  "子ども用品",
  "趣味・スポーツ",
  "生活雑貨",
  "その他",
];

const POST_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 物々交換: 3ヶ月
const CHAIN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // わらしべ: 1週間
const CHAIN_MAX = 10; // わらしべ: 最大10人、⑩でゴール
const CONTACT_KEEP_MS = 30 * 24 * 60 * 60 * 1000; // 成立・終了後、連絡先を残す期間

// 紛らわしい文字 (0/O, 1/I/L) を除いた32文字。
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/**
 * 管理コードを発行する。16文字を4文字ずつハイフン区切りで表示する。
 * 32^16 ≒ 2^80 通りで、総当たりは現実的でない。
 */
function generateCode() {
  const bytes = crypto.randomBytes(16);
  let raw = "";
  for (let i = 0; i < 16; i++) {
    raw += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return raw.replace(/(.{4})(?=.)/g, "$1-");
}

/** 入力された管理コードを表示形式の揺れを吸収して正規化する。 */
function normalizeCode(code) {
  return String(code || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

/**
 * 管理コードのハッシュ。DB には平文を保存せず、これだけを保存する。
 * コード自体が十分にランダム (約80bit) なので、単純な SHA-256 で足りる。
 */
function hashCode(code) {
  return crypto
    .createHash("sha256")
    .update(normalizeCode(code), "utf8")
    .digest("hex");
}

/** 試行回数制限のキーなど、識別子をそのまま保存したくない場合のハッシュ。 */
function hashKey(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

function cleanText(value, maxLength) {
  const text = String(value == null ? "" : value).trim();
  return text.slice(0, maxLength);
}

function isValidCategory(category) {
  return CATEGORIES.includes(category);
}

/** SNS リンクは http/https の URL のみ受け付ける。 */
function isValidSnsUrl(value) {
  const text = String(value || "").trim();
  if (!text || text.length > 500) return false;
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * 写真データ (data URL) を検証して Buffer にする。
 * クライアント側で長辺1200px程度に圧縮済みの JPEG を想定し、
 * サーバー側でも形式とサイズ (約1.5MBまで) を強制する。
 * 写真なし (null/空) は { buffer: null } を返す。
 */
function parsePhotoDataUrl(value) {
  if (value == null || value === "") return { buffer: null, contentType: null };
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(
    String(value)
  );
  if (!match) return { error: "写真の形式が正しくありません。" };
  const buffer = Buffer.from(match[2], "base64");
  if (buffer.length === 0) return { error: "写真の形式が正しくありません。" };
  if (buffer.length > 1.5 * 1024 * 1024) {
    return { error: "写真が大きすぎます。別の写真でお試しください。" };
  }
  return { buffer, contentType: match[1] };
}

function photoExtension(contentType) {
  if (contentType === "image/png") return "png";
  if (contentType === "image/webp") return "webp";
  return "jpg";
}

/** チェーンが終了しているか（ゴール到達 or 1週間経過）。 */
function isChainEnded(chain, nowMs) {
  if (!chain) return true;
  if (chain.status === "goal" || chain.status === "ended") return true;
  const expiresAt = toMillis(chain.expiresAt);
  return expiresAt != null && nowMs >= expiresAt;
}

function toMillis(value) {
  if (value == null) return null;
  if (typeof value === "number") return value;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (value instanceof Date) return value.getTime();
  return null;
}

/**
 * わらしべで、ある参加者 (position) と成立ペアになる相手の position 一覧。
 * - 隣同士: position-1 と position+1（存在する範囲）
 * - チェーン終了時: 最初 (1) と最終 (count) もペアになる
 */
function chainCounterpartPositions(position, count, ended) {
  const result = new Set();
  if (position > 1) result.add(position - 1);
  if (position < count) result.add(position + 1);
  if (ended && count > 1) {
    if (position === 1) result.add(count);
    if (position === count) result.add(1);
  }
  result.delete(position);
  return [...result].sort((a, b) => a - b);
}

module.exports = {
  CATEGORIES,
  POST_TTL_MS,
  CHAIN_TTL_MS,
  CHAIN_MAX,
  CONTACT_KEEP_MS,
  generateCode,
  normalizeCode,
  hashCode,
  hashKey,
  cleanText,
  isValidCategory,
  isValidSnsUrl,
  parsePhotoDataUrl,
  photoExtension,
  isChainEnded,
  toMillis,
  chainCounterpartPositions,
};
