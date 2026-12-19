#![no_std]

use soroban_sdk::{
    contract, contractimpl, contracttype, panic_with_error, token, Address, Env, Map, String,
    Symbol, Vec,
};

/// Number of project IDs stored per bucket to avoid loading the entire index
/// into memory during paginated reads.
const MAX_TITLE_LEN: u32 = 200;
const MAX_ALIAS_LEN: u32 = 100;
const PROJECT_ID_BUCKET_SIZE: u32 = 100;
/// Larger `limit` values are clamped to this for every project list call.
/// Matches the largest page the backend API accepts.
const MAX_PROJECT_PAGE_SIZE: u32 = 200;

mod errors;
mod events;
use events::{
    AccountingDiscrepancy, AdminChanged, CollaboratorClaimed, CollaboratorsUpdated,
    DepositReceived, DistributionComplete, DistributionsPaused, DistributionsUnpaused,
    MaxCollaboratorsUpdated, MetadataUpdated, OwnershipTransferred, PaymentSent, ProjectCreated,
    ProjectLocked, Publishable, SplitsUpdatedWithPendingBalance, TokenAllowed, TokenDisallowed,
    UnallocatedWithdrawn,
};
#[cfg(test)]
mod accounted_balance_overflow_tests;
#[cfg(test)]
mod address_validation_tests;
#[cfg(test)]
mod admin_handover_tests;
#[cfg(test)]
mod admin_token_authorization_tests;
#[cfg(test)]
mod authorization_coverage_tests;
#[cfg(test)]
mod authorization_tests;
#[cfg(test)]
mod bps_conservation_property_tests;
#[cfg(test)]
mod budget_regression_tests;
#[cfg(test)]
mod cost_benchmark_tests;
#[cfg(test)]
mod deposit_boundary_tests;
#[cfg(test)]
mod deposit_property_tests;
#[cfg(test)]
mod distribution_rollback_tests;
#[cfg(test)]
mod duplicate_claim_tests;
#[cfg(test)]
mod duplicate_collaborator_tests;
#[cfg(test)]
mod event_completeness_tests;
#[cfg(test)]
mod failure_invariant_tests;
#[cfg(test)]
mod hardening_tests;
#[cfg(test)]
mod lifecycle_integration_tests;
#[cfg(test)]
mod metadata_alias_boundary_tests;
#[cfg(test)]
mod ownership_transfer_edge_tests;
#[cfg(test)]
mod pagination_boundary_tests;
mod pause_claim_tests;
#[cfg(test)]
mod pause_state_transition_tests;
#[cfg(test)]
mod prior_state_fixture_tests;
#[cfg(test)]
mod reliability_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod ttl_renewal_tests;

use errors::SplitError;

/// Keep active projects alive by extending persistent TTL whenever they are
/// created, mutated, distributed, or read.
/// Active projects survive at least 5 days without a read; any read operation resets this clock.
///
/// TODO: If the contract's administrative initialization pattern is extended in the future,
/// these hard-coded constants should be considered for migration into configurable instance-storage values.
const PROJECT_TTL_THRESHOLD_LEDGERS: u32 = 50_000;

/// Keep active projects alive by extending persistent TTL whenever they are
/// created, mutated, distributed, or read.
/// Active projects survive at least 5 days without a read; any read operation resets this clock.
///
/// 100_000 ledgers â‰ˆ 5.8 days at 5s/ledger close time.
///
/// TODO: If the contract's administrative initialization pattern is extended in the future,
/// these hard-coded constants should be considered for migration into configurable instance-storage values.
const PROJECT_TTL_BUMP_LEDGERS: u32 = 100_000;

/// Default maximum number of collaborators allowed in a single project.
///
/// This is the value used when no admin override has been configured via
/// [`SplitNairaContract::set_max_collaborators`]. Keeping it as the default
/// preserves the historical contract behaviour for existing deployments.
const DEFAULT_MAX_COLLABORATORS: u32 = 50;

/// Minimum value an admin may configure for the collaborator cap.
///
/// A project always requires at least two collaborators (see
/// [`SplitError::TooFewCollaborators`]), so the cap can never be set below this.
const MIN_MAX_COLLABORATORS: u32 = 2;

/// Hard upper bound on the admin-configurable collaborator cap.
///
/// `distribute` iterates over every collaborator within a single transaction,
/// so the cap is bounded to keep each distribution within Soroban's per-call
/// resource limits. This ceiling protects the contract from being configured
/// into a state where distributions can no longer fit in a ledger.
const MAX_MAX_COLLABORATORS: u32 = 200;

// ============================================================
//  DATA TYPES
// ============================================================

/// Represents a single collaborator in a royalty split.
#[contracttype]
#[derive(Clone, Debug)]
pub struct Collaborator {
    /// Stellar wallet address of the collaborator
    pub address: Address,
    /// Human-readable alias (e.g. "Burna B.")
    pub alias: String,
    /// Percentage share in basis points (e.g. 5000 = 50.00%)
    /// Using basis points avoids floating point entirely.
    pub basis_points: u32,
}

/// Full metadata for a royalty split project.
#[contracttype]
#[derive(Clone, Debug)]
pub struct SplitProject {
    /// Unique project identifier
    pub project_id: Symbol,
    /// Human-readable project title
    pub title: String,
    /// Project type: "music", "film", "art", "podcast", "book", "other"
    pub project_type: String,
    /// Token contract address (XLM or USDC)
    pub token: Address,
    /// The project creator / admin address
    pub owner: Address,
    /// All collaborators and their splits
    pub collaborators: Vec<Collaborator>,
    /// Whether the split is locked (immutable after locking)
    pub locked: bool,
    /// Total funds distributed so far (in token stroops)
    pub total_distributed: i128,
    /// Number of successful distribution rounds completed
    pub distribution_round: u32,
}

// ============================================================
//  STORAGE KEYS
// ============================================================

#[contracttype]
pub enum DataKey {
    /// Stores SplitProject by project_id
    Project(Symbol),
    /// Tracks available project-specific funds that can be distributed
    ProjectBalance(Symbol),
    /// Tracks how much each address has claimed per project
    Claimed(Symbol, Address),
    /// Amount from the most recent claim for a collaborator on a project
    LastClaimAmount(Symbol, Address),
    /// Total project count (for enumeration)
    ProjectCount,
    /// Deprecated flat project ID index. Use `ProjectIdsBucket` instead.
    ProjectIds,
    /// Bucketed project ID index for memory-efficient pagination.
    /// Each bucket holds up to PROJECT_ID_BUCKET_SIZE IDs.
    ProjectIdsBucket(u32),
    /// Total number of buckets in the ProjectIdsBucket index.
    ProjectIdsBucketCount,
    /// Contract admin for global allowlist management
    Admin,
    /// Number of allowlisted token contract addresses
    AllowedTokenCount,
    /// Ordered list of allowlisted token contract addresses
    AllowedTokenList,
    /// Allowlisted token contract address marker
    AllowedToken(Address),
    /// Cached total of all project balances for a given token
    AccountedTokenBalance(Address),
    /// Global flag to pause all distributions (emergency stop)
    DistributionsPaused,
    /// Admin-configurable per-project collaborator cap.
    /// When unset, the contract falls back to `DEFAULT_MAX_COLLABORATORS`.
    MaxCollaborators,
    /// Monotonic per-project "claim epoch" counter. Bumped whenever new funds
    /// become claimable (a `deposit`) or the pending balance is settled by a
    /// push `distribute`. Used to enforce one claim per collaborator per epoch.
    ClaimEpoch(Symbol),
    /// The `ClaimEpoch` value a collaborator last successfully claimed at.
    /// Presence indicates the collaborator has claimed within the current epoch.
    LastClaimEpoch(Symbol, Address),
}

