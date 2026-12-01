const fs=require("fs");
const inp=JSON.parse(fs.readFileSync("ZERO_WALLET_INPUTS.json","utf8"));
inp.sepolia.network.rpc_verification={chain_id_hex:"0xaa36a7",chain_id_decimal:11155111,block_number_hex:"0xba11b6",verified:true,verified_at:"2026-11-23",method:"eth_chainId+eth_blockNumber"};
inp.sepolia.network.rpc_status="REACHABLE_CHAIN_ID_11155111_VERIFIED";
fs.writeFileSync("ZERO_WALLET_INPUTS.json",JSON.stringify(inp,null,2)+"\n");
console.log("input updated: rpc_status + rpc_verification");
// patch builder merge: ensure rpc_status merge works (already merges whole network)
const f="audit/build_deploy.js";let s=fs.readFileSync(f,"utf8");
// add rpc verification note to sepolia profile (append to network merge is automatic; add a sibling note field)
const old='net_table_at_threshold:S.net_table_at_threshold,latency_budget:S.latency_budget,paymaster_eoa_risk_note:';
const neu='net_table_at_threshold:S.net_table_at_threshold,latency_budget:S.latency_budget,rpc_verified_note:"owner-supplied rpc_url returned chain_id 0xaa36a7 (11155111) and block 0xba11b6; endpoint reachable and chain matches sepolia",paymaster_eoa_risk_note:';
if(!s.includes(old)) throw new Error("anchor miss");
s=s.replace(old,neu);
fs.writeFileSync(f,s);
console.log("builder patched: rpc_verified_note");
