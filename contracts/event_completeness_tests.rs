#![cfg(test)]

//! Event completeness golden tests (#1766).
//!
//! Every externally visible state mutation must publish its documented event
//! exactly once, and read-only calls must publish nothing, so indexers can
//! rebuild state from the event stream alone. The full mutation-to-event
//! matrix lives in docs/contract-events.md ("Mutation → event matrix").
//!
//! SDK 20 accumulates events across invocations, so each step records the
//! event count before the call and inspects only what the call appended.

extern crate std;

use crate::{Collaborator, DataKey, SplitNairaContract, SplitNairaContractClient};
use soroban_sdk::{
    testutils::{Address as _, Events},
    token, vec, Address, Env, FromVal, String, Symbol, Val, Vec,
};
use std::vec::Vec as StdVec;

struct Fx<'a> {
    env: Env,
    client: SplitNairaContractClient<'a>,
    id: Address,
    token: Address,
    admin: Address,
    owner: Address,
    alice: Address,
    bob: Address,
    project: Symbol,
}

fn fx<'a>() -> Fx<'a> {
    let env = Env::default();
    env.mock_all_auths();
    let token = env.register_stellar_asset_contract(Address::generate(&env));
    let id = env.register_contract(None, SplitNairaContract);
    let client = SplitNairaContractClient::new(&env, &id);
    Fx {
        admin: Address::generate(&env),
        owner: Address::generate(&env),
        alice: Address::generate(&env),
        bob: Address::generate(&env),
        project: Symbol::new(&env, "events"),
        env,
        client,
        id,
        token,
    }
}

fn collabs(f: &Fx, a_bps: u32) -> Vec<Collaborator> {
    vec![
        &f.env,
        Collaborator {
            address: f.alice.clone(),
            alias: String::from_str(&f.env, "Alice"),
            basis_points: a_bps,
        },
        Collaborator {
            address: f.bob.clone(),
            alias: String::from_str(&f.env, "Bob"),
            basis_points: 10_000 - a_bps,
        },
    ]
}

/// Names (topic[0]) of all events this contract published so far.
fn names(f: &Fx) -> StdVec<std::string::String> {
    let mut out = StdVec::new();
    for e in f.env.events().all().iter() {
        if e.0 != f.id {
            continue;
        }
        let t0: Val = e.1.get(0).unwrap();
        let sym = Symbol::from_val(&f.env, &t0);
        out.push(symbol_to_string(&f.env, &sym));
    }
    out
}

fn symbol_to_string(env: &Env, sym: &Symbol) -> std::string::String {
    // Compare against the known event names; Symbol has no direct to-string
    // in SDK 20, so resolve by equality.
    const KNOWN: &[&str] = &[
        "accounting_discrepancy",
        "admin_changed",
        "collaborator_claimed",
        "collaborators_updated",
        "deposit_received",
        "distribution_complete",
        "distributions_paused",
        "distributions_unpaused",
        "max_collaborators_set",
        "metadata_updated",
        "ownership_transferred",
        "payment_sent",
        "project_created",
        "project_locked",
        "splits_updated_pending_balance",
        "token_allowed",
        "token_disallowed",
        "unallocated_withdrawn",
    ];
    for k in KNOWN {
        if *sym == Symbol::new(env, k) {
            return std::string::String::from(*k);
        }
    }
    panic!("event with an undocumented name was published")
}

/// Run `call` and return the names of the events it published, in order.
fn emitted<F: FnOnce()>(f: &Fx, call: F) -> StdVec<std::string::String> {
    let before = names(f).len();
    call();
    names(f).split_off(before)
}

fn expect(f: &Fx, label: &str, got: StdVec<std::string::String>, want: &[&str]) {
    let want: StdVec<std::string::String> =
        want.iter().map(|s| std::string::String::from(*s)).collect();
    assert_eq!(
        got, want,
        "{label}: wrong events (each must be emitted exactly once)"
    );
    let _ = f;
}