/// Returned by `get_claimable`: how much a collaborator has received and the
/// project's push-distribution round counter.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct ClaimableInfo {
    /// Total amount claimed (paid out) to this collaborator across all rounds
    pub claimed: i128,
    /// Push-based `distribute` rounds only (not `claim`).
    pub distribution_round: u32,
    /// Most recent `claim` payout amount for this collaborator.
    pub last_claim_amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct ProjectSummary {
    /// Unique project identifier
    pub project_id: Symbol,

    /// Human-readable title
    pub title: String,

    /// Project owner
    pub owner: Address,

    /// Whether collaborator configuration is immutable
    pub locked: bool,

    /// Number of completed distributions
    pub distribution_round: u32,
}

// ============================================================
//  CONTRACT
// ============================================================

#[contract]
pub struct SplitNairaContract;

#[contractimpl]
impl SplitNairaContract {
    // ----------------------------------------------------------
    // ADMIN + TOKEN ALLOWLIST
    // ----------------------------------------------------------

    /// Sets or rotates the contract admin.
    ///
    /// If admin is not set yet, `admin` must authorize this call.
    /// If admin is already set, the current admin must authorize this call.
    ///
    /// Handover semantics (#1765):
    /// - the new admin takes effect immediately; the previous admin loses
    ///   every admin power in the same transaction;
    /// - setting the address that already holds the role is an authorized
    ///   no-op: nothing is written and no event is emitted;
    /// - the contract's own address is rejected with `InvalidAdmin`, since it
    ///   can never authorize admin calls and would brick administration;
    /// - project ownership is never affected by an admin change.
    ///
    /// Every effective change emits `admin_changed` (topics
    /// `["admin_changed", new_admin]`, data `previous_admin`). See
    /// `docs/contract-admin-handover.md` for the recovery model.
    pub fn set_admin(env: Env, admin: Address) -> Result<(), SplitError> {
        let previous = env
            .storage()
            .persistent()
            .get::<DataKey, Address>(&DataKey::Admin);

        if let Some(current_admin) = previous.clone() {
            current_admin.require_auth();
        } else {
            admin.require_auth();
        }

        if admin == env.current_contract_address() {
            return Err(SplitError::InvalidAdmin);
        }
        if previous.as_ref() == Some(&admin) {
            return Ok(());
        }

        env.storage().persistent().set(&DataKey::Admin, &admin);
        AdminChanged {
            previous_admin: previous,
            new_admin: admin,
        }
        .publish(&env);
        Ok(())
    }

    /// Pauses all distributions (emergency stop). Only contract admin can call.
    pub fn pause_distributions(env: Env, admin: Address) -> Result<(), SplitError> {
        Self::require_contract_admin(&env, &admin)?;

        env.storage()
            .persistent()
            .set(&DataKey::DistributionsPaused, &true);

        DistributionsPaused {
            admin: admin.clone(),
        }
        .publish(&env);
        Ok(())
    }

    /// Unpauses distributions. Only contract admin can call.
    pub fn unpause_distributions(env: Env, admin: Address) -> Result<(), SplitError> {
        Self::require_contract_admin(&env, &admin)?;

        env.storage()
            .persistent()
            .set(&DataKey::DistributionsPaused, &false);

        DistributionsUnpaused {
            admin: admin.clone(),
        }
        .publish(&env);
        Ok(())
    }

    /// Returns the per-project collaborator cap currently in effect.
    ///
    /// This is the admin-configured value if one has been set via
    /// [`Self::set_max_collaborators`], otherwise [`DEFAULT_MAX_COLLABORATORS`].
    /// Existing deployments that never call the setter keep the default, so this
    /// is fully backward compatible.
    pub fn get_max_collaborators(env: Env) -> u32 {
        Self::effective_max_collaborators(&env)
    }

    /// Configures the per-project collaborator cap (Scale & Capacity tuning).
    ///
    /// Only the contract admin may call this. The value is bounded to
    /// `[MIN_MAX_COLLABORATORS, MAX_MAX_COLLABORATORS]` so distributions always
    /// remain executable within Soroban's per-call resource limits.
    ///
    /// # Rollback
    /// To revert to the original behaviour, set the value back to
    /// `DEFAULT_MAX_COLLABORATORS` (50). The override only affects validation of
    /// *new* `create_project` / `update_collaborators` calls; projects created
    /// while a higher cap was active are unaffected by a later reduction.
    ///
    /// # Errors
    /// * `SplitError::Unauthorized`           - caller is not the admin
    /// * `SplitError::AdminNotSet`            - admin has not been configured
    /// * `SplitError::InvalidMaxCollaborators`- value outside the allowed range
    pub fn set_max_collaborators(env: Env, admin: Address, value: u32) -> Result<(), SplitError> {
        Self::require_contract_admin(&env, &admin)?;

        if value < MIN_MAX_COLLABORATORS || value > MAX_MAX_COLLABORATORS {
            return Err(SplitError::InvalidMaxCollaborators);
        }

        env.storage()
            .instance()
            .set(&DataKey::MaxCollaborators, &value);

        MaxCollaboratorsUpdated {
            admin: admin.clone(),
            value,
        }
        .publish(&env);
        Ok(())
    }

    /// Resolves the effective collaborator cap: the admin override if present,
    /// otherwise the compiled-in default.
    fn effective_max_collaborators(env: &Env) -> u32 {
        env.storage()
            .instance()
            .get::<DataKey, u32>(&DataKey::MaxCollaborators)
            .unwrap_or(DEFAULT_MAX_COLLABORATORS)
    }

    /// Adds a token contract address to the allowlist.
    pub fn allow_token(env: Env, admin: Address, token: Address) -> Result<(), SplitError> {
        Self::require_contract_admin(&env, &admin)?;

        let key = DataKey::AllowedToken(token.clone());
        let is_already_allowed = env.storage().persistent().has(&key);
        if !is_already_allowed {
            env.storage().persistent().set(&key, &true);

            let mut allowed_tokens: Vec<Address> = env
                .storage()
                .persistent()
                .get::<DataKey, Vec<Address>>(&DataKey::AllowedTokenList)
                .unwrap_or(Vec::new(&env));
            allowed_tokens.push_back(token.clone());
            env.storage()
                .persistent()
                .set(&DataKey::AllowedTokenList, &allowed_tokens);

            let count: u32 = env
                .storage()
                .persistent()
                .get::<DataKey, u32>(&DataKey::AllowedTokenCount)
                .unwrap_or(0);
            env.storage()
                .persistent()
                .set(&DataKey::AllowedTokenCount, &count.saturating_add(1));
        }

        TokenAllowed {
            token: token.clone(),
            admin: admin.clone(),
        }
        .publish(&env);

        Ok(())
    }

    /// Removes a token contract address from the allowlist.
    pub fn disallow_token(env: Env, admin: Address, token: Address) -> Result<(), SplitError> {
        Self::require_contract_admin(&env, &admin)?;

        let key = DataKey::AllowedToken(token.clone());
        let was_allowed = env.storage().persistent().has(&key);
        if was_allowed {
            env.storage().persistent().remove(&key);

            let allowed_tokens: Vec<Address> = env
                .storage()
                .persistent()
                .get::<DataKey, Vec<Address>>(&DataKey::AllowedTokenList)
                .unwrap_or(Vec::new(&env));
            let mut filtered_tokens = Vec::new(&env);
            for allowed_token in allowed_tokens.iter() {
                if allowed_token != token {
                    filtered_tokens.push_back(allowed_token);
                }
            }
            env.storage()
                .persistent()
                .set(&DataKey::AllowedTokenList, &filtered_tokens);

            let count: u32 = env
                .storage()
                .persistent()
                .get::<DataKey, u32>(&DataKey::AllowedTokenCount)
                .unwrap_or(0);
            env.storage()
                .persistent()
                .set(&DataKey::AllowedTokenCount, &count.saturating_sub(1));
        }

        TokenDisallowed {
            token: token.clone(),
            admin: admin.clone(),
        }
        .publish(&env);

        Ok(())
    }

    // ----------------------------------------------------------
    // CREATE PROJECT
    // ----------------------------------------------------------

