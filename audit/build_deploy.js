const fs=require("fs"), cp=require("crypto");
const H=b=>cp.createHash("sha256").update(b).digest("hex");
const R=f=>JSON.parse(fs.readFileSync(f,"utf8"));
const FILES=["FLASH_ARBITRAGE.json","ZERO_FLASH_ARBITRAGE.computed.json","ZERO_ARBITRAGE_SEPOLIA_PAYMASTER.json","ZERO_WALLET_REGISTRY.json","ZERO_WALLET_INPUTS.json"];
const [A,C,S,W,I]=FILES.map(R);
// owner-supplied public inputs (addresses only; no key material)
function cleanAddr(v){if(typeof v!="string")return v;if(/^0x[0-9a-fA-F]{40}$/.test(v))return v;return null;}
if(I.sepolia&&I.sepolia.network){S.network=Object.assign({},S.network,I.sepolia.network);}
if(I.sepolia&&I.sepolia.gas_sponsorship){S.gas_sponsorship=Object.assign({},S.gas_sponsorship,I.sepolia.gas_sponsorship);}
if(I.ethereum&&I.ethereum.aave_v3){A.profiles.ethereum_aave=Object.assign({},A.profiles.ethereum_aave,{aave_v3_pool_address:I.ethereum.aave_v3.pool_address,aave_v3_pool_verification:I.ethereum.aave_v3.verification});}
if(Array.isArray(I.wallets)){const by=new Map(I.wallets.map(x=>[x.name,cleanAddr(x.address)]));W.chains=W.chains.map(c=>by.has(c.name)?Object.assign({},c,{address:by.get(c.name)}):c);}

const UNRE=/^(UNKNOWN|UNVERIFIED|UNSET)/;
function norm(v,p){
  if(v===null) return {value:null,state:"UNRESOLVED",needed:"RPC_OR_OWNER_INPUT",ref:p};
  if(typeof v==="string"){
    if(UNRE.test(v)) return {value:null,state:"UNRESOLVED",original:v,needed:"RPC_OR_OWNER_INPUT",ref:p};
    return v;
  }
  if(Array.isArray(v)) return v.map((x,i)=>norm(x,p+"["+i+"]"));
  if(v&&typeof v==="object"){const o={};for(const k of Object.keys(v))o[k]=norm(v[k],p+"."+k);return o;}
  return v;
}
function scan(v,p,acc){
  if(v&&typeof v==="object"&&!Array.isArray(v)){
    if(v.state==="UNRESOLVED"){acc.push(p);return acc;}
    for(const k of Object.keys(v)) scan(v[k],p+"."+k,acc);
  } else if(Array.isArray(v)) v.forEach((x,i)=>scan(x,p+"["+i+"]",acc));
  return acc;
}
function findNum(o,p,re,acc){
  if(o&&typeof o==="object"&&!Array.isArray(o)){
    for(const k of Object.keys(o)){
      const v=o[k];
      if(typeof v==="number"&&re.test(k)) acc.push({key:p+k,value:v});
      else if(v&&typeof v==="object") findNum(v,p+k+".",re,acc);
    }
  }
  return acc;
}
const sortDeep=v=>Array.isArray(v)?v.map(sortDeep):(v&&typeof v==="object"?Object.keys(v).sort().reduce((o,k)=>(o[k]=sortDeep(v[k]),o),{}):v);
const r=(x,n)=>Number(x.toFixed(n===undefined?6:n));
const PHI=1.6180339887, FEE=0.35, SLIP=50;

const polyGates=findNum(A.profiles.polygon_mev,"polygon_mev.",/(gate|threshold|fire|trigger|min_profit).*(pct|percent)/i,[])
  .concat(findNum(C.polygon,"polygon_econ.",/^(gate|threshold|fire|trigger).*(pct|percent)$/i,[]));
