export async function boundedText(request,limit=32768){
  if(Number(request.headers.get("Content-Length"))>limit)return null;
  const reader=request.body?.getReader();
  if(!reader)return "";
  const decoder=new TextDecoder("utf-8",{fatal:true});
  let text="";
  for(;;){
    const {done,value}=await reader.read();
    if(done)return text+decoder.decode();
    limit-=value.byteLength;
    if(limit<0){void reader.cancel().catch(()=>{});return null;}
    text+=decoder.decode(value,{stream:true});
  }
}