    /// Creates a new royalty split project on-chain.
    ///
    /// # Arguments
    /// * `env`           - Soroban environment
    /// * `owner`         - Project owner / admin address
    /// * `project_id`    - Unique Symbol identifier for the project
    /// * `title`         - Human-readable project title
    /// * `project_type`  - Category string ("music", "film", etc.)
    /// * `token`         - Address of the Stellar token contract (XLM / USDC)
    /// * `collaborators` - Vec of Collaborator structs with addresses + basis points
    ///
    /// # Errors
    /// * `SplitError::InvalidSplit`      - if basis points don't sum to 10000
    /// * `SplitError::TooFewCollaborators` - if fewer than 2 collaborators provided
    /// * `SplitError::ProjectExists`     - if project_id already exists
    /// * `SplitError::TokenNotAllowed`   - if allowlist is active and token is not allowed
    pub fn create_project(
        env: Env,
        owner: Address,
        project_id: Symbol,
        title: String,
        project_type: String,
        token: Address,
        collaborators: Vec<Collaborator>,
    ) -> Result<(), SplitError> {
        owner.require_auth();

        // Guard: project must not already exist
        if Self::has_project(&env, &project_id) {
            return Err(SplitError::ProjectExists);
        }

        Self::validate_token_allowlist(&env, &token)?;
        Self::validate_collaborators(&env, &collaborators)?;

        let project = SplitProject {
            project_id: project_id.clone(),
            title,
            project_type,
            token,
            owner: owner.clone(),
            collaborators,
            locked: false,
            total_distributed: 0,
            distribution_round: 0,
        };

        env.storage()
            .persistent()
            .set(&DataKey::Project(project_id.clone()), &project);
        env.storage()
            .persistent()
            .set(&DataKey::ProjectBalance(project_id.clone()), &0i128);
        Self::bump_project_ttl(&env, &project_id);

        // Increment global project count
        let count: u32 = env
            .storage()
            .persistent()
            .get::<DataKey, u32>(&DataKey::ProjectCount)
            .unwrap_or(0);
        let new_count = count + 1;
        env.storage()
            .persistent()
            .set(&DataKey::ProjectCount, &new_count);

        // A pre-bucket deployment may still hold the legacy flat index. Fold it
        // into buckets first so the new ID lands after the legacy IDs instead
        // of hiding them (and so the index position matches `ProjectCount`).
        if env.storage().persistent().has(&DataKey::ProjectIds) {
            Self::migrate_flat_project_index(&env);
        }

        // Append to bucketed index for memory-efficient pagination
        let bucket_count: u32 = env
            .storage()
            .persistent()
            .get::<DataKey, u32>(&DataKey::ProjectIdsBucketCount)
            .unwrap_or(0);
        let target_bucket = (new_count - 1) / PROJECT_ID_BUCKET_SIZE;
        if target_bucket >= bucket_count {
            let mut new_bucket = Vec::new(&env);
            new_bucket.push_back(project_id.clone());
            env.storage()
                .persistent()
                .set(&DataKey::ProjectIdsBucket(target_bucket), &new_bucket);
            env.storage()
                .persistent()
                .set(&DataKey::ProjectIdsBucketCount, &(bucket_count + 1));
        } else {
            let mut bucket: Vec<Symbol> = env
                .storage()
                .persistent()
                .get::<DataKey, Vec<Symbol>>(&DataKey::ProjectIdsBucket(target_bucket))
                .unwrap_or(Vec::new(&env));
            bucket.push_back(project_id.clone());
            env.storage()
                .persistent()
                .set(&DataKey::ProjectIdsBucket(target_bucket), &bucket);
        }

        // Emit creation event
        ProjectCreated {
            project_id: project_id.clone(),
            owner: owner.clone(),
        }
        .publish(&env);

        Ok(())
    }

    // ----------------------------------------------------------
    // UPDATE COLLABORATORS
    // ----------------------------------------------------------

    /// Updates collaborator addresses and basis point splits for an existing project.
    /// Only the project owner can update, and only while the project is unlocked.
    ///
    /// Note: Changing splits applies immediately and affects both future deposits
    /// and any undistributed pending balance. If updated while the project balance
    /// is > 0, a `SplitsUpdatedWithPendingBalance` warning event is emitted.
    pub fn update_collaborators(
        env: Env,
        project_id: Symbol,
        owner: Address,
        collaborators: Vec<Collaborator>,
    ) -> Result<(), SplitError> {
        let mut project = Self::get_project_or_err(&env, &project_id)?;

        if project.owner != owner {
            return Err(SplitError::Unauthorized);
        }
        owner.require_auth();

        if project.locked {
            return Err(SplitError::ProjectLocked);
        }

        Self::validate_collaborators(&env, &collaborators)?;

        let balance: i128 = env
            .storage()
            .persistent()
            .get::<DataKey, i128>(&DataKey::ProjectBalance(project_id.clone()))
            .unwrap_or(0);

        if balance > 0 {
            SplitsUpdatedWithPendingBalance {
                project_id: project_id.clone(),
                pending_balance: balance,
            }
            .publish(&env);
        }

        project.collaborators = collaborators;
        env.storage()
            .persistent()
            .set(&DataKey::Project(project_id.clone()), &project);
        Self::bump_project_ttl(&env, &project.project_id);

        CollaboratorsUpdated {
            project_id: project_id.clone(),
        }
        .publish(&env);

        Ok(())
    }

    // ----------------------------------------------------------
    // LOCK PROJECT
    // ----------------------------------------------------------

    /// Locks a project so splits can no longer be modified.
    /// Only the project owner can lock it.
    ///
    /// Once locked, the split percentages are permanently immutable.
    ///
    /// # Errors
    /// * `SplitError::NotFound`       - if project doesn't exist
    /// * `SplitError::Unauthorized`   - if caller is not the owner
    /// * `SplitError::AlreadyLocked`  - if project is already locked
    pub fn lock_project(env: Env, project_id: Symbol, owner: Address) -> Result<(), SplitError> {
        let mut project = Self::get_project_or_err(&env, &project_id)?;

        if project.owner != owner {
            return Err(SplitError::Unauthorized);
        }
        owner.require_auth();

        if project.locked {
            return Err(SplitError::AlreadyLocked);
        }

        project.locked = true;
        env.storage()
            .persistent()
            .set(&DataKey::Project(project_id.clone()), &project);
        Self::bump_project_ttl(&env, &project_id);

        ProjectLocked {
            project_id: project_id.clone(),
        }
        .publish(&env);

        Ok(())
    }

    // ----------------------------------------------------------
    // DEPOSIT
    // ----------------------------------------------------------

    /// Deposits project funds into this contract and credits the target project's
    /// internal distributable balance.
    pub fn deposit(
        env: Env,
        project_id: Symbol,
        from: Address,
        amount: i128,
    ) -> Result<(), SplitError> {
        if amount <= 0 {
            return Err(SplitError::InvalidAmount);
        }

        let project = Self::get_project_or_err(&env, &project_id)?;
        from.require_auth();

        // Note: The token_client is derived directly from `project.token`.
        // This makes it correct by construction. If the user approved a different token,
        // the `token_client.transfer` call will simply fail at the Soroban level.
        let prev_balance: i128 = env
            .storage()
            .persistent()
            .get::<DataKey, i128>(&DataKey::ProjectBalance(project_id.clone()))
            .unwrap_or(0);

        // Validate every total this deposit changes *before* any token moves or
        // storage write (#1764), so an overflow is reported as an explicit
        // `ArithmeticOverflow` and leaves balances and accounting untouched.
        let new_balance = prev_balance
            .checked_add(amount)
            .ok_or(SplitError::ArithmeticOverflow)?;
        let new_accounted = Self::get_accounted_balance(&env, &project.token)?
            .checked_add(amount)
            .ok_or(SplitError::ArithmeticOverflow)?;

        let token_client = token::Client::new(&env, &project.token);
        let contract_address = env.current_contract_address();
        token_client.transfer(&from, &contract_address, &amount);

        env.storage()
            .persistent()
            .set(&DataKey::ProjectBalance(project_id.clone()), &new_balance);
        Self::bump_project_ttl(&env, &project_id);
        Self::set_accounted_token_balance(&env, &project.token, new_accounted);
        // New funds open a fresh claim window for every collaborator.
        Self::bump_claim_epoch(&env, &project_id);

        DepositReceived {
            project_id: project_id.clone(),
            from: from.clone(),
            amount,
            project_balance: new_balance,
        }
        .publish(&env);

        Ok(())
    }

