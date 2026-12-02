import {collection,doc,onSnapshot,runTransaction} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';
import {STAGES,CLOSED,text,validDate,newId,normaliseListing,validateListing,applyChecklist,transition,appendHistory,actionQueue,listingGci,gciSummary,prepareOperation,mergeVisible,assertRevision} from './operating-system-data.js';
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const dollars=v=>new Intl.NumberFormat('en-AU',{style:'currency',currency:'AUD',maximumFractionDigits:0}).format(v||0);
const dateLabel=d=>validDate(d)?new Date(d+'T12:00:00Z').toLocaleDateString('en-AU',{day:'numeric',month:'short',year:'numeric'}):'Not set';
export function createOperatingSystem(env){
  let context=null,key='',generation=0,unsubscribe=null,records=[],outbox=[],ready=false,denied=false,message='',busy=false,retryTimer=0;
  let page='listings',selected='',detailTab='overview',editor=null,viewDraft=null,search='',stage='Active',chaseDue=false,mine=false,period='fy',resume=false,restorePending=false;
  const root=()=>document.getElementById('listingsView');
  const same=token=>token===generation&&context&&env.context().uid===context.uid&&env.context().mode===context.mode&&(env.context().mode==='team'?env.context().teamId:'solo')===context.scope;
  const visible=()=>denied?[]:mergeVisible(records,outbox);
  const byId=id=>visible().find(l=>l.id===id);
  const members=()=>{const list=env.members().map(m=>({uid:m.uid,name:m.name||m.email?.split('@')[0]||'Agent'}));if(context&&!list.some(m=>m.uid===context.uid))list.push({uid:context.uid,name:env.name()});return list};
  const name=uid=>members().find(m=>m.uid===uid)?.name||(uid?'Former team member':'Unassigned');
  const ref=id=>context.mode==='team'?doc(env.db(),'teams',context.scope,'listings',id):doc(env.db(),'users',context.uid,'listings',id);
  function persist(nextRecords=records,nextOutbox=outbox){
    const payload={records:nextRecords,outbox:nextOutbox,page,selected,detailTab,viewDraft,resume,stage,mine,period};
    localStorage.setItem(key,JSON.stringify(payload));
  }
  function savePlace(){if(!context)return;try{persist()}catch{env.toast('Workspace state could not be saved on this device.')}}
  function stop(){
    generation++;unsubscribe?.();unsubscribe=null;clearTimeout(retryTimer);retryTimer=0;context=null;key='';records=[];outbox=[];ready=false;denied=false;busy=false;message='';editor=null;viewDraft=null;selected='';page='listings';resume=false;restorePending=false;
    if(root())root().replaceChildren();const schedule=document.getElementById('osSchedule');if(schedule){schedule.replaceChildren();schedule.hidden=true;}
  }
  function syncContext(){
    const c=env.context();const scope=c.mode==='team'?c.teamId:c.mode==='solo'?'solo':'';
    if(!c.uid||c.uid==='local'||!scope||!env.db()){if(context)stop();return}
    const nextKey='agnt:os:v1:'+c.uid+':'+scope;if(nextKey===key)return;
    stop();context={uid:c.uid,scope,mode:c.mode};key=nextKey;const token=generation;
    try{const cached=JSON.parse(localStorage.getItem(key)||'null');if(cached){records=(cached.records||[]).map(normaliseListing);outbox=(cached.outbox||[]).filter(op=>op.ownerUid===c.uid&&op.scope===scope);page=['listings','chase','gci'].includes(cached.page)?cached.page:'listings';selected=cached.selected||'';detailTab=cached.detailTab||'overview';viewDraft=cached.viewDraft||null;stage=cached.stage||'Active';mine=Boolean(cached.mine);period=cached.period||'fy';resume=Boolean(cached.resume);restorePending=resume;}}
    catch{message='Workspace cache could not be read. Cloud records will load; do not clear app data if you have unsynced work.'}
    const collectionRef=c.mode==='team'?collection(env.db(),'teams',scope,'listings'):collection(env.db(),'users',c.uid,'listings');
    unsubscribe=onSnapshot(collectionRef,{includeMetadataChanges:true},snap=>{
      if(!same(token))return;records=snap.docs.map(d=>normaliseListing({...d.data(),id:d.id}));ready=true;denied=false;
      try{persist()}catch{message='Cloud records loaded. Device storage is full; new edits cannot be saved until space is available.'}
      render();renderSchedule();flush();
    },error=>{if(!same(token))return;ready=true;denied=error.code==='permission-denied';message=denied?'Listing access is unavailable. Apply the AGNT OS rules included in this release, or ask your team owner to check membership.':'Listing sync is unavailable. Saved work remains on this device.';render();renderSchedule()});
    renderSchedule();flush();
  }
  function status(){return denied?message:!navigator.onLine?'Offline · changes saved on this device':outbox.some(o=>o.state==='blocked')?'Some changes need review':outbox.length?`${outbox.length} change${outbox.length===1?'':'s'} waiting to sync`:!ready?'Connecting to listing workspace…':message||'Listings up to date'}
  function later(){clearTimeout(retryTimer);retryTimer=setTimeout(()=>{if(context)flush()},15000)}
  async function flush(){
    if(busy||!context||denied||!navigator.onLine)return;busy=true;const token=generation;
    try{for(;;){
      if(!same(token))return;const op=outbox.find(o=>o.state==='pending');if(!op)break;
      try{
        const target=ref(op.listingId),actor=context.uid;
        await runTransaction(env.db(),async tx=>{const snapshot=await tx.get(target);if(snapshot.exists()&&snapshot.data().lastOperationId===op.id)return;assertRevision(snapshot.exists()?Number(snapshot.data().revision)||0:0,op.expectedRevision);tx.set(target,{...op.record,updatedBy:actor});});
        if(!same(token))return;
        // Keep the transaction receipt in the cache until the listener catches up.
        const existing=records.find(r=>r.id===op.listingId);if(!existing||existing.revision<op.record.revision)records=[...records.filter(r=>r.id!==op.listingId),op.record];
        outbox=outbox.filter(o=>o.id!==op.id);message='';try{persist()}catch{message='Synced to cloud. Device cache could not update.'}
      }catch(error){
        if(!same(token))return;
        if(['os/conflict','permission-denied','invalid-argument'].includes(error.code)){
          outbox=outbox.map(o=>o.listingId===op.listingId?{...o,state:'blocked',error:error.code==='os/conflict'?'Another device changed this workspace. Your unsynced draft has been kept.':error.code==='permission-denied'?'Permission denied. Check team membership, lead-agent permissions and the supplied rules.':'The server rejected this record. Your draft has been kept.'}:o);try{persist()}catch{};
        }else{message='Cloud sync interrupted. Changes remain saved on this device.';later();break}
      }
      render();renderSchedule();
    }}finally{if(same(token)){busy=false;render();renderSchedule()}}
  }
  function enqueue(base,next){
    if(!context||denied)throw Error('Listing access must be available before editing.');
    if(outbox.some(o=>o.listingId===next.id&&o.state==='blocked'))throw Error('Review this workspace’s unsynced changes first.');
    const op=prepareOperation(base,next,{scope:context.scope,uid:context.uid,today:env.today()});
    if(new TextEncoder().encode(JSON.stringify(op.record)).length>650000)throw Error('This workspace is too large to save. Export its history before adding more data.');
    const nextOutbox=[...outbox,op];persist(records,nextOutbox);outbox=nextOutbox;message='';renderSchedule();flush();return op.record;
  }
  function updateListing(l,change,label){const next=appendHistory({...l,...change},context.uid,label);enqueue(l,next);render();}
  function open(nextPage=page,id=''){
    syncContext();page=nextPage;selected=id;editor=null;detailTab='overview';resume=true;savePlace();env.navigate();render();
  }
  function visit(){syncContext();resume=true;savePlace();render();}
  function leaving(){if(!context)return;resume=false;savePlace()}
  function restore(){syncContext();if(!restorePending)return false;restorePending=false;if(resume){env.navigate();render();return true}return false}
  function memberOptions(value='',blank=false){return`${blank?'<option value="">No associate · lead handles actions</option>':''}${!blank&&!value?'<option value="">Choose an agent</option>':''}${value&&!members().some(m=>m.uid===value)?`<option value="${esc(value)}">${esc(name(value))}</option>`:''}${members().map(m=>`<option value="${esc(m.uid)}"${m.uid===value?' selected':''}>${esc(m.name)}</option>`).join('')}`}
  function field(label,key,value='',type='text',extra=''){return`<label>${esc(label)}<input name="${key}" type="${type}" value="${esc(value)}" ${extra}></label>`}
  function button(label,action,value='',className=''){return`<button type="button" class="${className}" data-os="${action}" data-id="${esc(value)}">${esc(label)}</button>`}
  function header(){const c=context;if(selected)return`<p class="os-status" role="status">${esc(status())}</p>`;return`<div class="os-heading"><div><span class="os-eyebrow">AGNT OS · STAGING</span><h2>${page==='chase'?'Chase lists':page==='gci'?'GCI tracker':'Listing workspace'}</h2><p>${c?.mode==='team'?'Shared with your current team':'Your private operation'}</p></div>${button('New listing','new','','primary')}</div><p class="os-status" role="status">${esc(status())}</p>${denied?'':outbox.some(o=>o.state==='blocked')?`<div class="os-notice">Unsynced changes need review. Open the affected listing to download your draft and compare it with the latest record.</div>`:''}`}
  function render(){
    if(!root()||!root().classList.contains('active'))return;
    if(editor||document.activeElement?.id==='osSearch')return; // Live snapshots must never replace a form or steal focus.
    if(!context){root().innerHTML='<div class="os-empty"><h2>Your operation, connected</h2><p>Choose Solo or a team in Profile to start your listing workspace.</p></div>';return}
    const toolbar=`<div class="os-tabs" aria-label="Operation views">${['listings','chase','gci'].map(p=>`<button type="button" data-os="page" data-id="${p}" class="${page===p?'active':''}"${page===p?' aria-current="page"':''}>${p==='listings'?'Listings':p==='chase'?'Chase':'GCI'}</button>`).join('')}</div>`;
    root().innerHTML=toolbar+header()+(denied?button('Retry access','retry')+(outbox.length?button('Download unsynced drafts','export-outbox'):''):selected?detailMarkup(byId(selected)):page==='chase'?chaseMarkup():page==='gci'?gciMarkup():listMarkup());
    if(viewDraft)root().insertAdjacentHTML('afterbegin',`<div class="os-notice">You have an unfinished ${esc(viewDraft.kind)} draft. ${button('Resume draft','resume-draft')}${button('Discard draft','discard-draft')}</div>`);
  }
  function listMarkup(){
    const all=visible(),filtered=all.filter(l=>(stage==='All'||stage==='Active'?!CLOSED.has(l.stage)||stage==='All':l.stage===stage)&&(!mine||l.leadUid===context.uid||l.associateUid===context.uid)&&(!search||[l.address,l.suburb,l.vendorName].join(' ').toLowerCase().includes(search.toLowerCase()))).sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0));
    return`<div class="os-filters"><label class="os-search-label">Find a listing<input id="osSearch" type="search" value="${esc(search)}" placeholder="Address or vendor"></label><label>Stage<select data-os-filter="stage">${['Active','All',...STAGES].map(s=>`<option${s===stage?' selected':''}>${s}</option>`).join('')}</select></label><label>Ownership<select data-os-filter="mine"><option value="team">${context.mode==='team'?'Team':'All listings'}</option><option value="mine"${mine?' selected':''}>My listings</option></select></label></div><div class="os-totals"><strong>${filtered.length}</strong><span>${stage==='Active'?'active ':''}listing${filtered.length===1?'':'s'}</span><small>${actionQueue(all,{mine:false,date:env.today()}).length} actions due across the operation</small></div><div id="osListingRows">${listingRows(filtered)}</div>`;
  }
  function listingRows(list){return list.length?list.map(l=>{const tasks=l.tasks.filter(t=>t.status!=='done'),overdue=tasks.filter(t=>t.dueDate<env.today()).length;return`<button class="os-listing-row" type="button" data-os="open" data-id="${esc(l.id)}"><span><span class="os-eyebrow">${esc(l.stage)}</span><strong>${esc(l.address)}</strong><small>${esc([l.suburb,l.vendorName].filter(Boolean).join(' · '))}</small><small>${esc(name(l.leadUid))}${l.associateUid?' · '+esc(name(l.associateUid)):''}</small></span><span class="os-row-end"><b>${overdue?overdue+' overdue':tasks.length+' open'}</b><small>${dollars(listingGci(l))} GCI est.</small><i aria-hidden="true">›</i></span></button>`}).join(''):'<div class="os-empty"><h3>No listings in this view</h3><p>Add a listing or change the filters. Existing contacts stay in People.</p></div>'}
  function taskRows(rows,{readonly=false}={}){return rows.map(({listing:l,task:t})=>`<article class="os-task-row${t.status==='done'?' is-done':''}"><button type="button" class="os-check" data-os="toggle-task" data-id="${esc(l.id)}" data-task="${esc(t.id)}" aria-label="${t.status==='done'?'Reopen':'Complete'} ${esc(t.title)}" aria-pressed="${t.status==='done'}"${readonly?' disabled':''}>${t.status==='done'?'✓':''}</button><div><strong>${esc(t.title)}</strong><small>${esc(l.address)} · ${esc(name(t.assignedToUid))}</small><small class="${t.status!=='done'&&t.dueDate<env.today()?'os-overdue':''}">${esc(dateLabel(t.dueDate))}${t.status==='done'?' · Completed by '+esc(name(t.completedBy)):''}</small>${t.note?`<p>${esc(t.note)}</p>`:''}</div>${button('Open','open-task',l.id)}${!readonly?`<button type="button" data-os="edit-task" data-id="${esc(l.id)}" data-task="${esc(t.id)}">Edit</button>`:''}</article>`).join('')}
  function chaseMarkup(){
    const rows=actionQueue(visible(),{uid:context.uid,mine,date:chaseDue?env.today():''});return`<div class="os-filters"><label>Responsibility<select data-os-filter="mine"><option value="team">${context.mode==='team'?'Team chase':'All actions'}</option><option value="mine"${mine?' selected':''}>My chase</option></select></label><label>When<select data-os-filter="chase"><option value="all">All outstanding</option><option value="due"${chaseDue?' selected':''}>Due and overdue</option></select></label></div><p class="os-muted">${rows.length} outstanding actions · Pitches, preparation, buyer follow-up and settlement.</p>${rows.length?taskRows(rows):'<div class="os-empty"><h3>Your campaign chase is clear</h3><p>New stage checklists and assigned listing actions appear here automatically.</p></div>'}${personalFollowUpsMarkup()}`;
  }
  function personalFollowUpsMarkup(){const rows=env.followUps?.()||[];return `<section class="os-section"><h3>Your contact and appointment follow-ups</h3><p class="os-muted">Your existing AGNT follow-ups, read directly from their original records. These private details are not published to the team workspace.</p>${rows.map(row=>`<article class="os-task-row"><div><strong>${esc(row.name)}</strong><small>${esc(row.role)} · ${esc(dateLabel(row.dueDate))}</small><p>${esc(row.why)}</p></div>${button('Open follow-up','personal-followup',row.id)}</article>`).join('')||'<p class="os-muted">No existing follow-ups due.</p>'}</section>`;}
  function gciMarkup(){const summary=gciSummary(visible(),{uid:context.uid,mine,period,today:env.today()});return`<div class="os-filters"><label>View<select data-os-filter="mine"><option value="team">${context.mode==='team'?'Team GCI':'Total GCI'}</option><option value="mine"${mine?' selected':''}>My allocated GCI</option></select></label><label>Period<select data-os-filter="period">${[['fy','This financial year'],['year','This calendar year'],['all','All time']].map(([v,t])=>`<option value="${v}"${period===v?' selected':''}>${t}</option>`).join('')}</select></label></div><div class="os-gci-summary">${[['forecast','Forecast'],['conditional','Under offer'],['exchanged','Exchanged, unsettled'],['settled','Settled']].map(([key,label])=>`<div><span>${label}</span><strong>${dollars(summary[key])}</strong></div>`).join('')}</div><p class="os-muted">GCI excludes GST. Each listing occupies one bucket. Forecast and under offer use workspace creation date; exchanged uses exchange date; settled uses settlement date. Forecast is unweighted. No fee recorded means $0.</p>${button('Export GCI CSV','export-gci')}${summary.rows.map(({listing:l,bucket,date,amount})=>`<button type="button" class="os-listing-row" data-os="open" data-id="${esc(l.id)}"><span><strong>${esc(l.address)}</strong><small>${esc(l.stage)} · ${esc(dateLabel(date))}</small><small>${esc(l.splits.map(s=>name(s.uid)+' '+s.percent+'%').join(' · '))}</small></span><span class="os-row-end"><b>${dollars(amount)}</b><small>${esc(bucket)}</small></span></button>`).join('')||'<div class="os-empty">No GCI records in this period.</div>'}`}
  function detailMarkup(l){
    if(!l)return`${button('‹ Back to listings','back')}<div class="os-empty">This listing is not available in your current workspace.</div>`;
    const pending=outbox.filter(o=>o.listingId===l.id),blocked=pending.find(o=>o.state==='blocked');
    const nav=`<div class="os-detail-nav">${button('‹ Back','back')}${button('Edit listing','edit',l.id)}</div><div class="os-property-head"><span class="os-eyebrow">${esc(l.stage)}</span><h2>${esc(l.address)}</h2><p>${esc(l.suburb)} · ${esc(l.vendorName)}</p><small>Lead · ${esc(name(l.leadUid))}${l.associateUid?' · Associate · '+esc(name(l.associateUid)):''}</small>${pending.length?'<small class="os-overdue">'+(blocked?'Unsynced draft · review required':'Saved on device · cloud sync pending')+'</small>':''}</div>${blocked?`<div class="os-notice"><p>${esc(blocked.error)}</p>${button('Download unsynced draft','export-draft',l.id)}${button('Discard unsynced changes; use latest','discard-pending',l.id)}</div>`:''}<div class="os-tabs">${['overview','actions','buyers','finance','activity'].map(tab=>`<button type="button" data-os="detail-tab" data-id="${tab}" class="${detailTab===tab?'active':''}">${tab[0].toUpperCase()+tab.slice(1)}</button>`).join('')}</div>`;
    let body='';
    if(detailTab==='overview')body=`<section class="os-section"><h3>Next actions</h3>${taskRows(actionQueue([l],{mine:false}).slice(0,3))||'<p class="os-muted">No outstanding actions.</p>'}${button('Manage actions','detail-tab','actions')}</section><section class="os-section"><h3>Vendor and campaign</h3><div class="os-inline-actions">${l.vendorPhone?`<a href="tel:${esc(l.vendorPhone.replace(/[^+\d]/g,''))}" ${callAttributes(l.contactId,l.contactOwnerUid,l.vendorPhone)}>Call vendor</a><a href="sms:${esc(l.vendorPhone.replace(/[^+\d]/g,''))}">SMS vendor</a>`:''}${l.contactId&&l.contactOwnerUid===context.uid?button('Open contact','contact',l.contactId):''}${button('Book appointment','book',l.id)}</div><dl class="os-facts">${[['Pitch',l.pitchDate],['Listed',l.listedDate],['Launch',l.launchDate],['Auction',l.auctionDate],['Exchange',l.exchangeDate],['Settlement',l.settlementDate]].map(([label,date])=>`<div><dt>${label}</dt><dd>${dateLabel(date)}</dd></div>`).join('')}</dl><p class="os-note">${esc(l.notes||'No campaign notes yet.')}</p></section><section class="os-section"><h3>Campaign links</h3><p class="os-muted">Link the contract, marketing folder or vendor report.</p>${l.links.map(link=>`<div class="os-link-row"><a href="${esc(safeUrl(link.url))}" target="_blank" rel="noopener noreferrer">${esc(link.label)}</a></div>`).join('')}${button('Add link','link',l.id)}</section>`;
    if(detailTab==='actions')body=`<section class="os-section"><div class="os-inline-actions">${button('Add action','task',l.id,'primary')}${button('Apply stage checklist','checklist',l.id)}</div><p class="os-muted">Actions are shared with the team. Without an associate, checklist actions default to the lead agent.</p>${taskRows(l.tasks.map(task=>({listing:l,task})).sort((a,b)=>(a.task.status==='done')-(b.task.status==='done')||a.task.dueDate.localeCompare(b.task.dueDate)))||'<p>No campaign actions yet.</p>'}</section>`;
    if(detailTab==='buyers')body=`<section class="os-section">${button('Add buyer / offer','buyer',l.id,'primary')}<p class="os-muted">Link an existing buyer or record a campaign buyer. Linked contacts retain their existing AGNT history.</p>${l.buyers.map(b=>`<article class="os-buyer"><div><strong>${esc(b.name)}</strong><small>${esc(b.status)}${b.offer?' · Offer '+dollars(b.offer):''}</small><p>${esc(b.note)}</p></div><div class="os-inline-actions">${b.phone?`<a href="tel:${esc(b.phone.replace(/[^+\d]/g,''))}" ${callAttributes(b.contactId,b.contactOwnerUid,b.phone)}>Call</a>`:''}${b.contactId&&b.contactOwnerUid===context.uid?button('Contact','contact',b.contactId):''}<button type="button" data-os="edit-buyer" data-id="${esc(l.id)}" data-buyer="${esc(b.id)}">Update</button></div></article>`).join('')||'<div class="os-empty">No buyers added to this campaign.</div>'}</section>`;
    if(detailTab==='finance')body=`<section class="os-section"><span class="os-eyebrow">${['Sold','Settled'].includes(l.stage)?'RECORDED':'ESTIMATED'} GCI · EX GST</span><h2>${dollars(listingGci(l))}</h2><dl class="os-facts"><div><dt>Expected price</dt><dd>${dollars(l.estimate)}</dd></div><div><dt>Sale price</dt><dd>${dollars(l.salePrice)}</dd></div><div><dt>Fee including GST</dt><dd>${l.feeType==='fixed'?dollars(l.fixedFee):l.feeRate+'%'}</dd></div>${l.splits.map(s=>`<div><dt>${esc(name(s.uid))} · ${s.percent}%</dt><dd>${dollars(listingGci(l)*s.percent/100)}</dd></div>`).join('')}</dl><p class="os-muted">Forecast uses expected price. Sold and settled use sale price. The full fee is recorded once; agent shares allocate it.</p>${button('Edit dates and commission','edit',l.id)}</section>`;
    if(detailTab==='activity')body=`<section class="os-section">${button('Add update','note',l.id)}${button('Export workspace JSON','export-listing',l.id)}${[...l.history].reverse().map(h=>`<article class="os-history"><small>${esc(new Date(h.at).toLocaleString('en-AU'))} · ${esc(name(h.actor))}</small><p>${esc(h.message)}</p></article>`).join('')}</section>`;
    return nav+body;
  }
  function callAttributes(contactId,owner,phone){return owner===context.uid&&contactId&&env.contacts().some(p=>p.id===contactId)?`data-prospect-call="${esc(contactId)}" data-call-from-session="0" data-call-return-mode="listings"`:`data-os="call-phone" data-phone="${esc(phone)}"`;}
  function safeUrl(value){try{const u=new URL(value);return ['https:','http:'].includes(u.protocol)?u.href:''}catch{return ''}}
  function contactOptions(selectedId='',buyersOnly=false){const list=env.contacts().filter(p=>!p.archived&&(!buyersOnly||p.buyerProfileActive||p.recordType==='buyer'));return`<option value="">Enter details manually</option>${list.map(p=>`<option value="${esc(p.id)}"${p.id===selectedId?' selected':''}>${esc(p.name)}${p.address?' · '+esc(p.address):''}</option>`).join('')}`}
  function showEditor(kind,l=null,itemId='',draft=null){
    if(!context||denied)return env.toast('Listing access is not ready.');
    editor={kind,listingId:l?.id||'',base:l?structuredClone(l):null,itemId};selected=l?.id||selected;
    const d=draft||{};let fields='',title='';
    if(kind==='listing'){
      const source=draft||l||normaliseListing({leadUid:context.uid,splits:[{uid:context.uid,percent:100}],stage:'Pitched'});editor.draftId=source.id||newId();title=l?'Edit listing':'New listing';
      fields=`${!l?`<label>Link an existing contact<select name="contactId" data-os-contact>${contactOptions(source.contactId)}</select></label><p class="os-muted">Only the vendor details selected here are shared. Your private database stays private.</p>`:''}<div class="os-form-grid">${field('Property address','address',source.address,'text','required maxlength="240"')}${field('Suburb','suburb',source.suburb,'text','maxlength="100"')}${field('Vendor name','vendorName',source.vendorName,'text','required maxlength="160"')}${field('Vendor mobile','vendorPhone',source.vendorPhone,'tel','maxlength="40"')}<label>Stage<select name="stage">${STAGES.map(s=>`<option${s===source.stage?' selected':''}>${s}</option>`).join('')}</select></label><label>Lead agent<select name="leadUid">${memberOptions(source.leadUid)}</select></label><label>Associate<select name="associateUid">${memberOptions(source.associateUid,true)}</select></label></div><h3>Campaign dates</h3><div class="os-form-grid">${[['Pitch','pitchDate'],['Listed','listedDate'],['Launch','launchDate'],['Auction','auctionDate'],['Exchange','exchangeDate'],['Settlement','settlementDate']].map(([label,key])=>field(label,key,source[key],'date')).join('')}</div><h3>Commission</h3><p class="os-muted">Enter the agreed fee including GST. Reporting calculates GCI excluding GST.</p><div class="os-form-grid">${field('Expected sale price','estimate',source.estimate||'','number','min="0" step="0.01" inputmode="decimal"')}${field('Actual sale price','salePrice',source.salePrice||'','number','min="0" step="0.01" inputmode="decimal"')}<label>Fee type<select name="feeType"><option value="percent"${source.feeType==='percent'?' selected':''}>Percentage including GST</option><option value="fixed"${source.feeType==='fixed'?' selected':''}>Fixed fee including GST</option></select></label>${field('Commission % including GST','feeRate',source.feeRate||'','number','min="0" max="100" step="0.001" inputmode="decimal"')}${field('Fixed fee including GST','fixedFee',source.fixedFee||'','number','min="0" step="0.01" inputmode="decimal"')}</div><h3>Agent allocation</h3><p class="os-muted">Allocate 100% of this listing’s GCI. A team total counts the listing once.</p><div id="osSplitRows">${(source.splits.length?source.splits:[{uid:source.leadUid,percent:100}]).map(split=>splitRow(split)).join('')}</div>${button('Add agent split','add-split')}<label>Campaign notes<textarea name="notes" maxlength="12000" rows="4">${esc(source.notes)}</textarea></label>${!l?'<label class="os-checkbox-label"><input type="checkbox" name="starter" checked> Create this stage’s starter actions</label>':''}`;
    }else if(kind==='task'){
      const t=draft||l.tasks.find(t=>t.id===itemId)||{assignedToUid:l.associateUid||l.leadUid,dueDate:env.today(),kind:'Campaign'};title=itemId?'Edit action':'Add action';fields=field('Action','title',t.title,'text','required maxlength="180"')+`<div class="os-form-grid"><label>Assigned to<select name="assignedToUid">${memberOptions(t.assignedToUid)}</select></label>${field('Due date','dueDate',t.dueDate,'date','required')}<label>Chase type<select name="kind">${['Campaign','Vendor','Buyer','Contract','Settlement'].map(k=>`<option${k===t.kind?' selected':''}>${k}</option>`).join('')}</select></label></div><label>Instructions<textarea name="note" maxlength="3000" rows="3">${esc(t.note)}</textarea></label>`;
    }else if(kind==='buyer'){
      const b=draft||l.buyers.find(b=>b.id===itemId)||{};title=itemId?'Update buyer / offer':'Add buyer / offer';fields=`<label>Link my AGNT buyer<select name="contactId" data-os-contact>${contactOptions(b.contactId,true)}</select></label>${field('Buyer name','name',b.name,'text','required maxlength="160"')}${field('Mobile','phone',b.phone,'tel','maxlength="40"')}<label>Status<select name="status">${['Interested','Inspected','Contract requested','Offer received','Negotiating','Not proceeding','Successful buyer'].map(s=>`<option${s===b.status?' selected':''}>${s}</option>`).join('')}</select></label>${field('Offer amount','offer',b.offer||'','number','min="0" step="0.01" inputmode="decimal"')}<label>Feedback / offer terms<textarea name="note" rows="4" maxlength="3000">${esc(b.note)}</textarea></label><p class="os-muted">An offer does not change the campaign stage or record a sale. Add a dated action to chase this buyer.</p>`;
    }else if(kind==='link'){title='Add campaign link';fields=field('Link label','label',d.label,'text','required maxlength="120"')+field('Web address','url',d.url,'url','required maxlength="1500" placeholder="https://"');}
    else {title='Add team update';fields=`<label>Update<textarea name="message" rows="6" maxlength="2000" required>${esc(d.message)}</textarea></label>`;}
    root().innerHTML=`<div class="os-detail-nav">${button('‹ Cancel','cancel-editor')}<strong>${title}</strong></div><form id="osEditor" class="os-editor" data-kind="${kind}">${fields}<p id="osFormError" class="os-overdue" role="alert"></p><div class="os-editor-actions"><button type="submit" class="primary">Save ${kind==='listing'?'listing':kind==='task'?'action':kind==='buyer'?'buyer':kind==='link'?'link':'update'}</button>${button('Cancel','cancel-editor')}</div></form>`;
    if(draft&&kind!=='listing')fillDraft(draft);saveEditorDraft();root().scrollTop=0;
  }
  function splitRow(s={}){return`<div class="os-split-row"><label>Agent<select name="splitUid">${memberOptions(s.uid)}</select></label><label>Allocation %<input name="splitPercent" type="number" min="0" max="100" step="0.01" value="${esc(s.percent??'')}" required></label>${button('Remove','remove-split')}</div>`}
  function readForm(){const form=root()?.querySelector('#osEditor');if(!form)return null;const data=Object.fromEntries(new FormData(form));data.splits=[...form.querySelectorAll('.os-split-row')].map(row=>({uid:row.querySelector('select').value,percent:Number(row.querySelector('input').value)}));return data}
  function fillDraft(draft){const form=root().querySelector('#osEditor');for(const [key,value]of Object.entries(draft)){const field=form.elements.namedItem(key);if(field&&'value'in field)field.value=value}}
  function saveEditorDraft(){if(!editor||!context)return;viewDraft={...editor,data:readForm()};savePlace();}
  function cancelEditor(){editor=null;viewDraft=null;savePlace();render()}
  function submit(form){
    if(!editor||form.dataset.saving)return;form.dataset.saving='true';const submit=form.querySelector('[type="submit"]');submit.disabled=true;
    try{
      const data=readForm(),editing=editor,l=editing.base;let next;
      if(editing.kind==='listing'){
        const contact=!l?env.contacts().find(p=>p.id===data.contactId):null;
        next=normaliseListing({...l,...data,id:l?.id||editing.draftId,createdBy:l?.createdBy||context.uid,createdDate:l?.createdDate||env.today(),contactId:l?.contactId||contact?.id||'',contactOwnerUid:l?.contactOwnerUid||(contact?context.uid:''),tasks:l?.tasks||[],buyers:l?.buyers||[],links:l?.links||[],history:l?.history||[],splits:data.splits});
        // New stage checklists are added once. Preserve all historic tasks and dates.
        if(l&&l.stage!==next.stage)next=transition({...next,stage:l.stage},next.stage,env.today(),context.uid);
        if(!l&&data.starter)next=applyChecklist(next,env.today());
        next=appendHistory(next,context.uid,l?'Listing details updated':'Listing workspace created');
      }else if(editing.kind==='task'){
        const prior=l.tasks.find(t=>t.id===editing.itemId),task={...prior,id:prior?.id||newId(),title:text(data.title,180),assignedToUid:data.assignedToUid,dueDate:data.dueDate,kind:data.kind,note:text(data.note,3000),status:prior?.status||'open',completedAt:prior?.completedAt||0,completedBy:prior?.completedBy||''};
        next=appendHistory({...l,tasks:prior?l.tasks.map(t=>t.id===prior.id?task:t):[...l.tasks,task]},context.uid,`${prior?'Updated':'Assigned'} action: ${task.title} · ${name(task.assignedToUid)} · ${task.dueDate}`);
      }else if(editing.kind==='buyer'){
        const prior=l.buyers.find(b=>b.id===editing.itemId),contact=env.contacts().find(p=>p.id===data.contactId),buyer={id:prior?.id||newId(),name:text(data.name,160),phone:text(data.phone,40),contactId:contact?.id||prior?.contactId||'',contactOwnerUid:contact?context.uid:prior?.contactOwnerUid||'',status:data.status,offer:Math.max(0,Number(data.offer)||0),note:text(data.note,3000)};
        next=appendHistory({...l,buyers:prior?l.buyers.map(b=>b.id===prior.id?buyer:b):[...l.buyers,buyer]},context.uid,`${prior?'Updated':'Added'} buyer: ${buyer.name} · ${buyer.status}${buyer.offer?' · '+dollars(buyer.offer):''}`);
      }else if(editing.kind==='link'){const url=safeUrl(data.url);if(!url)throw Error('Use a valid http or https link.');next=appendHistory({...l,links:[...l.links,{id:newId(),label:text(data.label,120),url}]},context.uid,'Added link: '+text(data.label,120));}
      else next=appendHistory(l,context.uid,data.message);
      const saved=enqueue(l,next);selected=saved.id;editor=null;viewDraft=null;savePlace();render();env.toast('Saved on device · syncing in background');
    }catch(error){form.querySelector('#osFormError').textContent=error.message;submit.disabled=false;delete form.dataset.saving;}
  }
  function download(name,body,type='application/json'){const blob=new Blob([body],{type}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000)}
  function renderSchedule(){
    const host=document.getElementById('osSchedule');if(!host)return;const date=env.viewDate(),rows=context&&!denied?actionQueue(visible(),{uid:context.uid,mine:true,date}):[];
    host.hidden=!rows.length;if(!rows.length){host.replaceChildren();return}
    host.innerHTML=`<div class="os-schedule-head"><div><span class="os-eyebrow">LISTING ACTIONS</span><h3>${rows.length} ${rows.length===1?'action':'actions'} ${date<env.today()?'outstanding as at this date':'to move forward'}</h3></div>${button('Open Chase','chase')}</div>${taskRows(rows,{readonly:date<env.today()})}`;
  }
  async function handle(event){
    const b=event.target.closest('[data-os]');if(!b)return;const action=b.dataset.os,id=b.dataset.id,l=byId(id);try{
      if(action==='call-phone'){event.preventDefault();env.callPhone(b.dataset.phone);return}
      if(action==='page'){page=id;selected='';editor=null;savePlace();render();return}
      if(action==='new'){open('listings');showEditor('listing');return}
      if(action==='open'||action==='open-task'){open(page,id);if(action==='open-task')detailTab='actions';render();return}
      if(action==='back'){selected='';detailTab='overview';savePlace();render();return}
      if(action==='detail-tab'){detailTab=id;savePlace();render();return}
      if(action==='edit'){showEditor('listing',l);return}
      if(action==='task'||action==='edit-task'){showEditor('task',l,b.dataset.task||'');return}
      if(action==='buyer'||action==='edit-buyer'){showEditor('buyer',l,b.dataset.buyer||'');return}
      if(action==='link'||action==='note'){showEditor(action,l);return}
      if(action==='cancel-editor'){cancelEditor();return}
      if(action==='resume-draft'){const draft=viewDraft;if(draft){const base=draft.base;showEditor(draft.kind,base,draft.itemId,draft.data);if(draft.draftId)editor.draftId=draft.draftId;}return}
      if(action==='discard-draft'){viewDraft=null;savePlace();render();return}
      if(action==='add-split'){root().querySelector('#osSplitRows').insertAdjacentHTML('beforeend',splitRow());saveEditorDraft();return}
      if(action==='remove-split'){b.closest('.os-split-row').remove();saveEditorDraft();return}
      if(action==='toggle-task'){
        if(!l)return;const task=l.tasks.find(t=>t.id===b.dataset.task);if(!task)return;
        const done=task.status!=='done',tasks=l.tasks.map(t=>t.id===task.id?{...t,status:done?'done':'open',completedAt:done?Date.now():0,completedBy:done?context.uid:''}:t);updateListing(l,{tasks},`${done?'Completed':'Reopened'} action: ${task.title}`);return;
      }
      if(action==='checklist'){if(!l)return;const next=applyChecklist(l,env.today());if(next.tasks.length===l.tasks.length)return env.toast('This stage’s checklist is already applied.');enqueue(l,appendHistory(next,context.uid,'Applied '+l.stage+' checklist'));render();return}
      if(action==='contact'){env.openContact(id);return}
      if(action==='book'){if(l)env.book(l);return}
      if(action==='chase'){open('chase');return}
      if(action==='personal-followup'){env.openFollowUp(id);return}
      if(action==='retry'){const previous=key;key='';syncContext();if(!context)key=previous;render();return}
      if(action==='export-outbox'){download('AGNT-OS-unsynced-drafts.json',JSON.stringify({scope:context.scope,operations:outbox},null,2));return}
      if(action==='export-draft'){download('AGNT-OS-unsynced-'+id+'.json',JSON.stringify({scope:context.scope,operations:outbox.filter(o=>o.listingId===id)},null,2));return}
      if(action==='discard-pending'){
        if(!confirm('Discard this listing’s unsynced changes and use the latest cloud record? Download your draft first if you need to retain it.'))return;
        const next=outbox.filter(o=>o.listingId!==id);persist(records,next);outbox=next;message='';render();renderSchedule();return;
      }
      if(action==='export-listing'){download('AGNT-OS-'+id+'.json',JSON.stringify(l,null,2));return}
      if(action==='export-gci'){
        const csvCell=v=>'"'+String(v??'').replace(/^[=+@\-]/,"'").replaceAll('"','""')+'"';
        const summary=gciSummary(visible(),{uid:context.uid,mine,period,today:env.today()});const rows=[['Address','Stage','Bucket','Reporting date','GCI ex GST','Scope'],...summary.rows.map(r=>[r.listing.address,r.listing.stage,r.bucket,r.date,r.amount,mine?'My allocation':'Full fee'])];download('AGNT-OS-GCI.csv',rows.map(r=>r.map(csvCell).join(',')).join('\r\n'),'text/csv');return;
      }
    }catch(error){env.toast(error.message||'The workspace action could not be completed.');}
  }
  document.addEventListener('click',event=>{if(event.target.closest('#listingsView,#osSchedule'))handle(event)});
  document.addEventListener('submit',event=>{if(event.target.id==='osEditor'){event.preventDefault();submit(event.target)}});
  document.addEventListener('input',event=>{
    if(event.target.closest('#osEditor'))saveEditorDraft();
    if(event.target.id==='osSearch'){search=event.target.value;const list=visible().filter(l=>(stage==='All'||stage==='Active'&&!CLOSED.has(l.stage)||l.stage===stage)&&(!mine||l.leadUid===context.uid||l.associateUid===context.uid)&&[l.address,l.suburb,l.vendorName].join(' ').toLowerCase().includes(search.toLowerCase()));root().querySelector('#osListingRows').innerHTML=listingRows(list);const count=root().querySelector('.os-totals strong');if(count)count.textContent=String(list.length);}
  });
  document.addEventListener('focusout',event=>{if(event.target.id==='osSearch')setTimeout(render,0)});
  document.addEventListener('change',event=>{
    const filter=event.target.dataset.osFilter;if(filter){if(filter==='stage')stage=event.target.value;if(filter==='mine')mine=event.target.value==='mine';if(filter==='period')period=event.target.value;if(filter==='chase')chaseDue=event.target.value==='due';savePlace();render();}
    if(event.target.matches('[data-os-contact]')){const p=env.contacts().find(p=>p.id===event.target.value),form=root()?.querySelector('#osEditor');if(p&&form){const listing=editor.kind==='listing';form.elements.namedItem(listing?'vendorName':'name').value=p.name;form.elements.namedItem(listing?'vendorPhone':'phone').value=env.phone(p);if(listing){form.elements.namedItem('address').value=p.address||'';form.elements.namedItem('suburb').value=p.suburb||'';}}saveEditorDraft();}
  });
  window.addEventListener('online',()=>{message='';syncContext();flush();render()});
  document.addEventListener('visibilitychange',()=>{if(document.hidden){if(editor)saveEditorDraft()}else{syncContext();flush();renderSchedule();}});
  return {syncContext,stop,open,visit,leaving,restore,renderSchedule,render,fromContact(id){open('listings');if(!context){env.toast('Choose Solo or a team in Profile first.');return}const existing=visible().find(l=>l.contactId===id&&l.contactOwnerUid===context.uid&&!CLOSED.has(l.stage));if(existing){selected=existing.id;render();return}const p=env.contacts().find(p=>p.id===id);showEditor('listing',null,'',normaliseListing({contactId:id,vendorName:p?.name,vendorPhone:p?env.phone(p):'',address:p?.address,suburb:p?.suburb,leadUid:context.uid,splits:[{uid:context.uid,percent:100}]}));}};
}
