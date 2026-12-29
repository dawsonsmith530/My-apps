// Workout-plan safety checks for FORM (lift-log/index.html): things you do on one day must never change another day,
// and moving a workout between days must never blank or rename its numbers.
// Run: node tools/check-workout.js   (needs Playwright; PLAYWRIGHT_PATH can point at its folder)
const fs=require('fs'),path=require('path');
const pw=require(process.env.PLAYWRIGHT_PATH||(()=>{try{return require.resolve('playwright')}catch(e){return '/opt/node-tools/node_modules/playwright'}})());
const SRC=process.env.FORM_HTML||path.join(__dirname,'..','lift-log','index.html');
let html=fs.readFileSync(SRC,'utf8');const at=html.indexOf('<script>\n{')+'<script>\n{'.length;html=html.slice(0,at)+'window.__ev=c=>eval(c);'+html.slice(at);
const set=(w,r)=>({ow:w,or:r,cw:'',cr:'',adj:0});
const ex=(w,days,d)=>({sets:[set(w,8),set(w,8),set(w,8)],log:days.map(x=>({date:x,w:[w,w,w],r:[8,8,8]})),real:true,_d:d});
// a Dawson-like week: Calf Raise on Mon and Thu, Chest Fly on Tue and Fri (separate records per day)
const S={profile:{name:'Tester',age:24,weight:180,ft:6,inch:0,sex:'m',goal:'muscle',goalW:185},style:'gym',imports:[],plan:{
  Mon:{label:'Legs',ex:['Hack Squat','Calf Raise']},Tue:{label:'Chest',ex:['Bench Press','Chest Fly']},Wed:{label:'',ex:[]},
  Thu:{label:'Legs 2',ex:['Romanian Deadlift','Calf Raise · Thu']},Fri:{label:'Back',ex:['Barbell Row','Chest Fly · Fri']},Sat:{label:'',ex:[]},Sun:{label:'',ex:[]}},
  lib:{'Hack Squat':ex(200,['2026-12-07','2026-12-14'],'Mon'),'Calf Raise':ex(100,['2026-12-07','2026-12-14'],'Mon'),'Calf Raise · Thu':ex(120,['2026-12-03','2026-12-10'],'Thu'),
  'Bench Press':ex(155,['2026-12-08'],'Tue'),'Chest Fly':ex(25,['2026-12-08'],'Tue'),'Romanian Deadlift':ex(185,['2026-12-10'],'Thu'),'Barbell Row':ex(135,['2026-12-11'],'Fri'),'Chest Fly · Fri':ex(30,['2026-12-11'],'Fri')},bw:[]};