    // ----------------------------------------------------------
    // DISTRIBUTE
    // ----------------------------------------------------------

    /// Distributes the target project's internal balance to all
    /// collaborators according to their basis point shares.
    ///
    /// Compatibility-sensitive invariants:
    /// - `distribution_round` increments exactly once per successful call
    /// - `total_distributed` increases by the exact amount paid out
    /// - the final collaborator receives any integer-division remainder so
    ///   the full project balance is accounted for every round
    /// - Distribution is rejected if the project balance is smaller than the
    ///   number of collaborators. This is a minimum balance only: a low-bps
    ///   share can still round down to zero, in which case no transfer or
    ///   `payment_sent` event is emitted for that collaborator. See
    ///   docs/contract-distribution-remainder-accounting.md.
    ///
    /// Anyone can call distribute Ã¢â‚¬â€ the math is trustless.
    ///
    /// # Arguments
    /// * `env`        - Soroban environment
    /// * `project_id` - The project to distribute for
    ///
    /// # Errors
    /// * `SplitError::NotFound`   - if project doesn't exist
    /// * `SplitError::NoBalance`  - if contract has zero balance
    pub fn distribute(env: Env, project_id: Symbol) -> Result<(), SplitError> {
        // Check if distributions are paused before touching project state.
        let paused: bool = env
            .storage()
            .persistent()
            .get::<DataKey, bool>(&DataKey::DistributionsPaused)
            .unwrap_or(false);
        if paused {
            return Err(SplitError::DistributionsPaused);
        }

        let mut project = Self::get_project_or_err(&env, &project_id)?;

        let balance: i128 = env
            .storage()
            .persistent()
            .get::<DataKey, i128>(&DataKey::ProjectBalance(project_id.clone()))
            .unwrap_or(0);

        if balance <= 0 {
            return Err(SplitError::NoBalance);
        }

        // Reject tiny balances that would otherwise result in one collaborator
        // receiving the entire remainder while others receive zero.
        if balance < project.collaborators.len() as i128 {
            return Err(SplitError::NoBalance);
        }

        let token_client = token::Client::new(&env, &project.token);
        let contract_address = env.current_contract_address();

        // Plan the whole round before any transfer or write (#1764): every
        // share, per-collaborator claimed total and project/token total is
        // computed with checked arithmetic first, so an overflow returns
        // `ArithmeticOverflow` with nothing paid out or recorded.
        let last_index = project.collaborators.len() - 1;
        let mut payouts: Vec<(Address, i128, i128)> = Vec::new(&env);
        let mut total_sent: i128 = 0;
        for (i, collab) in project.collaborators.iter().enumerate() {
            // For the last collaborator, send the remainder so no dust is left.
            let amount = if i == last_index as usize {
                balance
                    .checked_sub(total_sent)
                    .ok_or(SplitError::ArithmeticOverflow)?
            } else {
                Self::bps_share(balance, collab.basis_points)
            };
            if amount <= 0 {
                continue;
            }
            let prev_claimed: i128 = env
                .storage()
                .persistent()
                .get::<DataKey, i128>(&DataKey::Claimed(
                    project_id.clone(),
                    collab.address.clone(),
                ))
                .unwrap_or(0);
            let new_claimed = prev_claimed
                .checked_add(amount)
                .ok_or(SplitError::ArithmeticOverflow)?;
            total_sent = total_sent
                .checked_add(amount)
                .ok_or(SplitError::ArithmeticOverflow)?;
            payouts.push_back((collab.address.clone(), amount, new_claimed));
        }

        let remaining_balance = balance
            .checked_sub(total_sent)
            .ok_or(SplitError::ArithmeticOverflow)?;
        let new_accounted = Self::checked_accounted_after(&env, &project.token, -total_sent)?;
        let new_total_distributed = project
            .total_distributed
            .checked_add(total_sent)
            .ok_or(SplitError::ArithmeticOverflow)?;
        let new_round = project
            .distribution_round
            .checked_add(1)
            .ok_or(SplitError::ArithmeticOverflow)?;

        for (recipient, amount, new_claimed) in payouts.iter() {
            token_client.transfer(&contract_address, &recipient, &amount);
            env.storage().persistent().set(
                &DataKey::Claimed(project_id.clone(), recipient.clone()),
                &new_claimed,
            );
            Self::bump_claimed_ttl(&env, &project_id, &recipient);

            PaymentSent {
                project_id: project_id.clone(),
                recipient,
                amount,
            }
            .publish(&env);
        }

        env.storage().persistent().set(
            &DataKey::ProjectBalance(project_id.clone()),
            &remaining_balance,
        );
        Self::set_accounted_token_balance(&env, &project.token, new_accounted);
        // Settling the pending balance opens a fresh claim window for the
        // next round of funds.
        Self::bump_claim_epoch(&env, &project_id);

        project.total_distributed = new_total_distributed;
        project.distribution_round = new_round;
        env.storage()
            .persistent()
            .set(&DataKey::Project(project_id.clone()), &project);
        Self::bump_project_ttl(&env, &project_id);

        DistributionComplete {
            project_id: project_id.clone(),
            round: project.distribution_round,
            total: total_sent,
        }
        .publish(&env);

        Ok(())
    }

    /// Distributes balances for multiple projects in a single transaction.
    ///
    /// Handles partial failures (such as empty balance or project not found)
    /// gracefully by skipping them and continuing to the next.
    ///
    /// # Arguments
    /// * `env`         - Soroban environment
    /// * `project_ids` - Vector of project IDs to distribute
    pub fn batch_distribute(
        env: Env,
        project_ids: Vec<Symbol>,
    ) -> Result<Vec<(Symbol, Option<SplitError>)>, SplitError> {
        let paused: bool = env
            .storage()
            .persistent()
            .get::<DataKey, bool>(&DataKey::DistributionsPaused)
            .unwrap_or(false);
        if paused {
            return Err(SplitError::DistributionsPaused);
        }

        let mut results = Vec::new(&env);
        for project_id in project_ids.iter() {
            if Self::is_distributions_paused(env.clone()) {
                panic_with_error!(&env, SplitError::DistributionsPaused);
            }

            match Self::distribute(env.clone(), project_id.clone()) {
                Ok(_) => results.push_back((project_id, None)),
                Err(SplitError::DistributionsPaused) => {
                    return Err(SplitError::DistributionsPaused)
                }
                Err(e) => results.push_back((project_id, Some(e))),
            }
        }

        Ok(results)
    }

    // ----------------------------------------------------------
    // SELF-SERVICE CLAIM (User Onboarding Ã¢â‚¬â€ Wave 5)
    // ----------------------------------------------------------

