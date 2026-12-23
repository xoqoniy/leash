#![cfg(test)]

extern crate std;

use super::*;
use ml_dsa::{Keypair, MlDsa44, Seed, SigningKey};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::{Client as TokenClient, StellarAssetClient},
    Address, BytesN, Env, Symbol,
};

struct TestFixture<'a> {
    env: Env,
    client: OrbitGuardContractClient<'a>,
    token_client: TokenClient<'a>,
    signing_key: SigningKey<MlDsa44>,
    agent: Address,
    merchant: Address,
    untrusted: Address,
}

fn generate_pq_keypair(env: &Env, seed_byte: u8) -> (SigningKey<MlDsa44>, BytesN<1312>) {
    let seed = Seed::from([seed_byte; 32]);
    let sk = SigningKey::<MlDsa44>::from_seed(&seed);
    let vk_bytes = sk.verifying_key().encode();
    let pk_arr: [u8; 1312] = vk_bytes.as_slice().try_into().unwrap();
    (sk, BytesN::from_array(env, &pk_arr))
}

fn sign_ml_dsa(env: &Env, sk: &SigningKey<MlDsa44>, msg: &Bytes) -> BytesN<2420> {
    let mut msg_vec = std::vec![0u8; msg.len() as usize];
    msg.copy_into_slice(&mut msg_vec);
    let sig = sk
        .expanded_key()
        .sign_deterministic(&msg_vec, ML_DSA_CONTEXT)
        .unwrap();
    let sig_bytes = sig.encode();
    let sig_arr: [u8; 2420] = sig_bytes.as_slice().try_into().unwrap();
    BytesN::from_array(env, &sig_arr)
}

fn setup<'a>() -> TestFixture<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.timestamp = 1_700_000_000);

    let token_admin = Address::generate(&env);
    let token_contract = env.register_stellar_asset_contract_v2(token_admin);
    let token_id = token_contract.address();
    let sac_admin = StellarAssetClient::new(&env, &token_id);
    let token_client = TokenClient::new(&env, &token_id);

    let contract_id = env.register(OrbitGuardContract, ());
    let client = OrbitGuardContractClient::new(&env, &contract_id);

    let (signing_key, pq_public_key) = generate_pq_keypair(&env, 7);
    client.init(&token_id, &pq_public_key);

    // Fund the vault with 1,000 tokens (7 decimals = 10_000_000_000 stroops).
    sac_admin.mint(&contract_id, &10_000_000_000);

    let agent = Address::generate(&env);
    let merchant = Address::generate(&env);
    let untrusted = Address::generate(&env);

    TestFixture {
        env,
        client,
        token_client,
        signing_key,
        agent,
        merchant,
        untrusted,
    }
}

#[test]
fn pq_owner_sets_policy_and_agent_spends_within_rolling_budget() {
    let f = setup();

    // 1. Allowlist merchant using a real ML-DSA-44 signature.
    let m_msg = f.client.preview_merchant_message(&0, &f.merchant, &true);
    let m_sig = sign_ml_dsa(&f.env, &f.signing_key, &m_msg);
    f.client.set_merchant(&f.merchant, &true, &m_sig);
    assert!(f.client.is_merchant_allowed(&f.merchant));
    assert_eq!(f.client.get_nonce(), 1);

    // 2. Grant agent 100 per-tx max, 250 daily limit, expires in 7 days.
    let expires = f.env.ledger().timestamp() + 7 * WINDOW_SECONDS;
    let p_msg = f
        .client
        .preview_policy_message(&1, &f.agent, &true, &100, &250, &expires);
    let p_sig = sign_ml_dsa(&f.env, &f.signing_key, &p_msg);
    f.client
        .set_agent_policy(&f.agent, &true, &100, &250, &expires, &p_sig);
    assert_eq!(f.client.get_nonce(), 2);
    assert_eq!(f.client.get_remaining_daily_budget(&f.agent), 250);

    // 3. Agent makes two valid payments (100 + 100 = 200 <= 250).
    let rem1 = f
        .client
        .agent_pay(&f.agent, &f.merchant, &100, &Symbol::new(&f.env, "api_call"));
    assert_eq!(rem1, 150);
    let rem2 = f
        .client
        .agent_pay(&f.agent, &f.merchant, &100, &Symbol::new(&f.env, "compute"));
    assert_eq!(rem2, 50);
    assert_eq!(f.token_client.balance(&f.merchant), 200);

    // 4. Third payment of 60 exceeds remaining daily budget (50 left).
    let over_daily = f
        .client
        .try_agent_pay(&f.agent, &f.merchant, &60, &Symbol::new(&f.env, "over"));
    assert_eq!(over_daily, Err(Ok(OrbitError::ExceedsDailyLimit)));

    // 5. Advance ledger by 24 hours: rolling daily window resets automatically.
    f.env
        .ledger()
        .with_mut(|l| l.timestamp += WINDOW_SECONDS + 1);
    assert_eq!(f.client.get_remaining_daily_budget(&f.agent), 250);
    let rem3 = f
        .client
        .agent_pay(&f.agent, &f.merchant, &80, &Symbol::new(&f.env, "day2"));
    assert_eq!(rem3, 170);
    assert_eq!(f.token_client.balance(&f.merchant), 280);
}

