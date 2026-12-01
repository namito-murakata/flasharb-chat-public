const https=require("https");
const addrs=process.argv.slice(2);
function post(body){return new Promise((res,rej)=>{const r=https.request({hostname:"ethereum-sepolia-rpc.publicnode.com",path:"/",method:"POST",headers:{"Content-Type":"application/json"}},resp=>{let d="";resp.on("data",c=>d+=c);resp.on("end",()=>res(d));});r.on("error",rej);r.write(body);r.end();});}
(async()=>{
  for(const a of addrs){
    const body=JSON.stringify({jsonrpc:"2.0",method:"eth_getCode",params:[a,"latest"],id:1});
    const raw=await post(body);
    const j=JSON.parse(raw);
    const code=j.result||"0x";
    console.log(a,"-> code_hex_chars:",code.length,"is_contract:",code.length>2);
  }
})();
