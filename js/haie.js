/*
 * Calculateur de haie — Vraie Forêt
 *
 * Tunnel en 5 étapes : tracé sur carte → simple/double rang → vocations → protection gibier → résultat.
 * Données externes (appelées depuis le navigateur, sans clé) :
 *   - Fonds de carte, géocodage et altimétrie : Géoplateforme IGN (data.geopf.fr)
 *   - Texture et pH du sol : SoilGrids v2 (ISRIC), précalculé pour la France dans data/sol-france.tif,
 *     services ISRIC (maps.isric.org, rest.isric.org) en secours
 * L'état du projet est conservé dans l'URL (#...) pour pouvoir partager ou rouvrir un résultat.
 *
 * Chaîne de calcul du résultat :
 *   motif de plantation (strates) → nombre de plants par strate (1 plant/ml/rang)
 *   → classement de toutes les espèces selon le sol et le projet → espèces retenues
 *   → plants à planter par espèce → plants à commander (marge, multiple de 10, 10 mini/espèce)
 *   → placement de chaque espèce sur la haie (schéma + plan complet) → budget
 */
(function () {
  "use strict";

  var ESPECES = window.HAIE_ESPECES || [];
  var BY_ID = {};
  ESPECES.forEach(function (sp) { BY_ID[sp.id] = sp; });

  // ------------------------------------------------------------------
  // Utilitaires
  // ------------------------------------------------------------------
  var nf0 = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 0 });
  var nf1 = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 1 });
  var nf2 = new Intl.NumberFormat("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $all(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function fmtLength(m) {
    if (m >= 1000) return nf2.format(m / 1000) + " km";
    return nf0.format(m) + " m";
  }

  function fmtEuro(v) {
    return (v >= 100 ? nf0.format(v) : nf2.format(v)) + " €";
  }

  function fmtRange(a, b) {
    if (Math.abs(a - b) < 0.005) return fmtEuro(a);
    return fmtEuro(a) + " – " + fmtEuro(b);
  }

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

  function sum(arr) { return arr.reduce(function (a, b) { return a + b; }, 0); }

  function joinFr(arr) {
    if (arr.length <= 1) return arr.join("");
    return arr.slice(0, -1).join(", ") + " et " + arr[arr.length - 1];
  }

  function fetchJson(url, timeoutMs) {
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs || 30000) : null;
    return fetch(url, ctrl ? { signal: ctrl.signal } : {}).then(function (r) {
      if (timer) clearTimeout(timer);
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    }, function (e) {
      if (timer) clearTimeout(timer);
      throw e;
    });
  }

  function wait(ms) { return new Promise(function (res) { setTimeout(res, ms); }); }

  // Répartit `total` selon des poids, en entiers (méthode des plus forts restes)
  function apportion(total, weights) {
    var ws = sum(weights);
    if (!ws) return weights.map(function () { return 0; });
    var raw = weights.map(function (w) { return w / ws * total; });
    var out = raw.map(Math.floor);
    var left = total - sum(out);
    raw.map(function (r, i) { return { i: i, f: r - Math.floor(r) }; })
      .sort(function (a, b) { return b.f - a.f || a.i - b.i; })
      .slice(0, left)
      .forEach(function (o) { out[o.i]++; });
    return out;
  }

  // ------------------------------------------------------------------
  // État
  // ------------------------------------------------------------------
  var VOC_LABELS = {
    defensive: "Défensive",
    ombre: "Ombre",
    brisevent: "Brise-vent",
    productive: "Productive",
    mellifere: "Mellifère",
    erosion: "Anti-érosion"
  };
  var VOC_ORDER = ["defensive", "ombre", "brisevent", "productive", "mellifere", "erosion"];
  var PROTECTION_LABELS = {
    aucune: "Sans protection",
    lapin: "Protection lapins / lièvres",
    chevreuil: "Protection chevreuils"
  };
  var STRATES = ["H", "M", "A"];
  var STRATE_LABELS = { H: "Haut-jet", M: "Moyen-jet", A: "Arbuste" };
  var STRATE_PLURAL = { H: "hauts-jets", M: "moyens-jets", A: "arbustes" };
  var STRATE_TITLES = { H: "Hauts-jets", M: "Moyens-jets", A: "Arbustes" };
  var STRATE_COLORS = { H: "#1f6b3b", M: "#69a77b", A: "#c9a24f" };
  var STRATE_RADIUS = { H: 13, M: 9, A: 6 };

  var MIN_PER_SPECIES = 10;
  // Texture utilisée tant que SoilGrids n'a pas répondu (ou s'il ne répond pas)
  var DEFAULT_TEX = { sand: 40, silt: 40, clay: 20 }; // loam, sol équilibré

  var state = {
    points: [],          // [L.LatLng]
    finished: false,
    length: 0,
    rangs: 1,
    vocations: [],
    vrfService: false,   // option « prestation Vraie Forêt » du budget
    protection: "aucune",
    soil: null,          // données SoilGrids { sand, silt, clay, ph, soc, cfvo }
    soilError: null,
    manualTex: null,     // texture saisie { sand, silt, clay }
    profile: null,
    profileError: null,
    dataKey: null,
    soilPromise: null,
    profilePromise: null,
    selected: null,      // null = sélection automatique ; sinon { H: [ids], M: [ids], A: [ids] }
    selectedFor: null,   // options (rangs + vocations) pour lesquelles la sélection a été faite
    expanded: {},        // strates dont les autres espèces possibles sont dépliées
    prices: null
  };

  var step = 1;
  var lastPlan = null;

  // ------------------------------------------------------------------
  // Fonds de carte IGN
  // ------------------------------------------------------------------
  function ignLayer(layer, format, style, extra) {
    var url = "https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0" +
      "&LAYER=" + layer + "&STYLE=" + encodeURIComponent(style || "normal") +
      "&TILEMATRIXSET=PM&FORMAT=" + format + "&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}";
    var opts = {
      maxZoom: 20,
      maxNativeZoom: 19,
      attribution: '&copy; <a href="https://www.ign.fr/" target="_blank" rel="noopener">IGN</a> – Géoplateforme'
    };
    for (var k in extra || {}) opts[k] = extra[k];
    return L.tileLayer(url, opts);
  }

  function baseLayers() {
    return {
      "Photographies aériennes": ignLayer("ORTHOIMAGERY.ORTHOPHOTOS", "image/jpeg"),
      "Plan IGN": ignLayer("GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2", "image/png")
    };
  }

  function cadastreLayer() {
    return ignLayer("CADASTRALPARCELS.PARCELLAIRE_EXPRESS", "image/png", "PCI vecteur", { minZoom: 14, opacity: 0.85 });
  }

  // ------------------------------------------------------------------
  // Étape 1 : carte de tracé
  // ------------------------------------------------------------------
  var drawMap, drawLine, guideLine, vertexLayer;

  function initDrawMap() {
    drawMap = L.map("draw-map", { zoomControl: true, doubleClickZoom: false }).setView([47.3, -1.6], 9);
    var bases = baseLayers();
    bases["Photographies aériennes"].addTo(drawMap);
    L.control.layers(bases, { "Cadastre (parcelles)": cadastreLayer() }, { position: "topright" }).addTo(drawMap);
    L.control.scale({ imperial: false, position: "bottomright" }).addTo(drawMap);

    drawLine = L.polyline([], { color: "#ffd84d", weight: 5, opacity: 0.95 }).addTo(drawMap);
    guideLine = L.polyline([], { color: "#ffd84d", weight: 2, dashArray: "6 6", interactive: false }).addTo(drawMap);
    vertexLayer = L.layerGroup().addTo(drawMap);

    drawMap.getContainer().classList.add("is-drawing");

    drawMap.on("click", function (e) {
      if (state.finished) return;
      var last = state.points[state.points.length - 1];
      if (last) {
        var p1 = drawMap.latLngToContainerPoint(last);
        var p2 = drawMap.latLngToContainerPoint(e.latlng);
        if (p1.distanceTo(p2) < 6) return; // second clic d'un double-clic
      }
      state.points.push(e.latlng);
      onGeometryChange();
    });

    drawMap.on("dblclick", function () {
      if (!state.finished) finishDrawing();
    });

    drawMap.on("mousemove", function (e) {
      if (state.finished || !state.points.length) {
        guideLine.setLatLngs([]);
        return;
      }
      var last = state.points[state.points.length - 1];
      guideLine.setLatLngs([last, e.latlng]);
      $("#length-hint").textContent = "(+ " + fmtLength(last.distanceTo(e.latlng)) + " jusqu’au curseur)";
    });

    drawMap.on("mouseout", function () {
      guideLine.setLatLngs([]);
      if (!state.finished) $("#length-hint").textContent = "";
    });

    $("#btn-undo").addEventListener("click", function () {
      if (!state.points.length) return;
      state.points.pop();
      state.finished = false;
      onGeometryChange();
    });

    $("#btn-clear").addEventListener("click", function () {
      state.points = [];
      state.finished = false;
      onGeometryChange();
    });

    $("#btn-finish").addEventListener("click", finishDrawing);
  }

  function finishDrawing() {
    if (state.points.length < 2) return;
    state.finished = true;
    guideLine.setLatLngs([]);
    onGeometryChange();
    // Petit écran : amène le bouton « Continuer » à l'écran
    if (MOBILE.matches) $("#next-1").scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  function computeLength(pts) {
    var d = 0;
    for (var i = 1; i < pts.length; i++) d += pts[i - 1].distanceTo(pts[i]);
    return d;
  }

  function onGeometryChange() {
    state.length = computeLength(state.points);
    drawLine.setLatLngs(state.points);

    vertexLayer.clearLayers();
    state.points.forEach(function (pt, i) {
      var m = L.marker(pt, {
        draggable: true,
        icon: L.divIcon({ className: "haie-vertex", iconSize: [12, 12] }),
        title: i === state.points.length - 1 && !state.finished ? "Cliquez pour terminer le tracé" : "Glissez pour déplacer"
      });
      m.on("drag", function (e) {
        state.points[i] = e.target.getLatLng();
        state.length = computeLength(state.points);
        drawLine.setLatLngs(state.points);
        updateDrawUi();
      });
      m.on("dragend", function () { onGeometryChange(); });
      m.on("click", function () {
        if (!state.finished && i === state.points.length - 1) finishDrawing();
      });
      m.addTo(vertexLayer);
    });

    drawMap.getContainer().classList.toggle("is-drawing", !state.finished);
    updateDrawUi();
    if (state.finished) updateHash();
  }

  function updateDrawUi() {
    $("#length-live").textContent = fmtLength(state.length);
    $("#btn-undo").disabled = !state.points.length;
    $("#btn-clear").disabled = !state.points.length;
    $("#btn-finish").disabled = state.finished || state.points.length < 2;
    $("#btn-finish").textContent = state.finished ? "Tracé terminé ✓" : "Terminer le tracé";
    $("#next-1").disabled = !(state.finished && state.length >= 2);
    if (state.finished) {
      $("#length-hint").textContent = "Vous pouvez encore déplacer les points.";
    } else if (!state.points.length) {
      $("#length-hint").textContent = "Cliquez sur la carte pour poser le premier point.";
    }
    $all(".js-length").forEach(function (el) { el.textContent = fmtLength(state.length); });
  }

  // ------------------------------------------------------------------
  // Recherche d'adresse (géocodage IGN)
  // ------------------------------------------------------------------
  function initSearch() {
    var form = $("#search-form");
    var input = $("#search-input");
    var list = $("#search-results");

    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var q = input.value.trim();
      if (q.length < 3) return;
      list.hidden = false;
      list.innerHTML = '<li class="px-3 py-2 small text-muted">Recherche…</li>';
      fetchJson("https://data.geopf.fr/geocodage/search?limit=6&q=" + encodeURIComponent(q), 15000)
        .then(function (data) {
          var feats = (data && data.features) || [];
          list.innerHTML = "";
          if (!feats.length) {
            list.innerHTML = '<li class="px-3 py-2 small text-muted">Aucun résultat.</li>';
            return;
          }
          feats.forEach(function (f) {
            var li = document.createElement("li");
            var b = document.createElement("button");
            b.type = "button";
            var props = f.properties || {};
            b.innerHTML = esc(props.label || q) + (props.context ? "<br><small>" + esc(props.context) + "</small>" : "");
            b.addEventListener("click", function () {
              var c = f.geometry.coordinates;
              var zoom = props.type === "municipality" ? 15 : 18;
              drawMap.setView([c[1], c[0]], zoom);
              list.hidden = true;
              input.value = props.label || q;
            });
            li.appendChild(b);
            list.appendChild(li);
          });
        })
        .catch(function () {
          list.innerHTML = '<li class="px-3 py-2 small text-muted">Recherche indisponible pour le moment.</li>';
        });
    });

    document.addEventListener("click", function (e) {
      if (!form.contains(e.target)) list.hidden = true;
    });
  }

  // ------------------------------------------------------------------
  // Navigation entre étapes
  // ------------------------------------------------------------------
  function showStep(n) {
    step = n;
    $all("[data-panel]").forEach(function (p) {
      p.hidden = Number(p.getAttribute("data-panel")) !== n;
    });
    $all("#stepper li").forEach(function (li) {
      var s = Number(li.getAttribute("data-step"));
      li.classList.toggle("is-current", s === n);
      li.classList.toggle("is-done", s < n);
    });
    if (n === 1 && drawMap) setTimeout(function () { drawMap.invalidateSize(); }, 0);
    if (n === 5) renderResult();
    var top = $(".haie-stepper").getBoundingClientRect().top + window.scrollY - 80;
    if (window.scrollY > top) window.scrollTo({ top: top, behavior: "smooth" });
  }

  function readOptions() {
    var r = $('input[name="rangs"]:checked');
    state.rangs = r ? Number(r.value) : 1;
    state.vocations = $all('input[name="vocation"]:checked').map(function (i) { return i.value; });
    var p = $('input[name="protection"]:checked');
    state.protection = p ? p.value : "aucune";
  }

  function optionsKey() {
    return state.rangs + "|" + state.vocations.join(",");
  }

  function initNav() {
    $("#next-1").addEventListener("click", function () {
      startDataFetch();
      showStep(2);
    });

    $all("[data-next]").forEach(function (b) {
      b.addEventListener("click", function () {
        readOptions();
        if (step === 3 && !state.vocations.length) {
          $("#vocation-error").hidden = false;
          return;
        }
        showStep(step + 1);
      });
    });

    $all("[data-prev]").forEach(function (b) {
      b.addEventListener("click", function () {
        showStep(step === 5 ? 4 : step - 1);
      });
    });

    $all('input[name="vocation"]').forEach(function (i) {
      i.addEventListener("change", function () { $("#vocation-error").hidden = true; });
    });

    $("#btn-compute").addEventListener("click", function () {
      readOptions();
      if (!state.vocations.length) { showStep(3); $("#vocation-error").hidden = false; return; }
      showStep(5);
    });

    $all("#stepper li").forEach(function (li) {
      li.addEventListener("click", function () {
        var s = Number(li.getAttribute("data-step"));
        if (s < step) showStep(s);
      });
    });

    $("#btn-print").addEventListener("click", function () { window.print(); });
    $("#btn-copy").addEventListener("click", copyLink);
  }

  function copyLink() {
    updateHash();
    var url = location.href;
    var btn = $("#btn-copy");
    function done() {
      btn.textContent = "Lien copié ✓";
      btn.classList.add("is-copied");
      setTimeout(function () {
        btn.textContent = "Copier le lien du projet";
        btn.classList.remove("is-copied");
      }, 2500);
    }
    function fallback() {
      var ta = document.createElement("textarea");
      ta.value = url;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      if (ok) done(); else window.prompt("Copiez ce lien :", url);
    }
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(url).then(done, fallback);
    } else {
      fallback();
    }
  }

  // ------------------------------------------------------------------
  // URL partageable
  // ------------------------------------------------------------------
  function updateHash() {
    if (!state.finished || state.points.length < 2) return;
    var p = state.points.map(function (pt) { return pt.lat.toFixed(6) + "," + pt.lng.toFixed(6); }).join(";");
    var parts = ["p=" + p, "r=" + state.rangs];
    if (state.vocations.length) parts.push("v=" + state.vocations.join(","));
    parts.push("g=" + state.protection);
    if (state.manualTex) parts.push("t=" + [state.manualTex.sand, state.manualTex.silt, state.manualTex.clay].map(Math.round).join(","));
    if (state.selected) {
      parts.push("s=" + STRATES.reduce(function (acc, s) { return acc.concat(state.selected[s]); }, []).join(","));
    }
    history.replaceState(null, "", "#" + parts.join("&"));
  }

  function restoreFromHash() {
    var h = location.hash.replace(/^#/, "");
    if (!h) return false;
    var params = {};
    h.split("&").forEach(function (kv) {
      var i = kv.indexOf("=");
      if (i > 0) params[kv.slice(0, i)] = decodeURIComponent(kv.slice(i + 1));
    });
    if (!params.p) return false;
    var pts = params.p.split(";").map(function (s) {
      var c = s.split(",").map(Number);
      return c.length === 2 && isFinite(c[0]) && isFinite(c[1]) ? L.latLng(c[0], c[1]) : null;
    }).filter(Boolean);
    if (pts.length < 2) return false;

    var r = params.r === "2" ? "2" : "1";
    $('input[name="rangs"][value="' + r + '"]').checked = true;
    var vocs = (params.v || "").split(",").filter(function (v) { return VOC_LABELS[v]; });
    $all('input[name="vocation"]').forEach(function (i) { i.checked = vocs.indexOf(i.value) !== -1; });
    var g = PROTECTION_LABELS[params.g] ? params.g : "aucune";
    $('input[name="protection"][value="' + g + '"]').checked = true;
    readOptions();

    if (params.t) {
      var t = params.t.split(",").map(Number);
      if (t.length === 3 && t.every(isFinite) && Math.abs(sum(t) - 100) <= 2) {
        state.manualTex = { sand: t[0], silt: t[1], clay: t[2] };
      }
    }
    if (params.s) {
      var sel = { H: [], M: [], A: [] };
      params.s.split(",").forEach(function (id) {
        var sp = BY_ID[id];
        if (sp && sel[sp.strate].indexOf(id) === -1) sel[sp.strate].push(id);
      });
      if (sel.H.length || sel.M.length || sel.A.length) {
        state.selected = sel;
        state.selectedFor = optionsKey();
        state.selectedFromHash = true;
      }
    }

    state.points = pts;
    state.finished = true;
    onGeometryChange();
    drawMap.fitBounds(L.latLngBounds(pts).pad(0.3));

    startDataFetch();
    showStep(vocs.length ? 5 : 3);
    return true;
  }

  // ------------------------------------------------------------------
  // Récupération des données (sol + relief)
  // ------------------------------------------------------------------
  function geometryKey() {
    return state.points.map(function (p) { return p.lat.toFixed(6) + "," + p.lng.toFixed(6); }).join(";");
  }

  function startDataFetch() {
    var key = geometryKey();
    if (key === state.dataKey) return;
    state.dataKey = key;
    state.soil = null;
    state.soilError = null;
    state.profile = null;
    state.profileError = null;
    state.soilPromise = fetchSoil(key);
    state.profilePromise = fetchProfile(key);
  }

  // Point situé à mi-longueur du tracé
  function midPoint(pts) {
    var total = computeLength(pts), half = total / 2, acc = 0;
    for (var i = 1; i < pts.length; i++) {
      var seg = pts[i - 1].distanceTo(pts[i]);
      if (acc + seg >= half) {
        var t = seg ? (half - acc) / seg : 0;
        return L.latLng(pts[i - 1].lat + t * (pts[i].lat - pts[i - 1].lat), pts[i - 1].lng + t * (pts[i].lng - pts[i - 1].lng));
      }
      acc += seg;
    }
    return pts[0];
  }

  // ------------------------------------------------------------------
  // Sol : SoilGrids (ISRIC)
  // 0. Fichier précalculé pour la France (voir soilViaFile), sans appel à ISRIC.
  // 1. Service cartographique WMS (maps.isric.org, GetFeatureInfo) : rapide et très disponible,
  //    une requête par propriété et par profondeur, lancées en parallèle.
  // 2. Repli sur l'API REST (rest.isric.org), plus complète mais souvent saturée.
  // Résultat mis en cache dans le navigateur ; si le milieu du tracé n'a pas de donnée
  // (bâti, eau), on essaie le début puis la fin du tracé.
  // ------------------------------------------------------------------
  var SOIL_PROPS = ["clay", "sand", "silt", "phh2o", "soc", "cfvo"];
  var SOIL_DEPTHS = { "0-5cm": 5, "5-15cm": 10, "15-30cm": 15 };
  var SOIL_CACHE_KEY = "vraieforet.haie.soil.v1";

  // Moyenne pondérée 0–30 cm ; toutes ces couches SoilGrids sont stockées ×10
  function soilFromLayers(layers) {
    var out = {};
    SOIL_PROPS.forEach(function (prop) {
      var total = 0, w = 0;
      Object.keys(SOIL_DEPTHS).forEach(function (d) {
        var v = layers[prop] && layers[prop][d];
        if (v === null || v === undefined || !isFinite(v)) return;
        total += v * SOIL_DEPTHS[d];
        w += SOIL_DEPTHS[d];
      });
      out[prop] = w ? total / w / 10 : null;
    });
    if (out.clay == null || out.sand == null || out.silt == null || out.clay + out.sand + out.silt <= 0) {
      throw new Error("nodata");
    }
    var tot = out.clay + out.sand + out.silt;
    return {
      sand: out.sand / tot * 100,
      silt: out.silt / tot * 100,
      clay: out.clay / tot * 100,
      ph: out.phh2o,
      soc: out.soc,
      cfvo: out.cfvo
    };
  }

  function soilWmsValue(prop, depth, pt) {
    var layer = prop + "_" + depth + "_mean", d = 0.001;
    var url = "https://maps.isric.org/mapserv?map=/map/" + prop + ".map&SERVICE=WMS&VERSION=1.3.0&REQUEST=GetFeatureInfo" +
      "&LAYERS=" + layer + "&QUERY_LAYERS=" + layer + "&STYLES=&CRS=EPSG:4326" +
      "&BBOX=" + [pt.lat - d, pt.lng - d, pt.lat + d, pt.lng + d].map(function (v) { return v.toFixed(5); }).join(",") +
      "&WIDTH=3&HEIGHT=3&I=1&J=1&INFO_FORMAT=application/geo%2Bjson";
    return fetchJson(url, 15000).then(function (data) {
      var f = data && data.features && data.features[0];
      var v = f && f.properties ? Number(f.properties.pixel_value) : NaN;
      // 0 = pas de donnée (bâti, eau) pour la texture ; le pH ne vaut jamais 0
      if (!isFinite(v)) return null;
      if (prop === "cfvo") return v >= 0 ? v : null; // 0 = pas de cailloux
      return v > 0 ? v : null;
    });
  }

  function soilViaWms(pt) {
    var jobs = [], layers = {};
    SOIL_PROPS.forEach(function (prop) {
      layers[prop] = {};
      Object.keys(SOIL_DEPTHS).forEach(function (depth) {
        jobs.push(soilWmsValue(prop, depth, pt).then(function (v) { layers[prop][depth] = v; }, function () {
          layers[prop][depth] = null;
        }));
      });
    });
    return Promise.all(jobs).then(function () {
      // Aucune réponse du tout : panne du service (et non absence de donnée)
      var any = SOIL_PROPS.some(function (p) { return Object.keys(layers[p]).some(function (d) { return layers[p][d] != null; }); });
      if (!any) throw new Error("down");
      return soilFromLayers(layers);
    });
  }

  function soilViaRest(pt) {
    var url = "https://rest.isric.org/soilgrids/v2.0/properties/query?lon=" + pt.lng.toFixed(5) + "&lat=" + pt.lat.toFixed(5) +
      SOIL_PROPS.map(function (p) { return "&property=" + p; }).join("") +
      Object.keys(SOIL_DEPTHS).map(function (d) { return "&depth=" + d; }).join("") + "&value=mean";
    return fetchJson(url, 25000).then(function (data) {
      var layers = {};
      ((data.properties && data.properties.layers) || []).forEach(function (layer) {
        layers[layer.name] = {};
        layer.depths.forEach(function (d) { layers[layer.name][d.label] = d.values && d.values.mean; });
      });
      return soilFromLayers(layers);
    });
  }

  // 0. Fichier précalculé pour la France (data/sol-france.tif, généré par scripts/sol_france.py) :
  //    GeoTIFF tuilé lu par requêtes HTTP Range, un pixel à la fois, sans dépendre d'ISRIC.
  //    Format fixe : uint8, 6 bandes entrelacées (argile, sable, limon %, pH×10, carbone g/kg,
  //    cailloux %), tuiles deflate sans prédicteur, 255 = pas de donnée.
  //    Renvoie null hors de la zone couverte (ou si le fichier est illisible) : on passe alors
  //    aux services ISRIC.
  var SOIL_FILE = "data/sol-france.tif";
  var soilFileHeader = null;

  function fetchRange(start, end, timeoutMs) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, timeoutMs || 15000);
    return fetch(SOIL_FILE, { headers: { Range: "bytes=" + start + "-" + end }, signal: ctrl.signal }).then(function (r) {
      // Sans 206, le serveur renverrait le fichier entier : on abandonne
      if (r.status !== 206) { ctrl.abort(); throw new Error("range"); }
      return r.arrayBuffer();
    }).then(function (buf) { clearTimeout(timer); return buf; }, function (e) { clearTimeout(timer); throw e; });
  }

  function parseTiffHeader(buf) {
    var v = new DataView(buf);
    if (v.getUint16(0) !== 0x4949 || v.getUint16(2, true) !== 42) throw new Error("tiff");
    var ifd = v.getUint32(4, true), n = v.getUint16(ifd, true), tags = {};
    var SIZE = { 3: 2, 4: 4, 12: 8 };
    for (var i = 0; i < n; i++) {
      var e = ifd + 2 + i * 12, tag = v.getUint16(e, true), type = v.getUint16(e + 2, true), count = v.getUint32(e + 4, true);
      if (!SIZE[type]) continue;
      var at = count * SIZE[type] > 4 ? v.getUint32(e + 8, true) : e + 8, vals = [];
      if (at + count * SIZE[type] > buf.byteLength) throw new Error("tiff");
      for (var j = 0; j < count; j++) {
        var o = at + j * SIZE[type];
        vals.push(type === 3 ? v.getUint16(o, true) : type === 4 ? v.getUint32(o, true) : v.getFloat64(o, true));
      }
      tags[tag] = vals;
    }
    // Vérifie qu'on lit bien le format produit par scripts/sol_france.py
    if (tags[259][0] !== 8 || tags[277][0] !== 6 || (tags[317] && tags[317][0] !== 1) || (tags[284] && tags[284][0] !== 1)) {
      throw new Error("tiff");
    }
    return {
      width: tags[256][0], height: tags[257][0], tw: tags[322][0], th: tags[323][0],
      offsets: tags[324], counts: tags[325],
      x0: tags[33922][3], y0: tags[33922][4], sx: tags[33550][0], sy: tags[33550][1]
    };
  }

  function inflate(buf) {
    var stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream("deflate"));
    return new Response(stream).arrayBuffer();
  }

  function soilViaFile(pt) {
    if (typeof DecompressionStream === "undefined" || typeof AbortController === "undefined") return Promise.resolve(null);
    if (!soilFileHeader) {
      soilFileHeader = fetchRange(0, 65535).then(parseTiffHeader);
      soilFileHeader.catch(function () { soilFileHeader = null; }); // nouvel essai au prochain tracé
    }
    return soilFileHeader.then(function (h) {
      var col = Math.floor((pt.lng - h.x0) / h.sx), row = Math.floor((h.y0 - pt.lat) / h.sy);
      if (col < 0 || row < 0 || col >= h.width || row >= h.height) return null; // hors France
      var tile = Math.floor(row / h.th) * Math.ceil(h.width / h.tw) + Math.floor(col / h.tw);
      var off = h.offsets[tile], len = h.counts[tile];
      if (!len) throw new Error("nodata");
      return fetchRange(off, off + len - 1).then(inflate).then(function (data) {
        var px = new Uint8Array(data, ((row % h.th) * h.tw + (col % h.tw)) * 6, 6);
        // Le fichier couvre toute la zone : un pixel vide est une vraie absence de donnée (bâti, eau)
        if (px[0] === 255 || px[1] === 255 || px[2] === 255) throw new Error("nodata");
        return {
          clay: px[0], sand: px[1], silt: px[2],
          ph: px[3] === 255 ? null : px[3] / 10,
          soc: px[4] === 255 ? null : px[4],
          cfvo: px[5] === 255 ? null : px[5]
        };
      });
    }).catch(function (e) {
      if (e && e.message === "nodata") throw e;
      return null; // fichier indisponible : services ISRIC
    });
  }

  function soilCacheGet(k) {
    try { return (JSON.parse(localStorage.getItem(SOIL_CACHE_KEY) || "{}"))[k] || null; } catch (e) { return null; }
  }
  function soilCacheSet(k, v) {
    try {
      var c = JSON.parse(localStorage.getItem(SOIL_CACHE_KEY) || "{}");
      var keys = Object.keys(c);
      if (keys.length > 50) delete c[keys[0]];
      c[k] = v;
      localStorage.setItem(SOIL_CACHE_KEY, JSON.stringify(c));
    } catch (e) { /* stockage indisponible : pas de cache */ }
  }

  function soilAt(pt) {
    var k = pt.lat.toFixed(3) + "," + pt.lng.toFixed(3); // ≈ 100 m, sous la maille SoilGrids de 250 m
    var cached = soilCacheGet(k);
    if (cached) return Promise.resolve(cached);
    return soilViaFile(pt).then(function (soil) {
      if (soil) return soil; // lecture locale, pas besoin de cache
      return soilViaWms(pt).catch(function (e) {
        if (e && e.message === "nodata") throw e;
        return soilViaRest(pt);
      }).then(function (soil) { soilCacheSet(k, soil); return soil; });
    });
  }

  function fetchSoil(key) {
    var pts = state.points;
    var candidates = [midPoint(pts), pts[0], pts[pts.length - 1]];
    var down = false;

    function tryAt(i) {
      if (i >= candidates.length) return Promise.reject(new Error(down ? "down" : "nodata"));
      return soilAt(candidates[i]).catch(function (e) {
        if (!e || e.message !== "nodata") down = true;
        return tryAt(i + 1);
      });
    }

    return tryAt(0).then(function (soil) {
      if (key !== state.dataKey) return;
      state.soil = soil;
    }).catch(function (e) {
      if (key !== state.dataKey) return;
      state.soilError = e && e.message === "nodata"
        ? "SoilGrids n’a pas de donnée de sol à cet endroit (zone bâtie, eau ou hors couverture)."
        : "Le service SoilGrids ne répond pas pour le moment.";
    });
  }

  // Sol utilisé pour les calculs : texture saisie par l'utilisateur si elle existe, sinon SoilGrids
  function effectiveSoil() {
    var base = state.soil;
    if (state.manualTex) {
      var t = state.manualTex;
      return {
        sand: t.sand, silt: t.silt, clay: t.clay,
        ph: base ? base.ph : null,
        soc: base ? base.soc : null,
        cfvo: base ? base.cfvo : null,
        cls: classifyUSDA(t.sand, t.clay),
        manual: true
      };
    }
    if (!base) {
      return {
        sand: DEFAULT_TEX.sand, silt: DEFAULT_TEX.silt, clay: DEFAULT_TEX.clay,
        ph: null, soc: null, cfvo: null,
        cls: classifyUSDA(DEFAULT_TEX.sand, DEFAULT_TEX.clay),
        manual: false,
        isDefault: true
      };
    }
    return {
      sand: base.sand, silt: base.silt, clay: base.clay,
      ph: base.ph, soc: base.soc, cfvo: base.cfvo,
      cls: classifyUSDA(base.sand, base.clay),
      manual: false
    };
  }

  function fetchProfile(key) {
    var pts = state.points;
    var sampling = clamp(Math.round(state.length / 2), 30, 400);
    var url = "https://data.geopf.fr/altimetrie/1.0/calcul/alti/rest/elevationLine.json?" +
      "lon=" + pts.map(function (p) { return p.lng.toFixed(6); }).join("|") +
      "&lat=" + pts.map(function (p) { return p.lat.toFixed(6); }).join("|") +
      "&resource=ign_rge_alti_wld&delimiter=|&indent=false&measures=false&zonly=false&profile_mode=simple" +
      "&sampling=" + sampling;

    function attempt(n) {
      return fetchJson(url, 30000).catch(function (e) {
        if (n > 0) return wait(1500).then(function () { return attempt(n - 1); });
        throw e;
      });
    }

    return attempt(2).then(function (data) {
      if (key !== state.dataKey) return;
      var els = (data && data.elevations) || [];
      var samples = [], d = 0, prev = null;
      els.forEach(function (e) {
        var ll = L.latLng(e.lat, e.lon);
        if (prev) d += prev.distanceTo(ll);
        prev = ll;
        if (e.z > -1000) samples.push({ d: d, z: e.z, lat: e.lat, lng: e.lon });
      });
      if (samples.length < 2) throw new Error("nodata");
      state.profile = analyseProfile(samples);
    }).catch(function (e) {
      if (key !== state.dataKey) return;
      state.profileError = e && e.message === "nodata"
        ? "Pas de donnée d’altitude IGN à cet endroit (le service couvre la France)."
        : "Le service d’altimétrie de l’IGN ne répond pas pour le moment.";
    });
  }

  function analyseProfile(samples) {
    var zs = samples.map(function (s) { return s.z; });
    var min = Math.min.apply(null, zs), max = Math.max.apply(null, zs);
    var up = 0, down = 0;
    for (var i = 1; i < samples.length; i++) {
      var dz = samples[i].z - samples[i - 1].z;
      if (dz > 0) up += dz; else down -= dz;
    }
    // Pente maxi mesurée sur des tronçons d'au moins 10 m (lisse le bruit du MNT)
    var maxSlope = 0, j = 0;
    for (i = 0; i < samples.length; i++) {
      while (j < samples.length && samples[j].d - samples[i].d < 10) j++;
      if (j >= samples.length) break;
      var s = Math.abs(samples[j].z - samples[i].z) / (samples[j].d - samples[i].d);
      if (s > maxSlope) maxSlope = s;
    }
    var total = samples[samples.length - 1].d;
    var minIdx = zs.indexOf(min);
    // Pente moyenne le long du tracé (somme des dénivelés / longueur)
    var meanSlope = total > 0 ? (up + down) / total : 0;
    return {
      samples: samples,
      min: min,
      max: max,
      up: up,
      down: down,
      total: total,
      maxSlope: maxSlope,
      meanSlope: meanSlope,
      lowest: samples[minIdx]
    };
  }

  var SLOPE_DRAINING = 0.05;
  function sloped() {
    return !!(state.profile && state.profile.meanSlope >= SLOPE_DRAINING);
  }

  function hasLowPoint() {
    return !!(state.profile && state.profile.max - state.profile.min > 1.5);
  }

  // ------------------------------------------------------------------
  // Triangle des textures USDA (12 classes)
  // Polygones exprimés en (sable %, argile %)
  // ------------------------------------------------------------------
  var USDA = [
    { id: "clay", fr: "Argile", en: "Clay", g: "A", color: "#c98b6b", poly: [[0, 100], [45, 55], [45, 40], [20, 40], [0, 60]] },
    { id: "silty-clay", fr: "Argile limoneuse", en: "Silty clay", g: "A", color: "#d9a184", poly: [[0, 60], [20, 40], [0, 40]] },
    { id: "sandy-clay", fr: "Argile sableuse", en: "Sandy clay", g: "A", color: "#d7967a", poly: [[45, 55], [65, 35], [45, 35]] },
    { id: "clay-loam", fr: "Franc argileux", en: "Clay loam", g: "A", color: "#e2b394", poly: [[20, 40], [45, 40], [45, 27], [20, 27]] },
    { id: "silty-clay-loam", fr: "Franc argilo-limoneux", en: "Silty clay loam", g: "A", color: "#e8bfa3", poly: [[0, 40], [20, 40], [20, 27], [0, 27]] },
    { id: "sandy-clay-loam", fr: "Franc argilo-sableux", en: "Sandy clay loam", g: "L", color: "#e7c08f", poly: [[45, 35], [65, 35], [80, 20], [52, 20], [45, 27]] },
    { id: "loam", fr: "Terre franche", en: "Loam", g: "L", color: "#cfc08a", poly: [[23, 27], [45, 27], [52, 20], [52, 7], [43, 7]] },
    { id: "silt-loam", fr: "Franc limoneux", en: "Silt loam", g: "L", color: "#bfc79a", poly: [[0, 27], [23, 27], [50, 0], [20, 0], [8, 12], [0, 12]] },
    { id: "silt", fr: "Limon", en: "Silt", g: "L", color: "#aebf9c", poly: [[0, 12], [8, 12], [20, 0], [0, 0]] },
    { id: "sandy-loam", fr: "Franc sableux", en: "Sandy loam", g: "S", color: "#efd59a", poly: [[43, 7], [52, 7], [52, 20], [80, 20], [85, 15], [70, 0], [50, 0]] },
    { id: "loamy-sand", fr: "Sable limoneux", en: "Loamy sand", g: "S", color: "#f4e1ac", poly: [[70, 0], [85, 15], [90, 10], [85, 0]] },
    { id: "sand", fr: "Sable", en: "Sand", g: "S", color: "#f8ecc4", poly: [[85, 0], [90, 10], [100, 0]] }
  ];

  var GROUP_TEXT = {
    S: "Sol léger (sableux) : se réchauffe vite et se travaille facilement, mais retient peu l’eau. Paillage indispensable et arrosage la première année en cas de sécheresse.",
    L: "Sol équilibré (limoneux) : bonne réserve en eau, convient à la plupart des espèces. Attention à la battance : un paillage protège la surface.",
    A: "Sol lourd (argileux) : riche et bonne réserve en eau, mais collant l’hiver et fissuré l’été. Ne plantez pas sur sol détrempé, décompactez à l’automne."
  };
  var GROUP_SHORT = { S: "léger (sableux)", L: "équilibré (limoneux)", A: "lourd (argileux)" };

  function pointInPoly(x, y, poly) {
    var inside = false;
    for (var i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      var xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
      if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside;
    }
    return inside;
  }

  function centroid(poly) {
    var x = 0, y = 0;
    poly.forEach(function (p) { x += p[0]; y += p[1]; });
    return [x / poly.length, y / poly.length];
  }

  function classifyUSDA(sand, clay) {
    for (var i = 0; i < USDA.length; i++) {
      if (pointInPoly(sand, clay, USDA[i].poly)) return USDA[i];
    }
    // Point exactement sur une limite : classe dont le centre est le plus proche
    var best = USDA[0], bd = Infinity;
    USDA.forEach(function (c) {
      var ct = centroid(c.poly), dd = Math.pow(ct[0] - sand, 2) + Math.pow(ct[1] - clay, 2);
      if (dd < bd) { bd = dd; best = c; }
    });
    return best;
  }

  function phClass(ph) {
    if (ph == null) return null;
    if (ph < 5.5) return "acide";
    if (ph > 7.3) return "calcaire";
    return "neutre";
  }

  function phText(ph) {
    if (ph == null) return "";
    if (ph < 5.0) return "très acide";
    if (ph < 5.5) return "acide";
    if (ph < 6.5) return "légèrement acide";
    if (ph <= 7.3) return "neutre";
    if (ph <= 8) return "légèrement basique (calcaire probable)";
    return "basique";
  }

  function triangleSvg(soil) {
    var W = 360, H = W * Math.sqrt(3) / 2, mx = 34, mt = 16, mb = 40;
    function xy(sand, clay) {
      return [mx + W * (100 - sand - clay / 2) / 100, mt + H * (1 - clay / 100)];
    }
    var out = [];
    out.push('<svg viewBox="0 0 ' + (W + 2 * mx) + " " + (H + mt + mb) + '" role="img" aria-label="Triangle des textures USDA">');
    USDA.forEach(function (c) {
      var pts = c.poly.map(function (p) { var q = xy(p[0], p[1]); return q[0].toFixed(1) + "," + q[1].toFixed(1); }).join(" ");
      var active = soil && soil.cls && soil.cls.id === c.id;
      out.push('<polygon class="zone' + (active ? " is-active" : "") + '" points="' + pts + '" fill="' + c.color + '"><title>' + esc(c.fr) + "</title></polygon>");
    });
    var labelPos = {
      "clay": [22, 62], "silty-clay": [7, 47], "sandy-clay": [52, 41], "clay-loam": [32, 33],
      "silty-clay-loam": [9, 33], "sandy-clay-loam": [60, 26], "loam": [41, 17], "silt-loam": [22, 13],
      "silt": [6, 4], "sandy-loam": [63, 9], "loamy-sand": [83, 5], "sand": [93, 2]
    };
    USDA.forEach(function (c) {
      var lp = labelPos[c.id], q = xy(lp[0], lp[1]);
      var words = c.fr.split(" ");
      var small = c.id === "loamy-sand" || c.id === "sand" || c.id === "silt";
      out.push('<text class="zone-label" x="' + q[0].toFixed(1) + '" y="' + q[1].toFixed(1) + '"' + (small ? ' style="font-size:6.5px"' : "") + ">");
      if (c.id === "loamy-sand") {
        out.push('<tspan x="' + q[0].toFixed(1) + '" dy="0">Sable</tspan><tspan x="' + q[0].toFixed(1) + '" dy="7">lim.</tspan>');
      } else if (words.length > 1 && !small) {
        words.forEach(function (w, i) {
          out.push('<tspan x="' + q[0].toFixed(1) + '" dy="' + (i === 0 ? 0 : 9) + '">' + esc(w) + "</tspan>");
        });
      } else {
        out.push(esc(c.fr));
      }
      out.push("</text>");
    });
    for (var t = 20; t <= 80; t += 20) {
      var a = xy(100 - t, t);
      out.push('<text class="axis-tick" x="' + (a[0] - 4).toFixed(1) + '" y="' + (a[1] + 2).toFixed(1) + '" text-anchor="end">' + t + "</text>");
      var b = xy(0, 100 - t);
      out.push('<text class="axis-tick" x="' + (b[0] + 4).toFixed(1) + '" y="' + (b[1] + 2).toFixed(1) + '">' + t + "</text>");
      var c2 = xy(t, 0);
      out.push('<text class="axis-tick" x="' + c2[0].toFixed(1) + '" y="' + (c2[1] + 10).toFixed(1) + '" text-anchor="middle">' + t + "</text>");
    }
    var left = xy(50, 50), right = xy(0, 50);
    out.push('<text class="axis-label" x="' + (left[0] - 22).toFixed(1) + '" y="' + left[1].toFixed(1) + '" text-anchor="middle" transform="rotate(-60 ' + (left[0] - 22).toFixed(1) + " " + left[1].toFixed(1) + ')">Argile %</text>');
    out.push('<text class="axis-label" x="' + (right[0] + 22).toFixed(1) + '" y="' + right[1].toFixed(1) + '" text-anchor="middle" transform="rotate(60 ' + (right[0] + 22).toFixed(1) + " " + right[1].toFixed(1) + ')">Limon %</text>');
    out.push('<text class="axis-label" x="' + (mx + W / 2).toFixed(1) + '" y="' + (mt + H + 26).toFixed(1) + '" text-anchor="middle">← Sable %</text>');

    if (soil) {
      var p = xy(soil.sand, soil.clay);
      out.push('<circle cx="' + p[0].toFixed(1) + '" cy="' + p[1].toFixed(1) + '" r="9" fill="none" stroke="#b02a37" stroke-width="1.5" opacity="0.6"/>');
      out.push('<circle cx="' + p[0].toFixed(1) + '" cy="' + p[1].toFixed(1) + '" r="4.5" fill="#b02a37" stroke="#fff" stroke-width="1.5"><title>Votre sol</title></circle>');
    }
    out.push("</svg>");
    return out.join("");
  }

  function renderSoil() {
    var status = $("#soil-status");
    var tri = $("#soil-triangle");
    var det = $("#soil-details");
    var s = effectiveSoil();
    $("#btn-manual-reset").hidden = !state.manualTex;

    if (s.isDefault) {
      var dflt = "En attendant, les espèces sont choisies pour une texture par défaut : " +
        DEFAULT_TEX.sand + " % de sable, " + DEFAULT_TEX.silt + " % de limon et " + DEFAULT_TEX.clay + " % d’argile (" +
        s.cls.fr.toLowerCase() + "). Corrigez-la ci-dessous si vous connaissez votre sol.";
      status.className = state.soilError ? "haie-status is-error" : "haie-status";
      status.textContent = (state.soilError || "Analyse du sol en cours (SoilGrids)…") + " " + dflt;
      tri.innerHTML = "";
      det.innerHTML = "";
      $("#manual-sand").value = DEFAULT_TEX.sand;
      $("#manual-silt").value = DEFAULT_TEX.silt;
      $("#manual-clay").value = DEFAULT_TEX.clay;
      updateManualSum();
      return;
    }

    status.className = "haie-status";
    status.textContent = "";
    tri.innerHTML = triangleSvg(s);

    // Une seule barre empilée sable / limon / argile, légende dessous
    var parts = [
      ["Sable", s.sand, "#e4c27a"],
      ["Limon", s.silt, "#9fb88c"],
      ["Argile", s.clay, "#c98b6b"]
    ];
    var bars = '<div class="haie-soil-bar" role="img" aria-label="' + esc(parts.map(function (b) { return b[0] + " " + nf0.format(b[1]) + " %"; }).join(", ")) + '">' +
      parts.map(function (b) {
        return '<span style="width:' + b[1].toFixed(1) + "%;background:" + b[2] + '"></span>';
      }).join("") + "</div>" +
      '<div class="haie-soil-legend">' + parts.map(function (b) {
        return '<span><span class="haie-soil-swatch" style="background:' + b[2] + '"></span>' + b[0] + " <strong>" + nf0.format(b[1]) + " %</strong></span>";
      }).join("") + "</div>";

    var extra = [];
    if (s.ph != null) extra.push("pH " + nf1.format(s.ph) + " (" + phText(s.ph) + ")");
    if (s.soc != null) extra.push("carbone organique ≈ " + nf0.format(s.soc) + " g/kg");
    if (s.cfvo != null && s.cfvo >= 1) extra.push("cailloux ≈ " + nf0.format(s.cfvo) + " %");

    det.innerHTML =
      '<p class="haie-soil-class">' + esc(s.cls.fr) + ' <span class="small text-muted">· sol ' + esc(GROUP_SHORT[s.cls.g]) + "</span></p>" +
      '<div class="haie-soil-bars">' + bars + "</div>" +
      (extra.length ? '<p class="small mb-2">' + esc(extra.join(" · ")) + "</p>" : "") +
      '<p class="small mb-1 haie-desk-only">' + esc(GROUP_TEXT[s.cls.g]) + "</p>" +
      '<p class="small text-muted mb-0 haie-desk-only">' + (s.manual
        ? "Texture saisie par vous" + (s.ph != null ? " ; pH estimé par SoilGrids." : ".")
        : "Moyenne 0–30 cm estimée par SoilGrids au milieu du tracé (maille 250 m).") + "</p>";

    $("#manual-sand").value = Math.round(s.sand);
    $("#manual-silt").value = Math.round(s.silt);
    $("#manual-clay").value = Math.round(s.clay);
    updateManualSum();
  }

  function readManual() {
    return ["sand", "silt", "clay"].map(function (k) {
      var v = $("#manual-" + k).value;
      return v === "" ? NaN : Number(v);
    });
  }

  function updateManualSum() {
    var v = readManual(), el = $("#manual-sum");
    if (v.some(isNaN)) { el.textContent = ""; el.className = "small mt-1 mb-0"; return; }
    var total = sum(v);
    var ok = Math.abs(total - 100) <= 2;
    el.textContent = "Total : " + nf0.format(total) + " %" + (ok ? "" : " — le total doit faire 100 %");
    el.className = "small mt-1 mb-0 " + (ok ? "text-muted" : "text-danger");
  }

  function initManualSoil() {
    ["sand", "silt", "clay"].forEach(function (k) {
      $("#manual-" + k).addEventListener("input", updateManualSum);
    });
    $("#btn-manual-soil").addEventListener("click", function () {
      var v = readManual();
      if (v.some(function (x) { return isNaN(x) || x < 0 || x > 100; })) {
        alert("Indiquez des pourcentages entre 0 et 100 pour le sable, le limon et l’argile.");
        return;
      }
      var total = sum(v);
      if (Math.abs(total - 100) > 2) {
        alert("Sable + limon + argile doivent faire 100 % (actuellement " + nf0.format(total) + " %).");
        return;
      }
      // Petit écart d'arrondi : on ramène le total à 100 %
      state.manualTex = { sand: v[0] / total * 100, silt: v[1] / total * 100, clay: v[2] / total * 100 };
      state.selected = null; // nouvelle texture : on repart de la sélection recommandée
      renderSoil();
      renderPlan();
    });
    $("#btn-manual-reset").addEventListener("click", function () {
      state.manualTex = null;
      state.selected = null;
      renderSoil();
      renderPlan();
    });
  }

  // ------------------------------------------------------------------
  // Profil altimétrique
  // ------------------------------------------------------------------
  var resultMap, resultLine, profileMarker;

  function niceStep(range, target) {
    var raw = range / target, p = Math.pow(10, Math.floor(Math.log10(raw))), n = raw / p;
    return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * p;
  }

  function renderProfile() {
    var status = $("#profile-status"), chart = $("#profile-chart"), notes = $("#profile-notes");
    var pr = state.profile;
    if (!pr && !state.profileError) {
      status.className = "haie-status";
      status.textContent = "Calcul du profil en cours (IGN)…";
      chart.innerHTML = "";
      notes.innerHTML = "";
      return;
    }
    if (!pr) {
      status.className = "haie-status is-error";
      status.textContent = state.profileError;
      chart.innerHTML = "";
      notes.innerHTML = "";
      return;
    }
    status.textContent = "";
    status.className = "haie-status";

    var W = 820, H = 230, ml = 48, mr = 14, mt = 12, mb = 30;
    var iw = W - ml - mr, ih = H - mt - mb;
    var span = Math.max(pr.max - pr.min, 4);
    var mid = (pr.max + pr.min) / 2;
    var y0 = mid - span * 0.6, y1 = mid + span * 0.6;
    var total = pr.total || 1;
    function X(d) { return ml + d / total * iw; }
    function Y(z) { return mt + (1 - (z - y0) / (y1 - y0)) * ih; }

    var path = pr.samples.map(function (s, i) { return (i ? "L" : "M") + X(s.d).toFixed(1) + "," + Y(s.z).toFixed(1); }).join("");
    var area = path + "L" + X(total).toFixed(1) + "," + (mt + ih) + "L" + ml + "," + (mt + ih) + "Z";

    var lines = [], labels = [];
    var ys = niceStep(y1 - y0, 4);
    for (var z = Math.ceil(y0 / ys) * ys; z <= y1; z += ys) {
      lines.push('<line x1="' + ml + '" x2="' + (W - mr) + '" y1="' + Y(z).toFixed(1) + '" y2="' + Y(z).toFixed(1) + '"/>');
      labels.push('<text class="tick" x="' + (ml - 6) + '" y="' + (Y(z) + 4).toFixed(1) + '" text-anchor="end">' + nf0.format(z) + " m</text>");
    }
    var xs = niceStep(total, 6);
    for (var d = 0; d <= total + 0.001; d += xs) {
      labels.push('<text class="tick" x="' + X(d).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle">' + fmtLength(d) + "</text>");
    }

    var low = pr.lowest;
    chart.innerHTML =
      '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Profil altimétrique du tracé">' +
      '<defs><linearGradient id="pf" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#69a77b" stop-opacity="0.55"/><stop offset="1" stop-color="#69a77b" stop-opacity="0.05"/></linearGradient></defs>' +
      '<g class="grid">' + lines.join("") + "</g>" + labels.join("") +
      '<path d="' + area + '" fill="url(#pf)"/>' +
      '<path d="' + path + '" fill="none" stroke="#1f6b3b" stroke-width="2.2" stroke-linejoin="round"/>' +
      '<circle cx="' + X(low.d).toFixed(1) + '" cy="' + Y(low.z).toFixed(1) + '" r="4" fill="#2f6fb0"><title>Point bas</title></circle>' +
      '<line id="pf-cursor" x1="0" x2="0" y1="' + mt + '" y2="' + (mt + ih) + '" stroke="#0a2916" stroke-dasharray="3 3" visibility="hidden"/>' +
      '<text id="pf-label" class="tick" x="0" y="' + (mt + 12) + '" visibility="hidden" style="fill:#0a2916;font-weight:600"></text>' +
      '<rect x="' + ml + '" y="' + mt + '" width="' + iw + '" height="' + ih + '" fill="transparent" id="pf-hit"/>' +
      "</svg>";

    // Survol : curseur sur le profil et sur la carte
    var svg = chart.querySelector("svg"), hit = chart.querySelector("#pf-hit");
    var cur = chart.querySelector("#pf-cursor"), lab = chart.querySelector("#pf-label");
    function onMove(evt) {
      var pt = svg.createSVGPoint();
      var src = evt.touches ? evt.touches[0] : evt;
      pt.x = src.clientX; pt.y = src.clientY;
      var loc = pt.matrixTransform(svg.getScreenCTM().inverse());
      var dd = clamp((loc.x - ml) / iw, 0, 1) * total;
      var best = pr.samples[0];
      pr.samples.forEach(function (s) { if (Math.abs(s.d - dd) < Math.abs(best.d - dd)) best = s; });
      var x = X(best.d);
      cur.setAttribute("x1", x); cur.setAttribute("x2", x); cur.setAttribute("visibility", "visible");
      lab.textContent = fmtLength(best.d) + " · " + nf1.format(best.z) + " m";
      lab.setAttribute("x", x + (x > W - 150 ? -8 : 8));
      lab.setAttribute("text-anchor", x > W - 150 ? "end" : "start");
      lab.setAttribute("visibility", "visible");
      if (resultMap) {
        if (!profileMarker) profileMarker = L.circleMarker([best.lat, best.lng], { radius: 7, color: "#fff", weight: 2, fillColor: "#0a2916", fillOpacity: 1 }).addTo(resultMap);
        else profileMarker.setLatLng([best.lat, best.lng]).addTo(resultMap);
      }
    }
    function onLeave() {
      cur.setAttribute("visibility", "hidden");
      lab.setAttribute("visibility", "hidden");
      if (profileMarker && resultMap) resultMap.removeLayer(profileMarker);
    }
    hit.addEventListener("mousemove", onMove);
    hit.addEventListener("touchmove", onMove, { passive: true });
    hit.addEventListener("mouseleave", onLeave);

    var pct = function (v) { return nf1.format(v * 100) + " %"; };
    var tip;
    if (pr.maxSlope > 0.15) {
      tip = "Pente forte sur une partie du tracé : fixez bien le paillage, plantez en petites cuvettes et évitez de travailler le sol dans le sens de la pente.";
    } else if (pr.maxSlope > 0.05) {
      tip = "Pente modérée : une haie perpendiculaire à la pente freine le ruissellement et retient la terre ; dans le sens de la pente, elle joue moins ce rôle.";
    } else {
      tip = "Terrain plutôt plat.";
    }
    var soilNow = effectiveSoil();
    if (pr.meanSlope >= SLOPE_DRAINING && soilNow) {
      tip += soilNow.cls.g === "A"
        ? " Avec une pente moyenne de " + pct(pr.meanSlope) + ", l’eau s’écoule : ce sol lourd risque moins de rester engorgé l’hiver."
        : " Avec une pente moyenne de " + pct(pr.meanSlope) + " et un sol " + (soilNow.cls.g === "S" ? "léger" : "équilibré") +
          ", l’eau s’écoule vite : le sol est plutôt séchant, la sélection favorise les espèces qui supportent la sécheresse.";
    }
    notes.innerHTML = '<div class="haie-profile-stats">' +
      "<span>Altitude&nbsp;: <strong>" + nf0.format(pr.min) + " à " + nf0.format(pr.max) + "&nbsp;m</strong></span>" +
      "<span>Dénivelé&nbsp;: <strong>+" + nf0.format(pr.up) + "&nbsp;m / −" + nf0.format(pr.down) + "&nbsp;m</strong></span>" +
      "<span>Pente maxi&nbsp;: <strong>" + pct(pr.maxSlope) + "</strong></span>" +
      "</div>" +
      '<p class="mb-0">' + esc(tip) + ' <span id="wet-note"></span></p>';
    renderWetNote();
  }

  // Conseil sur le point bas, adapté aux espèces retenues
  function renderWetNote() {
    var el = $("#wet-note");
    if (!el) return;
    if (!hasLowPoint()) { el.textContent = ""; return; }
    var low = state.profile.lowest;
    var txt = "Le point bas (point bleu, à " + fmtLength(low.d) + " du départ) peut rester humide l’hiver";
    var wet = lastPlan ? lastPlan.rows.filter(function (r) { return r.sp.frais || r.sp.humide; }).map(function (r) { return r.sp.nom; }) : [];
    if (wet.length) {
      txt += " : parmi vos espèces, privilégiez-y " + joinFr(wet) + ", qui supportent un sol frais.";
    } else {
      txt += " : aucune des espèces retenues n’aime les sols humides ; vous pouvez en ajouter une repérée « Sol frais » dans la liste.";
    }
    el.textContent = txt;
  }

  // ------------------------------------------------------------------
  // Motif de plantation
  // ------------------------------------------------------------------
  function buildPattern() {
    var v = state.vocations;
    var defOnly = v.indexOf("defensive") !== -1 && v.indexOf("ombre") === -1 && v.indexOf("brisevent") === -1;
    var rowA = defOnly
      ? ["H", "A", "A", "A", "M", "A", "A", "A", "M", "A", "A", "A"]
      : ["H", "M", "A", "M", "A", "M", "H", "M", "A", "M", "A", "M"];
    var rows = [{ offset: 0, slots: rowA }];
    if (state.rangs === 2) {
      var rowB = v.indexOf("defensive") !== -1
        ? ["A", "A", "A", "A", "A", "A", "A", "A", "A", "A", "A", "A"]
        : ["A", "A", "A", "M", "A", "A", "A", "A", "A", "M", "A", "A"];
      rows.push({ offset: 0.5, slots: rowB });
    }
    return { module: 12, spacing: 1, rows: rows, defOnly: defOnly };
  }

  // Toutes les positions de plantation le long de la haie, dans l'ordre
  function listPositions(pattern, length) {
    var pos = [];
    pattern.rows.forEach(function (row, ri) {
      if (length < row.offset) return;
      var n = Math.floor((length - row.offset) / pattern.spacing + 1e-9) + 1;
      for (var i = 0; i < n; i++) {
        pos.push({ x: i * pattern.spacing + row.offset, row: ri, strate: row.slots[i % pattern.module], sp: null });
      }
    });
    pos.sort(function (a, b) { return a.x - b.x || a.row - b.row; });
    return pos;
  }

  function countByStrate(positions) {
    var c = { H: 0, M: 0, A: 0 };
    positions.forEach(function (p) { c[p.strate]++; });
    c.total = c.H + c.M + c.A;
    return c;
  }

  // ------------------------------------------------------------------
  // Adaptation des espèces au sol et au projet
  // ------------------------------------------------------------------
  var LEVELS = [
    { label: "Déconseillée", color: "#c0392b", text: "#a93226" },
    { label: "Peu adaptée", color: "#e67e22", text: "#b35c0f" },
    { label: "Possible", color: "#d4ac0d", text: "#8a6d00" },
    { label: "Adaptée", color: "#7cb342" },
    { label: "Très adaptée", color: "#1e8449" }
  ];

  function rateSpecies(sp, ctx) {
    var reasons = [];
    var texOk = !ctx.tex || sp.tex.indexOf(ctx.tex) !== -1;
    var phOk = !ctx.ph || sp.ph.indexOf(ctx.ph) !== -1 || (!!ctx.phAlt && sp.ph.indexOf(ctx.phAlt) !== -1);
    // Espèces de sols humides : adaptées en sol lourd ; seulement « possibles » au point bas d'un tracé
    var wetOk = !sp.humide || ctx.wet || ctx.lowPoint;
    var wetCap = sp.humide && !ctx.wet && ctx.lowPoint;
    var vocs = state.vocations;
    var matches = vocs.filter(function (v) { return sp.voc.indexOf(v) !== -1; });
    var vocFit = vocs.length ? matches.length / vocs.length : 0;

    if (!texOk) reasons.push("ne convient pas à un sol " + GROUP_SHORT[ctx.tex]);
    if (!phOk) reasons.push("ne convient pas à un sol " + (ctx.ph === "neutre" ? "neutre" : ctx.ph));
    if (!wetOk) reasons.push("réservée aux sols frais à humides");
    if (wetCap) reasons.push("à réserver au point bas du tracé, si le sol y reste humide l’hiver");
    if (ctx.dry && sp.frais && !sp.sec) reasons.push("préfère un sol frais : la pente et la texture rendent ce sol plutôt séchant");

    var level;
    if (!texOk) level = 0;
    else if (!phOk || !wetOk) level = 1;
    else if (vocFit >= 0.5) level = 4;
    else if (vocFit > 0) level = 3;
    else level = 2;
    if (wetCap && level > 2) level = 2;
    if (sp.warn && level > 2) level--;
    if (texOk && phOk && wetOk && !matches.length) reasons.push("ne répond à aucune des vocations choisies");
    if (sp.warn) reasons.push(sp.warn);

    // Score fin pour départager les espèces d'un même niveau
    var score = level * 10 + matches.length * 2;
    if (vocs.indexOf("defensive") !== -1 && sp.epine) score += 1.5;
    if (vocs.indexOf("brisevent") !== -1 && (sp.persist || sp.marc)) score += 1;
    if (sp.frais && ctx.wet) score += 0.5;
    if (sp.sec) score += ctx.dry ? 1.5 : 0.3; // pente + sol léger : sol séchant ; sinon on anticipe des étés plus secs
    if (ctx.dry && sp.frais && !sp.sec) score -= 1;
    if (sp.pdl !== "haie") score -= 3; // hors liste régionale des essences de haie : proposée plus rarement

    return { sp: sp, level: level, score: score, matches: matches, reasons: reasons };
  }

  function projectContext() {
    var soil = effectiveSoil();
    return {
      tex: soil ? soil.cls.g : null,
      ph: soil ? phClass(soil.ph) : null,
      // Sol légèrement acide (5,5–6,5, cas le plus courant dans l'Ouest) : classé « neutre »,
      // mais les espèces de terre acide (châtaignier, bouleau, genêt…) y poussent très bien.
      phAlt: soil && soil.ph != null && soil.ph >= 5.5 && soil.ph < 6.5 ? "acide" : null,
      // Pente moyenne ≥ 5 % : l'eau ruisselle et s'écoule, le sol se ressuie vite.
      // Un sol lourd n'y reste pas engorgé ; un sol léger ou équilibré devient séchant.
      wet: !!(soil && soil.cls.g === "A") && !sloped(),
      dry: !!(soil && soil.cls.g !== "A") && sloped(),
      lowPoint: hasLowPoint()
    };
  }

  function rankAll(ctx) {
    var out = { H: [], M: [], A: [] };
    ESPECES.forEach(function (sp, i) {
      var r = rateSpecies(sp, ctx);
      r.i = i;
      out[sp.strate].push(r);
    });
    STRATES.forEach(function (s) {
      out[s].sort(function (a, b) { return b.score - a.score || a.i - b.i; });
    });
    return out;
  }

  // Sélection automatique : assez d'espèces pour la diversité, mais au moins 10 plants par espèce
  function autoSelect(ranked, counts) {
    var vocs = state.vocations;
    var wanted = {
      H: vocs.indexOf("ombre") !== -1 || vocs.indexOf("productive") !== -1 ? 4 : 3,
      M: 4,
      A: vocs.indexOf("defensive") !== -1 || vocs.indexOf("mellifere") !== -1 ? 8 : 6
    };
    var sel = { H: [], M: [], A: [] };
    STRATES.forEach(function (s) {
      if (!counts[s]) return;
      var n = Math.min(wanted[s], Math.max(1, Math.floor(counts[s] / MIN_PER_SPECIES)), counts[s]);
      var pool = ranked[s].filter(function (r) { return r.level >= 3; });
      if (pool.length < n) pool = ranked[s].filter(function (r) { return r.level >= 2; });
      if (pool.length < n) pool = ranked[s].slice();
      pool = pool.slice();
      var months = {};
      while (sel[s].length < n && pool.length) {
        pool.forEach(function (c) {
          var bonus = 0;
          if (vocs.indexOf("mellifere") !== -1) {
            (c.sp.fleur || []).forEach(function (m) { if (!months[m]) bonus += 0.4; });
          }
          c.pick = c.score + bonus;
        });
        pool.sort(function (a, b) { return b.pick - a.pick || a.i - b.i; });
        var pick = pool.shift();
        (pick.sp.fleur || []).forEach(function (m) { months[m] = true; });
        sel[s].push(pick.sp.id);
      }
    });
    return sel;
  }

  // Plants à commander : petite marge de chantier, total arrondi à la dizaine, 10 plants mini par espèce
  function orderQuantities(rows) {
    var planted = sum(rows.map(function (r) { return r.planted; }));
    if (!planted) return 0;
    var margin = Math.max(3, Math.ceil(planted * 0.02));
    var target = Math.ceil((planted + margin) / 10) * 10;
    var extras = apportion(target - planted, rows.map(function (r) { return r.planted; }));
    rows.forEach(function (r, i) { r.ordered = Math.max(MIN_PER_SPECIES, r.planted + extras[i]); });
    var total = sum(rows.map(function (r) { return r.ordered; }));
    var rounded = Math.ceil(total / 10) * 10;
    // Complète jusqu'à la dizaine en commençant par les espèces les plus plantées
    var order = rows.map(function (r, i) { return i; }).sort(function (a, b) { return rows[b].planted - rows[a].planted; });
    for (var k = 0; total < rounded; k++, total++) rows[order[k % order.length]].ordered++;
    return total;
  }

  // Place chaque espèce sur la haie en les répartissant régulièrement dans leur strate
  function assignSpecies(positions, rows) {
    STRATES.forEach(function (s) {
      var slots = positions.filter(function (p) { return p.strate === s; });
      var sps = rows.filter(function (r) { return r.sp.strate === s && r.planted > 0; });
      if (!sps.length) return;
      var N = slots.length, given = sps.map(function () { return 0; });
      var last = -1;
      slots.forEach(function (slot, k) {
        var best = -1, bestDef = -Infinity;
        sps.forEach(function (r, i) {
          if (given[i] >= r.planted) return;
          var def = r.planted * (k + 1) / N - given[i] - (i === last ? 0.5 : 0);
          if (def > bestDef) { bestDef = def; best = i; }
        });
        if (best < 0) best = 0;
        slot.sp = sps[best].sp;
        given[best]++;
        last = best;
      });
    });
  }

  function computePlan() {
    var pattern = buildPattern();
    var positions = listPositions(pattern, state.length);
    var counts = countByStrate(positions);
    var ctx = projectContext();
    var ranked = rankAll(ctx);

    if (state.selected && state.selectedFor !== optionsKey()) state.selected = null;
    var sel = state.selected || autoSelect(ranked, counts);
    // Une strate présente dans le motif doit avoir au moins une espèce
    STRATES.forEach(function (s) {
      sel[s] = sel[s].filter(function (id) { return BY_ID[id]; });
      if (counts[s] && !sel[s].length && ranked[s].length) sel[s] = [ranked[s][0].sp.id];
    });

    var rows = [];
    STRATES.forEach(function (s) {
      var ids = sel[s];
      var alloc = apportion(counts[s], ids.map(function () { return 1; }));
      ids.forEach(function (id, i) { rows.push({ sp: BY_ID[id], planted: alloc[i], ordered: 0 }); });
    });
    var ordered = orderQuantities(rows);
    assignSpecies(positions, rows);

    return {
      pattern: pattern, positions: positions, counts: counts, ctx: ctx, ranked: ranked,
      sel: sel, rows: rows, ordered: ordered
    };
  }

  // ------------------------------------------------------------------
  // Rendu : espèces
  // ------------------------------------------------------------------
  function renderSpecies(plan) {
    var soil = effectiveSoil();
    var intro = '<span class="haie-desk-only">' + (soil.isDefault ? "Texture par défaut en attendant SoilGrids : " : "Sol : ") +
      esc(soil.cls.fr.toLowerCase()) + ", " + { S: "léger", L: "équilibré", A: "lourd" }[soil.cls.g] +
      (soil.ph != null ? ", pH " + phText(soil.ph) : "") + ". </span>";
    intro += "<strong>" + nf0.format(plan.counts.total) + " plants à planter</strong> (1 plant par mètre" +
      (state.rangs === 2 ? " et par rang" : "") + ").";
    $("#species-intro").innerHTML = intro;

    $("#adapt-legend").innerHTML = '<span class="haie-adapt-title">Adaptation&nbsp;:</span>' + LEVELS.slice().reverse().map(function (l) {
      return '<span><span class="haie-adapt-bar" style="background:' + l.color + '"></span>' + l.label + "</span>";
    }).join("");

    var byId = {};
    plan.rows.forEach(function (r) { byId[r.sp.id] = r; });

    var html = [];
    STRATES.forEach(function (s) {
      if (!plan.counts[s]) return;
      var chosen = plan.sel[s].length;
      var per = chosen ? plan.counts[s] / chosen : 0;
      var warn = chosen && per < MIN_PER_SPECIES
        ? ' <span class="haie-group-warn">moins de ' + MIN_PER_SPECIES + " plants par espèce : commande arrondie à " + MIN_PER_SPECIES + "</span>"
        : "";
      html.push('<tr class="haie-group"><th colspan="4">' + STRATE_TITLES[s] + ' <span class="haie-group-meta">' +
        nf0.format(plan.counts[s]) + " plants · " + chosen + " espèce" + (chosen > 1 ? "s" : "") + " choisie" + (chosen > 1 ? "s" : "") + "</span>" + warn + "</th></tr>");

      // Espèces retenues d'abord, puis les autres (repliées), chacune dans l'ordre d'adaptation
      var selRanked = plan.ranked[s].filter(function (r) { return byId[r.sp.id]; });
      var others = plan.ranked[s].filter(function (r) { return !byId[r.sp.id]; });
      var open = !!state.expanded[s];
      selRanked.concat(others).forEach(function (r, idx) {
        if (idx === selRanked.length && others.length) {
          html.push('<tr class="haie-more"><td colspan="4"><button type="button" class="haie-more-btn" data-strate="' + s + '" aria-expanded="' + open + '">' +
            (open ? "Masquer les autres espèces possibles ▴" : "Voir les " + others.length + " autres espèces possibles ▾") + "</button></td></tr>");
        }
        var sp = r.sp, row = byId[sp.id], isSel = !!row;
        var lv = LEVELS[r.level];
        var lockLast = isSel && chosen <= 1;
        var full = !isSel && chosen >= plan.counts[s];
        var tags = VOC_ORDER.filter(function (v) { return sp.voc.indexOf(v) !== -1; }).map(function (v) {
          return '<span class="haie-tag' + (state.vocations.indexOf(v) !== -1 ? " is-match" : " is-extra") + '">' + VOC_LABELS[v] + "</span>";
        });
        if (sp.persist) tags.push('<span class="haie-tag is-extra">Persistante</span>');
        if (sp.marc) tags.push('<span class="haie-tag is-extra">Marcescente</span>');
        if (sp.epine) tags.push('<span class="haie-tag is-extra">Épineuse</span>');
        if (sp.frais) tags.push('<span class="haie-tag is-extra">Sol frais</span>');
        if (sp.sec) tags.push('<span class="haie-tag is-dry is-extra">Résiste à la sécheresse</span>');
        var title = r.reasons.length ? r.reasons.join(" ; ") : "Adaptée à votre sol et à vos vocations";
        html.push('<tr class="' + (isSel ? "is-selected" : "is-unselected") + '" style="--c:' + lv.color + '" title="' + esc(lv.label + " : " + title) + '"' + (!isSel && !open ? " hidden" : "") + ">" +
          '<td class="haie-col-check"><input type="checkbox" class="form-check-input" data-species="' + sp.id + '"' +
            (isSel ? " checked" : "") + (lockLast || full ? " disabled" : "") +
            ' aria-label="Choisir ' + esc(sp.nom) + '"' +
            (lockLast ? ' title="Gardez au moins une espèce dans cette strate"' : full ? ' title="Autant d’espèces que de plants dans cette strate"' : "") + "></td>" +
          "<td><strong>" + esc(sp.nom) + '</strong> <span class="latin">' + esc(sp.latin) + "</span>" +
            '<div class="small text-muted haie-desk-only">' + esc(sp.note) + "</div>" +
            (sp.warn ? '<div class="small haie-warn">' + esc(sp.warn) + "</div>" : "") +
            (r.level < 3 && r.reasons.length && r.reasons[0] !== sp.warn ? '<div class="small haie-adapt-why haie-desk-only" style="color:' + (lv.text || lv.color) + '">' + esc(lv.label + " : " + r.reasons[0]) + "</div>" : "") + "</td>" +
          '<td class="text-end">' + (isSel ? "<strong>" + row.ordered + '</strong><span class="haie-mobile-only"> plants</span>' : "—") + "</td>" +
          "<td>" + tags.join("") + "</td>" +
          "</tr>");
      });
    });
    $("#species-body").innerHTML = html.join("");

    // Fin de la recommandation : total commandé (arrondi), détaillé une seule fois dans le tableau
    var reserve = plan.ordered - plan.counts.total;
    $("#species-foot").innerHTML =
      '<tr class="haie-total"><th colspan="2">Total à commander</th><th class="text-end">' + nf0.format(plan.ordered) + "</th><th></th></tr>" +
      '<tr class="haie-order"><td colspan="4">' + nf0.format(plan.counts.total) + " plants à planter + " + nf0.format(reserve) +
        " de réserve" + '<span class="haie-desk-only"> (total arrondi à la dizaine, au moins ' + MIN_PER_SPECIES +
        " plants par espèce&nbsp;; la réserve sert sur le chantier&nbsp;: plants cassés, regarnissage…)</span>.</td></tr>";

    $all("#species-body .haie-more-btn").forEach(function (b) {
      b.addEventListener("click", function () {
        var s = b.getAttribute("data-strate");
        state.expanded[s] = !state.expanded[s];
        renderSpecies(plan);
      });
    });

    $all("#species-body input[data-species]").forEach(function (cb) {
      cb.addEventListener("change", function () {
        var sp = BY_ID[cb.getAttribute("data-species")];
        var sel = { H: plan.sel.H.slice(), M: plan.sel.M.slice(), A: plan.sel.A.slice() };
        var list = sel[sp.strate];
        var i = list.indexOf(sp.id);
        if (cb.checked && i === -1) list.push(sp.id);
        if (!cb.checked && i !== -1) list.splice(i, 1);
        state.selected = sel;
        state.selectedFor = optionsKey();
        state.selectedFromHash = false;
        renderPlan();
      });
    });
  }

  // ------------------------------------------------------------------
  // Rendu : schéma d'implantation
  // ------------------------------------------------------------------
  var MOBILE = window.matchMedia ? window.matchMedia("(max-width: 575.98px)") : { matches: false };

  function renderScheme(plan) {
    var pattern = plan.pattern;
    var excerpt = Math.min(pattern.module, state.length);
    var shown = plan.positions.filter(function (p) { return p.x < pattern.module - 1e-9 && p.x <= excerpt + 1e-9; });
    var two = !!pattern.rows[1];

    $("#scheme-text").innerHTML = '<p class="mb-0">Motif de ' + nf0.format(Math.ceil(excerpt)) + " m à répéter sur toute la haie" +
      (two ? ", 2 rangs à 1 m d’écart, en quinconce" : "") + "." +
      (pattern.defOnly ? '<span class="haie-desk-only"> Haie défensive&nbsp;: peu d’arbres, beaucoup d’arbustes épineux pour une haie basse et impénétrable.</span>' : "") + "</p>";

    var mod = pattern.module;
    var out = [];
    if (MOBILE.matches) {
      // Vertical : la haie descend, les noms sont écrits à l'horizontale de part et d'autre
      var py = 40, mt = 26, labelW = 122, gap = 48, pad = 4;
      var colX = two ? [pad + labelW + 16, pad + labelW + 16 + gap] : [pad + 44];
      var W = two ? colX[1] + 16 + labelW + pad : colX[0] + 16 + labelW + 40;
      var len = py * (mod - 1) + py / 2;
      var H = mt + len + 26;
      var midX = two ? (colX[0] + colX[1]) / 2 : colX[0] - 30;
      var wrap = function (name) {
        if (name.length <= 15 || name.indexOf(" ") === -1) return [name];
        var best = -1, words = name.split(" ");
        for (var i = 1; i < words.length; i++) {
          var cut = words.slice(0, i).join(" ").length;
          if (best < 0 || Math.abs(cut - name.length / 2) < Math.abs(best - name.length / 2)) best = cut;
        }
        return [name.slice(0, best), name.slice(best + 1)];
      };
      out.push('<svg class="is-vertical" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Schéma d’implantation sur ' + mod + ' mètres">');
      out.push('<rect x="' + (colX[0] - 20) + '" y="' + (mt - 18) + '" width="' + (colX[colX.length - 1] - colX[0] + 40) + '" height="' + (len + 36) + '" rx="10" fill="#efe9dc"/>');
      colX.forEach(function (x) {
        out.push('<line x1="' + x + '" x2="' + x + '" y1="' + (mt - 10) + '" y2="' + (mt + len + 10) + '" stroke="#d8cfbb" stroke-dasharray="4 4"/>');
      });
      for (var mm = 0; mm < mod; mm++) {
        if (mm % 2 === 0 || mm === mod - 1) {
          out.push('<text class="meter" x="' + midX + '" y="' + (mt + mm * py) + '" dominant-baseline="middle">' + mm + " m</text>");
        }
      }
      shown.forEach(function (p) {
        var x = colX[p.row], y = mt + p.x * py, r = STRATE_RADIUS[p.strate];
        out.push('<circle cx="' + x + '" cy="' + y.toFixed(1) + '" r="' + r + '" fill="' + STRATE_COLORS[p.strate] + '" stroke="#fff" stroke-width="2"><title>' +
          esc((p.sp ? p.sp.nom : "") + " · " + STRATE_LABELS[p.strate] + " · " + nf1.format(p.x) + " m") + "</title></circle>");
        var left = two && p.row === 0;
        var tx = left ? x - 17 : x + 17;
        var lines = wrap(p.sp ? p.sp.nom : "");
        out.push('<text class="species-label" x="' + tx + '" y="' + (y - (lines.length - 1) * 7).toFixed(1) + '" text-anchor="' + (left ? "end" : "start") + '" dominant-baseline="middle">' +
          lines.map(function (t, i) { return '<tspan x="' + tx + '" dy="' + (i ? 14 : 0) + '">' + esc(t) + "</tspan>"; }).join("") + "</text>");
      });
      out.push("</svg>");
    } else {
      var px = 64, ml = 40, mr = 110;
      var Wd = ml + mr + px * (mod - 1) + px / 2;
      var labelSpace = 135;
      var rowY = [labelSpace + 10];
      if (two) rowY.push(rowY[0] + 46);
      var Hd = rowY[rowY.length - 1] + (two ? labelSpace : 20) + 30;
      out.push('<svg viewBox="0 0 ' + Wd + " " + Hd + '" role="img" aria-label="Schéma d’implantation sur ' + mod + ' mètres">');
      var bandTop = rowY[0] - 22, bandBot = rowY[rowY.length - 1] + 22;
      out.push('<rect x="' + (ml - 16) + '" y="' + bandTop + '" width="' + (px * (mod - 1) + px / 2 + 32) + '" height="' + (bandBot - bandTop) + '" rx="10" fill="#efe9dc"/>');
      rowY.forEach(function (y) {
        out.push('<line x1="' + (ml - 10) + '" x2="' + (ml + px * (mod - 1) + px / 2 + 10) + '" y1="' + y + '" y2="' + y + '" stroke="#d8cfbb" stroke-dasharray="4 4"/>');
      });
      shown.forEach(function (p) {
        var x = ml + p.x * px, y = rowY[p.row];
        var r = STRATE_RADIUS[p.strate];
        out.push('<circle cx="' + x.toFixed(1) + '" cy="' + y + '" r="' + r + '" fill="' + STRATE_COLORS[p.strate] + '" stroke="#fff" stroke-width="2"><title>' +
          esc((p.sp ? p.sp.nom : "") + " · " + STRATE_LABELS[p.strate] + " · " + nf1.format(p.x) + " m") + "</title></circle>");
        var up = p.row === 0;
        var ty = up ? y - r - 6 : y + r + 6;
        out.push('<text class="species-label" x="' + x.toFixed(1) + '" y="' + ty.toFixed(1) + '" transform="rotate(' + (up ? -50 : 50) + " " + x.toFixed(1) + " " + ty.toFixed(1) + ')"' +
          ' text-anchor="start" dominant-baseline="middle">' + esc(p.sp ? p.sp.nom : "") + "</text>");
      });
      var ry = Hd - 12;
      out.push('<line x1="' + ml + '" x2="' + (ml + px * (mod - 1)) + '" y1="' + (ry - 12) + '" y2="' + (ry - 12) + '" stroke="#adb5bd"/>');
      for (var m = 0; m < mod; m++) {
        var x = ml + m * px;
        out.push('<line x1="' + x + '" x2="' + x + '" y1="' + (ry - 16) + '" y2="' + (ry - 8) + '" stroke="#adb5bd"/>');
        if (m % 2 === 0 || m === mod - 1) out.push('<text class="meter" x="' + x + '" y="' + (ry + 2) + '">' + m + " m</text>");
      }
      out.push("</svg>");
    }
    $("#scheme-svg").innerHTML = out.join("");

    $("#scheme-legend").innerHTML = STRATES.map(function (t) {
      var r = STRATE_RADIUS[t];
      return '<span><span class="haie-dot" style="width:' + r * 1.6 + "px;height:" + r * 1.6 + "px;background:" + STRATE_COLORS[t] + '"></span>' +
        STRATE_LABELS[t] + '<span class="haie-desk-only">' + (t === "H" ? " (arbre, 15–25 m)" : t === "M" ? " (cépée, 6–12 m)" : " (1–5 m)") + "</span></span>";
    }).join("") + '<span class="haie-desk-only"><span class="haie-dot" style="width:16px;height:10px;border-radius:3px;background:#efe9dc"></span>Paillage / bâche</span>';
  }

  // ------------------------------------------------------------------
  // Rendu : budget
  // ------------------------------------------------------------------
  function defaultPrices() {
    return {
      plant: [1, 2],
      manchon: state.protection === "chevreuil" ? [1.2, 2] : [0.4, 1],
      bambou: state.protection === "chevreuil" ? [0.4, 1] : [0.2, 0.6],
      bache: state.rangs === 2 ? [1.2, 2] : [0.7, 1.2]
    };
  }

  // Prestation complète Vraie Forêt, par plant planté (option du budget)
  var VRF_SERVICE_PRICE = 8.40;

  function renderBudget(plan) {
    var key = state.protection + "|" + state.rangs;
    if (!state.prices || state.prices.key !== key) {
      state.prices = { key: key, v: defaultPrices() };
    }
    var p = state.prices.v;
    var planted = plan.counts.total;
    var lines = [
      { k: "plant", label: "Plants (jeunes plants forestiers 40–90 cm), réserve comprise", qty: plan.ordered, unit: "plants" }
    ];
    if (state.protection !== "aucune") {
      lines.push({ k: "manchon", label: (state.protection === "chevreuil" ? "Manchons anti-chevreuil (120 cm)" : "Manchons anti-rongeurs (60 cm)") + ", réserve comprise", qty: plan.ordered, unit: "pièces" });
      lines.push({ k: "bambou", label: "Bambous" + (state.protection === "chevreuil" ? " (150 cm)" : "") + ", 2 par plant (un de chaque côté du manchon), réserve comprise", qty: plan.ordered * 2, unit: "pièces" });
    }
    lines.push({
      k: "bache",
      label: "Paillage (bâche biodégradable amidon, largeur " + (state.rangs === 2 ? "2 m" : "1,20 m") + ")",
      qty: Math.ceil(state.length),
      unit: "ml"
    });

    var tmin = 0, tmax = 0;
    var vrfQty = planted, vrfTotal = VRF_SERVICE_PRICE * vrfQty;
    if (state.vrfService) { tmin += vrfTotal; tmax += vrfTotal; }
    var vrfRow = '<tr class="haie-budget-service' + (state.vrfService ? "" : " is-off") + '"><td><label class="form-check mb-0">' +
      '<input type="checkbox" class="form-check-input" id="budget-vrf"' + (state.vrfService ? " checked" : "") + "> " +
      '<span class="form-check-label">Achats, logistique, plantation et suivi (3 ans) par Vraie Forêt <span class="text-muted haie-desk-only">(optionnel)</span></span></label></td>' +
      '<td class="text-end" data-label="Quantité">' + nf0.format(vrfQty) + " plants</td>" +
      '<td class="text-end" data-label="Prix unitaire">' + VRF_SERVICE_PRICE.toFixed(2).replace(".", ",") + " € / plant</td>" +
      '<td class="text-end haie-budget-sum" data-label="Total">' + (state.vrfService ? fmtRange(vrfTotal, vrfTotal) : "—") + "</td></tr>";
    $("#budget-body").innerHTML = lines.map(function (l) {
      var pr = p[l.k];
      tmin += pr[0] * l.qty;
      tmax += pr[1] * l.qty;
      return "<tr><td>" + esc(l.label) + ' <span class="haie-verify haie-desk-only">prix à vérifier</span></td><td class="text-end" data-label="Quantité">' + nf0.format(l.qty) + " " + l.unit + "</td>" +
        '<td class="text-end" data-label="Prix unitaire"><input type="number" step="0.05" min="0" class="form-control form-control-sm" data-price="' + l.k + '" data-i="0" value="' + pr[0].toFixed(2) + '" aria-label="Prix mini">' +
        ' – <input type="number" step="0.05" min="0" class="form-control form-control-sm" data-price="' + l.k + '" data-i="1" value="' + pr[1].toFixed(2) + '" aria-label="Prix maxi"> €</td>' +
        '<td class="text-end haie-budget-sum" data-label="Total">' + fmtRange(pr[0] * l.qty, pr[1] * l.qty) + "</td></tr>";
    }).join("") + vrfRow;
    $("#budget-total").textContent = fmtRange(tmin, tmax);

    $("#budget-vrf").addEventListener("change", function (e) {
      state.vrfService = e.target.checked;
      renderBudget(plan);
    });

    $all("#budget-body input[data-price]").forEach(function (inp) {
      inp.addEventListener("change", function () {
        var v = Number(inp.value);
        if (!isFinite(v) || v < 0) return;
        p[inp.getAttribute("data-price")][Number(inp.getAttribute("data-i"))] = v;
        renderBudget(plan);
      });
    });
  }

  // ------------------------------------------------------------------
  // Calendrier
  // ------------------------------------------------------------------
  var MONTHS = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];
  var MONTH_LETTERS = ["J", "F", "M", "A", "M", "J", "J", "A", "S", "O", "N", "D"];

  function renderCalendar() {
    // Calendrier fixe (année n = automne de préparation, n+1 = année qui suit la plantation)
    var now = new Date(), m = now.getMonth() + 1, day = now.getDate();
    // Message « pleine saison » du 15 novembre au 15 février
    var inSeason = (m === 11 && day >= 15) || m === 12 || m === 1 || (m === 2 && day <= 15);

    var phases = [
      { from: 0, to: 1, color: "#b08a5a", when: "Sept. – oct. (année n)", what: "Préparation du sol : décompactage, travail superficiel, apport de matière organique, pose de la bâche ou du paillage." },
      { from: 2, to: 6, color: "#1f6b3b", when: "Nov. (année n) – mars (n+1)", what: "Plantation, hors période de gel et sur sol ressuyé." },
      { from: 6, to: 9, color: "#69a77b", when: "Mars – juin (n+1)", what: "Reprise racinaire et débourrement." },
      { from: 9, to: 12, color: "#c9a24f", when: "Juin – sept. (n+1)", what: "Croissance : surveiller la sécheresse et dégager l’herbe autour des plants." },
      { from: 14, to: 14, color: "#7b5ea7", when: "Nov. (n+1)", what: "Taille de formation, un an après la plantation." }
    ];

    var head = '<div class="haie-cal-months">';
    for (var i = 0; i < 15; i++) {
      var mi = (8 + i) % 12;
      var isYear = i === 0 || mi === 0;
      head += '<span class="' + (isYear ? "is-year" : "") + '" title="' + MONTHS[mi] + (8 + i >= 12 ? " (n+1)" : " (n)") + '">' + MONTH_LETTERS[mi] + "</span>";
    }
    head += "</div>";

    var rows = phases.map(function (ph) {
      return '<div class="haie-cal-row"><span class="haie-cal-bar" style="grid-column:' + (ph.from + 1) + " / " + (ph.to + 2) + ";background:" + ph.color + '" title="' + esc(ph.when) + '"></span></div>';
    }).join("");

    var list = '<ul class="haie-cal-list">' + phases.map(function (ph) {
      return '<li><span class="haie-cal-swatch" style="background:' + ph.color + '"></span><span class="haie-cal-when">' + esc(ph.when) + "</span><span>" + esc(ph.what) + "</span></li>";
    }).join("") + "</ul>";

    var note = inSeason
      ? '<p class="small text-muted mt-2 mb-0">Nous sommes en pleine saison de plantation : si votre sol est déjà prêt, il est encore temps de planter avant fin mars. Sinon, visez l’automne prochain.</p>'
      : "";

    $("#calendar").innerHTML = head + rows + list + note;
  }

  // ------------------------------------------------------------------
  // Carte du résultat et synthèse
  // ------------------------------------------------------------------
  function renderResultMap() {
    if (!resultMap) {
      resultMap = L.map("result-map", { zoomControl: true, scrollWheelZoom: false });
      var bases = baseLayers();
      bases["Photographies aériennes"].addTo(resultMap);
      L.control.layers(bases, { "Cadastre (parcelles)": cadastreLayer() }, { position: "topright" }).addTo(resultMap);
      L.control.scale({ imperial: false, position: "bottomright" }).addTo(resultMap);
      resultLine = L.polyline([], { color: "#ffd84d", weight: 5 }).addTo(resultMap);
      resultMap._ends = L.layerGroup().addTo(resultMap);
    }
    resultLine.setLatLngs(state.points);
    resultMap._ends.clearLayers();
    L.circleMarker(state.points[0], { radius: 6, color: "#fff", weight: 2, fillColor: "#1f6b3b", fillOpacity: 1 })
      .bindTooltip("Départ (0 m)").addTo(resultMap._ends);
    L.circleMarker(state.points[state.points.length - 1], { radius: 6, color: "#fff", weight: 2, fillColor: "#b02a37", fillOpacity: 1 })
      .bindTooltip("Arrivée (" + fmtLength(state.length) + ")").addTo(resultMap._ends);
    setTimeout(function () {
      resultMap.invalidateSize();
      resultMap.fitBounds(resultLine.getBounds().pad(0.25), { maxZoom: 19 });
    }, 0);
  }

  function renderFacts(plan) {
    var facts = [
      ["Longueur", fmtLength(state.length)],
      ["Rangs", state.rangs === 2 ? "Double" : "Simple"],
      ["Plants à planter", nf0.format(plan.counts.total)],
      ["À commander", nf0.format(plan.ordered)]
    ];
    if (state.profile) facts.push(["Altitude", nf0.format((state.profile.min + state.profile.max) / 2) + " m"]);
    $("#facts").innerHTML = facts.map(function (f) { return "<div><dt>" + f[0] + "</dt><dd>" + f[1] + "</dd></div>"; }).join("");
  }

  function renderPlan() {
    var plan = computePlan();
    lastPlan = plan;
    renderFacts(plan);
    renderSpecies(plan);
    renderScheme(plan);
    renderBudget(plan);
    renderWetNote();
    updateHash();
  }

  function renderResult() {
    readOptions();
    startDataFetch();
    var vocs = state.vocations.map(function (v) { return VOC_LABELS[v].toLowerCase(); });
    $("#result-summary").textContent =
      "Haie " + joinFr(vocs) + " de " + fmtLength(state.length) + ", " +
      (state.rangs === 2 ? "double rang" : "simple rang") + ", " + PROTECTION_LABELS[state.protection].toLowerCase() + ".";

    renderResultMap();
    renderSoil();
    renderProfile();
    renderPlan();
    renderCalendar();

    var key = state.dataKey;
    state.soilPromise.then(function () {
      if (key !== state.dataKey || step !== 5) return;
      // Les données SoilGrids remplacent la texture par défaut : on repart de la sélection recommandée,
      // sauf si l'utilisateur a saisi sa texture ou ouvert un lien de projet avec ses espèces.
      if (state.soil && !state.manualTex && !state.selectedFromHash) state.selected = null;
      renderSoil();
      renderPlan();
    });
    state.profilePromise.then(function () {
      if (key !== state.dataKey || step !== 5) return;
      // La pente modifie le drainage, donc la sélection recommandée
      if (state.profile && !state.manualTex && !state.selectedFromHash) state.selected = null;
      renderProfile();
      renderPlan();
    });
  }

  // ------------------------------------------------------------------
  // Démarrage
  // ------------------------------------------------------------------
  function init() {
    if (typeof L === "undefined") {
      $("#draw-map").innerHTML = '<p class="p-3">La carte n’a pas pu être chargée. Vérifiez votre connexion puis rechargez la page.</p>';
      return;
    }
    initDrawMap();
    initSearch();
    initNav();
    initManualSoil();
    // Sur mobile, la correction de texture est repliée par défaut
    if (MOBILE.matches) $("#soil-manual").open = false;
    // Le schéma passe à la verticale sur petit écran
    var onMq = function () { if (lastPlan && step === 5) renderScheme(lastPlan); };
    if (MOBILE.addEventListener) MOBILE.addEventListener("change", onMq);
    else if (MOBILE.addListener) MOBILE.addListener(onMq);
    updateDrawUi();
    restoreFromHash();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
