// ID conventions shared by all lanes.
import { randomUUID } from "node:crypto";
import { sha256Hex } from "../lib/hash.js";
import type { TakeId } from "./schemas.js";

/** bytes32 take ID: 0x + sha256(seed). Seed with the mention post ID for X takes (idempotent) or a random UUID for app takes. */
export function makeTakeId(seed: string = randomUUID()): TakeId {
  return `0x${sha256Hex(seed)}`;
}

/** Deterministic seed for X takes so a retried mention maps to the same take: x:<postId>. */
export function takeSeedForPost(postId: string): string {
  return `x:${postId}`;
}

/** executions.idempotency_key convention: "<takeId>:<stepId>". Unique per step; no step retries without it. */
export function idempotencyKey(takeId: string, stepId: string): string {
  return `${takeId}:${stepId}`;
}

/** Same convention for flash runs and other one-shot actions: "<scope>:<name>". */
export function scopedKey(scope: string, name: string): string {
  return `${scope}:${name}`;
}
