// Owner key for a public API (API_ACCESS_TOKEN on the server): visitors can read; creating or changing anything needs this key.
// Kept in this browser's localStorage only and sent as `Authorization: Bearer <key>` on every API call.
const STORAGE_KEY = "hunch-owner-key";
const listeners = new Set<(key: string | undefined) => void>();

export function getOwnerKey(): string | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return window.localStorage.getItem(STORAGE_KEY)?.trim() || undefined;
  } catch {
    return undefined;
  }
}

export function setOwnerKey(key: string | undefined): void {
  if (typeof window === "undefined") return;
  const value = key?.trim();
  try {
    if (value) window.localStorage.setItem(STORAGE_KEY, value);
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // storage blocked: the key lasts for this page only
  }
  listeners.forEach((cb) => cb(value || undefined));
}

export function onOwnerKeyChange(cb: (key: string | undefined) => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** `{ authorization }` when an owner key is set, else nothing. */
export function authHeaders(): Record<string, string> {
  const key = getOwnerKey();
  return key ? { authorization: `Bearer ${key}` } : {};
}
