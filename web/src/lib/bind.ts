// browser-side bookkeeping for linking X and a wallet: the open challenge survives the trip to X and back
import { api, type BindStart } from "./api";

const CHALLENGE = "hunch:bind";
const FLASH = "hunch:bind-flash";
const NAME = "hunch:x-username:";

/** Where X sends the user back to after sign-in. Must match the callback URL registered on the X app (and X_REDIRECT_URI). */
export const redirectUri = () => `${location.origin}/connect/x`;

export function savedChallenge(): BindStart | null {
  const c = JSON.parse(sessionStorage.getItem(CHALLENGE) ?? "null") as BindStart | null;
  // a minute of margin so a challenge does not expire between signing and sending
  return c && Date.parse(c.expiresAt) - 60_000 > Date.now() ? c : null;
}

/** The open challenge, or a new one. Starting one does not leave the page. */
export async function challenge(): Promise<BindStart> {
  const saved = savedChallenge();
  if (saved) return saved;
  const fresh = await api.bindStart(redirectUri());
  sessionStorage.setItem(CHALLENGE, JSON.stringify(fresh));
  return fresh;
}

export function forgetChallenge() {
  sessionStorage.removeItem(CHALLENGE);
}

export const setFlash = (text: string) => sessionStorage.setItem(FLASH, text);
export function takeFlash(): string | null {
  const text = sessionStorage.getItem(FLASH);
  sessionStorage.removeItem(FLASH);
  return text;
}

// the API returns the X username only once, at sign-in; kept so the page can show @name instead of a numeric id
export const rememberUsername = (xUserId: string, name: string) => localStorage.setItem(NAME + xUserId, name);
export const usernameOf = (xUserId: string) => localStorage.getItem(NAME + xUserId);
