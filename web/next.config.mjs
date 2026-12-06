import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

/** The repo keeps one .env at its root; read it for the few browser-safe values the web app needs (web/.env.local still wins). */
function rootEnv() {
  try {
    return parseEnv(readFileSync(new URL("../.env", import.meta.url), "utf8"));
  } catch {
    return {};
  }
}
const root = rootEnv();

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // web/ is its own package inside the repo root, which has another lockfile: pin the workspace root.
  turbopack: { root: dirname(fileURLToPath(import.meta.url)) },
  env: {
    // WalletConnect project id (public by design) for wallet-extension signing, src/lib/hedera-wallet.ts
    NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID: process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID || root.WALLETCONNECT_PROJECT_ID || "",
  },
};

export default nextConfig;
