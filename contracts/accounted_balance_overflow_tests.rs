#![cfg(test)]

//! Accounted-token balance overflow / underflow invariants (#1764).
//!
//! Supported amount range (see docs/contract-amount-limits.md):
//! - a single project balance, a token's aggregate accounted balance and a
//!   collaborator's lifetime claimed total may each reach exactly `i128::MAX`;
//! - any deposit, distribution or claim that would push one of them past
//!   `i128::MAX` (or an accounted total below zero) fails with
//!   `SplitError::ArithmeticOverflow` (code 14) *before* any token moves or
//!   storage write, so project balances, the accounted cache, claimed ledgers
//!   and token balances are all left exactly as they were.
//!
//! Basis-point shares are computed without an intermediate `balance * bps`
//! product, so distributions and claims of balances near `i128::MAX` succeed
//! and stay exact.

use crate::{
    errors::SplitError, Collaborator, DataKey, SplitNairaContract, SplitNairaContractClient,
};
use soroban_sdk::{testutils::Address as _, token, vec, Address, Env, String, Symbol, Vec};

const MAX: i128 = i128::MAX;

struct Fx<'a> {
    env: Env,
    client: SplitNairaContractClient<'a>,
    contract_id: Address,
    token: Address,
    funder: Address,
    alice: Address,
    bob: Address,
}

fn fx<'a>() -> Fx<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.budget().reset_unlimited();
    let token = env.register_stellar_asset_contract(Address::generate(&env));
    let contract_id = env.register_contract(None, SplitNairaContract);
    let client = SplitNairaContractClient::new(&env, &contract_id);
    Fx {
        funder: Address::generate(&env),
        alice: Address::generate(&env),
        bob: Address::generate(&env),
        env,
        client,
        contract_id,
        token,
    }
}

fn create(f: &Fx, name: &str) -> Symbol {
    let id = Symbol::new(&f.env, name);
    let collabs: Vec<Collaborator> = vec![
        &f.env,
        Collaborator {
            address: f.alice.clone(),
            alias: String::from_str(&f.env, "Alice"),
            basis_points: 6000,
        },
        Collaborator {
            address: f.bob.clone(),
            alias: String::from_str(&f.env, "Bob"),
            basis_points: 4000,
        },
    ];
    f.client.create_project(
        &Address::generate(&f.env),
        &id,
        &String::from_str(&f.env, "Overflow"),
        &String::from_str(&f.env, "music"),
        &f.token,
        &collabs,
    );
    id
}

fn mint(f: &Fx, to: &Address, amount: i128) {
    token::StellarAssetClient::new(&f.env, &f.token).mint(to, &amount);
}

fn token_balance(f: &Fx, of: &Address) -> i128 {
    token::Client::new(&f.env, &f.token).balance(of)
}

fn accounted(f: &Fx) -> Option<i128> {
    f.env.as_contract(&f.contract_id, || {
        f.env
            .storage()
            .persistent()
            .get::<DataKey, i128>(&DataKey::AccountedTokenBalance(f.token.clone()))
    })
}

fn set_accounted(f: &Fx, value: Option<i128>) {
    f.env.as_contract(&f.contract_id, || {
        let key = DataKey::AccountedTokenBalance(f.token.clone());
        match value {
            Some(v) => f.env.storage().persistent().set(&key, &v),
            None => f.env.storage().persistent().remove(&key),
        }
    });
}

/// Everything an overflow must leave untouched.
#[derive(Debug, PartialEq)]
struct Snapshot {
    balance: i128,
    accounted: Option<i128>,
    total_distributed: i128,
    round: u32,
    alice_claimed: i128,
    bob_claimed: i128,
    contract_tokens: i128,
    funder_tokens: i128,
    alice_tokens: i128,
    bob_tokens: i128,
}

fn snap(f: &Fx, id: &Symbol) -> Snapshot {
    let p = f.client.get_project(id).unwrap();
    Snapshot {
        balance: f.client.get_balance(id),
        accounted: accounted(f),
        total_distributed: p.total_distributed,
        round: p.distribution_round,
        alice_claimed: f.client.get_claimed(id, &f.alice),
        bob_claimed: f.client.get_claimed(id, &f.bob),
        contract_tokens: token_balance(f, &f.contract_id),
        funder_tokens: token_balance(f, &f.funder),
        alice_tokens: token_balance(f, &f.alice),
        bob_tokens: token_balance(f, &f.bob),
    }
}

