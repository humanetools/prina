/**
 * Client runtimes (T5.2 modes ②③ + T5.4)
 * - fragment inline runtime: view push + data-ga-event click push when attached via SSR
 * - embed.js: Shadow DOM render + directly pushes shadow-internal clicks GTM cannot see (§2.4)
 * - a click payload that carries several items (83-IMPL) is narrowed to the one that was pressed:
 *   the element, or an ancestor, names it with data-ga-item="<item_id>" (or its position)
 * - embed runtime: the same pushes for a site that puts the embed response's html in place itself
 * - when a trigger fires (all three runtimes): `data-ga-on` on the `[data-ga-event]` element —
 *     click (default)   a click on it
 *     submit            the submit of that form (after the browser's own validation)
 *     signal            only when the site says so: the element, or one inside it, dispatches
 *                       `new CustomEvent("prina:ga", { bubbles: true, detail: { params: { … } } })`
 *   A signal is answered on any trigger, whatever its `data-ga-on`. `detail.params` (strings, numbers,
 *   booleans — what the visitor chose in a form) are added to the pushed event.
 * - what a form carries: an element inside the trigger marked `data-ga-param="<name>"` (the name defaults
 *   to its `name`) adds its value to the event — a control's value, a checkbox as true / false, the chosen
 *   radio. Only what is marked is read: an unmarked field (an e-mail address) never leaves the page.
 *   A submit is read as it starts (capture: the form's own script may reset it) and pushed only once it has
 *   passed the form's handlers (bubble: one that stops the event has refused the submit).
 *   The trigger says things about itself too: `data-ga-param-<name>="<value>"` attributes on it, and
 *   `data-ga-param="<name>"` on the trigger itself (its data-ga-value, or its text). A marked field inside
 *   (what the visitor entered) wins over these, and a signal's params over both.
 * - items the page declares (`itemsFrom: "@markup"` — the server built none): an element marked
 *   `data-ga-item="<item_id>"` is an item, its `data-ga-item-<param>` attributes the rest of it (standard item
 *   params only: name, brand, variant, category…, price, quantity, index, list-id, list-name, promotion-id …).
 *   A trigger marked `data-ga-on="view"` is pushed when it comes into view, with every item inside it that is
 *   drawn (their order is their index) — not one that is hidden (the `hidden` attribute on it or above it,
 *   display: none): a list that pages or filters by hiding rows sends the rows on show. It is pushed again
 *   when the drawn items change — a script redraws them, or shows and hides them. A click takes the one item
 *   nearest to it, with its place among the drawn items and the list's item_list_id / item_list_name.
 *   Event-level values come as `data-ga-param-<name>`; the ones the ecommerce object owns (item_list_*,
 *   promotion_*, creative_*, coupon …) are written into it — for form fields and signals alike.
 * - a trigger nobody marked with its entry (drawn by a script, or by the site): the embed runtime takes the
 *   nearest ancestor's `data-prina-entry`; with none anywhere, the one config of the document when there is
 *   exactly one.
 */
import { parseFragment, type DefaultTreeAdapterTypes as T } from "parse5";
import { GA4_VALUED_EVENTS } from "./ga4.js";

/**
 * JS source of `narrow(payload, key)`: the payload with only the item `key` names — by item_id, else by
 * index when the key is a number. The value is counted again for that one item. No match: unchanged.
 */
const NARROW_FN = `
function narrow(p,key){
  var ec=p&&p.ecommerce;
  if(key==null||!ec||!ec.items||ec.items.length<2)return p;
  var hit=ec.items.filter(function(it){return String(it.item_id)===key;});
  if(!hit.length&&/^\\d+$/.test(key))hit=ec.items.filter(function(it){return String(it.index)===key;});
  if(!hit.length)return p;
  var e={};for(var k in ec)e[k]=ec[k];
  e.items=[hit[0]];
  if(typeof ec.value==='number'&&typeof hit[0].price==='number')e.value=hit[0].price*(hit[0].quantity==null?1:hit[0].quantity);
  var out={};for(var j in p)out[j]=p[j];
  out.ecommerce=e;
  return out;
}`.trim();

