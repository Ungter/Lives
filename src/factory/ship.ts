// Ship and record (PROPOSAL 6.8, flowchart group 3): deploy through the JSON-RPC sender, build the Sourcify / HashScan verification request,
// registerRule on the vault, the RULE_DEPLOYED envelope with the code, test, Halmos and audit hashes, the `rule_modules` row and the template
// as a skill. DRY by default: with LIVE_TX unset, or `dryRun !== false`, nothing is sent, published or stored; the result says what would be.
// Every transaction passes the policy engine (`postCore`) first, exactly like src/rules/service.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeAbiParameters, getAddress, keccak256, type Address, type Hex } from "viem";
import { chainIdFor } from "../config/networks.js";
import { buildEnvelope } from "../hcs/envelope.js";
import { hashBytes, hashJson } from "../lib/hash.js";
import { createLogger, type Logger } from "../lib/log.js";
import { encodeCreateModule, encodeRegisterRule } from "../rules/encode.js";
import { moduleCodehash, moduleInitCodeHash, moduleRuntimeCode, readRuleArtifacts } from "../rules/artifacts.js";
import { predictModuleAddress } from "../rules/encode.js";
import { DELEVERAGE_TEMPLATE_ID, RULE_TEMPLATE_ID } from "../rules/service.js";
import type { PrimitiveSpec, RuleNode, RuleTree } from "../rules/spec.js";
import type { Placement } from "../rules/compile.js";
import type { RuleStore } from "../rules/store.js";
import type { HcsPublisher, PolicyEngine } from "../shared/ports.js";
import type { Network, TxRequest } from "../shared/schemas.js";
import { FREE_FORM_CONTRACT, type RenderedGate } from "./templates.js";
import { templateSkillId, type FactoryStore } from "./store.js";
import type { FactoryJobSpec, ModuleDeployer, ReportRef, ShipResult, VerificationRequest } from "./types.js";

/**
 * Sourcify itself: HashScan shows Sourcify's matches for Hedera (chains 295/296), and server-verify.hashscan.io now answers every request
 * with a 308 to this root, dropping the path, so a POST there ends in "Cannot POST /" (measured 2026-12-06).
 */
export const DEFAULT_SOURCIFY_URL = "https://sourcify.dev/server";
export const FREE_FORM_TEMPLATE_ID = "rule-module-freeform-v1";

export interface ShipDeps {
  repoRoot: string;
  network: Network;
  /** LIVE_TX=1. */
  liveTx: boolean;
  deployer: ModuleDeployer;
  rules?: RuleStore;
  store?: FactoryStore;
  hcs?: Pick<HcsPublisher, "publish">;
  policy?: PolicyEngine;
  /** Live registration needs the owner's approval of the code hash first (`approveRuleTemplate`). */
  approvals?: { ruleTemplateApproved(codehash: Hex): Promise<boolean> };
  /** Sourcify base URL (default: HashScan's verifier). */
  sourcifyUrl?: string;
  fetchImpl?: typeof fetch;
  logger?: Logger;
}

export interface ShipContext {
  jobId: string;
  spec: FactoryJobSpec & { path: "composition" | "free_form"; variant: "exit" | "deleverage" };
  project: string;
  rule: { tree: RuleTree; nodes: RuleNode[]; onchain: PrimitiveSpec[]; placements: Placement[] };
  gate: RenderedGate;
  reports: Partial<Record<"tests" | "halmos" | "slither" | "audit", ReportRef>>;
  /** What the pipeline recorded about each skipped step (goes into the envelope). */
  skipped: Record<string, string>;
  iterations: number;
  dryRun: boolean;
}

interface Artifact {
  bytecode: { object: Hex };
  deployedBytecode: { object: Hex; immutableReferences?: Record<string, unknown> };
  metadata?: { sources?: Record<string, unknown> };
}

const readArtifact = (project: string, file: string, name: string): Artifact => JSON.parse(readFileSync(join(project, "out", file, `${name}.json`), "utf8")) as Artifact;