    /// Self-service pull payout for one collaborator. Does not increment
    /// `distribution_round` (push-only counter).
    pub fn claim(env: Env, project_id: Symbol, claimer: Address) -> Result<i128, SplitError> {
        claimer.require_auth();

        let paused: bool = env
            .storage()
            .persistent()
            .get::<DataKey, bool>(&DataKey::DistributionsPaused)
            .unwrap_or(false);
        if paused {
            return Err(SplitError::DistributionsPaused);
        }

        let project = Self::get_project_or_err(&env, &project_id)?;

        // Locate the claimer in the collaborator list
        let mut claimer_bps: Option<u32> = None;
        for collab in project.collaborators.iter() {
            if collab.address == claimer {
                claimer_bps = Some(collab.basis_points);
                break;
            }
        }
        let basis_points = claimer_bps.ok_or(SplitError::NotACollaborator)?;

        // Duplicate-claim guard: a collaborator may claim at most once per
        // claim epoch (see Issue #1254). A new epoch is opened by a deposit or
        // by a push `distribute`, so an entitlement is only ever claimable a
        // single time. Rejecting here keeps the failure deterministic and
        // leaves contract state untouched.
        let epoch = Self::current_claim_epoch(&env, &project_id);
        let last_claim_epoch_key = DataKey::LastClaimEpoch(project_id.clone(), claimer.clone());
        let last_claimed_epoch: Option<u32> = env
            .storage()
            .persistent()
            .get::<DataKey, u32>(&last_claim_epoch_key);
        if last_claimed_epoch == Some(epoch) {
            return Err(SplitError::AlreadyClaimed);
        }

        let balance: i128 = env
            .storage()
            .persistent()
            .get::<DataKey, i128>(&DataKey::ProjectBalance(project_id.clone()))
            .unwrap_or(0);

        if balance <= 0 {
            return Ok(0);
        }

        let amount = Self::bps_share(balance, basis_points);
        if amount <= 0 {
            return Ok(0);
        }

        // Validate every total this claim changes before any write or token
        // transfer (#1764).
        let new_balance = balance
            .checked_sub(amount)
            .ok_or(SplitError::ArithmeticOverflow)?;
        let new_accounted = Self::checked_accounted_after(&env, &project.token, -amount)?;
        let new_total_distributed = project
            .total_distributed
            .checked_add(amount)
            .ok_or(SplitError::ArithmeticOverflow)?;
        let prev_claimed: i128 = env
            .storage()
            .persistent()
            .get::<DataKey, i128>(&DataKey::Claimed(project_id.clone(), claimer.clone()))
            .unwrap_or(0);
        let new_claimed = prev_claimed
            .checked_add(amount)
            .ok_or(SplitError::ArithmeticOverflow)?;

        // Reduce project balance
        env.storage()
            .persistent()
            .set(&DataKey::ProjectBalance(project_id.clone()), &new_balance);
        Self::set_accounted_token_balance(&env, &project.token, new_accounted);

        // Record the payout in the project distribution totals.
        let mut updated_project = project.clone();
        updated_project.total_distributed = new_total_distributed;
        env.storage()
            .persistent()
            .set(&DataKey::Project(project_id.clone()), &updated_project);
        Self::bump_project_ttl(&env, &project_id);

        // Update per-address claimed ledger
        env.storage().persistent().set(
            &DataKey::Claimed(project_id.clone(), claimer.clone()),
            &new_claimed,
        );
        env.storage().persistent().set(
            &DataKey::LastClaimAmount(project_id.clone(), claimer.clone()),
            &amount,
        );
        Self::bump_claimed_ttl(&env, &project_id, &claimer);

        // Record that this collaborator has claimed within the current epoch so
        // an immediate re-claim of the same entitlement is rejected.
        env.storage().persistent().set(
            &DataKey::LastClaimEpoch(project_id.clone(), claimer.clone()),
            &epoch,
        );

        // Transfer tokens to claimer
        let token_client = token::Client::new(&env, &project.token);
        token_client.transfer(&env.current_contract_address(), &claimer, &amount);

        CollaboratorClaimed {
            project_id: project_id.clone(),
            claimer: claimer.clone(),
            amount,
            distribution_round: project.distribution_round,
        }
        .publish(&env);

        Ok(amount)
    }

    // ----------------------------------------------------------
    // READ-ONLY QUERIES
    // ----------------------------------------------------------

    /// Returns the full SplitProject struct for a given project ID.
    pub fn get_project(env: Env, project_id: Symbol) -> Option<SplitProject> {
        let project = env
            .storage()
            .persistent()
            .get(&DataKey::Project(project_id.clone()));
        if project.is_some() {
            Self::bump_project_ttl(&env, &project_id);
        }
        project
    }

    /// Returns true if the project key exists in persistent storage.
    pub fn project_exists(env: Env, project_id: Symbol) -> bool {
        Self::has_project(&env, &project_id)
    }

    /// Returns how much a specific address has been paid for a project.
    pub fn get_claimed(env: Env, project_id: Symbol, address: Address) -> i128 {
        if Self::has_project(&env, &project_id) {
            Self::bump_project_ttl(&env, &project_id);
            Self::bump_claimed_ttl(&env, &project_id, &address);
        }
        env.storage()
            .persistent()
            .get::<DataKey, i128>(&DataKey::Claimed(project_id, address))
            .unwrap_or(0)
    }

    /// Explicit, permissionless storage maintenance endpoint.
    ///
    /// Operators can call this for inactive-but-important projects to keep
    /// project state and collaborator claimed ledgers alive over long periods.
    pub fn refresh_project_storage(env: Env, project_id: Symbol) -> Result<(), SplitError> {
        Self::get_project_or_err(&env, &project_id)?;
        Ok(())
    }

    /// Returns the total number of projects created on this contract.
    pub fn get_project_count(env: Env) -> u32 {
        env.storage()
            .persistent()
            .get::<DataKey, u32>(&DataKey::ProjectCount)
            .unwrap_or(0)
    }

    /// Returns a list of projects with pagination.
    /// Does not bump TTL to avoid excessive storage writes during listing.
    ///
    /// Compatibility-sensitive invariant: results must stay aligned with
    /// `get_project_ids(start, limit)` and preserve creation order even after
    /// metadata edits, locking, deposits, or distributions.
    ///
    /// # Arguments
    /// * `start` - Starting index (0-based)
    /// * `limit` - Maximum number of projects to return
    ///
    /// # Returns
    /// Vector of SplitProject structs
    pub fn list_projects(env: Env, start: u32, limit: u32) -> Vec<SplitProject> {
        let ids = Self::get_project_ids_from_buckets(&env, start, limit);
        let mut result = Vec::new(&env);
        for project_id in ids.iter() {
            if let Some(project) = env
                .storage()
                .persistent()
                .get::<DataKey, SplitProject>(&DataKey::Project(project_id))
            {
                result.push_back(project);
            }
        }
        result
    }

    pub fn list_project_summaries(env: Env, start: u32, limit: u32) -> Vec<ProjectSummary> {
        let ids = Self::get_project_ids_from_buckets(&env, start, limit);

        let mut result = Vec::new(&env);

        for project_id in ids.iter() {
            if let Some(project) = env
                .storage()
                .persistent()
                .get::<DataKey, SplitProject>(&DataKey::Project(project_id))
            {
                result.push_back(ProjectSummary {
                    project_id: project.project_id,
                    title: project.title,
                    owner: project.owner,
                    locked: project.locked,
                    distribution_round: project.distribution_round,
                });
            }
        }

        result
    }

    /// Returns the project-scoped distributable balance.
    pub fn get_balance(env: Env, project_id: Symbol) -> Result<i128, SplitError> {
        Self::get_project_or_err(&env, &project_id)?;
        Ok(env
            .storage()
            .persistent()
            .get::<DataKey, i128>(&DataKey::ProjectBalance(project_id))
            .unwrap_or(0))
    }

    /// Unallocated token balance (clamped to zero on accounting mismatch).
    pub fn get_unallocated_balance(env: Env, token: Address) -> Result<i128, SplitError> {
        let contract_address = env.current_contract_address();
        let token_client = token::Client::new(&env, &token);
        let contract_token_balance = token_client.balance(&contract_address);

        let accounted = Self::get_accounted_balance(&env, &token)?;
        if contract_token_balance < accounted {
            AccountingDiscrepancy {
                token: token.clone(),
                contract_balance: contract_token_balance,
                accounted_balance: accounted,
            }
            .publish(&env);
            return Ok(0);
        }
        Ok(contract_token_balance.saturating_sub(accounted))
    }