#[test]
fn rejects_unapproved_merchant_per_tx_cap_expiry_and_pause() {
    let f = setup();

    let m_msg = f.client.preview_merchant_message(&0, &f.merchant, &true);
    let m_sig = sign_ml_dsa(&f.env, &f.signing_key, &m_msg);
    f.client.set_merchant(&f.merchant, &true, &m_sig);

    let expires = f.env.ledger().timestamp() + 1_000;
    let p_msg = f
        .client
        .preview_policy_message(&1, &f.agent, &true, &50, &200, &expires);
    let p_sig = sign_ml_dsa(&f.env, &f.signing_key, &p_msg);
    f.client
        .set_agent_policy(&f.agent, &true, &50, &200, &expires, &p_sig);

    // Non-allowlisted merchant rejected.
    let err_m = f
        .client
        .try_agent_pay(&f.agent, &f.untrusted, &10, &Symbol::new(&f.env, "bad"));
    assert_eq!(err_m, Err(Ok(OrbitError::MerchantNotAllowed)));

    // Exceeds per-tx cap (51 > 50) rejected.
    let err_tx = f
        .client
        .try_agent_pay(&f.agent, &f.merchant, &51, &Symbol::new(&f.env, "big"));
    assert_eq!(err_tx, Err(Ok(OrbitError::ExceedsPerTxLimit)));

    // Emergency pause with ML-DSA-44 blocks valid payments immediately.
    let pause_msg = f.client.preview_pause_message(&2, &true);
    let pause_sig = sign_ml_dsa(&f.env, &f.signing_key, &pause_msg);
    f.client.set_paused(&true, &pause_sig);

    let err_paused = f
        .client
        .try_agent_pay(&f.agent, &f.merchant, &10, &Symbol::new(&f.env, "frozen"));
    assert_eq!(err_paused, Err(Ok(OrbitError::VaultPaused)));

    // Unpause, then expire policy.
    let unpause_msg = f.client.preview_pause_message(&3, &false);
    let unpause_sig = sign_ml_dsa(&f.env, &f.signing_key, &unpause_msg);
    f.client.set_paused(&false, &unpause_sig);

    f.env.ledger().with_mut(|l| l.timestamp = expires + 1);
    let err_exp = f
        .client
        .try_agent_pay(&f.agent, &f.merchant, &10, &Symbol::new(&f.env, "late"));
    assert_eq!(err_exp, Err(Ok(OrbitError::PolicyExpired)));
}

#[test]
#[should_panic]
fn rejects_tampered_ml_dsa_signature() {
    let f = setup();
    let msg = f.client.preview_pause_message(&0, &true);
    let mut sig_arr = sign_ml_dsa(&f.env, &f.signing_key, &msg).to_array();
    sig_arr[0] ^= 0xFF;
    let bad_sig = BytesN::from_array(&f.env, &sig_arr);
    f.client.set_paused(&true, &bad_sig);
}

#[test]
#[should_panic]
fn rejects_replayed_ml_dsa_signature() {
    let f = setup();
    let msg = f.client.preview_pause_message(&0, &true);
    let sig = sign_ml_dsa(&f.env, &f.signing_key, &msg);
    f.client.set_paused(&true, &sig);
    // Nonce is now 1, so replaying the nonce-0 signature must fail verification.
    f.client.set_paused(&true, &sig);
}

#[test]
fn pq_owner_can_withdraw_and_rotate_key() {
    let f = setup();
    let w_msg = f.client.preview_withdraw_message(&0, &f.merchant, &500);
    let w_sig = sign_ml_dsa(&f.env, &f.signing_key, &w_msg);
    f.client.owner_withdraw(&f.merchant, &500, &w_sig);
    assert_eq!(f.token_client.balance(&f.merchant), 500);

    // Rotate to a brand new ML-DSA-44 keypair and verify the new key works.
    let (new_sk, new_pk) = generate_pq_keypair(&f.env, 99);
    let rot_msg = f.client.preview_rotate_message(&1, &new_pk);
    let rot_sig = sign_ml_dsa(&f.env, &f.signing_key, &rot_msg);
    f.client.rotate_pq_key(&new_pk, &rot_sig);

    let pause_msg = f.client.preview_pause_message(&2, &true);
    let new_pause_sig = sign_ml_dsa(&f.env, &new_sk, &pause_msg);
    f.client.set_paused(&true, &new_pause_sig);
    assert!(f.client.get_config().paused);
}

#[test]
fn rejects_double_init() {
    let f = setup();
    let (_, other_pk) = generate_pq_keypair(&f.env, 42);
    let token_id = f.client.get_config().token;
    let err = f.client.try_init(&token_id, &other_pk);
    assert_eq!(err, Err(Ok(OrbitError::AlreadyInitialized)));
}

