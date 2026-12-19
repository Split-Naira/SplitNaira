#![cfg(test)]

//! Contract-admin handover lifecycle (#1765).
//!
//! Defined behaviour of `set_admin`:
//! - first call: the proposed admin authorizes and becomes admin;
//! - later calls: the *current* admin authorizes; the new admin takes effect
//!   immediately and the previous admin loses every admin power;
//! - setting the address that already holds the role is an authorized no-op
//!   (no write, no `admin_changed` event);
//! - the contract's own address is rejected with `InvalidAdmin`;
//! - project ownership is never changed by an admin handover.
//!
//! Recovery model: see docs/contract-admin-handover.md.

extern crate std;

use crate::{errors::SplitError, Collaborator, SplitNairaContract, SplitNairaContractClient};
use soroban_sdk::{
    testutils::{Address as _, AuthorizedFunction, Events},
    token, vec, Address, Env, FromVal, String, Symbol, Val, Vec,
};

struct Fx<'a> {
    env: Env,
    client: SplitNairaContractClient<'a>,
    contract_id: Address,
    token: Address,
    owner: Address,
    project: Symbol,
}

fn fx<'a>() -> Fx<'a> {
    let env = Env::default();
    env.mock_all_auths();
    let token = env.register_stellar_asset_contract(Address::generate(&env));
    let contract_id = env.register_contract(None, SplitNairaContract);
    let client = SplitNairaContractClient::new(&env, &contract_id);
    let owner = Address::generate(&env);
    let project = Symbol::new(&env, "handover");
    let collabs: Vec<Collaborator> = vec![
        &env,
        Collaborator {
            address: Address::generate(&env),
            alias: String::from_str(&env, "A"),
            basis_points: 5000,
        },
        Collaborator {
            address: Address::generate(&env),
            alias: String::from_str(&env, "B"),
            basis_points: 5000,
        },
    ];
    client.create_project(
        &owner,
        &project,
        &String::from_str(&env, "Handover"),
        &String::from_str(&env, "music"),
        &token,
        &collabs,
    );
    Fx {
        env,
        client,
        contract_id,
        token,
        owner,
        project,
    }
}

/// All `admin_changed` events published so far (SDK 20 accumulates events
/// across invocations, so callers compare counts before and after a call).
fn admin_changed_events(f: &Fx) -> std::vec::Vec<(Address, Option<Address>)> {
    let mut out = std::vec::Vec::new();
    for e in f.env.events().all().iter() {
        if e.0 != f.contract_id {
            continue;
        }
        let topic0: Val = e.1.get(0).unwrap();
        if Symbol::from_val(&f.env, &topic0) == Symbol::new(&f.env, "admin_changed") {
            let new_admin = Address::from_val(&f.env, &e.1.get(1).unwrap());
            let previous = Option::<Address>::from_val(&f.env, &e.2);
            out.push((new_admin, previous));
        }
    }
    out
}

/// Every documented admin operation, run as `admin`; returns each result.
fn run_admin_ops(f: &Fx, admin: &Address) -> std::vec::Vec<Result<(), SplitError>> {
    let stray_to = Address::generate(&f.env);
    token::StellarAssetClient::new(&f.env, &f.token).mint(&f.contract_id, &10);
    let flat = |r: Result<
        Result<(), soroban_sdk::ConversionError>,
        Result<SplitError, soroban_sdk::InvokeError>,
    >| match r {
        Ok(_) => Ok(()),
        Err(Ok(e)) => Err(e),
        Err(Err(_)) => panic!("unexpected host error"),
    };
    std::vec![
        flat(f.client.try_allow_token(admin, &f.token)),
        flat(f.client.try_pause_distributions(admin)),
        flat(f.client.try_unpause_distributions(admin)),
        flat(f.client.try_set_max_collaborators(admin, &20)),
        flat(
            f.client
                .try_withdraw_unallocated(admin, &f.token, &stray_to, &10)
        ),
        flat(f.client.try_migrate_flat_to_buckets(admin)),
        flat(f.client.try_disallow_token(admin, &f.token)),
    ]
}

#[test]
fn first_setup_emits_admin_changed_with_no_previous() {
    let f = fx();
    let admin = Address::generate(&f.env);
    f.client.set_admin(&admin);
    assert_eq!(f.client.get_admin(), Some(admin.clone()));
    assert_eq!(admin_changed_events(&f), std::vec![(admin, None)]);
}

