// Persistence of identities and reputation records (migration 033). The memory store is for tests and dry CLI runs without a database.
import type { Db } from "../db/client.js";
import type { Network } from "../shared/schemas.js";
import type { RegistrationFile } from "./registration.js";
import type { ReputationRecord } from "./reputation.js";
import type { SignedIdentityRecord } from "./signing.js";

export interface IdentityRow {
  key: string;
  network: Network;
  agentId?: string;
  agentRegistry?: string;
  uaid: string;
  agentUri: string;
  /** The agentURI last written on-chain (register / setAgentURI) or adopted from the Registered event. */
  registeredUri?: string;
  registration: RegistrationFile;
  registrationHash: string;
  ownerAddress?: string;
  registerTx?: string;
  dryRun: boolean;
  signedRecord?: SignedIdentityRecord;
  hcs?: { topicId: string; seq: number; dryRun: boolean };
  updatedAt: string;
}

export interface IdentityStore {
  getIdentity(key: string, network: Network): Promise<IdentityRow | undefined>;
  listIdentities(network: Network): Promise<IdentityRow[]>;
  /** Insert or replace (the registration file is rebuilt whenever its inputs change). */
  saveIdentity(row: IdentityRow): Promise<void>;
  getReputation(id: string): Promise<ReputationRecord | undefined>;
  /** Inserts the record unless one exists for (take, identity); returns the stored one and whether it was created. */
  saveReputation(record: ReputationRecord): Promise<{ record: ReputationRecord; created: boolean }>;
  updateReputation(record: ReputationRecord): Promise<void>;
  listReputation(options?: { identityKey?: string; takeId?: string; limit?: number }): Promise<ReputationRecord[]>;
}

export function createMemoryIdentityStore(): IdentityStore {
  const identities = new Map<string, IdentityRow>();
  const reputation = new Map<string, ReputationRecord>();
  return {
    async getIdentity(key, network) {
      return identities.get(`${network}:${key}`);
    },
    async listIdentities(network) {
      return [...identities.values()].filter((r) => r.network === network);
    },
    async saveIdentity(row) {
      identities.set(`${row.network}:${row.key}`, row);
    },
    async getReputation(id) {
      return reputation.get(id);
    },
    async saveReputation(record) {
      const existing = reputation.get(record.id);
      if (existing) return { record: existing, created: false };
      reputation.set(record.id, record);
      return { record, created: true };
    },
    async updateReputation(record) {
      reputation.set(record.id, record);
    },
    async listReputation(options = {}) {
      return [...reputation.values()]
        .filter((r) => (!options.identityKey || r.identityKey === options.identityKey) && (!options.takeId || r.takeId === options.takeId))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, options.limit ?? 100);
    },
  };
}

interface IdentityDbRow {
  key: string;
  network: Network;
  agent_id: string | null;
  agent_registry: string | null;
  uaid: string;
  agent_uri: string;
  registered_uri: string | null;
  registration: RegistrationFile;
  registration_hash: string;
  owner_address: string | null;
  register_tx: string | null;
  dry_run: boolean;
  signed_record: SignedIdentityRecord | null;
  hcs_topic: string | null;
  hcs_seq: string | null;
  hcs_dry_run: boolean | null;
  updated_at: Date;
}

const toIdentity = (r: IdentityDbRow): IdentityRow => ({
  key: r.key,
  network: r.network,
  ...(r.agent_id ? { agentId: r.agent_id } : {}),
  ...(r.agent_registry ? { agentRegistry: r.agent_registry } : {}),
  uaid: r.uaid,
  agentUri: r.agent_uri,
  ...(r.registered_uri ? { registeredUri: r.registered_uri } : {}),
  registration: r.registration,
  registrationHash: r.registration_hash,
  ...(r.owner_address ? { ownerAddress: r.owner_address } : {}),
  ...(r.register_tx ? { registerTx: r.register_tx } : {}),
  dryRun: r.dry_run,
  ...(r.signed_record ? { signedRecord: r.signed_record } : {}),
  ...(r.hcs_topic && r.hcs_seq !== null ? { hcs: { topicId: r.hcs_topic, seq: Number(r.hcs_seq), dryRun: r.hcs_dry_run ?? true } } : {}),
  updatedAt: r.updated_at.toISOString(),
});

