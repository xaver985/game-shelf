// Synthetic prices/v3 wire shape. Deliberately no enriched identity, license,
// startsAt or renewal fields. The UUIDs and attribution parameters are fictional.
const money=n=>({amount:n,amountInt:100*n,currency:"CNY"});
export const uid=i=>"0f000000-0000-7000-8000-"+String(i).padStart(12,"0");
export function standard(i,n,at,shop=61){
  return {shop:{id:shop,name:"Store "+shop},price:money(n),regular:money(50),cut:100-2*n,
    voucher:null,storeLow:null,flag:null,drm:[],platforms:[{id:1,name:"Windows"}],
    timestamp:new Date(at-5000).toISOString(),expiry:null,url:"https://itad.link/"+uid(i)+"/?app=sample&via="+at};
}
export function catalogue(ids,at,second=false,complete=false){
  let i=0;
  const make=(id,deals)=>({id,historyLow:{all:null,y1:null,m3:null},deals});
  const rows=ids.slice(0,93).map((id,k)=>{
    const deals=[];
    for(let j=0;j<(k<42?6:5);j++){
      const pair=k<8&&j>=2||k>=8&&k<10&&j>=2&&j<4;
      const triple=k===10&&j>=2&&j<5;
      const shop=j===0&&k<86?61:j===1&&k<36?16:triple?37:101+(k+(pair?j-j%2:j))%25;
      const n=second&&i<37?(i%2?29:20):25;
      const o=standard(++i,n,at,shop);
      if(shop!==61&&i!==507)o.drm=pair&&j%2?[{id:2,name:"GOG"}]:[{id:1,name:"Steam"}];
      if(shop===16||k>=70&&k<85&&j===2)o.platforms=[];
      deals.push(o);
    }
    return make(id,second?deals.reverse():deals);
  });
  if(complete)for(const id of ids.slice(93))rows.push(make(id,[]));
  return second?rows.reverse():rows;
}
