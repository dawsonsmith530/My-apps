// End-to-end number check for FORM (lift-log/index.html).
// Builds meal plans for several made-up profiles in headless Chromium, links every food to a fake store package with a price,
// then checks that every number agrees across screens:
//   recipes are whole · Cook-for = daily × days · Shopping = daily × days (raw weight for cooked foods) · packages cover what's needed ·
//   list cost = Σ packages × price · cost per day = Σ foods × unit price · day totals = Σ meals · checked-off totals = plan totals
// Run: node tools/check-numbers.js   (needs Playwright; PLAYWRIGHT_PATH can point at its folder)
const fs=require('fs'),path=require('path');
const pw=require(process.env.PLAYWRIGHT_PATH||(()=>{try{return require.resolve('playwright')}catch(e){return '/opt/node-tools/node_modules/playwright'}})());
const SRC=path.join(__dirname,'..','lift-log','index.html');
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
    p.meals.filter(m=>m.rec).forEach((m,i)=>m.cd=i%2?Math.max(1,days-1):days+3);
    // fake store packages and prices for every food (grams, or pieces)
    const st=SK(),lib=M[st.gk]=M[st.gk]||{};items.forEach(x=>{const k=wmNk(shopNm(x));if(!lib[k])lib[k]={id:'t'+Math.floor(rnd()*1e9),per:isWt(x)?[250,454,680,907][Math.floor(rnd()*4)]:[1,6,12,24][Math.floor(rnd()*4)],u:x.u,pr:Math.round((1+rnd()*9)*100)/100}});
    // 1. recipes are whole
    p.meals.filter(m=>m.rec&&MB_R.find(r=>r.n===m.rec.n&&r.rg)).forEach(m=>ok(recServ(m)!=null,tag+': '+m.rec.n+' is not in the recipe ratio: '+m.items.map(x=>x.n+' '+x.q+(x.side?'(side)':'')).join(', ')));
    // 2. day totals = sum of meals; checked-off totals = plan totals
    const T=addUp(items),Tm=p.meals.map(m=>addUp(m.items)).reduce((a,t)=>({cal:a.cal+t.cal,p:a.p+t.p,c:a.c+t.c,f:a.f+t.f}),{cal:0,p:0,c:0,f:0});
    ['cal','p','c','f'].forEach(k=>ok(near(T[k],Tm[k]),tag+': day '+k+' '+T[k]+' ≠ meals '+Tm[k]));
    const r={plan:p.id,eaten:Object.fromEntries(items.map(x=>[x.id,1])),extras:[]};const E=eatenTotals(p,r);['cal','p','c','f'].forEach(k=>ok(near(E[k],T[k],0.05),tag+': all checked off '+k+' '+E[k]+' ≠ plan '+T[k]));
    // 3. Shopping = daily amount (raw for cooked foods) × max(Shopping days, recipe cook days)
    const want=new Map();p.meals.forEach(m=>m.items.forEach(x=>{const k=(x.n+'|'+x.u).toLowerCase(),dd=Math.max(days,m.cd||0);want.set(k,(want.get(k)||0)+buyQ(x)*dd)}));
    const sl=shopList(p);sl.forEach(s=>ok(near(s.q*days,want.get(s.key),0.01),tag+': Shopping '+s.n+' '+(s.q*days).toFixed(2)+' ≠ '+want.get(s.key).toFixed(2)));
    ok(sl.length===want.size,tag+': Shopping has '+sl.length+' rows for '+want.size+' foods');
    // 4. packages cover the need, and the list cost = packages × price
    let lt=0;sl.forEach(s=>{const need=s.q*days,l=wmGet(p.shop,s.key,s.n);if(!l)return ok(false,tag+': no link for '+s.n);const bb=wmBuy(l,need,s.u,s.n);
      if(bb.have>0)ok(bb.have>=need-1e-6,tag+': '+s.n+' buys '+bb.have+' for '+need.toFixed(1));
      const pc=bb.parts.reduce((a,q)=>a+q.qty*q.pr,0);ok(near(bb.cost,pc,0.005),tag+': '+s.n+' cost '+bb.cost+' ≠ packages '+pc);lt+=buyCost(p.shop,s.key,s.n,s.u,need)});
    ok(near(lt,sl.reduce((a,s)=>a+bb2(s),0),0.01),tag+': list cost mismatch');function bb2(s){const l=wmGet(p.shop,s.key,s.n);return wmBuy(l,s.q*days,s.u,s.n).cost}
    // 5. cost per day = Σ food × its unit price
    const pc=planCost(p).t,pc2=items.reduce((a,x)=>a+unitPrice(p.shop,shopKey(x),shopNm(x),x.u)*buyQ(x),0);ok(near(pc,pc2,0.01),tag+': cost/day '+pc+' ≠ '+pc2);
    // 6. Cook for N days = daily × N, in the recipe card
    p.meals.filter(m=>m.rec&&m.items.length).forEach(m=>{const h=recCook(p,m,()=>1).replace(/<[^>]+>/g,' ');m.items.forEach(x=>{const t=(+x.q||0)*m.cd;ok(h.includes(cookAmt(x,t)),tag+': Cook for '+m.cd+' days '+x.n+' missing '+cookAmt(x,t))})});
    // 7. food labels: calories ≈ 4P + 4C + 9F (a note, not a failure: fiber and rounding make labels differ)
    items.forEach(x=>{const m=4*x.p+4*x.c+9*x.f;if(x.cal>40&&Math.abs(m-x.cal)/x.cal>0.2)R.notes.push(x.n+': '+x.cal+' cal vs '+Math.round(m)+' from macros')});
    // 8. the plan lands near its goal
    const g=p.goal;R.notes.push(tag+': plan '+Math.round(T.cal)+' cal '+Math.round(T.p)+'P '+Math.round(T.c)+'C '+Math.round(T.f)+'F vs goal '+g.cal+' '+g.p+'P '+g.c+'C '+g.f+'F');
  }));R.notes=[...new Set(R.notes)];return R})()`),PROFILES);
  console.log(`Checks passed: ${res.pass}\nChecks failed: ${res.fail.length}`);res.fail.forEach(f=>console.log('  ✗ '+f));console.log('Notes:');res.notes.forEach(n=>console.log('  · '+n));
  if(errs.length)console.log('Page errors:',errs);await b.close();process.exit(res.fail.length||errs.length?1:0)})();
