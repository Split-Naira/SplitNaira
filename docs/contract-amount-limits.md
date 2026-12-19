# Contract amount range and overflow behaviour

Covers #1764. All amounts are `i128` in the token's smallest unit (stroops).

## Supported range

| Quantity | Maximum |
|---|---|
| A project's balance (`get_balance`) | `i128::MAX` |
| A token's aggregate accounted balance (sum of all project balances in that token) | `i128::MAX` |
| A collaborator's lifetime claimed total (`get_claimed`) | `i128::MAX` |
| A project's `total_distributed` | `i128::MAX` |
| A single deposit, distribution round or claim | anything that keeps every total above within range |

Basis-point shares are computed as `q * bps + (r * bps) / 10_000`, where
`amount = q * 10_000 + r`. This skips the intermediate `amount * bps`
product, so a project holding `i128::MAX` distributes and claims exactly.
Wherever the old formula did not overflow, the result is identical to it.

## Errors

| Situation | Error |
|---|---|
| A deposit would push the project balance or the token aggregate past `i128::MAX` | `ArithmeticOverflow` (14) |
| A distribution or claim would push a claimed total or `total_distributed` past `i128::MAX` | `ArithmeticOverflow` (14) |
| A payout would drive the accounted token total below zero (inconsistent legacy state) | `ArithmeticOverflow` (14) |

`deposit`, `distribute` and `claim` compute every new total with checked
arithmetic **before** they move any token or write any storage. A rejected
call therefore leaves all of the following exactly as they were:

- project balances
- the accounted-balance cache
- claimed ledgers
- `total_distributed` and `distribution_round`
- every token balance

## Legacy state

Deployments that predate the `AccountedTokenBalance` cache have no cached
total. The first deposit, distribution or claim after the upgrade seeds the
cache from the live sum of project balances for that token. That seeded value
goes through the same overflow checks, and a failed call does not write it.

Tests: `contracts/accounted_balance_overflow_tests.rs`.