    /// Admin-only recovery for direct token transfers into the contract address.
    ///
    /// This method can only withdraw the currently unallocated portion for the
    /// specified token and never touches any project-accounted balance.
    pub fn withdraw_unallocated(
        env: Env,
        admin: Address,
        token: Address,
        to: Address,
        amount: i128,
    ) -> Result<(), SplitError> {
        Self::require_contract_admin(&env, &admin)?;

        if amount <= 0 {
            return Err(SplitError::InvalidAmount);
        }

        // Security hardening (Wave 5 / issue #401): prevent accidental self-transfer
        // that would lock funds inside the contract indefinitely.
        if to == env.current_contract_address() {
            return Err(SplitError::InvalidRecipient);
        }

        let available = Self::get_unallocated_balance(env.clone(), token.clone())?;
        if amount > available {
            return Err(SplitError::InsufficientUnallocated);
        }

        let contract_address = env.current_contract_address();
        let token_client = token::Client::new(&env, &token);
        token_client.transfer(&contract_address, &to, &amount);

        // Only renew the accounted-balance entry when it exists: this path is
        // also the documented recovery route for direct token transfers into
        // the contract, which can run before any project ever recorded an
        // accounted balance, and `extend_ttl` on a missing persistent key
        // traps the invocation.
        let accounted_key = DataKey::AccountedTokenBalance(token.clone());
        if env.storage().persistent().has(&accounted_key) {
            env.storage().persistent().extend_ttl(
                &accounted_key,
                PROJECT_TTL_THRESHOLD_LEDGERS,
                PROJECT_TTL_BUMP_LEDGERS,
            );
        }

        let remaining = available - amount;
        UnallocatedWithdrawn {
            token: token.clone(),
            admin: admin.clone(),
            to: to.clone(),
            amount,
            remaining_unallocated: remaining,
        }
        .publish(&env);

        Ok(())
    }

    /// Returns true if a token is currently allowlisted.
    pub fn is_token_allowed(env: Env, token: Address) -> bool {
        env.storage()
            .persistent()
            .has(&DataKey::AllowedToken(token))
    }
    /// Returns true if distributions are currently paused.
    pub fn is_distributions_paused(env: Env) -> bool {
        env.storage()
            .persistent()
            .get::<DataKey, bool>(&DataKey::DistributionsPaused)
            .unwrap_or(false)
    }
    /// Returns the number of allowlisted token addresses.
    pub fn get_allowed_token_count(env: Env) -> u32 {
        env.storage()
            .persistent()
            .get::<DataKey, u32>(&DataKey::AllowedTokenCount)
            .unwrap_or(0)
    }

    /// Returns a paginated list of allowlisted token addresses.
    ///
    /// # Pagination Stability Warning
    /// This function reads from an ordered `Vec<Address>` (`AllowedTokenList`).
    /// If `disallow_token` is called between two paginated calls, the list
    /// shrinks and indices shift, which can cause tokens to be skipped or
    /// repeated across pages.
    ///
    /// **Recommended usage:** When the token count is small (check via
    /// `get_allowed_token_count`), prefer fetching all tokens in a single call:
    /// ```text
    /// let count = get_allowed_token_count();
    /// let all_tokens = get_allowed_tokens(0, count);
    /// ```
    /// Paginated calls are safe only when the allowlist is not being modified
    /// concurrently (e.g. read-only frontends during normal operation).
    pub fn get_allowed_tokens(env: Env, start: u32, limit: u32) -> Vec<Address> {
        let allowed_tokens: Vec<Address> = env
            .storage()
            .persistent()
            .get::<DataKey, Vec<Address>>(&DataKey::AllowedTokenList)
            .unwrap_or(Vec::new(&env));

        let total = allowed_tokens.len();
        if start >= total {
            return Vec::new(&env);
        }

        let end = (start + limit).min(total);
        let mut result = Vec::new(&env);
        for i in start..end {
            if let Some(token) = allowed_tokens.get(i) {
                result.push_back(token);
            }
        }

        result
    }

    /// Returns the configured contract admin, if set.
    pub fn get_admin(env: Env) -> Option<Address> {
        env.storage()
            .persistent()
            .get::<DataKey, Address>(&DataKey::Admin)
    }

    /// Returns a paginated list of project IDs (Symbols) in creation order.
    /// Does not bump TTL to avoid excessive storage writes during listing.
    ///
    /// Compatibility-sensitive invariant: this index is append-only in
    /// creation order for the lifetime of the contract.
    ///
    /// # Arguments
    /// * `start` - Zero-based index of the first project to return
    /// * `limit` - Maximum number of IDs to return
    ///
    /// Returns an empty Vec when `start` is beyond the total project count.
    pub fn get_project_ids(env: Env, start: u32, limit: u32) -> Vec<Symbol> {
        Self::get_project_ids_from_buckets(&env, start, limit)
    }

    /// Migrates deprecated flat `ProjectIds` into bucketed index.
    pub fn migrate_flat_to_buckets(env: Env, admin: Address) -> Result<(), SplitError> {
        Self::require_contract_admin(&env, &admin)?;
        Self::migrate_flat_project_index(&env);
        Ok(())
    }

    /// Claimed amount, push `distribution_round`, and last `claim` amount.
    pub fn get_claimable(
        env: Env,
        project_id: Symbol,
        collaborator: Address,
    ) -> Result<ClaimableInfo, SplitError> {
        let project = Self::get_project_or_err(&env, &project_id)?;
        Self::bump_claimed_ttl(&env, &project_id, &collaborator);
        let claimed = env
            .storage()
            .persistent()
            .get::<DataKey, i128>(&DataKey::Claimed(project_id.clone(), collaborator.clone()))
            .unwrap_or(0);
        let last_claim_amount = env
            .storage()
            .persistent()
            .get::<DataKey, i128>(&DataKey::LastClaimAmount(project_id, collaborator))
            .unwrap_or(0);
        Ok(ClaimableInfo {
            claimed,
            distribution_round: project.distribution_round,
            last_claim_amount,
        })
    }

    /// Updates the `title` and `project_type` of an existing project.
    ///
    /// Only the project owner can call this, and only while the project is
    /// unlocked. Only these metadata fields are mutable; ownership, token,
    /// collaborator splits, lock state, and payout accounting must remain
    /// unchanged. Emits a `metadata_updated` event on success.
    ///
    /// # Errors
    /// * `SplitError::NotFound`     - if the project does not exist
    /// * `SplitError::Unauthorized` - if caller is not the owner
    /// * `SplitError::ProjectLocked` - if the project is locked
    pub fn update_project_metadata(
        env: Env,
        project_id: Symbol,
        owner: Address,
        title: String,
        project_type: String,
    ) -> Result<(), SplitError> {
        let mut project = Self::get_project_or_err(&env, &project_id)?;

        if project.owner != owner {
            return Err(SplitError::Unauthorized);
        }
        owner.require_auth();

        if project.locked {
            return Err(SplitError::ProjectLocked);
        }

        project.title = title;
        project.project_type = project_type;
        env.storage()
            .persistent()
            .set(&DataKey::Project(project_id.clone()), &project);
        Self::bump_project_ttl(&env, &project_id);

        MetadataUpdated {
            project_id: project_id.clone(),
        }
        .publish(&env);

        Ok(())
    }

    // ----------------------------------------------------------
    // TRANSFER OWNERSHIP
    // ----------------------------------------------------------

    /// Transfers ownership of a project to a new address.
    ///
    /// Only the current owner can call this. Works on both locked and unlocked
    /// projects Ã¢â‚¬â€ ownership transfer does not depend on lock state. The new
    /// owner gains all owner-gated capabilities (update metadata, update
    /// collaborators on unlocked projects, lock, transfer again).
    ///
    /// # Errors
    /// * `SplitError::NotFound`     - if the project does not exist
    /// * `SplitError::Unauthorized` - if caller is not the current owner
    pub fn transfer_project_ownership(
        env: Env,
        project_id: Symbol,
        current_owner: Address,
        new_owner: Address,
    ) -> Result<(), SplitError> {
        let mut project = Self::get_project_or_err(&env, &project_id)?;

        if project.owner != current_owner {
            return Err(SplitError::Unauthorized);
        }
        current_owner.require_auth();

        let previous_owner = project.owner.clone();
        project.owner = new_owner.clone();
        env.storage()
            .persistent()
            .set(&DataKey::Project(project_id.clone()), &project);
        Self::bump_project_ttl(&env, &project_id);

        OwnershipTransferred {
            project_id: project_id.clone(),
            previous_owner,
            new_owner,
        }
        .publish(&env);

        Ok(())
    }

