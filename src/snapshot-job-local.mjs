// Shared work journal, provisioned on the first enabled dispatch. The same
// database holds the active revision, work ticket and authenticated history.
// No changes to the six base migrations. No raw profile or provider data.
import {snapshotBlob} from "./snapshot-store.mjs";

const jobs="snapshot_local_jobs",parts="snapshot_local_packets";
const active="(SELECT revision FROM snapshot_active_revision)=?";
// Null means no provider deadline yet. A concurrent receipt may be later
// than the acquisition's own diagnostics, including after a takeover.
const extend="NULLIF(max(coalesce(cooldown,0),coalesce(?,0)),0)";
export const jobSchema=Object.freeze([
  `CREATE TABLE IF NOT EXISTS ${jobs} (
    scope TEXT NOT NULL, archive_day TEXT NOT NULL, ticket TEXT NOT NULL UNIQUE,
    phase TEXT NOT NULL CHECK(phase IN ('running','sealed','waiting','complete','stopped')),
    tries INTEGER NOT NULL CHECK(tries BETWEEN 1 AND 3),
    started INTEGER NOT NULL, finished INTEGER, due INTEGER, cooldown INTEGER,
    outcome TEXT, reason TEXT, restarted INTEGER NOT NULL DEFAULT 0,
    envelope TEXT, blocks INTEGER CHECK(blocks BETWEEN 1 AND 40),
    PRIMARY KEY(scope,archive_day)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS ${parts} (
    ticket TEXT NOT NULL, part INTEGER NOT NULL, payload BLOB NOT NULL,
    PRIMARY KEY(ticket,part)
  ) WITHOUT ROWID`,
  // A takeover can discard only an unsealed draft. For sealed work keep
  // the packet until the history round trip and the outcome agree.
  `CREATE TRIGGER IF NOT EXISTS snapshot_local_release AFTER UPDATE ON ${jobs}
    WHEN NEW.ticket<>OLD.ticket OR NEW.phase IN ('waiting','complete','stopped')
    BEGIN DELETE FROM ${parts} WHERE ticket=OLD.ticket; END`,
  `CREATE TRIGGER IF NOT EXISTS snapshot_local_expire AFTER DELETE ON ${jobs}
    BEGIN DELETE FROM ${parts} WHERE ticket=OLD.ticket; END`
]);