#[test]
fn rejects_zero_and_negative_amounts() {
    let f = setup();

    let m_msg = f.client.preview_merchant_message(&0, &f.merchant, &true);
    let m_sig = sign_ml_dsa(&f.env, &f.signing_key, &m_msg);
    f.client.set_merchant(&f.merchant, &true, &m_sig);

    let expires = f.env.ledger().timestamp() + 1_000;
    let p_msg = f
        .client
        .preview_policy_message(&1, &f.agent, &true, &50, &200, &expires);
    let p_sig = sign_ml_dsa(&f.env, &f.signing_key, &p_msg);
    f.client
        .set_agent_policy(&f.agent, &true, &50, &200, &expires, &p_sig);

    let zero_pay = f
        .client
        .try_agent_pay(&f.agent, &f.merchant, &0, &Symbol::new(&f.env, "zero"));
    assert_eq!(zero_pay, Err(Ok(OrbitError::InvalidAmount)));

    let neg_pay = f
        .client
        .try_agent_pay(&f.agent, &f.merchant, &-5, &Symbol::new(&f.env, "neg"));
    assert_eq!(neg_pay, Err(Ok(OrbitError::InvalidAmount)));

    let w_msg = f.client.preview_withdraw_message(&2, &f.merchant, &0);
    let w_sig = sign_ml_dsa(&f.env, &f.signing_key, &w_msg);
    let zero_withdraw = f.client.try_owner_withdraw(&f.merchant, &0, &w_sig);
    assert_eq!(zero_withdraw, Err(Ok(OrbitError::InvalidAmount)));
}

#[test]
fn rejects_invalid_policy_limits() {
    let f = setup();
    let expires = f.env.ledger().timestamp() + 1_000;

    // max_per_tx (300) > daily_limit (200) must be rejected.
    let bad_msg = f
        .client
        .preview_policy_message(&0, &f.agent, &true, &300, &200, &expires);
    let bad_sig = sign_ml_dsa(&f.env, &f.signing_key, &bad_msg);
    let err = f
        .client
        .try_set_agent_policy(&f.agent, &true, &300, &200, &expires, &bad_sig);
    assert_eq!(err, Err(Ok(OrbitError::InvalidLimit)));
    assert_eq!(f.client.get_nonce(), 0);
}

#[test]
fn rejects_deactivated_agent_and_revoked_merchant() {
    let f = setup();

    let m_msg = f.client.preview_merchant_message(&0, &f.merchant, &true);
    let m_sig = sign_ml_dsa(&f.env, &f.signing_key, &m_msg);
    f.client.set_merchant(&f.merchant, &true, &m_sig);

    let expires = f.env.ledger().timestamp() + 1_000;
    let p_msg = f
        .client
        .preview_policy_message(&1, &f.agent, &false, &50, &200, &expires);
    let p_sig = sign_ml_dsa(&f.env, &f.signing_key, &p_msg);
    f.client
        .set_agent_policy(&f.agent, &false, &50, &200, &expires, &p_sig);

    let inactive_err = f
        .client
        .try_agent_pay(&f.agent, &f.merchant, &10, &Symbol::new(&f.env, "off"));
    assert_eq!(inactive_err, Err(Ok(OrbitError::AgentNotAuthorized)));

    // Re-activate agent, then revoke merchant.
    let p2_msg = f
        .client
        .preview_policy_message(&2, &f.agent, &true, &50, &200, &expires);
    let p2_sig = sign_ml_dsa(&f.env, &f.signing_key, &p2_msg);
    f.client
        .set_agent_policy(&f.agent, &true, &50, &200, &expires, &p2_sig);

    let rev_msg = f.client.preview_merchant_message(&3, &f.merchant, &false);
    let rev_sig = sign_ml_dsa(&f.env, &f.signing_key, &rev_msg);
    f.client.set_merchant(&f.merchant, &false, &rev_sig);

    let revoked_err = f
        .client
        .try_agent_pay(&f.agent, &f.merchant, &10, &Symbol::new(&f.env, "rev"));
    assert_eq!(revoked_err, Err(Ok(OrbitError::MerchantNotAllowed)));
}

#[test]
#[should_panic]
fn old_pq_key_rejected_after_rotation() {
    let f = setup();
    let (_new_sk, new_pk) = generate_pq_keypair(&f.env, 88);
    let rot_msg = f.client.preview_rotate_message(&0, &new_pk);
    let rot_sig = sign_ml_dsa(&f.env, &f.signing_key, &rot_msg);
    f.client.rotate_pq_key(&new_pk, &rot_sig);

    // Signing with the old ML-DSA-44 key after rotation must fail verification.
    let pause_msg = f.client.preview_pause_message(&1, &true);
    let stale_sig = sign_ml_dsa(&f.env, &f.signing_key, &pause_msg);
    f.client.set_paused(&true, &stale_sig);
}
