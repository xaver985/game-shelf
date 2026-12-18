import {normalize,InvalidGameInfo,ProviderError} from "./values.mjs";

const toggle = {type:"boolean"};
const year = {type:"integer",minimum:1900,maximum:2200};
const kinds = ["game","dlc","package","soundtrack","demo"];
export const filterSchema = {
  gamesOnly:{...toggle,description:"Only titles identified as base games. Audio and demo detection also uses titles and tags."},
  excludeDlc:toggle, excludeSoundtracks:toggle, excludeDemos:toggle,
  types:{type:"array",items:{type:"string",enum:kinds},minItems:1,maxItems:kinds.length},
  minScore:{type:"number",minimum:0,maximum:100},
  scoreSource:{type:"string",enum:["Steam","Metascore","Metacritic User Score"],description:"Review source for minScore, defaults to Steam."},
  yearFrom:year,yearTo:year,
  genres:{type:"array",minItems:1,maxItems:10,items:{type:"string",minLength:1,maxLength:64},
    description:"Match any ITAD genre tag, e.g. RPG, Strategy or Action (exact, case-insensitive)."}
};
const list = (a,n,test)=>Array.isArray(a)&&a.length>=1&&a.length<=n&&a.every(test);
export function validateFilters(a) {
  const require = ok=>{if(!ok)throw Error("Invalid arguments");};
  for(const key of ["gamesOnly","excludeDlc","excludeSoundtracks","excludeDemos"])
    require(a[key]===undefined||typeof a[key]==="boolean");
  for(const n of [a.yearFrom,a.yearTo])require(n===undefined||(Number.isInteger(n)&&n>=1900&&n<=2200));
  require(!(a.yearFrom>a.yearTo));
  require(a.minScore===undefined||(Number.isFinite(a.minScore)&&a.minScore>=0&&a.minScore<=100));
  require(a.scoreSource===undefined||filterSchema.scoreSource.enum.includes(a.scoreSource));
  require(a.types===undefined||list(a.types,kinds.length,x=>kinds.includes(x)));
  require(a.genres===undefined||list(a.genres,10,x=>typeof x==="string"&&x.trim().length>0&&x.length<=64));
}

export function needsInfo(a) {
  return Object.keys(filterSchema).some(k=>a[k]!==undefined&&a[k]!==false);
}

function describe(g,source) {
  const tags=Array.isArray(g.tags)?g.tags.filter(x=>typeof x==="string"):[];
  const labels=tags.map(normalize);
  const title=typeof g.title==="string"?normalize(g.title):"";
  const type=typeof g.type==="string"?normalize(g.type):null;
  // A leading word in a game name (e.g. "DLC Quest") is weak evidence.
  // Check the ends of title segments, including parenthesized labels.
  const parts=title.split(/[\[\]():–—-]/).map(s=>s.trim());
  const demo=type==="demo"||labels.includes("demo")||/试玩版?|体验版|試玩版|体験版/.test(title)||
    parts.some(s=>/\b(?:demo(?: version)?|trial version|playtest)$/.test(s));
  const audio=["soundtrack","music"].includes(type)||labels.includes("soundtrack")||
    /原声带?|原聲帶?|サウンドトラック/.test(title)||parts.some(s=>/\b(?:soundtrack|ost|original score)$/.test(s));
  const dlc=type==="dlc"||labels.includes("dlc")||/追加内容/.test(title)||
    parts.some(s=>/\bdlc(?: pack| \d+)?$/.test(s));
  const kind=demo?"demo":audio?"soundtrack":dlc?"dlc":type;
  const review=Array.isArray(g.reviews)?g.reviews.find(r=>typeof r?.source==="string"&&normalize(r.source)===normalize(source)):null;
  const score=Number.isFinite(review?.score)&&review.score>=0&&review.score<=100?review.score:null;
  const releaseYear=typeof g.releaseDate==="string"&&/^\d{4}(?:-|$)/.test(g.releaseDate)?Number(g.releaseDate.slice(0,4)):null;
  return {type:kind,dlc,demo,audio,releaseYear,score,scoreSource:source,tags};
}

function matches(m,a) {
  if ((a.gamesOnly&&m.type!=="game") || (a.excludeDlc&&m.dlc) ||
      (a.excludeSoundtracks&&m.audio) || (a.excludeDemos&&m.demo)) return false;
  if (a.types&&!a.types.includes(m.type)) return false;
  if (a.minScore!==undefined&&(m.score===null||m.score<a.minScore)) return false;
  if ((a.yearFrom!==undefined||a.yearTo!==undefined)&&
      (m.releaseYear===null||m.releaseYear<a.yearFrom||m.releaseYear>a.yearTo)) return false;
  const tags=m.tags.map(normalize);
  return !a.genres || a.genres.some(x=>tags.includes(normalize(x)));
}

// Only inspect the requested window. nextOffset always advances past every
// inspected candidate, even when none pass the metadata filters.
export async function filterOffers(candidates,a,info) {
  const results=[];
  let unavailable=0;
  for(let i=0;i<candidates.length;i+=2){
    const pair=await Promise.all(candidates.slice(i,i+2).map(async item=>{
      let g;
      try {
        g=await info(item.id);
      } catch(e) {
        if(!(e instanceof InvalidGameInfo||e instanceof ProviderError&&e.status===404))throw e;
      }
      if(!g||typeof g.title!=="string"||!g.title.trim()){
        unavailable++;
        return null;
      }
      const m=describe(g,a.scoreSource??"Steam");
      if(!matches(m,a))return null;
      return {...item,title:g.title,type:m.type,releaseYear:m.releaseYear,score:m.score,
        scoreSource:m.scoreSource,tags:m.tags.slice(0,20)};
    }));
    results.push(...pair.filter(Boolean));
  }
  return {results,unavailable};
}
