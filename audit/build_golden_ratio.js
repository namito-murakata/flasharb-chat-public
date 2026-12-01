const fs=require("fs"), cp=require("crypto");
const PHI=1.6180339887;
const G=x=>{if(x===0)return 0;if(x>0)return x*PHI;if(x<0)return -Math.abs(x)*PHI;return null;};
const Ginv=x=>{if(x===0)return 0;if(x>0)return x/PHI;if(x<0)return -Math.abs(x)/PHI;return null;};
const r=(x,n)=>Number(x.toFixed(n===undefined?6:n));
const round6=x=>r(x,6);
const H=b=>cp.createHash("sha256").update(b).digest("hex");
const sortDeep=v=>Array.isArray(v)?v.map(sortDeep):(v&&typeof v==="object"?Object.keys(v).sort().reduce((o,k)=>(o[k]=sortDeep(v[k]),o),{}):v);

// numeric inputs collected from reviewed artifacts (no invented values)
const inputs=[
 {name:"observed_spread_pct",value:0.195485,unit:"percent",source:"ZERO_FLASH_ARBITRAGE.computed snapshot",category:"market"},
 {name:"gate_exact_phi_pct",value:0.566312,unit:"percent",source:"ZERO_DEPLOY constants (0.35*phi)",category:"gate"},
 {name:"fee_floor_v3v2_pct",value:0.35,unit:"percent",source:"ZERO_FLASH_ARBITRAGE.computed assumptions",category:"cost"},
 {name:"slippage_bps_pct",value:0.50,unit:"percent",source:"ZERO_FLASH_ARBITRAGE.computed assumptions",category:"cost"},
 {name:"breakeven_v3v2_no_slip_pct",value:0.40,unit:"percent",source:"ZERO_FLASH_ARBITRAGE.computed breakeven table",category:"breakeven"},
 {name:"breakeven_v3v2_with_slip_pct",value:0.90,unit:"percent",source:"ZERO_FLASH_ARBITRAGE.computed breakeven table",category:"breakeven"},
 {name:"breakeven_v3v3_with_slip_pct",value:0.65,unit:"percent",source:"ZERO_FLASH_ARBITRAGE.computed breakeven table",category:"breakeven"},
 {name:"breakeven_v2v2_with_slip_pct",value:1.15,unit:"percent",source:"ZERO_FLASH_ARBITRAGE.computed breakeven table",category:"breakeven"},
 {name:"net_profit_91weth_at_observed_spread",value:-0.140609,unit:"WETH",source:"ZERO_FLASH_ARBITRAGE.computed computed_gap (91 WETH)",category:"profit"},
 {name:"net_profit_91weth_at_gate",value:0.196844,unit:"WETH",source:"ZERO_DEPLOY net table (91 WETH @ 0.566312)",category:"profit"},
 {name:"net_profit_1weth_at_observed_spread",value:-0.001545,unit:"WETH",source:"ZERO_FLASH_ARBITRAGE.computed size table",category:"profit"},
 {name:"net_profit_100weth_at_observed_spread",value:-0.154515,unit:"WETH",source:"ZERO_FLASH_ARBITRAGE.computed size table",category:"profit"},
 {name:"gas_cost_weth_at_91",value:0.000052669,unit:"WETH",source:"ZERO_FLASH_ARBITRAGE.computed snapshot (0.117 gwei)",category:"cost"},
 {name:"gas_cost_pol_30gwei",value:0.024,unit:"POL",source:"ZERO_FLASH_ARBITRAGE.computed polygon gas_in_pol",category:"cost"},
 {name:"gas_cost_pol_100gwei",value:0.08,unit:"POL",source:"ZERO_FLASH_ARBITRAGE.computed polygon gas_in_pol",category:"cost"},
 {name:"loan_ratio_pct",value:0.15,unit:"percent",source:"ZERO_FLASH_ARBITRAGE.computed polygon loan_sizing",category:"sizing"},
 {name:"polygon_profit_wpol_usdt_at_0.55_no_slip",value:300,unit:"WPOL",source:"ZERO_FLASH_ARBITRAGE.computed polygon pair_economics",category:"profit"},
 {name:"polygon_profit_wpol_usdt_at_0.55_with_slip",value:-450,unit:"WPOL",source:"ZERO_FLASH_ARBITRAGE.computed polygon pair_economics",category:"profit"},
 {name:"polygon_profit_wpol_usdt0_at_0.55",value:-75,unit:"WPOL",source:"ZERO_FLASH_ARBITRAGE.computed polygon pair_economics",category:"profit"},
 {name:"weth_usd",value:1720.95,unit:"USD",source:"ZERO_FLASH_ARBITRAGE.computed snapshot",category:"price"},
 {name:"gas_gwei",value:0.117,unit:"gwei",source:"ZERO_FLASH_ARBITRAGE.computed snapshot",category:"cost"},
 {name:"block_time_s",value:12,unit:"seconds",source:"ZERO_ARBITRAGE_SEPOLIA_PAYMASTER latency_budget",category:"latency"},
 {name:"scan_interval_ms",value:2000,unit:"ms",source:"ZERO_ARBITRAGE_SEPOLIA_PAYMASTER latency_budget",category:"latency"},
 {name:"deadline_seconds",value:60,unit:"seconds",source:"ZERO_DEPLOY guards (recommended)",category:"gate"},
 {name:"max_slippage_bps",value:50,unit:"bps",source:"FLASH_ARBITRAGE guards",category:"cost"}
];