    // ----------------------------------------------------------
    // INTERNAL HELPERS
    // ----------------------------------------------------------

    fn get_project_or_err(env: &Env, project_id: &Symbol) -> Result<SplitProject, SplitError> {
        let project = env
            .storage()
            .persistent()
            .get::<DataKey, SplitProject>(&DataKey::Project(project_id.clone()))
            .ok_or(SplitError::NotFound)?;
        Self::bump_project_ttl(env, project_id);
        Ok(project)
    }

    /// Performs a cheap key existence check without loading project data.
    fn has_project(env: &Env, project_id: &Symbol) -> bool {
        env.storage()
            .persistent()
            .has(&DataKey::Project(project_id.clone()))
    }

    /// Extends TTL for the core project entries so active projects don't expire.
    /// This is called on hot paths (read/write/distribute/create).
    fn bump_project_ttl(env: &Env, project_id: &Symbol) {
        let project_key = DataKey::Project(project_id.clone());
        let balance_key = DataKey::ProjectBalance(project_id.clone());
        env.storage().persistent().extend_ttl(
            &project_key,
            PROJECT_TTL_THRESHOLD_LEDGERS,
            PROJECT_TTL_BUMP_LEDGERS,
        );
        env.storage().persistent().extend_ttl(
            &balance_key,
            PROJECT_TTL_THRESHOLD_LEDGERS,
            PROJECT_TTL_BUMP_LEDGERS,
        );
    }

    /// Extends TTL for collaborator-level claimed ledger when the key exists.
    fn bump_claimed_ttl(env: &Env, project_id: &Symbol, collaborator: &Address) {
        let claimed_key = DataKey::Claimed(project_id.clone(), collaborator.clone());
        if env.storage().persistent().has(&claimed_key) {
            env.storage().persistent().extend_ttl(
                &claimed_key,
                PROJECT_TTL_THRESHOLD_LEDGERS,
                PROJECT_TTL_BUMP_LEDGERS,
            );
        }
        let last_claim_key = DataKey::LastClaimAmount(project_id.clone(), collaborator.clone());
        if env.storage().persistent().has(&last_claim_key) {
            env.storage().persistent().extend_ttl(
                &last_claim_key,
                PROJECT_TTL_THRESHOLD_LEDGERS,
                PROJECT_TTL_BUMP_LEDGERS,
            );
        }
        let last_epoch_key = DataKey::LastClaimEpoch(project_id.clone(), collaborator.clone());
        if env.storage().persistent().has(&last_epoch_key) {
            env.storage().persistent().extend_ttl(
                &last_epoch_key,
                PROJECT_TTL_THRESHOLD_LEDGERS,
                PROJECT_TTL_BUMP_LEDGERS,
            );
        }
    }

    /// Reads the current claim epoch for a project (0 when never bumped).
    fn current_claim_epoch(env: &Env, project_id: &Symbol) -> u32 {
        env.storage()
            .persistent()
            .get::<DataKey, u32>(&DataKey::ClaimEpoch(project_id.clone()))
            .unwrap_or(0)
    }

    /// Advances the project's claim epoch, opening a fresh claim window for
    /// every collaborator. Called whenever new funds arrive (`deposit`) or the
    /// pending balance is settled by a push `distribute`.
    fn bump_claim_epoch(env: &Env, project_id: &Symbol) {
        let current = Self::current_claim_epoch(env, project_id);
        let next = current.saturating_add(1);
        let key = DataKey::ClaimEpoch(project_id.clone());
        env.storage().persistent().set(&key, &next);
        env.storage().persistent().extend_ttl(
            &key,
            PROJECT_TTL_THRESHOLD_LEDGERS,
            PROJECT_TTL_BUMP_LEDGERS,
        );
    }

    fn require_contract_admin(env: &Env, admin: &Address) -> Result<(), SplitError> {
        let current_admin: Address = env
            .storage()
            .persistent()
            .get::<DataKey, Address>(&DataKey::Admin)
            .ok_or(SplitError::AdminNotSet)?;

        if current_admin != admin.clone() {
            return Err(SplitError::Unauthorized);
        }

        admin.require_auth();
        Ok(())
    }

    fn validate_token_allowlist(env: &Env, token: &Address) -> Result<(), SplitError> {
        let allowed_token_count: u32 = env
            .storage()
            .persistent()
            .get::<DataKey, u32>(&DataKey::AllowedTokenCount)
            .unwrap_or(0);

        if allowed_token_count == 0 {
            return Ok(());
        }

        let is_allowed = env
            .storage()
            .persistent()
            .has(&DataKey::AllowedToken(token.clone()));
        if !is_allowed {
            return Err(SplitError::TokenNotAllowed);
        }

        Ok(())
    }

    fn validate_collaborators(
        env: &Env,
        collaborators: &Vec<Collaborator>,
    ) -> Result<(), SplitError> {
        if collaborators.len() < 2 {
            return Err(SplitError::TooFewCollaborators);
        }

        if collaborators.len() > Self::effective_max_collaborators(env) {
            return Err(SplitError::TooManyCollaborators);
        }

        let mut total_bp: u32 = 0;
        let mut seen: Map<Address, bool> = Map::new(env);

        for collab in collaborators.iter() {
            if collab.basis_points == 0 {
                return Err(SplitError::ZeroShare);
            }
            total_bp = total_bp
                .checked_add(collab.basis_points)
                .ok_or(SplitError::ArithmeticOverflow)?;

            if seen.contains_key(collab.address.clone()) {
                return Err(SplitError::DuplicateCollaborator);
            }
            seen.set(collab.address.clone(), true);
        }

        if total_bp != 10_000 {
            return Err(SplitError::InvalidSplit);
        }

        Ok(())
    }

    /// Reads project IDs for the requested page (#1762).
    ///
    /// Pagination contract (see docs/contract-project-pagination.md):
    /// - The canonical order is every bucketed ID in bucket/slot order,
    ///   followed by any legacy flat-index (`ProjectIds`) IDs that are not yet
    ///   bucketed, in legacy order. A page `(start, limit)` is the slice
    ///   `[start, start + min(limit, MAX_PROJECT_PAGE_SIZE))` of that order.
    /// - Concatenating consecutive pages returns every indexed ID exactly
    ///   once: no duplicates, no omissions, including across bucket boundaries
    ///   and across the bucket → legacy transition of a partially migrated index.
    /// - Bucket positions are fixed-size slots (`PROJECT_ID_BUCKET_SIZE`), so a
    ///   missing bucket record or a short non-final bucket leaves a gap in
    ///   positions; a page may then hold fewer than `limit` IDs, but paging on
    ///   by `limit` still never skips or repeats an ID.
    /// - `limit == 0`, `start` past the end and `start` near `u32::MAX` return
    ///   an empty page; positions never overflow (saturating arithmetic).
    fn get_project_ids_from_buckets(env: &Env, start: u32, limit: u32) -> Vec<Symbol> {
        let limit = limit.min(MAX_PROJECT_PAGE_SIZE);
        let mut ids = Vec::new(env);
        if limit == 0 {
            return ids;
        }
        let end = start.saturating_add(limit);

        let bucket_count: u32 = env
            .storage()
            .persistent()
            .get::<DataKey, u32>(&DataKey::ProjectIdsBucketCount)
            .unwrap_or(0);

        // 1. Bucketed slots: [0, bucket_slots).
        let mut bucket_slots: u32 = 0;
        if bucket_count > 0 {
            let last_len = env
                .storage()
                .persistent()
                .get::<DataKey, Vec<Symbol>>(&DataKey::ProjectIdsBucket(bucket_count - 1))
                .map(|b| b.len())
                .unwrap_or(0);
            bucket_slots = (bucket_count - 1)
                .saturating_mul(PROJECT_ID_BUCKET_SIZE)
                .saturating_add(last_len);

            let mut idx = start;
            while idx < end && idx < bucket_slots {
                let bucket = idx / PROJECT_ID_BUCKET_SIZE;
                if bucket >= bucket_count {
                    break;
                }
                let offset = idx % PROJECT_ID_BUCKET_SIZE;
                let next_bucket_start = (bucket + 1).saturating_mul(PROJECT_ID_BUCKET_SIZE);
                let bucket_data: Vec<Symbol> = env
                    .storage()
                    .persistent()
                    .get::<DataKey, Vec<Symbol>>(&DataKey::ProjectIdsBucket(bucket))
                    .unwrap_or(Vec::new(env));
                let remaining_in_bucket = bucket_data.len().saturating_sub(offset);
                let take = remaining_in_bucket.min(end.saturating_sub(idx));
                for i in 0..take {
                    if let Some(id) = bucket_data.get(offset + i) {
                        ids.push_back(id);
                    }
                }
                // Skip the rest of a short/missing bucket's slots.
                idx = if take < remaining_in_bucket {
                    idx + take
                } else {
                    next_bucket_start
                };
            }
        }

        // 2. Legacy flat IDs not yet bucketed: [bucket_slots, ...).
        if end > bucket_slots {
            if let Some(flat) = env
                .storage()
                .persistent()
                .get::<DataKey, Vec<Symbol>>(&DataKey::ProjectIds)
            {
                let bucketed = if bucket_count > 0 {
                    Self::get_bucketed_project_ids(env)
                } else {
                    Vec::new(env)
                };
                let skip = start.saturating_sub(bucket_slots);
                let mut position: u32 = 0;
                for id in flat.iter() {
                    if ids.len() >= limit {
                        break;
                    }
                    if bucketed.contains(&id) {
                        continue;
                    }
                    if position >= skip {
                        ids.push_back(id);
                    }
                    position += 1;
                }
            }
        }

        ids
    }

