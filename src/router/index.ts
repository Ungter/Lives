// STUB (lane B, M5): replaced by the tool router (tools by phase, filtered by the network capability matrix).
import type { Network, ToolDescriptor, ToolPhase } from "../shared/schemas.js";

/** Tools exposed to the LLM in `phase` on `network` (section 6.6 table; network filter from src/config/networks.ts). */
export function toolsForPhase(phase: ToolPhase, network: Network): ToolDescriptor[] {
  throw new Error(`not implemented: lane B (router) toolsForPhase(${phase}, ${network})`);
}
