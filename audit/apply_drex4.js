const fs=require("fs");
const crypto=require("crypto");
const t=process.argv[2]||"/root/.SyStEm.js";
const h=b=>crypto.createHash("sha256")
  .update(b).digest("hex");
if(!fs.existsSync(t)){
  console.error("TARGET_NOT_FOUND "+t);process.exit(1);
}
const mode=fs.statSync(t).mode&0o7777;
const orig=fs.readFileSync(t);
let s=orig.toString("utf8");
if(s.indexOf("DREX_ADVISORY_GATE.v1")>=0){
  console.log("ALREADY_APPLIED "+h(orig));
  process.exit(0);
}
const A="function execute(command) {";
const S="  switch (input.toLowerCase()) {";
const K1="quick|json(";
const K2="quick|drex(?:\\s+.*)?|json(";
for(const x of [A,S,K1]){
  const n=s.split(x).length-1;
  if(n!==1){console.error("ANCHOR="+n);process.exit(2);}
}
const B=`/* DREX_ADVISORY_GATE.v1 ADVISORY_ONLY */
function drexAssist(query) {
  const qb = typeof query === "string"
    ? query.length : 0;
  const base = Object.freeze({
    schema: "DREX_ADVISOR_RESPONSE.v1",
    authority: "ADVISORY_ONLY",
    probability_is_evidence: false,
    decision: null,
    status: "UNKNOWN",
    reason: "DREX_ENDPOINT_NOT_CONFIGURED",
    query_bytes: qb,
    execution: "NOT_EXECUTED"
  });
  try {
    const ep = process.env.DREX_ENDPOINT;
    if (typeof ep !== "string") return base;
    if (!ep.trim()) return base;
    const req = Number(
      process.env.DREX_TIMEOUT_MS);
    const to = Number.isFinite(req) && req > 0
      ? Math.min(req, 5000) : 1500;
    return Object.freeze({
      ...base,
      reason: "DREX_CONNECTION_NOT_IMPLEMENTED",
      endpoint_configured: true,
      timeout_ms: to
    });
  } catch (_) {
    return base;
  }
}

`;
const C=`
  if (/^drex(?:\\s|$)/i.test(input)) {
    console.log(JSON.stringify(
      drexAssist(input.replace(/^drex\\s*/i,"")
        .trim()), null, 2));
    return true;
  }

`;
const w=t+".bak."+Date.now();
fs.writeFileSync(w,orig,{mode:mode});
if(h(fs.readFileSync(w))!==h(orig)){
  console.error("BACKUP_FAILED");process.exit(3);
}
s=s.replace(K1,K2);
s=s.replace(A,B+A);
s=s.replace(S,C+S);
try{
  fs.writeFileSync(t,s,{mode:mode});
}catch(e){
  fs.writeFileSync("/tmp/drex_new.js",s);
  console.error("WRITE_DENIED saved=/tmp/drex_new.js");
  process.exit(4);
}
console.log("APPLIED "+h(fs.readFileSync(t)));
console.log("BACKUP "+w);
