const crypto = require("crypto");

const PREFIX = "enc:";

const getKey = () => {
  const hex = process.env.PAYROLL_ENC_KEY || "";
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error("PAYROLL_ENC_KEY must be a 64 character hex string");
  }
  return Buffer.from(hex, "hex");
};

const encrypt = (plain) => {
  if (plain === null || plain === undefined || plain === "") return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + Buffer.concat([iv, tag, encrypted]).toString("base64");
};

const decrypt = (stored) => {
  if (!stored) return null;
  const value = String(stored);
  if (!value.startsWith(PREFIX)) return value;
  const raw = Buffer.from(value.slice(PREFIX.length), "base64");
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const data = raw.subarray(28);
  const decipher = crypto.createDecipheriv("aes-256-gcm", getKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
};

const mask = (stored) => {
  try {
    const plain = decrypt(stored);
    if (!plain) return null;
    return "X".repeat(Math.max(plain.length - 4, 0)) + plain.slice(-4);
  } catch (error) {
    return "XXXXXXXX";
  }
};

module.exports = { encrypt, decrypt, mask };