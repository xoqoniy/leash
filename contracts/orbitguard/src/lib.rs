#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Bytes,
    BytesN, Env, String, Symbol,
};

const WINDOW_SECONDS: u64 = 86_400;
const ML_DSA_CONTEXT: &[u8] = b"orbitguard:v1";
const INSTANCE_TTL_THRESHOLD: u32 = 17_280;
const INSTANCE_TTL_BUMP: u32 = 518_400;
const PERSISTENT_TTL_THRESHOLD: u32 = 17_280;
const PERSISTENT_TTL_BUMP: u32 = 518_400;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum OrbitError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    VaultPaused = 3,
    InvalidAmount = 4,
    InvalidLimit = 5,
    MerchantNotAllowed = 6,
    AgentNotAuthorized = 7,
    PolicyExpired = 8,
    ExceedsPerTxLimit = 9,
    ExceedsDailyLimit = 10,
    MathOverflow = 11,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultConfig {
    pub token: Address,
    pub pq_public_key: BytesN<1312>,
    pub nonce: u64,
    pub paused: bool,
    pub total_spent: i128,
    pub tx_count: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentPolicy {
    pub active: bool,
    pub max_per_tx: i128,
    pub daily_limit: i128,
    pub spent_in_window: i128,
    pub window_start: u64,
    pub expires_at: u64,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Config,
    Policy(Address),
    Merchant(Address),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultInitialized {
    pub token: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyUpdated {
    #[topic]
    pub agent: Address,
    pub active: bool,
    pub max_per_tx: i128,
    pub daily_limit: i128,
    pub expires_at: u64,
    pub nonce: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MerchantUpdated {
    #[topic]
    pub merchant: Address,
    pub allowed: bool,
    pub nonce: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PauseUpdated {
    pub paused: bool,
    pub nonce: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentPayment {
    #[topic]
    pub agent: Address,
    #[topic]
    pub merchant: Address,
    pub amount: i128,
    pub memo: Symbol,
    pub remaining_daily: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OwnerWithdrawal {
    #[topic]
    pub recipient: Address,
    pub amount: i128,
    pub nonce: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PqKeyRotated {
    pub nonce: u64,
}

#[contract]
pub struct OrbitGuardContract;

#[contractimpl]
impl OrbitGuardContract {
    /// Initialize the vault with a Stellar Asset Contract token and a NIST FIPS 204 ML-DSA-44 public key.
    pub fn init(
        env: Env,
        token: Address,
        pq_public_key: BytesN<1312>,
    ) -> Result<(), OrbitError> {
        if env.storage().instance().has(&DataKey::Config) {
            return Err(OrbitError::AlreadyInitialized);
        }

        let config = VaultConfig {
            token: token.clone(),
            pq_public_key,
            nonce: 0,
            paused: false,
            total_spent: 0,
            tx_count: 0,
        };

        env.storage().instance().set(&DataKey::Config, &config);
        bump_instance(&env);
        VaultInitialized { token }.publish(&env);
        Ok(())
    }

    /// Create or update an autonomous agent's spending policy using a post-quantum ML-DSA-44 signature.
    pub fn set_agent_policy(
        env: Env,
        agent: Address,
        active: bool,
        max_per_tx: i128,
        daily_limit: i128,
        expires_at: u64,
        signature: BytesN<2420>,
    ) -> Result<(), OrbitError> {
        if max_per_tx < 0 || daily_limit < 0 || max_per_tx > daily_limit {
            return Err(OrbitError::InvalidLimit);
        }

        let mut config = read_config(&env)?;
        let msg = build_policy_message(
            &env,
            config.nonce,
            &agent,
            active,
            max_per_tx,
            daily_limit,
            expires_at,
        );
        verify_pq_owner(&env, &config.pq_public_key, &msg, &signature);

        let used_nonce = config.nonce;
        config.nonce = config.nonce.checked_add(1).ok_or(OrbitError::MathOverflow)?;
        env.storage().instance().set(&DataKey::Config, &config);
        bump_instance(&env);

        let key = DataKey::Policy(agent.clone());
        let now = env.ledger().timestamp();
        let existing: Option<AgentPolicy> = env.storage().persistent().get(&key);
        let (spent_in_window, window_start) = match existing {
            Some(p) if now < p.window_start.saturating_add(WINDOW_SECONDS) => {
                (p.spent_in_window, p.window_start)
            }
            _ => (0, now),
        };

        let policy = AgentPolicy {
            active,
            max_per_tx,
            daily_limit,
            spent_in_window,
            window_start,
            expires_at,
        };
        env.storage().persistent().set(&key, &policy);
        bump_persistent(&env, &key);

        PolicyUpdated {
            agent,
            active,
            max_per_tx,
            daily_limit,
            expires_at,
            nonce: used_nonce,
        }
        .publish(&env);
        Ok(())
    }

    /// Allowlist or remove a merchant destination using a post-quantum ML-DSA-44 signature.
    pub fn set_merchant(
        env: Env,
        merchant: Address,
        allowed: bool,
        signature: BytesN<2420>,
    ) -> Result<(), OrbitError> {
        let mut config = read_config(&env)?;
        let msg = build_merchant_message(&env, config.nonce, &merchant, allowed);
        verify_pq_owner(&env, &config.pq_public_key, &msg, &signature);

        let used_nonce = config.nonce;
        config.nonce = config.nonce.checked_add(1).ok_or(OrbitError::MathOverflow)?;
        env.storage().instance().set(&DataKey::Config, &config);
        bump_instance(&env);

        let key = DataKey::Merchant(merchant.clone());
        env.storage().persistent().set(&key, &allowed);
        bump_persistent(&env, &key);

        MerchantUpdated {
            merchant,
            allowed,
            nonce: used_nonce,
        }
        .publish(&env);
        Ok(())
    }

    /// Pause or unpause all agent payments using a post-quantum ML-DSA-44 signature.
    pub fn set_paused(
        env: Env,
        paused: bool,
        signature: BytesN<2420>,
    ) -> Result<(), OrbitError> {
        let mut config = read_config(&env)?;
        let msg = build_pause_message(&env, config.nonce, paused);
        verify_pq_owner(&env, &config.pq_public_key, &msg, &signature);

        let used_nonce = config.nonce;
        config.nonce = config.nonce.checked_add(1).ok_or(OrbitError::MathOverflow)?;
        config.paused = paused;
        env.storage().instance().set(&DataKey::Config, &config);
        bump_instance(&env);

        PauseUpdated {
            paused,
            nonce: used_nonce,
        }
        .publish(&env);
        Ok(())
    }

    /// Withdraw treasury funds to a recipient using a post-quantum ML-DSA-44 signature.
    pub fn owner_withdraw(
        env: Env,
        recipient: Address,
        amount: i128,
        signature: BytesN<2420>,
    ) -> Result<(), OrbitError> {
        if amount <= 0 {
            return Err(OrbitError::InvalidAmount);
        }

        let mut config = read_config(&env)?;
        let msg = build_withdraw_message(&env, config.nonce, &recipient, amount);
        verify_pq_owner(&env, &config.pq_public_key, &msg, &signature);

        let used_nonce = config.nonce;
        config.nonce = config.nonce.checked_add(1).ok_or(OrbitError::MathOverflow)?;
        env.storage().instance().set(&DataKey::Config, &config);
        bump_instance(&env);

        let token_client = token::Client::new(&env, &config.token);
        token_client.transfer(&env.current_contract_address(), &recipient, &amount);

        OwnerWithdrawal {
            recipient,
            amount,
            nonce: used_nonce,
        }
        .publish(&env);
        Ok(())
    }

    /// Rotate the post-quantum owner public key using a signature from the current ML-DSA-44 key.
    pub fn rotate_pq_key(
        env: Env,
        new_pq_public_key: BytesN<1312>,
        signature: BytesN<2420>,
    ) -> Result<(), OrbitError> {
        let mut config = read_config(&env)?;
        let msg = build_rotate_message(&env, config.nonce, &new_pq_public_key);
        verify_pq_owner(&env, &config.pq_public_key, &msg, &signature);

        let used_nonce = config.nonce;
        config.nonce = config.nonce.checked_add(1).ok_or(OrbitError::MathOverflow)?;
        config.pq_public_key = new_pq_public_key;
        env.storage().instance().set(&DataKey::Config, &config);
        bump_instance(&env);

        PqKeyRotated { nonce: used_nonce }.publish(&env);
        Ok(())
    }

    /// Execute a bounded payment from the vault to an allowlisted merchant, authorized by the agent.
    pub fn agent_pay(
        env: Env,
        agent: Address,
        merchant: Address,
        amount: i128,
        memo: Symbol,
    ) -> Result<i128, OrbitError> {
        agent.require_auth();

        if amount <= 0 {
            return Err(OrbitError::InvalidAmount);
        }

        let mut config = read_config(&env)?;
        if config.paused {
            return Err(OrbitError::VaultPaused);
        }

        let merchant_key = DataKey::Merchant(merchant.clone());
        let allowed: bool = env
            .storage()
            .persistent()
            .get(&merchant_key)
            .unwrap_or(false);
        if !allowed {
            return Err(OrbitError::MerchantNotAllowed);
        }

        let policy_key = DataKey::Policy(agent.clone());
        let mut policy: AgentPolicy = env
            .storage()
            .persistent()
            .get(&policy_key)
            .ok_or(OrbitError::AgentNotAuthorized)?;

        if !policy.active {
            return Err(OrbitError::AgentNotAuthorized);
        }

        let now = env.ledger().timestamp();
        if policy.expires_at != 0 && now > policy.expires_at {
            return Err(OrbitError::PolicyExpired);
        }

        if amount > policy.max_per_tx {
            return Err(OrbitError::ExceedsPerTxLimit);
        }

        if now >= policy.window_start.saturating_add(WINDOW_SECONDS) {
            policy.window_start = now;
            policy.spent_in_window = 0;
        }

        let new_spent = policy
            .spent_in_window
            .checked_add(amount)
            .ok_or(OrbitError::MathOverflow)?;
        if new_spent > policy.daily_limit {
            return Err(OrbitError::ExceedsDailyLimit);
        }

        policy.spent_in_window = new_spent;
        let remaining_daily = policy.daily_limit - new_spent;

        config.total_spent = config
            .total_spent
            .checked_add(amount)
            .ok_or(OrbitError::MathOverflow)?;
        config.tx_count = config
            .tx_count
            .checked_add(1)
            .ok_or(OrbitError::MathOverflow)?;

        env.storage().persistent().set(&policy_key, &policy);
        bump_persistent(&env, &policy_key);
        env.storage().instance().set(&DataKey::Config, &config);
        bump_instance(&env);

        let token_client = token::Client::new(&env, &config.token);
        token_client.transfer(&env.current_contract_address(), &merchant, &amount);

        AgentPayment {
            agent,
            merchant,
            amount,
            memo,
            remaining_daily,
        }
        .publish(&env);

        Ok(remaining_daily)
    }

    pub fn get_config(env: Env) -> Result<VaultConfig, OrbitError> {
        read_config(&env)
    }

    pub fn get_nonce(env: Env) -> Result<u64, OrbitError> {
        Ok(read_config(&env)?.nonce)
    }

    pub fn get_balance(env: Env) -> Result<i128, OrbitError> {
        let config = read_config(&env)?;
        let token_client = token::Client::new(&env, &config.token);
        Ok(token_client.balance(&env.current_contract_address()))
    }

    pub fn get_policy(env: Env, agent: Address) -> Option<AgentPolicy> {
        env.storage().persistent().get(&DataKey::Policy(agent))
    }

    pub fn get_remaining_daily_budget(env: Env, agent: Address) -> i128 {
        let Some(policy): Option<AgentPolicy> =
            env.storage().persistent().get(&DataKey::Policy(agent))
        else {
            return 0;
        };
        if !policy.active {
            return 0;
        }
        let now = env.ledger().timestamp();
        if policy.expires_at != 0 && now > policy.expires_at {
            return 0;
        }
        if now >= policy.window_start.saturating_add(WINDOW_SECONDS) {
            return policy.daily_limit;
        }
        policy.daily_limit.saturating_sub(policy.spent_in_window)
    }

    pub fn is_merchant_allowed(env: Env, merchant: Address) -> bool {
        env.storage()
            .persistent()
            .get(&DataKey::Merchant(merchant))
            .unwrap_or(false)
    }

    /// Deterministic canonical signing payload builders so off-chain signers match on-chain bytes.
    pub fn preview_policy_message(
        env: Env,
        nonce: u64,
        agent: Address,
        active: bool,
        max_per_tx: i128,
        daily_limit: i128,
        expires_at: u64,
    ) -> Bytes {
        build_policy_message(&env, nonce, &agent, active, max_per_tx, daily_limit, expires_at)
    }

    pub fn preview_merchant_message(
        env: Env,
        nonce: u64,
        merchant: Address,
        allowed: bool,
    ) -> Bytes {
        build_merchant_message(&env, nonce, &merchant, allowed)
    }

    pub fn preview_pause_message(env: Env, nonce: u64, paused: bool) -> Bytes {
        build_pause_message(&env, nonce, paused)
    }

    pub fn preview_withdraw_message(
        env: Env,
        nonce: u64,
        recipient: Address,
        amount: i128,
    ) -> Bytes {
        build_withdraw_message(&env, nonce, &recipient, amount)
    }

    pub fn preview_rotate_message(
        env: Env,
        nonce: u64,
        new_pq_public_key: BytesN<1312>,
    ) -> Bytes {
        build_rotate_message(&env, nonce, &new_pq_public_key)
    }
}

fn read_config(env: &Env) -> Result<VaultConfig, OrbitError> {
    env.storage()
        .instance()
        .get(&DataKey::Config)
        .ok_or(OrbitError::NotInitialized)
}

fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_BUMP);
}

fn bump_persistent(env: &Env, key: &DataKey) {
    env.storage()
        .persistent()
        .extend_ttl(key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_BUMP);
}

fn verify_pq_owner(
    env: &Env,
    public_key: &BytesN<1312>,
    message: &Bytes,
    signature: &BytesN<2420>,
) {
    let context = Bytes::from_slice(env, ML_DSA_CONTEXT);
    env.crypto()
        .ml_dsa_44_verify(public_key, message, signature, &context);
}

fn append_str(buf: &mut Bytes, s: &String) {
    let len = s.len() as usize;
    let mut tmp = [0u8; 64];
    let slice = &mut tmp[..len];
    s.copy_into_slice(slice);
    buf.extend_from_slice(slice);
}

fn start_message(env: &Env, action: &[u8], nonce: u64) -> Bytes {
    let mut msg = Bytes::from_slice(env, b"ORBITGUARD:v1:");
    append_str(&mut msg, &env.current_contract_address().to_string());
    msg.extend_from_slice(b":");
    msg.extend_from_slice(action);
    msg.extend_from_slice(b":");
    msg.extend_from_slice(&nonce.to_be_bytes());
    msg
}

fn build_policy_message(
    env: &Env,
    nonce: u64,
    agent: &Address,
    active: bool,
    max_per_tx: i128,
    daily_limit: i128,
    expires_at: u64,
) -> Bytes {
    let mut msg = start_message(env, b"SET_POLICY", nonce);
    msg.extend_from_slice(b":");
    append_str(&mut msg, &agent.to_string());
    msg.push_back(u8::from(active));
    msg.extend_from_slice(&max_per_tx.to_be_bytes());
    msg.extend_from_slice(&daily_limit.to_be_bytes());
    msg.extend_from_slice(&expires_at.to_be_bytes());
    msg
}

fn build_merchant_message(env: &Env, nonce: u64, merchant: &Address, allowed: bool) -> Bytes {
    let mut msg = start_message(env, b"SET_MERCHANT", nonce);
    msg.extend_from_slice(b":");
    append_str(&mut msg, &merchant.to_string());
    msg.push_back(u8::from(allowed));
    msg
}

fn build_pause_message(env: &Env, nonce: u64, paused: bool) -> Bytes {
    let mut msg = start_message(env, b"SET_PAUSED", nonce);
    msg.push_back(u8::from(paused));
    msg
}

fn build_withdraw_message(
    env: &Env,
    nonce: u64,
    recipient: &Address,
    amount: i128,
) -> Bytes {
    let mut msg = start_message(env, b"WITHDRAW", nonce);
    msg.extend_from_slice(b":");
    append_str(&mut msg, &recipient.to_string());
    msg.extend_from_slice(&amount.to_be_bytes());
    msg
}

fn build_rotate_message(env: &Env, nonce: u64, new_pq_public_key: &BytesN<1312>) -> Bytes {
    let mut msg = start_message(env, b"ROTATE_KEY", nonce);
    msg.extend_from_array(&new_pq_public_key.to_array());
    msg
}

#[cfg(test)]
mod test;