const transformed=inputs.map(x=>({
  name:x.name, value:x.value, unit:x.unit, source:x.source, category:x.category,
  sign:x.value>0?"+":(x.value<0?"-":"0"),
  abs:round6(Math.abs(x.value)),
  golden_ratio_G:round6(G(x.value)),
  inverse_G:round6(Ginv(x.value)),
  note: x.value<0?"negative preserved (loss scaled by phi)":(x.value>0?"positive scaled by phi":"zero maintained")
}));

// 5 unresolved items with golden-ratio candidate evaluation + abyss isolation
const fiveItems=[
 {item:"entrypoint_version",state:"UNRESOLVED",evidence:"Smart Account ABI/implementation unknown",
  golden_ratio_evaluation:"NOT_APPLICABLE_NO_NUMERIC_CANDIDATE",
  abyss_isolation:"QUARANTINED: version (v0.6 vs v0.7) must come from on-chain Smart Account implementation; both candidate addresses are contracts (verified) but selection requires ABI evidence",
  candidates:[
   {version:"v0.6",address:"0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789",code_hex_chars:47380,is_contract:true},
   {version:"v0.7",address:"0x0000000071727De22E5E9d8BAf0edAc6f37da032",code_hex_chars:32072,is_contract:true}
  ]},
 {item:"bundler_url",state:"UNRESOLVED",evidence:"provider connection info unknown",
  golden_ratio_evaluation:"NOT_APPLICABLE_NO_NUMERIC_CANDIDATE",
  abyss_isolation:"QUARANTINED: bundler endpoint must be a real provider URL; no URL can be generated by calculation"},
 {item:"paymaster_address",state:"UNRESOLVED",evidence:"no verified Paymaster contract",
  golden_ratio_evaluation:"NOT_APPLICABLE_NO_NUMERIC_CANDIDATE",
  abyss_isolation:"QUARANTINED: previous value equaled wallet address (EOA, cannot sponsor); a contract address with verified code is required"},
 {item:"receiver_contract",state:"UNRESOLVED",evidence:"no deployed receiver contract",
  golden_ratio_evaluation:"NOT_APPLICABLE_NO_NUMERIC_CANDIDATE",
  abyss_isolation:"QUARANTINED: receiver must be a deployed contract handling executeOperation callback; no address can be generated by calculation"},
 {item:"wallet_public_address",state:"UNRESOLVED",evidence:"local key derivation required",
  golden_ratio_evaluation:"NOT_APPLICABLE_NO_NUMERIC_CANDIDATE",
  abyss_isolation:"QUARANTINED: address must be derived from private key in local env; chat input is not trusted"}
];