#[test]
fn every_mutation_emits_its_event_exactly_once() {
    let f = fx();

    let got = emitted(&f, || f.client.set_admin(&f.admin));
    expect(&f, "set_admin", got, &["admin_changed"]);

    let got = emitted(&f, || f.client.allow_token(&f.admin, &f.token));
    expect(&f, "allow_token", got, &["token_allowed"]);

    let got = emitted(&f, || f.client.set_max_collaborators(&f.admin, &25));
    expect(&f, "set_max_collaborators", got, &["max_collaborators_set"]);

    let got = emitted(&f, || {
        f.client.create_project(
            &f.owner,
            &f.project,
            &String::from_str(&f.env, "Events"),
            &String::from_str(&f.env, "music"),
            &f.token,
            &collabs(&f, 6000),
        )
    });
    expect(&f, "create_project", got, &["project_created"]);

    let got = emitted(&f, || {
        f.client
            .update_collaborators(&f.project, &f.owner, &collabs(&f, 5000))
    });
    expect(
        &f,
        "update_collaborators (unfunded)",
        got,
        &["collaborators_updated"],
    );

    token::StellarAssetClient::new(&f.env, &f.token).mint(&f.owner, &1_000_000);
    let got = emitted(&f, || f.client.deposit(&f.project, &f.owner, &1_000_000));
    expect(&f, "deposit", got, &["deposit_received"]);

    let got = emitted(&f, || {
        f.client
            .update_collaborators(&f.project, &f.owner, &collabs(&f, 6000))
    });
    expect(
        &f,
        "update_collaborators (funded)",
        got,
        &["splits_updated_pending_balance", "collaborators_updated"],
    );

    let got = emitted(&f, || {
        f.client.claim(&f.project, &f.alice);
    });
    expect(&f, "claim", got, &["collaborator_claimed"]);

    let got = emitted(&f, || f.client.distribute(&f.project));
    expect(
        &f,
        "distribute",
        got,
        &["payment_sent", "payment_sent", "distribution_complete"],
    );

    let got = emitted(&f, || f.client.pause_distributions(&f.admin));
    expect(&f, "pause_distributions", got, &["distributions_paused"]);
    let got = emitted(&f, || f.client.unpause_distributions(&f.admin));
    expect(
        &f,
        "unpause_distributions",
        got,
        &["distributions_unpaused"],
    );

    let got = emitted(&f, || {
        f.client.update_project_metadata(
            &f.project,
            &f.owner,
            &String::from_str(&f.env, "Renamed"),
            &String::from_str(&f.env, "film"),
        )
    });
    expect(&f, "update_project_metadata", got, &["metadata_updated"]);

    let new_owner = Address::generate(&f.env);
    let got = emitted(&f, || {
        f.client
            .transfer_project_ownership(&f.project, &f.owner, &new_owner)
    });
    expect(
        &f,
        "transfer_project_ownership",
        got,
        &["ownership_transferred"],
    );

    let got = emitted(&f, || f.client.lock_project(&f.project, &new_owner));
    expect(&f, "lock_project", got, &["project_locked"]);

    token::StellarAssetClient::new(&f.env, &f.token).mint(&f.id, &500);
    let to = Address::generate(&f.env);
    let got = emitted(&f, || {
        f.client.withdraw_unallocated(&f.admin, &f.token, &to, &500)
    });
    expect(&f, "withdraw_unallocated", got, &["unallocated_withdrawn"]);

    let got = emitted(&f, || f.client.disallow_token(&f.admin, &f.token));
    expect(&f, "disallow_token", got, &["token_disallowed"]);
}

