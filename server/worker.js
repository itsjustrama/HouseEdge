/* HouseEdge server: Google sign-in and saved progress. The game itself is index.html, served as a static file.
   Needs: DB (D1 database), GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET. Without them the game hides the sign-in button.
   For each player we keep Google's ID number, a nickname and one progress save. Never an email or a real name. */
const COOKIE='__Host-he',LOGIN='__Host-helogin',DAYS=180,MAXSAVE=500000;
const SCHEMA=[
  'CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,google_id TEXT NOT NULL UNIQUE,nick TEXT NOT NULL,created INTEGER NOT NULL) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY,user_id TEXT NOT NULL,expires INTEGER NOT NULL) WITHOUT ROWID',
  'CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id)',
  'CREATE TABLE IF NOT EXISTS saves(user_id TEXT PRIMARY KEY,rev INTEGER NOT NULL,wid TEXT NOT NULL,updated INTEGER NOT NULL,data TEXT NOT NULL) WITHOUT ROWID',
];
let ready;
const setup=env=>ready||=env.DB.batch(SCHEMA.map(s=>env.DB.prepare(s))).catch(e=>{ready=null;throw e});

const b64=buf=>btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const rand=(n=32)=>b64(crypto.getRandomValues(new Uint8Array(n)));
const sha=async s=>b64(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s)));
const cookie=(req,name)=>{for(const p of(req.headers.get('Cookie')||'').split(/;\s*/)){const i=p.indexOf('=');if(p.slice(0,i)===name)return p.slice(i+1)}return null};
const setCookie=(name,v,age)=>`${name}=${v}; Path=/; Max-Age=${age}; HttpOnly; Secure; SameSite=Lax`;
const json=(o,status=200,headers={})=>new Response(JSON.stringify(o),{status,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...headers}});
const go=(to,...cookies)=>{const h=new Headers({Location:to,'Cache-Control':'no-store'});cookies.forEach(c=>h.append('Set-Cookie',c));return new Response(null,{status:302,headers:h})};
const saveOut=s=>s?{rev:s.rev,wid:s.wid,updated:s.updated,data:JSON.parse(s.data)}:null;

/* reads the request body, giving up as soon as it is too long */
async function readBody(req,max){
  if(!req.body)return '';
  const r=req.body.getReader(),parts=[];let n=0;
  for(;;){const{done,value}=await r.read();if(done)break;n+=value.length;if(n>max){r.cancel();return null}parts.push(value)}
  const all=new Uint8Array(n);let i=0;for(const p of parts){all.set(p,i);i+=p.length}
  return new TextDecoder().decode(all);
}
async function whoIs(req,env){
  const t=cookie(req,COOKIE);if(!t)return null;
  const hash=await sha(t),u=await env.DB.prepare('SELECT u.id,u.nick,s.expires FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.hash=? AND s.expires>?').bind(hash,Date.now()).first();
  return u&&{...u,hash,token:t};
}
const getSave=(env,id)=>env.DB.prepare('SELECT rev,wid,updated,data FROM saves WHERE user_id=?').bind(id).first();

async function login(url,env){
  const state=rand(),verifier=rand(48),q=new URLSearchParams({client_id:env.GOOGLE_CLIENT_ID,redirect_uri:url.origin+'/api/callback',response_type:'code',scope:'openid',
    state,nonce:await sha(state),code_challenge:await sha(verifier),code_challenge_method:'S256',prompt:'select_account'});
  return go((env.GOOGLE_AUTH_URL||'https://accounts.google.com/o/oauth2/v2/auth')+'?'+q,setCookie(LOGIN,state+'.'+verifier,600));
}
async function callback(req,url,env){
  const drop=setCookie(LOGIN,'',0),fail=why=>go('/?signin='+why,drop);
  const[state,verifier]=(cookie(req,LOGIN)||'').split('.');
  if(url.searchParams.get('error'))return fail('cancelled');
  if(!state||!verifier||url.searchParams.get('state')!==state||!url.searchParams.get('code'))return fail('failed');
  let c;
  try{
    // the token comes straight from Google over HTTPS, so its claims are checked but its signature needs no second check
    const r=await fetch(env.GOOGLE_TOKEN_URL||'https://oauth2.googleapis.com/token',{method:'POST',body:new URLSearchParams({grant_type:'authorization_code',code:url.searchParams.get('code'),client_id:env.GOOGLE_CLIENT_ID,client_secret:env.GOOGLE_CLIENT_SECRET,redirect_uri:url.origin+'/api/callback',code_verifier:verifier})});
    if(!r.ok){console.error('Google refused the sign-in code',r.status);return fail('failed')}
    c=JSON.parse(atob((await r.json()).id_token.split('.')[1].replace(/-/g,'+').replace(/_/g,'/')));
  }catch(e){console.error('Google sign-in failed',e.message);return fail('failed')}
  if(c.aud!==env.GOOGLE_CLIENT_ID||!['https://accounts.google.com','accounts.google.com'].includes(c.iss)||!(c.exp*1000>Date.now())||c.nonce!==await sha(state)||!c.sub)return fail('failed');
  const now=Date.now(),nick='Player '+(1000+crypto.getRandomValues(new Uint32Array(1))[0]%9000);
  await env.DB.prepare('INSERT INTO users(id,google_id,nick,created) VALUES(?,?,?,?) ON CONFLICT(google_id) DO NOTHING').bind(rand(12),String(c.sub),nick,now).run();
  const u=await env.DB.prepare('SELECT id FROM users WHERE google_id=?').bind(String(c.sub)).first(),token=rand();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE user_id=? AND expires<=?').bind(u.id,now),
    env.DB.prepare('INSERT INTO sessions(hash,user_id,expires) VALUES(?,?,?)').bind(await sha(token),u.id,now+DAYS*864e5)]);
  return go('/?signin=ok',setCookie(COOKIE,token,DAYS*86400),drop);
}

