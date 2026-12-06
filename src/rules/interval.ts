// Which check interval a take's rule module gets (its `pokeInterval`, part of the module's identity): the interval the owner chose for the
// take at compose (stored in the take's intake), else the owner's profile `checkIntervalSec`, else 3600 s.
import { DEFAULT_CHECK_INTERVAL_SEC } from "./cost.js";

/** The parts of a take record (src/api/types.ts TakeRecord) the resolvers read. */
export interface IntervalTake {
  userId: string;
  intake?: { checkIntervalSec?: number };
  thesis?: { horizonDays?: number };
}

export interface IntervalSources {
  loadTake(takeId: string): Promise<IntervalTake | undefined>;
  profileFor(userId: string): Promise<{ checkIntervalSec?: number } | undefined>;
}

/** `checkIntervalFor(takeId)`: the take's intake choice, else the profile's, else 3600. */
export function checkIntervalResolver(sources: IntervalSources): (takeId: string) => Promise<number> {
  return async (takeId) => {
    const take = await sources.loadTake(takeId);
    if (take?.intake?.checkIntervalSec) return take.intake.checkIntervalSec;
    if (take) {
      const profile = await sources.profileFor(take.userId).catch(() => undefined);
      if (profile?.checkIntervalSec) return profile.checkIntervalSec;
    }
    return DEFAULT_CHECK_INTERVAL_SEC;
  };
}

/** `horizonDaysFor(takeId)`: the thesis horizon, for sizing the module's reserve. */
export function horizonDaysResolver(loadTake: IntervalSources["loadTake"]): (takeId: string) => Promise<number | undefined> {
  return async (takeId) => (await loadTake(takeId))?.thesis?.horizonDays;
}
