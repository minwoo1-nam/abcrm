import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/** ABCRM_SECRET_KEY가 있으면 AES-256-GCM으로 암호화해 DB에 저장한다. */
function key(): Buffer | null {
  const k = process.env.ABCRM_SECRET_KEY;
  return k ? createHash("sha256").update(k).digest() : null;
}

export function sealSecret(plain: string): string {
  const k = key();
  if (!k) return `plain:${plain}`;
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", k, iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `gcm:${Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64")}`;
}

export function openSecret(sealed: string): string {
  if (sealed.startsWith("plain:")) return sealed.slice(6);
  if (!sealed.startsWith("gcm:")) throw new Error("unknown secret format");
  const k = key();
  if (!k) throw new Error("ABCRM_SECRET_KEY가 필요합니다 (암호화된 연결 정보)");
  const buf = Buffer.from(sealed.slice(4), "base64");
  const d = createDecipheriv("aes-256-gcm", k, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8");
}
