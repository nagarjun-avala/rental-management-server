/**
 * Time-based one-time passwords (RFC 6238) for admin two-factor sign-in: SHA-1, 6 digits, 30-second steps, the
 * defaults every authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, Authy...) uses.
 * Secrets are stored AES-256-GCM encrypted, with ADMIN_2FA_ENCRYPTION_KEY (or a key derived from JWT_ACCESS_SECRET).
 */
import crypto from "node:crypto";
import { config } from "../config";

export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** Codes from one step before or after the current one are accepted too (clock drift between phone and server). */
export const TOTP_WINDOW = 1;
export const TOTP_ISSUER = "HomeLedger Admin";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const clean = s.replace(/[\s=-]/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error("Invalid base32");
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A new 160-bit secret, base32 (what authenticator apps expect). */
export const newTotpSecret = () => base32Encode(crypto.randomBytes(20));

export const currentStep = (now = Date.now()) => Math.floor(now / 1000 / TOTP_STEP_SECONDS);

/** The code for one 30-second step. */
export function totpAt(secret: string, step: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac("sha1", base32Decode(secret)).update(msg).digest();
  const off = h[h.length - 1]! & 15;
  const bin = ((h[off]! & 0x7f) << 24) | (h[off + 1]! << 16) | (h[off + 2]! << 8) | h[off + 3]!;
  return String(bin % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, "0");
}

/**
 * Checks a code. Returns the step it matched, or null. Steps at or before `lastStep` are refused, so a code (or an
 * older one) can't be used again after it signed someone in.
 */
export function verifyTotp(secret: string, code: string, lastStep: number | null = null, now = Date.now()): number | null {
  const c = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(c)) return null;
  const cur = currentStep(now);
  for (let d = -TOTP_WINDOW; d <= TOTP_WINDOW; d++) {
    const step = cur + d;
    if (lastStep !== null && step <= lastStep) continue;
    const want = totpAt(secret, step);
    if (crypto.timingSafeEqual(Buffer.from(want), Buffer.from(c))) return step;
  }
  return null;
}

/** otpauth:// link for the QR code. `account` is shown under the issuer in the app (the admin's email). */
export function otpauthUrl(secret: string, account: string): string {
  const label = encodeURIComponent(`${TOTP_ISSUER}:${account}`);
  // encodeURIComponent, not URLSearchParams: some authenticator apps show "+" literally instead of a space.
  const q = { secret, issuer: TOTP_ISSUER, algorithm: "SHA1", digits: String(TOTP_DIGITS), period: String(TOTP_STEP_SECONDS) };
  return `otpauth://totp/${label}?${Object.entries(q).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`;
}

// ---------- Encryption at rest ----------
const key = () => crypto.createHash("sha256").update(`admin-2fa:${config.ADMIN_2FA_ENCRYPTION_KEY ?? config.JWT_ACCESS_SECRET}`).digest();

/** "v1.<iv>.<tag>.<ciphertext>", all base64url. */
export function encryptSecret(secret: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const enc = Buffer.concat([c.update(secret, "utf8"), c.final()]);
  return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), enc.toString("base64url")].join(".");
}

/** Null when the stored value can't be decrypted (the key changed): treat 2FA as needing a reset. */
export function decryptSecret(stored: string): string | null {
  const [v, iv, tag, enc] = stored.split(".");
  if (v !== "v1" || !iv || !tag || !enc) return null;
  try {
    const d = crypto.createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64url"));
    d.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([d.update(Buffer.from(enc, "base64url")), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}

// ---------- Recovery codes ----------
/** Unambiguous characters (no 0/O, 1/I/L). 10 characters = 50 bits per code. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function randomChars(n: number) {
  let out = "";
  while (out.length < n) {
    const b = crypto.randomBytes(1)[0]!;
    if (b < 248) out += CODE_ALPHABET[b % 31]; // 248 = 8 * 31: no modulo bias
  }
  return out;
}

/** "ABCDE-FGHJK" */
export const newRecoveryCode = () => `${randomChars(5)}-${randomChars(5)}`;

/** Case and dashes/spaces don't matter when typing a recovery code. */
export const normalizeRecoveryCode = (code: string) => code.replace(/[\s-]/g, "").toUpperCase();

export const hashRecoveryCode = (code: string) => crypto.createHash("sha256").update(`recovery:${normalizeRecoveryCode(code)}`).digest("hex");

/** Temporary passwords a super admin hands out: 4 groups of 4 (about 79 bits), easy to read out or type. */
export const newTemporaryPassword = () => [0, 1, 2, 3].map(() => randomChars(4)).join("-");