    /// Loads all project IDs: the bucketed index plus any legacy flat-index IDs
    /// not yet migrated. Accounting sums depend on this seeing every project,
    /// so a partially migrated (mixed) index must never hide legacy IDs.
    fn get_all_project_ids(env: &Env) -> Vec<Symbol> {
        let mut all = Self::get_bucketed_project_ids(env);
        if let Some(flat) = env
            .storage()
            .persistent()
            .get::<DataKey, Vec<Symbol>>(&DataKey::ProjectIds)
        {
            for id in flat.iter() {
                if !all.contains(&id) {
                    all.push_back(id);
                }
            }
        }
        all
    }

    fn get_bucketed_project_ids(env: &Env) -> Vec<Symbol> {
        let bucket_count: u32 = env
            .storage()
            .persistent()
            .get::<DataKey, u32>(&DataKey::ProjectIdsBucketCount)
            .unwrap_or(0);
        let mut all = Vec::new(env);
        for i in 0..bucket_count {
            let bucket: Vec<Symbol> = env
                .storage()
                .persistent()
                .get::<DataKey, Vec<Symbol>>(&DataKey::ProjectIdsBucket(i))
                .unwrap_or(Vec::new(env));
            for id in bucket.iter() {
                all.push_back(id);
            }
        }
        all
    }

    /// Appends one ID to the last bucket, opening a new bucket when full.
    fn append_project_id_to_buckets(env: &Env, project_id: &Symbol) {
        let bucket_count: u32 = env
            .storage()
            .persistent()
            .get::<DataKey, u32>(&DataKey::ProjectIdsBucketCount)
            .unwrap_or(0);
        if bucket_count > 0 {
            let last = bucket_count - 1;
            let mut bucket: Vec<Symbol> = env
                .storage()
                .persistent()
                .get::<DataKey, Vec<Symbol>>(&DataKey::ProjectIdsBucket(last))
                .unwrap_or(Vec::new(env));
            if bucket.len() < PROJECT_ID_BUCKET_SIZE {
                bucket.push_back(project_id.clone());
                env.storage()
                    .persistent()
                    .set(&DataKey::ProjectIdsBucket(last), &bucket);
                return;
            }
        }
        let mut bucket = Vec::new(env);
        bucket.push_back(project_id.clone());
        env.storage()
            .persistent()
            .set(&DataKey::ProjectIdsBucket(bucket_count), &bucket);
        env.storage()
            .persistent()
            .set(&DataKey::ProjectIdsBucketCount, &(bucket_count + 1));
    }

    /// Folds the deprecated flat `ProjectIds` index into the bucketed index,
    /// preserving legacy order and skipping IDs already bucketed, then removes
    /// the flat key. Idempotent; never drops an ID, even from a mixed index.
    fn migrate_flat_project_index(env: &Env) {
        let flat: Vec<Symbol> = match env
            .storage()
            .persistent()
            .get::<DataKey, Vec<Symbol>>(&DataKey::ProjectIds)
        {
            Some(flat) => flat,
            None => return,
        };
        let mut bucketed = Self::get_bucketed_project_ids(env);
        for id in flat.iter() {
            if !bucketed.contains(&id) {
                Self::append_project_id_to_buckets(env, &id);
                bucketed.push_back(id);
            }
        }
        env.storage().persistent().remove(&DataKey::ProjectIds);
    }

    fn get_accounted_balance(env: &Env, token: &Address) -> Result<i128, SplitError> {
        if let Some(cached) = env
            .storage()
            .persistent()
            .get::<DataKey, i128>(&DataKey::AccountedTokenBalance(token.clone()))
        {
            return Ok(cached);
        }
        Self::sum_project_balances_for_token(env, token)
    }

    /// `floor(amount * basis_points / 10_000)` without the intermediate
    /// product, so it is exact for every non-negative `amount` up to
    /// `i128::MAX` (#1764). Splits `amount` into `q * 10_000 + r`; both
    /// partial products are bounded by `amount`, so neither can overflow.
    /// Identical to the previous `(amount * bps) / 10_000` wherever that did
    /// not overflow.
    fn bps_share(amount: i128, basis_points: u32) -> i128 {
        let bps = basis_points as i128;
        let q = amount / 10_000;
        let r = amount % 10_000;
        q * bps + (r * bps) / 10_000
    }

    /// The accounted total for `token` after applying `delta`, with overflow
    /// and underflow (a negative total) reported as `ArithmeticOverflow`.
    /// Seeds from the live project sum when no cache exists yet (legacy state).
    fn checked_accounted_after(
        env: &Env,
        token: &Address,
        delta: i128,
    ) -> Result<i128, SplitError> {
        let next = Self::get_accounted_balance(env, token)?
            .checked_add(delta)
            .ok_or(SplitError::ArithmeticOverflow)?;
        if next < 0 {
            return Err(SplitError::ArithmeticOverflow);
        }
        Ok(next)
    }

    /// Write a pre-validated accounted total for `token` and renew its TTL.
    fn set_accounted_token_balance(env: &Env, token: &Address, value: i128) {
        let key = DataKey::AccountedTokenBalance(token.clone());
        env.storage().persistent().set(&key, &value);
        env.storage().persistent().extend_ttl(
            &key,
            PROJECT_TTL_THRESHOLD_LEDGERS,
            PROJECT_TTL_BUMP_LEDGERS,
        );
    }

    fn sum_project_balances_for_token(env: &Env, token: &Address) -> Result<i128, SplitError> {
        let project_ids = Self::get_all_project_ids(env);

        let mut total: i128 = 0;
        for project_id in project_ids.iter() {
            if let Some(project) = env
                .storage()
                .persistent()
                .get::<DataKey, SplitProject>(&DataKey::Project(project_id.clone()))
            {
                if project.token == token.clone() {
                    let project_balance = env
                        .storage()
                        .persistent()
                        .get::<DataKey, i128>(&DataKey::ProjectBalance(project_id))
                        .unwrap_or(0);
                    total = total
                        .checked_add(project_balance)
                        .ok_or(SplitError::ArithmeticOverflow)?;
                }
            }
        }

        Ok(total)
    }
}
