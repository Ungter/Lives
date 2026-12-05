// Registry of threshold-key owners (migration 036, table multisig_owners) with an in-memory twin for tests.
import type { Db } from "../db/client.js";
import type { Network } from "../shared/schemas.js";

export type OwnerStatus = "planned" | "created" | "owner";

export interface OwnerRecord {
  id: string;
  userId: string;
  network: Network;
  accountId: string;
  evmAddress: string;
  threshold: number;
  /** Raw public keys (hex). */
  keys: string[];
  vault?: string;
  status: OwnerStatus;
  createTx?: string;
  createdAt: string;
  updatedAt: string;
}

export type NewOwner = Omit<OwnerRecord, "id" | "createdAt" | "updatedAt" | "status"> & { status?: OwnerStatus };

export interface OwnerStore {
  /** Inserts or updates by (network, accountId). */
  upsert(owner: NewOwner, nowIso: string): Promise<OwnerRecord>;
  get(network: Network, accountId: string): Promise<OwnerRecord | undefined>;
  /** The user's newest owner on the network, preferring one whose status is `owner`. */
  forUser(userId: string, network: Network): Promise<OwnerRecord | undefined>;
  setStatus(network: Network, accountId: string, status: OwnerStatus, nowIso: string): Promise<OwnerRecord | undefined>;
}

const idOf = (network: Network, accountId: string): string => `mso_${network}_${accountId}`;
const RANK: Record<OwnerStatus, number> = { owner: 2, created: 1, planned: 0 };

interface Row {
  id: string;
  user_id: string;
  network: Network;
  account_id: string;
  evm_address: string;
  threshold: number;
  keys: unknown;
  vault: string | null;
  status: OwnerStatus;
  create_tx: string | null;
  created_at: Date;
  updated_at: Date;
}

const toRecord = (r: Row): OwnerRecord => ({
  id: r.id,
  userId: r.user_id,
  network: r.network,
  accountId: r.account_id,
  evmAddress: r.evm_address,
  threshold: r.threshold,
  keys: r.keys as string[],
  ...(r.vault ? { vault: r.vault } : {}),
  status: r.status,
  ...(r.create_tx ? { createTx: r.create_tx } : {}),
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});

export function createPgOwnerStore(db: Db): OwnerStore {
  const one = async (sql: string, params: unknown[]): Promise<OwnerRecord | undefined> => {
    const { rows } = await db.query<Row>(sql, params);
    return rows[0] ? toRecord(rows[0]) : undefined;
  };
  return {
    async upsert(o, nowIso) {
      const row = await one(
        `INSERT INTO multisig_owners (id, user_id, network, account_id, evm_address, threshold, keys, vault, status, create_tx, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $11)
         ON CONFLICT (network, account_id) DO UPDATE
           SET user_id = EXCLUDED.user_id, evm_address = EXCLUDED.evm_address, threshold = EXCLUDED.threshold, keys = EXCLUDED.keys,
               vault = COALESCE(EXCLUDED.vault, multisig_owners.vault), status = EXCLUDED.status,
               create_tx = COALESCE(EXCLUDED.create_tx, multisig_owners.create_tx), updated_at = EXCLUDED.updated_at
         RETURNING *`,
        [idOf(o.network, o.accountId), o.userId, o.network, o.accountId, o.evmAddress, o.threshold, JSON.stringify(o.keys), o.vault ?? null, o.status ?? "created", o.createTx ?? null, nowIso],
      );
      return row!;
    },
    get: (network, accountId) => one("SELECT * FROM multisig_owners WHERE network = $1 AND account_id = $2", [network, accountId]),
    forUser: (userId, network) =>
      one(
        `SELECT * FROM multisig_owners WHERE user_id = $1 AND network = $2
          ORDER BY (CASE status WHEN 'owner' THEN 2 WHEN 'created' THEN 1 ELSE 0 END) DESC, created_at DESC LIMIT 1`,
        [userId, network],
      ),
    setStatus: (network, accountId, status, nowIso) =>
      one("UPDATE multisig_owners SET status = $3, updated_at = $4 WHERE network = $1 AND account_id = $2 RETURNING *", [network, accountId, status, nowIso]),
  };
}

export function createMemoryOwnerStore(): OwnerStore {
  const rows = new Map<string, OwnerRecord>();
  return {
    async upsert(o, nowIso) {
      const id = idOf(o.network, o.accountId);
      const prev = rows.get(id);
      const next: OwnerRecord = {
        id,
        userId: o.userId,
        network: o.network,
        accountId: o.accountId,
        evmAddress: o.evmAddress,
        threshold: o.threshold,
        keys: [...o.keys],
        ...((o.vault ?? prev?.vault) ? { vault: (o.vault ?? prev?.vault)! } : {}),
        status: o.status ?? "created",
        ...((o.createTx ?? prev?.createTx) ? { createTx: (o.createTx ?? prev?.createTx)! } : {}),
        createdAt: prev?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
      rows.set(id, next);
      return { ...next };
    },
    async get(network, accountId) {
      const r = rows.get(idOf(network, accountId));
      return r ? { ...r } : undefined;
    },
    async forUser(userId, network) {
      const mine = [...rows.values()].filter((r) => r.userId === userId && r.network === network);
      mine.sort((a, b) => RANK[b.status] - RANK[a.status] || b.createdAt.localeCompare(a.createdAt));
      return mine[0] ? { ...mine[0] } : undefined;
    },
    async setStatus(network, accountId, status, nowIso) {
      const r = rows.get(idOf(network, accountId));
      if (!r) return undefined;
      r.status = status;
      r.updatedAt = nowIso;
      return { ...r };
    },
  };
}