export function scheduleJournal(db,{scopeId,revision}){
  async function write(text,...args){
    const result=await db.prepare(text).bind(...args).run();
    if(!result?.success)throw Error("Journal write unconfirmed");
    return result.meta?.changes===1;
  }
  async function one(text,...args){
    const result=await db.prepare(text).bind(...args).all();
    if(!result?.success||!Array.isArray(result.results)||result.results.length>1)
      throw Error("Journal read unconfirmed");
    return result.results[0];
  }
  async function installed(){
    // A prior setup may have stopped after any individual statement.
    const objects=await one(`SELECT count(*) AS n FROM sqlite_master
      WHERE (type='table' AND name IN (?,?)) OR (type='trigger' AND name IN (?,?))`,
      jobs,parts,"snapshot_local_release","snapshot_local_expire");
    return objects?.n===jobSchema.length;
  }
  async function install(){
    for(const statement of jobSchema)await write(statement);
  }
  async function read(day){
    const row=await one(`SELECT r.revision AS active, date('now','+8 hours') AS today,j.*,
      EXISTS(SELECT 1 FROM ${parts} WHERE ticket=j.ticket AND part=-1) AS has_library,
      (SELECT max(cooldown) FROM ${jobs} WHERE scope=? AND archive_day<=?) AS blocked_until
      FROM snapshot_active_revision r LEFT JOIN ${jobs} j ON j.scope=? AND j.archive_day=?`,
      scopeId,day,scopeId,day);
    if(row?.active!==revision)throw Error("Inactive revision");
    return row;
  }
  // The response belongs to a request admitted under this scope. Even
  // after its lease expires it can only *extend* the provider deadline.
  // A new ticket, a finished packet, or midnight must not discard it.
  async function notice(day,deadline){
    return write(`UPDATE ${jobs} SET cooldown=${extend}
      WHERE scope=? AND archive_day=? AND ${active}`,deadline,scopeId,day,revision);
  }
  async function claim(day,prior,now,until,first){
    // Neither an old delivery nor an out-of-date clock can open a new day.
    const ticket=crypto.randomUUID();
    // The 30-day work window is not a limit on a provider's wait.
    // A late notice may have arrived between inspection and cleanup.
    await write(`DELETE FROM ${jobs} WHERE archive_day<? AND coalesce(cooldown,0)<=?
      AND date('now','+8 hours')=? AND ${active}`,first,now,day,revision);
    const guard=`date('now','+8 hours')=? AND ${active}
      AND NOT EXISTS (SELECT 1 FROM ${jobs} WHERE scope=? AND archive_day<=? AND cooldown>?)`;
    const args=[day,revision,scopeId,day,now];
    const won=prior.ticket===null?
      await write(`INSERT INTO ${jobs} (scope,archive_day,ticket,phase,tries,started,due)
        SELECT ?,?,?,'running',1,?,? WHERE ${guard}
        ON CONFLICT(scope,archive_day) DO NOTHING`,scopeId,day,ticket,now,until,...args):
      await write(`UPDATE ${jobs} SET ticket=?, phase='running',tries=tries+1,
        started=?,finished=NULL,due=?,outcome=NULL,reason=NULL
        WHERE scope=? AND archive_day=? AND ticket=? AND phase=? AND due<=? AND tries<3 AND ${guard}`,
        ticket,now,until,scopeId,day,prior.ticket,prior.phase,now,...args);
    return won?ticket:null;
  }
  async function seal(ticket,pack,started,finished,cooldown,now){
    // Write nothing to the evidence index until *all* encrypted bytes are
    // recoverable. A stale runner cannot seal or add even one more part.
    const predicate=`ticket=? AND phase='running' AND due>? AND ${active}`;
    const chunks=[pack.manifest,...pack.blocks];
    // Optional encrypted library trace. Older tickets have just 0..blocks.
    if(pack.library)chunks.unshift(pack.library);
    for(const [index,data] of chunks.entries()){
      const i=pack.library?index-1:index;
      if(!await write(`INSERT INTO ${parts} (ticket,part,payload)
        SELECT ticket,?,? FROM ${jobs} WHERE ${predicate}`,i,data.buffer,ticket,now(),revision))return false;
    }
    return write(`UPDATE ${jobs} SET phase='sealed',due=NULL,cooldown=${extend},started=?,finished=?,envelope=?,blocks=?
      WHERE ${predicate} AND (SELECT count(*) FROM ${parts} WHERE ticket=?)=?`,
      cooldown,started,finished,pack.envelopeId,pack.blocks.length,ticket,now(),revision,ticket,chunks.length);
  }
  async function restore(row){
    const data=[];
    for(let i=row.has_library?-1:0;i<=row.blocks;i++){
      const piece=await one(`SELECT length(payload) AS size,payload FROM ${parts} p
        JOIN ${jobs} j ON j.ticket=p.ticket
        WHERE j.ticket=? AND j.phase='sealed' AND p.part=? AND ${active}`,row.ticket,i,revision);
      if(!piece)return null;
      data.push(snapshotBlob(piece.payload,piece.size));
    }
    const library=row.has_library?data.shift():null;
    const [manifest,...blocks]=data;
    return {manifest,blocks,envelopeId:row.envelope,library};
  }
  async function settle(row,{phase,outcome,reason,due=null,cooldown=null,restarted=false},now){
    return write(`UPDATE ${jobs} SET phase=?,outcome=?,reason=?,due=?,cooldown=${extend},
      restarted=max(restarted,?),finished=coalesce(finished,?),envelope=NULL,blocks=NULL
      WHERE ticket=? AND phase=? AND ${active}`,phase,outcome,reason,due,cooldown,
      Number(restarted),now,row.ticket,row.phase,revision);
  }
  return {install,installed,read,notice,claim,seal,restore,settle};
}
