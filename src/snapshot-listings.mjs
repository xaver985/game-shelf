// Read-only projection of authenticated v1 runs. A link is an observation
// key, never an edition, a seller SKU, an entitlement or a checkout claim.
import {discount} from "./snapshot-compare.mjs";
import {evidenceKey,selectDays} from "./snapshot-days.mjs";

// Match the raw spelling first. URL parsing alone silently normalizes dot
// segments, whitespace, escapes in hosts and explicit default ports.
const path=/^https:\/\/itad\.link\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/?(?:\?[a-z0-9._~!$&'()*+,;=:@/?%-]+)?$/i;
export function itadLinkProduct(url){
  if(typeof url!=="string"||/[\s\\#]|%(?![0-9a-f]{2})|%(?:0.|1.|7f)/i.test(url))return null;
  const match=path.exec(url);
  return match?match[1].toLowerCase():null;
}

const key=JSON.stringify;
const sku=o=>[o.editionId,o.productId,o.packageId];
function identity(o){
  const linkProductId=itadLinkProduct(o.url);
  const explicit=o.editionId!==null&&(o.productId!==null||o.packageId!==null);
  // Preserve typed, provider-supplied fields on the offer. Even a complete
  // SKU cannot rescue an unexpected link format in this optional view.
  const source=linkProductId?"itad_link":explicit&&o.url===null?"explicit":"unknown";
  return {source,linkProductId};
}

function token(o,id){
  if(id.linkProductId)return id.linkProductId;
  if(id.source==="explicit")return key([o.shopId,...sku(o)]);
  return null;
}

function terms(o){
  return evidenceKey([o.activation,o.platforms,o.license,o.renewal,o.voucher,o.startsAt,o.expiresAt]);
}

function quote(o,end,at){
  if(o.state!=="active")return o.state;
  if(o.expiresAt!==null&&Date.parse(o.expiresAt)<=at)return "expired";
  if(Date.parse(o.reportedAt)>end)return "unconfirmed";
  if(discount(o)==="conflict"||o.regularMinor===0&&o.priceMinor>0)return "conflict";
  return "confirmed";
}

// One index per response. Compare only repeats, using that response's
// finish time to evaluate reporting timestamps. Only the veto survives.
function recordQuote(products,conflicts,row,end,at){
  const {product,gameId,offer}=row;
  if(!product)return;
  const other=products.get(product);
  if(!other){products.set(product,row);return;}
  const first=other.offer;
  if(other.gameId!==gameId||first.shopId!==offer.shopId||first.priceMinor!==offer.priceMinor||
    first.regularMinor!==offer.regularMinor||first.discountPercent!==offer.discountPercent||
    quote(first,end,at)!==quote(offer,end,at)||key(sku(first))!==key(sku(offer))||terms(first)!==terms(offer))
    conflicts.add(product);
  else row.duplicate=true;
}

// Index all sellers and games before any display deduplication. A repeated
// link with different price or terms invalidates every occurrence. A second
// URL spelling is retained intact but never counted as a second comparison.
function index(sample,at){
  const {run,end}=sample;
  const rows=[],products=new Map(),conflicts=new Set(),aliases=new Map();
  const games=new Map();
  for(const game of run.prices.games){
    const {gameId,offers}=game;
    games.set(gameId,game.status);
    const apps=key(run.list.byGame.get(gameId).appIds);
    if(!offers.length)rows.push({gameId,offer:null,gameStatus:game.status});
    const seen=new Map();
    for(const offer of offers){
      const full=evidenceKey(offer);
      if(seen.has(full)){seen.get(full).copies++;continue;}
      const id=identity(offer),product=token(offer,id);
      const row={gameId,gameStatus:game.status,apps,offer,identity:id,product,copies:1,
        status:quote(offer,end,at),sku:key(sku(offer)),terms:terms(offer)};
      seen.set(full,row);
      rows.push(row);
      // Conflicting explicit bindings must also veto a well-formed link.
      for(const field of ["productId","packageId"]){
        if(offer[field]===null)continue;
        const alias=key([offer.shopId,field,offer[field]]);
        const prior=aliases.get(alias);
        if(prior&&(prior.product!==product||prior.gameId!==gameId||prior.sku!==row.sku)){
          conflicts.add(product);
          conflicts.add(prior.product);
        }
        aliases.set(alias,row);
      }
      recordQuote(products,conflicts,row,end,at);
    }
  }
  // Other rounds may veto a binding. Never take a price, a missing term
  // or a positive match from them. Real intraday price changes are normal.
  for(const {run:peer,end:peerEnd} of sample.rounds){
    if(peer===run||!peer.prices)continue;
    const quoted=new Map();
    for(const {gameId,offers} of peer.prices.games)for(const o of offers){
      const product=token(o,identity(o)),r=products.get(product);
      recordQuote(quoted,conflicts,{product,gameId,offer:o},peerEnd,peerEnd);
      if(r&&(r.gameId!==gameId||r.offer.shopId!==o.shopId||r.sku!==key(sku(o))||
        r.terms!==terms(o)||r.apps!==key(peer.list.byGame.get(gameId).appIds)))conflicts.add(product);
      for(const field of ["productId","packageId"]){
        if(o[field]===null)continue;
        const bound=aliases.get(key([o.shopId,field,o[field]]));
        if(bound&&(bound.gameId!==gameId||bound.product!==product||bound.sku!==key(sku(o))))
          conflicts.add(bound.product);
      }
    }
  }
  return {rows,products,conflicts,games};
}

function compare(row,current,previous){
  if(!row.product)return "identity_unknown";
  if(current.conflicts.has(row.product))return "identity_conflict";
  if(row.status!=="confirmed")return row.status;
  if(row.duplicate)return "duplicate";
  if(!previous)return "no_previous_sample";
  if(previous.conflicts.has(row.product))return "previous_conflict";
  const old=previous.products.get(row.product);
  if(!old)return previous.games.get(row.gameId)==="missing"?"previous_missing":"unmatched";
  if(old.gameId!==row.gameId||old.offer.shopId!==row.offer.shopId)return "reassigned";
  if(old.apps!==row.apps)return "mapping_changed";
  if(old.sku!==row.sku)return "identity_changed";
  if(old.terms!==row.terms)return "conditions_changed";
  if(old.status!=="confirmed")return "previous_unconfirmed";
  return "observed";
}

// Deliberately no strict comparator fields, price labels, reminders or
// eligibility objects. One weak observation per distinct unambiguous pair.
export function observeListings(sample,prior,at){
  const current=index(sample,at);
  const previous=prior?index(prior,prior.end):null;
  const counts={games:current.games.size,rawOffers:sample.run.prices.coverage.validOffers,
    items:current.rows.length,confirmed:0,conflicts:0,observed:0,lower:0,higher:0,same:0};
  const items=current.rows.map(row=>{
    const {gameId,gameStatus,offer}=row;
    const reason=offer?compare(row,current,previous):gameStatus;
    const status=!offer?gameStatus:reason==="identity_conflict"?"conflict":row.status;
    if(status==="confirmed"&&!row.duplicate)counts.confirmed++;
    if(status==="conflict")counts.conflicts++;
    const old=reason==="observed"?previous.products.get(row.product).offer:null;
    const difference=old?offer.priceMinor-old.priceMinor:null;
    if(old){
      counts.observed++;
      counts[difference===0?"same":difference<0?"lower":"higher"]++;
    }
    return {gameId,gameStatus,offer,identity:row.identity??null,copies:row.copies??0,
      quoteStatus:status,reason,previousListedMinor:old?.priceMinor??null,listedDeltaMinor:difference};
  });
  return {counts,items};
}
// The caller supplies one complete, pinned archive walk for each date.
// Never search backwards for a better retry or use a pending publication.
export function listingSample(day,issued){
  if(!day)return {reason:"outside_window"};
  const {rounds,run:winner,date,recent}=day;
  if(day.conflict)return {reason:"conflict"};
  if(day.unresolved)return {reason:"unregistered"};
  const selected=winner?rounds.find(r=>r.run===winner):recent;
  if(!selected)return {reason:"missing"};
  const {run,end,observed,sequence,candidate}=selected;
  if(!Number.isSafeInteger(sequence)||sequence<1||!!winner!==candidate)return {reason:"unpublished"};
  if(!run.prices||run.status!=="complete"||rounds.some(r=>r.end>issued))return {reason:"incomplete"};
  const {today}=selectDays(run,[],issued);
  const {summary:s,pricesConsistent}=today;
  const library=run.diagnostics.mapping.library;
  if(s.date!==date||!pricesConsistent||s.complete!==candidate||library.requested!==library.mapped||
    s.gaps.some(g=>g!=="prices_incomplete")||!candidate&&!run.prices.coverage.missingGames)
    return {reason:"incomplete"};
  // Reject simultaneous, contradictory observations even on a partial day.
  // Include the membership and source attribution, not just offer counts.
  const signature=r=>evidenceKey([r.prices?.games,[...r.list.byGame??[]],[...r.ownership.evidence??[]]]);
  for(const peer of rounds){
    if(peer===selected)continue;
    if(peer.end===end&&peer.observed===observed){
      if(signature(peer.run)!==signature(run))return {reason:"conflict"};
    }else if(peer.end===end||peer.observed===observed||
      Number.isFinite(peer.observed)&&(peer.end<end)!==(peer.observed<observed))return {reason:"conflict"};
  }
  return {...selected,rounds,date,selection:winner?"official":"latest_partial"};
}
