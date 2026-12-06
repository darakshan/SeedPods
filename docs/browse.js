/* Reading the server's own words out of an error response — the ONE reader, for every page.

   The server answers a failure with an envelope whose `notices[]` carry a stable `code` and a message written for
   the person reading it (`{ notices: [{ level, code, message }] }`; the admin routes use `{ error: "…" }`). The web
   client used to discard that and show "Upload failed (502)" or, worse, treat a failed project load as "You don't have
   any projects yet" — which tells a user their account is empty when the server is broken. Everything here exists so
   a client surfaces what the server said, and says plainly when it did not.

   One rule, everywhere: the first `error`-level notice with a message, else the first notice with a message, else the
   admin shape's `error` string. Before this file lived in ui/core there were eight readers with four different rules
   (the first notice only; a bare `message` fallback; …), so the same refusal read differently on different pages.

   Who loads it: the web client (index.html, from /ui/core/errors.js), the app's Browse pages (PodBrowserView injects it
   before the Contents editor), the chapter editor bundle (src/GossamerEditor imports it), and every built site page
   (SiteHTML.browseCompanionJS embeds it, through scripts/gen_shared.py). Written as one factory so the node suite can
   drive it without a DOM. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.GossamerErrors = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /* The notice that explains the failure: the first `error`-level one, else the first with a message (null when none).
     Exported as `notice`, for a caller that acts on the code and shows the message of the same notice. */
  function pick(body) {
    if (!body || !Array.isArray(body.notices)) return null;
    var withMessage = body.notices.filter(function (n) { return n && typeof n.message === "string" && n.message; });
    for (var i = 0; i < withMessage.length; i++) { if (withMessage[i].level === "error") return withMessage[i]; }
    return withMessage[0] || null;
  }

  /* The server's sentence, or "" when the body has none (so callers choose their own fallback). */
  function message(body) {
    var n = pick(body);
    if (n) return n.message;
    if (body && typeof body.error === "string") return body.error;
    return "";
  }

  /* The notice code (`identity_service_unreachable`, `paddle_not_configured`, …), or "". */
  function code(body) {
    var n = pick(body);
    return n && typeof n.code === "string" ? n.code : "";
  }

  /* A response → { status, code, message }, tolerating a non-JSON body and a missing response (status 0 means the
     request never reached the server). Never rejects. */
  function fromResponse(r) {
    if (!r) return Promise.resolve({ status: 0, code: "", message: "" });
    var read;
    try { read = r.json(); } catch (e) { read = Promise.resolve(null); }
    return Promise.resolve(read).then(function (body) { return body; }, function () { return null; }).then(function (body) {
      return { status: r.status, code: code(body), message: message(body) };
    });
  }

  /* One line for a failed action: the server's words when it gave any, else `fallback` with the status. */
  function describe(failure, fallback) {
    if (failure.message) return failure.message;
    return failure.status ? fallback + " (HTTP " + failure.status + ")." : fallback + ".";
  }

  /* What to show when the FIRST load of the user's projects fails. This must never read as "you have no projects":
     the server is the one that is broken, the account is untouched, and the user needs something to tell an admin. */
  function bootFailureText(failure) {
    var why = failure.message
      ? failure.message
      : (failure.status ? "The server answered HTTP " + failure.status + "." : "The server could not be reached.");
    return "Your projects could not be loaded. This is a problem with the server, not with your account, and your "
      + "projects have not been changed. " + why + " Try again in a moment; if it keeps happening, tell an administrator"
      + (failure.code ? " (code: " + failure.code + ")" : "") + ".";
  }

  /* The current project went away while the client sat in it: deleted (a walkthrough's test project is removed when the
     next run starts), or the caller removed from its members. The server refuses any request about it with one of these
     codes (the app's twin is ProjectResolutionError.codes). */
  var LOST_PROJECT_CODES = ["unknown_project", "project_access_removed", "unknown_projectId"];

  /* The code that says the CURRENT project is gone, or "": a refused request's body, the request's path and body (a
     string, as fetch takes it), and the current project's id. Only a request about that project counts, so a reply
     about another (the one being switched away from, say) moves nothing. */
  function lostProjectCode(body, path, requestBody, currentProjectId) {
    if (!currentProjectId) return "";
    var c = code(body);
    if (LOST_PROJECT_CODES.indexOf(c) < 0) return "";
    var named = "";
    var m = /[?&]projectId=([^&#]*)/.exec(String(path || ""));
    if (m) { try { named = decodeURIComponent(m[1]); } catch (e) { named = m[1]; } }
    if (!named && typeof requestBody === "string") {
      try { var b = JSON.parse(requestBody); named = (b && typeof b.projectId === "string") ? b.projectId : ""; } catch (e) {}
    }
    return named === currentProjectId ? c : "";
  }

  /* What the client tells the person after moving them off a lost project: the app's words ("X is no longer available"
     / "You are no longer a member of X", then "Using Y."). `now` is "" when there was nothing else to open. */
  function relandNotice(lost, now, lostCode) {
    var what = lostCode === "project_access_removed" ? "You are no longer a member of " + lost : lost + " is no longer available";
    return what + "." + (now ? " Using " + now + "." : "");
  }

  return { notice: pick, message: message, code: code, fromResponse: fromResponse, describe: describe, bootFailureText: bootFailureText,
           lostProjectCode: lostProjectCode, relandNotice: relandNotice };
});
/* wire.js — the shapes every page sends to the server and the addresses it builds, written once.

   Before this file each page restated them: a clientMessageId was generated five ways, the `decide` request body four,
   the `/app/image?…&size=` address six (one of them by editing another's `&size=s` into `&size=m`), and the
   `/project/<id>/` prefix five. A copy that drifts is a page that quietly asks the server for something else.

   Transport stays with each caller (the web client's apiFetch, the shared host, the editor's fetch, a built page's own
   fetch): these are only the request bodies and URLs, so every caller can use them without adopting a new way to send.

   Who loads it: the web client (index.html, /ui/core/wire.js), the app's Browse pages (PodBrowserView injects it before
   the Contents editor), the chapter editor bundle (src/GossamerEditor imports it), and every built site page
   (SiteHTML.browseCompanionJS embeds it, through scripts/gen_shared.py). ES5 on purpose: built pages reach any browser.

   Nothing here substitutes a default for something missing: an empty id, an unknown image size or an empty proposal
   list throws, because a request built from one would go to the wrong place or do nothing, and nobody would hear. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.GWire = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  function need(value, what) {
    if (typeof value !== "string" || !value) throw new Error("GWire: " + what + " is required");
    return value;
  }

  /* ---------- posting to the agent (POST /app/agent) ---------- */

  /* The id a page gives a message it posts, so the server's copy (messageAdded, same id) replaces the page's own echo
     and a retraction can name it. `source` says which surface posted it: "web" (the web client's composer and a built
     page's Discuss, which echoes into the web client's chat), "toc" (the Contents editor), "editor" (the chapter editor). */
  var SOURCES = ["web", "toc", "editor"];
  function clientMessageId(source, nowMs, random) {
    if (SOURCES.indexOf(source) < 0) throw new Error("GWire: unknown message source " + JSON.stringify(source));
    var t = typeof nowMs === "number" ? nowMs : Date.now();
    var r = typeof random === "number" ? random : Math.random();
    return source + "-" + t + "-" + Math.floor(r * 1e6);
  }

  /* A chat turn: `content` is the visible bubble; `hiddenContext` (optional) rides to the model only; `clientMessageId`
     (optional) keys the page's echo; `clientForm` (optional) tells the agent which surface the person is on. */
  function postMessageBody(o) {
    var b = { action: "postMessage", content: need(o && o.content, "a message's content") };
    if (o.hiddenContext) b.hiddenContext = o.hiddenContext;
    if (o.clientMessageId) b.clientMessageId = o.clientMessageId;
    if (o.clientForm) b.clientForm = o.clientForm;
    return b;
  }

  /* Accept or reject open proposals. One id is `decide`; several are ONE `decideMany`, which the server settles
     together, so "Accept all" is a single request rather than N in a row that carry on after one fails. */
  function decideBody(ids, accept) {
    if (!Array.isArray(ids) || !ids.length) throw new Error("GWire: no proposals to decide");
    ids.forEach(function (id) { need(id, "a proposal id"); });
    if (ids.length === 1) return { action: "decide", proposalId: ids[0], accept: !!accept };
    return { action: "decideMany", proposalIds: ids.slice(), accept: !!accept };
  }

  /* ---------- addresses ---------- */

  /* A project's built site: "/project/<id>/", and a page below it. */
  function projectBase(projectId) { return "/project/" + encodeURIComponent(need(projectId, "a project id")) + "/"; }
  function sitePage(projectId, page) { return projectBase(projectId) + page; }

  /* The built page a chapter file is shown on. Chapters publish flat, at their stem (the builder writes
     `<pod.filename>.html`; the app's BrowseStore.openFirstEditSession does the same): "chapters/intro.md" → "intro.html".
     Not SiteHTML.projectMdOutputName, which names content/ pages (home → index, nested paths joined with "-"). */
  function chapterPage(file) {
    var stem = need(file, "a chapter file").split("/").pop().replace(/\.(md|txt)$/, "");
    return encodeURIComponent(stem) + ".html";
  }

  /* Which built pages are chapter pages: the builder marks the page's body with the chapter (`data-chapter-file`), and a
     page built before it did so names it only on its blocks (`data-src-file`). The chapter editor attaches to these, and
     the clients decide by it whether to load the editor at all. */
  var CHAPTER_PAGE = ".wrap[data-chapter-file], .wrap section [data-src-file]";

  /* An image from the project's library or a project file, at one of the server's sizes (s, m, l), authenticated by the
     session cookie: `{ projectId, sig }` (a library image by signature) or `{ projectId, path }` (a file). */
  var SIZES = ["s", "m", "l"];
  function imageURL(o) {
    if (SIZES.indexOf(o && o.size) < 0) throw new Error("GWire: image size must be one of " + SIZES.join(", "));
    var q = "projectId=" + encodeURIComponent(need(o.projectId, "a project id"));
    if (o.sig && o.path) throw new Error("GWire: an image is named by its signature or its path, not both");
    if (o.sig) q += "&sig=" + encodeURIComponent(o.sig);
    else q += "&path=" + encodeURIComponent(need(o.path, "an image's signature or path"));
    return "/app/image?" + q + "&size=" + o.size;
  }

  return { clientMessageId: clientMessageId, postMessageBody: postMessageBody, decideBody: decideBody,
           projectBase: projectBase, sitePage: sitePage, chapterPage: chapterPage, CHAPTER_PAGE: CHAPTER_PAGE, imageURL: imageURL };
});
/* deeplink.js — links to a passage (`#gsel=…`): how a page describes a selection, and how it finds the passage again.

   The fragment describes the passage by its text within its section: the quote, which occurrence it is, its length,
   and a little text either side. A link copied on a built page (the app, a share link, the public site) opens in the
   chapter editor and one copied in the editor opens on a built page, so both must describe and resolve identically.
   They used to be two copies (the editor's module and minified JS inside SiteHTML.swift) and had already drifted (the
   built page measured an element boundary as offset 0). This is the one copy: the chapter editor bundle imports it
   (src/GossamerEditor/src/deeplink.js re-exports it) and scripts/gen_shared.py embeds it in every built page
   (SiteHTML.browseCompanionJS, through SharedPageScripts.generated.swift), where it defines window.GDeepLink.

   ES5 on purpose: built pages reach any browser. No DOM globals: everything is reached from the nodes passed in, so the
   same code runs in a page, in the editor's own window and under jsdom. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.GDeepLink = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var SHOW_TEXT = 4;      // NodeFilter.SHOW_TEXT
  var CAP = 80, CTX = 30; // the quote's longest stored length, and the context kept either side

  /* The concatenated text of `root`'s text nodes, and where each node starts in it. Sender and receiver both use this
     model, so a character offset means the same thing at both ends (Range.toString() normalizes whitespace). */
  function textModel(root) {
    var w = root.ownerDocument.createTreeWalker(root, SHOW_TEXT, null, false), text = "", map = [], n;
    while ((n = w.nextNode())) { map.push({ node: n, start: text.length }); text += n.nodeValue; }
    return { text: text, map: map };
  }

  /* A DOM point (container, offset) as an offset into the model's text. */
  function pointOffset(map, container, offset) {
    var i;
    for (i = 0; i < map.length; i++) { if (map[i].node === container) return map[i].start + offset; }
    // An element boundary: the text before the child it points at.
    var child = container.childNodes && container.childNodes[offset];
    if (child) {
      for (i = 0; i < map.length; i++) { if (child === map[i].node || child.contains(map[i].node)) return map[i].start; }
    }
    return 0;
  }

  /* The inverse: an offset into the model's text as a DOM point. */
  function offsetPoint(map, off) {
    for (var i = 0; i < map.length; i++) {
      var e = map[i];
      if (off <= e.start + e.node.nodeValue.length) return { node: e.node, offset: off - e.start };
    }
    var last = map[map.length - 1];
    return last ? { node: last.node, offset: last.node.nodeValue.length } : null;
  }

  function countBefore(text, q, before) {
    var c = 0, i = 0;
    if (!q) return 0;
    for (;;) { var f = text.indexOf(q, i); if (f < 0 || f >= before) break; c++; i = f + q.length; }
    return c;
  }

  /* The description of DOM `range` within `scope`, whose section id is `section` ("" for none), or null for an empty
     range. */
  function describe(range, scope, section) {
    var model = textModel(scope);
    var s0 = pointOffset(model.map, range.startContainer, range.startOffset);
    var s1 = pointOffset(model.map, range.endContainer, range.endOffset);
    if (s1 < s0) { var t = s0; s0 = s1; s1 = t; }
    var full = model.text.slice(s0, s1);
    if (!full) return null;
    var q = full.length <= CAP ? full : full.slice(0, CAP);
    return { s: section, q: q, n: countBefore(model.text, q, s0), l: full.length,
             p: model.text.slice(Math.max(0, s0 - CTX), s0), x: model.text.slice(s1, s1 + CTX) };
  }

  /* The fragment for a description: "#gsel=…". */
  function encode(desc) { return "#gsel=" + encodeURIComponent(JSON.stringify(desc)); }

  /* The description in a location's hash, or null (no link, or one that does not parse). */
  function decode(hash) {
    var m = /^#gsel=(.*)$/.exec(hash || "");
    if (!m) return null;
    try { return JSON.parse(decodeURIComponent(m[1])); } catch (e) { return null; }
  }

  /* Where the described passage starts in `text`: the recorded occurrence if its preceding context still fits (a guard
     against the text having been edited since the link was made); else the first occurrence whose context fits; else
     the recorded occurrence if it is in range; else the first. -1 when the quote is not there at all. */
  function findStart(text, desc) {
    var q = desc.q || "";
    if (!q) return -1;
    var pos = [], i = 0, k;
    for (;;) { var f = text.indexOf(q, i); if (f < 0) break; pos.push(f); i = f + q.length; }
    if (!pos.length) return -1;
    function ctxOk(p) { return !desc.p || text.slice(Math.max(0, p - desc.p.length), p) === desc.p; }
    var nOk = typeof desc.n === "number" && desc.n >= 0 && desc.n < pos.length;
    if (nOk && ctxOk(pos[desc.n])) return pos[desc.n];
    if (desc.p) { for (k = 0; k < pos.length; k++) { if (ctxOk(pos[k])) return pos[k]; } }
    return nOk ? pos[desc.n] : pos[0];
  }

  /* The DOM range of the described passage within `scope`, or null when it is not there. */
  function locate(desc, scope) {
    var model = textModel(scope);
    var start = findStart(model.text, desc);
    if (start < 0) return null;
    var len = typeof desc.l === "number" && desc.l > 0 ? desc.l : (desc.q || "").length;
    var a = offsetPoint(model.map, start), b = offsetPoint(model.map, start + len);
    if (!a || !b) return null;
    var range = scope.ownerDocument.createRange();
    range.setStart(a.node, a.offset);
    range.setEnd(b.node, b.offset);
    return range;
  }

  return { textModel: textModel, offsetPoint: offsetPoint, describe: describe, encode: encode, decode: decode,
           findStart: findStart, locate: locate };
});
(function(){
  if(window.__gossBrowse)return;window.__gossBrowse=1;
  /* The native app injects its own selection toolbar + caps via the WKWebView bridge;
     defer to it entirely so the two never fight over the selection. */
  if(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.gossamerBrowseAction)return;
  var docEl=document.documentElement;
  /* Absolute path prefix up to and including the project-selecting segment —
     "/project/<id>/" or "/share/<token>/"; see live.js for the shape. Used to build
     __me / comment / deep-link URLs so they stay site-scoped regardless of the page
     path. (A share-link reader's __me grants nothing, so the /app/* actions below
     that read projectId() are never offered there.) */
  function siteBase(){
    var p;try{p=decodeURIComponent(location.pathname);}catch(_){p=location.pathname;}
    var m=/^(.*?\/(?:project|share)\/)([^\/]*)(\/?)/.exec(p);
    if(!m)return null;
    if(!m[3])return m[1];
    return m[1]+m[2]+"/";
  }
  function ensureStyle(){
    if(document.getElementById("__goss-browse-style"))return;
    var st=document.createElement("style");st.id="__goss-browse-style";
    st.textContent=
      /* #3: neutralize comment annotations for no-access readers (text stays, badge goes). */
      "html.__goss-nocomments .comment{background:transparent !important;border-bottom:none !important;cursor:auto !important;}"+
      "html.__goss-nocomments .comment[data-comment-note]:hover::after{content:none !important;}"+
      ".__goss-menu{position:absolute;z-index:2147483647;box-sizing:border-box;min-width:160px;background:#fff;color:#111;border-radius:10px;padding:8px;box-shadow:0 6px 24px rgba(0,0,0,.25);font-family:-apple-system,system-ui,sans-serif;}"+
      ".__goss-menu button{display:block;width:100%;text-align:left;font:inherit;font-size:14px;padding:8px 10px;border-radius:7px;border:1px solid #ccc;background:#f6f6f8;color:#111;cursor:pointer;margin:0 0 6px;-webkit-appearance:none;}"+
      ".__goss-menu button:last-child{margin-bottom:0;}"+
      ".__goss-menu .__goss-note{font-size:12px;color:#2a7;padding:2px 4px;white-space:pre-line;max-width:26em;}"+
      ".__goss-menu .__goss-err{color:#b3261e;}"+
      /* Accept/Reject bar injected under a rendered pending edit-proposal (owner settle). */
      ".__goss-settle{display:flex;gap:8px;margin:8px 0 0;}"+
      ".__goss-settle-btn{font:inherit;font-size:13px;font-weight:600;padding:5px 12px;border-radius:7px;border:1px solid #ccc;background:#f6f6f8;color:#0a58ca;cursor:pointer;-webkit-appearance:none;}"+
      ".__goss-settle-btn.rej{color:#b00020;}"+
      /* #6: overlay highlight for a linked passage — absolutely positioned over the
         range's client rects (page coords), never touches the content DOM, fades out. */
      ".__goss-hl-host{position:absolute;top:0;left:0;width:0;height:0;pointer-events:none;z-index:2147483645;transition:opacity .8s ease;}"+
      ".__goss-hl{position:absolute;background:rgba(255,213,79,.45);border-radius:2px;box-shadow:0 0 0 1px rgba(255,193,7,.55);}";
    document.head.appendChild(st);
  }
  /* #3: default to hidden until __me positively grants visibility ("default no access"). */
  docEl.classList.add("__goss-nocomments");
  var caps={canComment:false,canSeeComments:false,canDiscuss:false,canReplace:false,canSettle:false,role:""};
  function applyCaps(){docEl.classList.toggle("__goss-nocomments",!caps.canSeeComments);}
  function loadCaps(){
    var b=siteBase();if(!b)return;
    fetch(b+"__me",{credentials:"same-origin"}).then(function(r){return r.json();})
      .then(function(d){caps.canComment=!!d.canComment;caps.canSeeComments=!!d.canSeeComments;
        caps.canDiscuss=!!d.canDiscuss;caps.canReplace=!!d.canReplace;caps.canSettle=!!d.canSettle;caps.role=d.role||"";
        applyCaps();decoratePendingEdits();})
      .catch(function(){});
  }
  /* Project id (from the "/project/<id>/" base) for the same-origin /app/* calls below. A
     signed-in member's gossamer_session cookie (Path=/) rides along to /app/* just as the
     gossamer_site cookie does to /project/*, so the browser can drive Discuss / Replace /
     settle through the SAME endpoints the app uses — no native bridge. The server re-checks
     the caller's role on every one and 403s; these affordances are advisory. */
  function projectId(){var b=siteBase();if(!b)return null;var seg=b.split("/");return seg.length>2?decodeURIComponent(seg[2]):null;}
  function appPost(path,payload){
    var pid=projectId();if(!pid)return Promise.reject(new Error("no project"));
    return fetch("/app/"+path+"?projectId="+encodeURIComponent(pid),
      {method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
  }
  function shortQuote(q){var f=(q||"").replace(/\s+/g," ").trim();return f.length>100?(f.slice(0,100)+"…"):f;}
  /* Tell the web-client parent (this built site runs in its Browse iframe) to render — or roll
     back — an optimistic chat bubble for a just-posted Browse turn, keyed by clientMessageId, so
     the send never looks hung while a busy agent delays the SSE echo. app.js reconciles it against
     the canonical messageAdded by that same cmid. Same-origin + guarded; a no-op when there is no
     distinct parent (native WebView / a standalone tab). Mirrors app.js sendMessage. */
  function notifyChat(kind,cmid,content){
    try{if(window.parent&&window.parent!==window){window.parent.postMessage({source:"gossamer-browse",kind:kind,cmid:cmid,content:content},location.origin);}}catch(_){}
  }

  /* ---- Selection menu (browser only) ----
     The native app returns above and drives these same actions from the edit-menu item
     iOS/macOS already pops up on a selection; a plain browser has no such menu, so we
     surface the actions directly as a small popover under the finished selection. There
     is deliberately no intermediate button — that affordance only ever made sense as a
     native menu item, not here. */
  var menu=null,cur=null;
  function removeEl(e){if(e&&e.parentNode)e.parentNode.removeChild(e);}
  function clearUI(){removeEl(menu);menu=null;cur=null;}
  function climbEl(node){while(node&&node.nodeType!==1)node=node.parentNode;return node;}
  function srcBlock(node){var el=climbEl(node);while(el&&!(el.getAttribute&&el.getAttribute("data-src-file")))el=el.parentElement;return el;}
  function sectionEl(node){var el=climbEl(node);while(el&&el.tagName!=="SECTION")el=el.parentElement;return el;}
  function sectionId(node){var el=sectionEl(node);return el?(el.getAttribute("id")||""):"";}

  function currentSelection(){
    var sel=window.getSelection();
    if(!sel||sel.isCollapsed||sel.rangeCount===0)return null;
    var text=sel.toString();if(!text||!text.trim())return null;
    var range=sel.getRangeAt(0);
    /* Text in an editor's own dialog or message ([data-goss-ui]: the Contents editor's) is not the page's. */
    var anc=climbEl(range.commonAncestorContainer);if(anc&&anc.closest&&anc.closest("[data-goss-ui]"))return null;
    var block=srcBlock(range.startContainer);
    /* The deep-link descriptor, from the selection's *own* section (or the whole document if it
       isn't inside one): GDeepLink (shared with the chapter editor) describes it. */
    var sec=sectionEl(range.startContainer);
    var desc=GDeepLink.describe(range,sec||document.body,sec?(sec.getAttribute("id")||""):"");
    return {
      text:text,rect:range.getBoundingClientRect(),
      file:block?block.getAttribute("data-src-file"):"",
      l0:block?parseInt(block.getAttribute("data-src-l0"),10):NaN,
      l1:block?parseInt(block.getAttribute("data-src-l1"),10):NaN,
      section:sectionId(range.startContainer),desc:desc
    };
  }
  function showMenu(s){
    clearUI();cur=s;
    menu=document.createElement("div");menu.className="__goss-menu";
    /* Prevent the menu's own mousedown so clicking an item neither collapses the page
       selection nor steals focus — and so the document mouseup handler below reads the
       event as menu-originating and leaves the popover standing (this is what makes it
       stick instead of flashing shut the instant it is used). */
    menu.addEventListener("mousedown",function(ev){ev.preventDefault();});
    var link=document.createElement("button");link.textContent="Copy link to selection";link.onclick=copyLink;menu.appendChild(link);
    var hasSrc=cur.file&&!isNaN(cur.l0)&&!isNaN(cur.l1);
    if(caps.canComment&&hasSrc){var c=document.createElement("button");c.textContent="Comment…";c.onclick=doComment;menu.appendChild(c);}
    if(caps.canDiscuss){var dq=document.createElement("button");dq.textContent="Discuss in chat…";dq.onclick=doDiscuss;menu.appendChild(dq);}
    if(caps.canReplace&&hasSrc){var rp=document.createElement("button");rp.textContent="Replace…";rp.onclick=doReplace;menu.appendChild(rp);}
    document.body.appendChild(menu);
    menu.style.top=(window.scrollY+s.rect.bottom+6)+"px";
    menu.style.left=(window.scrollX+s.rect.left)+"px";
  }
  function onSelect(){
    var s=currentSelection();
    if(!s){clearUI();return;}
    showMenu(s);
  }

  function deepLink(){
    var base=location.origin+location.pathname;
    /* Self-describing fragment resolved by gotoSel() on the receiver (see #6). Kept in the
       fragment so the quoted text is never sent to the server. */
    if(cur&&cur.desc)return base+GDeepLink.encode(cur.desc);
    /* Selection wasn't inside resolvable text — fall back to the section anchor. */
    return base+(cur&&cur.section?("#"+cur.section):"");
  }
  function flashNote(text,isError){
    if(!menu){if(isError)window.alert(text);return;}menu.innerHTML="";
    var n=document.createElement("div");n.className="__goss-note"+(isError?" __goss-err":"");n.textContent=text;menu.appendChild(n);
    setTimeout(clearUI,isError?8000:1200);
  }
  /* The server's refusals are a notice envelope; GossamerErrors (shared) reads them as every client does. */
  var noticeOf=GossamerErrors.notice,noticeMessage=GossamerErrors.message;
  function copyLink(){
    var url=deepLink();
    function done(){flashNote("Link copied");}
    if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(url).then(done,function(){legacyCopy(url);done();});}
    else{legacyCopy(url);done();}
  }
  function legacyCopy(url){try{var ta=document.createElement("textarea");ta.value=url;ta.style.position="fixed";ta.style.opacity="0";document.body.appendChild(ta);ta.select();document.execCommand("copy");document.body.removeChild(ta);}catch(_){}}

  function swapSection(id,html){if(!id||!html)return false;var el=document.getElementById(id);if(!el)return false;var t=document.createElement("template");t.innerHTML=html.trim();var fresh=t.content.firstElementChild;if(!fresh)return false;el.parentNode.replaceChild(fresh,el);return true;}
  function doComment(){
    var note=window.prompt("Add a comment on the selected text:");
    if(note===null)return;note=note.trim();if(!note){return;}
    var b=siteBase();if(!b){flashNote("Cannot comment here");return;}
    flashNote("Saving…");
    fetch(b+"comment",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({file:cur.file,l0:cur.l0,l1:cur.l1,quote:cur.text,note:note})})
      .then(function(r){return r.json().then(function(d){return {ok:r.ok,d:d};});})
      .then(function(res){
        if(!res.ok){flashNote(noticeMessage(res.d)||"Could not comment",true);return;}
        if(!swapSection(res.d.sectionId,res.d.sectionHtml)){window.__gossLiveSkip=(window.__gossLiveSkip||0);location.reload();}
        else clearUI();
      }).catch(function(){flashNote("Could not comment");});
  }

  /* Discuss: bring the selection into Chat as a normal turn (owner/contributor). The visible
     bubble stays short + app-signed; the exact quote + anchor ride as model-only hidden
     context, mirroring the app's Browse "Discuss" action. Reuses /app/agent postMessage. */
  function doDiscuss(){
    var note=window.prompt("Discuss the selected text in chat — add a note (optional):");
    if(note===null)return;note=(note||"").trim();
    var q=cur?cur.text:"";if(!q){clearUI();return;}
    var visible="〔Gossamer — from the Browse page〕 "+shortQuote(q)+(note?(" — "+note):"");
    var hidden="The user selected this passage while reading in the browser and asked to discuss it"
      +(cur&&cur.file?(" (file "+cur.file+", lines "+cur.l0+"–"+cur.l1+")"):"")
      +":\n\n"+q+(note?("\n\nTheir note: "+note):"")+"\n\nRespond in the chat; do not edit anything.";
    /* Echo the bubble into the chat pane at once (see notifyChat) so a busy agent can't make
       the send look hung; the SSE echo dedupes it by clientMessageId. Roll it back on failure. */
    var cmid=GWire.clientMessageId("web");
    notifyChat("optimistic",cmid,visible);
    flashNote("Sent to chat");
    appPost("agent",GWire.postMessageBody({content:visible,hiddenContext:hidden,clientMessageId:cmid}))
      .then(function(r){if(!r.ok)throw new Error();clearUI();})
      .catch(function(){notifyChat("optimistic-fail",cmid,"");flashNote("Couldn’t reach chat");});
  }

  /* Replace: substitute the selection's text. Owner writes directly (/app/replace, in-place
     swap); a contributor's Replace is routed to the agent as an exact find/replace proposal
     the owner then settles. Split matches the native app + the access matrix. */
  /* Owner-direct replace. A replacement the build would flag (an unknown directive, an unresolvable
     link) is refused with what is wrong; ask again with the text they typed still in the box,
     so it can be corrected rather than retyped. */
  function sendReplace(repl,t){
    appPost("replace",{file:t.file,l0:t.l0,l1:t.l1,quote:t.text,replacement:repl})
      .then(function(r){return r.json().then(function(d){return {ok:r.ok,d:d};});})
      .then(function(res){
        if(!res.ok){
          var n=noticeOf(res.d),msg=noticeMessage(res.d)||"Couldn’t replace";
          if(n&&n.code==="build_issues"){
            var again=window.prompt(msg+"\n\nReplace the selected text with:",repl);
            if(again===null){clearUI();return;}
            again=(again||"").trim();if(!again){clearUI();return;}
            flashNote("Saving…");sendReplace(again,t);return;
          }
          flashNote(msg,true);return;
        }
        if(!swapSection(res.d.sectionId,res.d.sectionHtml))location.reload();else clearUI();
      }).catch(function(){flashNote("Couldn’t replace",true);});
  }
  function doReplace(){
    if(!cur||!cur.file||isNaN(cur.l0)||isNaN(cur.l1)){flashNote("Select body text first");return;}
    var repl=window.prompt("Replace the selected text with:");
    if(repl===null)return;repl=(repl||"").trim();if(!repl){return;}
    flashNote("Saving…");
    if(caps.role==="owner"||caps.role==="admin"){
      sendReplace(repl,{file:cur.file,l0:cur.l0,l1:cur.l1,text:cur.text});
    }else{
      var hidden="The user selected text in the browser and asked to replace it. In the file "
        +cur.file+", find EXACTLY this text and replace it, changing nothing else:\n\nFIND:\n"+cur.text
        +"\n\nREPLACE WITH:\n"+repl+"\n\nMake it a single edit proposal.";
      appPost("agent",GWire.postMessageBody({content:"〔Gossamer — Browse edit request〕 "+shortQuote(cur.text),hiddenContext:hidden}))
        .then(function(r){if(!r.ok)throw new Error();flashNote("Sent as a proposal");setTimeout(clearUI,1100);})
        .catch(function(){flashNote("Couldn’t send");});
    }
  }

  /* Pending edit-proposals: the builder renders <div class="pending-edit" data-proposal-id> (a <span>, inline, for
     one within a paragraph's line).
     For an owner, inject Accept / Reject that settle via /app/agent decide; the rebuild's
     live-reload then refreshes the page. Idempotent (skips already-decorated blocks) so it is
     safe to call again after a section swap. */
  function decoratePendingEdits(){
    if(!caps.canSettle)return;
    var divs=document.querySelectorAll(".pending-edit[data-proposal-id]");
    for(var i=0;i<divs.length;i++){(function(div){
      if(div.__gossSettle)return;
      var pid=div.getAttribute("data-proposal-id");if(!pid)return;
      var bar=document.createElement("div");bar.className="__goss-settle";div.__gossSettle=bar;
      var acc=document.createElement("button");acc.className="__goss-settle-btn";acc.textContent="Accept";
      var rej=document.createElement("button");rej.className="__goss-settle-btn rej";rej.textContent="Reject";
      acc.onclick=function(){settleProposal(pid,true,bar);};
      rej.onclick=function(){settleProposal(pid,false,bar);};
      bar.appendChild(acc);bar.appendChild(rej);
      /* A proposal within a paragraph's line is drawn inline: its buttons go under the paragraph, not into the line. */
      var para=div.classList.contains("pending-edit-inline")&&div.closest("p,li,.premise,.ov-argument");
      if(para)para.insertAdjacentElement("afterend",bar);else div.appendChild(bar);
    })(divs[i]);}
  }
  function settleProposal(pid,accept,bar){
    if(bar)bar.textContent=accept?"Accepting…":"Rejecting…";
    appPost("agent",GWire.decideBody([pid],accept))
      .then(function(r){if(!r.ok)throw new Error();/* live.js reloads on the rebuild */})
      .catch(function(){if(bar)bar.textContent="Couldn’t settle — reload and retry.";});
  }

  /* ---- Deep-link target: locate + highlight the linked passage (#gsel=…) ----
     Cross-browser replacement for `:~:text=`, which is document-scoped (so it lands on the
     FIRST match, not the linked one) and unsupported in Firefox. We resolve the exact
     occurrence within its recorded section and flash an overlay highlight — our own JS,
     no native text-fragments, no content DOM mutation. */
  function highlightRange(range){
    var rects=range.getClientRects();if(!rects.length)return;
    var host=document.createElement("div");host.className="__goss-hl-host";
    for(var i=0;i<rects.length;i++){var rc=rects[i];var d=document.createElement("div");d.className="__goss-hl";
      d.style.top=(window.scrollY+rc.top)+"px";d.style.left=(window.scrollX+rc.left)+"px";
      d.style.width=rc.width+"px";d.style.height=rc.height+"px";host.appendChild(d);}
    document.body.appendChild(host);
    setTimeout(function(){host.style.opacity="0";},2600);
    setTimeout(function(){removeEl(host);},3800);
  }
  function gotoSel(){
    var desc=GDeepLink.decode(location.hash);if(!desc)return;
    var scope=(desc.s&&document.getElementById(desc.s))||document.body;
    /* GDeepLink (shared with the chapter editor) finds the recorded occurrence; the section, then the top, if it is gone. */
    var range;try{range=GDeepLink.locate(desc,scope);}catch(_){range=null;}
    if(!range){var el=desc.s&&document.getElementById(desc.s);if(el)el.scrollIntoView();return;}
    var rect=range.getBoundingClientRect();
    window.scrollTo(0,Math.max(0,window.scrollY+rect.top-Math.max(48,window.innerHeight*0.22)));
    highlightRange(range);
  }

  /* Show the menu when a selection gesture finishes. A mouseup/touchend that lands
     inside the menu is the reader clicking an action — ignore it, or onSelect would tear
     the popover down the instant it is used (the old flash-and-vanish bug). */
  function fromMenu(e){return !!(menu&&e&&e.target&&menu.contains(e.target));}
  document.addEventListener("mouseup",function(e){if(fromMenu(e))return;setTimeout(onSelect,10);});
  document.addEventListener("touchend",function(e){if(fromMenu(e))return;setTimeout(onSelect,10);});
  /* Dismiss on any mousedown outside the menu — starting a fresh selection, or a plain
     click to clear one. Interactions inside the menu are left alone. */
  document.addEventListener("mousedown",function(e){
    if(menu&&menu.contains(e.target))return;
    clearUI();
  });
  ensureStyle();
  if(document.readyState!=="loading")loadCaps();
  else document.addEventListener("DOMContentLoaded",loadCaps);
  /* Resolve a #gsel= deep link once layout has settled (fonts/images can still shift the
     target after DOMContentLoaded), and again if the hash changes in-tab. */
  function runGoto(){setTimeout(gotoSel,60);}
  if(document.readyState==="complete")runGoto();
  else window.addEventListener("load",runGoto);
  window.addEventListener("hashchange",function(){setTimeout(gotoSel,10);});
})();