/**
 * JS source of `withParams(payload, detail)`: the payload with the signal's `params` added at the top
 * level — plain values only, never `event` or `ecommerce`, at most 25.
 */
const PARAMS_FN = `
function withParams(p,d){
  var q=d&&d.params;
  if(!q||typeof q!=='object')return p;
  var out={},k,n=0,ec=null;
  for(k in p)out[k]=p[k];
  for(k in q){
    if(k==='event'||k==='ecommerce'||k==='items'||n>=25)continue;
    var v=q[k];
    if(typeof v==='string'&&v.length>100)v=v.slice(0,100);
    if(typeof v!=='string'&&typeof v!=='number'&&typeof v!=='boolean')continue;
    n++;
    if(p.ecommerce&&ECOMMERCE_KEYS.test(k)){
      if(!ec){ec={};for(var j in p.ecommerce)ec[j]=p.ecommerce[j];out.ecommerce=ec;}
      ec[k]=v;
    }else out[k]=v;
  }
  return out;
}`.trim();
/**
 * JS source of the items a page declares. `fromMarkup(payload, el, all)`: when the payload came without
 * items, they are read off the page — every item inside `el` (a list that is seen), or the one nearest to it
 * (a press). A marked price makes the value of a money event; without one it carries neither value nor
 * currency — and a list or a promotion carries a currency only when an item has a price.
 */
const MARKUP_FN = `
var ECOMMERCE_KEYS=/^(item_list_id|item_list_name|promotion_id|promotion_name|creative_name|creative_slot|coupon|shipping_tier|payment_type|transaction_id|affiliation|shipping|tax)$/;
var ITEM_KEYS={name:'item_name',brand:'item_brand',variant:'item_variant',category:'item_category',category2:'item_category2',category3:'item_category3',category4:'item_category4',category5:'item_category5','list-id':'item_list_id','list-name':'item_list_name',price:'price',quantity:'quantity',discount:'discount',coupon:'coupon',affiliation:'affiliation',index:'index','location-id':'location_id','promotion-id':'promotion_id','promotion-name':'promotion_name'};
var VALUED=/^(${GA4_VALUED_EVENTS.join("|")})$/;
function itemOfEl(el){
  var it={item_id:el.getAttribute('data-ga-item')},a=el.attributes||[];
  for(var i=0;i<a.length;i++){
    var n=a[i].name;
    if(!n||n.indexOf('data-ga-item-')!==0||a[i].value==='')continue;
    var k=ITEM_KEYS[n.slice(13).replace(/_/g,'-').replace(/^item-/,'')];
    if(!k)continue;
    it[k]=/^(price|quantity|discount|index)$/.test(k)?(Number(a[i].value)||0):a[i].value;
  }
  return it;
}
function shown(el){
  if(el.closest&&el.closest('[hidden]'))return false;
  return !el.getClientRects||el.getClientRects().length>0;
}
function itemEls(el){
  var l=el.querySelectorAll?el.querySelectorAll('[data-ga-item]'):[],out=[];
  for(var i=0;i<l.length;i++){if(shown(l[i]))out.push(l[i]);}
  return out;
}
function fromMarkup(p,el,all){
  var ec=p&&p.ecommerce;
  if(!ec||!ec.items||ec.items.length)return p;
  var items=[],e={},k,i,list=null;
  for(k in ec)e[k]=ec[k];
  if(all){
    var l=itemEls(el);
    for(i=0;i<l.length&&i<200;i++){var it=itemOfEl(l[i]);if(it.index===undefined)it.index=i+1;items.push(it);}
  }else{
    var h=el.closest?el.closest('[data-ga-item]'):null;
    if(!h)return p;
    var one=itemOfEl(h);
    list=h.closest('[data-ga-on="view"]');
    if(list){
      if(one.index===undefined){var sib=itemEls(list);for(i=0;i<sib.length;i++){if(sib[i]===h){one.index=i+1;break;}}}
      var lp=fieldsOf(list).params;
      if(e.item_list_id===undefined&&lp.item_list_id!==undefined)e.item_list_id=lp.item_list_id;
      if(e.item_list_name===undefined&&lp.item_list_name!==undefined)e.item_list_name=lp.item_list_name;
    }
    items=[one];
  }
  e.items=items;
  var sum=0,every=items.length>0,any=false;
  for(i=0;i<items.length;i++){
    if(typeof items[i].price!=='number'){every=false;continue;}
    any=true;sum+=items[i].price*(items[i].quantity==null?1:items[i].quantity);
  }
  if(VALUED.test(p.event)){if(every)e.value=sum;else delete e.currency;}
  else if(!any)delete e.currency;
  var out={};for(k in p)out[k]=p[k];
  out.ecommerce=e;
  return out;
}
var WATCH={childList:true,subtree:true,attributes:true,attributeFilter:['hidden','style','class']};
function soon(fn){
  var t=0,st=window.setTimeout;
  if(!st)return fn;
  return function(){if(t)return;t=st(function(){t=0;fn();},120);};
}
function watchViews(scope,payloadOf){
  if(typeof WeakMap!=='function')return function(){};
  var sent=new WeakMap(),inView=new WeakMap(),known=new WeakMap();
  function sig(el){var l=itemEls(el),s=[];for(var i=0;i<l.length&&i<200;i++)s.push(l[i].getAttribute('data-ga-item'));return s.join('|');}
  function show(el){
    var s=sig(el);
    if(!s||sent.get(el)===s)return;
    var p=payloadOf(el);
    if(!p)return;
    sent.set(el,s);
    window.dataLayer.push(p);
  }
  var io=window.IntersectionObserver?new window.IntersectionObserver(function(es){
    for(var i=0;i<es.length;i++){inView.set(es[i].target,es[i].isIntersecting);if(es[i].isIntersecting)show(es[i].target);}
  }):null;
  return function scan(){
    var l=scope.querySelectorAll('[data-ga-event][data-ga-on="view"]');
    for(var i=0;i<l.length;i++){
      var el=l[i];
      if(!io){show(el);continue;}
      if(!known.get(el)){known.set(el,1);io.observe(el);}
      else if(inView.get(el))show(el);
    }
  };
}`.trim();
/**
 * JS source of `fieldsOf(el)`: `{ params }` read off the elements marked data-ga-param inside a trigger.
 * Marked elements only; never a password or a file; an empty value is left out.
 */