// ─── Deposits ────────────────────────────────────────────────────────────────

#[test]
fn deposit_up_to_i128_max_succeeds() {
    let f = fx();
    let id = create(&f, "dep_max");
    mint(&f, &f.funder, MAX);
    f.client.deposit(&id, &f.funder, &MAX);
    assert_eq!(f.client.get_balance(&id), MAX);
    assert_eq!(accounted(&f), Some(MAX));
    assert_eq!(f.client.get_unallocated_balance(&f.token), 0);
}

#[test]
fn deposit_past_project_max_fails_without_side_effects() {
    let f = fx();
    let id = create(&f, "dep_over");
    mint(&f, &f.funder, MAX - 5);
    f.client.deposit(&id, &f.funder, &(MAX - 5));

    let other = Address::generate(&f.env);
    mint(&f, &other, 10);
    let before = snap(&f, &id);
    let other_before = token_balance(&f, &other);

    assert_eq!(
        f.client.try_deposit(&id, &other, &10),
        Err(Ok(SplitError::ArithmeticOverflow))
    );
    assert_eq!(snap(&f, &id), before);
    assert_eq!(
        token_balance(&f, &other),
        other_before,
        "depositor keeps its tokens"
    );
}

#[test]
fn shared_token_aggregate_reaches_max_exactly_then_rejects() {
    let f = fx();
    let a = create(&f, "agg_a");
    let b = create(&f, "agg_b");
    mint(&f, &f.funder, MAX);

    f.client.deposit(&a, &f.funder, &(MAX - 10));
    // Project B alone is far from MAX, but the token aggregate would overflow.
    let before_a = snap(&f, &a);
    let before_b = snap(&f, &b);
    assert_eq!(
        f.client.try_deposit(&b, &f.funder, &11),
        Err(Ok(SplitError::ArithmeticOverflow))
    );
    assert_eq!(snap(&f, &a), before_a);
    assert_eq!(snap(&f, &b), before_b);

    // Exactly at the supported maximum is fine.
    f.client.deposit(&b, &f.funder, &10);
    assert_eq!(accounted(&f), Some(MAX));
    assert_eq!(f.client.get_balance(&a) + f.client.get_balance(&b), MAX);
}

// ─── Distribution ────────────────────────────────────────────────────────────

#[test]
fn distribute_of_i128_max_is_exact_and_conserving() {
    let f = fx();
    let id = create(&f, "dist_max");
    mint(&f, &f.funder, MAX);
    f.client.deposit(&id, &f.funder, &MAX);

    // Previously `balance * basis_points` overflowed here.
    f.client.distribute(&id);

    let alice = f.client.get_claimed(&id, &f.alice);
    let bob = f.client.get_claimed(&id, &f.bob);
    // floor(MAX * 6000 / 10000), computed without the overflowing product.
    let q = MAX / 10_000;
    let r = MAX % 10_000;
    assert_eq!(alice, q * 6000 + (r * 6000) / 10_000);
    assert_eq!(
        alice + bob,
        MAX,
        "the remainder goes to the last collaborator"
    );
    assert_eq!(f.client.get_balance(&id), 0);
    assert_eq!(accounted(&f), Some(0));
    assert_eq!(f.client.get_project(&id).unwrap().total_distributed, MAX);
    assert_eq!(token_balance(&f, &f.alice), alice);
    assert_eq!(token_balance(&f, &f.bob), bob);
}

#[test]
fn distribute_overflowing_claimed_ledger_fails_atomically() {
    let f = fx();
    let id = create(&f, "dist_ovf");
    mint(&f, &f.funder, MAX);
    f.client.deposit(&id, &f.funder, &MAX);
    f.client.distribute(&id);

    // Collaborators move their payouts elsewhere so a second round can be
    // funded and paid in tokens, but their lifetime claimed totals stay high.
    let sink = Address::generate(&f.env);
    let tok = token::Client::new(&f.env, &f.token);
    tok.transfer(&f.alice, &sink, &token_balance(&f, &f.alice));
    tok.transfer(&f.bob, &sink, &token_balance(&f, &f.bob));

    mint(&f, &f.funder, MAX);
    f.client.deposit(&id, &f.funder, &MAX);
    let before = snap(&f, &id);

    // total_distributed (and both claimed ledgers) would exceed i128::MAX.
    assert_eq!(
        f.client.try_distribute(&id),
        Err(Ok(SplitError::ArithmeticOverflow))
    );
    assert_eq!(
        snap(&f, &id),
        before,
        "no collaborator was paid and nothing was recorded"
    );
}

