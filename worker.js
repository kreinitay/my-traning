// Train & Play — small server for accounts + cloud save (Cloudflare Worker + D1).
// Everything that is not /api/... is the normal app (static files).
const J=(o,s=200)=>new Response(JSON.stringify(o),{status:s,headers:{'content-type':'application/json','cache-control':'no-store'}});
const enc=new TextEncoder();
const hex=b=>[...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,'0')).join('');
const rnd=n=>hex(crypto.getRandomValues(new Uint8Array(n)));
async function hashCode(code,salt){const k=await crypto.subtle.importKey('raw',enc.encode(code),'PBKDF2',false,['deriveBits']);
  return hex(await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt:enc.encode(salt),iterations:20000},k,256));}
const okCode=c=>typeof c==='string'&&c.length>=4&&c.length<=20;
const okName=n=>typeof n==='string'&&n.trim().length>=1&&n.trim().length<=24;
let READY=false;
async function setup(db){if(READY)return;await db.batch([
  db.prepare('CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,name TEXT,emoji TEXT,color TEXT,salt TEXT,hash TEXT,admin INTEGER DEFAULT 0,fails INTEGER DEFAULT 0,lock INTEGER DEFAULT 0,created INTEGER,last INTEGER)'),
  db.prepare('CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,uid TEXT,created INTEGER)'),
  db.prepare('CREATE TABLE IF NOT EXISTS data(uid TEXT,k TEXT,v TEXT,at INTEGER,PRIMARY KEY(uid,k))'),
  db.prepare('CREATE TABLE IF NOT EXISTS config(k TEXT PRIMARY KEY,v TEXT)'),
  db.prepare('CREATE TABLE IF NOT EXISTS pub(uid TEXT PRIMARY KEY,v TEXT,at INTEGER)'),
  db.prepare('CREATE TABLE IF NOT EXISTS photos(uid TEXT,id TEXT,v TEXT,at INTEGER,PRIMARY KEY(uid,id))'),
  db.prepare('CREATE TABLE IF NOT EXISTS shares(token TEXT PRIMARY KEY,uid TEXT,at INTEGER)'),
  db.prepare('CREATE TABLE IF NOT EXISTS views(uid TEXT PRIMARY KEY,v TEXT,at INTEGER)'),
  db.prepare('CREATE TABLE IF NOT EXISTS msgs(id INTEGER PRIMARY KEY AUTOINCREMENT,grp TEXT,uid TEXT,name TEXT,emoji TEXT,txt TEXT,at INTEGER)'),
  db.prepare('CREATE TABLE IF NOT EXISTS plans(id TEXT PRIMARY KEY,uid TEXT,name TEXT,v TEXT,at INTEGER)')]);
  for(const q of['ALTER TABLE users ADD COLUMN grp TEXT','ALTER TABLE users ADD COLUMN glabel TEXT','ALTER TABLE users ADD COLUMN rsalt TEXT','ALTER TABLE users ADD COLUMN rhash TEXT','ALTER TABLE sessions ADD COLUMN ua TEXT','ALTER TABLE sessions ADD COLUMN last INTEGER','ALTER TABLE users ADD COLUMN email TEXT','ALTER TABLE users ADD COLUMN bsalt TEXT','ALTER TABLE users ADD COLUMN bhash TEXT','CREATE TABLE IF NOT EXISTS eotp(email TEXT PRIMARY KEY,salt TEXT,hash TEXT,exp INTEGER,tries INTEGER,sent INTEGER)']){try{await db.prepare(q).run();}catch(e){}}
  READY=true;}
