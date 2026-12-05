// ABIs of the rule modules (PROPOSAL 6.8) and their clone factory, written to match contracts/src/rules (src/rules/rules.test.ts compares
// the function selectors with the forge artifacts when contracts/out exists).
import { parseAbi } from "viem";

/** `Node` of contracts/src/rules/RuleTypes.sol: the enums travel as uint8. */
const RULE_NODE =
  "struct RuleNode { uint8 kind; uint8 op; uint8 feedDecimals; uint8 secondaryDecimals; uint16 maxDeviationBps; uint32 maxStaleness; uint16 childMask; address source; address secondary; uint256 level; }";

export const ruleModuleFactoryAbi = parseAbi([
  RULE_NODE,
  "function implementation() view returns (address)",
  "function cloneCodehash() view returns (bytes32)",
  "function paramsHashOf(address vault, bytes32 takeId, RuleNode[] nodes) pure returns (bytes32)",
  "function predict(address vault, bytes32 takeId, RuleNode[] nodes) view returns (address)",
  "function create(address vault, bytes32 takeId, RuleNode[] nodes) returns (address module)",
  "event ModuleCreated(bytes32 indexed takeId, address indexed vault, address indexed module, bytes32 paramsHash)",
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
  "function nodeCount() view returns (uint256)",
  "function nodeAt(uint256 index) view returns (RuleNode)",
  "function check() view returns (bool triggered, uint8 reason)",
  "function poke()",
  "function initialize(address vault, bytes32 takeId, RuleNode[] nodes)",
  "event Initialized(bytes32 indexed takeId, address indexed vault, bytes32 paramsHash, uint256 nodes)",
  "event Poked(bytes32 indexed takeId, bool triggered, uint8 reason, address indexed caller)",
  "error NotFactory()",
  "error AlreadyInitialized()",
  "error BadModule()",
  "error BadNode(uint256 index)",
]);