/** The Sourcify request for a built contract: metadata.json plus every source file it names. Built offline; `submitVerification` sends it. */
export function buildVerificationRequest(input: { network: Network; address: Address; project: string; file: string; name: string; baseUrl?: string }): VerificationRequest {
  const artifact = readArtifact(input.project, input.file.split("/").pop()!, input.name);
  if (!artifact.metadata) throw new Error(`${input.name}: the forge artifact has no metadata (build with default extra_output)`);
  const files: Record<string, string> = { "metadata.json": JSON.stringify(artifact.metadata) };
  for (const source of Object.keys(artifact.metadata.sources ?? {})) {
    try {
      files[source] = readFileSync(join(input.project, source), "utf8");
    } catch {
      throw new Error(`${input.name}: source ${source} named in the metadata is not in the project`);
    }
  }
  const chainId = chainIdFor(input.network);
  return {
    url: `${(input.baseUrl ?? DEFAULT_SOURCIFY_URL).replace(/\/$/, "")}/v2/verify/metadata/${chainId}/${getAddress(input.address)}`,
    chainId,
    address: getAddress(input.address),
    body: { address: getAddress(input.address), chain: String(chainId), files, chosenContract: `${input.file}:${input.name}` },
    submitted: false,
  };
}

/**
 * Sends a verification request (live runs only; a dry run never calls this). Sourcify's v2 metadata endpoint takes the metadata object and
 * the sources by path and answers 202 with a `verificationId` (GET /v2/verify/{id} has the outcome).
 */