// abyss algorithm definition
const abyss={
 name:"ABYSS_ISOLATION",
 rule:"any value whose on-chain existence has not been verified is quarantined as UNRESOLVED, regardless of golden-ratio computation. Calculation never creates on-chain facts.",
 quarantined_count:fiveItems.filter(x=>x.state==="UNRESOLVED").length,
 quarantined:fiveItems.map(x=>x.item)
};

// verdict
const verdict={
 spread:0.195485, gate:0.566312, spread_less_than_gate:true,
 abort_on_net_profit_lte_zero:true,
 net_profit_at_observed_spread_91weth:-0.140609,
 decision:"ABORT",
 reason:"observed spread 0.195485% is below gate 0.566312%; even with negative values preserved and scaled by phi, profit is not confirmed. Golden ratio does not convert a loss into a profit."
};

const out={
 schema:"ZERO_GOLDEN_RATIO.v1", license:"JSSH-2026-0001", mode:"JSON_NATIVE", kind:"GOLDEN_RATIO_CANDIDATE_EVALUATION",
 status:"CALCULATION_ONLY_NO_EXECUTION", execution:"NOT_EXECUTED", on_chain_deployment:"NOT_PERFORMED",
 builder:"audit/build_golden_ratio.js",
 algorithm:{
  name:"GOLDEN_RATIO_SIGN_PRESERVING",
  phi:PHI,
  G:"sign(x)*abs(x)*phi",
  G_inverse:"sign(x)*abs(x)/phi",
  rules:["positive stays positive","negative stays negative","zero stays zero","UNKNOWN is never converted to a number","golden ratio scales magnitude only, never flips sign"]
 },
 abyss_algorithm:abyss,
 transformed_values:transformed,
 candidate_evaluation:fiveItems,
 verdict:verdict,
 plan:[
  {step:1,action:"ENTRYPOINT_VERSION_FROM_SMART_ACCOUNT_ABI",state:"PENDING",gate:"Smart Account implementation evidence"},
  {step:2,action:"FIX_USEROPERATION_FORMAT",state:"PENDING",gate:"entrypoint version selected"},
  {step:3,action:"VERIFY_BUNDLER_COMPATIBILITY",state:"PENDING",gate:"bundler_url provided"},
  {step:4,action:"VERIFY_PAYMASTER_CONTRACT",state:"PENDING",gate:"paymaster_address provided and code size != 0"},
  {step:5,action:"READ_ONLY_RPC_CHECKS",state:"PENDING",gate:"wallet address available (local derivation)"},
  {step:6,action:"SIMULATE",state:"PENDING",gate:"eth_call net_profit > 0"},
  {step:7,action:"HUMAN_APPROVAL",state:"PENDING",gate:"approval token"},
  {step:8,action:"SEND",state:"DISABLED",gate:"broadcast off by policy"}
 ],
 next_action:[
  "select entrypoint version from Smart Account ABI",
  "fix UserOperation format accordingly",
  "verify bundler compatibility",
  "verify paymaster contract existence",
  "keep ABORT until observed spread >= 0.566312%"
 ]
};
const base=sortDeep(out);
const txt=JSON.stringify(base,null,2)+"\n";
fs.writeFileSync("ZERO_GOLDEN_RATIO.json",txt);
console.log("WROTE ZERO_GOLDEN_RATIO.json  bytes="+txt.length+"  values="+transformed.length+"  quarantined="+abyss.quarantined_count);
console.log("sample transforms:");
transformed.filter(x=>x.name.includes("net_profit")||x.name==="observed_spread_pct"||x.name==="gate_exact_phi_pct").forEach(x=>console.log("  "+x.name.padEnd(40)+" in="+x.value+"  G="+x.golden_ratio_G+"  Ginv="+x.inverse_G));
console.log("canonical_sha256 (unsorted input) ="+H(txt));