// ─── Claims ──────────────────────────────────────────────────────────────────

#[test]
fn claim_of_i128_max_balance_succeeds() {
    let f = fx();
    let id = create(&f, "claim_max");
    mint(&f, &f.funder, MAX);
    f.client.deposit(&id, &f.funder, &MAX);

    let paid = f.client.claim(&id, &f.alice);
    let q = MAX / 10_000;
    let r = MAX % 10_000;
    assert_eq!(paid, q * 6000 + (r * 6000) / 10_000);
    assert_eq!(f.client.get_balance(&id), MAX - paid);
    assert_eq!(accounted(&f), Some(MAX - paid));
    assert_eq!(token_balance(&f, &f.alice), paid);
}

#[test]
fn claim_overflowing_total_distributed_fails_without_side_effects() {
    let f = fx();
    let id = create(&f, "claim_ovf");
    mint(&f, &f.funder, MAX);
    f.client.deposit(&id, &f.funder, &MAX);
    f.client.distribute(&id);
    let sink = Address::generate(&f.env);
    let tok = token::Client::new(&f.env, &f.token);
    tok.transfer(&f.alice, &sink, &token_balance(&f, &f.alice));

    mint(&f, &f.funder, MAX);
    f.client.deposit(&id, &f.funder, &MAX);
    let before = snap(&f, &id);
    assert_eq!(
        f.client.try_claim(&id, &f.alice),
        Err(Ok(SplitError::ArithmeticOverflow))
    );
    assert_eq!(snap(&f, &id), before);
}

#[test]
fn accounted_underflow_is_an_explicit_error() {
    let f = fx();
    let id = create(&f, "underflow");
    mint(&f, &f.funder, 1_000);
    f.client.deposit(&id, &f.funder, &1_000);

    // Corrupt the cache below the project balance (as a buggy legacy state
    // could): paying out would drive the accounted total negative.
    set_accounted(&f, Some(100));
    let before = snap(&f, &id);
    assert_eq!(
        f.client.try_claim(&id, &f.alice),
        Err(Ok(SplitError::ArithmeticOverflow))
    );
    assert_eq!(
        f.client.try_distribute(&id),
        Err(Ok(SplitError::ArithmeticOverflow))
    );
    assert_eq!(snap(&f, &id), before);
}

// ─── Legacy / absent cache ───────────────────────────────────────────────────

#[test]
fn absent_cache_is_seeded_from_project_sum() {
    let f = fx();
    let a = create(&f, "legacy_a");
    let b = create(&f, "legacy_b");
    mint(&f, &f.funder, 3_000);
    f.client.deposit(&a, &f.funder, &1_000);
    f.client.deposit(&b, &f.funder, &500);

    // State written before the cache existed.
    set_accounted(&f, None);
    f.client.deposit(&a, &f.funder, &250);
    assert_eq!(accounted(&f), Some(1_750));

    set_accounted(&f, None);
    f.client.claim(&b, &f.bob);
    // 500 * 40% = 200 paid; remaining 1_250 + 300.
    assert_eq!(accounted(&f), Some(1_550));
    assert_eq!(f.client.get_unallocated_balance(&f.token), 0);
}

#[test]
fn absent_cache_still_detects_aggregate_overflow() {
    let f = fx();
    let a = create(&f, "legacy_ovf_a");
    let b = create(&f, "legacy_ovf_b");
    mint(&f, &f.funder, MAX);
    f.client.deposit(&a, &f.funder, &(MAX - 1));
    set_accounted(&f, None);

    let before_b = snap(&f, &b);
    assert_eq!(
        f.client.try_deposit(&b, &f.funder, &2),
        Err(Ok(SplitError::ArithmeticOverflow))
    );
    assert_eq!(snap(&f, &b), before_b);
    assert_eq!(
        accounted(&f),
        None,
        "a failed deposit does not seed the cache"
    );
}
