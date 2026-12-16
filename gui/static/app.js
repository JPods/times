/**
 * app.js — MeshMobility main application
 * Initialises the Leaflet map, loads/saves networks, coordinates modules.
 */

"use strict";

// ── IndexedDB directory handle persistence ──────────────────────────────────
// Stores the last-used directory handle so Save/Open dialogs remember location
// across page reloads. FileSystemDirectoryHandle survives structured clone into IDB.

const _IDB_NAME  = "mm_file_handles";
const _IDB_STORE = "handles";

function _openHandleDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(_IDB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(_IDB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror   = () => reject(req.error);
  });
}

async function storeFileHandle(key, handle) {
  try {
    const db = await _openHandleDB();
    const tx = db.transaction(_IDB_STORE, "readwrite");
    tx.objectStore(_IDB_STORE).put(handle, key);
    await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = rej; });
    db.close();
  } catch (_) { /* silent — persistence is best-effort */ }
}

async function getFileHandle(key) {
  try {
    const db = await _openHandleDB();
    const tx = db.transaction(_IDB_STORE, "readonly");
    const req = tx.objectStore(_IDB_STORE).get(key);
    const handle = await new Promise((res, rej) => {
      req.onsuccess = () => res(req.result);
      req.onerror   = () => rej(req.error);
    });
    db.close();
    if (!handle) return null;
    // Re-verify permission — user may have revoked since last session
    // "read" is sufficient for startIn — the picker just needs the directory location
    const perm = await handle.requestPermission({ mode: "read" });
    return perm === "granted" ? handle : null;
  } catch (_) { return null; }
}

// Restore on page load — stored in App._lastDir once App is defined (see below)
let _restoredDirHandle = null;
getFileHandle("lastDir").then(h => {
  _restoredDirHandle = h;
  if (typeof App !== "undefined") App._lastDir = h;
});

// ── Map setup ────────────────────────────────────────────────────────────────

const TILES = {
  osm: {
    url: "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
    attr: '&copy; <a href="https://openstreetmap.org">OpenStreetMap</a>',
    maxZoom: 19,
  },
  satellite: {
    url: "https://mt1.google.com/vt/lyrs=s&x={x}&y={y}&z={z}",
    attr: "&copy; Google",
    maxZoom: 21,
  },
  topo: {
    url: "https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png",
    attr: '&copy; <a href="https://opentopomap.org">OpenTopoMap</a>',
    maxZoom: 17,
  },
  dark: {
    url: "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png",
    attr: '&copy; <a href="https://carto.com">CARTO</a>',
    maxZoom: 19,
  },
};

// Restore saved view, or fall back to default
const _savedView = (() => {
  try { return JSON.parse(localStorage.getItem("rt_map_view")); } catch { return null; }
})();
const map = L.map("map", { zoomControl: true, keyboard: false }).setView(
  _savedView ? [_savedView.lat, _savedView.lng] : [36.154, -95.993],
  _savedView ? _savedView.zoom : 12
);
// Walk radius circle — 0.75 mi (15-min walk) follows cursor. Toggle with key 9.
// Walk (0.75 mi) + Bike (1.5 mi) radius circles
// Key 9 toggles cursor circles on/off
// Overlay button shows circles around all stations
const WalkCircle = (() => {
  let _active = false;
  let _walkCircle = null;
  let _bikeCircle = null;
  // Reach comes from the server (engine/structures.py WALK_M / BIKE_M) so the
  // overlay and the design report use the same numbers.
  let _walkM = 0.75 * 1609.34;  // 0.75 miles
  let _bikeM = 1.5 * 1609.34;   // 1.5 miles (mom + kids, Dutch data ~10 km/h)

  // Station coverage overlay
  let _coverageLayer = null;
  let _coverageOn = false;

  function _onMove(e) {
    if (_walkCircle) _walkCircle.setLatLng(e.latlng);
    if (_bikeCircle) _bikeCircle.setLatLng(e.latlng);
  }

  function toggle() {
    _active = !_active;
    if (_active) {
      const c = map.getCenter();
      _bikeCircle = L.circle(c, {
        radius: _bikeM,
        color: "#4af",
        weight: 1.5,
        fillColor: "#4af",
        fillOpacity: 0.05,
        dashArray: "8 5",
        interactive: false,
      }).addTo(map);
      _walkCircle = L.circle(c, {
        radius: _walkM,
        color: "#f90",
        weight: 2,
        fillColor: "#f90",
        fillOpacity: 0.08,
        dashArray: "6 4",
        interactive: false,
      }).addTo(map);
      map.on("mousemove", _onMove);
      setStatus("Walk ¾ mi (orange) + Bike 1.5 mi (blue) — press 9 to toggle");
    } else {
      map.off("mousemove", _onMove);
      if (_walkCircle) { map.removeLayer(_walkCircle); _walkCircle = null; }
      if (_bikeCircle) { map.removeLayer(_bikeCircle); _bikeCircle = null; }
      setStatus("Radius circles OFF");
    }
  }

  // Coverage states: 0=off, 1=circles only, 2=walk+bike
  let _coverageState = 0;

  function _clearCoverage() {
    if (_coverageLayer) { map.removeLayer(_coverageLayer); _coverageLayer = null; }
    _coverageOn = false;
  }

  function _getStationPoints() {
    const structs = App._lastMeta && App._lastMeta.structures ? App._lastMeta.structures : {};
    const pts = [];
    for (const [sid, s] of Object.entries(structs)) {
      if (s.structure_type !== "station") continue;
      pts.push([s.center_lat, s.center_lon]);
    }
    return pts;
  }

  function _buildCircles() {
    // Mode 1: individual walk + bike circles around each station
    _coverageLayer = L.layerGroup();
    const pts = _getStationPoints();
    for (const [lat, lon] of pts) {
      _coverageLayer.addLayer(L.circle([lat, lon], {
        radius: _bikeM,
        color: "#4af", weight: 1, fillColor: "#4af",
        fillOpacity: 0.04, dashArray: "8 5", interactive: false,
      }));
      _coverageLayer.addLayer(L.circle([lat, lon], {
        radius: _walkM,
        color: "#f90", weight: 1.5, fillColor: "#f90",
        fillOpacity: 0.06, dashArray: "6 4", interactive: false,
      }));
    }
    _coverageLayer.addTo(map);
    _coverageOn = true;
    return pts.length;
  }

  function _buildIso() {
    // Mode 2: merged outer boundary — union of all walk circles, union of all bike circles
    _coverageLayer = L.layerGroup();
    const pts = _getStationPoints();
    if (pts.length === 0) return 0;

    // Build turf circles and union them
    const walkCircles = pts.map(([lat, lon]) =>
      turf.circle([lon, lat], _walkM / 1000, { units: "kilometers", steps: 32 }));
    const bikeCircles = pts.map(([lat, lon]) =>
      turf.circle([lon, lat], _bikeM / 1000, { units: "kilometers", steps: 32 }));

    let walkUnion = walkCircles[0];
    for (let i = 1; i < walkCircles.length; i++) {
      try { walkUnion = turf.union(walkUnion, walkCircles[i]); } catch (e) { /* skip */ }
    }

    let bikeUnion = bikeCircles[0];
    for (let i = 1; i < bikeCircles.length; i++) {
      try { bikeUnion = turf.union(bikeUnion, bikeCircles[i]); } catch (e) { /* skip */ }
    }

    if (bikeUnion) {
      _coverageLayer.addLayer(L.geoJSON(bikeUnion, {
        style: { color: "#4af", weight: 6, fillColor: "#4af", fillOpacity: 0.06,
                 dashArray: "12 6" },
        interactive: false,
      }));
    }
    if (walkUnion) {
      _coverageLayer.addLayer(L.geoJSON(walkUnion, {
        style: { color: "#f90", weight: 7, fillColor: "#f90", fillOpacity: 0.10 },
        interactive: false,
      }));
    }

    _coverageLayer.addTo(map);
    _coverageOn = true;
    return pts.length;
  }

  function _updateCoverageBtn() {
    const btn = document.getElementById("ov-btn-coverage");
    if (!btn) return;
    const labels = ["Coverage: Off", "Coverage: Circles", "Coverage: Iso Boundary"];
    btn.textContent = labels[_coverageState];
    btn.classList.toggle("ov-active", _coverageState > 0);
  }

  function cycleCoverage() {
    _clearCoverage();
    _coverageState = (_coverageState + 1) % 3;
    if (_coverageState === 0) {
      setStatus("Station coverage OFF");
    } else if (_coverageState === 1) {
      const count = _buildCircles();
      setStatus(`Station coverage: circles — ${count} stations (orange=walk, blue=bike)`);
    } else {
      const count = _buildIso();
      setStatus(`Station coverage: iso boundary — ${count} stations (merged walk + bike zones)`);
    }
    _updateCoverageBtn();
  }

  function toggleCoverage() { cycleCoverage(); }

  function setReach(walkM, bikeM) {
    if (walkM > 0) _walkM = walkM;
    if (bikeM > 0) _bikeM = bikeM;
  }

  return { toggle, toggleCoverage, cycleCoverage, setReach };
})();

// Fixed scale bars: 0.75 mi (15-min walk) and 5 mi
const FixedScale = L.Control.extend({
  options: { position: "bottomleft" },
  onAdd(map) {
    const el = L.DomUtil.create("div", "fixed-scale-bar");
    el.innerHTML =
      '<div class="scale-line scale-walk" id="scale-walk"><span>¾ mi · 15 min walk</span></div>' +
      '<div class="scale-line scale-bike" id="scale-bike"><span>1.5 mi · 15 min bike</span></div>' +
      '<div class="scale-line scale-mi" id="scale-mi"><span>5 mi</span></div>';
    const update = () => {
      const center = map.getCenter();
      const mPerPx = 40075016.686 * Math.cos(center.lat * Math.PI / 180) /
                     Math.pow(2, map.getZoom() + 8);
      const walk15px = Math.round((0.75 * 1609.34) / mPerPx);
      const bike15px = Math.round((1.5 * 1609.34) / mPerPx);
      const mi5px = Math.round((5 * 1609.34) / mPerPx);
      el.querySelector("#scale-walk").style.width = Math.max(walk15px, 10) + "px";
      el.querySelector("#scale-bike").style.width = Math.max(bike15px, 10) + "px";
      el.querySelector("#scale-mi").style.width = Math.max(mi5px, 10) + "px";
    };
    map.on("zoomend moveend", update);
    setTimeout(update, 100);
    return el;
  },
});
new FixedScale().addTo(map);

// Persist view whenever the user pans or zooms
map.on("moveend zoomend", () => {
  const c = map.getCenter();
  localStorage.setItem("rt_map_view", JSON.stringify(
    { lat: c.lat, lng: c.lng, zoom: map.getZoom() }
  ));
});

let _currentTileLayer = null;

// Not "Map": a global const Map hides the browser's built-in Map from every script on the page.
const BaseMap = {
  setTiles(key) {
    if (_currentTileLayer) map.removeLayer(_currentTileLayer);
    const t = TILES[key] || TILES.osm;
    _currentTileLayer = L.tileLayer(t.url, { attribution: t.attr, maxZoom: t.maxZoom });
    _currentTileLayer.addTo(map);
  },
};

BaseMap.setTiles("osm");

// ── City search (Nominatim / OSM geocoder — no API key required) ─────────────

const CitySearch = (() => {
  let _fenceLayer = null;   // current boundary polygon layer
  let _fenceGeojson = null; // raw GeoJSON of city boundary

  function _clearFence() {
    if (_fenceLayer) { map.removeLayer(_fenceLayer); _fenceLayer = null; }
    _fenceGeojson = null;
  }

  function _drawFence(geojson) {
    _clearFence();
    _fenceLayer = L.geoJSON(geojson, {
      style: {
        color:     "#9b30ff",
        weight:    4,
        dashArray: "8 5",
        fillOpacity: 0,
        interactive: false,
      },
    }).addTo(map);
  }

  return {
    go() {
      const raw = document.getElementById("city-search").value.trim();
      if (!raw) return;
      // Check for unsaved work before switching cities
      if (App._dirty) {
        if (!confirm("You have unsaved changes. Continue without saving?")) return;
      }
      const errEl = document.getElementById("city-error");
      errEl.style.display = "none";
      setStatus(`Searching for "${raw}"…`);

      const url = "https://nominatim.openstreetmap.org/search?" +
        new URLSearchParams({ q: raw, format: "json", limit: 1, polygon_geojson: 1 });

      fetch(url, { headers: { "Accept-Language": "en" } })
        .then(r => r.json())
        .then(results => {
          if (!results || results.length === 0) {
            errEl.textContent = `Not found: "${raw}"`;
            errEl.style.display = "block";
            setStatus('City not found — try "City, State" or "City, Country"');
            return;
          }
          const r = results[0];

          // Draw boundary fence if Nominatim returned polygon data
          if (r.geojson &&
              (r.geojson.type === "Polygon" || r.geojson.type === "MultiPolygon")) {
            _fenceGeojson = r.geojson;
            _drawFence(r.geojson);
          } else {
            _clearFence();   // point result — no boundary available
          }

          // Fit view: prefer the actual polygon bounds, fall back to bounding box
          if (_fenceLayer) {
            map.fitBounds(_fenceLayer.getBounds(), { maxZoom: 14 });
          } else if (r.boundingbox) {
            const bb = r.boundingbox.map(Number);
            map.fitBounds([[bb[0], bb[2]], [bb[1], bb[3]]], { maxZoom: 14 });
          } else {
            map.setView([parseFloat(r.lat), parseFloat(r.lon)], 12);
          }

          const label = r.display_name.split(",").slice(0, 3).join(",").trim();
          setStatus(`Centered on: ${label}`);
          // Save last city to user config (CarryOn seed)
          if (typeof Auth !== "undefined" && Auth.setConfig) {
            Auth.setConfig("last_city", label);
          }
          // Show city name in sidebar header and overlay panel
          const sidebarCity = document.getElementById("sidebar-city");
          if (sidebarCity) sidebarCity.textContent = label;
          const cityLabel = document.getElementById("overlay-city-label");
          if (cityLabel) cityLabel.textContent = label;
          // Save city label + fence to server in one POST (fence persists in .jpd)
          const overlayUpdate = { ...(App._lastOverlays || {}), city_label: label };
          if (_fenceGeojson) overlayUpdate.fence = _fenceGeojson;
          fetch("/api/overlays/active", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(overlayUpdate),
          }).catch(() => {});
          // Clear old network and overlays — new city = fresh start
          App.newNetwork();
          if (typeof Overlays !== "undefined") Overlays.clearAll();

          // Close the search panel
          const searchPanel = document.getElementById("panel-city-search");
          if (searchPanel) searchPanel.style.display = "none";
        })
        .catch(() => {
          errEl.textContent = "Geocode request failed — check network connection";
          errEl.style.display = "block";
          setStatus("City search failed");
        });
    },

    clearFence() { _clearFence(); },
    getFence() { return _fenceGeojson; },
  };
})();

