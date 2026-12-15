/* TurnTray agencies: which agency each person belongs to, and where that agency's data lives.
   Shared by index.html and bio.html. Keep in sync with richies.rules.

   Firestore layout
     directory/{email}                 -> {agencyId}   which agency a person belongs to (one per person)
     agencies/{agencyId}               -> {name, status: 'pending'|'active'|'rejected', accounts:[{c,n,t}], ...}
     agencies/{agencyId}/members/...   team list (was members/...)
     agencies/{agencyId}/requests/...  and every other collection the app uses, unchanged inside */
(function(){
  const OWNER_EMAIL = 'richardmascarenas2@gmail.com';
  const VIEW_KEY = 'tt-owner-agency';   // the owner can open any agency; remembered on this device

  const lower = s => String(s||'').trim().toLowerCase();
  const isOwnerEmail = email => lower(email) === OWNER_EMAIL;

  /* doc()/collection() that point inside one agency. Everything else (batch, transactions) uses db as before. */
  function scoped(db, agencyId){
    const base = 'agencies/' + agencyId + '/';
    return {
      agencyId,
      doc: p => db.doc(base + p),
      collection: p => db.collection(base + p),
      agencyDoc: () => db.doc('agencies/' + agencyId)
    };
  }

  /* Works out where a signed-in person goes.
     Returns {state, agencyId, agency, member}
       state 'active'   -> open the agency
             'pending'  -> their agency application is waiting for approval
             'rejected' -> their agency application wasn't approved
             'unpaid'   -> approved, but the free trial is over and there's no payment on record
             'none'     -> not in any agency yet (ask an admin to add them, or apply) */
  async function resolve(db, user){
    const email = lower(user.email);
    const owner = isOwnerEmail(email);
    let agencyId = null;
    // The hourly Google Sheet sync (?sync) always writes to the owner's own agency, never one they're just viewing.
    const syncing = new URLSearchParams(location.search).has('sync');
    if(owner && !syncing){ try{ agencyId = localStorage.getItem(VIEW_KEY) || null; }catch(e){} }
    if(!agencyId){
      try{ const d = await db.doc('directory/' + email).get(); if(d.exists) agencyId = d.data().agencyId || null; }
      catch(e){ console.warn('directory', e); }
    }
    // The owner always gets in: with no agency of their own yet, they land in an empty admin
    // agency from which they can approve agencies and open any of them.
    if(!agencyId && owner){
      agencyId = 'turntray-admin';
      try{
        const ref = db.doc('agencies/' + agencyId);
        if(!(await ref.get()).exists) await ref.set({name:'TurnTray admin', status:'active', accounts:[], createdByEmail:email, createdAt:Date.now()});
      }catch(e){ console.warn('admin agency', e); }
    }
    if(!agencyId) return {state:'none'};
    let agency = null;
    try{ const a = await db.doc('agencies/' + agencyId).get(); if(a.exists) agency = {id:agencyId, ...a.data()}; }
    catch(e){ console.warn('agency', e); }
    if(!agency){
      if(owner){ try{ localStorage.removeItem(VIEW_KEY); }catch(e){} }
      return {state:'none', agencyId};
    }
    let member = null;
    try{ const m = await db.doc('agencies/' + agencyId + '/members/' + email).get(); if(m.exists) member = m.data(); }
    catch(e){ console.warn('member', e); }
    const status = agency.status || 'pending';
    if(owner) return {state:'active', agencyId, agency, member};
    if(status === 'pending') return {state:'pending', agencyId, agency, member};
    if(status !== 'active') return {state:'rejected', agencyId, agency, member};
    if(!member) return {state:'none', agencyId};
    if(!billing(agency).ok) return {state:'unpaid', agencyId, agency, member};
    return {state:'active', agencyId, agency, member};
  }

  /* ---------- Paid access ----------
     agencies/{id}: freeAccess (true = never pays, e.g. Arthrex Portland), trialEndsAt and paidThrough (ms).
     An agency approved before billing existed has no trialEndsAt and counts as free.
     Keep in sync with agencyActive() in richies.rules. */
  const DAY = 864e5;
  const DEFAULT_PRICE = '$500/month';   // shown until a price is saved under Agencies -> Billing
  function billing(agency, now){
    now = now || Date.now();
    const a = agency || {};
    if(a.freeAccess === true || a.trialEndsAt === undefined) return {ok:true, mode:'free'};
    const paid = +a.paidThrough || 0, trial = +a.trialEndsAt || 0;
    if(paid > now) return {ok:true, mode:'paid', until:paid, daysLeft:Math.ceil((paid-now)/DAY)};
    if(trial > now) return {ok:true, mode:'trial', until:trial, daysLeft:Math.ceil((trial-now)/DAY)};
    return {ok:false, mode:'expired', until:Math.max(paid, trial)};
  }
  /* Owner's billing settings (config/billing): Stripe payment link, price label, trial length. */
  async function billingConfig(db){
    try{ const d = await db.doc('config/billing').get(); const c = {trialDays:14, priceLabel:'', paymentLink:'', ...(d.exists ? d.data() : {})}; if(!c.priceLabel) c.priceLabel = DEFAULT_PRICE; return c; }
    catch(e){ return {trialDays:14, priceLabel:DEFAULT_PRICE, paymentLink:''}; }
  }
  /* Stripe payment link, tagged with the agency id so the payment shows which agency paid. */
  function payUrl(cfg, agencyId, email){
    if(!cfg || !/^https:\/\//.test(cfg.paymentLink||'')) return '';
    const u = new URL(cfg.paymentLink);
    u.searchParams.set('client_reference_id', agencyId);
    if(email) u.searchParams.set('prefilled_email', email);
    return u.toString();
  }
  function addMonth(ms){ const d = new Date(ms); d.setMonth(d.getMonth()+1); return d.getTime(); }

  /* ---------- Logos ----------
     Each agency picks its own images (agencies/{id}/meta/branding: logo, bioLogo, popup as small image data).
     Agencies that haven't picked any get the plain TurnTray icons. The last agency's images are remembered
     on the device so the sign-in screens show them too. */
  const BRAND_KEY = 'tt-brand';
  const BUILTIN = { portland: {logo:'brands/portland/logo.png', bioLogo:'brands/portland/bio-logo.png', popup:'brands/portland/popup.png'} };
  const DEFAULT = {logo:'icon-192.png', bioLogo:'bio-icon-192.png', popup:''};
  function cachedBranding(){ try{ return JSON.parse(localStorage.getItem(BRAND_KEY)||'null'); }catch(e){ return null; } }
  async function loadBranding(db, agencyId){
    let b = {};
    try{ const d = await db.doc('agencies/' + agencyId + '/meta/branding').get(); if(d.exists) b = d.data(); }catch(e){ console.warn('branding', e); }
    const base = BUILTIN[agencyId] || {};
    const out = {agencyId, logo: b.logo || base.logo || '', bioLogo: b.bioLogo || base.bioLogo || '', popup: b.popup || base.popup || ''};
    try{ localStorage.setItem(BRAND_KEY, JSON.stringify(out)); }catch(e){}
    return out;
  }
  /* page: 'inv' or 'bio'. Swaps every logo on the page (header, sign-in screens, app menu, tab icon). */
  function applyBranding(b, page){
    b = b || cachedBranding() || {};
    const inv = b.logo || DEFAULT.logo, bio = b.bioLogo || DEFAULT.bioLogo;
    const mine = page === 'bio' ? bio : inv;
    document.querySelectorAll('[data-logo]').forEach(img => { img.src = img.dataset.logo === 'bio' ? bio : (img.dataset.logo === 'inv' ? inv : mine); });
    ['icon','apple-touch-icon'].forEach(rel => { const l = document.querySelector(`link[rel="${rel}"]`); if(l) l.href = mine; });
  }
  function popupImage(){ const b = cachedBranding(); return (b && b.popup) || ''; }

  /* Shrinks a picked image file to a small square-ish image stored as text (well under Firestore's 1 MB). */
  function imageToData(file, max){
    max = max || 256;
    return new Promise((res, rej) => {
      const r = new FileReader();
      r.onerror = () => rej(new Error('Could not read that file.'));
      r.onload = () => { const img = new Image(); img.onerror = () => rej(new Error('That file isn’t an image.'));
        img.onload = () => { const k = Math.min(1, max / Math.max(img.width, img.height)); const c = document.createElement('canvas');
          c.width = Math.round(img.width*k); c.height = Math.round(img.height*k); c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
          let out = c.toDataURL('image/png'); if(out.length > 300000) out = c.toDataURL('image/jpeg', 0.85); res(out); };
        img.src = r.result; };
      r.readAsDataURL(file);
    });
  }

  /* Owner only: open a different agency on this device. */
  function ownerOpen(agencyId){
    try{ if(agencyId) localStorage.setItem(VIEW_KEY, agencyId); else localStorage.removeItem(VIEW_KEY); }catch(e){}
    location.reload();
  }

  /* An agency's accounts as [code, name, territory] rows (the shape the app has always used). */
  function accountsOf(agency){
    return ((agency && agency.accounts) || []).map(a => [String(a.c||''), String(a.n||''), String(a.t||'')]).filter(a => a[0]);
  }
  /* "CODE, Name, Territory" lines <-> stored accounts. */
  function accountsToText(agency){
    return accountsOf(agency).map(a => a.filter((x,i) => i<2 || x).join(', ')).join('\n');
  }
  function accountsFromText(text){
    const seen = new Set(), out = [];
    String(text||'').split(/\r?\n/).forEach(line => {
      const parts = line.split(/\t|,/).map(s => s.trim());
      const c = parts[0]; if(!c || seen.has(c.toUpperCase())) return;
      seen.add(c.toUpperCase());
      out.push({c, n: parts[1] || '', t: parts.slice(2).join(', ').trim()});
    });
    return out;
  }

  /* Put the agency's name everywhere the page shows it (elements with data-agency-name). */
  function brand(agency){
    const name = (agency && agency.name) || 'TurnTray';
    document.querySelectorAll('[data-agency-name]').forEach(el => { el.textContent = name; });
  }

  function slugify(name){
    const s = lower(name).normalize('NFKD').replace(/[̀-ͯ]/g,'').replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,40);
    return s || 'agency';
  }

  /* Someone signs up a new agency. It waits as "pending" until the owner approves it. */
  async function applyForAgency(db, user, form){
    const email = lower(user.email);
    const agencyId = slugify(form.agencyName) + '-' + Math.random().toString(36).slice(2,6);
    const now = Date.now();
    const b = db.batch();
    b.set(db.doc('agencies/' + agencyId), {
      name: form.agencyName.trim(), status: 'pending', region: (form.region||'').trim(), phone: (form.phone||'').trim(),
      note: (form.note||'').trim(), createdByEmail: email, createdByName: form.yourName.trim(), createdAt: now, accounts: []
    });
    b.set(db.doc('directory/' + email), {agencyId, addedAt: now, addedBy: email});
    b.set(db.doc('agencies/' + agencyId + '/members/' + email), {name: form.yourName.trim(), admin: true, role: 'inventory', territories: [], addedBy: email, addedAt: now});
    await b.commit();
    return agencyId;
  }

  /* Leave a pending or rejected application so the person can apply again or be added elsewhere. */
  async function withdraw(db, user){
    await db.doc('directory/' + lower(user.email)).delete();
  }

  /* Admins add someone to their agency. Fails if that email already belongs to a different agency. */
  async function addMember(db, agencyId, email, data){
    email = lower(email);
    const b = db.batch();
    b.set(db.doc('directory/' + email), {agencyId, addedAt: Date.now()}, {merge:true});
    b.set(db.doc('agencies/' + agencyId + '/members/' + email), data, {merge:true});
    try{ await b.commit(); }
    catch(e){
      if(e && e.code === 'permission-denied'){ const err = new Error(`${email} already belongs to another agency on TurnTray. They need to be removed there first.`); err.code = 'other-agency'; throw err; }
      throw e;
    }
  }
  async function removeMember(db, agencyId, email){
    email = lower(email);
    const b = db.batch();
    b.delete(db.doc('agencies/' + agencyId + '/members/' + email));
    b.delete(db.doc('directory/' + email));
    try{ await b.commit(); }
    catch(e){
      // Their directory entry already points elsewhere (or is gone): just take them off this team.
      if(e && e.code === 'permission-denied') await db.doc('agencies/' + agencyId + '/members/' + email).delete();
      else throw e;
    }
  }

  window.TT = { billing, billingConfig, payUrl, addMonth, loadBranding, applyBranding, cachedBranding, popupImage, imageToData, OWNER_EMAIL, isOwnerEmail, scoped, resolve, ownerOpen, accountsOf, accountsToText, accountsFromText, brand, applyForAgency, withdraw, addMember, removeMember };
})();