const IDENTITY_COLUMNS =
  "key, network, agent_id, agent_registry, uaid, agent_uri, registered_uri, registration, registration_hash, owner_address, register_tx, dry_run, signed_record, hcs_topic, hcs_seq, hcs_dry_run, updated_at";

export function createPgIdentityStore(db: Db): IdentityStore {
  return {
    async getIdentity(key, network) {
      const { rows } = await db.query<IdentityDbRow>(`SELECT ${IDENTITY_COLUMNS} FROM identities WHERE key = $1 AND network = $2`, [key, network]);
      return rows[0] ? toIdentity(rows[0]) : undefined;
    },
    async listIdentities(network) {
      const { rows } = await db.query<IdentityDbRow>(`SELECT ${IDENTITY_COLUMNS} FROM identities WHERE network = $1 ORDER BY key`, [network]);
      return rows.map(toIdentity);
    },
    async saveIdentity(row) {
      await db.query(
        `INSERT INTO identities (key, network, agent_id, agent_registry, uaid, agent_uri, registered_uri, registration, registration_hash, owner_address, register_tx, dry_run, signed_record, hcs_topic, hcs_seq, hcs_dry_run)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13::jsonb, $14, $15, $16)
         ON CONFLICT (key, network) DO UPDATE SET
           agent_id = EXCLUDED.agent_id, agent_registry = EXCLUDED.agent_registry, uaid = EXCLUDED.uaid, agent_uri = EXCLUDED.agent_uri,
           registered_uri = EXCLUDED.registered_uri,
           registration = EXCLUDED.registration, registration_hash = EXCLUDED.registration_hash, owner_address = EXCLUDED.owner_address,
           register_tx = EXCLUDED.register_tx, dry_run = EXCLUDED.dry_run, signed_record = EXCLUDED.signed_record,
           hcs_topic = EXCLUDED.hcs_topic, hcs_seq = EXCLUDED.hcs_seq, hcs_dry_run = EXCLUDED.hcs_dry_run, updated_at = now()`,
        [
          row.key,
          row.network,
          row.agentId ?? null,
          row.agentRegistry ?? null,
          row.uaid,
          row.agentUri,
          row.registeredUri ?? null,
          JSON.stringify(row.registration),
          row.registrationHash,
          row.ownerAddress ?? null,
          row.registerTx ?? null,
          row.dryRun,
          row.signedRecord ? JSON.stringify(row.signedRecord) : null,
          row.hcs?.topicId ?? null,
          row.hcs?.seq ?? null,
          row.hcs?.dryRun ?? null,
        ],
      );
    },
    async getReputation(id) {
      const { rows } = await db.query<{ record: ReputationRecord }>("SELECT record FROM reputation_records WHERE id = $1", [id]);
      return rows[0]?.record;
    },
    async saveReputation(record) {
      const inserted = await db.query(
        `INSERT INTO reputation_records (id, take_id, identity_key, status, dry_run, tx_id, record) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
         ON CONFLICT DO NOTHING`,
        [record.id, record.takeId, record.identityKey, record.status, record.dryRun, record.txId ?? null, JSON.stringify(record)],
      );
      if ((inserted.rowCount ?? 0) > 0) return { record, created: true };
      const { rows } = await db.query<{ record: ReputationRecord }>("SELECT record FROM reputation_records WHERE take_id = $1 AND identity_key = $2", [record.takeId, record.identityKey]);
      return { record: rows[0]?.record ?? record, created: false };
    },
    async updateReputation(record) {
      await db.query("UPDATE reputation_records SET status = $2, dry_run = $3, tx_id = $4, record = $5::jsonb, updated_at = now() WHERE id = $1", [
        record.id,
        record.status,
        record.dryRun,
        record.txId ?? null,
        JSON.stringify(record),
      ]);
    },
    async listReputation(options = {}) {
      const { rows } = await db.query<{ record: ReputationRecord }>(
        `SELECT record FROM reputation_records WHERE ($1::text IS NULL OR identity_key = $1) AND ($2::text IS NULL OR take_id = $2)
          ORDER BY created_at DESC, id LIMIT $3`,
        [options.identityKey ?? null, options.takeId ?? null, options.limit ?? 100],
      );
      return rows.map((r) => r.record);
    },
  };
}