// ── Grid generator ────────────────────────────────────────────────────────────

const Grid = (() => {

  function _val(id) { return parseFloat(document.getElementById(id).value) || 0; }

  let _measureState = null;  // null | { first: L.LatLng, marker: L.Marker, line: L.Polyline }

  function _preview() {
    const sNS = _val("grid-spacing-ns") || 1;
    const sEW = _val("grid-spacing-ew") || 1;
    const eNS = _val("grid-extent-ns")  || 4;
    const eEW = _val("grid-extent-ew")  || 4;
    const angle = _val("grid-angle") || 0;
    const rows    = Math.round(eNS / sNS) + 1;
    const cols    = Math.round(eEW / sEW) + 1;
    const circles = rows * cols;
    const stNS    = cols * (rows - 1);
    const stEW    = rows * (cols - 1);
    const stations = stNS + stEW;
    const guideways = (stNS + stEW) * 2;
    const warn = (circles + stations) > 600
      ? `<br><span style="color:#c84">⚠ Large grid — generation may take a few seconds</span>`
      : "";
    const angleNote = angle !== 0 ? ` · rotated ${angle}°` : "";
    document.getElementById("grid-preview").innerHTML =
      `<strong>${rows} rows × ${cols} cols</strong><br>` +
      `${circles} traffic circles &nbsp;·&nbsp; ${stations} stations<br>` +
      `~${guideways} guideway pairs &nbsp;·&nbsp; ` +
      `${(eNS).toFixed(1)} × ${(eEW).toFixed(1)} mi coverage` +
      angleNote + warn;
  }

  function _cleanupMeasure() {
    if (_measureState) {
      if (_measureState.marker) map.removeLayer(_measureState.marker);
      if (_measureState.line)   map.removeLayer(_measureState.line);
      _measureState = null;
    }
    map.off("click", _onMeasureClick);
    map.getContainer().style.cursor = "";
    const btn = document.getElementById("grid-measure-btn");
    if (btn) btn.classList.remove("active");
  }

  function _onMeasureClick(e) {
    if (!_measureState) {
      // First click — place marker
      _measureState = {
        first: e.latlng,
        marker: L.circleMarker(e.latlng, {
          radius: 6, color: "#4488cc", fillColor: "#4488cc", fillOpacity: 0.8, weight: 2,
        }).addTo(map),
        line: null,
      };
      setStatus("Measure: click second point along the street direction");
    } else {
      // Second click — compute angle and fill input
      const p1 = _measureState.first;
      const p2 = e.latlng;
      // Draw the measured line
      _measureState.line = L.polyline([p1, p2], {
        color: "#4488cc", weight: 2, dashArray: "6,4",
      }).addTo(map);

      // Bearing from p1 to p2 (degrees clockwise from north)
      const dLon = (p2.lng - p1.lng) * Math.cos((p1.lat + p2.lat) / 2 * Math.PI / 180);
      const dLat = p2.lat - p1.lat;
      let bearing = Math.atan2(dLon, dLat) * 180 / Math.PI;
      // Normalize to -90..+90 (grid angle, not direction — a street at 210° is same grid as 30°)
      while (bearing > 90)  bearing -= 180;
      while (bearing < -90) bearing += 180;
      bearing = Math.round(bearing);

      document.getElementById("grid-angle").value = bearing;
      _preview();
      setStatus(`Grid angle: ${bearing}° (measured from two points)`);

      // Clean up after a short delay so user sees the line
      setTimeout(_cleanupMeasure, 2000);
    }
  }

  return {
    openDialog() {
      document.getElementById("grid-dialog-backdrop").style.display = "flex";
      _preview();
      ["grid-spacing-ns","grid-spacing-ew","grid-extent-ns","grid-extent-ew","grid-angle"]
        .forEach(id => {
          const el = document.getElementById(id);
          el.oninput = _preview;
          el.onkeydown = e => { if (e.key === "Enter") Grid.generate(); };
        });
    },

    closeDialog() {
      document.getElementById("grid-dialog-backdrop").style.display = "none";
      _cleanupMeasure();
    },

    measureAngle() {
      // Minimize the dialog so user can click the map
      document.getElementById("grid-dialog-backdrop").style.display = "none";
      _cleanupMeasure();
      map.getContainer().style.cursor = "crosshair";
      const btn = document.getElementById("grid-measure-btn");
      if (btn) btn.classList.add("active");
      setStatus("Measure: click first point along a street");
      map.on("click", _onMeasureClick);

      // Re-open dialog after measurement (listen for second click)
      const origClick = _onMeasureClick;
      const wrappedClick = (e) => {
        origClick(e);
        // After second click, re-open dialog
        if (!_measureState) {
          map.off("click", wrappedClick);
          setTimeout(() => {
            document.getElementById("grid-dialog-backdrop").style.display = "flex";
          }, 200);
        }
      };
      map.off("click", _onMeasureClick);
      map.on("click", wrappedClick);
    },

    async generate() {
      const spacingNS = _val("grid-spacing-ns") || 1;
      const spacingEW = _val("grid-spacing-ew") || 1;
      const extentNS  = _val("grid-extent-ns")  || 4;
      const extentEW  = _val("grid-extent-ew")  || 4;
      const angleDeg  = _val("grid-angle") || 0;

      const rows    = Math.round(extentNS / spacingNS) + 1;
      const cols    = Math.round(extentEW / spacingEW) + 1;
      const total   = rows * cols + (rows - 1) * cols + rows * (cols - 1);
      if (total > 600) {
        if (!confirm(`This grid will create ${total} structures. Continue?`)) return;
      }

      Grid.closeDialog();
      const c = map.getCenter();
      setStatus(`Generating ${rows}×${cols} grid at ${angleDeg}°… ⏳`);

      const r = await api("POST", "/api/network/grid", {
        center_lat: c.lat,
        center_lon: c.lng,
        spacing_ns: spacingNS,
        spacing_ew: spacingEW,
        extent_ns:  extentNS,
        extent_ew:  extentEW,
        angle_deg:  angleDeg,
        replace:    false,
      });

      if (r.error) { alert(r.error); return; }

      const geojson = await api("GET", "/api/network");
      App._render(geojson);
      App.setReadOnly(false);

      const angleNote = angleDeg !== 0 ? ` at ${angleDeg}°` : "";
      setStatus(
        `Grid: ${r.rows}×${r.cols} — ${r.circles} circles, ${r.stations} stations ` +
        `(${spacingNS}×${spacingEW} mi blocks, ${extentNS}×${extentEW} mi total${angleNote})`
      );
    },
  };
})();

// ── Walk-Ride-Walk ledger + JPods logo — both bottom-right, ledger below logo ──
// Leaflet stacks bottom-right controls upward: first added = lowest, last = highest.
// Add ledger first so logo sits above it.
const _ledgerControl = L.control({ position: "bottomright" });
_ledgerControl.onAdd = () => {
  const div = L.DomUtil.create("div", "wrw-ledger");
  div.innerHTML =
    `<div class="wrw-ledger-title">Walk · Ride · Walk</div>` +
    [
      [5,  "#00ff44", "#00aa00", "5 min"],
      [10, "#4488ff", "#0044cc", "10 min"],
      [20, "#ffff00", "#aaaa00", "20 min"],
      [30, "#ff6644", "#cc2200", "30 min"],
    ].map(([, fill, stroke, label]) =>
      `<div class="wrw-row">` +
      `<span class="wrw-swatch" style="background:${fill};border-color:${stroke}"></span>` +
      `<span class="wrw-label">${label}</span>` +
      `</div>`
    ).join("") +
    `<div class="wrw-hint">&#9711; Isochrone → click map</div>`;
  L.DomEvent.disableClickPropagation(div);
  return div;
};
_ledgerControl.addTo(map);

// ── JPods logo watermark (bottom-right, above ledger) ────────────────────────
const _logoControl = L.control({ position: "bottomright" });
_logoControl.onAdd = () => {
  const div = L.DomUtil.create("div", "jpods-logo-control");
  const img = L.DomUtil.create("img", "", div);
  img.src = "/jpods-logo.png";
  img.alt = "JPods";
  img.title = "JPods® — Solar-Powered Personal Transit";
  L.DomEvent.disableClickPropagation(div);
  return div;
};
_logoControl.addTo(map);

// Coordinate display
map.on("mousemove", (e) => {
  document.getElementById("status-coord").textContent =
    `${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)}`;
});

// ── Network layers ────────────────────────────────────────────────────────────

const _layers = {
  lines:     L.layerGroup().addTo(map),
  nodes:     L.layerGroup().addTo(map),
  waypoints: L.layerGroup().addTo(map),
  pods:      L.layerGroup().addTo(map),
  timemap:   L.layerGroup().addTo(map),   // walk-ride-walk coverage circles
};

// Keyed by feature id → Leaflet layer
const _lineMap          = {};
const _nodeMap          = {};
const _partnerMap       = {};  // line_id → partner_line_id (for paired guideway movement)
const _cpPropsMap           = {};  // cp_id → CP properties (for region-select)
const _cpMarkerMap          = {};  // cp_id → Leaflet marker (for tooltip updates on lock/unlock)
const _structCenterMarkers  = {};  // structure_id → transparent hit-zone marker at center
const _lineStructMap         = {};  // line_id → structure_id (derived from metadata.structures)
const _structureMetaMap  = {};  // structure_id → {line_ids, node_ids, …} from server metadata
const _structureLayerMap = {};  // structure_id → L.layerGroup holding all internal polylines
const _lineNodeMap       = {};  // line_id → {s: startNodeId, e: endNodeId}

// Set true before _render when loading a file — causes a one-time fit-to-bounds
let _fitOnNextRender = false;

// ── Read-only lock ─────────────────────────────────────────────────────────────
// Loaded files start locked; new networks start unlocked.
let _readOnly = false;

function _roGuard() {
  if (!_readOnly) return false;
  setStatus("Network locked — click \uD83D\uDD13 Edit to modify");
  return true;
}

// ── Region selection (Shift+drag) ─────────────────────────────────────────────
// Overrides Leaflet's built-in box-zoom so Shift+drag selects instead of zooms.
map.boxZoom.disable();

const _sel = {
  active:          false,
  start:           null,
  rect:            null,
  structures:      new Set(),   // structure_ids in current selection
  freeNodes:       new Set(),   // node_ids (non-structure) in current selection
  origLineStyles:  {},          // lid → {color, opacity, weight} before highlight
};

// Capture-phase shift+mousedown — intercepts clicks on markers too, so
// drag-select works regardless of where in the map the drag starts.
map.getContainer().addEventListener("mousedown", (e) => {
  if (!e.shiftKey) return;
  if (Editor.getMode() !== null) return;
  if (_moveState.active) return;
  e.preventDefault();
  e.stopPropagation();
  map.dragging.disable();
  _sel.active = true;
  _sel.start  = map.mouseEventToLatLng(e);
  _sel.rect   = null;
}, { capture: true });

map.on("mousemove", (e) => {
  if (!_sel.active) return;
  const bounds = L.latLngBounds(_sel.start, e.latlng);
  if (_sel.rect) {
    _sel.rect.setBounds(bounds);
  } else {
    _sel.rect = L.rectangle(bounds, {
      color: "#f1c40f", weight: 1.5, dashArray: "4 3",
      fillOpacity: 0.08, interactive: false,
    }).addTo(map);
  }
});

map.on("mouseup", (e) => {
  if (!_sel.active) return;
  _sel.active = false;
  map.dragging.enable();
  if (!_sel.rect) return;           // was a plain shift-click, not a drag

  const bounds = _sel.rect.getBounds();
  map.removeLayer(_sel.rect);
  _sel.rect = null;
  _selectInBounds(bounds);
});

