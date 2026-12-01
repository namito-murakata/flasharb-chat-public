const fs=require("fs");
const PHI=1.6180339887, r=(x,n)=>Number(x.toFixed(n===undefined?6:n));
const WETH_USD=1720.95;                       // recorded snapshot
const FEE_FLOOR=35/100;                       // v3+v2 legs, percent
const SLIP=50/100;                            // 50 bps in percent
const GAS_EFFECTIVE=0;                        // sponsored
const thrExact=r(FEE_FLOOR*PHI,6), thrSlip=r((FEE_FLOOR+SLIP)*PHI,6);
const net=(size,thr)=>r(size*(thr-FEE_FLOOR-GAS_EFFECTIVE)/100,6);
const rows=[1,10,91,100].map(s=>({size_weth:s,
  gross_at_threshold_weth:r(s*thrExact/100,6),
  fee_weth:r(s*FEE_FLOOR/100,6),
  gas_weth:GAS_EFFECTIVE,
  net_weth:net(s,thrExact),
  net_usd:r(net(s,thrExact)*WETH_USD,2),
  margin_pct:r((thrExact-FEE_FLOOR)/thrExact*100,3)}));
const out={
  schema:"ZERO_ARBITRAGE_SEPOLIA_PAYMASTER.v1",
  license:"JSSH-2026-0001",
  mode:"JSON_NATIVE",
  purpose:"PIPELINE_VALIDATION_ONLY",
  status:"CONFIGURED_NOT_DEPLOYED",
  execution:"NOT_EXECUTED",
  builder:"audit/build_sepolia_profile.js",
  network:{name:"sepolia",chain_id:11155111,chain_id_status:"STANDARD_TESTNET_ID",
    rpc_url:null,rpc_status:"UNSET_NO_INVENTED_ENDPOINT"},
  gas_sponsorship:{
    model:"ERC4337_PAYMASTER",
    sponsored:true,
    gas_cost_effective:GAS_EFFECTIVE,
    gas_cost_unit:"WETH",
    gas_share_of_cost_pct:0,
    golden_ratio_preserved:true,
    paymaster_address:null,bundler_url:null,entrypoint_address:null,entrypoint_version:"UNKNOWN",
    sponsor_policy:"UNKNOWN",
    note:"sponsored gas removes the gas term; it does not remove swap fees or slippage"},
  golden_ratio_with_zero_gas:{
    phi:PHI,
    fee_floor_pct:FEE_FLOOR,
    slippage_pct:SLIP,
    threshold_exact_phi_pct:thrExact,
    threshold_phi_with_slippage_pct:thrSlip,
    previous_threshold_pct:0.55,
    previous_floor_pct:0.34,
    margin_pct:r((thrExact-FEE_FLOOR)/thrExact*100,3),
    golden_section_margin_pct:r((1-1/PHI)*100,3),
    reading:"gas=0 keeps phi intact; using the measured 0.35 floor the exact gate is 0.566312, not 0.55"},
  net_table_at_threshold:{threshold_pct:thrExact,rows},
  latency_budget:{
    block_time_s:12,
    bundler_poll_s:12,
    inclusion_blocks_min:1,
    inclusion_blocks_max:2,
    expected_settlement_s_min:24,
    expected_settlement_s_max:36,
    config_scan_interval_ms:2000,
    scans_per_settlement_min:12,
    scans_per_settlement_max:18,
    config_deadline_s:30,
    recommended_deadline_s:60,
    decision:"CONFIG_DEADLINE_30S_IS_TOO_TIGHT_FOR_SPONSORED_USEROP",
    note:"a 2s scan loop discovers opportunities 12-18 times faster than a sponsored userOp can settle; every detected spread is stale by the time it lands"},
  blocked_reasons:[
    {id:"NO_TESTNET_LIQUIDITY_VERIFIED",detail:"no verified WETH/USDC pool depth on sepolia"},
    {id:"PAYMASTER_UNSET",detail:"paymaster address, bundler url and sponsor policy are not in any reviewed artifact"},
    {id:"ENTRYPOINT_VERSION_UNKNOWN",detail:"v0.6 vs v0.7 changes userOpHash and paymasterAndData layout"},
    {id:"RECEIVER_NOT_DEPLOYED",detail:"no receiver contract in any reviewed artifact"},
    {id:"NO_PROFIT_EXPECTED",detail:"testnet arbitrage validates the pipeline only; phi economics cannot be proven there"},
    {id:"AAVE_MARKET_UNVERIFIED",detail:"sepolia aave v3 market presence and flash loan liquidity not verified"}
  ],
  verification_required:[
    "VERIFY_SEPOLIA_CHAIN_ID_11155111",
    "VERIFY_ENTRYPOINT_VERSION_AND_ADDRESS",
    "VERIFY_PAYMASTER_ADDRESS_AND_DEPOSIT",
    "VERIFY_BUNDLER_ENDPOINT",
    "VERIFY_ACCOUNT_NONCE_KEY",
    "VERIFY_CALLDATA_AND_CALL_GAS_LIMIT",
    "VERIFY_AAVE_POOL_AND_FLASHLOAN_CALLBACK",
    "VERIFY_POOL_LIQUIDITY_ON_TESTNET"
  ],
  guards:{
    dry_run:true,
    human_approval:"REQUIRED",
    broadcast:"DISABLED",
    abort_if_net_profit_lte_zero:true,
    abort_if_paymaster_rejects:true,
    abort_if_deadline_under_3_blocks:true,
    max_fee_per_gas_required_by_entrypoint:true,
    gas_ceiling_gwei:"NOT_APPLICABLE_SPONSORED"
  },
  unknowns:[
    "paymaster address and sponsorship policy",
    "bundler endpoint and inclusion behaviour",
    "entrypoint version",
    "sepolia aave market and liquidity",
    "sepolia dex pools and depth",
    "receiver deployment",
    "actual sponsored inclusion time"
  ],
  next_action:[
    "fix gate at 0.566312% for exact phi with sponsored gas",
    "raise deadline to 60s (3+ blocks) for sponsored userOp",
    "verify entrypoint version before writing any userOp",
    "confirm paymaster policy covers the receiver call",
    "treat sepolia results as pipeline evidence only, never as profit proof"
  ]
};
fs.writeFileSync("ZERO_ARBITRAGE_SEPOLIA_PAYMASTER.json",JSON.stringify(out,null,2)+"\n");
console.log("WROTE ZERO_ARBITRAGE_SEPOLIA_PAYMASTER.json");
