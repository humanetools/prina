/**
 * The script runner (84-IMPL S3) — runs the scripts Prina delivers under the script contract.
 *
 * Each script (a "unit": the script of a type's template or of a partial) runs in a realm of its own; every
 * call it makes on the page passes through here. What the unit may see and do:
 *   - the DOM of its own blocks: the elements marked `data-prina-unit~="<unit>"` and what is inside them,
 *     plus what it creates itself. Any other element of the page is not handed to it (lookups answer null,
 *     lists leave it out). With scope "content" the line is drawn around everything Prina rendered instead.
 *   - the page's state (size, scroll position, media queries), timers, observers.
 *   - beyond that, what its grants open: page.query, page.scroll, page.events, page.overlay, nav, net,
 *     storage, html, embed, device.
 *   - never: code from strings, cookies, document.write, the outer windows, the page's own functions.
 * mode "enforce": a call outside this is refused. mode "report": it goes through and is recorded
 * (console + the document event `prina:script-violation`).
 *
 * Built on near-membrane (the realm and the proxies between it and the page). The contract — what is
 * refused, what is scoped — is this file.
 *
 * This is the source. Core serves the bundle made from it (src/delivery/script-runner.bundle.ts):
 * `pnpm build:script-runner` after changing this file — a test fails when the two differ.
 */
import createVirtualEnvironment from "@locker/near-membrane-dom";

