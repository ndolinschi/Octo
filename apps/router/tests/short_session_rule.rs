use octo::auto::ml_composition::compute_cliff_aware_cost_usd;
use octo::auto::ml_composition::{
    evaluate_octo_short_session_rule_v1, n_star_cache_break_even, CacheTtl, CliffCostInput,
    CompactionConfig, EscalationLadderStateMachine, MlRouterSignal, ShortSessionInputs,
    StepTelemetry, CACHE_READ_MULTIPLIER,
};
use octo::history::{
    blended_cost_micros, cache_aware_session_cost_micros, CacheAwareSessionCostInput, ModelPrice,
};

#[test]
fn cache_ttl_write_multipliers_and_n_star() {
    assert!((CacheTtl::FiveMin.cache_write_multiplier() - 1.25).abs() < f64::EPSILON);
    assert!((CacheTtl::OneHour.cache_write_multiplier() - 2.0).abs() < f64::EPSILON);
    let n5 = n_star_cache_break_even(CACHE_READ_MULTIPLIER, 1.25);
    let n1h = n_star_cache_break_even(CACHE_READ_MULTIPLIER, 2.0);
    assert!(n5 > 1.0 && n5 < 2.0);
    assert!(n1h > n5);
}

#[test]
fn min_cache_prefix_blocks_cache_write() {
    for min in [1024, 2048, 4096] {
        let inputs = ShortSessionInputs {
            min_cache_prefix_tokens: min,
            ..Default::default()
        };
        let below = evaluate_octo_short_session_rule_v1(1, min - 1, false, &inputs);
        assert!(!below.cache_write_enabled);
        let at = evaluate_octo_short_session_rule_v1(1, min, false, &inputs);
        assert!(at.cache_write_enabled);
    }
}

#[test]
fn short_session_declared_short_and_turn_six_transition() {
    let inputs = ShortSessionInputs {
        cache_ttl: CacheTtl::OneHour,
        declared_short_task: true,
        expected_turns_hint: Some(3),
        ..Default::default()
    };
    let t5 = evaluate_octo_short_session_rule_v1(5, 10_000, false, &inputs);
    assert!(t5.declared_short);
    assert!(t5.short_1h);
    assert!(!t5.cache_write_enabled);
    let t6 = evaluate_octo_short_session_rule_v1(6, 10_000, false, &inputs);
    assert!(!t6.declared_short);
    assert!(!t6.short_1h);
    assert!(t6.cache_write_enabled);
}

#[test]
fn cliff_cost_plain_when_cache_write_disabled() {
    let with_cache = compute_cliff_aware_cost_usd(&CliffCostInput {
        tier: 1,
        cached_prefix_tokens: 8_000,
        uncached_input_tokens: 500,
        output_tokens: 200,
        reasoning_tokens: 0,
        cliff_tokens: 200_000,
        cache_read_mult: 0.10,
        cliff_in_mult: 2.0,
        cliff_out_mult: 1.5,
        cache_write_enabled: true,
        cache_write_multiplier: 1.25,
        warm_cache: true,
    })
    .0;
    let plain = compute_cliff_aware_cost_usd(&CliffCostInput {
        tier: 1,
        cached_prefix_tokens: 8_000,
        uncached_input_tokens: 500,
        output_tokens: 200,
        reasoning_tokens: 0,
        cliff_tokens: 200_000,
        cache_read_mult: 0.10,
        cliff_in_mult: 2.0,
        cliff_out_mult: 1.5,
        cache_write_enabled: false,
        cache_write_multiplier: 1.25,
        warm_cache: false,
    })
    .0;
    assert!(plain > with_cache);
}

#[test]
fn cache_aware_session_cost_skips_write_penalty_for_short_sessions() {
    let price = ModelPrice {
        input: 3.0,
        cache_read: 0.3,
        cache_write: 3.75,
        output: 15.0,
        billed_as: None,
        rates_complete: true,
    };
    let prefix = 20_000u64;
    let base = CacheAwareSessionCostInput {
        prefix_tokens: prefix,
        new_tokens_per_turn: 400,
        output_tokens_per_turn: 500,
        expected_turns: 1,
        cache_write_multiplier: 2.0,
        cache_read_multiplier: 0.10,
        cache_write_enabled: true,
    };
    let with_one_hour_write = cache_aware_session_cost_micros(&price, &base);
    let without_cache_write = cache_aware_session_cost_micros(
        &price,
        &CacheAwareSessionCostInput {
            cache_write_enabled: false,
            ..base
        },
    );
    assert!(without_cache_write < with_one_hour_write);
    assert!(n_star_cache_break_even(0.10, 2.0) > 2.0);
    let _ = blended_cost_micros(&price, prefix, 500);
}

#[test]
fn layer2_deescalates_on_short_1h() {
    let mut sm =
        EscalationLadderStateMachine::new(Default::default(), CompactionConfig::default(), 5_000);
    let ml_high = MlRouterSignal {
        tier: 2,
        effort: 2,
        exec_mode: 0,
        p_low: 0.1,
        p_mid: 0.5,
        p_high: 0.9,
    };
    let tel = StepTelemetry {
        step_idx: 1,
        tokens_in: 800,
        tokens_out: 100,
        ..Default::default()
    };
    let _ = sm.step(&tel, &ml_high, None);
    assert_eq!(sm.active_main_tier, Some(2));
    let ml_low = MlRouterSignal {
        tier: 0,
        effort: 0,
        exec_mode: 0,
        p_low: 0.95,
        p_mid: 0.2,
        p_high: 0.05,
    };
    let sticky =
        evaluate_octo_short_session_rule_v1(2, 5_000, true, &ShortSessionInputs::default());
    let dec_sticky = sm.step(
        &StepTelemetry { step_idx: 2, ..tel },
        &ml_low,
        Some(&sticky),
    );
    assert_eq!(dec_sticky.tier, 2);
    let short_1h = evaluate_octo_short_session_rule_v1(
        2,
        5_000,
        true,
        &ShortSessionInputs {
            cache_ttl: CacheTtl::OneHour,
            declared_short_task: true,
            expected_turns_hint: Some(3),
            ..Default::default()
        },
    );
    let dec_short = sm.step(
        &StepTelemetry { step_idx: 3, ..tel },
        &ml_low,
        Some(&short_1h),
    );
    assert_eq!(dec_short.tier, 0);
}
