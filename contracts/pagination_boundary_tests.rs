#![cfg(test)]

//! Pagination invariants across project-index bucket boundaries (#1762).
//!
//! Contract (docs/contract-project-pagination.md): the canonical order is the
//! bucketed IDs in slot order followed by legacy flat-index IDs that are not
//! yet bucketed; `get_project_ids(start, limit)` returns the slice
//! `[start, start + min(limit, 200))` of it, and consecutive pages
//! concatenate to every ID exactly once.

extern crate std;

use crate::{Collaborator, DataKey, SplitNairaContract, SplitNairaContractClient};
use soroban_sdk::{testutils::Address as _, vec, Address, Env, String, Symbol, Vec};
use std::vec::Vec as StdVec;

const BUCKET: u32 = 100;
const MAX_PAGE: u32 = 200;

struct Fx<'a> {
    env: Env,
    client: SplitNairaContractClient<'a>,
    id: Address,
}

fn fx<'a>() -> Fx<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.budget().reset_unlimited();
    let id = env.register_contract(None, SplitNairaContract);
    let client = SplitNairaContractClient::new(&env, &id);
    Fx { env, client, id }
}

fn sym(env: &Env, n: u32) -> Symbol {
    Symbol::new(env, &std::format!("p{n}"))
}

/// Write `n` IDs into the bucketed index (`PROJECT_ID_BUCKET_SIZE` per bucket).
fn seed_buckets(f: &Fx, ids: &[u32]) {
    f.env.as_contract(&f.id, || {
        let st = f.env.storage().persistent();
        let mut bucket_count = 0u32;
        for (b, chunk) in ids.chunks(BUCKET as usize).enumerate() {
            let mut v: Vec<Symbol> = Vec::new(&f.env);
            for n in chunk {
                v.push_back(sym(&f.env, *n));
            }
            st.set(&DataKey::ProjectIdsBucket(b as u32), &v);
            bucket_count = b as u32 + 1;
        }
        if bucket_count > 0 {
            st.set(&DataKey::ProjectIdsBucketCount, &bucket_count);
        }
    });
}

fn seed_flat(f: &Fx, ids: &[u32]) {
    f.env.as_contract(&f.id, || {
        let mut v: Vec<Symbol> = Vec::new(&f.env);
        for n in ids {
            v.push_back(sym(&f.env, *n));
        }
        f.env.storage().persistent().set(&DataKey::ProjectIds, &v);
    });
}

fn remove_bucket(f: &Fx, b: u32) {
    f.env.as_contract(&f.id, || {
        f.env
            .storage()
            .persistent()
            .remove(&DataKey::ProjectIdsBucket(b));
    });
}

fn page(f: &Fx, start: u32, limit: u32) -> StdVec<Symbol> {
    f.client.get_project_ids(&start, &limit).iter().collect()
}

fn expected_slice(canonical: &[Symbol], start: u32, limit: u32) -> StdVec<Symbol> {
    let len = canonical.len() as u64;
    let s = (start as u64).min(len);
    let e = (start as u64 + limit.min(MAX_PAGE) as u64).min(len);
    canonical[s as usize..e as usize].to_vec()
}

/// Page through `[0, total_positions)` with `limit` and concatenate.
fn concat_pages(f: &Fx, limit: u32, total_positions: u32) -> StdVec<Symbol> {
    let mut out = StdVec::new();
    let mut start = 0u32;
    let step = limit.min(MAX_PAGE);
    while start < total_positions {
        out.extend(page(f, start, limit));
        start = start.saturating_add(step);
    }
    out
}

fn assert_exactly_once(got: &[Symbol], canonical: &[Symbol]) {
    assert_eq!(got.len(), canonical.len(), "no omissions or duplicates");
    assert_eq!(
        got, canonical,
        "pages concatenate to canonical insertion order"
    );
}

const STARTS: &[u32] = &[
    0, 1, 98, 99, 100, 101, 149, 199, 200, 201, 249, 250, 251, 300, 1_000,
];
const LIMITS: &[u32] = &[0, 1, 2, 49, 99, 100, 101, 199, 200, 201, 1_000, u32::MAX];