async function putSave(req,env,u){
  const body=await readBody(req,MAXSAVE);if(body===null)return json({error:'too big'},413);
  let b;try{b=JSON.parse(body)}catch(e){return json({error:'bad save'},400)}
  const d=b&&b.data;
  if(!d||typeof d!=='object'||!d.set||!d.stats||!d.rating||!Number.isInteger(b.rev)||b.rev<0||typeof b.wid!=='string'||b.wid.length>64)return json({error:'bad save'},400);
  // only replaces the version this browser last saw; anything newer is sent back for the player to choose
  const now=Date.now(),text=JSON.stringify(d);
  const r=b.rev===0
    ?await env.DB.prepare('INSERT INTO saves(user_id,rev,wid,updated,data) VALUES(?,1,?,?,?) ON CONFLICT(user_id) DO NOTHING').bind(u.id,b.wid,now,text).run()
    :await env.DB.prepare('UPDATE saves SET rev=rev+1,wid=?,updated=?,data=? WHERE user_id=? AND rev=?').bind(b.wid,now,text,u.id,b.rev).run();
  if(r.meta.changes)return json({rev:b.rev+1,updated:now});
  return json({save:saveOut(await getSave(env,u.id))},409);
}

async function api(req,url,env){
  const p=url.pathname.slice(5),m=req.method,on=!!(env.DB&&env.GOOGLE_CLIENT_ID&&env.GOOGLE_CLIENT_SECRET);
  if(!on)return p==='me'?json({enabled:false}):json({error:'sign-in is not set up'},503);
  if(m!=='GET'&&req.headers.get('Origin')!==url.origin)return json({error:'wrong origin'},403);
  await setup(env);
  if(p==='login'&&m==='GET')return login(url,env);
  if(p==='callback'&&m==='GET')return callback(req,url,env);
  const u=await whoIs(req,env);
  if(p==='me'&&m==='GET'){
    if(!u)return json({enabled:true,user:null});
    const h={};
    if(u.expires-Date.now()<(DAYS-7)*864e5){ // still playing: stay signed in
      await env.DB.prepare('UPDATE sessions SET expires=? WHERE hash=?').bind(Date.now()+DAYS*864e5,u.hash).run();h['Set-Cookie']=setCookie(COOKIE,u.token,DAYS*86400)}
    return json({enabled:true,user:{id:u.id,nick:u.nick},save:saveOut(await getSave(env,u.id))},200,h);
  }
  if(!u)return json({error:'signed out'},401);
  // a page left open from before someone else signed in here must not touch the new player's account
  if(req.headers.get('X-Player')!==u.id)return json({error:'signed out'},401);
  if(p==='save'&&m==='PUT')return putSave(req,env,u);
  if(p==='nick'&&m==='PUT'){
    let n;try{n=JSON.parse(await readBody(req,1000)||'{}').nick}catch(e){}
    n=typeof n==='string'?n.normalize('NFC').replace(/\s+/g,' ').trim():'';
    if(!/^[\p{L}\p{N} _.-]{2,20}$/u.test(n))return json({error:'bad nickname'},400);
    await env.DB.prepare('UPDATE users SET nick=? WHERE id=?').bind(n,u.id).run();return json({nick:n});
  }
  if(p==='export'&&m==='GET'){
    const a=await env.DB.prepare('SELECT google_id,nick,created FROM users WHERE id=?').bind(u.id).first(),v=await getSave(env,u.id);
    return json({googleId:a.google_id,nickname:a.nick,created:new Date(a.created).toISOString(),saved:v&&new Date(v.updated).toISOString(),progress:v&&JSON.parse(v.data)});
  }
  if(p==='logout'&&m==='POST'){await env.DB.prepare('DELETE FROM sessions WHERE hash=?').bind(u.hash).run();return json({ok:true},200,{'Set-Cookie':setCookie(COOKIE,'',0)})}
  if(p==='account'&&m==='DELETE'){
    await env.DB.batch(['DELETE FROM saves WHERE user_id=?','DELETE FROM sessions WHERE user_id=?','DELETE FROM users WHERE id=?'].map(s=>env.DB.prepare(s).bind(u.id)));
    return json({ok:true},200,{'Set-Cookie':setCookie(COOKIE,'',0)});
  }
  return json({error:'not found'},404);
}

export default{async fetch(req,env){
  const url=new URL(req.url);
  if(!url.pathname.startsWith('/api/'))return env.ASSETS.fetch(req);
  try{return await api(req,url,env)}catch(e){console.error(e);return url.pathname==='/api/callback'||url.pathname==='/api/login'?go('/?signin=failed'):json({error:'server error'},500)}
}};
