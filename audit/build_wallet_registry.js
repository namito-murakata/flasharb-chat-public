const fs=require("fs");
const chains=[
 {name:"ethereum",chain_id:1,role:"MAINNET_FLASH_LOAN",profile:"FLASH_ARBITRAGE.json / ethereum"},
 {name:"sepolia",chain_id:11155111,role:"PIPELINE_VALIDATION_PAYMASTER",profile:"ZERO_ARBITRAGE_SEPOLIA_PAYMASTER.json"}
].map(c=>({
 name:c.name,chain_id:c.chain_id,role:c.role,profile:c.profile,
 registration_status:"REGISTERED_BY_OWNER",
 registration_reported_at:"2026-11-23",
 address:null,
 address_status:"AWAITING_PUBLIC_ADDRESS",
 address_source:"OWNER_PASTE_ONLY",
 balance_native:"UNKNOWN",
 nonce:"UNKNOWN",
 account_type:"UNKNOWN_EOA_OR_ERC4337",
 deployed:"UNKNOWN",
 allowances:"UNKNOWN",
 key_reference:"ENV_VAR_NAME_ONLY"
}));
const out={
 schema:"ZERO_WALLET_REGISTRY.v1",
 license:"JSSH-2026-0001",
 mode:"JSON_NATIVE",
 purpose:"RECORD_WALLET_AND_KEY_REGISTRATION_WITHOUT_SECRETS",
 status:"PARTIAL_AWAITING_PUBLIC_ADDRESS",
 execution:"NOT_EXECUTED",
 key_material_recorded:"NONE",
 secrets_policy:{
  private_key_in_chat:"FORBIDDEN",
  private_key_in_file:"FORBIDDEN",
  mnemonic_in_chat:"FORBIDDEN",
  keystore_password:"FORBIDDEN",
  allowed_in_chat:"public 0x address and env var NAME only",
  allowed_in_project:"env var reference name only, value never committed",
  gitignore:"UNCHANGED_BY_AGENT"
 },
 chains,
 invariants:[
  "same address may exist on both chains; chain_id separates them, never reuse a nonce across chains",
  "a nonce read on ethereum says nothing about the nonce on sepolia",
  "erc4337 userOp nonce is keyed by (sender, key) and is not the transaction nonce",
  "a sponsored userOp still needs maxFeePerGas in the struct"
 ],
 verification_required:[
  "VERIFY_ADDRESS_CHECKSUM",
  "VERIFY_BALANCE_ETHEREUM",
  "VERIFY_BALANCE_SEPOLIA",
  "VERIFY_ACCOUNT_DEPLOYED_OR_COUNTERFACTUAL",
  "VERIFY_ENTRYPOINT_DEPOSIT_IF_AA",
  "VERIFY_NONCE_PER_CHAIN",
  "VERIFY_TOKEN_ALLOWANCES_FOR_RECEIVER",
  "VERIFY_KEY_LOADS_FROM_ENV_WITHOUT_LOGGING"
 ],
 blocked_until_supplied:["public address per chain","key storage location as env var name","account type (EOA or ERC4337)"],
 next_action:[
  "record public addresses, then run read-only RPC balance and nonce checks",
  "confirm whether the sepolia account is an ERC4337 account before any userOp is built",
  "never print, log or commit the key value"
 ]
};
fs.writeFileSync("ZERO_WALLET_REGISTRY.json",JSON.stringify(out,null,2)+"\n");
console.log("WROTE ZERO_WALLET_REGISTRY.json");