const FIELDS_FN = `
function fieldsOf(el){
  var out={},list=[],i;
  var attrs=el&&el.attributes?el.attributes:[];
  for(i=0;i<attrs.length;i++){
    var an=attrs[i].name;
    if(an&&an.indexOf('data-ga-param-')===0&&an.length>14&&attrs[i].value!=='')out[an.slice(14)]=attrs[i].value;
  }
  if(el&&el.getAttribute&&el.getAttribute('data-ga-param'))list.push(el);
  var inner=el&&el.querySelectorAll?el.querySelectorAll('[data-ga-param]'):[];
  for(i=0;i<inner.length;i++)list.push(inner[i]);
  for(i=0;i<list.length;i++){
    var f=list[i],k=f.getAttribute('data-ga-param')||f.getAttribute('name');
    if(!k)continue;
    var t=String(f.type||'').toLowerCase(),v;
    if(t==='password'||t==='file')continue;
    if(t==='checkbox')v=!!f.checked;
    else if(t==='radio'){if(!f.checked)continue;v=f.value;}
    else if(/^(input|select|textarea)$/i.test(f.tagName||''))v=f.value;
    else v=f.getAttribute('data-ga-value')!=null?f.getAttribute('data-ga-value'):f.textContent;
    if(typeof v==='string'){v=v.replace(/^\\s+|\\s+$/g,'');if(!v)continue;}
    out[k]=v;
  }
  return {params:out};
}`.trim();
/**
 * JS source of `onSubmit(node, build)`: the payload is built as the submit starts and pushed when the event
 * comes back up to `node` — a handler on the way that stops it keeps it from being pushed.
 */