#[test]
fn batch_distribute_emits_per_project_events() {
    let f = fx();
    for name in ["b1", "b2"] {
        f.client.create_project(
            &f.owner,
            &Symbol::new(&f.env, name),
            &String::from_str(&f.env, "Batch"),
            &String::from_str(&f.env, "music"),
            &f.token,
            &collabs(&f, 6000),
        );
    }
    token::StellarAssetClient::new(&f.env, &f.token).mint(&f.owner, &2_000);
    f.client
        .deposit(&Symbol::new(&f.env, "b1"), &f.owner, &1_000);
    f.client
        .deposit(&Symbol::new(&f.env, "b2"), &f.owner, &1_000);

    let ids = vec![&f.env, Symbol::new(&f.env, "b1"), Symbol::new(&f.env, "b2")];
    let got = emitted(&f, || {
        f.client.batch_distribute(&ids);
    });
    expect(
        &f,
        "batch_distribute",
        got,
        &[
            "payment_sent",
            "payment_sent",
            "distribution_complete",
            "payment_sent",
            "payment_sent",
            "distribution_complete",
        ],
    );
}

#[test]
fn no_op_and_failed_mutations_emit_nothing() {
    let f = fx();
    f.client.set_admin(&f.admin);
    f.client.create_project(
        &f.owner,
        &f.project,
        &String::from_str(&f.env, "Quiet"),
        &String::from_str(&f.env, "music"),
        &f.token,
        &collabs(&f, 6000),
    );

    // Same-admin handover is a no-op.
    let got = emitted(&f, || f.client.set_admin(&f.admin));
    expect(&f, "set_admin (same)", got, &[]);

    // A failed call publishes nothing (its events are rolled back with it).
    let got = emitted(&f, || {
        let _ = f.client.try_distribute(&f.project);
    });
    expect(&f, "distribute (no balance)", got, &[]);
    let got = emitted(&f, || {
        let _ = f.client.try_lock_project(&f.project, &f.admin);
    });
    expect(&f, "lock_project (unauthorized)", got, &[]);
}

#[test]
fn read_only_calls_emit_nothing() {
    let f = fx();
    f.client.set_admin(&f.admin);
    f.client.create_project(
        &f.owner,
        &f.project,
        &String::from_str(&f.env, "Reads"),
        &String::from_str(&f.env, "music"),
        &f.token,
        &collabs(&f, 6000),
    );
    token::StellarAssetClient::new(&f.env, &f.token).mint(&f.owner, &100);
    f.client.deposit(&f.project, &f.owner, &100);

    let got = emitted(&f, || {
        f.client.get_project(&f.project);
        f.client.project_exists(&f.project);
        f.client.get_claimed(&f.project, &f.alice);
        f.client.get_claimable(&f.project, &f.alice);
        f.client.get_project_count();
        f.client.list_projects(&0, &10);
        f.client.list_project_summaries(&0, &10);
        f.client.get_project_ids(&0, &10);
        f.client.get_balance(&f.project);
        f.client.get_unallocated_balance(&f.token);
        f.client.is_token_allowed(&f.token);
        f.client.is_distributions_paused();
        f.client.get_allowed_token_count();
        f.client.get_allowed_tokens(&0, &10);
        f.client.get_admin();
        f.client.get_max_collaborators();
    });
    expect(&f, "read-only views", got, &[]);
}

#[test]
fn unallocated_view_only_emits_the_discrepancy_diagnostic() {
    // The single documented exception: `get_unallocated_balance` publishes a
    // diagnostic `accounting_discrepancy` when the accounted total exceeds the
    // contract's token balance. It changes no state.
    let f = fx();
    f.client.create_project(
        &f.owner,
        &f.project,
        &String::from_str(&f.env, "Diag"),
        &String::from_str(&f.env, "music"),
        &f.token,
        &collabs(&f, 6000),
    );
    f.env.as_contract(&f.id, || {
        f.env
            .storage()
            .persistent()
            .set(&DataKey::AccountedTokenBalance(f.token.clone()), &10i128);
    });
    let got = emitted(&f, || {
        f.client.get_unallocated_balance(&f.token);
    });
    expect(
        &f,
        "get_unallocated_balance (discrepancy)",
        got,
        &["accounting_discrepancy"],
    );
}