#[test]
fn slices_match_canonical_order_around_bucket_edges() {
    let f = fx();
    let n: StdVec<u32> = (0..250).collect();
    seed_buckets(&f, &n);
    let canonical: StdVec<Symbol> = n.iter().map(|i| sym(&f.env, *i)).collect();

    for &start in STARTS {
        for &limit in LIMITS {
            assert_eq!(
                page(&f, start, limit),
                expected_slice(&canonical, start, limit),
                "start={start} limit={limit}"
            );
        }
    }
}

#[test]
fn consecutive_pages_cover_everything_exactly_once() {
    let f = fx();
    let n: StdVec<u32> = (0..250).collect();
    seed_buckets(&f, &n);
    let canonical: StdVec<Symbol> = n.iter().map(|i| sym(&f.env, *i)).collect();
    // Deterministic property cases: page sizes that do and don't divide the
    // bucket size, so page boundaries land on every bucket offset class.
    for limit in [1, 3, 7, 33, 99, 100, 101, 150, 200, 500] {
        assert_exactly_once(&concat_pages(&f, limit, 250), &canonical);
    }
}

#[test]
fn exactly_full_buckets_and_page_at_final_slot() {
    let f = fx();
    let n: StdVec<u32> = (0..200).collect();
    seed_buckets(&f, &n);
    // Final slot of bucket 0 and first slot of bucket 1 in one page.
    assert_eq!(
        page(&f, 99, 2),
        std::vec![sym(&f.env, 99), sym(&f.env, 100)]
    );
    // Final slot of the last (full) bucket, then nothing.
    assert_eq!(page(&f, 199, 5), std::vec![sym(&f.env, 199)]);
    assert!(page(&f, 200, 5).is_empty());
}

#[test]
fn empty_index_zero_limit_and_overflow_boundaries() {
    let f = fx();
    assert!(page(&f, 0, 10).is_empty(), "empty contract");
    seed_buckets(&f, &(0..120).collect::<StdVec<u32>>());
    assert!(page(&f, 0, 0).is_empty(), "zero limit");
    assert!(page(&f, 120, 10).is_empty(), "start == count");
    assert!(page(&f, 5_000, 10).is_empty(), "start beyond count");
    assert!(
        page(&f, u32::MAX, u32::MAX).is_empty(),
        "u32::MAX start/limit"
    );
    assert!(page(&f, u32::MAX - 1, 10).is_empty());
    assert_eq!(
        page(&f, 0, u32::MAX).len(),
        120,
        "huge limit is clamped, not overflowed"
    );
}

#[test]
fn empty_and_missing_bucket_records_never_duplicate_or_skip_ids() {
    let f = fx();
    let n: StdVec<u32> = (0..300).collect();
    seed_buckets(&f, &n);
    // Bucket 1 (slots 100..200) record is missing.
    remove_bucket(&f, 1);
    let canonical: StdVec<Symbol> = n
        .iter()
        .filter(|i| !(100..200).contains(*i))
        .map(|i| sym(&f.env, *i))
        .collect();
    for limit in [1, 50, 99, 100, 101, 200] {
        assert_exactly_once(&concat_pages(&f, limit, 300), &canonical);
    }
    // A page entirely inside the missing bucket is empty, not an error.
    assert!(page(&f, 120, 30).is_empty());
    // A page straddling it returns what exists on both sides.
    assert_eq!(
        page(&f, 99, 103),
        std::vec![sym(&f.env, 99), sym(&f.env, 200), sym(&f.env, 201)]
    );

    // An explicitly empty bucket behaves the same as a missing one.
    f.env.as_contract(&f.id, || {
        f.env
            .storage()
            .persistent()
            .set(&DataKey::ProjectIdsBucket(1), &Vec::<Symbol>::new(&f.env));
    });
    assert_exactly_once(&concat_pages(&f, 64, 300), &canonical);
}