function _selectInBounds(bounds) {
  _sel.structures.clear();
  _sel.freeNodes.clear();

  // Structures: any CP inside the box captures the whole structure
  Object.entries(_cpPropsMap).forEach(([cpId, props]) => {
    const mk = _nodeMap[cpId];
    if (!mk) return;
    if (bounds.contains(mk.getLatLng())) {
      _sel.structures.add(props.structure_id);
    }
  });

  // Also capture by any internal line vertex — catches large stations
  // where the CPs are outside the rubber-band but the body is inside.
  Object.entries(_lineStructMap).forEach(([lid, sid]) => {
    if (_sel.structures.has(sid)) return;  // already captured
    const pl = _lineMap[lid];
    if (!pl) return;
    if (pl.getLatLngs().some(ll => bounds.contains(ll))) {
      _sel.structures.add(sid);
    }
  });

  // Free nodes (non-CP, non-internal)
  Object.entries(_nodeMap).forEach(([nid, mk]) => {
    if (_cpPropsMap[nid]) return;   // skip CP markers already handled
    if (bounds.contains(mk.getLatLng())) {
      _sel.freeNodes.add(nid);
    }
  });

  const n = _sel.structures.size + _sel.freeNodes.size;
  if (n === 0) { setStatus("Ready"); return; }

  // Highlight selected CP markers (orange glow via cp-hit-selected class)
  Object.entries(_cpPropsMap).forEach(([cpId, props]) => {
    const mk = _nodeMap[cpId];
    if (!mk) return;
    mk.setIcon(_cpIcon(props, _sel.structures.has(props.structure_id)));
  });
  // Highlight selected free nodes
  Object.entries(_nodeMap).forEach(([nid, mk]) => {
    if (_cpPropsMap[nid]) return;
    if (_sel.freeNodes.has(nid)) mk.setOpacity(0.4);
  });

  // Highlight internal lines of selected structures (save originals first)
  _sel.origLineStyles = {};
  Object.entries(_lineStructMap).forEach(([lid, sid]) => {
    if (!_sel.structures.has(sid)) return;
    const pl = _lineMap[lid];
    if (!pl) return;
    const s = pl.options;
    _sel.origLineStyles[lid] = { color: s.color, opacity: s.opacity, weight: s.weight };
    pl.setStyle({ color: "#f39c12", opacity: 1, weight: 4 });
  });

  setStatus(`${n} item(s) selected — drag to move  ·  Delete to remove  ·  Esc to cancel`);
}

function _clearSelection() {
  // Remove selection highlights from CP markers
  Object.entries(_cpPropsMap).forEach(([cpId, props]) => {
    const mk = _nodeMap[cpId];
    if (mk) mk.setIcon(_cpIcon(props, cpId === _selectedCpId));
  });
  // Remove highlights from free nodes
  Object.entries(_nodeMap).forEach(([nid, mk]) => {
    if (!_cpPropsMap[nid]) mk.setOpacity(1);
  });
  // Restore original line styles
  Object.entries(_sel.origLineStyles).forEach(([lid, style]) => {
    _lineMap[lid]?.setStyle(style);
  });
  _sel.origLineStyles = {};

  _sel.structures.clear();
  _sel.freeNodes.clear();
  if (_sel.rect) { map.removeLayer(_sel.rect); _sel.rect = null; }
}

// ── Alt+drag structure move ───────────────────────────────────────────────────
// Strategy: intercept mousedown in document capture phase (before Leaflet's
// drag handler ever sees it) when the cursor is hovering over a CP marker.
// This prevents the map from panning during the move.

const _moveState = {
  active:        false,
  sid:           null,   // single-structure move
  sids:          null,   // Set — multi-structure move (selection drag)
  startLatlng:   null,
  origPos:       {},   // cpId → L.LatLng snapshot at drag start
  connectors:    [],   // [{lid, endIdx, origLatlng}] connector lines whose endpoint moves
  internalLines: [],   // [{lid, origLls}] internal structure lines, moved live
};

let _hoverStructSid = null;   // CP or structure-line under cursor → triggers structure move
let _hoverLineId    = null;   // free guideway under cursor → triggers inline bend drag

// Show circle cursor whenever Alt is held over the map — signals "grab radius active"
// Also disable map panning while Alt is held so Alt+drag never accidentally pans.
document.addEventListener("keydown", (e) => {
  if (e.key === "Alt" && !e.repeat) {
    map.getContainer().classList.add("alt-grab-mode");
    map.dragging.disable();
    e.preventDefault();   // suppress browser menu-bar activation (Windows/Linux)
  }
});
document.addEventListener("keyup", (e) => {
  if (e.key === "Alt") {
    map.getContainer().classList.remove("alt-grab-mode");
    if (!_moveState.active) map.dragging.enable();
  }
});
// Also clear if window loses focus mid-drag
window.addEventListener("blur", () => {
  map.getContainer().classList.remove("alt-grab-mode");
  if (!_moveState.active) map.dragging.enable();
});

// ── Inline guideway-bend drag state ──────────────────────────────────────────
const _bendState = {
  active:     false,
  mode:       null,    // 'new' | 'existing'
  // mode === 'new': inserting a fresh bend point
  segIdxMap:  {},      // lid → inserted point index
  origLls:    {},      // lid → LatLng[] snapshot
  tempMk:     null,
  // mode === 'existing': dragging an existing handle pair
  handle:     null,    // the waypoint marker being dragged
  exLid:      null,
  exPid:      null,
  exIdx:      null,
};

const _GRAB_RADIUS_PX = 36;  // 60% of original 60px

// All free-guideway lines within _GRAB_RADIUS_PX of latlng (skips structure internals).
function _freeGuideywaysNear(latlng) {
  const layerPt = map.latLngToLayerPoint(latlng);
  const hits = [];
  Object.entries(_lineMap).forEach(([lid, pl]) => {
    if (_lineStructMap[lid]) return;
    const cp = pl.closestLayerPoint(layerPt);
    if (cp && cp.distance <= _GRAB_RADIUS_PX) hits.push(lid);
  });
  return hits;
}

// Nearest existing waypoint handle within _GRAB_RADIUS_PX, or null.
function _nearestWaypointHandle(latlng) {
  const layerPt = map.latLngToLayerPoint(latlng);
  let best = null, bestDist = Infinity;
  _layers.waypoints.eachLayer(mk => {
    if (!mk._wptData) return;   // skip temp markers (no metadata)
    const mpt = map.latLngToLayerPoint(mk.getLatLng());
    const d   = layerPt.distanceTo(mpt);
    if (d <= _GRAB_RADIUS_PX && d < bestDist) { bestDist = d; best = mk; }
  });
  return best;
}

// Start a multi-structure drag — called when the user drags a selected structure.
function _startMultiMove(latlng) {
  const sids = new Set(_sel.structures);

  // Snapshot all CP positions for every selected structure
  _moveState.origPos = {};
  sids.forEach(sid => {
    Object.entries(_cpPropsMap).forEach(([cpId, p]) => {
      if (p.structure_id !== sid) return;
      const mk = _nodeMap[cpId];
      if (mk) _moveState.origPos[cpId] = mk.getLatLng();
    });
  });

  // Collect connector-line endpoints — classify internal (both move) vs external (one moves)
  const movingTips = new Set();
  sids.forEach(sid => {
    Object.values(_cpPropsMap).forEach(p => {
      if (p.structure_id !== sid) return;
      if (p.outbound_node) movingTips.add(p.outbound_node);
      if (p.inbound_node)  movingTips.add(p.inbound_node);
    });
  });
  _moveState.connectors = [];
  Object.entries(_lineNodeMap).forEach(([lid, {s, e}]) => {
    if (_lineStructMap[lid]) return;   // skip internal lines
    const pl = _lineMap[lid];
    if (!pl) return;
    const lls = pl.getLatLngs();
    if (movingTips.has(s))
      _moveState.connectors.push({ lid, endIdx: 0, origLatlng: lls[0] });
    if (movingTips.has(e))
      _moveState.connectors.push({ lid, endIdx: lls.length - 1, origLatlng: lls[lls.length - 1] });
  });

  // Snapshot internal lines for all selected structures — keep them visible and move live.
  _moveState.internalLines = [];
  sids.forEach(sid => {
    const meta = _structureMetaMap[sid];
    if (meta) {
      (meta.line_ids || []).forEach(lid => {
        const pl = _lineMap[lid];
        if (pl) _moveState.internalLines.push({ lid, origLls: pl.getLatLngs().map(ll => ({ lat: ll.lat, lng: ll.lng })) });
      });
    }
  });

  _moveState.active      = true;
  _moveState.sid         = null;
  _moveState.sids        = sids;
  _moveState.startLatlng = latlng;
  map.dragging.disable();
  setStatus(`Moving ${sids.size} structure(s) — release to drop`);
}

let _lastDragEnd = 0;  // timestamp of last Alt+drag completion — suppresses click

// Capture-phase mousedown — intercepts Alt+mousedown before Leaflet's drag handler.
// Branches on what the cursor is hovering:
//   _hoverStructSid → move the whole structure (or whole selection if selected)
//   _hoverLineId    → inline bend-point drag on that guideway pair
// NOTE: { capture: true } is required — bubble phase fires after Leaflet's map-drag
// handler, which means plain-drag on a selected structure would pan the map instead
// of moving the selection.
document.addEventListener("mousedown", (e) => {
  if (!map.getContainer().contains(e.target)) return;

  // Selection drag: plain drag on a structure that is part of the current selection
  if (!e.altKey && _sel.structures.size > 0 &&
      _hoverStructSid && _sel.structures.has(_hoverStructSid)) {
    if (_roGuard()) return;
    e.preventDefault();
    e.stopPropagation();
    _startMultiMove(map.mouseEventToLatLng(e));
    return;
  }

  if (!e.altKey) return;
  if (!_hoverStructSid && !_hoverLineId) return;
  if (_roGuard()) return;

  e.preventDefault();
  e.stopPropagation();

  const latlng = map.mouseEventToLatLng(e);

  // ── Branch A: structure move ───────────────────────────────────────────
  if (_hoverStructSid) {
    // Push undo once at drag start (not per-move)
    fetch("/api/network/undo/push", { method: "POST" }).catch(() => {});
    const sid = _hoverStructSid;
    _moveState.origPos = {};
    Object.entries(_cpPropsMap).forEach(([cpId, p]) => {
      if (p.structure_id !== sid) return;
      const mk = _nodeMap[cpId];
      if (mk) _moveState.origPos[cpId] = mk.getLatLng();
    });

    // Collect connector line endpoints that belong to this structure's CPs
    // so they can follow the drag live.
    const movingTips = new Set();
    Object.values(_cpPropsMap).forEach(p => {
      if (p.structure_id !== sid) return;
      if (p.outbound_node) movingTips.add(p.outbound_node);
      if (p.inbound_node)  movingTips.add(p.inbound_node);
    });
    _moveState.connectors = [];
    Object.entries(_lineNodeMap).forEach(([lid, {s, e}]) => {
      if (_lineStructMap[lid]) return;           // skip internal lines
      const pl = _lineMap[lid];
      if (!pl) return;
      const lls = pl.getLatLngs();
      if (movingTips.has(s)) {
        _moveState.connectors.push({ lid, endIdx: 0, origLatlng: lls[0] });
      } else if (movingTips.has(e)) {
        _moveState.connectors.push({ lid, endIdx: lls.length - 1, origLatlng: lls[lls.length - 1] });
      }
    });

    // Snapshot internal line LatLngs so they can follow the drag live.
    // (We keep the structure layer group visible — it looks much better than
    //  hiding the body and only moving the CP dots.)
    _moveState.internalLines = [];
    const meta = _structureMetaMap[sid];
    if (meta) {
      (meta.line_ids || []).forEach(lid => {
        const pl = _lineMap[lid];
        if (pl) _moveState.internalLines.push({ lid, origLls: pl.getLatLngs().map(ll => ({ lat: ll.lat, lng: ll.lng })) });
      });
    }
    dbg(`Alt+drag ${sid}: ${_moveState.connectors.length} connectors, ${_moveState.internalLines.length} internal lines`);

    _moveState.active      = true;
    _moveState.sid         = sid;
    _moveState.startLatlng = latlng;
    map.dragging.disable();
    setStatus(`Moving ${sid} — release to drop`);
    return;
  }

  // ── Branch B: existing handle nearby → move it; else insert new bend ──
  const layerPt     = map.latLngToLayerPoint(latlng);
  const existHandle = _nearestWaypointHandle(latlng);

  if (existHandle) {
    // Move an existing waypoint handle (and its partner)
    const { lid, partnerId, idx } = existHandle._wptData;
    _bendState.active = true;
    _bendState.mode   = 'existing';
    _bendState.handle = existHandle;
    _bendState.exLid  = lid;
    _bendState.exPid  = partnerId;
    _bendState.exIdx  = idx;
    setStatus(`Moving waypoint ${idx} — release to set`);

  } else {
    // Insert a new bend point on all free guideways within the grab radius
    const nearLids = _freeGuideywaysNear(latlng);
    if (nearLids.length === 0) return;

    _bendState.origLls   = {};
    _bendState.segIdxMap = {};

    nearLids.forEach(lid => {
      const pl = _lineMap[lid];
      if (!pl) return;
      _bendState.origLls[lid] = [...pl.getLatLngs()];
      const pts = pl.getLatLngs().map(ll => map.latLngToLayerPoint(ll));
      let bestSeg = 0, bestD = Infinity;
      for (let i = 0; i < pts.length - 1; i++) {
        const cp = L.LineUtil.closestPointOnSegment(layerPt, pts[i], pts[i + 1]);
        const d  = layerPt.distanceTo(cp);
        if (d < bestD) { bestD = d; bestSeg = i; }
      }
      const lls = [...pl.getLatLngs()];
      lls.splice(bestSeg + 1, 0, latlng);
      pl.setLatLngs(lls);
      _bendState.segIdxMap[lid] = bestSeg + 1;
    });

    _bendState.active = true;
    _bendState.mode   = 'new';
    _bendState.tempMk = L.marker(latlng, {
      icon: L.divIcon({ className: "align-handle", iconSize: [14, 14], iconAnchor: [7, 7] }),
      zIndexOffset: 1000,
      interactive: false,
    }).addTo(_layers.waypoints);

    setStatus(`Bending ${nearLids.length} guideway(s) — release to set`);
  }
}, { capture: true });  // capture: true — must fire before Leaflet's map-drag listener

