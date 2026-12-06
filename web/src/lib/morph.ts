// Morphs: the live panel the agent builds for each take's basket (rendered by src/components/morph/MorphView.tsx).
// Contract placeholder: the morph framework owns this file and its schema (mirrors src/morphs on the API side).
export interface Morph {
  v: 1;
  takeId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  [key: string]: unknown;
}
