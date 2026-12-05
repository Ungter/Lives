// Threshold-key owner wiring (N8): the multisig service over the runtime's approvals, mirror node and Postgres, and the profile hook that
// turns hard-rule cap changes into vault `setLimits` owner actions (scheduled when the owner is a threshold account). Dry-run unless LIVE_TX=1.
import { createPgApprovalStore } from "../approvals/index.js";
import { assetEvmAddress } from "../catalog/index.js";
import { createLogger } from "../lib/log.js";
import { NATIVE_TOKEN, createMultisigService, createPgOwnerStore, type LimitToken, type MultisigService } from "../multisig/index.js";
import { vaultAddressFor } from "../vault/client.js";
import { usdPairFor } from "../watcher/feeds.js";
import type { Runtime } from "./runtime.js";

export interface MultisigServices {
  service: MultisigService;
}

/** Catalog tokens with a usable USD price, as vault limit tokens (native HBAR is `address(0)` in tinybars). */
export async function limitTokensOf(rt: Pick<Runtime, "catalog" | "network" | "prices">): Promise<LimitToken[]> {
  const out: LimitToken[] = [];
  for (const asset of rt.catalog.assets) {
    const address = asset.id === "HBAR" ? NATIVE_TOKEN : assetEvmAddress(asset, rt.network);
    if (!address) continue;
    try {
      const pair = usdPairFor(asset.id === "WHBAR" ? "HBAR" : asset.id);
      const priceUsd = asset.kind === "stable" ? 1 : (await rt.prices.latest(pair)).price;
      out.push({ id: asset.id, address, decimals: asset.id === "HBAR" ? 8 : asset.decimals, priceUsd });
    } catch {
      // no price: left out of the limits (the vault refuses to spend a token with no limit set)
    }
  }
  return out;
}

const installed = new WeakSet<object>();

/**
 * What the running services call (src/services/dev.ts): registers the profile -> vault `setLimits` hook once per runtime, and only when a
 * TakeVault is configured for the network (TAKE_VAULT_<NETWORK>). Dry-run unless LIVE_TX=1. Undefined when nothing was installed.
 */
export function installMultisig(rt: Runtime): MultisigServices | undefined {
  if (installed.has(rt) || !vaultAddressFor(rt.env, rt.network)) return undefined;
  installed.add(rt);
  return buildMultisig(rt);
}

export function buildMultisig(rt: Runtime): MultisigServices {
  const log = createLogger("multisig");
  const service = createMultisigService({
    env: rt.env,
    network: rt.network,
    approvals: rt.approvals,
    approvalStore: createPgApprovalStore(rt.db),
    owners: createPgOwnerStore(rt.db),
    mirror: rt.mirror,
    logger: log,
  });
  // Profile hard-rule caps -> vault limits. Only for a registered threshold owner that already owns the vault.
  rt.profileHooks.push(async (saved, previous) => {
    const owner = await service.owners.forUser(rt.userId, rt.network);
    if (!owner || owner.status !== "owner") return;
    const sync = await service.syncProfileLimits({
      profile: saved,
      ...(previous ? { previous } : {}),
      tokens: await limitTokensOf(rt),
      owner: owner.accountId,
      dryRun: !rt.env.LIVE_TX,
    });
    if (sync.changed) log.info("vault limits proposed to the threshold owner", { owner: owner.accountId, proposals: sync.proposals.length, skipped: sync.skipped.length, policyHash: sync.policyHash });
  });
  return { service };
}