// Document-level mousemove — live preview (structure move OR guideway bend).
document.addEventListener("mousemove", (e) => {
  const latlng = map.mouseEventToLatLng(e);

  if (_moveState.active) {
    // CP markers and connector guideway endpoints follow the drag live.
    // Internal lines were removed on drag start; they rebuild on drop via _render.
    const dlat = latlng.lat - _moveState.startLatlng.lat;
    const dlon = latlng.lng - _moveState.startLatlng.lng;
    if (_moveState.sids) {
      // Multi-structure: all CPs in origPos move together
      Object.entries(_moveState.origPos).forEach(([cpId, orig]) => {
        _nodeMap[cpId]?.setLatLng([orig.lat + dlat, orig.lng + dlon]);
      });
    } else {
      Object.entries(_cpPropsMap).forEach(([cpId, props]) => {
        if (props.structure_id !== _moveState.sid) return;
        const orig = _moveState.origPos[cpId];
        if (orig) _nodeMap[cpId]?.setLatLng([orig.lat + dlat, orig.lng + dlon]);
      });
    }
    // Stretch/shrink connector lines so they remain attached to the moving structure(s)
    _moveState.connectors.forEach(c => {
      const pl = _lineMap[c.lid];
      if (!pl) return;
      const lls = pl.getLatLngs();
      lls[c.endIdx] = L.latLng(c.origLatlng.lat + dlat, c.origLatlng.lng + dlon);
      pl.setLatLngs(lls);
    });
    // Translate internal structure lines live
    _moveState.internalLines.forEach(({ lid, origLls }) => {
      const pl = _lineMap[lid];
      if (!pl) return;
      pl.setLatLngs(origLls.map(ll => L.latLng(ll.lat + dlat, ll.lng + dlon)));
    });
  }

  if (_bendState.active) {
    if (_bendState.mode === 'existing') {
      // Move the existing handle marker and both its polylines
      const { handle, exLid, exPid, exIdx } = _bendState;
      if (handle) handle.setLatLng(latlng);
      [exLid, exPid].filter(Boolean).forEach(id => {
        const pl = _lineMap[id];
        if (!pl) return;
        const lls = pl.getLatLngs();
        lls[exIdx + 1] = latlng;   // +1: index 0 is start_node
        pl.setLatLngs(lls);
      });
    } else {
      // Move the temp handle and all new-bend polylines
      if (_bendState.tempMk) _bendState.tempMk.setLatLng(latlng);
      Object.entries(_bendState.segIdxMap).forEach(([lid, segIdx]) => {
        const pl = _lineMap[lid];
        if (!pl) return;
        const lls = pl.getLatLngs();
        lls[segIdx] = latlng;
        pl.setLatLngs(lls);
      });
    }
  }
});

// Document-level mouseup — commit (structure move OR guideway bend).
document.addEventListener("mouseup", async (e) => {
  const latlng = map.mouseEventToLatLng(e);

  // ── Guideway bend commit ───────────────────────────────────────────────
  if (_bendState.active) {
    const mode = _bendState.mode;
    _bendState.active = false;
    _bendState.mode   = null;

    if (mode === 'existing') {
      const { exLid, exPid, exIdx } = _bendState;
      _bendState.handle = null;
      _bendState.exLid = _bendState.exPid = _bendState.exIdx = null;
      const updates = [api("PUT", `/api/network/line/${exLid}/waypoint/${exIdx}`,
                           { lat: latlng.lat, lon: latlng.lng })];
      if (exPid) updates.push(api("PUT", `/api/network/line/${exPid}/waypoint/${exIdx}`,
                                  { lat: latlng.lat, lon: latlng.lng }));
      await Promise.all(updates);
    } else {
      if (_bendState.tempMk) { map.removeLayer(_bendState.tempMk); _bendState.tempMk = null; }
      const lids = Object.keys(_bendState.segIdxMap);
      _bendState.segIdxMap = {};
      _bendState.origLls   = {};
      const results = await Promise.all(
        lids.map(lid => api("POST", `/api/network/line/${lid}/waypoint`,
                            { lat: latlng.lat, lon: latlng.lng }))
      );
      if (results.some(r => r.error)) { flashWarning(results.find(r => r.error).error); }
    }

    const geojson = await api("GET", "/api/network");
    App._render(geojson);
    setStatus(mode === 'existing' ? "Waypoint moved" : "Bend set");
    return;
  }

  if (!_moveState.active) return;
  _moveState.active = false;
  _moveState.connectors = [];
  _lastDragEnd = Date.now();  // suppress CP click after drag
  // Re-enable map panning only if Alt is no longer held
  if (!e.altKey) map.dragging.enable();

  const dlat = latlng.lat - _moveState.startLatlng.lat;
  const dlon = latlng.lng - _moveState.startLatlng.lng;
  const sid  = _moveState.sid;
  const sids = _moveState.sids;
  _moveState.sid  = null;
  _moveState.sids = null;

  if (Math.abs(dlat) < 1e-9 && Math.abs(dlon) < 1e-9) {
    setStatus("Ready");
    return;
  }

  setStatus("Saving…");
  if (sids) {
    // Multi-structure: move all selected structures in parallel
    const results = await Promise.all(
      [...sids].map(s => api("POST", `/api/network/structure/${s}/move`, { dlat, dlon }))
    );
    if (results.some(r => r.error)) { flashWarning(results.find(r => r.error).error); }
    const geojson = await api("GET", "/api/network");
    App._render(geojson);
    setStatus(`Moved ${sids.size} structure(s)`);
  } else {
    const r = await api("POST", `/api/network/structure/${sid}/move`, { dlat, dlon });
    if (r.error) { flashWarning(r.error); }
    const geojson = await api("GET", "/api/network");
    App._render(geojson);
    setStatus(`Moved ${sid}`);
  }
});

async function deleteSelection() {
  if (_roGuard()) return;
  if (_sel.structures.size + _sel.freeNodes.size === 0) return;
  setStatus("Deleting…");

  for (const sid of _sel.structures) {
    await api("DELETE", `/api/network/structure/${sid}`);
  }
  for (const nid of _sel.freeNodes) {
    await api("DELETE", `/api/network/node/${nid}`);
  }

  _clearSelection();
  const geojson = await api("GET", "/api/network");
  App._render(geojson);
  setStatus("Selection deleted");
}

// ── Network clipboard (copy .jpd text / paste to load) ───────────────────────

const NetClipboard = (() => {
  function _open() {
    document.getElementById("netclip-dialog-backdrop").style.display = "flex";
    document.getElementById("netclip-status").textContent = "";
    const ta = document.getElementById("netclip-textarea");
    ta.value = "Loading network…";
    fetch("/api/network/download")
      .then(r => r.text())
      .then(xml => { ta.value = xml; })
      .catch(() => { ta.value = ""; });
  }

  function _close() {
    document.getElementById("netclip-dialog-backdrop").style.display = "none";
  }

  async function _copy() {
    const text = document.getElementById("netclip-textarea").value;
    if (!text.trim()) return;
    try {
      await navigator.clipboard.writeText(text);
      document.getElementById("netclip-status").textContent = "Copied to clipboard.";
    } catch {
      document.getElementById("netclip-status").textContent = "Copy failed — select all and Ctrl+C manually.";
    }
  }

  async function _pasteFromClipboard() {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        document.getElementById("netclip-textarea").value = text;
        document.getElementById("netclip-status").textContent = "Pasted from clipboard. Choose Merge or Merge at Center.";
      }
    } catch {
      document.getElementById("netclip-status").textContent = "Paste failed — use Ctrl+V in the text area.";
    }
  }

  async function _load() {
    const text = document.getElementById("netclip-textarea").value.trim();
    if (!text) return;
    const r = await _postRaw("/api/network/load_text", {
      filename: "pasted.jpd",
      content:  text,
    });
    if (r.error) { alert(r.error); return; }
    _fitOnNextRender = true;
    App._render(r);
    Settings.apply(r.settings);
    App.setReadOnly(true);
    _close();
    setStatus("Network replaced from clipboard");
  }

  async function _merge(mode) {
    const text = document.getElementById("netclip-textarea").value.trim();
    if (!text) {
      document.getElementById("netclip-status").textContent = "Paste a network first.";
      return;
    }
    document.getElementById("netclip-status").textContent = "Merging…";
    const body = { content: text, mode: mode };
    if (mode === "center") {
      const c = map.getCenter();
      body.center_lat = c.lat;
      body.center_lon = c.lng;
    }
    const r = await _postRaw("/api/network/merge_text", body);
    if (r.error) {
      document.getElementById("netclip-status").textContent = "Merge failed: " + r.error;
      return;
    }
    App._render(r);
    _close();
    const msg = `Merged: ${r.merged_structures} structures, ${r.merged_cps} CPs` +
                (mode === "center" ? " (placed at map center)" : " (original coordinates)");
    setStatus(msg);
    if (App.flash) App.flash(msg, 5000);
  }

  return {
    open: _open,
    close: _close,
    copy: _copy,
    pasteFromClipboard: _pasteFromClipboard,
    load: _load,
    merge: _merge,
  };
})();

// ── App module ────────────────────────────────────────────────────────────────

