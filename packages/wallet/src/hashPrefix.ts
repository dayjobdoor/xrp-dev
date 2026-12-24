import { WalletError } from "./errors.js";

/**
 * Throws `WalletError` (`bad_message`) for bytes that start with a rippled hash prefix (`STX\0`, `SMT\0`, `CLM\0`, …: three
 * upper-case letters and a zero byte), since a signature over those is a valid transaction.
 */
export const refuseHashPrefix = (m: Uint8Array): void => {
  if (m.length >= 4 && m[3] === 0 && [0, 1, 2].every((i) => m[i]! >= 0x41 && m[i]! <= 0x5a))
    throw new WalletError({ reason: "bad_message", message: "message starts with an XRPL hash prefix; sign transactions with sign()" });
};