const SUBMIT_FN = `
function onSubmit(node,build){
  var held=typeof WeakMap==='function'?new WeakMap():null;
  node.addEventListener('submit',function(ev){var p=build(ev,'submit');if(!p)return;if(held)held.set(ev,p);else window.dataLayer.push(p);},true);
  node.addEventListener('submit',function(ev){var p=held&&held.get(ev);if(p){held['delete'](ev);window.dataLayer.push(p);}},false);
}`.trim();
/** JS source of `whenOf(el)`: what fires a trigger — "click" unless data-ga-on says "submit", "signal" or "view" */
const WHEN_FN = `function whenOf(el){var w=el.getAttribute('data-ga-on');return w==='submit'||w==='signal'||w==='view'?w:'click';}`;

/** Runtime inlined into the fragment — runs when SSR-embedded in the customer's page (mode ②) */
export function fragmentRuntime(rootId: string): string {
  return `
(function(){
  var root=document.getElementById(${JSON.stringify(rootId)});
  if(!root||root.dataset.prinaGaBound)return;
  root.dataset.prinaGaBound="1";
  var cfgEl=root.querySelector('script.prina-ga-config');
  if(!cfgEl)return;
  var cfg=JSON.parse(cfgEl.textContent||"{}");
  window.dataLayer=window.dataLayer||[];
  if(cfg.containerId&&window.google_tag_manager&&!window.google_tag_manager[cfg.containerId]){
    console.warn('prina: this page was served for GTM '+cfg.containerId+' but that container is not installed — currency may not match');
  }
  [].concat(cfg.view||[]).forEach(function(v){window.dataLayer.push(v);});
  ${NARROW_FN}
  ${PARAMS_FN}
  ${FIELDS_FN}
  ${MARKUP_FN}
  ${WHEN_FN}
  ${SUBMIT_FN}
  function build(ev,when){
    var el=ev.target&&ev.target.closest?ev.target.closest('[data-ga-event]'):null;
    if(!el||!root.contains(el))return null;
    if(when&&whenOf(el)!==when)return null;
    var d=when?null:ev.detail;
    var p=cfg.click&&cfg.click[(d&&d.event)||el.getAttribute('data-ga-event')];
    if(!p)return null;
    var holder=el.closest('[data-ga-item]');
    return withParams(withParams(fromMarkup(narrow(p,holder&&root.contains(holder)?holder.getAttribute('data-ga-item'):null),el,false),fieldsOf(el)),d);
  }
  function fire(ev,when){var p=build(ev,when);if(p)window.dataLayer.push(p);}
  root.addEventListener('click',function(ev){fire(ev,'click');});
  onSubmit(root,build);
  root.addEventListener('prina:ga',function(ev){fire(ev,null);},true);
  var views=watchViews(root,function(el){
    var p=cfg.click&&cfg.click[el.getAttribute('data-ga-event')];
    return p?withParams(fromMarkup(p,el,true),fieldsOf(el)):null;
  });
  views();
  if(window.MutationObserver)new window.MutationObserver(soon(views)).observe(root,WATCH);
})();`.trim();
}

/**
 * embed.js (mode ③) — one-line snippet:
 * <script src=".../delivery/embed.js" data-type="product" data-id="<entryId>" defer></script>
 * Shadow DOM isolates from host CSS. GTM's auto click trigger cannot see inside the shadow,
 * so we push to window.dataLayer directly here.
 */