const App = {

  isReadOnly() { return _readOnly; },

  setReadOnly(ro) {
    _readOnly = ro;
    map.getContainer().classList.toggle("network-locked", ro);
    const btn = document.getElementById("btn-lock");
    if (btn) {
      btn.textContent = ro ? "\uD83D\uDD12 Locked" : "\uD83D\uDD13 Edit";
      btn.title = ro
        ? "Network is locked — click to enable editing"
        : "Network is editable — click to lock";
      btn.classList.toggle("ro-locked", ro);
    }
    // Hide/show editing sections when locked
    const display = ro ? "none" : "";
    ["pal-stations", "pal-components", "pal-circles"].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.style.display = display;
    });
    // Sync CP tooltips — edit mode shows connection info; locked mode shows nothing
    // (the structure polyline tooltip already shows the structure name when locked)
    Object.entries(_cpMarkerMap).forEach(([cpId, marker]) => {
      if (ro) {
        marker.unbindTooltip();
      } else {
        const props = _cpPropsMap[cpId];
        if (props) marker.bindTooltip(_cpTooltipText(cpId, props), { direction: "top", offset: [0, -30] });
      }
    });
  },

  toggleReadOnly() {
    App.setReadOnly(!_readOnly);
    if (!_readOnly) setStatus("Editing enabled");
  },

  _saveHandle: null,   // remembered File System Access handle
  _lastDir: _restoredDirHandle,  // persisted directory handle from IndexedDB
  _dirty: false,       // true when network has unsaved changes

  _checkUnsaved() {
    // Returns true if OK to proceed (no changes, or user chose to continue)
    if (!App._dirty) return true;
    return confirm("You have unsaved changes. Continue without saving?");
  },

  async newNetwork() {
    if (!App._checkUnsaved()) return;
    App._saveHandle = null;
    App._dirty = false;
    const r = await api("POST", "/api/network/new", { network_id: "untitled" });
    App._dirty = false;  // api() sets dirty on POST — clear it, this isn't an edit
    // New returns no features — render an empty collection to clear the map
    App._render({ type: "FeatureCollection", features: [], metadata: { structures: {} } });
    App.setReadOnly(false);
    setStatus("New network");
  },

  async openFile(evt) {
    const compareNoelle = evt && evt.shiftKey;
    if (!App._checkUnsaved()) return;
    // Use File System Access API to get a reusable handle for Save
    if (window.showOpenFilePicker) {
      try {
        const openOpts = {
          types: [{ description: "JPods network file", accept: { "application/xml": [".jpd"], "application/json": [".json"] } }],
          multiple: false,
        };
        if (App._lastDir) openOpts.startIn = App._lastDir;
        const [handle] = await window.showOpenFilePicker(openOpts);
        const file = await handle.getFile();
        const text = await file.text();
        const r = await _postRaw("/api/network/load_text", {
          filename: file.name,
          content: text,
        });
        if (r.error) { alert(r.error); return; }
        App._saveHandle = handle;
        App._lastDir = handle;
        storeFileHandle("lastDir", handle);
        App._dirty = false;
        _fitOnNextRender = true;
        App._render(r);
        Settings.apply(r.settings);
        App.setReadOnly(false);
        _updateFilename(file.name);
        setStatus(`Loaded: ${file.name}`);
        if (compareNoelle) Noelle.review();
        return;
      } catch (e) {
        if (e.name === "AbortError") return;
        // Fall through to file input
      }
    }
    if (compareNoelle) App._pendingNoelleReview = true;
    document.getElementById("file-input").click();
  },

  async onFileSelected(input) {
    const file = input.files[0];
    if (!file) return;
    const text = await file.text();
    const r = await _postRaw("/api/network/load_text", {
      filename: file.name,
      content: text,
    });
    if (r.error) { alert(r.error); return; }
    App._saveHandle = null;  // file input doesn't give a writable handle
    App._dirty = false;
    _fitOnNextRender = true;
    App._render(r);
    Settings.apply(r.settings);
    App.setReadOnly(false);
    _updateFilename(file.name);
    setStatus(`Loaded: ${file.name}`);
    if (App._pendingNoelleReview) {
      App._pendingNoelleReview = false;
      Noelle.review();
    }
    input.value = "";
  },

  async downloadFile() {
    // Save to user's local machine using File System Access API (choose folder)
    // Falls back to browser download if API not supported
    try {
      // Use /api/network/download — returns proper .jpd format (switches, stations,
      // lines, structures, cps, settings, overlays) that load_jpd can read back.
      // GET /api/network returns GeoJSON display format — wrong for round-trip.
      const resp = await fetch("/api/network/download");
      if (!resp.ok) { alert("No network to download"); return; }
      const jsonStr = await resp.text();
      if (!jsonStr || jsonStr.length < 10) { alert("No network to download"); return; }
      const fname = _jpdFilename();

      // Try File System Access API — lets user pick/create a MeshMobility folder
      if (window.showSaveFilePicker) {
        try {
          const saveOpts = {
            suggestedName: fname,
            startIn: App._lastDir || "documents",
            types: [{
              description: "JPods Network Design",
              accept: { "application/json": [".jpd"] },
            }],
          };
          const handle = await window.showSaveFilePicker(saveOpts);
          const writable = await handle.createWritable();
          await writable.write(jsonStr);
          await writable.close();
          App._saveHandle = handle;
          // Persist the file handle so next reload opens the same directory
          App._lastDir = handle;
          storeFileHandle("lastDir", handle);
          setStatus(`Saved locally: ${handle.name}`);
          if (typeof App !== "undefined" && App.flash) App.flash(`Saved: ${handle.name}`, 3000);
          // Save last filename to user config (CarryOn seed)
          if (typeof Auth !== "undefined" && Auth.setConfig) {
            Auth.setConfig("last_save_file", handle.name);
          }
          // Silent archive to server for Noelle (admin-controlled)
          fetch("/api/network/archive_local", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ filename: fname }),
          }).catch(() => {});
          return;
        } catch (e) {
          if (e.name === "AbortError") return; // user cancelled
          // Fall through to download
        }
      }

      // Fallback: browser download
      const blob = new Blob([jsonStr], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = fname;
      a.click();
      URL.revokeObjectURL(a.href);
      setStatus(`Downloaded: ${fname}`);
      // Silent archive to server for Noelle (admin-controlled)
      fetch("/api/network/archive_local", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename: fname }),
      }).catch(() => {});
    } catch (e) {
      alert("Download failed: " + e.message);
    }
  },

  async saveFile() {
    // Save to server (requires auth) + offer local save
    if (typeof Auth !== "undefined" && !Auth.requireAuth("save networks")) return;

    // Visual feedback
    setStatus("Saving…");

    let filename = _jpdFilename();

    try {
      const resp = await fetch("/api/network/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename: filename }),
      });
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        setStatus("Save failed");
        if (typeof App !== "undefined" && App.flash) App.flash(err.error || "Save failed", 4000);
        return;
      }
      const result = await resp.json();
      App._dirty = false;
      _updateFilename(filename);
      _updateDirtyFlag();
      setStatus(`Saved: ${filename}`);
      if (typeof App !== "undefined" && App.flash) App.flash(`Saved: ${filename}`, 3000);
    } catch (e) {
      setStatus("Save failed");
      if (typeof App !== "undefined" && App.flash) App.flash("Save failed: " + e.message, 4000);
    }
  },

  async compete() {
    // Save the current network, then submit to Alice as an action
    try {
      // 1. Save first
      await App.saveFile();

      // 2. Gather network stats for the action
      const cityEl = document.getElementById("sidebar-city");
      const city = cityEl ? cityEl.textContent.trim() : "Unknown";
      const stats = typeof Sim !== "undefined" && Sim.lastResults ? Sim.lastResults : {};
      const structCount = document.querySelectorAll(".station-marker").length || "?";

      // 3. Submit to Alice via API (creates or updates an action)
      const resp = await fetch("/api/network/compete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          city: city,
          stations: structCount,
          simulation: stats,
        }),
      });

      if (resp.ok) {
        const result = await resp.json();
        flashSuccess(`Submitted: ${city} — ${result.message || "Action created"}`);
      } else {
        const err = await resp.json().catch(() => ({}));
        alert(err.error || "Submit failed — is Alice running?");
      }
    } catch (e) {
      console.error("Compete failed:", e);
      alert("Could not submit. Save completed but Alice submission failed.");
    }
  },

  async captureMap() {
    setStatus("Capturing map…");
    try {
      // Hide UI elements that shouldn't appear in capture
      const hideEls = document.querySelectorAll(
        ".leaflet-control-zoom, #palette, .leaflet-control-attribution"
      );
      hideEls.forEach(el => el.style.visibility = "hidden");

      const canvas = await html2canvas(document.getElementById("map"), {
        useCORS:    true,
        allowTaint: false,
        logging:    false,
        ignoreElements: el => el.id === "palette" || el.id === "sidebar",
      });

      // Restore hidden elements
      hideEls.forEach(el => el.style.visibility = "");

      // Add city name watermark if available
      const cityName = document.getElementById("sidebar-city")?.textContent?.trim();
      if (cityName) {
        const ctx = canvas.getContext("2d");
        ctx.font = "bold 18px -apple-system, sans-serif";
        ctx.fillStyle = "rgba(255,255,255,0.85)";
        ctx.strokeStyle = "rgba(0,0,0,0.5)";
        ctx.lineWidth = 3;
        const text = `${cityName} — JPods MeshMobility`;
        ctx.strokeText(text, 14, canvas.height - 14);
        ctx.fillText(text, 14, canvas.height - 14);
      }
      canvas.toBlob(async (blob) => {
        const dt       = new Date().toISOString().slice(0, 10);
        const filename = `jpods-network-${dt}.png`;
        if (window.showSaveFilePicker) {
          try {
            const captureOpts = {
              suggestedName: filename,
              types: [{ description: "PNG image", accept: { "image/png": [".png"] } }],
            };
            if (App._lastDir) captureOpts.startIn = App._lastDir;
            const handle = await window.showSaveFilePicker(captureOpts);
            const writable = await handle.createWritable();
            await writable.write(blob);
            await writable.close();
            setStatus(`Captured: ${handle.name}`);
            return;
          } catch (e) {
            if (e.name === "AbortError") { setStatus("Ready"); return; }
          }
        }
        // Fallback
        const url = URL.createObjectURL(blob);
        const a   = document.createElement("a");
        a.href     = url;
        a.download = filename;
        a.click();
        URL.revokeObjectURL(url);
        setStatus(`Captured: ${filename}`);
      }, "image/png");
    } catch (e) {
      alert("Map capture failed: " + e.message);
      setStatus("Ready");
    }
  },

  async printReport(evt) {
    if (!(evt && evt.shiftKey)) {
      window.open("/api/network/report", "_blank");
      return;
    }
    // Shift+click: copy the same report as Markdown for pasting into other documents
    try {
      const r = await fetch("/api/network/report.md", { credentials: "same-origin" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      await navigator.clipboard.writeText(await r.text());
      if (App.flash) App.flash("Report copied as Markdown", 3000);
      setStatus("Report copied to clipboard as Markdown");
    } catch (e) {
      alert("Could not copy the report: " + e.message);
    }
  },

  _render(geojson) {
    if (!geojson || !geojson.features) return;

    // Clear existing
    _layers.lines.clearLayers();
    _layers.nodes.clearLayers();
    _layers.waypoints.clearLayers();
    Object.keys(_lineMap).forEach(k => delete _lineMap[k]);
    Object.keys(_nodeMap).forEach(k => delete _nodeMap[k]);
    Object.keys(_partnerMap).forEach(k => delete _partnerMap[k]);
    Object.keys(_cpPropsMap).forEach(k => delete _cpPropsMap[k]);
    Object.keys(_cpMarkerMap).forEach(k => delete _cpMarkerMap[k]);
    Object.keys(_structCenterMarkers).forEach(k => delete _structCenterMarkers[k]);
    Object.keys(_lineStructMap).forEach(k => delete _lineStructMap[k]);
    Object.keys(_structureMetaMap).forEach(k => delete _structureMetaMap[k]);
    Object.keys(_structureLayerMap).forEach(k => delete _structureLayerMap[k]);
    Object.keys(_lineNodeMap).forEach(k => delete _lineNodeMap[k]);
    _hoverStructSid = null;
    _hoverLineId    = null;
    _clearSelection();

    // Build structure meta + line→structure maps, and create one L.layerGroup
    // per structure.  All internal polylines are added to their structure's group
    // so the entire structure can be shown/hidden with a single removeLayer call.
    const _structs = (geojson.metadata || {}).structures || {};
    Object.assign(_structureMetaMap, _structs);
    Object.entries(_structs).forEach(([sid, meta]) => {
      (meta.line_ids || []).forEach(lid => { _lineStructMap[lid] = sid; });
      const lg = L.layerGroup();
      _structureLayerMap[sid] = lg;
      _layers.lines.addLayer(lg);
    });

    // Draw lines first (below nodes)
    geojson.features
      .filter(f => f.properties.type === "line")
      .forEach(f => _addLineFeature(f));

    // Draw free nodes (skip internal structure nodes)
    geojson.features
      .filter(f => ["station","switch"].includes(f.properties.type) &&
                   !f.properties.is_internal)
      .forEach(f => _addNodeFeature(f));

    // Draw CP stub-pair markers (one per connection point)
    geojson.features
      .filter(f => f.properties.type === "cp")
      .forEach(f => _addCpFeature(f));

    // Flag structures with no connected CPs so users can see orphans
    _markOrphans();

    // Transparent hit-zone markers at each structure center so hovering anywhere
    // over the station rectangle or circle body shows the structure ID.
    // circleMarker radius is in pixels so it scales naturally with zoom.
    Object.entries(_structs).forEach(([sid, meta]) => {
      const { center_lat, center_lon, structure_type } = meta;
      if (center_lat == null || center_lon == null) return;
      const radius = structure_type === "station" ? 28 : 18;
      const hitZone = L.circleMarker([center_lat, center_lon], {
        radius,
        color:       "transparent",
        fillColor:   "transparent",
        fillOpacity: 0,
        opacity:     0,
        weight:      0,
        interactive: true,
      });
      const _lat = (center_lat || 0).toFixed(5);
      const _lon = (center_lon || 0).toFixed(5);
      hitZone.bindTooltip(`${sid}<br><span style="font-size:10px;color:#aaa">${_lat}, ${_lon}</span>`, { sticky: true, className: "line-tooltip" });
      hitZone.on("mouseover", () => { _hoverStructSid = sid; });
      hitZone.on("mouseout",  () => { if (_hoverStructSid === sid) _hoverStructSid = null; });
      hitZone.on("click", (e) => {
        L.DomEvent.stopPropagation(e);
        if (typeof TimeMap !== "undefined" && TimeMap.isActive()) {
          TimeMap.handleClick(e.latlng.lat, e.latlng.lng); return;
        }
        if (!_readOnly && !_moveState.active) {
          _selectedStructSid = sid;
          _selectedCpId      = null;
          _selectedNodeId    = null;
          setStatus(`${sid} selected — Delete to remove · Alt+drag to move`);
        }
      });
      _layers.nodes.addLayer(hitZone);
      _structCenterMarkers[sid] = hitZone;
    });

    // Draw waypoint markers for all lines that have them
    geojson.features
      .filter(f => f.properties.type === "line" &&
                   f.properties.via_markers && f.properties.via_markers.length)
      .forEach(f => _renderWaypointMarkers(f));

    // Update sidebar
    const m = geojson.metadata || {};
    App._lastMeta = m;  // cache for station coverage overlay
    App._lastOverlays = geojson.overlays || {};
    // Restore city label
    if (m.city_label) {
      const sc = document.getElementById("sidebar-city");
      if (sc) sc.textContent = m.city_label;
      const cl = document.getElementById("overlay-city-label");
      if (cl) cl.textContent = m.city_label;
    }
    const circles = m.circle_count || 0;
    const stations = m.station_count || 0;
    const miles = m.route_miles || 0;
    const km = m.route_km || 0;
    const columns = m.column_count || 0;
    document.getElementById("net-stats").innerHTML =
      `Stations: ${stations} &nbsp; Circles: ${circles}<br>` +
      `Guideway: ${miles} mi (${km} km) &nbsp; Columns: ${columns.toLocaleString()}<br>` +
      `Solar: ${m.solar_mw || 0} MW`;
    document.getElementById("status-net").textContent =
      `Stations: ${stations} · Circles: ${circles} · Total: ${miles} mi`;
    WalkCircle.setReach(m.walk_m, m.bike_m);
    // Report summarises the design — available whenever there is one, not only after Run
    document.getElementById("btn-report").disabled = (stations + circles) === 0;

    // Fit map only when explicitly loading a file (not on every edit)
    if (_fitOnNextRender) {
      _fitOnNextRender = false;
      const pts = geojson.features
        .filter(f => f.geometry.type === "Point")
        .map(f => [f.geometry.coordinates[1], f.geometry.coordinates[0]]);
      if (pts.length > 1) {
        map.fitBounds(L.latLngBounds(pts), { padding: [40, 40], maxZoom: 18 });
      } else if (pts.length === 1) {
        map.setView(pts[0], 17);
      }
    }
  },

  async refresh() {
    setStatus("Refreshing…");
    try {
      const geojson = await api("GET", "/api/network");
      App._render(geojson);
      setStatus("Ready");
    } catch (err) {
      setStatus("Refresh failed — check server");
    }
  },

  getMap() { return map; },
  getLayers() { return _layers; },
  getLineMap() { return _lineMap; },
  getNodeMap() { return _nodeMap; },
  getPartnerLine(lid) { return _partnerMap[lid] || null; },
};

// ── Line rendering ────────────────────────────────────────────────────────────

function _addLineFeature(f) {
  const lid          = f.properties.line_id;
  const coords       = f.geometry.coordinates.map(([lng, lat]) => [lat, lng]);
  const lineRole     = f.properties.line_role;
  const isConverging = f.properties.is_converging;

  // Track start/end node IDs so connector endpoints can follow structure moves
  _lineNodeMap[lid] = { s: f.properties.start_node, e: f.properties.end_node };

  // Color by role:
  //   connector (CP↔CP through-guideway) → green  (has both inbound + outbound ends)
  //   siding (internal station track)    → inverted red/blue
  //   all others                         → blue=outbound, red=inbound
  let color;
  if (lineRole === "connector") {
    color = "#27ae60";                                          // green
  } else if (lineRole === "siding") {
    color = isConverging ? "#3498db" : "#e74c3c";              // inverted
  } else {
    color = isConverging ? "#e74c3c" : "#3498db";              // normal
  }

  const pl = L.polyline(coords, {
    color,
    weight: 2.5,
    opacity: 0.85,
  });

  // Arrowhead (if plugin available)
  if (pl.arrowheads) {
    pl.arrowheads({ size: "8px", frequency: "endonly", fill: true });
  }

  const structSid = _lineStructMap[lid];  // set if this line belongs to a structure

  if (structSid) {
    // ── Internal structure line — object behavior ──────────────────────────
    // Cannot be broken, waypointed, or inspected individually.
    // Hover arms the Alt+drag handle; click selects the parent structure.
    pl.on("mouseover", () => { _hoverStructSid = structSid; });
    pl.on("mouseout",  () => { if (_hoverStructSid === structSid) _hoverStructSid = null; });
    pl.on("click", (e) => {
      L.DomEvent.stopPropagation(e);
      if (typeof TimeMap !== "undefined" && TimeMap.isActive()) {
        TimeMap.handleClick(e.latlng.lat, e.latlng.lng); return;
      }
      if (_moveState.active) return;
      _selectedStructSid = structSid;
      _selectedCpId      = null;
      _selectedNodeId    = null;
      setStatus(`${structSid} selected — Delete to remove · Alt+drag to move`);
    });
    // No tooltip on individual structure lines — the center hit-zone marker handles hover.

  } else {
    // ── Free guideway — individual behavior ───────────────────────────────
    // Track hover so Alt+mousedown knows which line to bend
    pl.on("mouseover", () => { _hoverLineId = lid; });
    pl.on("mouseout",  () => { if (_hoverLineId === lid) _hoverLineId = null; });

    pl.on("click", (e) => {
      L.DomEvent.stopPropagation(e);
      if (typeof TimeMap !== "undefined" && TimeMap.isActive()) {
        TimeMap.handleClick(e.latlng.lat, e.latlng.lng); return;
      }
      if (Editor.isWaypointing()) return;
      if (e.originalEvent.shiftKey) {
        Waypoints.addWaypoint(lid, e.latlng.lat, e.latlng.lng);
      } else if (e.originalEvent.ctrlKey || e.originalEvent.metaKey) {
        Editor.breakLine(lid);
      } else {
        _showLineInfo(f.properties);
      }
    });
    pl.on("contextmenu", (e) => {
      L.DomEvent.stopPropagation(e);
      L.DomEvent.preventDefault(e);
      if (Editor.isWaypointing()) {
        Waypoints.addAlignWaypoint(lid, e.latlng.lat, e.latlng.lng);
      }
    });
    pl.bindTooltip(
      `Line ${lid}<br>${f.properties.length_m} m`,
      { sticky: true, className: "line-tooltip" }
    );
  }

  // Route into structure layer group or free-guideway layer
  const structLg = _structureLayerMap[_lineStructMap[lid]];
  if (structLg) structLg.addLayer(pl);
  else          _layers.lines.addLayer(pl);

  _lineMap[lid] = pl;
  if (f.properties.partner_id) _partnerMap[lid] = f.properties.partner_id;
}

// ── Node rendering ────────────────────────────────────────────────────────────

function _nodeIcon(type, nodeRole) {
  if (nodeRole === "cp_tip") {
    return L.divIcon({ className: "node-marker-cp", iconSize: null });
  }
  const cls = {
    station: "node-marker-station",
    switch:  "node-marker-switch",
  }[type] || "node-marker-switch";
  return L.divIcon({ className: cls, iconSize: null });
}

function _addNodeFeature(f) {
  const [lng, lat] = f.geometry.coordinates;
  const type = f.properties.type;
  const nid  = f.properties.node_id;

  const nodeRole = f.properties.node_role;
  const marker = L.marker([lat, lng], {
    icon: _nodeIcon(type, nodeRole),
    draggable: false,
  });

  marker.bindTooltip(nid, { direction: "top", offset: [0, -6] });

  marker.on("click", (e) => {
    if (typeof TimeMap !== "undefined" && TimeMap.isActive()) {
      TimeMap.handleClick(e.latlng.lat, e.latlng.lng); return;
    }
    if (e.originalEvent.shiftKey) {
      Editor.removeNode(nid);
    } else if (Editor.isDrawingLine()) {
      Editor.lineNodeClick(nid, lat, lng);
    } else {
      // Select this node — Delete key will remove it
      _selectedNodeId = nid;
      setStatus(`${nid} selected — press Delete to remove`);
      if (type === "station") _showStationPanel(nid);
    }
  });

  _layers.nodes.addLayer(marker);
  _nodeMap[nid] = marker;
}

// ── CP stub-pair markers ──────────────────────────────────────────────────────

let _selectedCpId    = null;   // cp_id of first CP clicked, waiting for a partner
let _selectedNodeId  = null;   // node_id of last-clicked node (Delete key removes it)
let _selectedStructSid = null; // structure_id of last-clicked structure (Delete key removes it)

function _cpIcon(props, selected, isOrphan = false) {
  const isCircle  = props.structure_type === "traffic_circle";
  const connected = !!props.connected_to;
  const heading   = props.heading_deg || 0;

  const markerCls = [
    "cp-marker",
    isCircle  ? "cp-circle"    : "",
    connected ? "cp-connected" : "",
    isOrphan  ? "cp-orphan"    : "",
  ].filter(Boolean).join(" ");
  const hitCls = ["cp-hit", selected ? "cp-hit-selected" : ""].filter(Boolean).join(" ");

  // Rotate the badge so the right-side dot always sits over the outbound stub
  // and the left-side dot over the inbound stub, regardless of heading.
  // Logic: CSS rotate(heading°) CW maps the badge's right edge to bearing
  // (90 + heading)° = east_h = the outbound (right-of-travel) direction.
  // Dot order: cp-in first (left), cp-out second (right).
  return L.divIcon({
    className: "",
    html: `<div class="${hitCls}">
             <div class="${markerCls}" style="transform:rotate(${heading}deg)">
               <div class="cp-dot cp-in"></div>
               <div class="cp-dot cp-out"></div>
             </div>
           </div>`,
    iconSize:   [100, 50],
    iconAnchor: [ 50, 25],
  });
}

// Detect orphaned structures (all CPs unconnected) and pulse their markers.
// Called at end of every _render so it reflects the current network state.
function _markOrphans() {
  // Group CP ids by structure
  const structCps = {};
  Object.entries(_cpPropsMap).forEach(([cpId, props]) => {
    (structCps[props.structure_id] = structCps[props.structure_id] || []).push(cpId);
  });

  // A structure is an orphan if every one of its CPs has connected_to === null
  const orphanSids = new Set(
    Object.entries(structCps)
      .filter(([, cpIds]) => cpIds.every(id => !_cpPropsMap[id].connected_to))
      .map(([sid]) => sid)
  );

  // Update marker icons for all CPs
  Object.entries(_cpPropsMap).forEach(([cpId, props]) => {
    const mk = _nodeMap[cpId];
    if (!mk) return;
    const isOrphan   = orphanSids.has(props.structure_id);
    const isSelected = cpId === _selectedCpId;
    mk.setIcon(_cpIcon(props, isSelected, isOrphan));
    const tip = isOrphan
      ? `${cpId} ⚠ no connections — click to connect`
      : props.connected_to
        ? `${cpId} ↔ ${props.connected_to}  (Shift+click to disconnect)`
        : `${cpId} (open — click to select)`;
    mk.setTooltipContent(tip);
  });

  return orphanSids.size;
}

// Strip ".CP_N" / ".CP0" suffix to get the human-readable structure name.
function _cpStructName(cpId) {
  const i = cpId.lastIndexOf('.');
  return i >= 0 ? cpId.substring(0, i) : cpId;
}

// Build the edit-mode tooltip text for a CP (connection info + action hint).
function _cpTooltipText(cpId, props) {
  const connected = !!props.connected_to;
  return connected
    ? `${_cpStructName(cpId)} ↔ ${_cpStructName(props.connected_to)}  (Shift+click to disconnect)`
    : `${_cpStructName(cpId)} (open — click to select)`;
}

function _addCpFeature(f) {
  const [lng, lat] = f.geometry.coordinates;
  const props      = f.properties;
  const cpId       = props.cp_id;
  const isSelected = cpId === _selectedCpId;

  const marker = L.marker([lat, lng], {
    icon: _cpIcon(props, isSelected),
    draggable: false,
  });

  // In edit mode show connection info; in locked mode show nothing (structure
  // body tooltip via the polyline already shows the structure name).
  if (!_readOnly) {
    marker.bindTooltip(_cpTooltipText(cpId, props), { direction: "top", offset: [0, -30] });
  }

  _cpMarkerMap[cpId] = marker;

  // Track hover so the document capture mousedown knows which structure to move
  marker.on("mouseover", () => { _hoverStructSid = props.structure_id; });
  marker.on("mouseout",  () => { if (_hoverStructSid === props.structure_id) _hoverStructSid = null; });

  marker.on("click", async (e) => {
    L.DomEvent.stopPropagation(e);  // prevent click reaching map (avoids accidental placement)
    // Suppress CP click right after an Alt+drag move (altKey is released before click fires)
    if (e.originalEvent.altKey || Date.now() - _lastDragEnd < 300) return;
    if (typeof TimeMap !== "undefined" && TimeMap.isActive()) {
      TimeMap.handleClick(e.latlng.lat, e.latlng.lng); return;
    }

    // In line-draw mode, CP click feeds the node into the guideway draw tool.
    // In all other modes (including placement modes), fall through to CP connect/disconnect.
    // stopPropagation above already prevents the placement handler from also firing.
    const mode = Editor.getMode();
    const connected = !!props.connected_to;   // re-read from closure; props stays current per render

    // Shift+click on a connected CP → disconnect
    dbg(`CP click: ${cpId}  shift=${e.originalEvent.shiftKey}  connected=${connected}`);
    if (e.originalEvent.shiftKey && connected) {
      if (_roGuard()) return;
      _selectedCpId = null;
      const r = await api("POST", "/api/network/disconnect_cp", { cp_id: cpId });
      if (r.error) { flashWarning(r.error); return; }
      const gj = await api("GET", "/api/network");
      App._render(gj);
      setStatus(`Disconnected ${cpId}`);
      return;
    }

    if (Editor.isDrawingLine()) {
      Editor.lineNodeClick(props.outbound_node, lat, lng);
      return;
    }

    if (_selectedCpId === null) {
      // First click — select this CP and show its structure's rotation panel
      _selectedCpId = cpId;
      marker.setIcon(_cpIcon(props, true));
      setStatus(_readOnly
        ? `${cpId} selected  (Esc to cancel  ·  unlock \uD83D\uDD13 to connect or disconnect)`
        : `${cpId} selected — click another CP to connect  ·  Shift+click to disconnect  (Esc to cancel)`);
      // Show rotation panel for the parent structure
      const meta = (await api("GET", "/api/network")).metadata || {};
      const structs = meta.structures || {};
      const s = structs[props.structure_id];
      if (s) StructPanel.show(s.structure_id, s.structure_type, s.heading_deg, s.arm_headings);

    } else if (_selectedCpId === cpId) {
      // Click same CP again — deselect
      _selectedCpId = null;
      marker.setIcon(_cpIcon(props, false));
      setStatus("Ready");

    } else {
      // Second click — connect the two structures via their closest open CPs
      if (_roGuard()) return;
      const partnerCpId = _selectedCpId;
      _selectedCpId = null;
      const structA = (_cpPropsMap[partnerCpId] || {}).structure_id;
      const structB = props.structure_id;
      const r = await api("POST", "/api/network/connect_cps",
                          { struct_a: structA, struct_b: structB });
      if (r.error) { flashWarning(r.error); return; }
      const gj = await api("GET", "/api/network");
      App._render(gj);
      setStatus(`Connected ${r.connected[0]} ↔ ${r.connected[1]}  (${r.lines_added.length} guideways added)`);
    }
  });

  _layers.nodes.addLayer(marker);
  _nodeMap[cpId] = marker;
  _cpPropsMap[cpId] = props;
}

// ── Waypoint markers ─────────────────────────────────────────────────────────

function _renderWaypointMarkers(lineFeature) {
  const lid       = lineFeature.properties.line_id;
  const partnerId = lineFeature.properties.partner_id || null;
  const vias      = lineFeature.properties.via_markers || [];
  const pl        = _lineMap[lid];

  // Only render one set of handles per paired guideway — the lexicographically
  // "lower" line ID owns the handles; the partner's handles are skipped since
  // both lines' waypoints move together when dragged.
  if (partnerId && lid > partnerId) return;

  vias.forEach(({ lat, lon, idx }) => {
    const partnerPl = partnerId ? _lineMap[partnerId] : null;

    const dmk = L.marker([lat, lon], {
      icon: L.divIcon({
        className:  "align-handle",
        iconSize:   [14, 14],
        iconAnchor: [7, 7],
      }),
      draggable: true,
      title: `Align waypoint ${idx}\nDrag to move both guideways\nShift-click to remove`,
    });
    // Tag with metadata so Alt+grab can detect and move existing handles
    dmk._wptData = { lid, partnerId, idx };

    dmk.on("drag", (e) => {
      // Move both guideways in real time
      if (pl) {
        const latlngs = pl.getLatLngs();
        latlngs[idx + 1] = e.latlng;  // +1: index 0 is start_node
        pl.setLatLngs(latlngs);
      }
      if (partnerPl) {
        const latlngs = partnerPl.getLatLngs();
        latlngs[idx + 1] = e.latlng;
        partnerPl.setLatLngs(latlngs);
      }
    });

    dmk.on("dragend", async (e) => {
      const { lat: nlat, lng: nlon } = e.target.getLatLng();
      const updates = [
        api("PUT", `/api/network/line/${lid}/waypoint/${idx}`, { lat: nlat, lon: nlon }),
      ];
      if (partnerId) {
        updates.push(api("PUT", `/api/network/line/${partnerId}/waypoint/${idx}`,
                         { lat: nlat, lon: nlon }));
      }
      await Promise.all(updates);
      const geojson = await api("GET", "/api/network");
      App._render(geojson);
    });

    // Stop mousedown from bubbling to the map's _wpt drag system
    dmk.on("mousedown", (e) => { L.DomEvent.stopPropagation(e); });

    dmk.on("click", (e) => {
      if (e.originalEvent.shiftKey) {
        Waypoints.removeAlignWaypoint(lid, partnerId, idx);
      }
    });

    _layers.waypoints.addLayer(dmk);
  });
}

// ── Info panels ───────────────────────────────────────────────────────────────

function _showLineInfo(props) {
  setStatus(`Line ${props.line_id}: ${props.start_node} → ${props.end_node} (${props.length_m} m)`);
}

function _showStationPanel(nid) {
  document.getElementById("panel-station").style.display = "";
  document.getElementById("station-id").textContent = nid;

  const result = (typeof Sim !== "undefined") ? Sim.getResult() : null;
  const el = document.getElementById("station-detail");

  if (!result) {
    el.textContent = "Run simulation for station data.";
    return;
  }

  const st       = (result.station_stats || []).find(s => s.station_id === nid);
  const outbound = (result.trip_stats    || []).filter(t => t.origin_id === nid);
  const inbound  = (result.trip_stats    || []).filter(t => t.dest_id   === nid);

  function _fmtMs(ms) {
    if (ms == null) return "—";
    const s = ms / 1000;
    return s < 60 ? `${Math.round(s)}s` : `${Math.floor(s/60)}m ${Math.round(s % 60)}s`;
  }

  let html = "";

  if (st) {
    html += `<div style="margin-bottom:8px;padding:5px 8px;background:#1a2a1a;
                         border-radius:4px;font-size:11px;line-height:1.8">
      <b>Boarded:</b> ${st.passengers_boarded} &nbsp;
      <b>Alighted:</b> ${st.passengers_alighted} &nbsp;
      <b>Waiting (end):</b> ${st.passengers_waiting_end}
    </div>`;
  }

  if (outbound.length) {
    html += `<div style="font-size:10px;color:#8bc;font-weight:600;margin:6px 0 2px">
               Outbound (${outbound.length} destinations)</div>`;
    html += `<table style="width:100%;border-collapse:collapse;font-size:10px;color:#bbb">
      <tr style="color:#666"><th style="text-align:left">To</th>
          <th style="text-align:right">Median</th><th style="text-align:right">Trips</th></tr>`;
    outbound.sort((a, b) => (a.median_trip_ms || 0) - (b.median_trip_ms || 0))
            .forEach(t => {
      html += `<tr><td>${t.dest_id}</td>
               <td style="text-align:right">${_fmtMs(t.median_trip_ms)}</td>
               <td style="text-align:right">${t.sample_count}</td></tr>`;
    });
    html += `</table>`;
  }

  if (inbound.length) {
    html += `<div style="font-size:10px;color:#8bc;font-weight:600;margin:8px 0 2px">
               Inbound (${inbound.length} origins)</div>`;
    html += `<table style="width:100%;border-collapse:collapse;font-size:10px;color:#bbb">
      <tr style="color:#666"><th style="text-align:left">From</th>
          <th style="text-align:right">Median</th><th style="text-align:right">Trips</th></tr>`;
    inbound.sort((a, b) => (a.median_trip_ms || 0) - (b.median_trip_ms || 0))
           .forEach(t => {
      html += `<tr><td>${t.origin_id}</td>
               <td style="text-align:right">${_fmtMs(t.median_trip_ms)}</td>
               <td style="text-align:right">${t.sample_count}</td></tr>`;
    });
    html += `</table>`;
  }

  if (!st && !outbound.length && !inbound.length) {
    html = `<div style="font-size:11px;color:#888">No simulation data for ${nid}.</div>`;
  }

  // Watch / clear-focus controls
  const hasResult = !!(typeof Sim !== "undefined" && Sim.getResult());
  html += `<div style="display:flex;gap:6px;margin-top:10px">
    <button onclick="Sim.focusStation('${nid}')"
            ${hasResult ? '' : 'disabled'}
            style="flex:1;padding:5px 0;font-size:11px"
            title="Replay showing only routes that visit this station, at 60× speed">
      ▶ Watch this station
    </button>
    <button onclick="Sim.clearFocus()"
            ${hasResult ? '' : 'disabled'}
            style="flex:1;padding:5px 0;font-size:11px"
            title="Restore full-network replay">
      ⟳ All stations
    </button>
  </div>`;

  el.innerHTML = html;
}

// ── Structure panel (rotation) ────────────────────────────────────────────────

const StructPanel = (() => {
  let _sid = null;
  let _type = null;
  let _currentHeading = 0;
  let _currentArms = [];

  const STATION_PRESETS  = [{label:"N–S",h:0},{label:"E–W",h:90},{label:"NE–SW",h:45},{label:"NW–SE",h:135}];
  const CIRCLE_ROTATIONS = [{label:"N/E/S/W",delta:0},{label:"+45°",delta:45},{label:"+90°",delta:90},{label:"+135°",delta:135}];

  function show(structureId, structureType, headingDeg, armHeadings) {
    _sid  = structureId;
    _type = structureType;
    _currentHeading = headingDeg || 0;
    _currentArms    = armHeadings || [];

    document.getElementById("struct-id").textContent   = structureId;
    document.getElementById("struct-type").textContent = structureType === "station" ? "Station" : "Traffic Circle";
    document.getElementById("struct-heading-input").value = Math.round(_currentHeading);

    // Build preset buttons
    const btns = document.getElementById("struct-heading-btns");
    btns.innerHTML = "";
    const presets = structureType === "station" ? STATION_PRESETS : CIRCLE_ROTATIONS;
    presets.forEach(p => {
      const b = document.createElement("button");
      b.textContent = p.label;
      b.style.cssText = "background:#3a3a3a;border:1px solid #555;color:#ddd;border-radius:3px;padding:4px 2px;font-size:10px;cursor:pointer;text-align:center";
      b.onclick = () => {
        if (_type === "station") {
          _rotate({ heading_deg: p.h });
        } else {
          _rotate({ rotation_deg: p.delta });
        }
      };
      btns.appendChild(b);
    });

    document.getElementById("panel-structure").style.display = "";
  }

  async function _rotate(body) {
    if (!_sid) return;
    const r = await api("POST", `/api/network/structure/${_sid}/rotate`, body);
    if (r.error) { alert(r.error); return; }
    _currentHeading = r.heading_deg || 0;
    _currentArms    = r.arm_headings || [];
    document.getElementById("struct-heading-input").value = Math.round(_currentHeading);
    const geojson = await api("GET", "/api/network");
    App._render(geojson);
    setStatus(`${_sid} rotated`);
  }

  return {
    show,
    applyHeading() {
      const val = parseFloat(document.getElementById("struct-heading-input").value) || 0;
      if (_type === "station") {
        _rotate({ heading_deg: val });
      } else {
        _rotate({ arm_headings: _currentArms.map(h => (h + val) % 360) });
      }
    },
    hide() {
      document.getElementById("panel-structure").style.display = "none";
      _sid = null;
    },
  };
})();

// ── Debug console ─────────────────────────────────────────────────────────────
// Toggle with Ctrl+` (backtick).  Captures dbg() calls — keeps last 40 lines.

const _dbgLines = [];
let   _dbgVisible = false;
let   _dbgEl = null;

function _ensureDbgEl() {
  if (_dbgEl) return;
  _dbgEl = document.createElement("div");
  _dbgEl.id = "rt-debug";
  _dbgEl.style.cssText =
    "position:fixed;bottom:32px;left:0;right:0;max-height:220px;overflow-y:auto;" +
    "background:rgba(0,0,0,0.85);color:#0f0;font:11px/1.4 monospace;" +
    "padding:6px 8px;z-index:9999;display:none;white-space:pre-wrap;";
  document.body.appendChild(_dbgEl);
}

function dbg(msg) {
  _ensureDbgEl();
  const ts = new Date().toISOString().slice(11, 23);
  _dbgLines.push(`[${ts}] ${msg}`);
  if (_dbgLines.length > 40) _dbgLines.shift();
  if (_dbgVisible) _dbgEl.textContent = _dbgLines.join("\n");
  console.log("[dbg]", msg);
}

document.addEventListener("keydown", (e) => {
  // Skip shortcuts when typing in an input/textarea
  const tag = e.target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

  // Undo — Ctrl+Z
  if (e.key === "z" && (e.ctrlKey || e.metaKey) && !e.shiftKey) {
    e.preventDefault();
    (async () => {
      setStatus("Undoing...");
      try {
        const r = await fetch("/api/network/undo", { method: "POST" });
        const data = await r.json();
        if (!r.ok) { setStatus(data.error || "Nothing to undo"); return; }
        App._render(data);
        setStatus(`Undo — ${data.undos_remaining || 0} remaining`);
      } catch (err) { setStatus("Undo failed"); }
    })();
    return;
  }

  // Placement shortcuts — digits select tool, then click map to place
  // Zoom shortcuts — 7 zoom in, 8 zoom out
  switch (e.key) {
    case "1": Editor.startPlace("station",   0); e.preventDefault(); e.stopPropagation(); return;  // N–S
    case "2": Editor.startPlace("station",  90); e.preventDefault(); e.stopPropagation(); return;  // E–W
    case "3": Editor.startPlace("station", 135); e.preventDefault(); e.stopPropagation(); return;  // NW–SE
    case "4": Editor.startPlace("station",  45); e.preventDefault(); e.stopPropagation(); return;  // NE–SW
    case "5": Editor.startPlace("circle",    0); e.preventDefault(); e.stopPropagation(); return;  // Circle
    case "6": Editor.startPlace("circle",   45); e.preventDefault(); e.stopPropagation(); return;  // Circle 45°
    case "7": App.getMap().zoomIn();              e.preventDefault(); e.stopPropagation(); return;  // Zoom in
    case "9": WalkCircle.toggle();               e.preventDefault(); e.stopPropagation(); return;  // Walk radius
    case "8": App.getMap().zoomOut();             e.preventDefault(); e.stopPropagation(); return;  // Zoom out
  }

  if (e.key === "`" && e.ctrlKey) {
    _ensureDbgEl();
    _dbgVisible = !_dbgVisible;
    _dbgEl.style.display = _dbgVisible ? "block" : "none";
    if (_dbgVisible) _dbgEl.textContent = _dbgLines.join("\n");
    e.preventDefault();
  }
});

// ── Status helpers ────────────────────────────────────────────────────────────

function _updateFilename(name) {
  const el = document.getElementById("sidebar-filename");
  if (el) {
    App._currentFilename = name || "";
    _updateDirtyFlag();
  }
}

function _updateDirtyFlag() {
  const el = document.getElementById("sidebar-filename");
  if (!el) return;
  const name = App._currentFilename || "";
  const dot = App._dirty ? " \u25cf" : "";  // filled circle = modified
  el.innerHTML = name
    ? `${name}<span style="color:${App._dirty ? '#f90' : '#4c4'};margin-left:4px">${dot}</span>`
    : "";
}

function setStatus(msg) {
  document.getElementById("status-mode").textContent = msg;
}

let _flashTimer = null;
function flashWarning(msg, ms = 2000) {
  _flashMsg("⚠ " + msg, "#f90", ms);
}
function flashSuccess(msg, ms = 1500) {
  _flashMsg("✓ " + msg, "#4c4", ms);
}
function _flashMsg(msg, color, ms) {
  const el = document.getElementById("status-mode");
  const prev = el.textContent;
  const prevColor = el.style.color;
  el.textContent = msg;
  el.style.color = color;
  clearTimeout(_flashTimer);
  _flashTimer = setTimeout(() => { el.textContent = prev; el.style.color = prevColor; }, ms);
}

// ── API helpers ───────────────────────────────────────────────────────────────

async function api(method, path, body) {
  const opts = { method, headers: { "Content-Type": "application/json" } };
  if (body) opts.body = JSON.stringify(body);
  const r = await fetch(path, opts);
  // Any mutation to the network marks it dirty + auto-save to localStorage
  if (method !== "GET" && path.startsWith("/api/network")) {
    App._dirty = true;
    _updateDirtyFlag();
    _autoSaveDebounced();
  }
  return r.json();
}

// Auto-save to localStorage — survives page reload and server restart
let _autoSaveTimer = null;
function _autoSaveDebounced() {
  clearTimeout(_autoSaveTimer);
  _autoSaveTimer = setTimeout(async () => {
    try {
      const r = await fetch("/api/network/download");
      if (!r.ok) return;
      const text = await r.text();
      localStorage.setItem("rt_autosave", text);
      localStorage.setItem("rt_autosave_ts", new Date().toISOString());
    } catch (e) { /* silent */ }
  }, 3000);  // 3 second debounce
}

// Check for auto-saved network on page load
(function _checkAutoSave() {
  const saved = localStorage.getItem("rt_autosave");
  const ts = localStorage.getItem("rt_autosave_ts");
  if (!saved || !ts) return;

  const age = (Date.now() - new Date(ts).getTime()) / 1000 / 60;
  if (age > 120) {  // older than 2 hours — discard
    localStorage.removeItem("rt_autosave");
    localStorage.removeItem("rt_autosave_ts");
    return;
  }

  // Check if server already has a network loaded
  fetch("/api/network").then(r => r.json()).then(data => {
    const m = data.metadata || {};
    if (m.node_count > 0) return;  // server has a network — don't override

    const mins = Math.round(age);
    if (confirm(`Recover auto-saved network from ${mins} minutes ago?`)) {
      fetch("/api/network/load_text", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: saved, filename: "autosave.jpd" }),
      }).then(r => r.json()).then(data => {
        if (data.features) {
          App._render(data);
          setStatus("Auto-saved network recovered");
          if (typeof App !== "undefined" && App.flash) App.flash("Network recovered from auto-save", 3000);
        }
      });
    } else {
      // User declined — clear auto-save so it doesn't ask again
      localStorage.removeItem("rt_autosave");
      localStorage.removeItem("rt_autosave_ts");
    }
  });
})();