const DAY=864e5,SESS_DAYS=180;
async function me(req,db){const t=(req.headers.get('authorization')||'').replace(/^Bearer\s+/,'');if(!t)return null;
  const s=await db.prepare('SELECT u.*,s.created screated,s.last slast FROM sessions s JOIN users u ON u.id=s.uid WHERE s.token=?').bind(t).first();if(!s)return null;
  if(Date.now()-s.screated>SESS_DAYS*DAY){await db.prepare('DELETE FROM sessions WHERE token=?').bind(t).run();return null;}
  if(!s.slast||Date.now()-s.slast>3600e3)await db.prepare('UPDATE sessions SET last=? WHERE token=?').bind(Date.now(),t).run();return {...s,token:t};}
const pub=u=>({id:u.id,name:u.name,emoji:u.emoji||'🙂',color:u.color||'#ff5a36',admin:!!u.admin});
async function newSession(db,uid,ua){const t=rnd(24);await db.prepare('INSERT INTO sessions(token,uid,created,ua,last) VALUES(?,?,?,?,?)').bind(t,uid,Date.now(),String(ua||'').slice(0,120),Date.now()).run();await db.prepare('UPDATE users SET last=? WHERE id=?').bind(Date.now(),uid).run();return t;}
async function api(req,env,path){const db=env.DB;if(!db)return J({error:'no database'},503);await setup(db);const m=req.method,ua=req.headers.get('user-agent')||'';let b={};if(m!=='GET'){try{b=await req.json();}catch(e){b={};}}
  if(path==='/api/ping')return J({ok:true,v:1});
  if(path==='/api/users'&&m==='GET'){const r=await db.prepare('SELECT id,name,emoji,color,admin FROM users ORDER BY created').all();return J({users:r.results.map(pub)});}
  if(path==='/api/register'&&m==='POST'){if(!okName(b.name)||!okCode(b.code))return J({error:'Name 1–24 letters, code 4–20 characters'},400);
    const n=(await db.prepare('SELECT COUNT(*) c FROM users').first()).c;let admin=0;
    if(n===0)admin=1;else{const inv=await db.prepare("SELECT v FROM config WHERE k='invite'").first();if(!inv)return J({error:'The admin has not set an invite code yet'},403);
      const[s,h]=inv.v.split(':');if(!b.invite||await hashCode(String(b.invite),s)!==h)return J({error:'Wrong invite code'},403);}
    const same=await db.prepare('SELECT id FROM users WHERE lower(name)=lower(?)').bind(b.name.trim()).first();if(same)return J({error:'That name is taken'},409);
    const id=rnd(8),salt=rnd(16),hash=await hashCode(b.code,salt);
    await db.prepare('INSERT INTO users(id,name,emoji,color,salt,hash,admin,created,last) VALUES(?,?,?,?,?,?,?,?,?)').bind(id,b.name.trim(),String(b.emoji||'🙂').slice(0,8),String(b.color||'#ff5a36').slice(0,9),salt,hash,admin,Date.now(),Date.now()).run();
    const u=await db.prepare('SELECT * FROM users WHERE id=?').bind(id).first();const rc=rnd(5).toUpperCase(),rs=rnd(16);await db.prepare('UPDATE users SET rsalt=?,rhash=? WHERE id=?').bind(rs,await hashCode(rc,rs),id).run();
    return J({token:await newSession(db,id,ua),user:pub(u),first:!!admin,recovery:rc});}
  if(path==='/api/login'&&m==='POST'){const u=await db.prepare('SELECT * FROM users WHERE id=?').bind(String(b.id||'')).first();if(!u)return J({error:'No such account'},404);
    if(u.lock>Date.now())return J({error:'Too many wrong codes — try again in '+Math.ceil((u.lock-Date.now())/60000)+' min',lock:u.lock},429);
    if(!okCode(b.code)||await hashCode(b.code,u.salt)!==u.hash){const f=u.fails+1,lock=f>=5?Date.now()+10*60000:0;await db.prepare('UPDATE users SET fails=?,lock=? WHERE id=?').bind(f>=5?0:f,lock,u.id).run();
      return J({error:lock?'Too many wrong codes — locked for 10 min':'Wrong code ('+(5-f)+' tries left)'},lock?429:401);}
    await db.prepare('UPDATE users SET fails=0,lock=0 WHERE id=?').bind(u.id).run();return J({token:await newSession(db,u.id,ua),user:pub(u)});}
  if(path==='/api/recover'&&m==='POST'){const u=await db.prepare('SELECT * FROM users WHERE id=?').bind(String(b.id||'')).first();if(!u)return J({error:'No such account'},404);
    if(u.lock>Date.now())return J({error:'Too many wrong tries — wait '+Math.ceil((u.lock-Date.now())/60000)+' min'},429);
    const rc=String(b.recovery||'').trim().toUpperCase(),isBk=!!(u.bhash&&await hashCode(rc,u.bsalt)===u.bhash);if(isBk)await db.prepare('UPDATE users SET bhash=NULL WHERE id=?').bind(u.id).run();if(!isBk&&(!u.rhash||await hashCode(rc,u.rsalt)!==u.rhash)){const f=u.fails+1,lock=f>=5?Date.now()+10*60000:0;await db.prepare('UPDATE users SET fails=?,lock=? WHERE id=?').bind(f>=5?0:f,lock,u.id).run();return J({error:'Wrong recovery code'},401);}
    if(!okCode(b.code))return J({error:'New code: 4–20 characters'},400);const salt=rnd(16),nrc=rnd(5).toUpperCase(),rs=rnd(16);
    await db.prepare('UPDATE users SET salt=?,hash=?,fails=0,lock=0,rsalt=?,rhash=? WHERE id=?').bind(salt,await hashCode(b.code,salt),rs,await hashCode(nrc,rs),u.id).run();await db.prepare('DELETE FROM sessions WHERE uid=?').bind(u.id).run();
    return J({token:await newSession(db,u.id,ua),user:pub(u),recovery:nrc});}
  if(path==='/api/email/start'&&m==='POST'){const em=String(b.email||'').trim().toLowerCase();if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em))return J({error:'Type a real email'},400);
    const old=await db.prepare('SELECT sent FROM eotp WHERE email=?').bind(em).first();if(old&&Date.now()-old.sent<60000)return J({error:'Wait 1 minute before asking again'},429);
    const n=(await db.prepare('SELECT COUNT(*) c FROM users WHERE email=?').bind(em).first()).c;
    if(n>0){if(!env.RESEND_KEY)return J({error:'Email is not set up on the server yet (RESEND_KEY is missing)'},503);const otp=String(100000+(crypto.getRandomValues(new Uint32Array(1))[0]%900000)),salt=rnd(16);
      await db.prepare('INSERT INTO eotp(email,salt,hash,exp,tries,sent) VALUES(?,?,?,?,0,?) ON CONFLICT(email) DO UPDATE SET salt=excluded.salt,hash=excluded.hash,exp=excluded.exp,tries=0,sent=excluded.sent').bind(em,salt,await hashCode(otp,salt),Date.now()+15*60000,Date.now()).run();
      const r=await fetch('https://api.resend.com/emails',{method:'POST',headers:{authorization:'Bearer '+env.RESEND_KEY,'content-type':'application/json'},body:JSON.stringify({from:env.MAIL_FROM||'Train & Play <onboarding@resend.dev>',to:[em],subject:'Your Train & Play code: '+otp,text:'Your code is '+otp+'\n\nIt works for 15 minutes. If you did not ask for it, ignore this email.'})});
      if(!r.ok)return J({error:'Could not send the email ('+r.status+')'},502);}
    return J({ok:true});}
  if(path==='/api/email/finish'&&m==='POST'){const em=String(b.email||'').trim().toLowerCase(),o=await db.prepare('SELECT * FROM eotp WHERE email=?').bind(em).first();
    if(!o||o.exp<Date.now())return J({error:'The email code ran out — ask for a new one'},400);if(o.tries>=5)return J({error:'Too many wrong tries — ask for a new code'},429);
    if(await hashCode(String(b.otp||'').trim(),o.salt)!==o.hash){await db.prepare('UPDATE eotp SET tries=tries+1 WHERE email=?').bind(em).run();return J({error:'Wrong email code ('+(4-o.tries)+' tries left)'},401);}
    const L=(await db.prepare('SELECT id,name,emoji,color,admin FROM users WHERE email=? ORDER BY created').bind(em).all()).results;if(!L.length)return J({error:'No account has this email'},404);
    if(!b.id){if(L.length>1)return J({pick:L.map(pub)});b.id=L[0].id;}const u=L.find(x=>x.id===b.id);if(!u)return J({error:'That account is not on this email'},400);
    if(!okCode(b.code))return J({error:'New code: 4–20 characters'},400);const salt=rnd(16),nrc=rnd(5).toUpperCase(),rs=rnd(16),AB='ABCDEFGHJKLMNPQRSTUVWXYZ23456789',bk=[...crypto.getRandomValues(new Uint8Array(5))].map(x=>AB[x%AB.length]).join(''),bs=rnd(16);
    await db.prepare('UPDATE users SET salt=?,hash=?,fails=0,lock=0,rsalt=?,rhash=?,bsalt=?,bhash=? WHERE id=?').bind(salt,await hashCode(b.code,salt),rs,await hashCode(nrc,rs),bs,await hashCode(bk,bs),u.id).run();
    await db.prepare('DELETE FROM eotp WHERE email=?').bind(em).run();await db.prepare('DELETE FROM sessions WHERE uid=?').bind(u.id).run();
    const full=await db.prepare('SELECT * FROM users WHERE id=?').bind(u.id).first();return J({token:await newSession(db,u.id,ua),user:pub(full),recovery:nrc,backup:bk});}
  if(path==='/api/view'&&m==='GET'){const t=new URL(req.url).searchParams.get('t')||'';const sh=t.length>=16?await db.prepare('SELECT uid FROM shares WHERE token=?').bind(t).first():null;if(!sh)return J({error:'This link does not work anymore'},404);
    const v=await db.prepare('SELECT v,at FROM views WHERE uid=?').bind(sh.uid).first();const us=await db.prepare('SELECT name,emoji,color FROM users WHERE id=?').bind(sh.uid).first();if(!us)return J({error:'This link does not work anymore'},404);
    return J({user:us,at:v?v.at:0,view:v?JSON.parse(v.v):null});}
  const u=await me(req,db);if(!u)return J({error:'Log in again'},401);
  if(path==='/api/me/delete'&&m==='POST'){const first=await db.prepare('SELECT id FROM users ORDER BY created LIMIT 1').first();if(first&&first.id===u.id)return J({error:'Account 1 can never be removed'},403);
    if(!okCode(b.code)||await hashCode(b.code,u.salt)!==u.hash)return J({error:'Wrong code'},401);const id=u.id;
    await db.batch([db.prepare('DELETE FROM users WHERE id=?').bind(id),db.prepare('DELETE FROM sessions WHERE uid=?').bind(id),db.prepare('DELETE FROM data WHERE uid=?').bind(id),db.prepare('DELETE FROM pub WHERE uid=?').bind(id),db.prepare('DELETE FROM photos WHERE uid=?').bind(id),db.prepare('DELETE FROM shares WHERE uid=?').bind(id),db.prepare('DELETE FROM views WHERE uid=?').bind(id),db.prepare('DELETE FROM plans WHERE uid=?').bind(id)]);return J({ok:true});}
  if(path==='/api/me')return J({user:pub(u),rec:!!u.rhash,created:u.screated,email:u.email||''});
  if(path==='/api/me/email'&&m==='POST'){const em=String(b.email||'').trim().toLowerCase();if(em&&!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em))return J({error:'Type a real email'},400);await db.prepare('UPDATE users SET email=? WHERE id=?').bind(em||null,u.id).run();return J({ok:true,email:em});}
  if(path==='/api/stamp'){const r=await db.prepare('SELECT MAX(at) at FROM data WHERE uid=?').bind(u.id).first();return J({at:(r&&r.at)||0});}
  if(path==='/api/logout'&&m==='POST'){await db.prepare('DELETE FROM sessions WHERE token=?').bind(u.token).run();return J({ok:true});}
  if(path==='/api/data'&&m==='GET'){const r=await db.prepare('SELECT k,v,at FROM data WHERE uid=?').bind(u.id).all();const o={};let at=0;r.results.forEach(x=>{o[x.k]=x.v;if(x.at>at)at=x.at;});return J({data:o,at});}
  if(path==='/api/data'&&m==='PUT'){const d=b.data||{},del=b.del||[],at=Date.now(),st=[];
    for(const[k,v]of Object.entries(d)){if(!/^training-[a-z0-9-]{1,40}$/.test(k))continue;if(typeof v!=='string')continue;if(v.length>1900000)return J({error:k+' is too big to save online'},413);
      st.push(db.prepare('INSERT INTO data(uid,k,v,at) VALUES(?,?,?,?) ON CONFLICT(uid,k) DO UPDATE SET v=excluded.v,at=excluded.at').bind(u.id,k,v,at));}
    del.forEach(k=>st.push(db.prepare('DELETE FROM data WHERE uid=? AND k=?').bind(u.id,String(k))));if(st.length)await db.batch(st);return J({ok:true,at,n:st.length});}
  if(path==='/api/code'&&m==='POST'){if(!okCode(b.code)||await hashCode(String(b.old||''),u.salt)!==u.hash)return J({error:'Old code is wrong or new code is not 4–20 characters'},400);
    const salt=rnd(16);await db.prepare('UPDATE users SET salt=?,hash=? WHERE id=?').bind(salt,await hashCode(b.code,salt),u.id).run();return J({ok:true});}
  if(path==='/api/recovery'&&m==='POST'){const rc=rnd(5).toUpperCase(),rs=rnd(16);await db.prepare('UPDATE users SET rsalt=?,rhash=? WHERE id=?').bind(rs,await hashCode(rc,rs),u.id).run();return J({recovery:rc});}
  if(path==='/api/sessions'&&m==='GET'){const r=await db.prepare('SELECT token,ua,created,last FROM sessions WHERE uid=? ORDER BY last DESC').bind(u.id).all();return J({sessions:r.results.map(x=>({id:x.token.slice(0,8),ua:x.ua,created:x.created,last:x.last,me:x.token===u.token}))});}
  if(path==='/api/sessions/out'&&m==='POST'){const r=await db.prepare('SELECT token FROM sessions WHERE uid=?').bind(u.id).all();const st=r.results.filter(x=>x.token!==u.token&&(b.which==='others'||x.token.slice(0,8)===b.which)).map(x=>db.prepare('DELETE FROM sessions WHERE token=?').bind(x.token));if(st.length)await db.batch(st);return J({ok:true,n:st.length});}
  if(path==='/api/pub'&&m==='PUT'){const v=JSON.stringify(b.pub||{});if(v.length>20000)return J({error:'too big'},413);await db.prepare('INSERT INTO pub(uid,v,at) VALUES(?,?,?) ON CONFLICT(uid) DO UPDATE SET v=excluded.v,at=excluded.at').bind(u.id,v,Date.now()).run();return J({ok:true});}
  if(path==='/api/pub'&&m==='DELETE'){await db.prepare('DELETE FROM pub WHERE uid=?').bind(u.id).run();return J({ok:true});}
  if(path==='/api/board'&&m==='GET'){const r=await db.prepare('SELECT u.id,u.name,u.emoji,u.color,p.v,p.at FROM pub p JOIN users u ON u.id=p.uid').all();return J({board:r.results.map(x=>({id:x.id,name:x.name,emoji:x.emoji,color:x.color,at:x.at,pub:(()=>{try{return JSON.parse(x.v);}catch(e){return {};}})()}))});}
  if(path==='/api/photos'&&m==='GET'){const r=await db.prepare('SELECT id,at FROM photos WHERE uid=?').bind(u.id).all();return J({photos:r.results});}
  if(path==='/api/photo'&&m==='GET'){const id=new URL(req.url).searchParams.get('id')||'';const r=await db.prepare('SELECT v FROM photos WHERE uid=? AND id=?').bind(u.id,id).first();return r?J({v:r.v}):J({error:'not found'},404);}
  if(path==='/api/photo'&&m==='PUT'){const id=String(b.id||'').slice(0,80),v=String(b.v||'');if(!id||v.length>1900000)return J({error:'Photo too big'},413);await db.prepare('INSERT INTO photos(uid,id,v,at) VALUES(?,?,?,?) ON CONFLICT(uid,id) DO UPDATE SET v=excluded.v,at=excluded.at').bind(u.id,id,v,Date.now()).run();return J({ok:true});}
  if(path==='/api/photo'&&m==='DELETE'){await db.prepare('DELETE FROM photos WHERE uid=? AND id=?').bind(u.id,String(b.id||'')).run();return J({ok:true});}
  if(path==='/api/share'&&m==='GET'){const r=await db.prepare('SELECT token FROM shares WHERE uid=?').bind(u.id).first();return J({token:r?r.token:null});}
  if(path==='/api/share'&&m==='POST'){const t=rnd(16);await db.batch([db.prepare('DELETE FROM shares WHERE uid=?').bind(u.id),db.prepare('INSERT INTO shares(token,uid,at) VALUES(?,?,?)').bind(t,u.id,Date.now())]);return J({token:t});}
  if(path==='/api/share'&&m==='DELETE'){await db.batch([db.prepare('DELETE FROM shares WHERE uid=?').bind(u.id),db.prepare('DELETE FROM views WHERE uid=?').bind(u.id)]);return J({ok:true});}
  if(path==='/api/viewdata'&&m==='PUT'){const v=JSON.stringify(b.view||{});if(v.length>80000)return J({error:'too big'},413);await db.prepare('INSERT INTO views(uid,v,at) VALUES(?,?,?) ON CONFLICT(uid) DO UPDATE SET v=excluded.v,at=excluded.at').bind(u.id,v,Date.now()).run();return J({ok:true});}
  if(path==='/api/group'&&m==='POST'){const g=String(b.g||'').slice(0,80),l=String(b.label||'').slice(0,60);await db.prepare('UPDATE users SET grp=?,glabel=? WHERE id=?').bind(g||null,l||null,u.id).run();return J({ok:true});}
  if(path==='/api/group'&&m==='GET'){if(!u.grp)return J({grp:null,members:[]});const r=await db.prepare('SELECT id,name,emoji,color FROM users WHERE grp=? ORDER BY name').bind(u.grp).all();return J({grp:u.grp,label:u.glabel||'',members:r.results});}
  if(path==='/api/chat'&&m==='GET'){if(!u.grp)return J({msgs:[]});const since=+new URL(req.url).searchParams.get('since')||0;const r=await db.prepare('SELECT id,uid,name,emoji,txt,at FROM msgs WHERE grp=? AND id>? ORDER BY id DESC LIMIT 80').bind(u.grp,since).all();return J({msgs:r.results.reverse()});}
  if(path==='/api/chat'&&m==='POST'){if(!u.grp)return J({error:'Join your team first'},400);const txt=String(b.txt||'').trim().slice(0,300);if(!txt)return J({error:'Empty'},400);
    const l=await db.prepare('SELECT MAX(at) at FROM msgs WHERE uid=?').bind(u.id).first();if(l&&l.at&&Date.now()-l.at<2500)return J({error:'Slow down a little 🙂'},429);
    await db.prepare('INSERT INTO msgs(grp,uid,name,emoji,txt,at) VALUES(?,?,?,?,?,?)').bind(u.grp,u.id,u.name,u.emoji,txt,Date.now()).run();return J({ok:true});}
  if(path==='/api/chat'&&m==='DELETE'){const r=await db.prepare('SELECT uid FROM msgs WHERE id=?').bind(+b.id||0).first();if(!r)return J({ok:true});if(r.uid!==u.id&&!u.admin)return J({error:'Only your own messages'},403);await db.prepare('DELETE FROM msgs WHERE id=?').bind(+b.id).run();return J({ok:true});}
  if(path==='/api/plan'&&m==='PUT'){const v=JSON.stringify(b.v||{}),id=String(b.id||rnd(8)).slice(0,40);if(v.length>400000)return J({error:'Plan too big'},413);
    const n=(await db.prepare('SELECT COUNT(*) c FROM plans WHERE uid=? AND id<>?').bind(u.id,id).first()).c;if(n>=10)return J({error:'Max 10 shared plans'},400);
    const o=await db.prepare('SELECT uid FROM plans WHERE id=?').bind(id).first();if(o&&o.uid!==u.id)return J({error:'Not yours'},403);
    await db.prepare('INSERT INTO plans(id,uid,name,v,at) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,v=excluded.v,at=excluded.at').bind(id,u.id,String(b.name||'Plan').slice(0,40),v,Date.now()).run();return J({ok:true,id});}
  if(path==='/api/plans'&&m==='GET'){const q=new URL(req.url).searchParams.get('uid');const r=q?await db.prepare('SELECT p.id,p.uid,p.name,p.at,u.name un,u.emoji ue FROM plans p JOIN users u ON u.id=p.uid WHERE p.uid=? ORDER BY p.at DESC').bind(q).all():await db.prepare('SELECT p.id,p.uid,p.name,p.at,u.name un,u.emoji ue FROM plans p JOIN users u ON u.id=p.uid ORDER BY p.at DESC LIMIT 100').all();return J({plans:r.results});}
  if(path==='/api/plan'&&m==='GET'){const id=new URL(req.url).searchParams.get('id')||'';const r=await db.prepare('SELECT v,name,uid FROM plans WHERE id=?').bind(id).first();return r?J({v:JSON.parse(r.v),name:r.name,uid:r.uid}):J({error:'not found'},404);}
  if(path==='/api/plan'&&m==='DELETE'){await db.prepare('DELETE FROM plans WHERE id=? AND uid=?').bind(String(b.id||''),u.id).run();return J({ok:true});}
  if(path==='/api/profile'&&m==='POST'){await db.prepare('UPDATE users SET emoji=?,color=? WHERE id=?').bind(String(b.emoji||u.emoji).slice(0,8),String(b.color||u.color).slice(0,9),u.id).run();return J({ok:true});}
  if(path.startsWith('/api/admin/')){if(!u.admin)return J({error:'Only the admin can do this'},403);
    const first=await db.prepare('SELECT id FROM users ORDER BY created LIMIT 1').first(),isFirst=first&&b.id===first.id;
    if(isFirst&&(path==='/api/admin/remove'||(path==='/api/admin/promote'&&!b.admin)))return J({error:'Account 1 can never be removed'},403);
    if(path==='/api/admin/code'&&m==='POST'){if(isFirst&&b.id!==u.id)return J({error:'Only Account 1 can change its own code'},403);if(!okCode(b.code))return J({error:'New code: 4–20 characters'},400);
      const t=await db.prepare('SELECT id FROM users WHERE id=?').bind(String(b.id||'')).first();if(!t)return J({error:'No such account'},404);const salt=rnd(16);
      await db.prepare('UPDATE users SET salt=?,hash=?,fails=0,lock=0 WHERE id=?').bind(salt,await hashCode(b.code,salt),t.id).run();if(t.id!==u.id)await db.prepare('DELETE FROM sessions WHERE uid=?').bind(t.id).run();return J({ok:true});}
    if(path==='/api/admin/invite'&&m==='POST'){if(!okCode(b.invite))return J({error:'Invite code: 4–20 characters'},400);const s=rnd(16);await db.prepare("INSERT INTO config(k,v) VALUES('invite',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(s+':'+await hashCode(b.invite,s)).run();return J({ok:true});}
    if(path==='/api/admin/remove'&&m==='POST'){if(b.id===u.id)return J({error:"You can't remove yourself"},400);await db.batch([db.prepare('DELETE FROM users WHERE id=?').bind(b.id),db.prepare('DELETE FROM sessions WHERE uid=?').bind(b.id),db.prepare('DELETE FROM data WHERE uid=?').bind(b.id),db.prepare('DELETE FROM pub WHERE uid=?').bind(b.id),db.prepare('DELETE FROM photos WHERE uid=?').bind(b.id),db.prepare('DELETE FROM shares WHERE uid=?').bind(b.id),db.prepare('DELETE FROM views WHERE uid=?').bind(b.id),db.prepare('DELETE FROM plans WHERE uid=?').bind(b.id)]);return J({ok:true});}
    if(path==='/api/admin/promote'&&m==='POST'){if(b.id===u.id&&!b.admin){const n=(await db.prepare('SELECT COUNT(*) c FROM users WHERE admin=1').first()).c;if(n<2)return J({error:'You are the only admin'},400);}
      await db.prepare('UPDATE users SET admin=? WHERE id=?').bind(b.admin?1:0,String(b.id)).run();return J({ok:true});}
    if(path==='/api/admin/stats'&&m==='GET'){const U=(await db.prepare('SELECT id,name,emoji,color,admin,created,grp,glabel FROM users ORDER BY created').all()).results;
      const q=async(sql)=>Object.fromEntries((await db.prepare(sql).all()).results.map(r=>[r.uid,r.x]));
      const last=await q('SELECT uid,MAX(last) x FROM sessions GROUP BY uid'),dat=await q('SELECT uid,MAX(at) x FROM data GROUP BY uid'),ses=await q('SELECT uid,COUNT(*) x FROM sessions GROUP BY uid'),ph=await q('SELECT uid,COUNT(*) x FROM photos GROUP BY uid'),pl=await q('SELECT uid,COUNT(*) x FROM plans GROUP BY uid'),pb=await q('SELECT uid,1 x FROM pub'),sh=await q('SELECT uid,1 x FROM shares');
      const inv=await db.prepare("SELECT v FROM config WHERE k='invite'").first(),msgs=(await db.prepare('SELECT COUNT(*) c FROM msgs').first()).c;
      return J({invite:!!inv,msgs,users:U.map(x=>({...x,last:last[x.id]||0,dat:dat[x.id]||0,devices:ses[x.id]||0,photos:ph[x.id]||0,plans:pl[x.id]||0,pub:!!pb[x.id],share:!!sh[x.id]}))});}
    if(path==='/api/admin/reset'&&m==='POST'){if(!okCode(b.code))return J({error:'Code: 4–20 characters'},400);const salt=rnd(16);await db.prepare('UPDATE users SET salt=?,hash=?,fails=0,lock=0 WHERE id=?').bind(salt,await hashCode(b.code,salt),String(b.id)).run();await db.prepare('DELETE FROM sessions WHERE uid=?').bind(String(b.id)).run();return J({ok:true});}}
  return J({error:'Not found'},404);}
export default{async fetch(req,env){const url=new URL(req.url);
  if(url.pathname.startsWith('/api/')){try{return await api(req,env,url.pathname);}catch(e){return J({error:'Server error: '+(e&&e.message||e)},500);}}
  return env.ASSETS.fetch(req);}};