#[test]
fn handover_revokes_former_admin_and_empowers_new_admin() {
    let f = fx();
    let old = Address::generate(&f.env);
    let new = Address::generate(&f.env);
    f.client.set_admin(&old);
    let before = admin_changed_events(&f).len();
    f.client.set_admin(&new);
    assert_eq!(f.client.get_admin(), Some(new.clone()));
    let events = admin_changed_events(&f);
    assert_eq!(
        events.len(),
        before + 1,
        "exactly one admin_changed per handover"
    );
    assert_eq!(
        events.last().cloned(),
        Some((new.clone(), Some(old.clone())))
    );

    for result in run_admin_ops(&f, &old) {
        assert_eq!(
            result,
            Err(SplitError::Unauthorized),
            "former admin keeps no power"
        );
    }
    for result in run_admin_ops(&f, &new) {
        assert_eq!(result, Ok(()), "new admin can run every admin operation");
    }
    // The next handover is authorized by `new`, never by the former admin.
    // (An unsatisfied `require_auth` is a non-unwinding host trap in this
    // no_std test build, so the authorization requirement is asserted from
    // the recorded auths instead of catching a failure; see
    // authorization_tests::test_set_admin_rejects_unauthorized_rotation.)
    let next = Address::generate(&f.env);
    f.client.set_admin(&next);
    assert_eq!(set_admin_signers(&f), std::vec![new.clone()]);
    assert_eq!(f.client.get_admin(), Some(next));
}

/// Addresses whose authorization the most recent `set_admin` call demanded.
fn set_admin_signers(f: &Fx) -> std::vec::Vec<Address> {
    f.env
        .auths()
        .iter()
        .filter(|(_, inv)| {
            matches!(
                &inv.function,
                AuthorizedFunction::Contract((_, name, _)) if *name == Symbol::new(&f.env, "set_admin")
            )
        })
        .map(|(addr, _)| addr.clone())
        .collect()
}

#[test]
fn repeated_handover_chain() {
    let f = fx();
    let a = Address::generate(&f.env);
    let b = Address::generate(&f.env);
    let c = Address::generate(&f.env);
    f.client.set_admin(&a);
    f.client.set_admin(&b);
    f.client.set_admin(&c);
    for stale in [&a, &b] {
        assert_eq!(
            f.client.try_pause_distributions(stale),
            Err(Ok(SplitError::Unauthorized))
        );
    }
    f.client.pause_distributions(&c);
    // Handing the role back to an earlier admin works and is again exclusive.
    f.client.set_admin(&a);
    f.client.unpause_distributions(&a);
    assert_eq!(
        f.client.try_pause_distributions(&c),
        Err(Ok(SplitError::Unauthorized))
    );
}

#[test]
fn setting_same_admin_is_a_silent_no_op() {
    let f = fx();
    let admin = Address::generate(&f.env);
    f.client.set_admin(&admin);
    let before = admin_changed_events(&f).len();
    f.client.set_admin(&admin);
    assert_eq!(f.client.get_admin(), Some(admin.clone()));
    assert_eq!(
        admin_changed_events(&f).len(),
        before,
        "no event for a no-op"
    );
    f.client.pause_distributions(&admin);
}

#[test]
fn contract_address_is_rejected_as_admin() {
    let f = fx();
    let admin = Address::generate(&f.env);
    assert_eq!(
        f.client.try_set_admin(&f.contract_id),
        Err(Ok(SplitError::InvalidAdmin))
    );
    assert_eq!(f.client.get_admin(), None);

    f.client.set_admin(&admin);
    assert_eq!(
        f.client.try_set_admin(&f.contract_id),
        Err(Ok(SplitError::InvalidAdmin))
    );
    assert_eq!(f.client.get_admin(), Some(admin));
}

#[test]
fn non_admin_cannot_take_over() {
    let f = fx();
    let admin = Address::generate(&f.env);
    f.client.set_admin(&admin);

    // Naming an attacker as the new admin demands the *stored* admin's
    // authorization, not the attacker's; without it the call cannot succeed.
    let attacker = Address::generate(&f.env);
    f.client.set_admin(&attacker);
    assert_eq!(set_admin_signers(&f), std::vec![admin]);
}

#[test]
fn project_ownership_is_unaffected_by_admin_handover() {
    let f = fx();
    let admin = Address::generate(&f.env);
    let next = Address::generate(&f.env);
    f.client.set_admin(&admin);
    f.client.set_admin(&next);

    assert_eq!(f.client.get_project(&f.project).unwrap().owner, f.owner);
    // The admin does not gain owner powers...
    assert_eq!(
        f.client.try_lock_project(&f.project, &next),
        Err(Ok(SplitError::Unauthorized))
    );
    // ...and the owner keeps them.
    f.client.lock_project(&f.project, &f.owner);
    assert!(f.client.get_project(&f.project).unwrap().locked);
}