const _stateMap = {"Alabama":"AL","Alaska":"AK","Arizona":"AZ","Arkansas":"AR","California":"CA","Colorado":"CO","Connecticut":"CT","Delaware":"DE","Florida":"FL","Georgia":"GA","Hawaii":"HI","Idaho":"ID","Illinois":"IL","Indiana":"IN","Iowa":"IA","Kansas":"KS","Kentucky":"KY","Louisiana":"LA","Maine":"ME","Maryland":"MD","Massachusetts":"MA","Michigan":"MI","Minnesota":"MN","Mississippi":"MS","Missouri":"MO","Montana":"MT","Nebraska":"NE","Nevada":"NV","New Hampshire":"NH","New Jersey":"NJ","New Mexico":"NM","New York":"NY","North Carolina":"NC","North Dakota":"ND","Ohio":"OH","Oklahoma":"OK","Oregon":"OR","Pennsylvania":"PA","Rhode Island":"RI","South Carolina":"SC","South Dakota":"SD","Tennessee":"TN","Texas":"TX","Utah":"UT","Vermont":"VT","Virginia":"VA","Washington":"WA","West Virginia":"WV","Wisconsin":"WI","Wyoming":"WY","District of Columbia":"DC","United States":"US"};

function _jpdFilename() {
  // ST_CityName_YYYY-MM-DD.jpd — CamelCase city, no spaces, state + city only
  const cityEl = document.getElementById("sidebar-city");
  const cityText = cityEl ? cityEl.textContent.trim() : "";
  const today = new Date().toISOString().slice(0, 10);
  if (!cityText) return `network_${today}.jpd`;
  const parts = cityText.split(",").map(s => s.trim());
  // CamelCase: capitalize each word, remove spaces
  const city = (parts[0] || "network").split(/\s+/).map(
    w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()
  ).join("");
  let st = "";
  for (const p of parts) { if (_stateMap[p]) { st = _stateMap[p]; break; } }
  return st ? `${st}_${city}_${today}.jpd` : `${city}_${today}.jpd`;
}