#[test]
fn legacy_flat_only_index_is_paginated() {
    let f = fx();
    let n: StdVec<u32> = (0..150).collect();
    seed_flat(&f, &n);
    let canonical: StdVec<Symbol> = n.iter().map(|i| sym(&f.env, *i)).collect();
    // Previously the flat fallback ignored start/limit and returned everything.
    assert_eq!(page(&f, 10, 5), expected_slice(&canonical, 10, 5));
    for &start in STARTS {
        for &limit in LIMITS {
            assert_eq!(
                page(&f, start, limit),
                expected_slice(&canonical, start, limit),
                "start={start} limit={limit}"
            );
        }
    }
    assert_exactly_once(&concat_pages(&f, 40, 150), &canonical);
}

#[test]
fn mixed_flat_plus_bucketed_state_lists_legacy_ids_after_buckets() {
    let f = fx();
    // 130 IDs already bucketed; the legacy flat index still holds some of
    // them plus 40 that were never migrated.
    let bucketed: StdVec<u32> = (0..130).collect();
    seed_buckets(&f, &bucketed);
    let mut flat: StdVec<u32> = (120..130).collect();
    flat.extend(500..540);
    seed_flat(&f, &flat);

    let mut canonical: StdVec<Symbol> = bucketed.iter().map(|i| sym(&f.env, *i)).collect();
    canonical.extend((500..540).map(|i| sym(&f.env, i)));

    for &start in STARTS {
        for &limit in LIMITS {
            assert_eq!(
                page(&f, start, limit),
                expected_slice(&canonical, start, limit),
                "start={start} limit={limit}"
            );
        }
    }
    for limit in [1, 7, 29, 100, 200] {
        assert_exactly_once(&concat_pages(&f, limit, 170), &canonical);
    }
    // A page straddling the bucket → legacy transition.
    assert_eq!(
        page(&f, 128, 4),
        std::vec![
            sym(&f.env, 128),
            sym(&f.env, 129),
            sym(&f.env, 500),
            sym(&f.env, 501)
        ]
    );
}

#[test]
fn migration_preserves_the_paginated_order() {
    let f = fx();
    seed_buckets(&f, &(0..130).collect::<StdVec<u32>>());
    let mut flat: StdVec<u32> = (120..130).collect();
    flat.extend(500..540);
    seed_flat(&f, &flat);
    let before = concat_pages(&f, 37, 170);

    let admin = Address::generate(&f.env);
    f.client.set_admin(&admin);
    f.client.migrate_flat_to_buckets(&admin);

    assert_eq!(
        concat_pages(&f, 37, 170),
        before,
        "same IDs in the same order"
    );
}

#[test]
fn list_projects_stays_aligned_with_ids_across_a_real_bucket_boundary() {
    let f = fx();
    let token = f
        .env
        .register_stellar_asset_contract(Address::generate(&f.env));
    let owner = Address::generate(&f.env);
    let collabs: Vec<Collaborator> = vec![
        &f.env,
        Collaborator {
            address: Address::generate(&f.env),
            alias: String::from_str(&f.env, "A"),
            basis_points: 5000,
        },
        Collaborator {
            address: Address::generate(&f.env),
            alias: String::from_str(&f.env, "B"),
            basis_points: 5000,
        },
    ];
    for i in 0..103u32 {
        f.client.create_project(
            &owner,
            &sym(&f.env, i),
            &String::from_str(&f.env, "T"),
            &String::from_str(&f.env, "music"),
            &token,
            &collabs,
        );
    }
    assert_eq!(f.client.get_project_count(), 103);
    for (start, limit) in [(97u32, 6u32), (99, 2), (100, 3), (0, 200)] {
        let ids = page(&f, start, limit);
        let listed: StdVec<Symbol> = f
            .client
            .list_projects(&start, &limit)
            .iter()
            .map(|p| p.project_id)
            .collect();
        let summaries: StdVec<Symbol> = f
            .client
            .list_project_summaries(&start, &limit)
            .iter()
            .map(|p| p.project_id)
            .collect();
        assert_eq!(listed, ids, "start={start} limit={limit}");
        assert_eq!(summaries, ids, "start={start} limit={limit}");
    }
    let all: StdVec<Symbol> = (0..103).map(|i| sym(&f.env, i)).collect();
    assert_exactly_once(&concat_pages(&f, 10, 103), &all);
}