/* "Fit to screen": an opt-in fix for phones (like the iPhone Duo) that show the app narrower than the screen.
   Saved per device. When on, the page can't be zoomed out, nothing can be wider than the screen, and if the
   phone reports a screen wider than the page it's given, the page is laid out at the full screen width. */
(function(){
  const KEY = 'tt-fit-screen';
  const isOn = ()=>{ try{ return localStorage.getItem(KEY)==='1'; }catch(e){ return false; } };
  const meta = ()=>document.querySelector('meta[name="viewport"]');
  const BASE = 'width=device-width,initial-scale=1,viewport-fit=cover';
  function portraitScreenWidth(){
    const s = window.screen || {}; const w = s.width||0, h = s.height||0;
    return window.innerHeight >= window.innerWidth ? Math.min(w,h) : Math.max(w,h);
  }
  function apply(){
    const m = meta(); if(!m) return;
    document.documentElement.classList.toggle('fit-screen', isOn());
    if(!isOn()){ m.setAttribute('content', BASE); return; }
    const sw = portraitScreenWidth();
    // Only phones and tablets: on a computer the window is meant to be narrower than the screen.
    const touch = (navigator.maxTouchPoints||0) > 0 && window.matchMedia && matchMedia('(pointer:coarse)').matches;
    const wider = touch && sw && sw > document.documentElement.clientWidth + 8;
    m.setAttribute('content', (wider ? `width=${sw}` : 'width=device-width') + ',initial-scale=1,minimum-scale=1,viewport-fit=cover');
  }
  const css = document.createElement('style');
  css.textContent = 'html.fit-screen,html.fit-screen body{overflow-x:hidden;max-width:100%;}html.fit-screen body{min-width:0;}'
    + '.fit-box{margin:16px 0 0;padding-top:14px;border-top:1px solid var(--line,#e3e8ef);}'
    + '.fit-box label{display:flex;align-items:center;gap:10px;font-weight:600;cursor:pointer;}'
    + '.fit-box input{width:20px;height:20px;flex:none;margin:0;}'
    + '.fit-box .fit-info{color:var(--sub,#667085);font-size:.74rem;margin-top:6px;font-variant-numeric:tabular-nums;}';
  document.head.appendChild(css);
  function info(){
    const cs = getComputedStyle(document.documentElement);
    const probe = document.createElement('div'); probe.style.cssText='position:fixed;left:0;top:0;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);visibility:hidden;';
    document.body.appendChild(probe); const p = getComputedStyle(probe);
    const sa = [p.paddingTop,p.paddingRight,p.paddingBottom,p.paddingLeft].map(x=>parseInt(x)||0).join('/');
    probe.remove();
    const vv = window.visualViewport;
    return `Screen ${screen.width}×${screen.height} · page ${document.documentElement.clientWidth} · window ${window.innerWidth} · view ${vv?Math.round(vv.width):'?'} @${vv?vv.scale.toFixed(2):'?'} · wide ${document.documentElement.scrollWidth} · safe ${sa} · ${window.devicePixelRatio}x${navigator.standalone?' · home screen':''}`;
  }
  function addToggle(){
    const sec = document.querySelector('#view-account .panel');
    if(!sec || sec.querySelector('.fit-box')) return;
    const box = document.createElement('div'); box.className = 'fit-box';
    box.innerHTML = '<label><input type="checkbox" id="fit-screen-on"> Fit to screen (iPhone Duo)</label>'
      + '<p class="hint" style="margin:6px 0 0;">Turn this on if the app looks narrower than your screen or has a blank strip down the side. It only changes this phone. Turn it off if anything looks worse.</p>'
      + '<div class="fit-info"></div>';
    const signout = sec.querySelector('.danger-btn');
    sec.insertBefore(box, signout);
    const cb = box.querySelector('input'); cb.checked = isOn();
    const show = ()=>{ box.querySelector('.fit-info').textContent = info(); };
    cb.addEventListener('change', ()=>{
      try{ localStorage.setItem(KEY, cb.checked ? '1' : '0'); }catch(e){}
      apply(); setTimeout(show, 300);
      // Some phones only pick up the new layout after a fresh load.
      setTimeout(()=>location.reload(), 600);
    });
    show();
    window.addEventListener('resize', show);
  }
  apply();
  window.addEventListener('orientationchange', ()=>setTimeout(apply, 300));
  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addToggle); else addToggle();
})();