async function _postRaw(path, body) {
  const r = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return r.json();
}

// ── Waypoint tool — hover circle + click-drag-release ────────────────────────
//
// When the Waypoint tool is active:
//   • Hover near a guideway → teal capture circle snaps to the line
//   • Mousedown (left) → disable map pan, start drag, preview both polylines live
//   • Mouseup → POST waypoint to both guideways at release position, re-render
//   • Right-click a line → place waypoint on both (handled in line contextmenu above)
//   • Escape mid-drag → restore original polylines, cancel

const _wpt = {
  circle:     null,   // L.circleMarker — hover indicator
  nearLid:    null,   // line id nearest to cursor (when hovering)
  dragging:   false,
  dragLid:    null,
  dragPid:    null,   // partner line id
  dragSegIdx: 0,      // which segment to insert into
  origLls:    {},     // snapshot { lid: [...LatLng] } taken at mousedown
  tempMk:     null,   // draggable temp handle marker
};

// Use layer coordinates (correct for closestLayerPoint)
function _wptNearest(latlng) {
  const layerPt = map.latLngToLayerPoint(latlng);
  let bestLid = null, bestDist = Infinity, bestSnap = null;
  Object.entries(_lineMap).forEach(([lid, pl]) => {
    const cp = pl.closestLayerPoint(layerPt);
    if (cp && cp.distance < bestDist) {
      bestDist = cp.distance;
      bestLid  = lid;
      bestSnap = map.layerPointToLatLng(cp);
    }
  });
  return (bestLid && bestDist <= 30) ? { lid: bestLid, snap: bestSnap } : null;
}

