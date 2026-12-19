# Contract admin handover and recovery

Covers `SplitNairaContract::set_admin` (#1765). For the operator procedure,
see [admin_key_rotation_runbook.md](./admin_key_rotation_runbook.md).

## Behaviour

| Situation | Result |
|---|---|
| No admin set yet | `admin` must authorize. It becomes admin, and `admin_changed` is emitted with `previous_admin = None`. |
| Admin set, new address | The **current** admin must authorize. The change takes effect immediately, and `admin_changed` is emitted. |
| Admin set, same address | The current admin must authorize. This is a no-op: nothing is written and no event is emitted. |
| Contract's own address | Rejected with `InvalidAdmin` (23), because the contract can never authorize admin calls. |
| Caller is not the current admin | Fails at the host authorization layer. Naming yourself as the new admin does not help: the stored admin's signature is required. |

The new admin can run every admin operation straight away:

- `allow_token` and `disallow_token`
- `pause_distributions` and `unpause_distributions`
- `set_max_collaborators`
- `withdraw_unallocated`
- `migrate_flat_to_buckets`
- `set_admin`

The previous admin loses all of them in the same transaction. Each call then
returns `Unauthorized` (3).

**Project ownership is independent of the contract admin.** A handover never
changes any project's `owner`. Owner-gated operations stay with each project's
owner, and the admin gains no owner powers. These operations are:

- `update_collaborators`
- `lock_project`
- `update_project_metadata`
- `transfer_project_ownership`

`contracts/admin_handover_tests.rs` pins every rule above.

## Recovery model

The contract has **no recovery path for a lost admin key.** No function can
replace the admin without the current admin's signature, and there is no
backdoor or timelocked override. If the admin key is lost:

- token allowlist changes, the distribution pause switch, the collaborator
  cap and stray-fund recovery are frozen in their current state;
- deposits, distributions, claims and every owner-gated project operation keep
  working, because they don't need the admin.

Because of this, the admin **must** be a Stellar account controlled by several
signers, not a single key:

- **Production:** a multisig account. For example, 3-of-5 signers held by
  separate people or HSMs, with a medium threshold at or below the weight of
  any quorum. Losing one signer key is then an account-level fix done with the
  remaining signers (`set_options`). The contract is not involved.
- **Testnet and staging:** a single key is acceptable.
- **Before a handover:** submit a no-op read with the new admin's key (or
  account) and confirm that it can sign. Then run `set_admin`, and finish by
  checking `get_admin` and the `admin_changed` event.
