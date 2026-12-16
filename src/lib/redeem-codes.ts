import crypto from "crypto";

export const REDEEM_CODE_PREFIX = "LEARN68-";
export const REDEEM_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const REDEEM_CODE_RANDOM_LENGTH = 12;

export function generateRedeemCode(
  randomLength = REDEEM_CODE_RANDOM_LENGTH,
  prefix = REDEEM_CODE_PREFIX
): string {
  if (!Number.isInteger(randomLength) || randomLength < 10) {
    throw new Error("Redeem code random length must be an integer >= 10");
  }
  let suffix = "";
  for (let i = 0; i < randomLength; i++) {
    suffix += REDEEM_CODE_ALPHABET[crypto.randomInt(REDEEM_CODE_ALPHABET.length)];
  }
  return `${prefix}${suffix}`;
}
