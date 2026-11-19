// Standalone interactive graph/mind-map engine.
//
// Data-driven port of the runtime engine baked into Swift's MapBuilder
// (src/GossamerBuilder/.../SiteBuild/MapBuilder.swift). The SVG is BUILT from a
// graph descriptor at load time rather than read from pre-rendered markup, so
// the same file serves both the chapter map and a free-form mind map.
//
// Data resolution order (first hit wins):
//   1. ?data=<url>      explicit descriptor URL (?data=graph.json)
//   2. fetch graph.json sibling file (served per-project by the builder)
//   3. window.__GRAPH__ inline fallback (lets file:// dev work with no fetch)
//
// Descriptor shape:
//   { title, nodes:[{id,number,name,filename,color,status}], edges:[{from,to}] }
(function () {
  "use strict";

  var SVG_NS = "http://www.w3.org/2000/svg";
  // Layout works in SCREEN PIXELS at zoom 1.0 (viewBox == host px, preserveAspect
  // none). BASE_W/CONTENT_H = window px; SC_* = screen-pixel center (pan math);
  // simC* = the content point currently at screen center (sim target); `fence` =
  // the visible content rectangle the relax is allowed to use (so it expands when
  // zoomed out and tightens when zoomed in). All recomputed from pan/zoom.
  var BASE_W = 0, CONTENT_H = 0, SC_X = 0, SC_Y = 0, simCX = 0, simCY = 0;
  var fence = { x0: 0, x1: 0, y0: 0, y1: 0 };
  var PAD = 24;                    // keep node positions this far inside the visible edge (px)
  var MIN_ZOOM = 0.1, MAX_ZOOM = 4, SQRT2 = Math.SQRT2;
  var EDGE_COLORS = ["#cc0000", "#e57300", "#888888", "#00cc00", "#0000cc", "#6600cc"];
  var HH = 14, MIN_HW = 30;        // uniform half-height; per-node half-width computed from the label
  var DRAG_TOL = 4;
  var DAMP = 0.8;                  // velocity damping: higher = smoother glide, slower settle
  var CENTER_EASE = 0.18;         // per-frame fraction the centered node glides toward center

  // ---- data load ----------------------------------------------------------
  function dataURL() {
    var m = /[?&]data=([^&]+)/.exec(window.location.search);
    return m ? decodeURIComponent(m[1]) : "graph.json";
  }
  function loadGraph() {
    return fetch(dataURL())
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
      .catch(function () {
        if (window.__GRAPH__) return window.__GRAPH__; // file:// / offline fallback
        throw new Error("no graph data (fetch failed and no window.__GRAPH__)");
      });
  }

  // ---- model --------------------------------------------------------------
  var nodes = {}, order = [], edges = [], svgEl, viewportEl;
  var activeCount = 0;             // non-hidden node count (filter-aware)

  function el(name, attrs) {
    var e = document.createElementNS(SVG_NS, name);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }
  // Full combined label, e.g. "2.1. Introduction" — chapter number (id, or
  // legacy `number`) + name. Truncated to 30 chars for display; hover shows full.
  function nodeLabelFull(nd) {
    var num = nd.number != null ? String(nd.number) : (nd.id != null ? String(nd.id) : "");
    var nm = nd.name != null ? String(nd.name) : "";
    return (num && nm) ? num + ". " + nm : (nm || num || String(nd.id));
  }
  function truncate30(s) { return s.length > 30 ? s.slice(0, 27) + "..." : s; }
  function halfWidthFor(label) { return Math.max(MIN_HW, (label.length * 5.4 + 14.4) / 2); }

  function build(graph) {
    if (graph.title) document.title = graph.title;
    // Colored, numbered page title ("11.4 Map") — the map's analogue of every other
    // back-matter page's hue-coloured header, painted from the builder's graph.json.
    var titleEl = document.getElementById("map-title");
    if (titleEl && graph.pageTitle) {
      titleEl.textContent = graph.pageTitle;
      if (graph.pageHue) titleEl.style.background = graph.pageHue;
    }
    var host = document.getElementById("map");
    host.innerHTML = "";

    svgEl = el("svg", {
      xmlns: SVG_NS,
      preserveAspectRatio: "none", // 1 user unit == 1 CSS pixel (no fit-scaling)
      class: "map-graph-svg"
    });
    viewportEl = el("g", { class: "map-viewport" });
    svgEl.appendChild(viewportEl);
    host.appendChild(svgEl);
    measure();                     // SC_*/fence ready before placing nodes

    // Every node starts at the center with a little jitter — the simulation
    // derives all positions, none come from the descriptor.
    var i = 0;
    (graph.nodes || []).forEach(function (nd) {
      var id = String(nd.id);
      var full = nodeLabelFull(nd), label = truncate30(full);
      var hw = halfWidthFor(label), fullHw = halfWidthFor(full);
      var jitter = 40;
      var g = el("g", { class: "map-graph-node-transform", transform: "translate(" + SC_X + "," + SC_Y + ")" });
      var rectEl = el("rect", {
        x: -hw, y: -HH, width: hw * 2, height: HH * 2, rx: HH, ry: HH,
        class: "map-graph-node", style: "fill:" + (nd.color || "#fff")
      });
      g.appendChild(rectEl);
      var txt = el("text", { class: "map-graph-label", "text-anchor": "middle", "dominant-baseline": "central" });
      txt.textContent = label;
      g.appendChild(txt);

      var wrap = el("g", { class: "map-graph-node-wrap", "data-id": id });
      wrap.appendChild(g);
      viewportEl.appendChild(wrap);

      nodes[id] = {
        wrap: wrap, g: g, rect: rectEl, text: txt, href: nd.filename ? nd.filename + ".html" : null,
        label: label, fullLabel: full, hw: hw, fullHw: fullHw, vw: hw, // vw = current visual half-width
        x: SC_X + (((i * 73) % jitter) - jitter / 2),
        y: SC_Y + (((i * 31) % jitter) - jitter / 2),
        vx: 0, vy: 0, fixed: false, hidden: false
      };
      order.push(id);
      i++;
    });
    activeCount = order.length;

    (graph.edges || []).forEach(function (ed, idx) {
      var f = String(ed.from), t = String(ed.to);
      if (!nodes[f] || !nodes[t] || f === t) return;
      var stroke = EDGE_COLORS[idx % EDGE_COLORS.length];
      var grp = el("g", { class: "map-graph-edge-wrap", "data-from": f, "data-to": t });
      var lineEl = el("line", { class: "map-graph-edge", style: "stroke:" + stroke });
      var b0 = el("circle", { class: "map-graph-bullet map-graph-bullet-from", r: 5, stroke: stroke });           // from-end: hollow, thick border
      var b1 = el("circle", { class: "map-graph-bullet map-graph-bullet-to", r: 5, stroke: stroke, style: "fill:" + stroke }); // to-end: solid
      grp.appendChild(lineEl); grp.appendChild(b0); grp.appendChild(b1);
      viewportEl.insertBefore(grp, viewportEl.firstChild); // edges render under nodes
      edges.push({ grp: grp, line: lineEl, b0: b0, b1: b1, f: f, t: t });
    });
  }

  // ---- window / view geometry --------------------------------------------
  function measure() {
    var host = document.getElementById("map");
    BASE_W = Math.max(host.clientWidth, 1);
    CONTENT_H = Math.max(host.clientHeight, 1);
    SC_X = BASE_W / 2; SC_Y = CONTENT_H / 2;
    if (svgEl) svgEl.setAttribute("viewBox", "0 0 " + BASE_W + " " + CONTENT_H);
    recomputeView();
  }
  // The content rectangle currently visible (in content units), inset by PAD.
  // Width grows as 1/zoom, so the relax uses the whole available screen at the
  // current zoom. simC* is the content point at the middle of the viewport.
  function recomputeView() {
    simCX = (SC_X - panX) / zoom;
    simCY = (SC_Y - panY) / zoom;
    var padc = PAD / zoom;
    fence.x0 = (0 - panX) / zoom + padc;
    fence.x1 = (BASE_W - panX) / zoom - padc;
    fence.y0 = (0 - panY) / zoom + padc;
    fence.y1 = (CONTENT_H - panY) / zoom - padc;
  }
  // Fence a node inside the visible content rect; if narrower than the node, pin
  // to the visible center on that axis.
  function clampNode(n) {
    var loX = fence.x0 + n.hw, hiX = fence.x1 - n.hw;
    var loY = fence.y0 + HH, hiY = fence.y1 - HH;
    n.x = hiX < loX ? simCX : Math.max(loX, Math.min(hiX, n.x));
    n.y = hiY < loY ? simCY : Math.max(loY, Math.min(hiY, n.y));
  }

  // ---- rendering ----------------------------------------------------------
  function writeNode(id) {
    var n = nodes[id];
    n.g.setAttribute("transform", "translate(" + n.x + "," + n.y + ")");
  }
  function rectExitT(dx, dy, hw, hh) {
    var c = [];
    if (dx > 0) c.push(hw / dx); else if (dx < 0) c.push(-hw / dx);
    if (dy > 0) c.push(hh / dy); else if (dy < 0) c.push(-hh / dy);
    return c.length ? Math.min.apply(null, c) : 1;
  }
  function updateEdge(e) {
    var nf = nodes[e.f], nt = nodes[e.t];
    if (nf.hidden || nt.hidden) return;
    var dx = nt.x - nf.x, dy = nt.y - nf.y;
    var tF = Math.min(rectExitT(dx, dy, nf.vw, HH), 1);   // vw = visual half-width (widens on hover)
    var tT = Math.min(rectExitT(-dx, -dy, nt.vw, HH), 1);
    var x1 = nf.x + tF * dx, y1 = nf.y + tF * dy;
    var x2 = nt.x - tT * dx, y2 = nt.y - tT * dy;
    e.line.setAttribute("x1", x1); e.line.setAttribute("y1", y1);
    e.line.setAttribute("x2", x2); e.line.setAttribute("y2", y2);
    e.b0.setAttribute("cx", x1); e.b0.setAttribute("cy", y1);
    e.b1.setAttribute("cx", x2); e.b1.setAttribute("cy", y2);
  }
  function updateEdgesFor(id) { edges.forEach(function (e) { if (e.f === id || e.t === id) updateEdge(e); }); }
  function updateEdges() { edges.forEach(updateEdge); }
  function renderAll() { order.forEach(function (id) { if (!nodes[id].hidden) writeNode(id); }); updateEdges(); }

  // Z-order: draw furthest (by directed hop distance from the centered node)
  // first, nearest last, so the centered node and what it points to sit on top.
  function reorderByDistance(centerId) {
    var dist = {}, BIG = 1e9;
    order.forEach(function (id) { dist[id] = BIG; });
    if (centerId && nodes[centerId]) {
      var adj = {};
      order.forEach(function (id) { adj[id] = []; });
      edges.forEach(function (e) { adj[e.f].push(e.t); }); // directed from → to
      dist[centerId] = 0;
      var q = [centerId];
      while (q.length) {
        var u = q.shift();
        adj[u].forEach(function (v) { if (dist[v] === BIG) { dist[v] = dist[u] + 1; q.push(v); } });
      }
    }
    order.slice().sort(function (a, b) { return dist[b] - dist[a]; })
         .forEach(function (id) { viewportEl.appendChild(nodes[id].wrap); }); // last appended = top
  }

  // Hover: lay down the full stack bottom→top so the raised arrows sit ABOVE
  // every non-raised node (otherwise a node between two neighbors clips the
  // arrow), the raised nodes sit above the arrow lines, and the round arrowheads
  // (bullets) ride on top of everything so the endpoints read clearly:
  //   non-raised edges → non-raised nodes → raised lines → raised nodes
  //   → hovered → raised bullets.
  function raiseNeighborhood(id) {
    var rNode = {}, rEdge = {};
    rNode[id] = true;
    edges.forEach(function (e, i) {
      if (e.f === id || e.t === id) { rEdge[i] = true; rNode[e.f] = rNode[e.t] = true; }
    });
    edges.forEach(function (e, i) { if (!rEdge[i]) viewportEl.appendChild(e.grp); });
    order.forEach(function (nid) { if (!rNode[nid]) viewportEl.appendChild(nodes[nid].wrap); });
    edges.forEach(function (e, i) { if (rEdge[i]) viewportEl.appendChild(e.grp); });
    order.forEach(function (nid) { if (rNode[nid] && nid !== id) viewportEl.appendChild(nodes[nid].wrap); });
    viewportEl.appendChild(nodes[id].wrap);
    // arrowheads above the raised nodes (pulled out of their group to the very top)
    edges.forEach(function (e, i) { if (rEdge[i]) { viewportEl.appendChild(e.b0); viewportEl.appendChild(e.b1); } });
  }
  // Restore normal stacking: bullets back inside their edge group, nodes on top.
  function resetStacking() {
    edges.forEach(function (e) { e.grp.appendChild(e.b0); e.grp.appendChild(e.b1); });
    reorderByDistance(centeredId);
  }
  // Hover: if the label was truncated, show the full title and widen the box.
  function expandNode(id) {
    var n = nodes[id];
    if (n.fullLabel === n.label) return;
    n.text.textContent = n.fullLabel;
    n.rect.setAttribute("x", -n.fullHw); n.rect.setAttribute("width", n.fullHw * 2);
    n.vw = n.fullHw; updateEdgesFor(id);
  }
  function collapseNode(id) {
    var n = nodes[id];
    if (n.fullLabel === n.label) return;
    n.text.textContent = n.label;
    n.rect.setAttribute("x", -n.hw); n.rect.setAttribute("width", n.hw * 2);
    n.vw = n.hw; updateEdgesFor(id);
  }

  // ---- viewport (pan / zoom) ---------------------------------------------
  var zoom = 1, panX = 0, panY = 0;
  // Keep at least one (visible) node fully on screen.
  function clampPan() {
    var visible = false, bestCost = Infinity, bDX = 0, bDY = 0, any = false;
    for (var i = 0; i < order.length; i++) {
      var n = nodes[order[i]];
      if (n.hidden) continue;
      any = true;
      var halfX = n.hw * zoom, halfY = HH * zoom;
      var sx = panX + zoom * n.x, sy = panY + zoom * n.y;
      var dx = 2 * halfX > BASE_W ? BASE_W / 2 - sx
             : sx < halfX ? halfX - sx : (sx > BASE_W - halfX ? BASE_W - halfX - sx : 0);
      var dy = 2 * halfY > CONTENT_H ? CONTENT_H / 2 - sy
             : sy < halfY ? halfY - sy : (sy > CONTENT_H - halfY ? CONTENT_H - halfY - sy : 0);
      if (dx === 0 && dy === 0) { visible = true; break; }
      var cost = Math.abs(dx) + Math.abs(dy);
      if (cost < bestCost) { bestCost = cost; bDX = dx; bDY = dy; }
    }
    if (any && !visible) { panX += bDX; panY += bDY; }
  }
  function applyViewport() {
    clampPan();
    viewportEl.setAttribute("transform", "translate(" + panX + "," + panY + ") scale(" + zoom + ")");
    var lbl = document.getElementById("zoom-level");
    if (lbl) lbl.textContent = zoom.toFixed(2) + "×";
  }
  function centerOn(px, py) { panX = SC_X - zoom * px; panY = SC_Y - zoom * py; applyViewport(); }
  function setZoom(z) {
    z = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));
    var px = (SC_X - panX) / zoom, py = (SC_Y - panY) / zoom;
    zoom = z; centerOn(px, py);
  }
  function resetView() {
    zoom = 1;
    var minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9, any = false;
    order.forEach(function (id) {
      var n = nodes[id]; if (n.hidden) return; any = true;
      if (n.x < minX) minX = n.x; if (n.x > maxX) maxX = n.x;
      if (n.y < minY) minY = n.y; if (n.y > maxY) maxY = n.y;
    });
    if (!any) { panX = 0; panY = 0; applyViewport(); return; }
    centerOn((minX + maxX) / 2, (minY + maxY) / 2);
  }
  function clientToContent(cx, cy) {
    var pt = svgEl.createSVGPoint(); pt.x = cx; pt.y = cy;
    var m = viewportEl.getScreenCTM();
    return m ? pt.matrixTransform(m.inverse()) : { x: 0, y: 0 };
  }
  function userPerPixel() { var m = svgEl.getScreenCTM(); return (m && m.a) ? 1 / m.a : 1; }
  function clientToSvgUser(cx, cy) {
    var pt = svgEl.createSVGPoint(); pt.x = cx; pt.y = cy;
    var m = svgEl.getScreenCTM();
    return m ? pt.matrixTransform(m.inverse()) : { x: 0, y: 0 };
  }
  function zoomAt(clientX, clientY, z) {
    z = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));
    var c = clientToContent(clientX, clientY);
    var su = clientToSvgUser(clientX, clientY);
    zoom = z; panX = su.x - zoom * c.x; panY = su.y - zoom * c.y;
    applyViewport();
  }

  // ---- force simulation (Fruchterman-Reingold) ----------------------------
  var simRAF = null;
  function cancelSim() { if (simRAF) { cancelAnimationFrame(simRAF); simRAF = null; } }
  // Ideal edge length ≈ sqrt(available area / N), so the graph actually fills the
  // visible content rect. The rect grows as 1/zoom, so zooming out → larger k →
  // the connected component spreads to fill the new space (not just the loose
  // nodes). Low floor so the area term, not the floor, sets the spread.
  function springK() {
    var w = Math.max(fence.x1 - fence.x0, 1), h = Math.max(fence.y1 - fence.y0, 1);
    return Math.max(30, Math.sqrt((w * h) / Math.max(activeCount, 1)));
  }
  function iterate(k, temp) {
    var ids = order, m = ids.length, disp = {}, i, j;
    for (i = 0; i < m; i++) disp[ids[i]] = { x: 0, y: 0 };
    for (i = 0; i < m; i++) {
      var ni = nodes[ids[i]]; if (ni.hidden) continue;
      for (j = i + 1; j < m; j++) {
        var nj = nodes[ids[j]]; if (nj.hidden) continue;
        var dx = ni.x - nj.x, dy = ni.y - nj.y;
        var dist = Math.sqrt(dx * dx + dy * dy) || 0.01;
        var rep = k * k / dist, ux = dx / dist, uy = dy / dist;
        disp[ids[i]].x += ux * rep; disp[ids[i]].y += uy * rep;
        disp[ids[j]].x -= ux * rep; disp[ids[j]].y -= uy * rep;
      }
    }
    edges.forEach(function (e) {
      var nf = nodes[e.f], nt = nodes[e.t];
      if (nf.hidden || nt.hidden) return;
      var ex = nf.x - nt.x, ey = nf.y - nt.y;
      var ed = Math.sqrt(ex * ex + ey * ey) || 0.01;
      var att = ed * ed / k, vx = ex / ed, vy = ey / ed;
      disp[e.f].x -= vx * att; disp[e.f].y -= vy * att;
      disp[e.t].x += vx * att; disp[e.t].y += vy * att;
    });
    var moved = 0;
    for (i = 0; i < m; i++) {
      var id = ids[i], n = nodes[id];
      if (n.hidden) continue;
      if (n.fixed) {            // centered node glides to the visible center
        n.x += (simCX - n.x) * CENTER_EASE;
        n.y += (simCY - n.y) * CENTER_EASE;
        n.vx = 0; n.vy = 0;
        moved += Math.abs(simCX - n.x) + Math.abs(simCY - n.y);
        continue;
      }
      var d = disp[id], len = Math.sqrt(d.x * d.x + d.y * d.y) || 0.01;
      var lim = Math.min(len, temp);
      var sx = d.x / len * lim, sy = d.y / len * lim;
      n.vx = n.vx * DAMP + sx * (1 - DAMP);
      n.vy = n.vy * DAMP + sy * (1 - DAMP);
      n.x += n.vx; n.y += n.vy;
      var ix = n.x, iy = n.y;
      clampNode(n);
      if (n.x !== ix) n.vx = 0;
      if (n.y !== iy) n.vy = 0;
      moved += Math.abs(n.vx) + Math.abs(n.vy);
    }
    return moved / Math.max(activeCount, 1);
  }
  // Hard-ish anti-overlap: separate any overlapping pair along the axis of least
  // penetration. Per-node widths; hidden nodes ignored.
  function resolveOverlaps(passes) {
    var m = order.length, gap = 8;
    for (var p = 0; p < passes; p++) {
      for (var i = 0; i < m; i++) {
        var a = nodes[order[i]]; if (a.hidden) continue;
        for (var j = i + 1; j < m; j++) {
          var b = nodes[order[j]]; if (b.hidden) continue;
          var dx = b.x - a.x, dy = b.y - a.y;
          var minX = a.hw + b.hw + gap, minY = 2 * HH + gap;
          var ox = minX - Math.abs(dx), oy = minY - Math.abs(dy);
          if (ox <= 0 || oy <= 0) continue;
          var moveA = !a.fixed, moveB = !b.fixed;
          if (!moveA && !moveB) continue;
          if (ox < oy) {
            var sx = (dx < 0 ? -1 : 1) * ox;
            if (moveA && moveB) { a.x -= sx / 2; b.x += sx / 2; }
            else if (moveA) a.x -= sx; else b.x += sx;
          } else {
            var sy = (dy < 0 ? -1 : 1) * oy;
            if (moveA && moveB) { a.y -= sy / 2; b.y += sy / 2; }
            else if (moveA) a.y -= sy; else b.y += sy;
          }
        }
      }
      for (var q = 0; q < m; q++) { var n = nodes[order[q]]; if (!n.hidden && !n.fixed) clampNode(n); }
    }
  }
  function runSimulation() {
    cancelSim();
    if (!activeCount) { renderAll(); return; }
    order.forEach(function (id) { nodes[id].vx = 0; nodes[id].vy = 0; });
    // Initial energy scales with the available content width (1/zoom), so a
    // zoomed-out relax has room and reach to spread into the larger area.
    var cooling = 0.96, t = (BASE_W / zoom) * 0.06;
    (function frame() {
      recomputeView();                       // track current zoom/pan → available area
      var k = springK(), minTemp = k * 0.02;
      var mv = iterate(k, t); t = Math.max(minTemp, t * cooling);
      resolveOverlaps(2);
      renderAll();
      if (t > minTemp + 0.001 && mv > 0.2) simRAF = requestAnimationFrame(frame);
      else simRAF = null;
    })();
  }

  // ---- centering ----------------------------------------------------------
  var centeredId = null;
  function centerNode(id) {
    if (!nodes[id] || nodes[id].hidden) return;
    order.forEach(function (o) { nodes[o].fixed = false; });
    nodes[id].fixed = true;     // eases to the visible center; current zoom/pan kept
    centeredId = id;
    if (degreeLimit > 0) applyFilterFlags(filterText);  // degree set re-measured from the new center
    reorderByDistance(id);
    runSimulation();
  }
  function openNode(id) {
    var href = nodes[id] && nodes[id].href;
    if (!href) return;
    // In the app's WebView, route through the native nav bridge so the map is
    // pushed onto Browse history (Back returns here). A plain location.href is a
    // `.other` navigation that the app `.allow`s without recording history.
    try {
      var mh = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.gossamerBrowseNav;
      if (mh) { mh.postMessage({ href: href }); return; }
    } catch (e) {}
    window.location.href = href; // plain-browser fallback
  }

  // ---- click context menu -------------------------------------------------
  var menuEl = null, menuNodeId = null, menuCloseTimer = null;
  function closeMenu() {
    clearTimeout(menuCloseTimer);
    if (menuEl) { menuEl.remove(); menuEl = null; menuNodeId = null; document.removeEventListener("mousedown", onMenuOutside, true); }
  }
  function onMenuOutside(e) { if (menuEl && !menuEl.contains(e.target)) closeMenu(); }
  // Called from a node's mouseleave: close shortly unless the pointer enters the menu.
  function scheduleMenuClose(id) {
    if (menuEl && menuNodeId === id) { clearTimeout(menuCloseTimer); menuCloseTimer = setTimeout(closeMenu, 220); }
  }
  function showMenu(clientX, clientY, id) {
    closeMenu();
    menuNodeId = id;
    menuEl = document.createElement("div");
    menuEl.className = "map-menu";
    [["Open file", function () { openNode(id); }],
     ["Recenter", function () { pushUndo(); centerNode(id); }]
    ].forEach(function (item) {
      var b = document.createElement("button");
      b.type = "button"; b.textContent = item[0];
      b.addEventListener("click", function () { closeMenu(); item[1](); });
      menuEl.appendChild(b);
    });
    menuEl.addEventListener("mouseenter", function () { clearTimeout(menuCloseTimer); }); // moving into menu cancels close
    menuEl.addEventListener("mouseleave", closeMenu);
    menuEl.style.left = clientX + "px";
    menuEl.style.top = clientY + "px";
    document.body.appendChild(menuEl);
    // clamp into viewport if it would overflow the right/bottom edge
    var r = menuEl.getBoundingClientRect();
    if (r.right > window.innerWidth) menuEl.style.left = (clientX - r.width) + "px";
    if (r.bottom > window.innerHeight) menuEl.style.top = (clientY - r.height) + "px";
    setTimeout(function () { document.addEventListener("mousedown", onMenuOutside, true); }, 0);
  }

  // ---- degrees-of-separation filter ---------------------------------------
  // 0 = show every node (incl. disconnected); D≥1 = the center node plus every
  // node within D undirected hops of it. Degree is a purely topological measure
  // (all edges, ignoring the text filter and current visibility).
  var degreeLimit = 0;
  // "direct" mode: when on (and degreeLimit > 0), draw only edges that lie on a
  // path of length ≤ degreeLimit from the center. See applyFilterFlags.
  var directOnly = false;
  // The most-connected node (undirected degree) — the hub a force layout floats to
  // the middle, and what a reader reads as "the center" absent an explicit recenter.
  function defaultCenterId() {
    if (!order.length) return null;
    var deg = {};
    order.forEach(function (id) { deg[id] = 0; });
    edges.forEach(function (e) { if (deg[e.f] !== undefined) deg[e.f]++; if (deg[e.t] !== undefined) deg[e.t]++; });
    var best = order[0], bestDeg = -1;
    order.forEach(function (id) { if (deg[id] > bestDeg) { bestDeg = deg[id]; best = id; } });
    return best;
  }
  // Degrees are measured from the recentered node, else the hub (default center).
  function degreeCenterId() {
    return (centeredId && nodes[centeredId]) ? centeredId : defaultCenterId();
  }
  // Undirected BFS from the center: id → hop distance (0 = center). Unreached
  // ids are absent from the map (treated as infinitely far).
  function degreeDistances(centerId) {
    var dist = {};
    if (!centerId || !nodes[centerId]) return dist;
    var adj = {};
    order.forEach(function (id) { adj[id] = []; });
    edges.forEach(function (e) { if (adj[e.f] && adj[e.t]) { adj[e.f].push(e.t); adj[e.t].push(e.f); } });
    dist[centerId] = 0;
    var q = [centerId];
    while (q.length) {
      var u = q.shift();
      adj[u].forEach(function (v) { if (dist[v] === undefined) { dist[v] = dist[u] + 1; q.push(v); } });
    }
    return dist;
  }
  // Stepper ceiling: a graph of N nodes can't have a path longer than N-1 hops, so
  // this bounds the input without depending on connectivity (a disconnected or
  // edge-less graph must never clamp the field down to 0). Any value past the real
  // diameter is harmless — the filter just shows everything reachable.
  function maxDegrees() { return Math.max(order.length - 1, 0); }
  function updateDegreesMax() {
    var d = document.getElementById("degrees");
    if (d) d.max = String(maxDegrees());
  }
  // "direct" does nothing at degrees 0 (every node is shown, so there is no
  // center to measure a path from) — dim the control so that reads as intended
  // rather than broken. Still clickable: the setting persists for when degrees
  // is raised.
  function updateDirectAffordance() {
    var l = document.querySelector(".map-controls .direct");
    if (l) l.classList.toggle("is-inert", degreeLimit === 0);
  }

  // ---- filter -------------------------------------------------------------
  var filterText = "";
  // Set hidden/display flags only (no relax) — shared by applyFilter & undo.
  // Combines the text filter (AND) with the degrees-of-separation filter.
  function applyFilterFlags(text) {
    filterText = text || "";
    var q = filterText.trim().toLowerCase();
    var centerId = degreeLimit > 0 ? degreeCenterId() : null;
    var dist = centerId ? degreeDistances(centerId) : null;
    activeCount = 0;
    order.forEach(function (id) {
      var n = nodes[id];
      var matchText = !q || n.label.toLowerCase().indexOf(q) >= 0;
      var withinDegree = !dist || (dist[id] !== undefined && dist[id] <= degreeLimit);
      var match = matchText && withinDegree;
      n.hidden = !match;
      n.wrap.style.display = match ? "" : "none";
      n.rect.classList.toggle("map-graph-node-center", id === centerId); // ring the degree origin
      if (match) activeCount++;
    });
    edges.forEach(function (e) {
      var visible = !nodes[e.f].hidden && !nodes[e.t].hidden;
      // In "direct" mode an edge is drawn only if crossing it is still a walk of
      // ≤ degreeLimit hops from the center — i.e. its NEARER endpoint sits within
      // degreeLimit-1. That hides exactly the edges whose endpoints both sit at
      // the outermost visible ring (the cross links that read as reaching farther
      // than they do); inner same-ring links stay. Undirected BFS guarantees
      // adjacent nodes differ in distance by at most 1, so the far endpoint is
      // always ≤ degreeLimit and already visible — this never dangles an edge.
      if (visible && directOnly && dist && degreeLimit > 0) {
        var df = dist[e.f], dt = dist[e.t];
        visible = df !== undefined && dt !== undefined
          && Math.min(df, dt) <= degreeLimit - 1;
      }
      e.grp.style.display = visible ? "" : "none";
    });
  }
  function applyFilter(text) { applyFilterFlags(text); runSimulation(); }

  // ---- undo / redo --------------------------------------------------------
  var undoStack = [], redoStack = [];
  function snapshot() {
    var pos = {};
    order.forEach(function (id) { pos[id] = { x: nodes[id].x, y: nodes[id].y }; });
    return { pos: pos, centeredId: centeredId, filter: filterText, degrees: degreeLimit, direct: directOnly };
  }
  function restoreSnapshot(s) {
    // Restore the center and degree limit BEFORE recomputing flags, since the
    // degree filter is measured from the centered node.
    centeredId = s.centeredId;
    degreeLimit = s.degrees || 0;
    directOnly = !!s.direct;
    var dbox = document.getElementById("degrees");
    if (dbox) dbox.value = String(degreeLimit);
    var dirbox = document.getElementById("direct");
    if (dirbox) dirbox.checked = directOnly;
    updateDirectAffordance();
    applyFilterFlags(s.filter);
    var fbox = document.getElementById("filter");
    if (fbox) fbox.value = s.filter;
    order.forEach(function (id) {
      var n = nodes[id], p = s.pos[id];
      if (p) { n.x = p.x; n.y = p.y; }
      n.vx = 0; n.vy = 0; n.fixed = false;
    });
    if (centeredId && nodes[centeredId]) nodes[centeredId].fixed = true;
    reorderByDistance(centeredId);
    renderAll(); applyViewport();              // instant restore, no relax
  }
  function pushUndo() {
    undoStack.push(snapshot());
    if (undoStack.length > 50) undoStack.shift();
    redoStack.length = 0;
    updateUndoButtons();
  }
  function undo() { if (undoStack.length) { redoStack.push(snapshot()); restoreSnapshot(undoStack.pop()); updateUndoButtons(); } }
  function redo() { if (redoStack.length) { undoStack.push(snapshot()); restoreSnapshot(redoStack.pop()); updateUndoButtons(); } }
  function updateUndoButtons() {
    var u = document.getElementById("undo"), r = document.getElementById("redo");
    if (u) u.disabled = !undoStack.length;
    if (r) r.disabled = !redoStack.length;
  }

  // ---- pointer / control interaction --------------------------------------
  // Pointer Events (not mouse events) so node-drag and pan work with touch on iOS as
  // well as with the mouse on desktop. `setPointerCapture` routes every move/up for the
  // active pointer back to the SVG even when the finger strays off a node (or off the
  // SVG entirely), and `touch-action:none` on the SVG (see map.css) stops the browser
  // from stealing the gesture to scroll/zoom the page. A single active pointer at a time.
  function wireEvents() {
    var mouse = { down: false, pid: null, id: null, panning: false, moved: false, cx: 0, cy: 0, gx: 0, gy: 0, p0x: 0, p0y: 0, upp: 1 };
    svgEl.addEventListener("pointerdown", function (e) {
      if (mouse.down) return;                                  // ignore secondary pointers
      if (e.pointerType === "mouse" && e.button !== 0) return; // left button only for mouse
      var wrap = e.target.closest(".map-graph-node-wrap");
      mouse.down = true; mouse.pid = e.pointerId; mouse.moved = false; mouse.cx = e.clientX; mouse.cy = e.clientY;
      if (wrap) {
        mouse.id = wrap.getAttribute("data-id"); mouse.panning = false;
        var c = clientToContent(e.clientX, e.clientY);
        mouse.gx = c.x - nodes[mouse.id].x; mouse.gy = c.y - nodes[mouse.id].y;
      } else {
        mouse.id = null; mouse.panning = true;
        mouse.p0x = panX; mouse.p0y = panY; mouse.upp = userPerPixel();
      }
      try { svgEl.setPointerCapture(e.pointerId); } catch (_) {}
      e.preventDefault();
    });
    svgEl.addEventListener("pointermove", function (e) {
      if (!mouse.down || e.pointerId !== mouse.pid) return;
      var ddx = e.clientX - mouse.cx, ddy = e.clientY - mouse.cy;
      if (!mouse.moved && Math.abs(ddx) + Math.abs(ddy) > DRAG_TOL) mouse.moved = true;
      if (!mouse.moved) return;
      e.preventDefault();
      if (mouse.id) {
        cancelSim();
        var c = clientToContent(e.clientX, e.clientY), n = nodes[mouse.id];
        n.fixed = false; n.x = c.x - mouse.gx; n.y = c.y - mouse.gy;
        writeNode(mouse.id); updateEdgesFor(mouse.id);
      } else if (mouse.panning) {
        panX = mouse.p0x + ddx * mouse.upp; panY = mouse.p0y + ddy * mouse.upp; applyViewport();
      }
    });
    function end(e) {
      if (e && mouse.pid != null && e.pointerId !== mouse.pid) return;
      mouse.down = false; mouse.pid = null; mouse.id = null; mouse.panning = false;
    }
    // Tap detection lives on the SVG's pointerup — NOT on a per-node `click`
    // listener. `pointerdown` calls setPointerCapture(svgEl), so the browser
    // retargets the follow-up mouse `click`/`dblclick` to the capture element
    // (the SVG), and a wrap-level `click` never fires on desktop (macOS). Touch
    // synthesises `click` on the finger's target, which is why the old path
    // worked on iOS only. pointerup always fires on the capturing SVG on both
    // platforms, so we disambiguate single (menu) vs double (open) here.
    var tapTimer = null, tapId = null;
    function handleTap(id, cx, cy) {
      if (tapTimer && tapId === id) {            // second tap on same node = open
        clearTimeout(tapTimer); tapTimer = null; tapId = null;
        closeMenu();
        openNode(id);
        return;
      }
      if (tapTimer) clearTimeout(tapTimer);
      tapId = id;
      tapTimer = setTimeout(function () { tapTimer = null; tapId = null; showMenu(cx, cy, id); }, 220); // single = menu
    }
    svgEl.addEventListener("pointerup", function (e) {
      if (mouse.pid != null && e.pointerId !== mouse.pid) return;
      var wasNode = mouse.id, wasMoved = mouse.moved, cx = e.clientX, cy = e.clientY;
      end(e);
      if (wasNode && !wasMoved) handleTap(wasNode, cx, cy);
    });
    svgEl.addEventListener("pointercancel", end);

    order.forEach(function (id) {
      var w = nodes[id].wrap;
      // Hover: show full title, bring node + arrows + connected nodes to top.
      w.addEventListener("mouseenter", function () { expandNode(id); raiseNeighborhood(id); });
      w.addEventListener("mouseleave", function () { collapseNode(id); resetStacking(); scheduleMenuClose(id); });
    });

    var zin = document.getElementById("zoom-in"), zout = document.getElementById("zoom-out");
    if (zin) zin.addEventListener("click", function () { setZoom(zoom * SQRT2); });
    if (zout) zout.addEventListener("click", function () { setZoom(zoom / SQRT2); });
    var zlvl = document.getElementById("zoom-level");
    if (zlvl) zlvl.addEventListener("click", resetView);

    var undoBtn = document.getElementById("undo"), redoBtn = document.getElementById("redo");
    if (undoBtn) undoBtn.addEventListener("click", undo);
    if (redoBtn) redoBtn.addEventListener("click", redo);

    var fbox = document.getElementById("filter"), filterTimer = null;
    if (fbox) fbox.addEventListener("input", function () {
      clearTimeout(filterTimer);
      filterTimer = setTimeout(function () {
        if (fbox.value === filterText) return;
        pushUndo();                            // snapshot pre-filter state
        applyFilter(fbox.value);
      }, 300);
    });

    var dbox = document.getElementById("degrees");
    if (dbox) dbox.addEventListener("input", function () {
      if (dbox.value === "") return;           // mid-edit empty field: wait for a number
      var mx = maxDegrees();
      var v = parseInt(dbox.value, 10);
      if (isNaN(v) || v < 0) v = 0;
      if (v > mx) v = mx;                       // clamp to [0..max]
      if (String(v) !== dbox.value) dbox.value = String(v);
      if (v === degreeLimit) return;
      pushUndo();                              // snapshot pre-filter state
      degreeLimit = v;
      updateDirectAffordance();
      applyFilter(filterText);                 // re-apply both filters + relax
    });

    var dirbox = document.getElementById("direct");
    if (dirbox) dirbox.addEventListener("change", function () {
      if (dirbox.checked === directOnly) return;
      pushUndo();                              // snapshot pre-filter state
      directOnly = dirbox.checked;
      // Purely a rendering gate — which NODES show is unchanged, so re-flag and
      // redraw without disturbing the layout (no relax).
      applyFilterFlags(filterText);
    });
    updateDirectAffordance();

    // Pinch / wheel zoom: zoom the MAP, swallow the event so the page never zooms.
    // Skip when the pointer is over the search dialog so its results list can scroll.
    document.addEventListener("wheel", function (e) {
      if (e.target && e.target.closest && e.target.closest("#nav-search-dialog")) return;
      e.preventDefault();
      zoomAt(e.clientX, e.clientY, zoom * Math.exp(e.deltaY * 0.0035)); // closing pinch zooms in
    }, { passive: false });
    var gestureStartZoom = 1;
    document.addEventListener("gesturestart", function (e) { e.preventDefault(); gestureStartZoom = zoom; });
    document.addEventListener("gesturechange", function (e) {
      e.preventDefault();
      zoomAt(e.clientX || SC_X, e.clientY || SC_Y, gestureStartZoom / e.scale);
    });
    document.addEventListener("gestureend", function (e) { e.preventDefault(); });

    var resizeRAF = null;
    window.addEventListener("resize", function () {
      if (resizeRAF) cancelAnimationFrame(resizeRAF);
      resizeRAF = requestAnimationFrame(function () {
        resizeRAF = null;
        measure();
        order.forEach(function (id) { var n = nodes[id]; if (!n.fixed && !n.hidden) clampNode(n); });
        applyViewport();
        runSimulation();
      });
    });
  }

  // ---- boot ---------------------------------------------------------------
  loadGraph().then(function (graph) {
    build(graph);
    wireEvents();
    updateDegreesMax();          // cap the stepper at the center's eccentricity
    updateUndoButtons();
    applyViewport();
    renderAll();
    runSimulation();
  }).catch(function (err) {
    document.getElementById("map").innerHTML =
      '<p style="padding:2rem;font:16px system-ui;color:#a00">Map failed to load: ' + err.message + "</p>";
  });
})();
