// End-to-end number check for FORM (lift-log/index.html).
// Builds meal plans for several made-up profiles in headless Chromium, links every food to a fake store package with a price,
// then checks that every number agrees across screens:
//   recipes are whole · Cook-for = daily × days · Shopping = daily × days (raw weight for cooked foods) · packages cover what's needed ·
//   list cost = Σ packages × price · cost per day = Σ foods × unit price · day totals = Σ meals · checked-off totals = plan totals
// Run: node tools/check-numbers.js   (needs Playwright; PLAYWRIGHT_PATH can point at its folder)
const fs=require('fs'),path=require('path');
const pw=require(process.env.PLAYWRIGHT_PATH||(()=>{try{return require.resolve('playwright')}catch(e){return '/opt/node-tools/node_modules/playwright'}})());
const SRC=process.env.FORM_HTML||path.join(__dirname,'..','lift-log','index.html');
let html=fs.readFileSync(SRC,'utf8');const at=html.indexOf('<script>\n{')+'<script>\n{'.length;html=html.slice(0,at)+'window.__ev=c=>eval(c);'+html.slice(at);
const PROFILES=[['muscle',175,25,'m',5,10,4],['fat',220,40,'m',6,0,3],['health',130,30,'f',5,4,5],['muscle',150,19,'m',5,8,5],['fat',165,55,'f',5,6,4],['recomp',190,33,'m',5,11,4]];
(async()=>{const b=await pw.chromium.launch();const c=await b.newContext({viewport:{width:390,height:844}});const pg=await c.newPage();const errs=[];pg.on('pageerror',e=>errs.push(e.message));
  await pg.route('**/*',r=>{const u=r.request().url();if(u.includes('/api/'))return r.fulfill({status:200,contentType:'application/json',body:'{}'});
    if(u.endsWith('/lift-log/'))return r.fulfill({status:200,contentType:'text/html',body:html});return r.fulfill({status:404,body:''})});
  await pg.goto('https://form.check/lift-log/');await pg.evaluate(()=>localStorage.setItem('form-acct',JSON.stringify({token:'t',user:'check'})));await pg.reload();await pg.waitForTimeout(1200);
  const res=await pg.evaluate(P=>window.__ev(`(()=>{const R={pass:0,fail:[],notes:[]},ok=(c,msg)=>{if(c)R.pass++;else if(R.fail.length<60)R.fail.push(msg)},near=(a,b,t)=>Math.abs(a-b)<=Math.max(t||0.01,Math.abs(b)*1e-6);
  let seed=7;const rnd=()=>(seed=(seed*16807)%2147483647)/2147483647;
  ${JSON.stringify(P)}.forEach(([goal,w,age,sex,ft,inch,meals],pi)=>[3,7,14].forEach(days=>{
    mbStart();Object.assign(MB,{goal,w,age,sex,ft,inch,meals,step:5});MB.tg=mbTargets();MB.pick={};mbSlots().forEach((s,i)=>{const L=mbOpts(i);MB.pick[i]=Math.floor(rnd()*Math.min(L.length,8))});mbMake();
    const p=curPlan(),tag='profile '+(pi+1)+' '+goal+' '+w+'lb, '+days+' days',items=allItems(p);p.shop.days=days;
    // a recipe set to cook for fewer and for more days than Shopping
    p.meals.filter(m=>m.rec).forEach((m,i)=>recCd[m.id]=i%2?Math.max(1,days-1):days+3);
    // fake store packages and prices for every food (grams, or pieces)
    const st=SK(),lib=M[st.gk]=M[st.gk]||{};items.forEach(x=>{const k=wmNk(shopNm(x));if(!lib[k])lib[k]={id:'t'+Math.floor(rnd()*1e9),per:isWt(x)?[250,454,680,907][Math.floor(rnd()*4)]:[1,6,12,24][Math.floor(rnd()*4)],u:x.u,pr:Math.round((1+rnd()*9)*100)/100};if(rnd()<0.5){const L=lib[k];L.alt=[{id:'b'+Math.floor(rnd()*1e9),per:L.per*4,u:L.u,pr:Math.round(L.pr*3*100)/100}]}});
    // 1. recipes are whole
    p.meals.filter(m=>m.rec&&MB_R.find(r=>r.n===m.rec.n&&r.rg)).forEach(m=>ok(recServ(m)!=null,tag+': '+m.rec.n+' is not in the recipe ratio: '+m.items.map(x=>x.n+' '+x.q+(x.side?'(side)':'')).join(', ')));
    // 1b. every ingredient of the written recipe is on the meal (none dropped)
    p.meals.filter(m=>m.rec&&MB_R.find(r=>r.n===m.rec.n&&r.rg)).forEach(m=>{const R=MB_R.find(r=>r.n===m.rec.n);R.parts.forEach(pt=>{const ro=recRole(R,pt);if(ro&&ro[0]==='lk'&&ro[1]>0)ok(!!recItem(m,pt[1]),tag+': '+m.rec.n+' is missing '+pt[1])})});
    // 2. day totals = sum of meals; checked-off totals = plan totals
    const T=addUp(items),Tm=p.meals.map(m=>addUp(m.items)).reduce((a,t)=>({cal:a.cal+t.cal,p:a.p+t.p,c:a.c+t.c,f:a.f+t.f}),{cal:0,p:0,c:0,f:0});
    ['cal','p','c','f'].forEach(k=>ok(near(T[k],Tm[k]),tag+': day '+k+' '+T[k]+' ≠ meals '+Tm[k]));
    const r={plan:p.id,eaten:Object.fromEntries(items.map(x=>[x.id,1])),extras:[]};const E=eatenTotals(p,r);['cal','p','c','f'].forEach(k=>ok(near(E[k],T[k],0.05),tag+': all checked off '+k+' '+E[k]+' ≠ plan '+T[k]));
    // 2a. no side or simple food is past a sensible portion (e.g. 1.5 lb of potato with a pot roast)
    p.meals.forEach(m=>m.items.forEach(x=>{if(m.rec&&!x.side)return;ok(!(+x.q>senseMax(x)*1.01),tag+': '+x.n+' '+x.q+' '+x.u+' is more than a sensible portion ('+senseMax(x)+')')}));
    // 2c. the Tracker shows the day's portion only, never the store package (Dawson, 2026-12-28)
    {const x0=items.find(x=>isWt(x)&&x.cal>50);x0.brand='Test Brand Food, 10 lb Bag';const n0=x0.n;x0.n+=', 10 lb Bag';ok(!/Test Brand|10 lb Bag/.test(dayHtml(p).replace(/<[^>]+>/g,' ')),tag+': Tracker shows a store package');x0.n=n0;delete x0.brand}
    // 2d. a side saved before sides were marked, grown past a sensible portion with its recipe, comes back to one
    {const q={...p,meals:JSON.parse(JSON.stringify(p.meals))};q.meals.filter(m=>m.rec).forEach(m=>m.items.forEach(x=>{if(!x.side)return;delete x.side;if(isWt(x)&&senseMax(x)<Infinity)setQ(x,senseMax(x)*1.7)}));q.goal=addUp(allItems(q));const T0=dayMiss(addUp(allItems(q)),q.goal);sideFix(q);
      const over=q.meals.filter(m=>m.rec).flatMap(m=>m.items).some(x=>x.side&&+x.q>senseMax(x)*1.01);ok(dayMiss(addUp(allItems(q)),q.goal)<=T0+OTOL.cal,tag+': side fix moved the day off its goal');if(over)R.notes.push(tag+': side fix kept the old amounts (goal could not be met otherwise)');delete M.cleanUndo}
    // 2b. auto-adjust on a day with nothing eaten never ends further from the goal than the plan as written
    {const M0=M.balance;M.balance=true;const r0={plan:p.id,eaten:{},extras:[]},pj=projDay(p,r0,p.goal).tot,a0=dayMiss(T,p.goal),a1=dayMiss(pj,p.goal);ok(a1<=a0+1,tag+': auto-adjust ends '+Math.round(a1)+' cal off vs plan '+Math.round(a0));M.balance=M0}
    // 3. Shopping = daily amount (raw for cooked foods) × Shopping days (a recipe's Cook-for days never change it)
    const want=new Map();p.meals.forEach(m=>m.items.forEach(x=>{const k=(x.n+'|'+x.u).toLowerCase(),dd=days;want.set(k,(want.get(k)||0)+buyQ(x)*dd)}));
    const sl=shopList(p);sl.forEach(s=>ok(near(s.q*days,want.get(s.key),0.01),tag+': Shopping '+s.n+' '+(s.q*days).toFixed(2)+' ≠ '+want.get(s.key).toFixed(2)));
    ok(sl.length===want.size,tag+': Shopping has '+sl.length+' rows for '+want.size+' foods');
    // 4. packages cover the need, and the list cost = packages × price
    let lt=0;sl.forEach(s=>{const need=s.q*days,l=wmGet(p.shop,s.key,s.n);if(!l)return ok(false,tag+': no link for '+s.n);const bb=wmBuy(l,need,s.u,s.n);
      if(bb.have>0)ok(bb.have>=need-1e-6,tag+': '+s.n+' buys '+bb.have+' for '+need.toFixed(1));
      const pc=bb.parts.reduce((a,q)=>a+q.qty*q.pr,0);ok(near(bb.cost,pc,0.005),tag+': '+s.n+' cost '+bb.cost+' ≠ packages '+pc);lt+=buyCost(p.shop,s.key,s.n,s.u,need)});
    ok(near(lt,sl.reduce((a,s)=>a+bb2(s),0),0.01),tag+': list cost mismatch');function bb2(s){const l=wmGet(p.shop,s.key,s.n);return wmBuy(l,s.q*days,s.u,s.n).cost}
    // 5. cost per day = Σ food × its unit price
    const N=shopNeed(p),pc=planCost(p).t,pc2=items.reduce((a,x)=>a+unitPrice(p.shop,shopKey(x),shopNm(x),x.u,N.get(shopKey(x)))*buyQ(x),0);ok(near(pc,pc2,0.01),tag+': cost/day '+pc+' ≠ '+pc2);
    ok(lt>=pc*days-0.01,tag+': list $'+lt.toFixed(2)+' is less than '+days+' days × $'+pc.toFixed(2)+'/day');
    // 6. Cook for N days = daily × N, in the recipe card
    p.meals.filter(m=>m.rec&&m.items.length).forEach(m=>{const h=recCook(p,m,()=>1).replace(/<[^>]+>/g,' ');m.items.forEach(x=>{const t=(+x.q||0)*recCd[m.id];ok(h.includes(cookAmt(x,t)),tag+': Cook for '+recCd[m.id]+' days '+x.n+' missing '+cookAmt(x,t))})});
    // 7. food labels: calories ≈ 4P + 4C + 9F (a note, not a failure: fiber and rounding make labels differ)
    items.forEach(x=>{const m=4*x.p+4*x.c+9*x.f;if(x.cal>40&&Math.abs(m-x.cal)/x.cal>0.2)R.notes.push(x.n+': '+x.cal+' cal vs '+Math.round(m)+' from macros')});
    // 8. the plan lands near its goal
    const g=p.goal;R.notes.push(tag+': plan '+Math.round(T.cal)+' cal '+Math.round(T.p)+'P '+Math.round(T.c)+'C '+Math.round(T.f)+'F vs goal '+g.cal+' '+g.p+'P '+g.c+'C '+g.f+'F');
  }));
  // every recipe in the builder, not just the ones picked above: complete data, and whole at a small, a normal and a big portion
  mbStart();MB_R.forEach(R=>{['ing','steps','ps','rg','how','src','url'].forEach(k=>ok(R[k]!=null,R.n+' has no '+k));R.parts.forEach(pt=>ok(!!FD[pt[1]],R.n+' uses unknown food '+pt[1]));
    const t=MB_T[R.ty].find(t=>t.r===R);ok(!!t,R.n+' is not in the ideas');if(!t)return;const parts=t.slice();parts.r=R;
    (R.ty==='s'?[[18,20,6],[25,40,9]]:[[32,50,13],[45,72,18],[55,105,24]]).forEach(([p,c,f])=>{const m=mbMeal('Test',{r:R,items:mbSize(parts,{p,c,f}).items});ok(recServ(m)!=null,R.n+' is not in the recipe ratio at '+p+' g protein');
      R.parts.forEach(pt=>{const ro=recRole(R,pt);if(ro&&ro[0]==='lk'&&ro[1]>0)ok(!!recItem(m,pt[1]),R.n+' is missing '+pt[1]+' at '+p+' g protein')})})});
  // a plan like Dawson's: build muscle ~3,150 cal, cottage cheese pancake breakfast, Shopping 2 / 14 / 30 days, the recipe's Cook-for below and above
  // Shopping. Checks what the screens SAY: Shopping header, every row, "Why this much", the Meals cost card and the recipe card.
  {mbStart();Object.assign(MB,{goal:'muscle',w:185,age:24,sex:'m',ft:6,inch:0,meals:4,act:'1.725',step:5});MB.tg=mbTargets();MB.pick={};
   mbSlots().forEach((s2,i)=>{const L=mbOpts(i);const j=L.findIndex(o=>o.r&&o.r.n==='Fluffy Cottage Cheese Pancakes');MB.pick[i]=i===0&&j>=0?j:Math.floor(rnd()*Math.min(L.length,6))});mbMake();
   const p=curPlan(),items=allItems(p),st=SK(),lib=M[st.gk]=M[st.gk]||{};items.forEach(x=>{const k=wmNk(shopNm(x));if(!lib[k])lib[k]={id:'d'+Math.floor(rnd()*1e9),per:isWt(x)?680:12,u:x.u,pr:2.97,alt:[{id:'e'+Math.floor(rnd()*1e9),per:isWt(x)?2268:36,u:x.u,pr:7.48}]}});
   const txt=h=>h.replace(/<[^>]+>/g,' ').replace(/&amp;/g,'&').replace(/\\s+/g,' '),num=v=>+String(v).replace(/[$,]/g,'');
   const bm=p.meals.find(m=>m.rec);ok(!!bm,'Dawson plan: no pancake meal');
   [2,14,30].forEach(days=>[1,2,days+5].forEach(cd=>{p.shop.days=days;if(bm)recCd[bm.id]=cd;const tag='Dawson plan '+days+' days, Cook for '+cd+': ';
     const h=txt(shopHtml(p)),sl=shopList(p),N=shopNeed(p),lt=sl.reduce((a,e)=>a+buyCost(p.shop,e.key,e.n,e.u,e.q*days),0),pc=planCost(p).t;
     const m1=h.match(/This list ≈ \\$([\\d,.]+)/),m2=h.match(/you eat ≈ \\$([\\d,.]+)\\/day · \\$([\\d,.]+)\\/month/);
     ok(m1&&Math.abs(num(m1[1])-lt)<0.006,tag+'header list $'+(m1&&m1[1])+' vs '+lt.toFixed(2));ok(m2&&Math.abs(num(m2[1])-pc)<0.006,tag+'header per day $'+(m2&&m2[1])+' vs '+pc.toFixed(2));
     ok(m2&&Math.abs(num(m2[2])-Math.round(pc*DPM))<0.006,tag+'header per month');ok(lt>=pc*days-0.01,tag+'list $'+lt.toFixed(2)+' < '+days+' days × $'+pc.toFixed(2));
     ok(!/×1 days|\\b1 days\\b/.test(h),tag+'says "1 days"');
     sl.forEach(e=>{const t=e.q*days,shown=fmt(['g','ml'].includes(String(e.u).toLowerCase())&&t>=20?Math.round(t):t);ok(h.includes(shown+' '),tag+e.n+' row amount '+shown+' not shown');
       const dd=Math.max(days,bm&&bm.items.some(x=>shopKey(x)===e.key)?cd:0);const want=bm&&bm.items.some(x=>shopKey(x)===e.key)&&dd>days?null:null})
     // cottage cheese: daily × Shopping days, in whole tubs
     const cx=bm&&bm.items.find(x=>/cottage/i.test(x.n));if(cx){const need=cx.q*days,e=sl.find(z=>z.key===shopKey(cx));ok(e&&near(e.q*days,need,0.01),tag+'cottage cheese '+(e&&e.q*days)+' vs '+need);
       const bb=wmBuy(wmGet(p.shop,e.key,e.n),need,e.u,e.n);ok(bb.have>=need&&bb.have-need<Math.max(...bb.parts.map(q=>q.per)),tag+'cottage cheese packages '+bb.have+' for '+need)}
     // Meals cost card agrees with Shopping
     const r={plan:p.id,eaten:{},extras:[]},ch=txt(costHtml(p,r,()=>1)),pm=ch.match(/Plan \\/ day \\$([\\d,.]+)/),mm=ch.match(/Per month \\$([\\d,.]+)/);
     ok(pm&&Math.abs(num(pm[1])-pc)<0.006,tag+'Meals card per day $'+(pm&&pm[1])+' vs Shopping $'+pc.toFixed(2));ok(mm&&m2&&num(mm[1])===num(m2[2]),tag+'Meals card per month '+(mm&&mm[1])+' vs Shopping '+(m2&&m2[2]));
     // recipe card: Cook-for amounts and "N× the recipe"
     if(bm){const rh=txt(recHtml(bm.rec,p,bm,()=>1)),sv=recServ(bm),R0=MB_R.find(z=>z.n===bm.rec.n);ok(sv!=null,tag+'pancakes not whole');
       bm.items.forEach(x=>ok(rh.includes(cookAmt(x,(+x.q||0)*cd)),tag+'recipe card '+x.n+' × '+cd));
       ok(!/serving|it makes|× the recipe/i.test(rh),tag+'recipe card still says how many servings/meals it makes');
       ok(!/\\b1 days\\b/.test(rh),tag+'recipe card says "1 days"')}
   }))}
  // Meals day view: each meal header = the rows under it; ring "of N cal" = checked-off food; Home food card agrees; nutrients plan view counts every food once
  {const p=curPlan(),items=allItems(p);mDate=todayIso;M.balance=true;const r=M.days[todayIso]={plan:p.id,eaten:{},extras:[]};
   items.forEach((x,i)=>{if(i%3===0)r.eaten[x.id]=i%6===0?1.5:1});const sk=items.find((x,i)=>i%3===1);if(sk)(r.gs=r.gs||{})[sk.id]=1;
   r.extras.push({id:'x1',n:'Protein bar',q:1,u:'bar',cal:200,p:20,c:22,f:7});const txt=h=>h.replace(/<[^>]+>/g,' ').replace(/\\s+/g,' '),num=v=>+String(v).replace(/,/g,'');
   const H=dayHtml(p),doc=new DOMParser().parseFromString('<div>'+H+'</div>','text/html');let hsum=0;const mvs=[];
   doc.querySelectorAll('.meal[data-meal]').forEach(md=>{const hd=md.querySelector(':scope > .mtot');if(!hd)return;const mv=[...hd.querySelectorAll('b,i')].map(e=>num(e.textContent.replace(/[^\\d,.]/g,'')));const hc=mv[0];hsum+=hc;mvs.push(mv);
     let rs=0;md.querySelectorAll(':scope > .fi').forEach(fi=>{const m2=fi.textContent.match(/([\\d,.]+) cal ·/);if(m2&&!fi.classList.contains('skp'))rs+=num(m2[1])});const sz=md.querySelector(':scope > .sznote'),szm=sz&&sz.textContent.match(/([\\d,.]+) cal ·/);if(szm)rs+=num(szm[1]);
     ok(Math.abs(hc-rs)<=0.11*Math.max(1,md.querySelectorAll(':scope > .fi').length),'Day view: '+md.querySelector('h3').textContent+' header '+hc+' cal ≠ rows '+rs.toFixed(1))});
   const pj=projDay(p,r,dayGoal(p,todayIso).g).tot.cal;ok(Math.abs(hsum+200-pj)<=mvs.length,'Day view: meal totals + extras '+(hsum+200).toFixed(1)+' ≠ end-of-day '+pj.toFixed(1));
   // Day total card = every meal total + Other food, exactly; and ≈ the end-of-day projection for cal, P, C, F
   {const PJ=projDay(p,r,dayGoal(p,todayIso).g).tot,dt=['cal','p','c','f'].map(k=>doc.querySelector('[data-tot='+k+']')).map(e=>e?num(e.textContent.replace(/[^\\d,.]/g,'')):NaN),om=doc.querySelector('.meal:not([data-meal]) > .mtot'),ov=om?[...om.querySelectorAll('b,i')].map(e=>num(e.textContent.replace(/[^\\d,.]/g,''))):[0,0,0,0];
    ['cal','p','c','f'].forEach((k,i)=>{const sm=mvs.reduce((a,v)=>a+v[i],0)+ov[i];ok(dt[i]===sm,'Day total '+k+' '+dt[i]+' ≠ meals + other food '+sm);ok(Math.abs(dt[i]-PJ[k])<=mvs.length+1,'Day total '+k+' '+dt[i]+' ≠ end-of-day '+PJ[k].toFixed(1))})}
   const ate=eatenTotals(p,r),rm=txt(H).match(/cal · ([\\d,]+) eaten/);ok(rm&&num(rm[1])===Math.round(ate.cal),'Day view ring '+(rm&&rm[1])+' ≠ eaten '+Math.round(ate.cal));
   const hm=txt((renderHome(),document.querySelector('#home').innerHTML)),hl=hm.match(/([\\d,]+) cal (left|over)/),tl=txt(H).match(/([\\d,]+) (left to eat|over)/);ok(hl&&tl&&hl[1]===tl[1],'Home food card '+(hl&&hl[0])+' ≠ Tracker '+(tl&&tl[0]));
   {const hp=hm.match(/([\\d,]+) g protein to go/),tp=doc.querySelector('[data-tot=p]'),te=Math.round(ate.p);if(hp&&tp)ok(num(hp[1])===num(tp.textContent.replace(/[^\\d,.]/g,''))-te,'Home protein to go '+hp[1]+' ≠ Tracker '+tp.textContent+' − '+te+' eaten')}
   // Edit plan: each meal total and "Plan adds up to" are the Tracker's numbers for the plan as written
   {const E=new DOMParser().parseFromString('<div>'+editHtml(p)+'</div>','text/html');p.meals.forEach((m,mi)=>{const el=E.querySelector('[data-mi="'+mi+'"] .mtot');if(!el)return;const v=[...el.querySelectorAll('b,i')].map(e=>num(e.textContent.replace(/[^\\d,.]/g,'')));const t=mealShownTot(m);ok(v[0]===t.cal&&v[1]===t.p,'Edit plan '+m.n+' total '+v+' ≠ Tracker way '+JSON.stringify(t))});
    const pt=E.querySelector('#pTot').textContent,T2=planShownTot(p);ok(pt.includes(Math.round(T2.cal).toLocaleString()+' cal'),'Edit plan total '+pt+' ≠ '+T2.cal)}
   const ne=nutSum(eatenList(p,r));ok(Math.abs(ne.kcal-ate.cal)<0.5,'Nutrients eaten calories '+ne.kcal.toFixed(1)+' ≠ eaten '+ate.cal.toFixed(1));
   const ns=nutSum(planList(p));ok(Math.abs(ns.kcal-addUp(items).cal)<0.5,'Nutrients plan calories '+ns.kcal.toFixed(1)+' ≠ plan '+addUp(items).cal.toFixed(1));
   // weight: the 7-day average number = the last point of the 7-day line
   S.bw=[];for(let i=40;i>=0;i-=(i%9===0?4:1)){const d=new Date(today);d.setDate(d.getDate()-i);S.bw.push({date:iso(d),w:180+Math.sin(i)*2-i*0.05})}
   const sm=smooth(bwSorted());ok(Math.abs(Math.round(sm[sm.length-1].w*10)/10-avgW())<1e-9,'Weight: 7-day average '+avgW()+' ≠ chart line '+sm[sm.length-1].w);
   // workouts: Home "N of M done" = exercises the workout tab shows as done (all sets with weight and reps; stretches by their check)
   {const keep=JSON.stringify({lib:S.lib,mob:S.mobDone||null,plan:S.plan});
    ['Bench Press','Barbell Row','Bicep Curl','Back Squat','Cat-Cow Stretch'].forEach(n=>{S.lib[n]={sets:blankSets(),log:[],real:true}});
    S.plan[todayKey]={ex:['Bench Press','Barbell Row','Bicep Curl','Back Squat','Cat-Cow Stretch']};
    let L=[];try{L=shownList(todayKey,todayIso)}catch(e){}
    if(L.length){let want=0;
     L.forEach((n,i)=>{const ex=S.lib[n];if(!ex)return;if(ex.mob||isMob(n)){if(i%2===1){S.mobDone=S.mobDone||{};(S.mobDone[todayIso]=S.mobDone[todayIso]||{})[n]=1;want++}return}
       const k=ex.sets.length,full=i%3===0,part=i%3===1;if(!full&&!part)return;ex.log=ex.log||[];
       ex.log.push({date:todayIso,w:ex.sets.map((_,j)=>full||j===0?'100':''),r:ex.sets.map((_,j)=>full||j===0?'8':'')});if(full||k===1)want++});
     const hm=txt((renderHome(),document.querySelector('#home').innerHTML)),dm=hm.match(/(\\d+) of (\\d+) done/),all=/All done/.test(hm);
     ok(all?want===L.length:want===0?!dm:(dm&&+dm[1]===want&&+dm[2]===L.length),'Home workout card '+(dm?dm[0]:all?'All done':'none')+' vs '+want+' of '+L.length+' done');
     ok(L.filter(n=>exState(n,todayIso).st==='done').length===want,'Workout tab done count vs logged sets');
     }
    else R.fail.push('Workout check: no exercises shown');const o=JSON.parse(keep);S.lib=o.lib;S.mobDone=o.mob||undefined;S.plan=o.plan}
   delete M.days[todayIso]}
  R.notes=[...new Set(R.notes)];return R})()`),PROFILES);
  console.log(`Checks passed: ${res.pass}\nChecks failed: ${res.fail.length}`);res.fail.forEach(f=>console.log('  ✗ '+f));console.log('Notes:');res.notes.forEach(n=>console.log('  · '+n));
  if(errs.length)console.log('Page errors:',errs);await b.close();process.exit(res.fail.length||errs.length?1:0)})();