export function embedJsSource(): string {
  return `
(function(){
  var me=document.currentScript;
  if(!me)return;
  var type=me.getAttribute('data-type'),id=me.getAttribute('data-id');
  if(!type||!id)return;
  var wantHead=me.getAttribute('data-prina-head')==='1';
  var base=new URL(me.src).origin;
  var ws=me.getAttribute('data-workspace')||'default';
  var host=document.createElement('div');
  host.setAttribute('data-prina-embed',type);
  me.parentNode.insertBefore(host,me);
  var shadow=host.attachShadow({mode:'open'});
  fetch(base+'/delivery/'+encodeURIComponent(type)+'/'+encodeURIComponent(id)+'?format=html&embed=1&ws='+encodeURIComponent(ws))
    .then(function(r){if(!r.ok)throw new Error('prina embed: '+r.status);return r.json();})
    .then(function(data){
      var wrap=document.createElement('div');
      if(data.css){var st=document.createElement('style');st.textContent=data.css;shadow.appendChild(st);}
      wrap.innerHTML=data.html;
      shadow.appendChild(wrap);
      window.dataLayer=window.dataLayer||[];
      var cfg=data.ga||{};
      if(cfg.containerId&&window.google_tag_manager&&!window.google_tag_manager[cfg.containerId]){
        console.warn('prina: served for GTM '+cfg.containerId+' but that container is not installed');
      }
      [].concat(cfg.view||[]).forEach(function(v){window.dataLayer.push(v);});
      ${NARROW_FN}
      ${PARAMS_FN}
      ${FIELDS_FN}
      ${MARKUP_FN}
      ${WHEN_FN}
      ${SUBMIT_FN}
      function build(ev,when){
        var el=ev.target&&ev.target.closest?ev.target.closest('[data-ga-event]'):null;
        if(!el||(when&&whenOf(el)!==when))return null;
        var d=when?null:ev.detail;
        var p=cfg.click&&cfg.click[(d&&d.event)||el.getAttribute('data-ga-event')];
        if(!p)return null;
        var holder=el.closest('[data-ga-item]');
        return withParams(withParams(narrow(p,holder?holder.getAttribute('data-ga-item'):null),fieldsOf(el)),d);
      }
      onSubmit(wrap,build);
      wrap.addEventListener('prina:ga',function(ev){var p=build(ev,null);if(p)window.dataLayer.push(p);},true);
      wrap.addEventListener('click',function(ev){
        var path=ev.composedPath?ev.composedPath():[ev.target];
        for(var i=0;i<path.length;i++){
          var el=path[i];
          if(el&&el.getAttribute&&el.getAttribute('data-ga-event')){
            if(whenOf(el)!=='click')return;
            var p=cfg.click&&cfg.click[el.getAttribute('data-ga-event')];
            if(!p)return;
            var key=null;
            for(var j=i;j<path.length&&key==null;j++){
              if(path[j]&&path[j].getAttribute&&path[j].getAttribute('data-ga-item')!=null)key=path[j].getAttribute('data-ga-item');
              if(path[j]===wrap)break;
            }
            window.dataLayer.push(withParams(narrow(p,key),fieldsOf(el)));
            return;
          }
        }
      });
      if(data.js){
        try{new Function('root',data.js)(wrap);}catch(e){console.error('prina embed script:',e);}
      }
      // Host <head> promotion — strictly opt-in via data-prina-head="1" (embeds must not hijack host pages)
      if(wantHead){
        if(data.seo){
          if(data.seo.title)document.title=data.seo.title;
          if(data.seo.head)document.head.insertAdjacentHTML('beforeend',data.seo.head);
        }
        if(data.jsonld){
          var ld=document.createElement('script');
          ld.type='application/ld+json';
          ld.textContent=JSON.stringify(data.jsonld);
          document.head.appendChild(ld);
        }
      }
    })
    .catch(function(e){console.error(e);});
})();`.trim();
}

/**
 * The events of an entry, inside the embed response's html (hikrobot hand-off-37). A site that takes
 * `{ html, js }` and puts the html in place with innerHTML never sees the `ga` field of the response — so
 * for a type that has events, the html carries them:
 *  - the config as data: `<script type="application/json" class="prina-ga-config" data-prina-entry="<id>">`,
 *    appended after the markup (one more top-level node — only when the type has events);
 *  - every `[data-ga-event]` element names its entry with `data-prina-entry="<id>"`. A page holds several
 *    entries' markup, and a site may cut the html into sections: the trigger finds its config by id, not by
 *    where it sits;
 *  - so do the top-level elements of the markup: a trigger that a script (or the site) draws inside them
 *    later carries no id of its own and finds its entry by looking up.
 */
