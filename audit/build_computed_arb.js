const fs=require("fs");
const r=(x,n)=>Number(x.toFixed(n===undefined?6:n));
// --- recorded snapshot (ZERO_ARBITRAGE_DRY_RUN.v3.json, 2026-11-22T21:52:48Z) ---
const SNAP={eth_usd:1721.09,weth_usd:1720.95,gas_gwei:0.117,gas_wei:117042444,observed_spread_pct:0.195485,breakeven_pct_recorded:0.55};
const PREMIUM_BPS=5, SLIP_BPS=50, GAS_ETH={single_swap:150000,flash_loan_single:300000,multi_hop:450000};
const gasEthUsd=u=>SNAP.gas_wei*u/1e18*SNAP.eth_usd;
const premiumWeth=s=>s*PREMIUM_BPS/10000;
const feesWeth=(s,bps)=>s*bps/10000;
const FEES={v3_v3:[5,5],v3_v2:[5,30],v2_v2:[30,30]};
const bePct=(bps,slip)=>r((PREMIUM_BPS+bps+slip)/100,6);
const beTable=Object.entries(FEES).map(([k,v])=>({scenario:k,leg_fees_bps:v,fee_total_bps:v[0]+v[1],breakeven_without_slippage_pct:bePct(v[0]+v[1],0),breakeven_with_slippage_pct:bePct(v[0]+v[1],SLIP_BPS)}));
const sizes=[1,10,91,100,1000,50000];
const sizeTable=sizes.map(s=>{
  const gross=s*SNAP.observed_spread_pct/100, prem=premiumWeth(s), fee=feesWeth(s,35), gas=gasEthUsd(GAS_ETH.multi_hop)/SNAP.eth_usd, slip=s*SLIP_BPS/10000;
  return {size_weth:s,size_usd:r(s*SNAP.weth_usd,2),gross_weth:r(gross),premium_weth:r(prem),fees_v3_v2_weth:r(fee),gas_weth:r(gas),slippage_50bps_weth:r(slip),
    net_no_slippage_weth:r(gross-prem-fee-gas),net_with_slippage_weth:r(gross-prem-fee-gas-slip),
    net_no_slippage_usd:r((gross-prem-fee-gas)*SNAP.weth_usd,2),net_with_slippage_usd:r((gross-prem-fee-gas-slip)*SNAP.weth_usd,2)};
});
const at91=sizeTable.find(x=>x.size_weth===91), at50k=sizeTable.find(x=>x.size_weth===50000);
// --- polygon (MEV_PRIDE.json constants; POL price unknown so gas stays in POL) ---
const POL_GAS_LIMIT=800000, POL_GWEI_NORMAL=30, POL_GWEI_SPIKE=100;
const polGas=g=>r(POL_GAS_LIMIT*g/1e9,9);
const polyPairs={
  WPOL_USDC:{legs_bps:[5,30],fire:0.55,enabled:true},
  WETH_USDC:{legs_bps:[5,30],fire:0.55,enabled:true},
  WPOL_USDT:{legs_bps:[30,30],fire:0.55,enabled:false}
};
const refLoan=150000;
const polyTable=Object.entries(polyPairs).map(([k,v])=>{
  const fee=v.legs_bps[0]+v.legs_bps[1];
  const grossAt=t=>r(refLoan*t/100,4);
  return {pair:k,enabled:v.enabled,fee_total_bps:fee,
    breakeven_no_slippage_pct:r(fee/100,4),breakeven_with_slippage_pct:r((fee+SLIP_BPS)/100,4),
    fire_threshold_pct:v.fire,
    fires_above_breakeven_without_slippage:v.fire>fee/100,
    fires_above_breakeven_with_slippage:v.fire>(fee+SLIP_BPS)/100,
    gross_at_fire_wpol:grossAt(v.fire),fees_wpol:r(refLoan*fee/10000,4),
    net_at_fire_no_slippage_wpol:r(refLoan*v.fire/100-refLoan*fee/10000,4),
    net_at_fire_with_slippage_wpol:r(refLoan*v.fire/100-refLoan*fee/10000-refLoan*SLIP_BPS/10000,4)};
});
const out={
  schema:"ZERO_FLASH_ARBITRAGE.v4.computed",
  license:"JSSH-2026-0001",
  mode:"JSON_NATIVE",
  status:"COMPUTED_FROM_RECORDED_SNAPSHOT",
  execution:"NOT_EXECUTED",
  builder:"audit/build_computed_arb.js",
  authority:{decision:"HUMAN",human_approval_required:true,private_key_disclosure:false,automatic_broadcast:false},
  snapshot:{source:"ZERO_ARBITRAGE_DRY_RUN.v3.json",created_utc:"2026-11-22T21:52:48Z",...SNAP,
    note:"all computed values below are arithmetic on these recorded constants, not live market data"},
  assumptions:{
    aave_premium_bps:PREMIUM_BPS,premium_source:"zero_arbitrage_dry_run.py FLASH_LOAN_FEE_BPS",
    slippage_bps:SLIP_BPS,slippage_source:"ZERO_ARBITRAGE_DRY_RUN slippage.max_slippage_bps",
    fee_tiers_bps:{uniswap_v3_500:5,quickswap_v2:30,sushiswap_v2:30},fee_unit:"hundredths_of_bip_assumed",
    gas_units:GAS_ETH,reference_legs:"v3_v2 = 0.05% + 0.30%",
    pol_price:"UNPRICED_NO_SOURCE",polygon_gas_units:POL_GAS_LIMIT
  },
  ethereum:{
    profile:"ETHEREUM_AAVE_FLASH_LOAN",
    breakeven_cost_table:beTable,
    recorded_breakeven_pct:SNAP.breakeven_pct_recorded,
    golden_ratio:{
      phi:1.6180339887,
      fire_threshold_pct:0.55,
      fee_floor_pct:r(35/100,4),
      ratio_actual:r(0.55/(35/100),6),
      ratio_against_0_34:r(0.55/0.34,6),
      phi_error_actual_pct:r(Math.abs(0.55/(35/100)-1.6180339887)/1.6180339887*100,3),
      phi_error_against_0_34_pct:r(Math.abs(0.55/0.34-1.6180339887)/1.6180339887*100,3),
      margin_above_cost_pct:r((0.55-0.35)/0.55*100,3),
      golden_section_margin_pct:r((1-1/1.6180339887)*100,3),
      threshold_to_preserve_phi_with_slippage:r((0.35+SLIP_BPS/100)*1.6180339887,4),
      gas_cost_pct_of_threshold:r(0.000052669/0.55*100,6),
      slippage_zero_required_for_exact_phi:true,
      note:"the phi structure holds against a 0.34% cost floor; with the measured 0.35% it is 1.571 and the margin is 36.4% not 38.2%"
    },
    computed_gap:{
      recorded_vs_no_slippage_v3_v2:"recorded 0.55% omits swap fees; v3_v2 without slippage is 0.40%",
      recorded_vs_with_slippage_v3_v2:"with 50bps slippage v3_v2 becomes 0.90%, i.e. 0.35pt above the recorded 0.55%"},
    size_table_at_observed_spread:sizeTable,
    selected:{
      observed_spread_pct:SNAP.observed_spread_pct,
      size_91_weth:at91,
      size_50000_weth:at50k,
      capital_implied_50000_weth_usd:r(50000*SNAP.weth_usd,2),
      premium_50000_weth:r(premiumWeth(50000),6),
      premium_50000_weth_usd:r(premiumWeth(50000)*SNAP.weth_usd,2)},
    verdict:{profitable_without_slippage_at_observed_spread:at91.net_no_slippage_usd>0,
      profitable_with_50bps_slippage_at_observed_spread:at91.net_with_slippage_usd>0,
      observed_spread_clears_computed_breakeven:r(SNAP.observed_spread_pct,6)>r(beTable.find(x=>x.scenario==="v3_v2").breakeven_with_slippage_pct,6),
      required_spread_no_slippage_pct:beTable.find(x=>x.scenario==="v3_v2").breakeven_without_slippage_pct,
      required_spread_with_slippage_pct:beTable.find(x=>x.scenario==="v3_v2").breakeven_with_slippage_pct,
      gross_spread_vs_fee_total:{observed_spread_pct:SNAP.observed_spread_pct,fee_total_pct:r(35/100,4),shortfall_pct:r(35/100-SNAP.observed_spread_pct,6)},
      reading:"at the recorded 0.1955% spread the two leg fees alone are 0.35%, so net is negative even with zero slippage; the trade is not executable at recorded data"}
  },
  polygon:{
    profile:"POLYGON_DEX_ARBITRAGE",
    gas_in_pol:{at_normal_30_gwei:polGas(POL_GWEI_NORMAL),at_spike_100_gwei:polGas(POL_GWEI_SPIKE),gas_limit:POL_GAS_LIMIT,
      usd:"UNCOMPUTABLE_WITHOUT_POL_PRICE"},
    pair_economics_at_reference_loan:{reference_loan_wpol:refLoan,rows:polyTable},
    loan_sizing:{
      loan_ratio:0.15,
      if_base_is_loan_max_wmatic:r(0.15*150000,2),
      if_base_is_loan_min_wmatic:r(0.15*1000,2),
      status:"BASE_UNDEFINED_TWO_READINGS_COMPUTED"
    },
    verdicts:{
      wpol_usdt_fires_below_cost:polyTable.find(x=>x.pair==="WPOL_USDT").fires_above_breakeven_without_slippage===false,
      unchanged_pairs_fire_above_cost_without_slippage:polyTable.filter(x=>x.enabled).every(x=>x.fires_above_breakeven_without_slippage),
      unchanged_pairs_fire_above_cost_with_slippage:polyTable.filter(x=>x.enabled).every(x=>x.fires_above_breakeven_with_slippage)
    }
  },
  remains_null:[
    {field:"ethereum.flash_loan.pool_address",why:"not present in any reviewed document",fill:"cast call <aave_pool> 'FLASHLOAN_PREMIUM_TOTAL()(uint128)'"},
    {field:"ethereum.flash_loan.asset_address",why:"mainnet WETH address is in the generator constant; not re-verified on chain",fill:"cast code 0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"},
    {field:"ethereum.flash_loan.receiver_contract",why:"receiver never deployed in any reviewed artifact",fill:"deploy + verify bytecode hash"},
    {field:"polygon.token_decimals",why:"decimals per token not in source",fill:"cast call <token> 'decimals()(uint8)'"},
    {field:"polygon.pool_reserves",why:"requires eth_call to pool slot0/getReserves",fill:"cast call <pool> 'slot0()(...)' / 'getReserves()(...)'"},
    {field:"polygon.pol_price",why:"no price source recorded",fill:"quote POL/USD then multiply gas_in_pol"},
    {field:"live_spread_now",why:"every recorded spread is a historical snapshot",fill:"re-run dry run against live quotes"}
  ],
  next_action:[
    "confirm breakeven policy: 0.55% recorded is fee-free; use 0.90% (v3_v2 + 50bps) for gating",
    "WPOL_USDT stays disabled: its own numbers show 0.55% fire vs 0.60% cost",
    "fill POL price to convert 0.000024 POL into USD",
    "re-verify Aave premium on chain before trusting 5 bps"
  ]
};
fs.writeFileSync("ZERO_FLASH_ARBITRAGE.computed.json",JSON.stringify(out,null,2)+"\n");
console.log("WROTE ZERO_FLASH_ARBITRAGE.computed.json");
