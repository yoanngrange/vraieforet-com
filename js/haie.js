/*
 * Calculateur de haie — Vraie Forêt
 *
 * Tunnel en 5 étapes : tracé sur carte → simple/double rang → vocations → protection gibier → résultat.
 * Données externes (appelées depuis le navigateur, sans clé) :
 *   - Fonds de carte, géocodage et altimétrie : Géoplateforme IGN (data.geopf.fr)
 *   - Texture et pH du sol : SoilGrids v2 (ISRIC, rest.isric.org)
 * L'état du projet est conservé dans l'URL (#...) pour pouvoir partager ou rouvrir un résultat.
 */
(function () {
  "use strict";

  var ESPECES = window.HAIE_ESPECES || [];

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

  // ------------------------------------------------------------------
  // État
  // ------------------------------------------------------------------
  var VOC_LABELS = {
    defensive: "Défensive",
    ombre: "Ombre",
    brisevent: "Brise-vent",
    productive: "Productive",
    mellifere: "Mellifère"
  };
  var VOC_ORDER = ["defensive", "ombre", "brisevent", "productive", "mellifere"];
  var PROTECTION_LABELS = {
    aucune: "Sans protection",
    lapin: "Protection lapins / lièvres",
    chevreuil: "Protection chevreuils"
  };
  var STRATE_LABELS = { H: "Haut-jet", M: "Moyen-jet", A: "Arbuste" };
  var STRATE_PLURAL = { H: "hauts-jets", M: "moyens-jets", A: "arbustes" };
  var STRATE_COLORS = { H: "#1f6b3b", M: "#69a77b", A: "#c9a24f" };
  var STRATE_RADIUS = { H: 13, M: 9, A: 6 };

  var state = {
    points: [],          // [L.LatLng]
    finished: false,
    length: 0,
    rangs: 1,
    vocations: [],
    protection: "aucune",
    soil: null,          // { sand, silt, clay, ph, soc, cfvo, cls, manual }
    soilError: null,
    profile: null,       // { samples: [{d, z, lat, lng}], ... }
    profileError: null,
    dataKey: null,
    soilPromise: null,
    profilePromise: null,
    prices: null
  };

  var step = 1;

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
      $("#length-hint").textContent = "";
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
      updateHash();
      showStep(5);
    });

    $all("#stepper li").forEach(function (li) {
      li.addEventListener("click", function () {
        var s = Number(li.getAttribute("data-step"));
        if (s < step) showStep(s);
      });
    });

    $("#btn-print").addEventListener("click", function () { window.print(); });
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

    state.points = pts;
    state.finished = true;
    onGeometryChange();
    drawMap.fitBounds(L.latLngBounds(pts).pad(0.3));

    var r = params.r === "2" ? "2" : "1";
    $('input[name="rangs"][value="' + r + '"]').checked = true;
    var vocs = (params.v || "").split(",").filter(function (v) { return VOC_LABELS[v]; });
    $all('input[name="vocation"]').forEach(function (i) { i.checked = vocs.indexOf(i.value) !== -1; });
    var g = PROTECTION_LABELS[params.g] ? params.g : "aucune";
    $('input[name="protection"][value="' + g + '"]').checked = true;
    readOptions();
    updateHash();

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

  function fetchSoil(key) {
    var mp = midPoint(state.points);
    var url = "https://rest.isric.org/soilgrids/v2.0/properties/query?lon=" + mp.lng.toFixed(5) + "&lat=" + mp.lat.toFixed(5) +
      "&property=clay&property=sand&property=silt&property=phh2o&property=soc&property=cfvo" +
      "&depth=0-5cm&depth=5-15cm&depth=15-30cm&value=mean";

    function attempt(n) {
      return fetchJson(url, 40000).catch(function (e) {
        if (n > 0) return wait(2500).then(function () { return attempt(n - 1); });
        throw e;
      });
    }

    return attempt(1).then(function (data) {
      if (key !== state.dataKey) return;
      var weights = { "0-5cm": 5, "5-15cm": 10, "15-30cm": 15 };
      var out = {};
      ((data.properties && data.properties.layers) || []).forEach(function (layer) {
        var sum = 0, w = 0;
        layer.depths.forEach(function (d) {
          var v = d.values && d.values.mean;
          if (v === null || v === undefined) return;
          sum += v * (weights[d.label] || 0);
          w += weights[d.label] || 0;
        });
        var f = (layer.unit_measure && layer.unit_measure.d_factor) || 10;
        out[layer.name] = w ? sum / w / f : null;
      });
      if (out.clay == null || out.sand == null || out.silt == null) {
        throw new Error("nodata");
      }
      // clay/sand/silt sont en % après division (g/kg ÷ 10)
      var tot = out.clay + out.sand + out.silt;
      state.soil = {
        sand: out.sand / tot * 100,
        silt: out.silt / tot * 100,
        clay: out.clay / tot * 100,
        ph: out.phh2o,
        soc: out.soc,
        cfvo: out.cfvo,
        lat: mp.lat,
        lng: mp.lng,
        manual: false
      };
      state.soil.cls = classifyUSDA(state.soil.sand, state.soil.clay);
    }).catch(function (e) {
      if (key !== state.dataKey) return;
      state.soilError = e && e.message === "nodata"
        ? "SoilGrids n’a pas de donnée de sol à cet endroit (zone bâtie, eau ou hors couverture)."
        : "Le service SoilGrids ne répond pas pour le moment.";
    });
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
    return {
      samples: samples,
      min: min,
      max: max,
      up: up,
      down: down,
      total: total,
      meanSlope: total ? Math.abs(samples[samples.length - 1].z - samples[0].z) / total : 0,
      maxSlope: maxSlope,
      lowest: samples[minIdx]
    };
  }

  // ------------------------------------------------------------------
  // Triangle des textures USDA (12 classes)
  // Polygones exprimés en (sable %, argile %)
  // ------------------------------------------------------------------
  var USDA = [
    { id: "clay", fr: "Argile", en: "Clay", g: "A", color: "#c98b6b", poly: [[0, 100], [45, 55], [45, 40], [20, 40], [0, 60]] },
    { id: "silty-clay", fr: "Argile limoneuse", en: "Silty clay", g: "A", color: "#d9a184", poly: [[0, 60], [20, 40], [0, 40]] },
    { id: "sandy-clay", fr: "Argile sableuse", en: "Sandy clay", g: "A", color: "#d7967a", poly: [[45, 55], [65, 35], [45, 35]] },
    { id: "clay-loam", fr: "Loam argileux", en: "Clay loam", g: "A", color: "#e2b394", poly: [[20, 40], [45, 40], [45, 27], [20, 27]] },
    { id: "silty-clay-loam", fr: "Loam argilo-limoneux", en: "Silty clay loam", g: "A", color: "#e8bfa3", poly: [[0, 40], [20, 40], [20, 27], [0, 27]] },
    { id: "sandy-clay-loam", fr: "Loam argilo-sableux", en: "Sandy clay loam", g: "L", color: "#e7c08f", poly: [[45, 35], [65, 35], [80, 20], [52, 20], [45, 27]] },
    { id: "loam", fr: "Loam", en: "Loam", g: "L", color: "#cfc08a", poly: [[23, 27], [45, 27], [52, 20], [52, 7], [43, 7]] },
    { id: "silt-loam", fr: "Loam limoneux", en: "Silt loam", g: "L", color: "#bfc79a", poly: [[0, 27], [23, 27], [50, 0], [20, 0], [8, 12], [0, 12]] },
    { id: "silt", fr: "Limon", en: "Silt", g: "L", color: "#aebf9c", poly: [[0, 12], [8, 12], [20, 0], [0, 0]] },
    { id: "sandy-loam", fr: "Loam sableux", en: "Sandy loam", g: "S", color: "#efd59a", poly: [[43, 7], [52, 7], [52, 20], [80, 20], [85, 15], [70, 0], [50, 0]] },
    { id: "loamy-sand", fr: "Sable loameux", en: "Loamy sand", g: "S", color: "#f4e1ac", poly: [[70, 0], [85, 15], [90, 10], [85, 0]] },
    { id: "sand", fr: "Sable", en: "Sand", g: "S", color: "#f8ecc4", poly: [[85, 0], [90, 10], [100, 0]] }
  ];

  var GROUP_TEXT = {
    S: "Sol léger (sableux) : se réchauffe vite et se travaille facilement, mais retient peu l’eau. Paillage indispensable et arrosage la première année en cas de sécheresse.",
    L: "Sol équilibré (limoneux) : bonne réserve en eau, convient à la plupart des essences. Attention à la battance : un paillage protège la surface.",
    A: "Sol lourd (argileux) : riche et bonne réserve en eau, mais collant l’hiver et fissuré l’été. Ne plantez pas sur sol détrempé, décompactez à l’automne."
  };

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
      out.push('<polygon class="zone' + (active ? " is-active" : "") + '" points="' + pts + '" fill="' + c.color + '"><title>' + esc(c.fr + " (" + c.en + ")") + "</title></polygon>");
    });
    // Étiquettes (positions ajustées à la main pour la lisibilité)
    var labelPos = {
      "clay": [22, 62], "silty-clay": [7, 47], "sandy-clay": [52, 41], "clay-loam": [32, 33],
      "silty-clay-loam": [9, 33], "sandy-clay-loam": [60, 26], "loam": [41, 17], "silt-loam": [22, 13],
      "silt": [6, 4], "sandy-loam": [63, 9], "loamy-sand": [83, 5], "sand": [93, 2]
    };
    USDA.forEach(function (c) {
      var lp = labelPos[c.id], q = xy(lp[0], lp[1]);
      var words = c.fr.split(" ");
      if (c.id === "loamy-sand" || c.id === "sand") words = [c.fr];
      var small = c.id === "loamy-sand" || c.id === "sand" || c.id === "silt";
      out.push('<text class="zone-label" x="' + q[0].toFixed(1) + '" y="' + q[1].toFixed(1) + '"' + (small ? ' style="font-size:6.5px"' : "") + ">");
      if (c.id === "loamy-sand") {
        out.push('<tspan x="' + q[0].toFixed(1) + '" dy="0">Sable</tspan><tspan x="' + q[0].toFixed(1) + '" dy="7">loam.</tspan>');
      } else if (words.length > 1 && !small) {
        words.forEach(function (w, i) {
          out.push('<tspan x="' + q[0].toFixed(1) + '" dy="' + (i === 0 ? 0 : 9) + '">' + esc(w) + "</tspan>");
        });
      } else {
        out.push(esc(c.fr));
      }
      out.push("</text>");
    });
    // Graduations
    for (var t = 20; t <= 80; t += 20) {
      var a = xy(100 - t, t); // bord gauche : argile
      out.push('<text class="axis-tick" x="' + (a[0] - 4).toFixed(1) + '" y="' + (a[1] + 2).toFixed(1) + '" text-anchor="end">' + t + "</text>");
      var b = xy(0, 100 - t); // bord droit : limon
      out.push('<text class="axis-tick" x="' + (b[0] + 4).toFixed(1) + '" y="' + (b[1] + 2).toFixed(1) + '">' + t + "</text>");
      var c2 = xy(t, 0); // bas : sable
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
    var s = state.soil;

    if (!s && !state.soilError) {
      status.className = "haie-status";
      status.textContent = "Analyse du sol en cours (SoilGrids)…";
      tri.innerHTML = triangleSvg(null);
      det.innerHTML = "";
      return;
    }
    if (!s) {
      status.className = "haie-status is-error";
      status.textContent = state.soilError + " Indiquez votre texture ci-dessous si vous la connaissez ; en attendant, les essences sont choisies parmi celles qui tolèrent la plupart des sols.";
      tri.innerHTML = triangleSvg(null);
      det.innerHTML = "";
      $("#soil-manual").open = true;
      return;
    }

    status.className = "haie-status";
    status.textContent = "";
    tri.innerHTML = triangleSvg(s);

    var bars = [
      ["Sable", s.sand, "#e4c27a"],
      ["Limon", s.silt, "#9fb88c"],
      ["Argile", s.clay, "#c98b6b"]
    ].map(function (b) {
      return "<span>" + b[0] + '</span><span class="haie-soil-bar"><span style="width:' + b[1].toFixed(1) + "%;background:" + b[2] + '"></span></span><strong>' + nf0.format(b[1]) + " %</strong>";
    }).join("");

    var extra = [];
    if (s.ph != null) extra.push("pH " + nf1.format(s.ph) + " (" + phText(s.ph) + ")");
    if (s.soc != null) extra.push("carbone organique ≈ " + nf0.format(s.soc) + " g/kg");
    if (s.cfvo != null && s.cfvo >= 1) extra.push("cailloux ≈ " + nf0.format(s.cfvo) + " %");

    det.innerHTML =
      '<p class="haie-soil-class">' + esc(s.cls.fr) + ' <span class="small text-muted">(' + esc(s.cls.en) + ")</span></p>" +
      '<div class="haie-soil-bars">' + bars + "</div>" +
      (extra.length ? '<p class="small mb-2">' + esc(extra.join(" · ")) + "</p>" : "") +
      '<p class="small mb-1">' + esc(GROUP_TEXT[s.cls.g]) + "</p>" +
      '<p class="small text-muted mb-0">' + (s.manual
        ? "Texture saisie par vous."
        : "Moyenne 0–30 cm estimée par SoilGrids au milieu du tracé (maille 250 m).") + "</p>";

    $("#manual-sand").value = Math.round(s.sand);
    $("#manual-clay").value = Math.round(s.clay);
    if (s.ph != null) $("#manual-ph").value = s.ph.toFixed(1);
  }

  function initManualSoil() {
    $("#btn-manual-soil").addEventListener("click", function () {
      var sand = Number($("#manual-sand").value), clay = Number($("#manual-clay").value);
      var phv = $("#manual-ph").value === "" ? null : Number($("#manual-ph").value);
      if (!isFinite(sand) || !isFinite(clay) || sand < 0 || clay < 0 || sand + clay > 100) {
        alert("Sable + argile doivent faire au plus 100 %.");
        return;
      }
      var prev = state.soil || {};
      state.soil = {
        sand: sand, clay: clay, silt: 100 - sand - clay,
        ph: phv != null && isFinite(phv) ? phv : (prev.ph != null ? prev.ph : null),
        soc: prev.soc, cfvo: prev.cfvo, manual: true
      };
      state.soil.cls = classifyUSDA(sand, clay);
      state.soilError = null;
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

    var g = [];
    var ys = niceStep(y1 - y0, 4);
    for (var z = Math.ceil(y0 / ys) * ys; z <= y1; z += ys) {
      g.push('<line x1="' + ml + '" x2="' + (W - mr) + '" y1="' + Y(z).toFixed(1) + '" y2="' + Y(z).toFixed(1) + '"/>');
      g.push('<text class="tick" x="' + (ml - 6) + '" y="' + (Y(z) + 4).toFixed(1) + '" text-anchor="end">' + nf0.format(z) + " m</text>");
    }
    var xs = niceStep(total, 6);
    for (var d = 0; d <= total + 0.001; d += xs) {
      g.push('<text class="tick" x="' + X(d).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle">' + fmtLength(d) + "</text>");
    }

    var low = pr.lowest;
    chart.innerHTML =
      '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Profil altimétrique du tracé">' +
      '<defs><linearGradient id="pf" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#69a77b" stop-opacity="0.55"/><stop offset="1" stop-color="#69a77b" stop-opacity="0.05"/></linearGradient></defs>' +
      '<g class="grid">' + g.filter(function (s) { return s.indexOf("<line") === 0; }).join("") + "</g>" +
      g.filter(function (s) { return s.indexOf("<text") === 0; }).join("") +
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
    var html = '<div class="haie-profile-stats">' +
      "<span>Altitude&nbsp;: <strong>" + nf0.format(pr.min) + " à " + nf0.format(pr.max) + "&nbsp;m</strong></span>" +
      "<span>Dénivelé&nbsp;: <strong>+" + nf0.format(pr.up) + "&nbsp;m / −" + nf0.format(pr.down) + "&nbsp;m</strong></span>" +
      "<span>Pente maxi&nbsp;: <strong>" + pct(pr.maxSlope) + "</strong></span>" +
      "</div>";
    var tips = [];
    if (pr.maxSlope > 0.15) {
      tips.push("Pente forte sur une partie du tracé : fixez bien le paillage, plantez en petites cuvettes et évitez de travailler le sol dans le sens de la pente.");
    } else if (pr.maxSlope > 0.05) {
      tips.push("Pente modérée : une haie perpendiculaire à la pente freine le ruissellement et retient la terre ; dans le sens de la pente, elle joue moins ce rôle.");
    } else {
      tips.push("Terrain plutôt plat.");
    }
    if (pr.max - pr.min > 1.5) {
      tips.push("Le point bas (point bleu, à " + fmtLength(low.d) + " du départ) peut rester humide l’hiver : réservez-y les essences qui supportent l’humidité (aulne, saules, viorne obier, bourdaine).");
    }
    notes.innerHTML = html + '<p class="mb-0">' + esc(tips.join(" ")) + "</p>";

    renderFacts();
  }

  // ------------------------------------------------------------------
  // Schéma d'implantation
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
    return { module: 12, spacing: 1, rowGap: 1, rows: rows, defOnly: defOnly };
  }

  function countPlants(pattern, length) {
    var c = { H: 0, M: 0, A: 0 };
    pattern.rows.forEach(function (row) {
      if (length < row.offset) return;
      var n = Math.floor((length - row.offset) / pattern.spacing + 1e-9) + 1;
      for (var i = 0; i < n; i++) c[row.slots[i % pattern.module]]++;
    });
    c.total = c.H + c.M + c.A;
    return c;
  }

  function listPositions(slots, type, offset) {
    var pos = [];
    slots.forEach(function (s, i) { if (s === type) pos.push(nf1.format(i + offset)); });
    return pos;
  }

  function joinFr(arr) {
    if (arr.length <= 1) return arr.join("");
    return arr.slice(0, -1).join(", ") + " et " + arr[arr.length - 1];
  }

  function describeRow(row) {
    var parts = [];
    ["H", "M", "A"].forEach(function (t) {
      var pos = listPositions(row.slots, t, row.offset);
      if (!pos.length) return;
      var label = pos.length > 1 ? STRATE_PLURAL[t] : STRATE_LABELS[t].toLowerCase();
      if (t === "A" && pos.length > 4) {
        parts.push(pos.length + " " + label + " dans les intervalles");
      } else if (t === "A") {
        parts.push(pos.length + " " + label + " dans les trous (à " + joinFr(pos) + " m)");
      } else if (t === "M" && pos.length >= 5) {
        parts.push(pos.length + " " + label + " tous les 2 m (à " + joinFr(pos) + " m)");
      } else {
        parts.push(pos.length + " " + label + " à " + joinFr(pos) + " m");
      }
    });
    return joinFr(parts);
  }

  function renderScheme(pattern, counts) {
    var mod = pattern.module;
    var txt = "Sur " + mod + " mètres, plants espacés de 1 m&nbsp;: " + esc(describeRow(pattern.rows[0])) + ".";
    if (pattern.rows[1]) {
      txt += " Second rang à 1 m du premier, décalé de 50 cm (quinconce)&nbsp;: " + esc(describeRow(pattern.rows[1])) + ".";
    }
    txt += " Ce motif se répète sur toute la longueur, soit <strong>" + nf0.format(counts.total) + " plants</strong> pour " +
      fmtLength(state.length) + " (" + counts.H + " " + STRATE_PLURAL.H + ", " + counts.M + " " + STRATE_PLURAL.M + ", " + counts.A + " " + STRATE_PLURAL.A + ").";
    if (pattern.defOnly) txt += " Haie défensive : peu d’arbres, beaucoup d’arbustes épineux pour une haie basse et impénétrable.";
    $("#scheme-text").innerHTML = txt;

    var px = 62, ml = 30, W = ml * 2 + px * mod, rowY = [52], H = 104;
    if (pattern.rows[1]) { rowY.push(52 + 46); H = 150; }
    var s = ['<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Schéma d’implantation sur ' + mod + ' mètres">'];
    // Bande de paillage
    var bandTop = rowY[0] - 22, bandBot = rowY[rowY.length - 1] + 22;
    s.push('<rect x="' + (ml - 14) + '" y="' + bandTop + '" width="' + (px * mod + 28) + '" height="' + (bandBot - bandTop) + '" rx="10" fill="#efe9dc"/>');
    pattern.rows.forEach(function (row, ri) {
      var y = rowY[ri];
      s.push('<line x1="' + (ml - 10) + '" x2="' + (ml + px * mod + 10) + '" y1="' + y + '" y2="' + y + '" stroke="#d8cfbb" stroke-dasharray="4 4"/>');
      row.slots.forEach(function (t, i) {
        var x = ml + (i + row.offset) * px;
        s.push('<circle cx="' + x.toFixed(1) + '" cy="' + y + '" r="' + STRATE_RADIUS[t] + '" fill="' + STRATE_COLORS[t] + '" stroke="#fff" stroke-width="2"><title>' +
          STRATE_LABELS[t] + " · " + nf1.format(i + row.offset) + " m</title></circle>");
      });
    });
    // Règle
    var ry = H - 14;
    s.push('<line x1="' + ml + '" x2="' + (ml + px * mod) + '" y1="' + (ry - 10) + '" y2="' + (ry - 10) + '" stroke="#adb5bd"/>');
    for (var m = 0; m <= mod; m++) {
      var x = ml + m * px;
      s.push('<line x1="' + x + '" x2="' + x + '" y1="' + (ry - 14) + '" y2="' + (ry - 6) + '" stroke="#adb5bd"/>');
      if (m % 2 === 0) s.push('<text class="meter" x="' + x + '" y="' + (ry + 4) + '">' + m + " m</text>");
    }
    s.push("</svg>");
    $("#scheme-svg").innerHTML = s.join("");

    $("#scheme-legend").innerHTML = ["H", "M", "A"].map(function (t) {
      var r = STRATE_RADIUS[t];
      return '<span><span class="haie-dot" style="width:' + r * 1.6 + "px;height:" + r * 1.6 + "px;background:" + STRATE_COLORS[t] + '"></span>' +
        STRATE_LABELS[t] + (t === "H" ? " (arbre, 15–25 m)" : t === "M" ? " (cépée, 6–12 m)" : " (1–5 m)") + "</span>";
    }).join("") + '<span><span class="haie-dot" style="width:16px;height:10px;border-radius:3px;background:#efe9dc"></span>Paillage / bâche</span>';
  }

  // ------------------------------------------------------------------
  // Sélection des essences
  // ------------------------------------------------------------------
  function selectSpecies(counts) {
    var soil = state.soil;
    var tex = soil && soil.cls ? soil.cls.g : null;
    var ph = soil ? phClass(soil.ph) : null;
    var vocs = state.vocations;
    var lowWet = state.profile && state.profile.max - state.profile.min > 1.5;

    function compatible(sp, strict) {
      if (strict >= 1 && tex && sp.tex.indexOf(tex) === -1) return false;
      if (strict >= 2 && ph && sp.ph.indexOf(ph) === -1) return false;
      return true;
    }

    function score(sp) {
      var sc = 0;
      vocs.forEach(function (v) { if (sp.voc.indexOf(v) !== -1) sc += 2; });
      if (vocs.indexOf("defensive") !== -1 && sp.epine) sc += 1.5;
      if (vocs.indexOf("brisevent") !== -1 && sp.persist) sc += 1;
      // Essences de sols humides : seulement si le sol est lourd ou s'il y a un point bas
      if (sp.id === "aulne" || sp.id === "saule-roux") sc += (tex === "A" || lowWet) ? 0 : -3;
      if (sp.frais && tex === "A") sc += 0.5;
      return sc;
    }

    var wanted = {
      H: vocs.indexOf("ombre") !== -1 || vocs.indexOf("productive") !== -1 ? 4 : 3,
      M: 4,
      A: vocs.indexOf("defensive") !== -1 || vocs.indexOf("mellifere") !== -1 ? 8 : 6
    };

    var selection = [];
    ["H", "M", "A"].forEach(function (strate) {
      var n = Math.min(wanted[strate], counts[strate]);
      if (!n) return;
      var pool = [];
      for (var strict = 2; strict >= 0 && pool.length < Math.min(n, 2); strict--) {
        pool = ESPECES.filter(function (sp) { return sp.strate === strate && compatible(sp, strict); });
      }
      pool = pool.map(function (sp, i) { return { sp: sp, sc: score(sp), i: i }; });

      // Choix glouton : meilleur score, avec bonus pour les mois de floraison pas encore couverts (mellifère)
      var chosen = [], months = {};
      while (chosen.length < n && pool.length) {
        pool.forEach(function (c) {
          var bonus = 0;
          if (vocs.indexOf("mellifere") !== -1) {
            (c.sp.fleur || []).forEach(function (m) { if (!months[m]) bonus += 0.4; });
          }
          c.total = c.sc + bonus;
        });
        pool.sort(function (a, b) { return b.total - a.total || a.i - b.i; });
        var pick = pool.shift();
        (pick.sp.fleur || []).forEach(function (m) { months[m] = true; });
        chosen.push(pick);
      }

      // Répartition des plants de la strate (méthode des plus forts restes, pondérée par le score)
      var weights = chosen.map(function (c) { return Math.max(1, c.sc + 1); });
      var wsum = weights.reduce(function (a, b) { return a + b; }, 0);
      var raw = weights.map(function (w) { return w / wsum * counts[strate]; });
      var alloc = raw.map(Math.floor);
      var left = counts[strate] - alloc.reduce(function (a, b) { return a + b; }, 0);
      raw.map(function (r, i) { return { i: i, f: r - Math.floor(r) }; })
        .sort(function (a, b) { return b.f - a.f; })
        .slice(0, left)
        .forEach(function (o) { alloc[o.i]++; });
      chosen.forEach(function (c, i) {
        if (alloc[i] > 0) selection.push({ sp: c.sp, n: alloc[i] });
      });
    });
    return { list: selection, tex: tex, ph: ph };
  }

  function renderSpecies(counts) {
    var sel = selectSpecies(counts);
    var intro;
    if (state.soil) {
      intro = "Essences locales adaptées à un sol " + state.soil.cls.fr.toLowerCase() +
        (sel.ph ? " " + (sel.ph === "neutre" ? "au pH neutre" : sel.ph) : "") +
        ", classées selon vos vocations. " + ESPECES.length + " essences étudiées, " + sel.list.length + " retenues.";
    } else {
      intro = "Sélection provisoire en attendant les données de sol.";
    }
    $("#species-intro").textContent = intro;

    $("#species-body").innerHTML = sel.list.map(function (row) {
      var sp = row.sp;
      var tags = VOC_ORDER.filter(function (v) { return sp.voc.indexOf(v) !== -1; }).map(function (v) {
        return '<span class="haie-tag' + (state.vocations.indexOf(v) !== -1 ? " is-match" : "") + '">' + VOC_LABELS[v] + "</span>";
      });
      if (sp.persist) tags.push('<span class="haie-tag">Feuillage l’hiver</span>');
      return "<tr>" +
        "<td><strong>" + esc(sp.nom) + '</strong> <span class="latin">' + esc(sp.latin) + '</span><div class="small text-muted">' + esc(sp.note) + "</div></td>" +
        '<td><span class="haie-strate"><span class="haie-dot" style="width:10px;height:10px;background:' + STRATE_COLORS[sp.strate] + '"></span> ' + STRATE_LABELS[sp.strate] + "</span></td>" +
        '<td class="text-end"><strong>' + row.n + "</strong></td>" +
        "<td>" + tags.join("") + "</td>" +
        "</tr>";
    }).join("");
  }

  // ------------------------------------------------------------------
  // Budget indicatif
  // ------------------------------------------------------------------
  function defaultPrices() {
    var p = {
      plant: [1, 2],
      manchon: state.protection === "chevreuil" ? [1.2, 2] : [0.4, 1],
      tuteur: state.protection === "chevreuil" ? [0.8, 1.5] : [0.2, 0.6],
      bache: state.rangs === 2 ? [1.2, 2] : [0.7, 1.2]
    };
    return p;
  }

  function renderBudget(counts) {
    var key = state.protection + "|" + state.rangs;
    if (!state.prices || state.prices.key !== key) {
      state.prices = { key: key, v: defaultPrices() };
    }
    var p = state.prices.v;
    var lines = [
      { k: "plant", label: "Plants (jeunes plants forestiers 40–90 cm)", qty: counts.total, unit: "plant" }
    ];
    if (state.protection !== "aucune") {
      lines.push({ k: "manchon", label: state.protection === "chevreuil" ? "Manchons anti-chevreuil (120 cm)" : "Manchons anti-rongeurs (60 cm)", qty: counts.total, unit: "pièce", verify: true });
      lines.push({ k: "tuteur", label: state.protection === "chevreuil" ? "Tuteurs (piquet châtaignier)" : "Tuteurs (bambou)", qty: counts.total, unit: "pièce", verify: true });
    }
    lines.push({
      k: "bache",
      label: "Bâche biodégradable amidon (" + (state.rangs === 2 ? "largeur 2 m" : "largeur 1,20 m") + ")",
      qty: Math.ceil(state.length),
      unit: "ml",
      verify: true
    });

    var tmin = 0, tmax = 0;
    $("#budget-body").innerHTML = lines.map(function (l) {
      var pr = p[l.k];
      tmin += pr[0] * l.qty;
      tmax += pr[1] * l.qty;
      return "<tr><td>" + esc(l.label) + (l.verify ? ' <span class="haie-verify">prix à vérifier</span>' : "") + '</td><td class="text-end">' + nf0.format(l.qty) + " " + l.unit + "</td>" +
        '<td class="text-end"><input type="number" step="0.05" min="0" class="form-control form-control-sm" data-price="' + l.k + '" data-i="0" value="' + pr[0].toFixed(2) + '" aria-label="Prix mini">' +
        ' – <input type="number" step="0.05" min="0" class="form-control form-control-sm" data-price="' + l.k + '" data-i="1" value="' + pr[1].toFixed(2) + '" aria-label="Prix maxi"> €</td>' +
        '<td class="text-end">' + fmtRange(pr[0] * l.qty, pr[1] * l.qty) + "</td></tr>";
    }).join("");
    $("#budget-total").textContent = fmtRange(tmin, tmax);

    $all("#budget-body input[data-price]").forEach(function (inp) {
      inp.addEventListener("change", function () {
        var v = Number(inp.value);
        if (!isFinite(v) || v < 0) return;
        p[inp.getAttribute("data-price")][Number(inp.getAttribute("data-i"))] = v;
        renderBudget(counts);
      });
    });
  }

  // ------------------------------------------------------------------
  // Calendrier
  // ------------------------------------------------------------------
  var MONTHS = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];
  var MONTH_LETTERS = ["J", "F", "M", "A", "M", "J", "J", "A", "S", "O", "N", "D"];

  function renderCalendar() {
    var now = new Date(), m = now.getMonth() + 1, y = now.getFullYear();
    // Saison en cours : de septembre à mars ; sinon, la prochaine qui démarre en septembre
    var Y = m >= 9 ? y : (m <= 3 ? y - 1 : y);
    var inSeason = m >= 11 || m <= 3;

    var phases = [
      { from: 0, to: 1, color: "#b08a5a", when: "Sept. – oct. " + Y, what: "Préparation du sol : décompactage, travail superficiel, pose de la bâche ou du paillage." },
      { from: 2, to: 6, color: "#1f6b3b", when: "Nov. " + Y + " – mars " + (Y + 1), what: "Plantation, hors période de gel et sur sol ressuyé." },
      { from: 6, to: 9, color: "#69a77b", when: "Mars – juin " + (Y + 1), what: "Reprise racinaire et débourrement." },
      { from: 9, to: 12, color: "#c9a24f", when: "Juin – sept. " + (Y + 1), what: "Croissance : surveiller la sécheresse et dégager l’herbe autour des plants." },
      { from: 14, to: 14, color: "#7b5ea7", when: "Nov. " + (Y + 1), what: "Taille de formation, un an après la plantation." }
    ];

    var head = '<div class="haie-cal-months">';
    for (var i = 0; i < 15; i++) {
      var mi = (8 + i) % 12;
      var isYear = i === 0 || mi === 0;
      head += '<span class="' + (isYear ? "is-year" : "") + '" title="' + MONTHS[mi] + " " + (Y + (8 + i >= 12 ? 1 : 0)) + '">' + MONTH_LETTERS[mi] + "</span>";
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

  function renderFacts() {
    var counts = countPlants(buildPattern(), state.length);
    var facts = [
      ["Longueur", fmtLength(state.length)],
      ["Rangs", state.rangs === 2 ? "Double" : "Simple"],
      ["Plants", nf0.format(counts.total)]
    ];
    if (state.profile) facts.push(["Altitude", nf0.format((state.profile.min + state.profile.max) / 2) + " m"]);
    $("#facts").innerHTML = facts.map(function (f) { return "<div><dt>" + f[0] + "</dt><dd>" + f[1] + "</dd></div>"; }).join("");
  }

  function renderPlan() {
    var pattern = buildPattern();
    var counts = countPlants(pattern, state.length);
    renderFacts();
    renderScheme(pattern, counts);
    renderSpecies(counts);
    renderBudget(counts);
    updateMailLink(counts);
  }

  function updateMailLink(counts) {
    var vocs = state.vocations.map(function (v) { return VOC_LABELS[v]; }).join(", ");
    var lines = [
      "Bonjour,",
      "",
      "Voici mon projet de haie préparé avec le calculateur Vraie Forêt :",
      "- Longueur : " + fmtLength(state.length).replace(/ /g, " "),
      "- " + (state.rangs === 2 ? "Double rang" : "Simple rang") + ", environ " + counts.total + " plants",
      "- Vocation : " + vocs,
      "- " + PROTECTION_LABELS[state.protection]
    ];
    if (state.soil) lines.push("- Sol estimé : " + state.soil.cls.fr + (state.soil.ph != null ? ", pH " + state.soil.ph.toFixed(1) : ""));
    lines.push("", "Lien vers le projet : " + location.href, "", "Commune / adresse : ", "Mes questions : ", "");
    $("#btn-mail").href = "mailto:vraie.foret@gmail.com?subject=" +
      encodeURIComponent("Projet de haie – " + fmtLength(state.length).replace(/ /g, " ")) +
      "&body=" + encodeURIComponent(lines.join("\n"));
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
      renderSoil();
      renderPlan();
    });
    state.profilePromise.then(function () {
      if (key !== state.dataKey || step !== 5) return;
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
    updateDrawUi();
    restoreFromHash();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
