#!/usr/bin/env node
'use strict';
/* DREX_3POINT_APPLY.v1 (idempotent, backup-first) */
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const t=path.resolve(process.argv[2]||'/root/.SyStEm.js');
const h=b=>crypto.createHash('sha256').update(b).digest('hex');
const j=o=>console.log(JSON.stringify(o,null,2));
if(!fs.existsSync(t)){console.error('TARGET_NOT_FOUND '+t);process.exit(1);}
const o=fs.readFileSync(t),s=o.toString('utf8');
if(s.indexOf('DREX_ADVISORY_GATE.v1')>=0){j({status:'ALREADY_APPLIED',target:t,sha256:h(o)});process.exit(0);}
const A1='function execute(command) {\n  let input = command.trim();';
const A2="  if (/^json(?:\\s|$)/i.test(input)) {\n    jsonNativeCommand(input.replace(/^json\\s*/i, ''));\n    return true;\n  }\n";
const A3='  const known = /^(?:help|status|native|inspect|build|load|proc|quick|json(?:\\s+.*)?|\\.exit)$/i;';
const B=`/* DREX_ADVISORY_GATE.v1 — ADVISORY_ONLY / 事実・証拠・監査判決へ昇格しない */
function drexAssist(query) {
  const base = Object.freeze({
    schema: 'DREX_ADVISOR_RESPONSE.v1',
    authority: 'ADVISORY_ONLY',
    probability_is_evidence: false,
    decision: null,
    status: 'UNKNOWN',
    reason: 'DREX_ENDPOINT_NOT_CONFIGURED',
    query_bytes: typeof query === 'string' ? query.length : 0,
    execution: 'NOT_EXECUTED'
  });

  try {
    const endpoint = process.env.DREX_ENDPOINT;
    if (typeof endpoint !== 'string' || !endpoint.trim()) return base;

    const requested = Number(process.env.DREX_TIMEOUT_MS);
    const timeout = Number.isFinite(requested) && requested > 0
      ? Math.min(requested, 5000)
      : 1500;

    return Object.freeze({
      ...base,
      reason: 'DREX_CONNECTION_NOT_IMPLEMENTED',
      endpoint_configured: true,
      timeout_ms: timeout
    });
  } catch (_) {
    return base;
  }
}

`;
const C="\n  if (/^drex(?:\\s|$)/i.test(input)) {\n    console.log(JSON.stringify(\n      drexAssist(input.replace(/^drex\\s*/i, '').trim()), null, 2\n    ));\n    return true;\n  }\n";
for(const [k,a] of [['execute',A1],['json',A2],['known',A3]]){const n=s.split(a).length-1;if(n!==1){console.error('ANCHOR_'+k+'_COUNT='+n+' (expected 1)');process.exit(2);}}
const out=s.replace(A1,B+A1).replace(A2,A2+C).replace(A3,A3.replace('quick|json','quick|drex(?:\\s+.*)?|json'));
const ts=new Date().toISOString().replace(/[-:TZ.]/g,'').slice(0,14),mode=fs.statSync(t).mode&0o7777;
const bak=t+'.bak.'+ts;
fs.copyFileSync(t,bak);fs.chmodSync(bak,mode);
const tmp=t+'.tmp-'+process.pid;
fs.writeFileSync(tmp,out,{mode});fs.renameSync(tmp,t);
j({status:'APPLIED',target:t,backup:bak,before:h(o),after:h(fs.readFileSync(t)),lines:out.split('\n').length});