export function embedGaHtml(html: string, entryId: string, ga: unknown): string {
  const config = `<script type="application/json" class="prina-ga-config" data-prina-entry="${entryId}">${JSON.stringify(ga).replace(/</g, "\\u003c")}</script>`;
  const edits: number[] = [];
  const mark = (node: T.Element): void => {
    const loc = node.sourceCodeLocation;
    if (!loc?.startTag || node.attrs.some((a) => a.name === "data-prina-entry")) return;
    const m = /^<[^\s/>]+/.exec(html.slice(loc.startTag.startOffset, loc.startTag.endOffset));
    if (m) edits.push(loc.startTag.startOffset + m[0].length);
  };
  const visit = (parent: T.ParentNode, top: boolean): void => {
    for (const node of parent.childNodes) {
      if (!("tagName" in node)) continue;
      const tag = node.tagName.toLowerCase();
      // the entry's top-level elements too: a trigger a script draws inside them later finds its entry by looking up
      if (node.attrs.some((a) => a.name === "data-ga-event") || (top && tag !== "script" && tag !== "style" && tag !== "link" && tag !== "template")) mark(node);
      visit(node, false);
    }
  };
  visit(parseFragment(html, { sourceCodeLocationInfo: true }), true);
  let out = html;
  for (const at of edits.sort((x, y) => y - x)) out = `${out.slice(0, at)} data-prina-entry="${entryId}"${out.slice(at)}`;
  return `${out}\n${config}`;
}

/**
 * Runtime for that html — part of the embed response's `js` for a type that has events. Written for a site
 * that runs `js` once per type and swaps pages without loading a document: one listener on the document
 * (whichever type brought it first), the config found by entry id at the moment a trigger fires, and the view
 * events of a config pushed when its element appears — once per element. No eval (a strict CSP runs it).
 */
export function embedGaRuntime(): string {
  return `
(function(){
  if(window.__prinaGaEmbed)return;
  window.__prinaGaEmbed=1;
  window.dataLayer=window.dataLayer||[];
  var SEL='script.prina-ga-config[data-prina-entry]';
  function read(s){try{return JSON.parse(s.textContent||'{}');}catch(e){return null;}}
  function find(id){var all=document.querySelectorAll(SEL);for(var i=0;i<all.length;i++){if(all[i].getAttribute('data-prina-entry')===id)return all[i];}return null;}
  function scan(){
    var all=document.querySelectorAll(SEL);
    for(var i=0;i<all.length;i++){
      var s=all[i];
      if(s.__prinaGaSeen)continue;
      s.__prinaGaSeen=1;
      var c=read(s);
      if(c)[].concat(c.view||[]).forEach(function(v){window.dataLayer.push(v);});
    }
  }
  ${NARROW_FN}
  ${PARAMS_FN}
  ${FIELDS_FN}
  ${MARKUP_FN}
  ${WHEN_FN}
  ${SUBMIT_FN}
  function configOf(el){
    var id=el.getAttribute('data-prina-entry');
    if(!id){var up=el.closest('[data-prina-entry]');id=up&&up.getAttribute('data-prina-entry');}
    if(id)return find(id);
    var all=document.querySelectorAll(SEL);
    return all.length===1?all[0]:null;
  }
  function build(ev,when){
    var el=ev.target&&ev.target.closest?ev.target.closest('[data-ga-event]'):null;
    if(!el)return null;
    if(when&&whenOf(el)!==when)return null;
    var d=when?null:ev.detail;
    var s=configOf(el),c=s&&read(s),p=c&&c.click&&c.click[(d&&d.event)||el.getAttribute('data-ga-event')];
    if(!p)return null;
    var holder=el.closest('[data-ga-item]');
    return withParams(withParams(fromMarkup(narrow(p,holder?holder.getAttribute('data-ga-item'):null),el,false),fieldsOf(el)),d);
  }
  function fire(ev,when){var p=build(ev,when);if(p)window.dataLayer.push(p);}
  document.addEventListener('click',function(ev){fire(ev,'click');},true);
  onSubmit(document,build);
  document.addEventListener('prina:ga',function(ev){fire(ev,null);},true);
  var views=watchViews(document,function(el){
    var s=configOf(el),c=s&&read(s),p=c&&c.click&&c.click[el.getAttribute('data-ga-event')];
    return p?withParams(fromMarkup(p,el,true),fieldsOf(el)):null;
  });
  var later=soon(views);
  scan();views();
  if(window.MutationObserver)new window.MutationObserver(function(){scan();later();}).observe(document.documentElement,WATCH);
})();`.trim();
}
