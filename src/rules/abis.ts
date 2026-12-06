// ABIs of the rule modules (PROPOSAL 6.8) and their factory, written to match contracts/src/rules (src/rules/rules.test.ts compares
// the function selectors with the forge artifacts when contracts/out exists).
import { parseAbi } from "viem";

/** `Node` of contracts/src/rules/RuleTypes.sol: the enums travel as uint8. */
const RULE_NODE =
  "struct RuleNode { uint8 kind; uint8 op; uint8 feedDecimals; uint8 secondaryDecimals; uint16 maxDeviationBps; uint32 maxStaleness; uint16 childMask; address source; address secondary; uint256 level; }";

export const ruleModuleFactoryAbi = parseAbi([
  RULE_NODE,
  "function implementation() view returns (address)",
  "function moduleCodehash() view returns (bytes32)",
  "function cloneCodehash() view returns (bytes32)",
  "function paramsHashOf(address vault, bytes32 takeId, RuleNode[] nodes, uint32 pokeInterval) pure returns (bytes32)",
  "function predict(address vault, bytes32 takeId, RuleNode[] nodes, uint32 pokeInterval) view returns (address)",
  "function create(address vault, bytes32 takeId, RuleNode[] nodes, uint32 pokeInterval) returns (address module)",
  "event ModuleCreated(bytes32 indexed takeId, address indexed vault, address indexed module, bytes32 paramsHash, uint32 pokeInterval)",
  "error CreateFailed()",
]);

/** A failed `create` reverts with the module's initializer errors (BadNode, BadModule, ...): decode them with `ruleModuleAbi`. */
export const ruleModuleAbi = parseAbi([
  RULE_NODE,
  "function FACTORY() view returns (address)",
  "function MAX_NODES() view returns (uint256)",
  "function vault() view returns (address)",
  "function takeId() view returns (bytes32)",
  "function paramsHash() view returns (bytes32)",
  "function initialized() view returns (bool)",
  "function pokeInterval() view returns (uint32)",
  "function nodeCount() view returns (uint256)",
  "function nodeAt(uint256 index) view returns (RuleNode)",
  "function check() view returns (bool triggered, uint8 reason)",
  "function poke()",
  "function initialize(address vault, bytes32 takeId, RuleNode[] nodes, uint32 pokeInterval)",
  // S4 self-scheduling (RuleSchedule.sol)
  "function arm() returns (bool)",
  "function reclaim() returns (uint256 amount)",
  "function schedule() view returns (address)",
  "function nextPokeAt() view returns (uint64)",
  "function scheduleCount() view returns (uint32)",
  "function MIN_POKE_INTERVAL() view returns (uint256)",
  "function MAX_POKE_INTERVAL() view returns (uint256)",
  "function POKE_GAS_LIMIT() view returns (uint256)",
  "function MAX_PROBES() view returns (uint256)",
  "function MIN_RESERVE() view returns (uint256)",
  "event Initialized(bytes32 indexed takeId, address indexed vault, bytes32 paramsHash, uint256 nodes, uint32 pokeInterval)",
  "event Poked(bytes32 indexed takeId, bool triggered, uint8 reason, address indexed caller)",
  "event PokeScheduled(bytes32 indexed takeId, address indexed schedule, uint256 expirySecond, bool exactDeadline)",
  "event PokeRescheduled(bytes32 indexed takeId, uint256 wantedSecond, uint256 bookedSecond, uint256 probes)",
  "event ScheduleFailed(bytes32 indexed takeId, int64 code, uint256 wantedSecond)",
  "event ScheduleDeleted(bytes32 indexed takeId, address indexed schedule, int64 code)",
  "event Funded(address indexed from, uint256 amount)",
  "event Reclaimed(address indexed vault, uint256 amount)",
  "error NotFactory()",
  "error AlreadyInitialized()",
  "error BadModule()",
  "error BadNode(uint256 index)",
  "error BadPokeInterval(uint256 interval)",
  "error TakeStillOpen()",
  "error ReclaimFailed()",
  "error NotInitialized()",
]);