(async()=>{const b=await pw.chromium.launch(),R={pass:0,fail:[]},ok=(c,m)=>{if(c)R.pass++;else R.fail.push(m)};
  const run=async(clock,code)=>{const c=await b.newContext({viewport:{width:390,height:844},timezoneId:'America/Denver'}),pg=await c.newPage();await pg.clock.install({time:new Date(clock)});
    await pg.route('**/*',r=>{const u=r.request().url();if(u.includes('/api/'))return r.fulfill({status:200,contentType:'application/json',body:'{}'});if(u.endsWith('/lift-log/'))return r.fulfill({status:200,contentType:'text/html',body:html});return r.fulfill({status:404,body:''})});
    await pg.goto('https://form.check/lift-log/x');await pg.evaluate(s=>{localStorage.clear();localStorage.setItem('liftlog-v2',JSON.stringify(s));localStorage.setItem('form-acct',JSON.stringify({token:'t',user:'check'}))},S);
    await pg.goto('https://form.check/lift-log/');await pg.waitForTimeout(1000);const out=await pg.evaluate(c=>window.__ev(c),code);await c.close();return out};
  const snap=`JSON.stringify({plan:S.plan,lib:Object.fromEntries(Object.entries(S.lib).map(([k,v])=>[k,{log:v.log.length,ow:v.sets[0].ow}]))})`;
  // 0. opening the app changes nothing
  {const o=JSON.parse(await run('2026-12-15T18:00:00-07:00',snap));ok(JSON.stringify(o.plan)===JSON.stringify(S.plan),'startup changed the plan');ok(o.lib['Calf Raise · Thu'].log===2,'startup touched the Thursday copy')}
  // 1. Train today (Wed does Thursday's workout, this week only): Thursday's records are used as they are, nothing renamed or blank; Put back restores
  {const o=JSON.parse(await run('2026-12-16T18:00:00-07:00',`swapDays('Wed','Thu',false);const a=${snap};unswapDays(true);const z=${snap};JSON.stringify({a:JSON.parse(a),z:JSON.parse(z)})`));
    ok(o.a.plan.Wed.ex.includes('Calf Raise · Thu'),'Train today renamed the Thursday calf raise: '+o.a.plan.Wed.ex);ok(!o.a.lib['Calf Raise · Wed'],'Train today made a blank Wednesday copy');
    ok(o.a.lib['Calf Raise · Thu'].log===2&&o.a.lib['Calf Raise · Thu'].ow===120,'Train today changed Thursday numbers');
    ok(JSON.stringify(o.z.plan)===JSON.stringify(S.plan),'Put back did not restore the week');ok(o.z.lib['Calf Raise'].log===2&&o.z.lib['Calf Raise'].ow===100,'Monday calf raise changed')}
  // 2. swapping two days for good: each workout keeps its own numbers
  {const o=JSON.parse(await run('2026-12-15T18:00:00-07:00',`swapDays('Mon','Thu',true);${snap}`));
    const monCalf=o.plan.Mon.ex.find(n=>n.startsWith('Calf')),thuCalf=o.plan.Thu.ex.find(n=>n.startsWith('Calf'));
    ok(o.plan.Mon.ex.includes('Romanian Deadlift')&&o.lib[monCalf].ow===120,'after Mon⇄Thu, Thursday\'s workout (now Monday) lost its calf numbers');ok(o.lib[thuCalf].ow===100,'after Mon⇄Thu, Monday\'s workout (now Thursday) lost its calf numbers')}
  // 3. Replace it (for good) on Tuesday only changes Tuesday; on Friday it really replaces Friday's copy
  {const o=JSON.parse(await run('2026-12-15T18:00:00-07:00',`sel='Tue';doSwap('Chest Fly','Pec Deck');makeMain('Pec Deck');${snap}`));
    ok(o.plan.Tue.ex.includes('Pec Deck')&&!o.plan.Tue.ex.includes('Chest Fly'),'Replace on Tuesday did not replace');ok(JSON.stringify(o.plan.Fri)===JSON.stringify(S.plan.Fri)||o.plan.Fri.ex.some(n=>n.startsWith('Chest Fly')),'Replace on Tuesday changed Friday: '+o.plan.Fri.ex)}
  {const o=JSON.parse(await run('2026-12-18T18:00:00-07:00',`sel='Fri';doSwap('Chest Fly · Fri','Pec Deck');makeMain('Pec Deck');${snap}`));
    ok(o.plan.Fri.ex.includes('Pec Deck'),'Replace on Friday did nothing: '+o.plan.Fri.ex);ok(JSON.stringify(o.plan.Tue)===JSON.stringify(S.plan.Tue),'Replace on Friday changed Tuesday')}
  // 4. adding an exercise another day already has never takes that day's numbers
  {const o=JSON.parse(await run('2026-12-15T18:00:00-07:00',`S.plan.Mon.ex.push('Romanian Deadlift');save();${snap}`));
    const thu=o.plan.Thu.ex.find(n=>n.startsWith('Romanian'));ok(o.lib[thu].log===1&&o.lib[thu].ow===185,'adding RDL to Monday took Thursday\'s numbers')}
  // 5. skipping a move today takes its time off today's estimate
  {const o=JSON.parse(await run('2026-12-15T18:00:00-07:00',`sel='Tue';const a=arrange('Tue').mins;S.skipEx={date:todayIso,day:'Tue',map:{'Chest Fly':1}};JSON.stringify([a,arrange('Tue').mins])`));ok(o[1]<o[0],'skipping did not shorten the workout: '+o)}
  // 6. filling a longer workout never adds a move that's already on today or on another day (it would share that day's numbers)
  {const o=JSON.parse(await run('2026-12-18T18:00:00-07:00',`sel='Fri';dayCfg('Fri').min=120;const A=arrange('Fri');JSON.stringify({fill:A.fill,lib:Object.keys(S.lib)})`));
    const wk=new Set(Object.values(S.plan).flatMap(d=>d.ex.map(n=>n.replace(/ · \w+$/,''))));ok(o.fill.length>0,'nothing filled at 120 min');ok(!o.fill.some(n=>wk.has(n)),'fill reused a planned exercise: '+o.fill);
    ok(o.lib.every(n=>S.lib[n]||o.fill.includes(n)),'fill left empty records: '+o.lib.filter(n=>!S.lib[n]&&!o.fill.includes(n)))}
  // 7. Build my own asks for a name, starts blank, and keeps the old plan whole under Your plans; switching back restores it exactly
  {const o=JSON.parse(await run('2026-12-15T18:00:00-07:00',`S.planName='Old plan';S.ownPlan=true;dayCfg('Tue').min=15;save();const key=()=>JSON.stringify([S.plan,S.lib,S.planName,S.ownPlan,S.dayCfg.Tue]),was=key(),tap=q=>document.querySelector(q).click();
    swapDays('Wed','Thu',false);S.visit=null;openProgs(false);tap('[data-hx=mode][data-v=own]');const asked=!!document.querySelector('#ownNm'),before=S.planName;
    tap('[data-hx=owncreate]');const noName=S.planName;document.querySelector('#ownNm').value='New plan';tap('[data-hx=owncreate]');
    const blank=!hasEx(S.plan)&&!Object.keys(S.lib).length&&!dayCfg('Tue').min,nm=S.planName,lbl=document.querySelector('#styBtn').textContent,ed=editing;
    tap('#days [data-d=Fri]');const ed2=editing&&sel==='Fri';document.querySelector('#exName').value='Bench Press';document.querySelector('#addEx .btn').click();const ex=S.plan.Fri.ex.slice(),log=(S.lib['Bench Press']||{log:[1]}).log.length;
    tap('#editBtn');const done=!editing;tap('#days [data-d=Mon]');const add=!!document.querySelector('#ownAdd')&&!editing;
    const sv=S.saved.length,id=S.saved[0].id;restoreSaved(id);JSON.stringify({asked,before,noName,blank,nm,lbl,ed,ed2,ex,log,done,add,sv,same:key()===was,now:key(),was,keptNew:S.saved[0].name})`));
    ok(o.asked&&o.before==='Old plan','Build my own did not ask for a name first');ok(o.noName==='Old plan','an empty name still started a new plan');ok(o.blank,'the new plan did not start blank');ok(o.nm==='New plan'&&o.lbl.includes('New plan'),'the new plan lost its name: '+o.lbl);
    ok(o.ed&&o.ed2,'tapping another day stopped the building');ok(o.ex.join()==='Bench Press'&&o.log===0,'adding an exercise to the new plan: '+o.ex+' with '+o.log+' old sessions');ok(o.done&&o.add,'Done, or Add exercises on an empty day, is missing');
    ok(o.sv===1&&o.same,'the old plan did not come back exactly: '+(i=>o.was.slice(i,i+120)+' became '+o.now.slice(i,i+120))([...o.was].findIndex((c,i)=>c!==o.now[i])));ok(o.keptNew==='New plan','switching back lost the new plan')}
  // 8. a permanent Replace (and anything else you change) survives sync: slow signal, a second copy of FORM, an old copy, and a save that's still on its way
  {const sleep=ms=>new Promise(f=>setTimeout(f,ms)),T0=Date.parse('2026-12-21T18:00:00-07:00'),cp=x=>JSON.parse(JSON.stringify(x));
   const sync=async(name,cur,local,dirty,fn)=>{const sv={cur:cp(cur),at:T0-3500e3,delay:0,skew:T0-Date.now()},c=await b.newContext({viewport:{width:390,height:844},timezoneId:'America/Denver'}),pg=await c.newPage();await pg.clock.install({time:new Date(T0)});
    await pg.route('**/*',async r=>{const q=r.request(),u=new URL(q.url()),J=(o,st=200)=>r.fulfill({status:st,contentType:'application/json',body:JSON.stringify(o)}).catch(()=>{});
     if(u.pathname==='/api/history')return u.searchParams.get('t')?J({data:S,updated:Date.parse('2026-12-15T20:00:00Z')}):J({copies:[{updated:Date.parse('2026-12-15T20:00:00Z')}]});
     if(u.pathname==='/api/data'){let o,st=200;if(q.method()==='GET')o={data:cp(sv.cur),updated:sv.at};else if(sv.at>+q.headers()['x-base']){o={error:'newer',data:cp(sv.cur),updated:sv.at};st=409}else{sv.cur=JSON.parse(q.postData());sv.at=Date.now()+sv.skew;o={ok:true,updated:sv.at}}if(sv.delay)await sleep(sv.delay);return J(o,st)}
     if(u.pathname.startsWith('/api/'))return J({});if(u.pathname.endsWith('/lift-log/'))return r.fulfill({status:200,contentType:'text/html',body:html});return r.fulfill({status:404,body:''})});
    await pg.goto('https://form.check/lift-log/x');await pg.evaluate(([s,a])=>{localStorage.clear();localStorage.setItem('liftlog-v2',s);localStorage.setItem('form-acct',a)},[JSON.stringify(local),JSON.stringify({token:'t',user:'check',at:T0-7200e3,dirty})]);
    const P={sv,open:()=>pg.goto('https://form.check/lift-log/'),ev:x=>pg.evaluate(k=>window.__ev(k),x).catch(()=>{})};await fn(P);sv.delay=0;await sleep(300);await P.ev('pushNow();1');await sleep(500);
    const scr=JSON.parse(await P.ev('JSON.stringify({plan:S.plan,log:Object.fromEntries(Object.entries(S.lib).map(([k,v])=>[k,v.log.map(x=>x.date)]))})')),st=JSON.parse(await pg.evaluate(()=>localStorage.getItem('liftlog-v2')));await c.close();
    [['screen',scr.plan],['phone',st.plan],['account',sv.cur.plan]].forEach(([w,p])=>['Mon','Tue','Fri'].forEach(d=>ok(p[d].ex.some(n=>n.startsWith(NEW[d]))&&!p[d].ex.some(n=>n.startsWith(OLD[d])),name+': '+d+' replacement undone on the '+w+': '+p[d].ex)));
    ok(scr.log['Hack Squat'].length===2&&scr.log['Bench Press'].length===1,name+': lost logged sessions of a replaced exercise')};
   const OLD={Mon:'Hack Squat',Tue:'Bench Press',Fri:'Barbell Row'},NEW={Mon:'Front Squat',Tue:'Dumbbell Press',Fri:'T-Bar Row'},REP=Object.keys(OLD).map(d=>`sel='${d}';doSwap('${OLD[d]}','${NEW[d]}');makeMain('${NEW[d]}');`).join('')+'1';
   const A=cp(S);A.profile.name='Dawson';const done=cp(A);Object.keys(OLD).forEach(d=>{done.plan[d].ex=done.plan[d].ex.map(n=>n===OLD[d]?NEW[d]:n);done.lib[NEW[d]]=ex(100,['2026-12-08'],d)});done._mt={'pl:Mon':T0-3600e3,'pl:Tue':T0-3600e3,'pl:Fri':T0-3600e3};
   await Promise.all([
    sync('replaced while a save is re-sent',A,A,true,async P=>{await P.open();await sleep(500);await P.ev('AC.at=1;S.noPlat=true;save();1');P.sv.delay=700;await P.ev('pushNow();1');await sleep(300);await P.ev(REP);await sleep(1800)}),
    sync('replaced while the account copy loads',A,A,false,async P=>{P.sv.delay=1200;await P.open();await sleep(300);await P.ev(REP);await sleep(2500)}),
    sync('replaced during a normal save, then closed',A,A,false,async P=>{await P.open();await sleep(900);P.sv.delay=700;await P.ev('S.noPlat=true;save();pushNow();1');await sleep(200);await P.ev(REP);await sleep(900);P.sv.delay=0;await P.open();await sleep(700)}),
    sync('older copy opens and saves before it reloads',done,A,false,async P=>{P.sv.delay=300;await P.open();for(let i=0;i<20;i++){await sleep(40);await P.ev('save();1')}await sleep(700)}),
    sync('older copy with unsent changes opens',done,A,true,async P=>{await P.open();await sleep(900)})])}
  console.log('Checks passed: '+R.pass+'\nChecks failed: '+R.fail.length+(R.fail.length?'\n  '+R.fail.join('\n  '):''));await b.close();process.exit(R.fail.length?1:0)})();