const polyGate=polyGates.length===1
  ? {value:polyGates[0].value,state:"RESOLVED",source:polyGates[0].key}
  : {value:null,state:"UNRESOLVED",original:"MULTIPLE_OR_ZERO_CANDIDATES",candidates:polyGates,needed:"OWNER_PICK"};

const out={
  schema:"ZERO_DEPLOY.v2", license:"JSSH-2026-0001", mode:"JSON_NATIVE", kind:"DEPLOY_MANIFEST",
  status:"BLOCKED_ON_UNRESOLVED_VALUES", execution:"NOT_EXECUTED", on_chain_deployment:"NOT_PERFORMED",
  builder:"audit/build_deploy.js",
  format:{canonical_json:true,key_order:"sorted_ascending",indent:2,newline:"LF",trailing_newline:true,
    rule:"byte-identical across machines; verify with sha256sum -c ZERO_DEPLOY.sha256"},
  inputs:Object.fromEntries(FILES.map(f=>[f,{sha256:H(fs.readFileSync(f)),bytes:fs.statSync(f).size}])),
  authority:{decision:"NONE",human_approval_required:true,automatic_broadcast:false,private_key_disclosure:false},
  value_semantics:{
    number:"computed or recorded value, ready to use",
    object_leaf:"{value,state,needed,ref}; state UNRESOLVED means no value exists yet",
    rule:"no address, pool, nonce or balance is invented"},
  constants:{
    phi:PHI, fee_floor_pct:FEE, gate_exact_phi_pct:r(FEE*PHI,6),
    slippage_bps:SLIP, gate_phi_with_slippage_pct:r((FEE+SLIP/100)*PHI,6),
    gate_phi_with_slippage_formula:"(fee_floor_pct + slippage_bps/100) * phi",
    margin_pct:r((FEE*PHI-FEE)/(FEE*PHI)*100,3), golden_section_margin_pct:r((1-1/PHI)*100,3),
    sponsored_gas_cost:0, aave_premium_bps:C.assumptions.aave_premium_bps,
    weth_usd:C.snapshot.weth_usd, eth_usd:C.snapshot.eth_usd,
    gas_gwei:C.snapshot.gas_gwei, gas_wei:C.snapshot.gas_wei,
    observed_spread_pct:C.snapshot.observed_spread_pct,
    block_time_s:S.latency_budget.block_time_s, scan_interval_ms:S.latency_budget.config_scan_interval_ms,
    deadline_seconds:S.latency_budget.recommended_deadline_s,
    deadline_config_previous_seconds:30, max_slippage_bps:A.guards.max_slippage_bps},
  chains:{
    ethereum:{chain_id:1,chain_id_status:"STANDARD_MAINNET_ID",role:"FLASH_LOAN_AAVE_V3",
      gate_pct:r(FEE*PHI,6), gas_sponsored:false,
      profile:norm(A.profiles.ethereum_aave,"ethereum_aave"),
      economics:norm({breakeven_cost_table:C.ethereum.breakeven_cost_table,
        size_table_at_observed_spread:C.ethereum.size_table_at_observed_spread,
        golden_ratio:C.ethereum.golden_ratio, computed_gap:C.ethereum.computed_gap,
        verdict:C.ethereum.verdict},"ethereum_economics")},
    polygon:{chain_id:137,chain_id_status:"STANDARD_MAINNET_ID",role:"MEV_PRIDE_ROUTER",
      gas_sponsored:false, gate_pct:polyGate,
      profile:norm(A.profiles.polygon_mev,"polygon_mev"),
      economics:norm(C.polygon,"polygon_economics")},
    sepolia:{chain_id:11155111,chain_id_status:"STANDARD_TESTNET_ID",role:"PIPELINE_VALIDATION",
      gate_pct:S.golden_ratio_with_zero_gas.threshold_exact_phi_pct, gas_sponsored:true,
      profile:norm({network:S.network,gas_sponsorship:S.gas_sponsorship,
        golden_ratio_with_zero_gas:S.golden_ratio_with_zero_gas,
        net_table_at_threshold:S.net_table_at_threshold,latency_budget:S.latency_budget,ep_candidates_note:"entrypoint v0.6 (0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789) and v0.7 (0x0000000071727De22E5E9d8BAf0edAc6f37da032) are both contracts on sepolia; version selection pending",pool_verified_note:"owner-supplied aave v3 pool 0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2 returned proxy bytecode on ethereum mainnet (chain_id 1); contract exists, implementation slot 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",rpc_verified_note:"owner-supplied rpc_url returned chain_id 0xaa36a7 (11155111) and block 0xba11b6; endpoint reachable and chain matches sepolia",paymaster_eoa_risk_note:"owner-supplied paymaster_address equals the wallet address; verify it is a contract (code size != 0). An EOA cannot sponsor userOps."},"sepolia")}},
  wallets:norm(W.chains,"wallets"),
  guards:Object.assign({},A.guards,{dry_run:true,broadcast:"DISABLED",human_approval:"REQUIRED",
    deadline_seconds:S.latency_budget.recommended_deadline_s,
    abort_if_net_profit_lte_zero:true,abort_if_paymaster_rejects:true,
    abort_if_deadline_under_3_blocks:true,gas_ceiling_gwei:"NOT_APPLICABLE_WHEN_SPONSORED"}),
  latency:norm(S.latency_budget,"latency"),
  conflicts_left_unresolved:A.reconciliation.conflicts_left_unresolved,
  deploy_plan:[
    {step:1,action:"RESOLVE_UNRESOLVED_LEAVES",state:"PENDING",gate:"every blocking leaf must become a number or address"},
    {step:2,action:"READ_ONLY_RPC_CHECKS",state:"PENDING",gate:"balance, nonce, code size, allowance read only"},
    {step:3,action:"SIMULATE",state:"PENDING",gate:"eth_call simulation must show net_profit > 0"},
    {step:4,action:"HUMAN_APPROVAL",state:"PENDING",gate:"approval token absent"},
    {step:5,action:"SEND",state:"DISABLED",gate:"broadcast off by policy"}],
  next_action:["supply public 0x addresses for ethereum and sepolia",
    "supply paymaster address, bundler url and entrypoint version",
    "supply or resolve aave v3 pool address and receiver",
    "run read-only rpc checks before any userOp is built"]
};
out.unresolved=scan(out,"",[]);
out.unresolved_count=out.unresolved.length;
const base=sortDeep(out);
const canonical=H(JSON.stringify(base,null,2));
base.self={canonical_sha256:canonical,
  canonical_rule:"sha256 of this document serialized as sorted keys, indent 2, LF, with this self block removed",
  generation:"node audit/build_deploy.js"};
const txt=JSON.stringify(sortDeep(base),null,2)+"\n";
fs.writeFileSync("ZERO_DEPLOY.json",txt);
const fileHash=H(Buffer.from(txt,"utf8"));
const sidecar=[
  "# ZERO_DEPLOY.json checksum (coreutils format)",
  "# bytes            "+Buffer.byteLength(txt),
  "# lines            "+txt.split("\n").length,
  "# canonical_sha256 "+canonical,
  "# verify_file      sha256sum -c ZERO_DEPLOY.sha256",
  "# canonical_check  rerun: node audit/build_deploy.js",
  fileHash+"  ZERO_DEPLOY.json",
  ""
].join("\n");
fs.writeFileSync("ZERO_DEPLOY.sha256",sidecar);
console.log("schema            = "+JSON.parse(txt).schema);
console.log("file_sha256       = "+fileHash);
console.log("canonical_sha256  = "+canonical);
console.log("bytes             = "+Buffer.byteLength(txt)+"   lines = "+txt.split("\n").length);
console.log("unresolved        = "+out.unresolved_count);
console.log("polygon_gate      = "+JSON.stringify(polyGate));