(function () {
  "use strict";
  var W = window;
  var D = document;
  if (W.PrinaScripts && typeof W.PrinaScripts.run === "function") return;
  var queued = Array.isArray(W.PrinaScripts) ? W.PrinaScripts.slice() : [];

  // ── the page's own functions, taken before any unit runs ────────────────────────────────────────────
  var desc = Object.getOwnPropertyDescriptor;
  var rApply = Reflect.apply;
  var rConstruct = Reflect.construct;
  var fnToString = Function.prototype.toString;
  var NodeP = Node.prototype;
  var ElP = Element.prototype;
  var DocP = Document.prototype;
  var getter = function (proto, name) { var d = proto && desc(proto, name); return d && d.get; };
  var setter = function (proto, name) { var d = proto && desc(proto, name); return d && d.set; };
  var nMatches = ElP.matches;
  var nParent = getter(NodeP, "parentNode");
  var nConnected = getter(NodeP, "isConnected");
  var nType = getter(NodeP, "nodeType");
  var nHost = getter(W.ShadowRoot && W.ShadowRoot.prototype, "host");
  var nQsaDoc = DocP.querySelectorAll;
  var nGetAttr = ElP.getAttribute;
  var nRemoveAttr = ElP.removeAttribute;
  var nAttrNames = ElP.getAttributeNames;
  var nRemove = ElP.remove;
  var nInnerSet = setter(ElP, "innerHTML");
  var nInnerGet = getter(ElP, "innerHTML");
  var nQsaFrag = W.DocumentFragment.prototype.querySelectorAll;
  var nContent = getter(W.HTMLTemplateElement.prototype, "content");
  var nCreate = DocP.createElement;
  var nLocalName = getter(ElP, "localName");
  var nDispatch = W.EventTarget.prototype.dispatchEvent;
  var warn = W.console && W.console.warn ? W.console.warn.bind(W.console) : function () {};

  /** [name, prototype] of every interface of the page — an accessor is often defined again further down the
   *  chain (HTMLScriptElement has its own textContent), so a rule about a name is applied wherever it is defined */
  var INTERFACES = (function () {
    var list = [];
    Object.getOwnPropertyNames(W).forEach(function (k) {
      var C;
      try { C = W[k]; } catch (e) { return; }
      if (typeof C === "function" && C.prototype && /^[A-Z]/.test(k)) list.push([k, C.prototype]);
    });
    return list;
  })();
  /** Every setter called `name` on an interface whose name passes `which` */
  var settersNamed = function (name, which) {
    var found = [];
    INTERFACES.forEach(function (i) { if (!which || which.test(i[0])) { var f = setter(i[1], name); if (f) found.push([i[0], f]); } });
    return found;
  };
  var EMBEDDING = /^(HTMLScriptElement|SVGScriptElement|HTMLIFrameElement|HTMLFrameElement|HTMLEmbedElement|HTMLObjectElement|HTMLLinkElement|HTMLBaseElement)$/;
  var BASE_WINDOW_EVENTS = { scroll: 1, resize: 1, orientationchange: 1, load: 1, pageshow: 1, pagehide: 1 };
  var BASE_DOCUMENT_EVENTS = { DOMContentLoaded: 1, readystatechange: 1, visibilitychange: 1 };
  var EMBED_TAGS = { script: 1, iframe: 1, frame: 1, object: 1, embed: 1, base: 1, meta: 1, link: 1, portal: 1 };
  var URL_ATTRS = { href: 1, src: 1, action: 1, formaction: 1, "xlink:href": 1, poster: 1, data: 1, background: 1, ping: 1 };
  var HTML_DROPPED = "script,noscript,object,embed,applet,base,meta,link,template,frame,frameset,portal,math,foreignObject,iframe[srcdoc]";

  var scriptUrl = function (value) {
    var url = String(value).replace(/[\u0000-\u0020\u007f-\u009f]+/g, "");
    var m = /^([a-z][a-z0-9+.-]*):/i.exec(url);
    if (!m) return false;
    var scheme = m[1].toLowerCase();
    return !(scheme === "http" || scheme === "https" || scheme === "mailto" || scheme === "tel" || scheme === "blob");
  };
  var originOf = function (value) {
    try { return new W.URL(String(value && value.url !== undefined && typeof value !== "string" ? value.url : value), W.location.href).origin; } catch (e) { return null; }
  };
  var isNative = function (fn) {
    try { return /\{\s*\[native code\]\s*\}\s*$/.test(rApply(fnToString, fn, [])); } catch (e) { return false; }
  };

  /** Markup with what can run taken out — for a unit that holds the `html` capability */
  function cleanHtml(text) {
    var tpl = rApply(nCreate, D, ["template"]);
    rApply(nInnerSet, tpl, [String(text)]);
    var content = rApply(nContent, tpl, []);
    var drop = rApply(nQsaFrag, content, [HTML_DROPPED]);
    for (var i = 0; i < drop.length; i++) rApply(nRemove, drop[i], []);
    var all = rApply(nQsaFrag, content, ["*"]);
    for (var j = 0; j < all.length; j++) {
      var names = rApply(nAttrNames, all[j], []);
      for (var k = 0; k < names.length; k++) {
        var name = names[k].toLowerCase();
        if (name.slice(0, 2) === "on" || name === "srcdoc" || (URL_ATTRS[name] && scriptUrl(rApply(nGetAttr, all[j], [names[k]])))) rApply(nRemoveAttr, all[j], [names[k]]);
      }
    }
    return rApply(nInnerGet, tpl, []);
  }

  // ── one unit ────────────────────────────────────────────────────────────────────────────────────────
  function createUnit(item) {
    var unit = String(item.unit);
    var enforce = item.mode !== "report";
    var granted = {};
    (item.grants || []).forEach(function (g) { granted[g] = 1; });
    var origins = item.origins || {};
    // scope "block": its own blocks. scope "content": anything Prina rendered (scripts that hold the same
    // grants then share one realm — a realm costs about 15–20 ms to make)
    var rootSel = item.scope === "content" ? "[data-prina-unit]" : '[data-prina-unit~="' + unit.replace(/["\\]/g, "\\$&") + '"]';
    /** nodes the unit put outside its blocks itself (an overlay appended to the body) */
    var own = new WeakSet();
    var said = {};

    /** A use outside the contract. Returns true when the call may go on (report mode). */
    function outside(kind, name, api) {
      var key = name + "|" + api;
      if (!said[key]) {
        said[key] = 1;
        var detail = { unit: unit, kind: kind, name: name, api: api, mode: enforce ? "enforce" : "report", blocked: enforce };
        warn("[prina] script " + unit + ": " + api + (kind === "forbidden" ? " is never allowed" : ' needs the capability "' + name + '"') + (enforce ? " — refused" : " — recorded (report mode)"));
        try { rApply(nDispatch, D, [new W.CustomEvent("prina:script-violation", { detail: detail })]); } catch (e) { /* the page's listeners are not ours to trust */ }
      }
      return !enforce;
    }
    function refuse(api) { throw new W.DOMException(api + " is not allowed by the script policy (" + unit + ")", "SecurityError"); }
    /** true: go on. false is never returned — it throws. */
    function need(capability, api) { if (granted[capability] || outside("capability", capability, api)) return true; return refuse(api); }
    function never(rule, api) { if (outside("forbidden", rule, api)) return true; return refuse(api); }

    function inBlocks(node) {
      for (var n = node; n; n = rApply(nParent, n, []) || (nHost && rApply(nType, n, []) === 11 ? safeHost(n) : null)) {
        if (own.has(n)) return true;
        if (rApply(nType, n, []) === 1 && rApply(nMatches, n, [rootSel])) return true;
      }
      return false;
    }
    function safeHost(n) { try { return rApply(nHost, n, []); } catch (e) { return null; } }
    /** May the unit be handed this node? */
    function visible(node) {
      if (granted["page.query"]) return true;
      if (node === D || !rApply(nConnected, node, [])) return true;
      var type = rApply(nType, node, []);
      if (type === 10) return true;
      if (granted["page.overlay"] && (node === D.body || node === D.documentElement)) return true;
      return inBlocks(node);
    }

    /** The page's window is not handed out — it carries everything the page defined. This stands in for it. */
    var view = (function () {
      var v = {};
      ["getComputedStyle", "matchMedia", "requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout", "setInterval", "clearInterval"].forEach(function (k) {
        if (typeof W[k] === "function") v[k] = function () { return rApply(W[k], W, arguments); };
      });
      ["innerWidth", "innerHeight", "outerWidth", "outerHeight", "scrollX", "scrollY", "pageXOffset", "pageYOffset", "devicePixelRatio"].forEach(function (k) {
        Object.defineProperty(v, k, { get: function () { return W[k]; }, enumerable: true });
      });
      Object.defineProperty(v, "document", { get: function () { return D; }, enumerable: true });
      return v;
    })();
    var ours = new WeakSet();
    /** functions made here are the unit's to call — also the getters of an object made here */
    function mine(o) {
      Object.getOwnPropertyNames(o).forEach(function (k) {
        var d = desc(o, k);
        [d.value, d.get, d.set].forEach(function (f) { if (typeof f === "function") ours.add(f); });
      });
      return o;
    }
    mine(view);

    /** What a call on the page gives back to the unit */
    function out(r, api) {
      if (r === null || (typeof r !== "object" && typeof r !== "function")) return r;
      if (r === W) return enforce ? view : r;
      if (r instanceof W.Node) {
        if (visible(r)) return r;
        return outside("capability", "page.query", api) ? r : null;
      }
      if (r instanceof W.NodeList || r instanceof W.HTMLCollection) {
        if (granted["page.query"]) return r;
        var kept = [];
        var all = true;
        for (var i = 0; i < r.length; i++) { if (visible(r[i])) kept.push(r[i]); else all = false; }
        if (all) return r;
        // report mode: the list goes back whole, and it is noted that it reached outside the blocks
        if (!enforce) { outside("capability", "page.query", (api || "a list") + " (elements outside its blocks)"); return r; }
        kept.item = function (n) { return kept[n] === undefined ? null : kept[n]; };
        ours.add(kept.item);
        return kept;
      }
      return r;
    }

    var isScript = function (n) { return n instanceof W.HTMLScriptElement || (W.SVGScriptElement && n instanceof W.SVGScriptElement); };
    /** the element itself, or a text node in it */
    var inScript = function (n) {
      if (!(n instanceof W.Node)) return false;
      if (isScript(n)) return true;
      var p = rApply(nParent, n, []);
      return !!p && isScript(p);
    };
    /** a subtree about to be put in place: a <script> with text in it would run */
    var carriesCode = function (n) {
      if (!(n instanceof W.Node)) return false;
      var type = rApply(nType, n, []);
      if (type !== 1 && type !== 11) return false;
      if (type === 1 && isScript(n) && n.textContent !== "") return true;
      var inner = n.querySelectorAll("script");
      for (var i = 0; i < inner.length; i++) if (inner[i].textContent !== "") return true;
      return false;
    };
    var replace = new Map();
    /** Replace a function of the page: `make(original)` returns what the unit gets in its place */
    function swap(fn, make) { if (typeof fn === "function") { var r = make(fn); ours.add(r); replace.set(fn, r); } }
    function gateCall(fn, check) { swap(fn, function (orig) { return function () { check.apply(this, arguments); return out(rApply(orig, this, arguments), orig.name); }; }); }
    function gateNew(ctor, check) {
      swap(ctor, function (orig) {
        return new Proxy(orig, {
          apply: function (t, self, args) { check.apply(self, args); return rApply(t, self, args); },
          construct: function (t, args, nt) { check.apply(undefined, args); return rConstruct(t, args, nt === undefined ? t : nt); },
        });
      });
    }
    function netTo(api) {
      return function (url) {
        need("net", api);
        var o = originOf(url);
        if (granted.net && o !== W.location.origin && (origins.net || []).indexOf(o) < 0 && !outside("capability", "net", api + " → " + o + " (not in the policy's origins)")) refuse(api + " to " + o);
      };
    }

    // never
    gateCall(getter(DocP, "cookie"), function () { never("cookies", "document.cookie"); });
    gateCall(setter(DocP, "cookie"), function () { never("cookies", "document.cookie ="); });
    gateCall(getter(W, "cookieStore"), function () { never("cookies", "cookieStore"); });
    ["write", "writeln", "open", "close"].forEach(function (k) { gateCall(DocP[k], function () { never("document-write", "document." + k); }); });
    gateCall(setter(DocP, "domain"), function () { never("outer-windows", "document.domain ="); });
    ["top", "parent", "opener", "frameElement"].forEach(function (k) {
      swap(getter(W, k), function (orig) { return function () { return outside("forbidden", "outer-windows", "window." + k) ? out(rApply(orig, this, [])) : null; }; });
    });
    ["setTimeout", "setInterval"].forEach(function (k) { gateCall(W[k], function (code) { if (typeof code === "string") never("dynamic-code", k + '("…")'); }); });
    // frames: a window of the page's origin that no rule here covers
    [W.HTMLIFrameElement, W.HTMLFrameElement, W.HTMLObjectElement, W.HTMLEmbedElement].forEach(function (C) {
      if (!C) return;
      ["contentWindow", "contentDocument"].forEach(function (k) {
        swap(getter(C.prototype, k), function (orig) { return function () { return outside("forbidden", "outer-windows", C.name + "." + k) ? rApply(orig, this, []) : null; }; });
      });
      gateCall(C.prototype.getSVGDocument, function () { never("outer-windows", C.name + ".getSVGDocument"); });
    });

    // net
    gateCall(W.fetch, netTo("fetch"));
    gateNew(W.XMLHttpRequest, function () { need("net", "XMLHttpRequest"); });
    if (W.XMLHttpRequest) gateCall(W.XMLHttpRequest.prototype.open, function (_m, url) { netTo("XMLHttpRequest")(url); });
    gateNew(W.WebSocket, netTo("WebSocket"));
    gateNew(W.EventSource, netTo("EventSource"));
    gateNew(W.Worker, function () { need("net", "Worker"); });
    gateNew(W.SharedWorker, function () { need("net", "SharedWorker"); });
    gateCall(W.Navigator.prototype.sendBeacon, netTo("navigator.sendBeacon"));

    // storage
    ["localStorage", "sessionStorage", "indexedDB", "caches"].forEach(function (k) { gateCall(getter(W, k), function () { need("storage", k); }); });

    // nav
    var loc = W.location;
    ["assign", "replace", "reload"].forEach(function (k) { gateCall(loc[k], function () { need("nav", "location." + k); }); });
    Object.getOwnPropertyNames(loc).forEach(function (k) { gateCall(setter(loc, k), function () { need("nav", "location." + k + " ="); }); });
    Object.getOwnPropertyNames(W.Location.prototype).forEach(function (k) { gateCall(setter(W.Location.prototype, k), function () { need("nav", "location." + k + " ="); }); });
    gateCall(setter(W, "location"), function () { need("nav", "location ="); });
    gateCall(setter(DocP, "location"), function () { need("nav", "document.location ="); });
    ["pushState", "replaceState", "back", "forward", "go"].forEach(function (k) { gateCall(W.History.prototype[k], function () { need("nav", "history." + k); }); });
    gateCall(W.open, function () { need("nav", "window.open"); });

    // page.scroll
    ["scrollTo", "scrollBy", "scroll"].forEach(function (k) { gateCall(W[k], function () { need("page.scroll", "window." + k); }); });

    // page.events
    swap(W.EventTarget.prototype.addEventListener, function (orig) {
      return function (type, listener) {
        var onWindow = this === W || this === undefined || this === null;
        if (onWindow) { if (!BASE_WINDOW_EVENTS[type]) need("page.events", 'window.addEventListener("' + type + '")'); }
        else if (this === D) { if (!BASE_DOCUMENT_EVENTS[type]) need("page.events", 'document.addEventListener("' + type + '")'); }
        // the queue may reach a script after the page has loaded: what it waits for has already happened
        var late = (type === "DOMContentLoaded" && (this === D || onWindow) && D.readyState !== "loading") || (type === "load" && onWindow && D.readyState === "complete");
        if (late && listener) {
          var target = onWindow ? W : this;
          W.setTimeout(function () {
            var ev = new W.Event(type);
            if (typeof listener === "function") rApply(listener, target, [ev]);
            else if (typeof listener.handleEvent === "function") listener.handleEvent(ev);
          }, 0);
          return undefined;
        }
        return rApply(orig, onWindow ? W : this, arguments);
      };
    });
    gateCall(W.postMessage, function () { need("page.events", "window.postMessage"); });

    // device
    ["clipboard", "geolocation", "mediaDevices", "credentials", "serviceWorker", "permissions", "bluetooth", "usb"].forEach(function (k) {
      gateCall(getter(W.Navigator.prototype, k), function () { need("device", "navigator." + k); });
    });
    ["share", "canShare"].forEach(function (k) { gateCall(W.Navigator.prototype[k], function () { need("device", "navigator." + k); }); });

    // html — strings that become markup. Held: the string is cleaned first. Not held: refused.
    function htmlSetter(proto, name, api) {
      swap(setter(proto, name), function (orig) {
        return function (value) { if (isScript(this)) never("dynamic-code", "script text"); need("html", api); return rApply(orig, this, [enforce ? cleanHtml(value) : value]); };
      });
    }
    htmlSetter(ElP, "innerHTML", "innerHTML =");
    htmlSetter(ElP, "outerHTML", "outerHTML =");
    if (W.ShadowRoot) htmlSetter(W.ShadowRoot.prototype, "innerHTML", "innerHTML =");
    swap(ElP.insertAdjacentHTML, function (orig) {
      return function (where, value) { if (isScript(this)) never("dynamic-code", "script text"); need("html", "insertAdjacentHTML"); return rApply(orig, this, [where, enforce ? cleanHtml(value) : value]); };
    });
    gateCall(ElP.insertAdjacentText, function () { if (isScript(this)) never("dynamic-code", "script text"); });
    // these give markup the unit could attach with its handlers intact — no cleaned form of them here
    gateCall(W.Range.prototype.createContextualFragment, function () { never("dynamic-code", "createContextualFragment"); });
    gateCall(W.DOMParser.prototype.parseFromString, function () { never("dynamic-code", "DOMParser.parseFromString"); });
    ["setHTMLUnsafe", "setHTML"].forEach(function (k) { gateCall(ElP[k], function () { never("dynamic-code", k); }); });
    gateCall(DocP.execCommand, function () { never("dynamic-code", "document.execCommand"); });

    // attributes and properties that turn a string into code or into a destination
    function embedTo(api, value) {
      need("embed", api);
      var o = originOf(value);
      if (granted.embed && o !== W.location.origin && (origins.embed || []).indexOf(o) < 0 && !outside("capability", "embed", api + " → " + o + " (not in the policy's origins)")) refuse(api + " to " + o);
    }
    function attrCheck(el, name, value) {
      var n = String(name).toLowerCase();
      if (n.slice(0, 2) === "on") never("dynamic-code", 'setAttribute("' + n + '")');
      else if (n === "srcdoc") never("dynamic-code", "srcdoc");
      else if (URL_ATTRS[n]) {
        if (scriptUrl(value)) never("dynamic-code", n + ' = "' + String(value).slice(0, 20) + '…"');
        if (el instanceof W.Element && EMBED_TAGS[rApply(nLocalName, el, [])]) embedTo("<" + rApply(nLocalName, el, []) + " " + n + ">", value);
      }
    }
    gateCall(ElP.setAttribute, function (name, value) { attrCheck(this, name, value); });
    gateCall(ElP.setAttributeNS, function (_ns, name, value) { attrCheck(this, String(name).replace(/^.*:/, ""), value); });
    ["setAttributeNode", "setAttributeNodeNS"].forEach(function (k) { gateCall(ElP[k], function (a) { if (a) attrCheck(this, a.name, a.value); }); });
    if (W.NamedNodeMap) ["setNamedItem", "setNamedItemNS"].forEach(function (k) { gateCall(W.NamedNodeMap.prototype[k], function (a) { if (a) never("dynamic-code", k); }); });
    gateCall(setter(W.Attr.prototype, "value"), function (value) { attrCheck(this.ownerElement, this.name, value); });
    gateCall(setter(NodeP, "nodeValue"), function (value) { if (this instanceof W.Attr) attrCheck(this.ownerElement, this.name, value); else if (inScript(this)) never("dynamic-code", "script text"); });
    ["href", "src", "action", "formAction", "data", "ping", "poster", "background", "codeBase"].forEach(function (name) {
      settersNamed(name, /^(HTML|SVG)\w*Element$/).forEach(function (f) {
        var api = f[0] + "." + name;
        var embedded = EMBEDDING.test(f[0]);
        gateCall(f[1], function (value) {
          if (scriptUrl(value)) never("dynamic-code", api + ' = "' + String(value).slice(0, 20) + '…"');
          if (embedded) embedTo(api, value);
        });
      });
    });
    settersNamed("srcdoc").forEach(function (f) { gateCall(f[1], function () { never("dynamic-code", "iframe.srcdoc"); }); });
    if (W.SVGAnimatedString) gateCall(setter(W.SVGAnimatedString.prototype, "baseVal"), function (value) { if (scriptUrl(value)) never("dynamic-code", "SVG href"); });
    // a <script> element's text is code — whichever way it is written: on the element, or on a text node in it
    ["textContent", "innerText", "outerText", "text", "nodeValue", "data"].forEach(function (name) {
      settersNamed(name, /^(Node|CharacterData|Text|HTML\w*Element|SVG\w*Element)$/).forEach(function (f) {
        gateCall(f[1], function () { if (inScript(this)) never("dynamic-code", "script text"); });
      });
    });
    if (W.CharacterData) ["appendData", "insertData", "replaceData"].forEach(function (k) {
      gateCall(W.CharacterData.prototype[k], function () { if (inScript(this)) never("dynamic-code", "script text"); });
    });
    if (W.Text) gateCall(W.Text.prototype.splitText, function () { if (inScript(this)) never("dynamic-code", "script text"); });
    ["insertNode", "surroundContents"].forEach(function (k) {
      gateCall(W.Range.prototype[k], function () { if (inScript(this.startContainer)) never("dynamic-code", "script text"); });
    });

    // embed — elements that load code or documents
    function tagCheck(tag) { if (EMBED_TAGS[String(tag).toLowerCase()]) need("embed", 'createElement("' + String(tag).toLowerCase() + '")'); }
    gateCall(DocP.createElement, function (tag) { tagCheck(tag); });
    gateCall(DocP.createElementNS, function (_ns, tag) { tagCheck(String(tag).replace(/^.*:/, "")); });

    // putting nodes somewhere: into a <script> never; outside its blocks is page.overlay
    function placing(api, nodesFrom) {
      return function () {
        if (isScript(this)) never("dynamic-code", "script text");
        for (var c = nodesFrom; c < arguments.length; c++) if (carriesCode(arguments[c])) never("dynamic-code", "a <script> with text");
        if (this instanceof W.Node && this !== D && rApply(nConnected, this, []) && !inBlocks(this)) {
          need("page.overlay", api + " outside its blocks");
          for (var i = nodesFrom; i < arguments.length; i++) if (arguments[i] instanceof W.Node) own.add(arguments[i]);
        }
      };
    }
    ["appendChild", "insertBefore", "replaceChild"].forEach(function (k) { gateCall(NodeP[k], placing(k, 0)); });
    ["append", "prepend", "replaceChildren"].forEach(function (k) { gateCall(ElP[k], placing(k, 0)); });
    gateCall(ElP.insertAdjacentElement, placing("insertAdjacentElement", 1));
    // next to a node: the parent decides
    ["after", "before", "replaceWith"].forEach(function (k) {
      gateCall(ElP[k], function () {
        var p = rApply(nParent, this, []);
        if (p) placing(k, 0).apply(p, arguments);
      });
    });

    // page.query — a document-wide lookup answers with what is inside the unit's blocks
    swap(DocP.querySelectorAll, function (orig) { return function (sel) { return out(rApply(orig, this, [sel]), "document.querySelectorAll"); }; });
    swap(DocP.querySelector, function (orig) {
      return function (sel) {
        var first = rApply(orig, this, [sel]);
        if (first === null || visible(first) || !enforce) return first === null ? null : out(first, "document.querySelector");
        var all = rApply(nQsaDoc, this, [sel]);
        for (var i = 0; i < all.length; i++) if (visible(all[i])) return all[i];
        return out(first, "document.querySelector(" + JSON.stringify(String(sel)) + ")");
      };
    });

    // the analytics queue is the one thing of the page's a script may use as it is
    var dataLayer = { push: function () { W.dataLayer = W.dataLayer || []; return W.dataLayer.push.apply(W.dataLayer, arguments); } };
    Object.defineProperty(dataLayer, "length", { get: function () { return (W.dataLayer || []).length; } });
    mine(dataLayer);

    var env = createVirtualEnvironment(W, {
      // the realm's frame is taken out of the document: its own top / parent lead nowhere
      keepAlive: false,
      endowments: Object.getOwnPropertyDescriptors({ dataLayer: dataLayer }),
      // objects whose named properties are the write itself (dataset.x = …, style.left = …)
      liveTargetCallback: function (target) {
        return target instanceof W.DOMStringMap || target instanceof W.CSSStyleDeclaration || (W.Storage && target instanceof W.Storage);
      },
      distortionCallback: function (target) {
        if (typeof target !== "function") return target;
        var r = replace.get(target);
        if (r) return r;
        if (ours.has(target)) return target;
        // a function the page defined (found on a global, or left on an element by a framework): not the unit's to call
        if (!isNative(target)) {
          var blocked = function () { return never("page-functions", "a function of the page (" + (target.name || "anonymous") + ")") ? rApply(target, this, arguments) : undefined; };
          ours.add(blocked);
          replace.set(target, blocked);
          return blocked;
        }
        // everything else of the platform: as it is, but what it returns is scoped
        var scoped = new Proxy(target, {
          apply: function (t, self, args) { return out(rApply(t, self, args), t.name); },
          construct: function (t, args, nt) { return rConstruct(t, args, nt === undefined || nt === scoped ? t : nt); },
        });
        ours.add(scoped);
        replace.set(target, scoped);
        return scoped;
      },
    });
    if (enforce) {
      // code from strings inside the realm
      env.evaluate(
        "(function(){var no=function(){throw new EvalError('Code from strings is not allowed by the script policy')};" +
          "var F=function Function(){no()};F.prototype=Function.prototype;" +
          "[function(){},async function(){},function*(){},async function*(){}].forEach(function(f){try{Object.defineProperty(Object.getPrototypeOf(f),'constructor',{value:F,configurable:false,writable:false})}catch(e){}});" +
          "try{Object.defineProperty(globalThis,'Function',{value:F,configurable:false,writable:false})}catch(e){}" +
          "try{Object.defineProperty(globalThis,'eval',{value:function(){no()},configurable:false,writable:false})}catch(e){}})()",
      );
    }
    // `location` and `window.location` are the realm's own (its frame's, about:blank) and cannot be remapped.
    // The script gets the page's under the names it uses: `location`, and `window` / `self` that answer
    // `.location` with it (everything else of the window as it is).
    var prelude = env.evaluate(
      "(function(pageLocation){var w=globalThis,bound=new WeakMap();" +
        "var view=new Proxy(w,{get:function(t,k){if(k==='location')return pageLocation;if(k==='window'||k==='self'||k==='globalThis'||k==='frames')return view;" +
        // a method of the window (setTimeout, addEventListener — lower case) is called on the window itself, not on this stand-in
        "var v=Reflect.get(t,k,t);if(typeof v!=='function'||typeof k!=='string'||!/^[a-z]/.test(k))return v;var b=bound.get(v);if(!b){b=v.bind(t);bound.set(v,b)}return b}," +
        "set:function(t,k,v){if(k==='location'){pageLocation.href=v;return true}return Reflect.set(t,k,v,t)}});return view})",
    )(W.location);
    return {
      run: function (src) { return env.evaluate("(function(window, self, location){\n" + src + "\n})")(prelude, prelude, W.location); },
      unit: unit,
    };
  }

  // ── the queue ───────────────────────────────────────────────────────────────────────────────────────
  var units = {};
  var waiting = [];
  var draining = false;
  var now = function () { return W.performance && W.performance.now ? W.performance.now() : Date.now(); };
  /** Scripts run in the order they came. Making realms takes time: after ~40 ms the rest waits for the next task. */
  function run(item) {
    waiting.push(item);
    if (!draining) drain();
  }
  function drain() {
    draining = true;
    var started = now();
    while (waiting.length) {
      if (now() - started > 40) { W.setTimeout(drain, 0); return; }
      runNow(waiting.shift());
    }
    draining = false;
  }
  function runNow(item) {
    if (!item || typeof item.unit !== "string") return;
    var enforce = item.mode !== "report";
    var key = item.scope === "content" ? "content|" + (item.grants || []).slice().sort().join(",") + "|" + item.mode : item.unit;
    var u;
    try {
      u = units[key] || (units[key] = createUnit(item));
    } catch (e) {
      // no realm (a Content-Security-Policy without 'unsafe-eval', a browser without the pieces)
      warn("[prina] script " + item.unit + ": the script sandbox is not available here (" + (e && e.message) + ")" + (enforce ? " — the script was not run" : " — run without it (report mode)"));
      try { rApply(nDispatch, D, [new W.CustomEvent("prina:script-violation", { detail: { unit: item.unit, kind: "sandbox-unavailable", name: "sandbox", api: String(e && e.message), mode: enforce ? "enforce" : "report", blocked: enforce } })]); } catch (e2) { /* */ }
      if (!enforce && typeof item.fn === "function") item.fn();
      return;
    }
    try {
      u.run(typeof item.src === "string" ? item.src : "");
    } catch (e) {
      W.setTimeout(function () { throw e; }, 0); // as an uncaught error of that script, not of the queue
    }
  }
  W.PrinaScripts = { run: run, push: function () { for (var i = 0; i < arguments.length; i++) run(arguments[i]); return 0; }, version: 1 };
  queued.forEach(run);
})();
