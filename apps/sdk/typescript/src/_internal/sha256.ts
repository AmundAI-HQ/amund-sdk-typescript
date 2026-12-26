/**
 * Node-only sync SHA-256; returns undefined where `node:crypto` is unavailable
 * (browsers). `process.getBuiltinModule` works in ESM; `require` covers CJS and older Node.
 */
export function sha256HexNode(text: string): string | undefined {
  try {
    if (typeof process !== "undefined" && process.versions?.node) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const proc = process as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let cryptoMod: any = proc.getBuiltinModule?.("node:crypto");
      if (!cryptoMod) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const dynamicRequire = Function("m", "return require(m)") as any as (m: string) => unknown;
        cryptoMod = dynamicRequire("node:crypto");
      }
      if (cryptoMod?.createHash) {
        return cryptoMod.createHash("sha256").update(text).digest("hex") as string;
      }
    }
  } catch {
    // fall through
  }
  return undefined;
}
