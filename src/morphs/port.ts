// Morphs: the live panel the agent builds for each take's basket, shown on the web's /takes pages. This is the port the take service
// and the API call; the morph framework (src/morphs) implements it.
export interface MorphService {
  /** Builds (or rebuilds) the take's morph once its basket exists. Called inside the "morph" phase of the compose run. */
  build(input: { userId: string; takeId: string }): Promise<void>;
}