export async function submitVerification(request: VerificationRequest, fetchImpl: typeof fetch = fetch): Promise<{ ok: boolean; status: number; body: string }> {
  const { "metadata.json": metadata, ...sources } = request.body.files;
  const payload = { metadata: JSON.parse(metadata ?? "{}") as unknown, sources };
  const res = await fetchImpl(request.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  return { ok: res.ok, status: res.status, body: (await res.text()).slice(0, 2000) };
}

const kindsOf = (onchain: readonly PrimitiveSpec[]): string[] => onchain.map((p) => p.kind);

async function policyGate(deps: ShipDeps, takeId: string, action: string, tx: TxRequest): Promise<string | undefined> {
  if (!deps.policy) return undefined;
  const decision = await deps.policy.evaluate("postCore", { network: deps.network, phase: "execute", takeId, venue: "vault", action, tx, usdValue: 0, actor: "agent" });
  if (decision.outcome === "allow") return undefined;
  return `policy ${decision.outcome}: ${decision.reasons.map((r) => `${r.rule}: ${r.message}`).join("; ")}`;
}

export async function ship(ctx: ShipContext, deps: ShipDeps): Promise<ShipResult> {
  const log = deps.logger ?? createLogger("factory");
  const notes: string[] = [];
  const dryRun = ctx.dryRun || !deps.liveTx;
  const result: ShipResult = { dryRun, rows: { ruleModule: false, killConditions: 0, skill: false }, notes };
  const { spec } = ctx;
  const takeHex = spec.takeId as Hex;
  const vault = spec.vault ? getAddress(spec.vault) : undefined;
  const freeForm = spec.path === "free_form";
  if (dryRun) notes.push(ctx.dryRun ? "dry run: nothing is sent, published or stored" : "LIVE_TX is not set: nothing is sent, published or stored");

  // 1. what is deployed, where, and its code hashes
  const templateId = freeForm ? FREE_FORM_TEMPLATE_ID : spec.variant === "deleverage" ? DELEVERAGE_TEMPLATE_ID : RULE_TEMPLATE_ID;
  let create: TxRequest | undefined;
  let initCode: Hex | undefined;
  let runtime: Hex | undefined;
  let codehash: Hex | undefined;
  let predicted: Address | undefined;
  let contractFile: string;
  let contractName: string;
  if (!freeForm) {
    const factory = spec.ruleFactory ? getAddress(spec.ruleFactory) : undefined;
    contractName = spec.variant === "deleverage" ? "DeleverageRuleModule" : "RuleModule";
    contractFile = `src/rules/${contractName}.sol`;
    if (!factory || !vault) {
      notes.push("no rule factory / vault configured (RULE_FACTORY_<NETWORK>, TAKE_VAULT_<NETWORK>): the module address and code hash are not computed");
    } else {
      const artifacts = readRuleArtifacts(deps.repoRoot, spec.variant === "deleverage" ? "deleverage" : "exit", join(ctx.project, "out"));
      codehash = moduleCodehash(artifacts, factory);
      predicted = predictModuleAddress({ factory, initCodeHash: moduleInitCodeHash(artifacts, factory), vault, takeId: takeHex, nodes: ctx.rule.nodes });
      runtime = moduleRuntimeCode(artifacts, factory);
      create = { target: factory, calldata: encodeCreateModule(vault, takeHex, ctx.rule.nodes), value: "0" };
    }
  } else {
    contractName = FREE_FORM_CONTRACT;
    contractFile = `src/generated/${FREE_FORM_CONTRACT}.sol`;
    const artifact = readArtifact(ctx.project, `${FREE_FORM_CONTRACT}.sol`, FREE_FORM_CONTRACT);
    runtime = artifact.deployedBytecode.object;
    if (Object.keys(artifact.deployedBytecode.immutableReferences ?? {}).length > 0) notes.push("the module has immutables: its on-chain code hash differs from the artifact's (they are filled in at construction); read it back after deployment");
    codehash = keccak256(runtime);
    if (vault) {
      const feeds = ctx.rule.onchain.flatMap((p) => (p.kind === "priceCross" ? [getAddress(p.feed)] : []));
      const pool = ctx.rule.onchain.find((p) => p.kind === "healthFactorBelow");
      const args = encodeAbiParameters([{ type: "address" }, { type: "bytes32" }, { type: "address[]" }, { type: "address" }], [vault, takeHex, feeds, pool && pool.kind === "healthFactorBelow" ? getAddress(pool.pool) : "0x0000000000000000000000000000000000000000"]);
      initCode = `${artifact.bytecode.object}${args.slice(2)}` as Hex;
    } else notes.push("no vault configured (TAKE_VAULT_<NETWORK>): the init code is not built");
  }
  if (runtime) {
    result.codehash = codehash;
    result.codeHash = hashBytes(Buffer.from(runtime.slice(2), "hex"));
  }
  if (predicted) result.module = predicted;

  // 2. deploy (the factory's `create`, or a contract creation)
  const deployRequest = freeForm ? (initCode ? { kind: "creation" as const, initCode, dryRun } : undefined) : create ? { kind: "factoryCreate" as const, tx: create, dryRun } : undefined;
  if (deployRequest) {
    if (create) {
      const blocked = await policyGate(deps, spec.takeId, "createRule", create);
      if (blocked) {
        notes.push(blocked);
        result.deploy = { dryRun, error: blocked };
        return result;
      }
    }
    result.deploy = await deps.deployer.deploy(deployRequest);
    if (result.deploy.address) result.module = result.deploy.address;
    if (result.deploy.error) {
      notes.push(`deploy failed: ${result.deploy.error}`);
      return result;
    }
  }

  // 3. verification request (HashScan / Sourcify)
  try {
    const verifyAddress = result.module ?? predicted;
    if (verifyAddress) {
      result.verification = buildVerificationRequest({ network: deps.network, address: verifyAddress, project: ctx.project, file: contractFile, name: contractName, ...(deps.sourcifyUrl ? { baseUrl: deps.sourcifyUrl } : {}) });
      if (!dryRun && deps.fetchImpl) {
        const sent = await submitVerification(result.verification, deps.fetchImpl);
        result.verification.submitted = sent.ok;
        if (!sent.ok) notes.push(`verification request answered ${sent.status}`);
      }
    } else notes.push("no module address: the verification request is built after deployment");
  } catch (err) {
    notes.push(`verification request not built: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 4. registerRule on the vault (the vault checks the code hash against the owner's approval and the module's take id)
  let registered = false;
  if (result.module) {
    const tx: TxRequest = { target: vault ?? result.module, calldata: encodeRegisterRule(takeHex, result.module), value: "0" };
    const reg: NonNullable<ShipResult["registerRule"]> = { tx, dryRun };
    result.registerRule = reg;
    const blocked = vault ? await policyGate(deps, spec.takeId, "registerRule", tx) : "no vault configured";
    if (blocked) reg.error = blocked;
    else if (dryRun) notes.push("registerRule built, not sent");
    else if (codehash && deps.approvals && !(await deps.approvals.ruleTemplateApproved(codehash).catch(() => false))) {
      reg.error = `the vault owner has not approved the rule template code hash ${codehash} (approveRuleTemplate)`;
      notes.push(reg.error);
    } else {
      const sent = await deps.deployer.call(tx, { dryRun });
      Object.assign(reg, { ...(sent.txId ? { txId: sent.txId } : {}), ...(sent.success !== undefined ? { success: sent.success } : {}), ...(sent.error ? { error: sent.error } : {}) });
      registered = sent.success === true;
    }
  } else if (vault) {
    notes.push("registerRule is built once the module address is known (after deployment)");
  }

  // 5. RULE_DEPLOYED: code, test, halmos and audit hashes
  const hashes: Record<string, `sha256:${string}`> = {};
  if (result.codeHash) hashes.codeHash = result.codeHash as `sha256:${string}`;
  if (ctx.reports.tests) hashes.testReportHash = ctx.reports.tests.hash as `sha256:${string}`;
  if (ctx.reports.halmos) hashes.halmosReportHash = ctx.reports.halmos.hash as `sha256:${string}`;
  if (ctx.reports.audit) hashes.auditReportHash = ctx.reports.audit.hash as `sha256:${string}`;
  if (ctx.reports.slither) hashes.slitherReportHash = ctx.reports.slither.hash as `sha256:${string}`;
  const envelope = buildEnvelope({
    type: "RULE_DEPLOYED",
    takeId: spec.takeId,
    ...(vault ? { refs: { vault } } : {}),
    hashes,
    body: {
      module: result.module ?? null,
      codehash: result.codehash ?? null,
      path: spec.path,
      variant: spec.variant,
      template: templateId,
      factory: spec.ruleFactory ?? null,
      specHash: ctx.gate.specHash,
      conditions: kindsOf(ctx.rule.onchain),
      halmos: { contract: "PerTakeHalmos", properties: ctx.gate.properties.length },
      iterations: ctx.iterations,
      audit: ctx.reports.audit ? "done" : (ctx.skipped.audit ?? "not run"),
      slither: ctx.reports.slither ? "done" : (ctx.skipped.slither ?? "not run"),
      fork: ctx.skipped.fork ?? "done",
      jobId: ctx.jobId,
      dryRun,
    },
  });
  result.hcs = { type: "RULE_DEPLOYED", dryRun };
  result.envelope = envelope as unknown as Record<string, unknown>;
  if (!dryRun && deps.hcs && result.module && registered) {
    try {
      const published = await deps.hcs.publish(envelope);
      result.hcs = { type: "RULE_DEPLOYED", topicId: published.topicId, seq: published.seq, dryRun: published.dryRun };
    } catch (err) {
      result.hcs = { type: "RULE_DEPLOYED", error: err instanceof Error ? err.message : String(err), dryRun };
      log.warn("RULE_DEPLOYED publish failed", { takeId: spec.takeId, error: String(err) });
    }
  }

  // 6. rows and the template as a skill (only for a module that is really on the vault)
  if (!dryRun && result.module && registered) {
    if (deps.rules && codehash) {
      await deps.rules.upsertModule({
        address: result.module,
        takeId: spec.takeId,
        codehash,
        templateId,
        ...(ctx.reports.tests ? { testReportUri: ctx.reports.tests.path, testHash: ctx.reports.tests.hash } : {}),
        ...(ctx.reports.halmos ? { halmosReportUri: ctx.reports.halmos.path, halmosHash: ctx.reports.halmos.hash } : {}),
        ...(ctx.reports.audit ? { auditReportUri: ctx.reports.audit.path, auditHash: ctx.reports.audit.hash } : {}),
        ...(result.codeHash ? { codeHash: result.codeHash } : {}),
        factoryJobId: ctx.jobId,
      });
      result.rows.ruleModule = true;
      if (spec.conditionIds) {
        const assigned = ctx.rule.placements.flatMap((p, i) => (p.enforcement === "onchain" && spec.conditionIds![i] ? [{ id: spec.conditionIds![i]!, moduleAddress: result.module! }] : []));
        await deps.rules.markOnchain(spec.takeId, assigned);
        result.rows.killConditions = assigned.length;
      }
    }
    if (deps.store && codehash) {
      const shape = { path: spec.path, variant: spec.variant, kinds: kindsOf(ctx.rule.onchain) };
      const id = templateSkillId(codehash, shape);
      await deps.store.saveTemplate({
        id,
        codehash,
        definition: { ...shape, templateId, specHash: ctx.gate.specHash, properties: ctx.gate.properties.map((p) => p.id), halmosReportHash: ctx.reports.halmos?.hash ?? null, testReportHash: ctx.reports.tests?.hash ?? null, auditReportHash: ctx.reports.audit?.hash ?? null, hashOfDefinition: hashJson(shape) },
      });
      result.skillId = id;
      result.rows.skill = true;
    }
  }
  log.info("factory ship", { takeId: spec.takeId, module: result.module, dryRun, registered });
  return result;
}
