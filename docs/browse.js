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

  /* Character model of an element's rendered text: the concatenated raw text-node values,
     plus each node's start offset in that string. Sender (copy-link) and receiver (goto)
     both use this exact model, so a character offset means the same thing on both ends —
     Range.toString() normalizes whitespace differently and would not round-trip. */
  function textModel(root){
    var w=document.createTreeWalker(root,NodeFilter.SHOW_TEXT,null,false),t="",map=[],n;
    while(n=w.nextNode()){map.push({node:n,start:t.length});t+=n.nodeValue;}
    return {text:t,map:map};
  }
  /* char offset of a DOM (textNode, offset) point within the model text */
  function pointOffset(map,container,offset){
    for(var i=0;i<map.length;i++){if(map[i].node===container)return map[i].start+offset;}
    return 0; /* container was an element (rare for a text selection) */
  }
  /* inverse: model char offset → a (textNode, offset) point */
  function offsetPoint(map,off){
    for(var i=0;i<map.length;i++){var e=map[i],end=e.start+e.node.nodeValue.length;if(off<=end)return {node:e.node,offset:off-e.start};}
    var last=map[map.length-1];return last?{node:last.node,offset:last.node.nodeValue.length}:null;
  }
  function countBefore(text,q,before){var c=0,i=0;if(!q)return 0;while(true){var f=text.indexOf(q,i);if(f<0||f>=before)break;c++;i=f+q.length;}return c;}

  function currentSelection(){
    var sel=window.getSelection();
    if(!sel||sel.isCollapsed||sel.rangeCount===0)return null;
    var text=sel.toString();if(!text||!text.trim())return null;
    var range=sel.getRangeAt(0);
    var block=srcBlock(range.startContainer);
    /* Build the deep-link descriptor from the selection's *own* section (or the whole
       document if it isn't inside one): the quote, its occurrence index in that scope,
       its length, and a little surrounding context for resilience if the text shifts. */
    var sec=sectionEl(range.startContainer),scope=sec||document.body,model=textModel(scope);
    var s0=pointOffset(model.map,range.startContainer,range.startOffset);
    var s1=pointOffset(model.map,range.endContainer,range.endOffset);
    if(s1<s0){var tmp=s0;s0=s1;s1=tmp;}
    var full=model.text.slice(s0,s1),CAP=80,CTX=30;
    var q=full.length<=CAP?full:full.slice(0,CAP);
    var desc=full?{
      s:sec?(sec.getAttribute("id")||""):"",
      q:q,n:countBefore(model.text,q,s0),l:full.length,
      p:model.text.slice(Math.max(0,s0-CTX),s0),
      x:model.text.slice(s1,s1+CTX)
    }:null;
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
    if(cur&&cur.desc)return base+"#gsel="+encodeURIComponent(JSON.stringify(cur.desc));
    /* Selection wasn't inside resolvable text — fall back to the section anchor. */
    return base+(cur&&cur.section?("#"+cur.section):"");
  }
  function flashNote(text,isError){
    if(!menu){if(isError)window.alert(text);return;}menu.innerHTML="";
    var n=document.createElement("div");n.className="__goss-note"+(isError?" __goss-err":"");n.textContent=text;menu.appendChild(n);
    setTimeout(clearUI,isError?8000:1200);
  }
  /* The server's refusals are a notice envelope, {notices:[{code,message}]}, not a bare {message}. */
  function noticeOf(d){return d&&d.notices&&d.notices[0]?d.notices[0]:null;}
  function noticeMessage(d){var n=noticeOf(d);return (n&&n.message)||(d&&d.message)||"";}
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
    var cmid="web-"+Date.now()+"-"+Math.floor(Math.random()*1e6);
    notifyChat("optimistic",cmid,visible);
    flashNote("Sent to chat");
    appPost("agent",{action:"postMessage",content:visible,hiddenContext:hidden,clientMessageId:cmid})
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
      appPost("agent",{action:"postMessage",content:"〔Gossamer — Browse edit request〕 "+shortQuote(cur.text),hiddenContext:hidden})
        .then(function(r){if(!r.ok)throw new Error();flashNote("Sent as a proposal");setTimeout(clearUI,1100);})
        .catch(function(){flashNote("Couldn’t send");});
    }
  }

  /* Pending edit-proposals: the builder renders <div class="pending-edit" data-proposal-id>.
     For an owner, inject Accept / Reject that settle via /app/agent decide; the rebuild's
     live-reload then refreshes the page. Idempotent (skips already-decorated blocks) so it is
     safe to call again after a section swap. */
  function decoratePendingEdits(){
    if(!caps.canSettle)return;
    var divs=document.querySelectorAll(".pending-edit[data-proposal-id]");
    for(var i=0;i<divs.length;i++){(function(div){
      if(div.querySelector(".__goss-settle"))return;
      var pid=div.getAttribute("data-proposal-id");if(!pid)return;
      var bar=document.createElement("div");bar.className="__goss-settle";
      var acc=document.createElement("button");acc.className="__goss-settle-btn";acc.textContent="Accept";
      var rej=document.createElement("button");rej.className="__goss-settle-btn rej";rej.textContent="Reject";
      acc.onclick=function(){settleProposal(pid,true,bar);};
      rej.onclick=function(){settleProposal(pid,false,bar);};
      bar.appendChild(acc);bar.appendChild(rej);div.appendChild(bar);
    })(divs[i]);}
  }
  function settleProposal(pid,accept,bar){
    if(bar)bar.textContent=accept?"Accepting…":"Rejecting…";
    appPost("agent",{action:"decide",proposalId:pid,accept:!!accept})
      .then(function(r){if(!r.ok)throw new Error();/* live.js reloads on the rebuild */})
      .catch(function(){if(bar)bar.textContent="Couldn’t settle — reload and retry.";});
  }

  /* ---- Deep-link target: locate + highlight the linked passage (#gsel=…) ----
     Cross-browser replacement for `:~:text=`, which is document-scoped (so it lands on the
     FIRST match, not the linked one) and unsupported in Firefox. We resolve the exact
     occurrence within its recorded section and flash an overlay highlight — our own JS,
     no native text-fragments, no content DOM mutation. */
  function decodeSel(){
    var m=/^#gsel=(.*)$/.exec(location.hash||"");if(!m)return null;
    try{return JSON.parse(decodeURIComponent(m[1]));}catch(_){return null;}
  }
  function findStart(text,desc){
    var q=desc.q||"";if(!q)return -1;
    var pos=[],i=0;while(true){var f=text.indexOf(q,i);if(f<0)break;pos.push(f);i=f+q.length;}
    if(!pos.length)return -1;
    function ctxOk(p){return !desc.p||text.slice(Math.max(0,p-desc.p.length),p)===desc.p;}
    var nOk=typeof desc.n==="number"&&desc.n>=0&&desc.n<pos.length;
    /* The recorded occurrence, but only if its preceding context still fits — that guards
       against the text having shifted (edited since the link was made). */
    if(nOk&&ctxOk(pos[desc.n]))return pos[desc.n];
    /* Otherwise the first occurrence whose context still fits, then the recorded index if
       it is at least in range, then the first match. */
    if(desc.p){for(var k=0;k<pos.length;k++){if(ctxOk(pos[k]))return pos[k];}}
    return nOk?pos[desc.n]:pos[0];
  }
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
    var desc=decodeSel();if(!desc)return;
    var scope=(desc.s&&document.getElementById(desc.s))||document.body;
    var model=textModel(scope);
    var start=findStart(model.text,desc);
    if(start<0){var el=desc.s&&document.getElementById(desc.s);if(el)el.scrollIntoView();return;}
    var len=(typeof desc.l==="number"&&desc.l>0)?desc.l:(desc.q||"").length;
    var a=offsetPoint(model.map,start),b=offsetPoint(model.map,start+len);
    if(!a||!b)return;
    var range=document.createRange();try{range.setStart(a.node,a.offset);range.setEnd(b.node,b.offset);}catch(_){return;}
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