const fs=require("fs");
const inp=JSON.parse(fs.readFileSync("ZERO_WALLET_INPUTS.json","utf8"));
inp.sepolia.gas_sponsorship.entrypoint_candidates={
  "v0.6":"0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789",
  "v0.7":"0x0000000071727De22E5E9d8BAf0edAc6f37da032"
};
inp.sepolia.gas_sponsorship.entrypoint_candidates_verified={
  "v0.6":{code_hex_chars:47380,is_contract:true,chain_id:11155111},
  "v0.7":{code_hex_chars:32072,is_contract:true,chain_id:11155111}
};
inp.notes.entrypoint_candidates="both are contracts on sepolia; version selection (v0.6 vs v0.7) still pending owner decision";
fs.writeFileSync("ZERO_WALLET_INPUTS.json",JSON.stringify(inp,null,2)+"\n");
console.log("input updated: entrypoint candidates verified");
const f="audit/build_deploy.js";let s=fs.readFileSync(f,"utf8");
const old='net_table_at_threshold:S.net_table_at_threshold,latency_budget:S.latency_budget,pool_verified_note:';
const neu='net_table_at_threshold:S.net_table_at_threshold,latency_budget:S.latency_budget,ep_candidates_note:"entrypoint v0.6 (0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789) and v0.7 (0x0000000071727De22E5E9d8BAf0edAc6f37da032) are both contracts on sepolia; version selection pending",pool_verified_note:';
if(!s.includes(old)) throw new Error("anchor miss");
s=s.replace(old,neu);
fs.writeFileSync(f,s);
console.log("builder patched: ep_candidates_note");
