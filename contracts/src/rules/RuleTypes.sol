// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Rule primitives (PROPOSAL 6.8). `AnyOf` / `AllOf` combine the primitives listed in their `childMask`.
enum Kind {
    PriceCross,
    HealthFactorBelow,
    TimeAfter,
    DrawdownBelow,
    AnyOf,
    AllOf
}

/// @notice `PriceCross` direction: `Lt` fires when the answer is strictly below `level`, `Gt` when strictly above.
enum Op {
    Lt,
    Gt
}

/// @notice One node of a rule's tree. Node 0 is the root; a combinator's children have higher indices and each node 1..n-1 has exactly one
///         parent (`childMask` bit j = node j). Fields a kind does not use must be zero (the initializer rejects anything else), so one
///         composition has one canonical encoding and one `paramsHash`.
///
///         PriceCross        source = primary feed, secondary = optional second feed (0 = none), level = answer in the primary feed's
///                           decimals, feedDecimals / secondaryDecimals = the feeds' `decimals()`, maxStaleness (s), maxDeviationBps
///                           (primary vs secondary, relative to the primary; 1..10000 when a secondary is set, else 0)
///         HealthFactorBelow source = Bonzo (Aave v2) LendingPool, level = health factor scaled 1e18
///         TimeAfter         level = unix seconds
///         DrawdownBelow     level = loss in basis points (1..10000) against the take's entry value
///         AnyOf / AllOf     childMask only
struct Node {
    Kind kind;
    Op op;
    uint8 feedDecimals;
    uint8 secondaryDecimals;
    uint16 maxDeviationBps;
    uint32 maxStaleness;
    uint16 childMask;
    address source;
    address secondary;
    uint256 level;
}

/// @notice Exit reasons a rule passes to `vault.exit(takeId, reason)` (the vault's own codes 0..3 are manual, agent, owner, rule).
library RuleReasons {
    uint8 internal constant PRICE = 16;
    uint8 internal constant HEALTH = 17;
    uint8 internal constant TIME = 18;
    uint8 internal constant DRAWDOWN = 19;
    /// @dev S7: the reason a deleverage-capable module passes to `vault.deleverage` (the rule that fired is HEALTH).
    uint8 internal constant DELEVERAGE = 20;
}
