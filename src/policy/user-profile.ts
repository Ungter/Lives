// Per-user profile resolution for the policy engine (N1). The runtime's engine reads ONE profile (the single dev user's). A take opened
// through the X bot belongs to the bound user, so its steps must be judged against that user's profile, not the dev user's.
// The resolver finds the take's owner from `ctx.takeId`; no take id, an unknown take, or the runtime user's own take fall back to the
// engine's default loader (the single-dev-user behaviour is unchanged).
import type { Db } from "../db/client.js";
import { getProfile } from "../memory/profile.js";
import type { PolicyContext, Profile } from "../shared/schemas.js";

export function createTakeOwnerProfile(db: Db, runtimeUserId: string): (ctx: PolicyContext) => Promise<Profile | undefined> {
  return async (ctx) => {
    if (!ctx.takeId) return undefined;
    let owner: string | undefined;
    try {
      owner = (await db.query<{ user_id: string }>("SELECT user_id FROM takes WHERE id = $1", [ctx.takeId])).rows[0]?.user_id;
    } catch {
      return undefined; // a missing table or a bad id must never break a policy check: the default profile applies
    }
    if (!owner || owner === runtimeUserId) return undefined;
    return getProfile(db, owner);
  };
}
