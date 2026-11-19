(function(){
  if(window.__gossLive)return;window.__gossLive=1;
  var base=null,es=null;
  var SHARED={"site.css":1,"nav.js":1,"pods.js":1,"live.js":1,"browse.js":1,
              "search-index.json":1,"logo.svg":1};
  /* Absolute path prefix up to and including the project-id segment, e.g.
     "/project/<id>/". The project rides the URL path now, so every page is
     served one level under it; strip that prefix to recover the bare page name
     (e.g. "chapter-1.html") the build-change list uses, and to build the
     project-scoped "__live" stream URL.
     The legacy `/site/<page>` scheme retired with the client floor raise to 26 —
     `/project/<id>/` is the only serving prefix. */
  function siteBase(){
    var p;try{p=decodeURIComponent(location.pathname);}catch(_){p=location.pathname;}
    var i=p.indexOf("/project/");
    if(i>=0){
      var head=p.slice(0,i+9);       /* ".../project/" */
      var rest=p.slice(i+9);         /* "<id>/chapter-1.html" */
      var s=rest.indexOf("/");
      if(s<0)return head;            /* no id segment (shouldn't happen) */
      return head+rest.slice(0,s+1); /* ".../project/<id>/" */
    }
    return null;
  }
  function myPage(){
    var b=siteBase();
    var p;try{p=decodeURIComponent(location.pathname);}catch(_){p=location.pathname;}
    var rest=(b!==null&&p.indexOf(b)===0)?p.slice(b.length):p.replace(/^\/+/,"");
    if(rest===""||rest.charAt(rest.length-1)==="/")rest+="index.html";
    return rest;
  }
  function relevant(list){
    if(!list||!list.length)return false;
    var me=myPage();
    for(var k=0;k<list.length;k++){
      if(list[k]===me||SHARED[list[k]])return true;
    }
    return false;
  }
  function handle(ev){
    var d;try{d=JSON.parse(ev.data);}catch(_){return;}
    var g=d.gen;if(typeof g!=="number")return;
    if(base===null){base=g;return;}
    if(g===base)return;
    if(d.full===true){location.reload();return;}
    if(Object.prototype.toString.call(d.changed)==="[object Array]"){
      if(relevant(d.changed)){
        /* Instant-comment fast path already swapped this build's output into the DOM
           in place (byte-identical to what this rebuild produced), so its reload is
           redundant — skip it once instead of flashing. See
           docs/current/browse/browse-comments-and-settle.md */
        if(window.__gossLiveSkip>0){window.__gossLiveSkip--;base=g;return;}
        location.reload();
      }else base=g;
      return;
    }
    location.reload(); /* snapshot after a missed build */
  }
  function open(){
    if(es&&es.readyState!==2)return;
    var b=siteBase();var u=(b!==null?b:"/project/")+"__live";
    try{es=new EventSource(u);}catch(_){return;}
    es.onmessage=handle;
  }
  open();
  window.addEventListener("pageshow",function(e){if(e.persisted)open();});
  document.addEventListener("visibilitychange",function(){
    if(document.visibilityState==="visible")open();
  });
})();