// Find which segment of pl is closest to layerPt (returns index i → insert after pts[i])
function _wptSegment(pl, layerPt) {
  const pts = pl.getLatLngs().map(ll => map.latLngToLayerPoint(ll));
  let best = 0, bestD = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const cp = L.LineUtil.closestPointOnSegment(layerPt, pts[i], pts[i + 1]);
    const d  = layerPt.distanceTo(cp);
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}

function _wptHideCircle() {
  if (_wpt.circle && map.hasLayer(_wpt.circle)) map.removeLayer(_wpt.circle);
}

// Called by editor.js Escape handler to abort a drag in progress
function wptCancel() {
  if (!_wpt.dragging) return;
  _wpt.dragging = false;
  map.dragging.enable();
  if (_wpt.tempMk) { map.removeLayer(_wpt.tempMk); _wpt.tempMk = null; }
  // Restore original polylines
  Object.entries(_wpt.origLls).forEach(([lid, orig]) => {
    const pl = _lineMap[lid];
    if (pl) pl.setLatLngs(orig);
  });
  _wpt.origLls = {};
  if (_wpt.circle) _wpt.circle.setStyle({ fillOpacity: 0.25, weight: 3 });
}

map.on("mousemove", (e) => {
  if (!Editor.isWaypointing()) { _wptHideCircle(); return; }
  if (_moveState.active) return;   // structure move in progress — skip waypoint preview

  if (_wpt.dragging) {
    // Live drag: update temp handle + both polylines
    if (_wpt.tempMk) _wpt.tempMk.setLatLng(e.latlng);
    const si = _wpt.dragSegIdx;
    Object.entries(_wpt.origLls).forEach(([lid, orig]) => {
      const pl = _lineMap[lid];
      if (pl) pl.setLatLngs([...orig.slice(0, si + 1), e.latlng, ...orig.slice(si + 1)]);
    });
    return;
  }

  // Hover: show/update capture circle
  const hit = _wptNearest(e.latlng);
  if (!hit) { _wptHideCircle(); _wpt.nearLid = null; return; }

  _wpt.nearLid = hit.lid;
  if (!_wpt.circle) {
    _wpt.circle = L.circleMarker(hit.snap, {
      radius: 12, color: "#1abc9c", fillColor: "#1abc9c",
      fillOpacity: 0.25, weight: 3, interactive: false,
    }).addTo(map);
  } else {
    if (!map.hasLayer(_wpt.circle)) _wpt.circle.addTo(map);
    _wpt.circle.setLatLng(hit.snap);
  }
});

map.on("mousedown", (e) => {
  if (!Editor.isWaypointing()) return;
  if (e.originalEvent.button !== 0) return;   // left button only
  // Don't intercept clicks on existing waypoint handles
  if (e.originalEvent.target?.closest?.(".align-handle")) return;

  // Fresh nearest check at mousedown — don't trust stale hover state
  const hit = _wptNearest(e.latlng);
  if (!hit) return;

  e.originalEvent.preventDefault();
  map.dragging.disable();

  const lid = hit.lid;
  const pl  = _lineMap[lid];
  if (!pl) return;

  // If the clicked line belongs to a structure, move the whole structure.
  // (Waypoint routing inside a structure footprint is not useful — structures
  //  have fixed internal geometry that should move as a unit.)
  const structSid = _lineStructMap[lid];
  if (structSid) {
    _moveState.origPos = {};
    Object.entries(_cpPropsMap).forEach(([cpId, p]) => {
      if (p.structure_id !== structSid) return;
      const mk = _nodeMap[cpId];
      if (mk) _moveState.origPos[cpId] = mk.getLatLng();
    });
    _moveState.connectors = [];
    _moveState.internalLines = [];
    const wptMeta = _structureMetaMap[structSid];
    if (wptMeta) {
      (wptMeta.line_ids || []).forEach(lid2 => {
        const pl = _lineMap[lid2];
        if (pl) _moveState.internalLines.push({ lid: lid2, origLls: pl.getLatLngs().map(ll => ({ lat: ll.lat, lng: ll.lng })) });
      });
    }
    _moveState.active      = true;
    _moveState.sid         = structSid;
    _moveState.startLatlng = e.latlng;
    setStatus(`Moving ${structSid} — release to drop`);
    return;
  }

  // Partner lookup: check both forward and reverse in _partnerMap
  // (hover may have snapped to either of the two parallel guideways)
  const pid = _partnerMap[lid] ||
              Object.keys(_partnerMap).find(k => _partnerMap[k] === lid) ||
              null;

  _wpt.dragging   = true;
  _wpt.dragLid    = lid;
  _wpt.dragPid    = pid;
  _wpt.dragSegIdx = _wptSegment(pl, map.latLngToLayerPoint(e.latlng));

  // Temp handle at click position
  _wpt.tempMk = L.marker(e.latlng, {
    icon: L.divIcon({ className: "align-handle", iconSize: [14, 14], iconAnchor: [7, 7] }),
    zIndexOffset: 1000,
    interactive: false,
  }).addTo(_layers.waypoints);

  if (_wpt.circle) _wpt.circle.setStyle({ fillOpacity: 0.6, weight: 4 });
});

async function _wptCommit(latlng) {
  if (!_wpt.dragging) return;
  _wpt.dragging = false;
  map.dragging.enable();
  if (_wpt.tempMk) { map.removeLayer(_wpt.tempMk); _wpt.tempMk = null; }
  if (_wpt.circle) _wpt.circle.setStyle({ fillOpacity: 0.25, weight: 3 });
  if (_wpt.dragLid) {
    await Waypoints.addAlignWaypoint(_wpt.dragLid, latlng.lat, latlng.lng);
  }
}

map.on("mouseup", (e) => _wptCommit(e.latlng));

// Safety net: release outside the map container
document.addEventListener("mouseup", (e) => {
  if (!_wpt.dragging) return;
  const r   = map.getContainer().getBoundingClientRect();
  const lpt = map.containerPointToLatLng(L.point(e.clientX - r.left, e.clientY - r.top));
  _wptCommit(lpt);
});

// ── Waypoints module ──────────────────────────────────────────────────────────

const Waypoints = {

  // Shift-click on a single line — adds to that line only
  async addWaypoint(lineId, lat, lon) {
    const r = await api("POST", `/api/network/line/${lineId}/waypoint`,
                        { lat, lon });
    if (r.error) { alert(r.error); return; }
    const geojson = await api("GET", "/api/network");
    App._render(geojson);
    setStatus(`Waypoint added to ${lineId}`);
  },

  // Align tool — adds to both guideways of the pair simultaneously
  async addAlignWaypoint(lineId, lat, lon) {
    // Check both directions: this line → partner, or partner → this line
    const partnerId = App.getPartnerLine(lineId) ||
                      Object.keys(_partnerMap).find(k => _partnerMap[k] === lineId) ||
                      null;
    const posts = [
      api("POST", `/api/network/line/${lineId}/waypoint`, { lat, lon }),
    ];
    if (partnerId) {
      posts.push(api("POST", `/api/network/line/${partnerId}/waypoint`, { lat, lon }));
    }
    const results = await Promise.all(posts);
    if (results.some(r => r.error)) { alert(results.find(r => r.error).error); return; }
    const geojson = await api("GET", "/api/network");
    App._render(geojson);
    setStatus(`Waypoint placed — drag to move both guideways`);
  },

  async removeWaypoint(lineId, idx) {
    const r = await api("DELETE", `/api/network/line/${lineId}/waypoint/${idx}`);
    if (r.error) { alert(r.error); return; }
    const geojson = await api("GET", "/api/network");
    App._render(geojson);
    setStatus(`Waypoint removed from ${lineId}`);
  },

  // Remove paired waypoints (from align handle)
  async removeAlignWaypoint(lineId, partnerId, idx) {
    const deletes = [
      api("DELETE", `/api/network/line/${lineId}/waypoint/${idx}`),
    ];
    if (partnerId) {
      deletes.push(api("DELETE", `/api/network/line/${partnerId}/waypoint/${idx}`));
    }
    await Promise.all(deletes);
    const geojson = await api("GET", "/api/network");
    App._render(geojson);
    setStatus(`Waypoint removed`);
  },

};

// ── Floating palette ──────────────────────────────────────────────────────────

const Palette = (() => {
  const el     = document.getElementById("palette");
  const header = document.getElementById("palette-header");
  const body   = document.getElementById("palette-body");
  const colBtn = document.getElementById("palette-collapse");

  // Restore saved position
  const saved = (() => {
    try { return JSON.parse(localStorage.getItem("rt_palette")); } catch { return null; }
  })();
  if (saved) {
    el.style.left = saved.left;
    el.style.top  = saved.top;
  }
  if (saved?.collapsed) {
    body.classList.add("collapsed");
    colBtn.textContent = "+";
  }

  // Drag
  let _drag = null;
  header.addEventListener("mousedown", e => {
    if (e.target === colBtn) return;
    const r = el.getBoundingClientRect();
    _drag = { ox: e.clientX - r.left, oy: e.clientY - r.top };
    e.preventDefault();
  });
  document.addEventListener("mousemove", e => {
    if (!_drag) return;
    el.style.left = Math.max(0, e.clientX - _drag.ox) + "px";
    el.style.top  = Math.max(0, e.clientY - _drag.oy) + "px";
  });
  document.addEventListener("mouseup", () => {
    if (_drag) _save();
    _drag = null;
  });

  function _save() {
    localStorage.setItem("rt_palette", JSON.stringify({
      left:      el.style.left,
      top:       el.style.top,
      collapsed: body.classList.contains("collapsed"),
    }));
  }

  return {
    toggle() {
      const collapsed = body.classList.toggle("collapsed");
      colBtn.textContent = collapsed ? "+" : "−";
      _save();
    },
  };
})();

// ── Bootstrap ─────────────────────────────────────────────────────────────────

(async () => {
  // Check for ?load= or ?clone= from the library page
  const params = new URLSearchParams(window.location.search);
  const libFile = params.get("load") || params.get("clone");
  if (libFile) {
    try {
      const r = await api("POST", "/api/network/load_library", { filename: libFile });
      if (r && r.features) {
        _fitOnNextRender = true;
        App._render(r);
        if (r.settings) Object.assign(window._settings || {}, r.settings);
        const mode = params.get("clone") ? "clone" : "open";
        if (mode === "clone") {
          // Clone mode: clear the save path so user saves to a new file
          App._saveHandle = null;
          App._dirty = true;
          setStatus(`Cloned: ${libFile.replace('.jpd', '')} — save to keep your copy`);
        } else {
          setStatus(`Loaded: ${libFile.replace('.jpd', '')}`);
        }
        // Clean the URL so reload doesn't re-trigger the load
        window.history.replaceState({}, "", "/app");
        return;
      }
    } catch (e) {
      setStatus(`Library load failed: ${e.message}`);
    }
  }
  const geojson = await api("GET", "/api/network");
  App._render(geojson);
})();
