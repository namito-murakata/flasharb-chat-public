const fs=require("fs");
const r=(x,n)=>Number(x.toFixed(n===undefined?6:n));
const U={
 v06:{
  schema:"ZERO_UNSIGNED_USEROP_V06.v1",mode:"JSON_NATIVE",license:"JSSH-2026-0001",
  entrypoint_version:"v0.6",entrypoint_address:"0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789",
  entrypoint_verified:true,user_operation_type:"UserOperation",
  status:"TEMPLATE_UNSIGNED",execution:"NOT_EXECUTED",signature:"0x",
  fields:{
   sender:{value:null,state:"UNRESOLVED",needed:"wallet public address (local derivation)",ref:"wallets[0].address"},
   nonce:{value:null,state:"UNRESOLVED",needed:"eth_getTransactionCount per chain",ref:"wallets[0].nonce"},
   initCode:{value:"0x",state:"RESOLVED",note:"0x if account already deployed; else factory+calldata"},
   callData:{value:null,state:"UNRESOLVED",needed:"arbitrage calldata (receiver contract ABI)",ref:"receiver_contract"},
   callGasLimit:{value:null,state:"UNRESOLVED",needed:"estimation",ref:"gas"},
   verificationGasLimit:{value:null,state:"UNRESOLVED",needed:"estimation",ref:"gas"},
   preVerificationGas:{value:null,state:"UNRESOLVED",needed:"estimation",ref:"gas"},
   maxFeePerGas:{value:null,state:"UNRESOLVED",needed:"even when sponsored, EntryPoint requires it",ref:"gas"},
   maxPriorityFeePerGas:{value:null,state:"UNRESOLVED",needed:"even when sponsored, EntryPoint requires it",ref:"gas"},
   paymasterAndData:{value:null,state:"UNRESOLVED",needed:"paymaster contract address + sponsor policy",ref:"sepolia.gas_sponsorship.paymaster_address"},
   signature:{value:"0x",state:"RESOLVED",note:"unsigned; signing requires HUMAN_APPROVAL"}
  },
  notes:["v0.6 uses separate gas fields","paymasterAndData layout: paymaster(20)+paymasterVerificationGasLimit(16)+paymasterPostOpGasLimit(16)+paymasterData","maxFeePerGas is required even when sponsored"]
 },
 v07:{
  schema:"ZERO_UNSIGNED_USEROP_V07.v1",mode:"JSON_NATIVE",license:"JSSH-2026-0001",
  entrypoint_version:"v0.7",entrypoint_address:"0x0000000071727De22E5E9d8BAf0edAc6f37da032",
  entrypoint_verified:true,user_operation_type:"PackedUserOperation",
  status:"TEMPLATE_UNSIGNED",execution:"NOT_EXECUTED",signature:"0x",
  fields:{
   sender:{value:null,state:"UNRESOLVED",needed:"wallet public address (local derivation)",ref:"wallets[0].address"},
   nonce:{value:null,state:"UNRESOLVED",needed:"eth_getTransactionCount per chain",ref:"wallets[0].nonce"},
   initCode:{value:"0x",state:"RESOLVED",note:"0x if account already deployed; else factory+calldata"},
   callData:{value:null,state:"UNRESOLVED",needed:"arbitrage calldata (receiver contract ABI)",ref:"receiver_contract"},
   accountGasLimits:{value:null,state:"UNRESOLVED",needed:"bytes32: verificationGasLimit<<128 | callGasLimit",ref:"gas"},
   preVerificationGas:{value:null,state:"UNRESOLVED",needed:"estimation",ref:"gas"},
   gasFees:{value:null,state:"UNRESOLVED",needed:"bytes32: maxPriorityFeePerGas<<128 | maxFeePerGas",ref:"gas"},
   paymasterAndData:{value:null,state:"UNRESOLVED",needed:"paymaster(20)+verificationGasLimit(16)+postOpGasLimit(16)+data",ref:"sepolia.gas_sponsorship.paymaster_address"},
   signature:{value:"0x",state:"RESOLVED",note:"unsigned; signing requires HUMAN_APPROVAL"}
  },
  notes:["v0.7 packs gas fields into bytes32","paymasterAndData layout differs from v0.6","maxFeePerGas is required even when sponsored"]
 }
};
for(const [k,v] of Object.entries(U)){
  fs.writeFileSync("ZERO_UNSIGNED_USEROP_"+k.toUpperCase()+".json",JSON.stringify(v,null,2)+"\n");
  console.log("WROTE ZERO_UNSIGNED_USEROP_"+k.toUpperCase()+".json");
}
// summary
const unresolvedFields=Object.values(U.v06.fields).filter(f=>f.state==="UNRESOLVED").length;
console.log("v0.6 unresolved fields:",unresolvedFields,"/",Object.keys(U.v06.fields).length);
console.log("v0.7 unresolved fields:",Object.values(U.v07.fields).filter(f=>f.state==="UNRESOLVED").length,"/",Object.keys(U.v07.fields).length);
