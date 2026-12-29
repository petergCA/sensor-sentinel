/**
 * Sensor Sentinel — companion Lovelace card.
 *
 * Buildless vanilla custom element (no Lit/npm) so it ships inside the
 * integration and needs zero manual resource setup. Renders the live incident
 * list from sensor.sentinel_unavailable_count and drives the one-click actions
 * (snooze / exclude / why? / ping) through the sensor_sentinel.* services and
 * the sensor_sentinel/list websocket command.
 */

// Keep in step with manifest.json (a test checks); shown in the console banner.
const CARD_VERSION = "0.11.2";

const DEFAULT_ENTITY = "sensor.sentinel_unavailable_count";

// Silent devices (dead batteries that never went unavailable) get one group of
// their own, pinned first whatever group_by says: the fix is the same for all
// of them, and it isn't "reload the integration".
const SILENT_KEY = "__silent__";
const SILENT_LABEL = "Silent - Check Battery";
// Group-action keys for one issue's entities (devices mode), next to the
// ordinary group keys: "issue:device:<id>" etc.
const ISSUE_PREFIX = "issue:";

const CONFIG_DEFAULTS = {
  entity: DEFAULT_ENTITY,
  sort: "count",
  group_by: "integration",
  show_by: "entity",
  collapse_by_default: false,
  zwave_ping: true,
  show_reload: true,
  sparkline_hours: 0,
};

const EDITOR_SCHEMA = [
  { name: "entity", required: true, selector: { entity: { domain: "sensor" } } },
  {
    name: "group_by",
    selector: {
      select: {
        mode: "dropdown",
        options: [
          { value: "integration", label: "Integration" },
          { value: "area", label: "Area" },
        ],
      },
    },
  },
  {
    name: "show_by",
    selector: {
      select: {
        mode: "dropdown",
        options: [
          { value: "entity", label: "Entities" },
          { value: "device", label: "Devices (things to fix)" },
        ],
      },
    },
  },
  {
    name: "sort",
    selector: {
      select: {
        mode: "dropdown",
        options: [
          { value: "count", label: "By count (most down first)" },
          { value: "name", label: "Alphabetical" },
        ],
      },
    },
  },
  { name: "collapse_by_default", selector: { boolean: {} } },
  { name: "zwave_ping", selector: { boolean: {} } },
  { name: "show_reload", selector: { boolean: {} } },
  {
    name: "sparkline_hours",
    selector: {
      number: { min: 0, max: 168, step: 1, mode: "box", unit_of_measurement: "h" },
    },
  },
];

const EDITOR_LABELS = {
  entity: "Count entity",
  group_by: "Group by",
  show_by: "Show by",
  sort: "Sort groups",
  collapse_by_default: "Collapse groups by default",
  zwave_ping: "Show Z-Wave ping button",
  show_reload: "Show reload-integration button (per group)",
  sparkline_hours: "Trend sparkline window (hours, 0 = off)",
};

const SNOOZE_PRESETS = [
  ["15m", 15],
  ["1h", 60],
  ["8h", 480],
  ["1d", 1440],
  ["7d", 10080],
  ["14d", 20160],
];

// "Snoozed … for 20160 min" says nothing at a glance; use the preset's label.
const snoozeLabel = (minutes) =>
  (SNOOZE_PRESETS.find(([, m]) => m === minutes) || [`${minutes} min`])[0];

// Everything user- or state-derived (friendly names, areas, raw states, the
// filter text) goes through here before being interpolated into innerHTML.
// A single entity named e.g. `Sensor <3 "kitchen"` must not be able to break
// the card's markup mid-render.
const esc = (v) =>
  v == null
    ? ""
    : String(v).replace(
        /[&<>"']/g,
        (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
      );

class SensorSentinelCard extends HTMLElement {
  static getConfigElement() {
    return document.createElement("sensor-sentinel-card-editor");
  }

  static getStubConfig() {
    return { ...CONFIG_DEFAULTS };
  }

  setConfig(config) {
    this._config = { ...CONFIG_DEFAULTS, ...(config || {}) };
    if (!this._config.entity) this._config.entity = DEFAULT_ENTITY;
    this._collapsed = this._loadCollapsed();
    this._filter = this._filter || "";
    this._modal = null;
    // Invalidate cached history so a changed window refetches promptly.
    this._historyFetchedAt = 0;
    this._history = null;
    // If hass arrived before the config (see the hass setter), render now.
    if (this._hass) this._render();
  }

  set hass(hass) {
    this._hass = hass;
    // hass can arrive before setConfig (layout cards, rebuild races). Throwing
    // here is fatal: hui-card catches it and swaps in the red "Configuration
    // error" card until the next rebuild. Just hold the hass and wait.
    if (!this._config) return;
    this._maybeFetchHistory();
    // HA hands every card a new hass on EVERY state change anywhere in the
    // instance — thousands of times an hour on a big system. Nothing we draw
    // depends on those other entities, so re-rendering for them was pure DOM
    // churn that also ate clicks (see _render's press guard). Repaint only when
    // our own sensor actually moved.
    const st = this._stateObj();
    const stamp = st ? st.last_updated : null;
    if (stamp !== this._stamp) {
      this._stamp = stamp;
      if (stamp) this._fetchFull();
      this._render();
    } else if (!this._everRendered) {
      this._render();
    }
  }

  connectedCallback() {
    // If this element was created before the module finished loading (slow
    // network/device), a `hass` assigned pre-upgrade sits on the instance and
    // permanently shadows the class setter. Re-route it through the real one.
    if (Object.prototype.hasOwnProperty.call(this, "hass")) {
      const v = this.hass;
      delete this.hass;
      this.hass = v;
    }

    // -- Press guard ---------------------------------------------------------
    // A click is only delivered if press and release land on the SAME element.
    // _render() replaces the card's whole innerHTML, so an incident update that
    // arrived between the two silently destroyed the button under the cursor
    // and the click was never dispatched — the "I have to click Confirm twice"
    // bug. Hold repaints for the duration of a press and flush afterwards.
    this._onPressStart = () => {
      this._pressing = true;
    };
    this._onPressEnd = () => {
      if (!this._pressing) return;
      this._pressing = false;
      // Defer: pointerup is followed synchronously by mouseup and then click.
      // Repainting here would destroy the button before its click dispatches
      // and reintroduce the very bug this guard exists to fix.
      setTimeout(() => {
        if (this._renderPending && !this._pressing) {
          this._renderPending = false;
          this._render();
        }
      }, 0);
    };
    this.addEventListener("pointerdown", this._onPressStart);
    // On window, not the card: releasing with the cursor dragged off the button
    // still has to clear the guard, or the card would stop repainting for good.
    window.addEventListener("pointerup", this._onPressEnd);
    window.addEventListener("pointercancel", this._onPressEnd);

    // Relative ages ("4m", "2h") used to stay fresh only because unrelated
    // state changes kept repainting the card. Now that they don't, tick — but
    // not over an open dialog, a hidden tab, or someone typing in the filter
    // box, since a repaint would drop their caret.
    this._ageTick = setInterval(() => {
      if (this._modal || !this._hass || !this._config || document.hidden) return;
      const active = document.activeElement;
      if (active && this.contains(active) && active.classList?.contains("ss-search")) return;
      this._render();
    }, 30000);

    if (this._hass && this._config) this._render();
  }

  disconnectedCallback() {
    window.removeEventListener("pointerup", this._onPressEnd);
    window.removeEventListener("pointercancel", this._onPressEnd);
    clearInterval(this._ageTick);
    this._pressing = false;
  }

  getCardSize() {
    return 5;
  }

  _stateObj() {
    return this._hass?.states?.[this._config.entity];
  }

  // -- Data fetching -------------------------------------------------------

  async _fetchFull() {
    if (this._fetching || !this._hass) return;
    this._fetching = true;
    try {
      const res = await this._hass.connection.sendMessagePromise({
        type: "sensor_sentinel/list",
      });
      this._incidents = res.incidents || [];
      this._full = true;
    } catch (e) {
      this._full = false;
    } finally {
      this._fetching = false;
      this._render();
    }
  }

  async _maybeFetchHistory() {
    const hours = Number(this._config.sparkline_hours) || 0;
    if (!hours || !this._hass) {
      this._history = null;
      return;
    }
    const now = Date.now();
    if (this._historyFetching || now - (this._historyFetchedAt || 0) < 30000) return;
    this._historyFetching = true;
    this._historyFetchedAt = now;
    try {
      const res = await this._hass.callWS({
        type: "history/history_during_period",
        start_time: new Date(now - hours * 3600 * 1000).toISOString(),
        end_time: new Date(now).toISOString(),
        entity_ids: [this._config.entity],
        minimal_response: true,
        no_attributes: true,
      });
      const series = (res && res[this._config.entity]) || [];
      this._history = series
        .map((s) => ({
          t: (s.lu ?? s.lc) ? (s.lu ?? s.lc) * 1000 : new Date(s.last_updated || s.last_changed).getTime(),
          v: Number(s.s ?? s.state),
        }))
        .filter((p) => Number.isFinite(p.v) && Number.isFinite(p.t));
    } catch (e) {
      this._history = null;
    } finally {
      this._historyFetching = false;
      this._render();
    }
  }

  // -- Actions -------------------------------------------------------------

  _snoozeMinutes(entityId, minutes) {
    this._modal = null;
    this._hass.callService("sensor_sentinel", "snooze", { entity_id: entityId, minutes });
    this._toast(`Snoozed ${this._nameFor(entityId)} for ${snoozeLabel(minutes)}`);
    this._render();
  }

  async _doExclude(entityId) {
    this._modal = null;
    try {
      // Admin-only on the integration side: wait for the answer.
      await this._hass.callService("sensor_sentinel", "exclude", { entity_id: entityId });
      this._toast(`Excluded ${this._nameFor(entityId)} — undo in the integration's Configure dialog`);
    } catch (e) {
      this._toast(`Could not exclude ${this._nameFor(entityId)} (admin required?): ${e?.message || e}`);
    }
    this._render();
  }

  async _disableEntity(entityId) {
    this._modal = null;
    try {
      await this._hass.callWS({
        type: "config/entity_registry/update",
        entity_id: entityId,
        disabled_by: "user",
      });
      this._toast(`Disabled ${this._nameFor(entityId)} — re-enable in Settings → Entities`);
    } catch (e) {
      this._toast(`Could not disable ${entityId} (admin required?): ${e}`);
    }
    this._render();
  }

  async _why(entityId) {
    const name = this._nameFor(entityId);
    const rows = [["Entity", entityId]];
    try {
      const res = await this._hass.callService(
        "sensor_sentinel",
        "explain",
        { entity_id: entityId },
        undefined,
        false,
        true
      );
      const r = res?.response || {};
      if (r.result === "down" && r.reason === "silent") {
        rows.push([
          "Status",
          r.stale
            ? "Silent · stale (treated as retired)"
            : "Silent — the device has stopped reporting",
        ]);
        rows.push(["Last heard from", this._fmtDate(r.last_seen)]);
        rows.push(["Shown state", `${r.state} (last value it reported)`]);
        if (typeof r.battery === "number") {
          rows.push(["Battery (last reported)", `${r.battery}%`]);
        }
      } else if (r.result === "down") {
        rows.push(["Status", r.stale ? "Down · stale (treated as retired)" : "Down"]);
        rows.push(["Down since", this._fmtDate(r.since)]);
        rows.push(["Current state", r.state]);
        if (typeof r.battery === "number") {
          rows.push([
            "Battery (last known)",
            r.battery <= 20 ? `${r.battery}% — likely flat` : `${r.battery}%`,
          ]);
        }
      } else if (r.result === "excluded") {
        rows.push(["Status", "Excluded from Sentinel"]);
        rows.push(["Matched rule", `${r.rule_type} = ${r.value}`]);
      } else if (r.result === "pending_grace") {
        rows.push(["Status", "Bad — waiting out the grace window"]);
        rows.push(["Current state", r.state]);
      } else if (r.result === "bad_awaiting_grace") {
        rows.push(["Status", "Bad — inside the grace window"]);
        rows.push(["Current state", r.state]);
      } else if (r.result === "ok") {
        rows.push(["Status", "OK"]);
        rows.push(["Current state", r.state]);
      } else if (r.result === "missing") {
        rows.push(["Status", "Not found in Home Assistant"]);
      } else {
        rows.push(["Detail", JSON.stringify(r)]);
      }
    } catch (e) {
      rows.push(["Error", String(e)]);
    }
    this._openModal({ kind: "why", eid: entityId, name, rows });
  }

  _nameFor(eid) {
    const inc = (this._incidents || []).find((i) => i.entity_id === eid);
    return inc?.name || this._hass?.states?.[eid]?.attributes?.friendly_name || eid;
  }

  _openModal(modal) {
    this._modal = modal;
    this._render();
  }

  _closeModal() {
    this._modal = null;
    this._render();
  }

  // The node's Ping button (zwave_js.ping is deprecated as of HA 2026.12).
  _pingButton(entityId) {
    const reg = this._hass.entities || {};
    const deviceId = reg[entityId]?.device_id;
    if (!deviceId) return null;
    const hit = Object.values(reg).find(
      (e) =>
        e.device_id === deviceId &&
        e.platform === "zwave_js" &&
        e.entity_id.startsWith("button.") &&
        e.entity_id.endsWith("_ping")
    );
    return hit ? hit.entity_id : null;
  }

  async _ping(entityId) {
    const button = this._pingButton(entityId);
    if (!button) {
      this._toast(`No Ping button for ${entityId}`);
      return;
    }
    try {
      await this._hass.callService("button", "press", {}, { entity_id: button });
      this._toast(`Pinged ${entityId}`);
    } catch (e) {
      this._toast(`Ping failed for ${entityId}: ${e}`);
    }
  }

  _idsForGroup(key) {
    const st = this._stateObj();
    const all =
      this._full && Array.isArray(this._incidents)
        ? this._incidents
        : st?.attributes?.entities || [];
    const inGroup = key.startsWith(ISSUE_PREFIX)
      ? (inc) => this._issueOf(inc) === key.slice(ISSUE_PREFIX.length)
      : (inc) => this._groupKey(inc) === key;
    return all
      .filter((inc) => inGroup(inc) && this._matchesFilter(inc))
      .map((inc) => inc.entity_id);
  }

  _bulkSnooze(key, minutes) {
    this._modal = null;
    const ids = this._idsForGroup(key);
    if (ids.length) this._hass.callService("sensor_sentinel", "snooze", { entity_id: ids, minutes });
    this._toast(`Snoozed ${ids.length} entities for ${snoozeLabel(minutes)}`);
    this._render();
  }

  async _bulkExclude(key) {
    this._modal = null;
    const ids = this._idsForGroup(key);
    if (ids.length) {
      try {
        // One call, so the integration writes its options (and reseeds) once.
        await this._hass.callService("sensor_sentinel", "exclude", { entity_id: ids });
        this._toast(`Excluded ${ids.length} entities — undo in Configure`);
      } catch (e) {
        this._toast(`Could not exclude ${ids.length} entities (admin required?): ${e?.message || e}`);
      }
    }
    this._render();
  }

  async _reloadIntegration(key) {
    this._modal = null;
    const ids = this._idsForGroup(key);
    try {
      // Target the group's entities; HA reloads the config entries they belong to.
      await this._hass.callService(
        "homeassistant",
        "reload_config_entry",
        {},
        { entity_id: ids }
      );
      this._toast(`Reloading ${this._groupLabel(key)}…`);
    } catch (e) {
      this._toast(`Reload failed (admin required?): ${e}`);
    }
    this._render();
  }

  _openEntity(entityId) {
    // Prefer the entity's device page; fall back to the more-info dialog for
    // entities that aren't attached to a device.
    const deviceId = this._hass?.entities?.[entityId]?.device_id;
    if (deviceId) {
      this._navigate(`/config/devices/device/${deviceId}`);
    } else {
      this.dispatchEvent(
        new CustomEvent("hass-more-info", {
          detail: { entityId },
          bubbles: true,
          composed: true,
        })
      );
    }
  }

  _navigate(path) {
    history.pushState(null, "", path);
    this.dispatchEvent(
      new CustomEvent("location-changed", {
        detail: { replace: false },
        bubbles: true,
        composed: true,
      })
    );
  }

  _toast(message) {
    this.dispatchEvent(
      new CustomEvent("hass-notification", {
        detail: { message },
        bubbles: true,
        composed: true,
      })
    );
  }

  // -- Formatting helpers --------------------------------------------------

  _fmtDate(iso) {
    if (!iso) return iso;
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    const locale = this._hass?.locale || {};
    const opts = { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" };
    if (locale.time_format === "12") opts.hour12 = true;
    else if (locale.time_format === "24") opts.hour12 = false;
    if (locale.time_zone === "server" && this._hass?.config?.time_zone) {
      opts.timeZone = this._hass.config.time_zone;
    }
    try {
      return new Intl.DateTimeFormat(locale.language || undefined, opts).format(d);
    } catch (e) {
      return d.toLocaleString();
    }
  }

  _integrationName(id) {
    if (!id || id === "unknown") return "Unknown";
    const loc = this._hass?.localize?.(`component.${id}.title`);
    if (loc) return loc;
    return id.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  }

  _duration(sinceIso) {
    const t = new Date(sinceIso || 0).getTime();
    if (!Number.isFinite(t)) return "?";
    const secs = Math.max(0, (Date.now() - t) / 1000);
    if (secs < 90) return `${Math.round(secs)}s`;
    if (secs < 5400) return `${Math.round(secs / 60)}m`;
    if (secs < 172800) return `${Math.round(secs / 3600)}h`;
    return `${Math.round(secs / 86400)}d`;
  }

  // -- Collapse persistence ------------------------------------------------

  // Group keys are namespaced per group_by mode: "unknown" (an integration we
  // can't resolve) and "unassigned" (no area) are different groups, and an
  // override in one mode must not leak into the other.
  _collapseKey() {
    const entity = this._config?.entity || DEFAULT_ENTITY;
    return `sensor-sentinel-collapsed:${entity}:${this._config?.group_by || "integration"}`;
  }

  _loadCollapsed() {
    // Drop the pre-0.7.8 un-namespaced blob. It's the store that accumulated
    // the stale `false` entries this key change fixes, so there is nothing
    // worth migrating out of it.
    try {
      window.localStorage.removeItem(
        `sensor-sentinel-collapsed:${this._config?.entity || DEFAULT_ENTITY}`
      );
    } catch (e) {
      /* ignore private-mode errors */
    }
    try {
      return JSON.parse(window.localStorage.getItem(this._collapseKey()) || "{}") || {};
    } catch (e) {
      return {};
    }
  }

  _saveCollapsed() {
    try {
      window.localStorage.setItem(this._collapseKey(), JSON.stringify(this._collapsed));
    } catch (e) {
      /* ignore quota/private-mode errors */
    }
  }

  // `_collapsed` only ever holds *deviations* from collapse_by_default: storing
  // a value that already matches the default would pin the group to today's
  // setting and silently ignore a later change in the card editor. Persists as
  // it writes — every caller wants the change to survive a reload, and a
  // mutate-then-forget-to-save pair is a bug waiting to happen.
  _setCollapsed(key, collapsed) {
    if (collapsed === !!this._config.collapse_by_default) delete this._collapsed[key];
    else this._collapsed[key] = collapsed;
    this._saveCollapsed();
  }

  // A manual expand is a triage gesture for the incident in front of you, not a
  // permanent setting. Once a group has no incidents left its override is dead
  // weight — and keeping it is exactly what made the next entity to go down
  // reappear expanded despite collapse_by_default. Forget groups that are gone
  // so they come back at the configured default.
  _pruneCollapsed(liveKeys) {
    const live = new Set(liveKeys);
    const def = !!this._config.collapse_by_default;
    let changed = false;
    for (const k of Object.keys(this._collapsed)) {
      if (!live.has(k) || this._collapsed[k] === def) {
        delete this._collapsed[k];
        changed = true;
      }
    }
    if (changed) this._saveCollapsed();
  }

  // -- Render --------------------------------------------------------------

  _groupKey(inc) {
    if (inc.reason === "silent") return SILENT_KEY;
    if (this._config.group_by === "area") return inc.area || "unassigned";
    return inc.integration || "unknown";
  }

  // -- Devices mode: one row per issue (a device, a dead integration, or a
  // lone entity), with its entities folded underneath. The issue key comes
  // from the integration, so the rows always add up to the header count.
  _byDevice() {
    return this._config.show_by === "device";
  }

  _issueOf(inc) {
    return inc.issue || `entity:${inc.entity_id}`;
  }

  _units(rows) {
    return this._byDevice() ? new Set(rows.map((inc) => this._issueOf(inc))).size : rows.length;
  }

  _groupLabel(key) {
    if (key.startsWith(ISSUE_PREFIX)) {
      return (this._issueNames || {})[key.slice(ISSUE_PREFIX.length)] || key.slice(ISSUE_PREFIX.length);
    }
    if (key === SILENT_KEY) return SILENT_LABEL;
    if (this._config.group_by === "area") return key;
    return this._integrationName(key);
  }

  _matchesFilter(inc) {
    const f = (this._filter || "").trim().toLowerCase();
    if (!f) return true;
    return (
      (inc.name || "").toLowerCase().includes(f) ||
      (inc.entity_id || "").toLowerCase().includes(f) ||
      (inc.area || "").toLowerCase().includes(f) ||
      (inc.integration || "").toLowerCase().includes(f) ||
      (inc.reason === "silent" && SILENT_LABEL.toLowerCase().includes(f))
    );
  }

  _sparklineSVG() {
    const hours = Number(this._config.sparkline_hours) || 0;
    if (!hours) return "";
    const pts = this._history;
    if (!pts || pts.length < 2) {
      return `<div class="ss-spark-wrap"><div class="ss-spark-cap">${hours}h trend</div><div class="ss-spark-empty">gathering history…</div></div>`;
    }
    const W = 400, H = 40, pad = 2;
    const now = Date.now();
    const t0 = now - hours * 3600 * 1000;
    const span = now - t0 || 1;
    const vals = pts.map((p) => p.v);
    const vmax = Math.max(...vals);
    const vmin = Math.min(...vals);
    const range = vmax - vmin || 1;
    const xy = (p) => {
      const fx = Math.min(1, Math.max(0, (p.t - t0) / span));
      const x = pad + fx * (W - 2 * pad);
      const y = pad + (1 - (p.v - vmin) / range) * (H - 2 * pad);
      return [x, y];
    };
    const line = pts.map((p) => xy(p).map((n) => n.toFixed(1)).join(",")).join(" ");
    const [lx, ly] = xy(pts[pts.length - 1]);
    const area = `${pad},${H - pad} ${line} ${lx.toFixed(1)},${H - pad}`;
    return `
      <div class="ss-spark-wrap">
        <div class="ss-spark-cap">${hours}h trend · min ${vmin} / max ${vmax}</div>
        <svg class="ss-spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
          <polygon class="ss-spark-area" points="${area}" />
          <polyline class="ss-spark-line" points="${line}" />
          <circle class="ss-spark-dot" cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="2" />
        </svg>
      </div>`;
  }

  _render() {
    // Never rebuild the DOM out from under a press in flight — the browser
    // would drop the click. The release flushes whatever we deferred.
    if (this._pressing) {
      this._renderPending = true;
      return;
    }
    this._renderPending = false;
    // The initial render runs synchronously inside hui-card's hass setter,
    // which try/catches it — one data-dependent throw would paint the red
    // "Configuration error" card. Fail soft inside the card instead.
    try {
      this._renderInner();
    } catch (e) {
      console.error("sensor-sentinel-card: render failed", e);
      try {
        this.innerHTML = this._wrap(
          `<div class="ss-empty">Sensor Sentinel hit a render error (see browser console). It will retry on the next state update.</div>`
        );
      } catch (_) {
        /* never rethrow into hui-card */
      }
    }
  }

  _renderInner() {
    if (!this._hass || !this._config) return;
    // Past this point every path paints something, so the hass setter can stop
    // forcing a first render.
    this._everRendered = true;
    const st = this._stateObj();
    if (!st) {
      this.innerHTML = this._wrap(
        `<div class="ss-empty">Entity <code>${esc(this._config.entity)}</code> not found.</div>`
      );
      return;
    }

    const count = Number(st.state) || 0;
    const attrs = st.attributes || {};
    const byDevice = this._byDevice();
    // Devices mode leads with things to fix; the entity count stays alongside.
    const shown = byDevice && typeof attrs.issues === "number" ? attrs.issues : count;
    const usingFull = this._full && Array.isArray(this._incidents);
    const all = usingFull ? this._incidents : attrs.entities || [];
    const incidents = all.filter((inc) => this._matchesFilter(inc));

    // Prune against the unfiltered list, and only when the websocket list is in
    // hand: the attribute fallback is a sample that also omits stale rows, so
    // pruning from it would forget groups that are still on screen.
    if (usingFull) this._pruneCollapsed(all.map((inc) => this._groupKey(inc)));

    // Group.
    const groups = {};
    for (const inc of incidents) {
      const key = this._groupKey(inc);
      (groups[key] = groups[key] || []).push(inc);
    }
    // Longest-silent first: that's the battery to change first.
    groups[SILENT_KEY]?.sort((a, b) => (a.since || "").localeCompare(b.since || ""));

    const sortMode = this._config.sort || "count";
    const orderedKeys = Object.keys(groups).sort((a, b) => {
      if (a === SILENT_KEY || b === SILENT_KEY) return a === SILENT_KEY ? -1 : 1;
      if (sortMode === "count") {
        const diff = this._units(groups[b]) - this._units(groups[a]);
        if (diff) return diff;
      }
      return this._groupLabel(a).localeCompare(this._groupLabel(b));
    });

    // Stale incidents are dropped from the count sensor but must stay
    // visible (README promise) — so the empty state keys off the rendered
    // rows, never the count alone. With the full websocket list, stale rows
    // render with their badge; without it (the attribute sample excludes
    // stale) we at least say they exist instead of claiming all clear.
    const staleCount = Number(attrs.stale_count) || 0;
    let body;
    if (incidents.length > 0) {
      body = orderedKeys.map((k) => this._renderGroup(k, groups[k])).join("");
      if (!usingFull && attrs.truncated) {
        body += `<div class="ss-note">Showing a sample of ${incidents.length}; the full list couldn't be fetched. Check the integration is up to date.</div>`;
      }
    } else if (this._filter) {
      body = `<div class="ss-empty">No incidents match “${esc(this._filter)}”.</div>`;
    } else if (staleCount > 0) {
      body = `<div class="ss-empty">✅<span class="ss-cleartext">No active incidents — ${staleCount} stale ${staleCount === 1 ? "incident" : "incidents"} retired from the count.</span></div>`;
    } else {
      body = `<div class="ss-empty">✅<span class="ss-cleartext">Everything's up — nothing down right now.</span></div>`;
    }

    // Entities that left because they (or their integration) were disabled or
    // removed. They drop out of the count, so say why rather than let that
    // read as a recovery.
    const DROP_TEXT = {
      integration_disabled: "integration disabled",
      entity_disabled: "disabled",
      removed: "removed",
    };
    const dropped = Array.isArray(attrs.dropped) ? attrs.dropped : [];
    if (dropped.length && !this._filter) {
      const parts = dropped.map(
        (d) =>
          `${esc(this._integrationName(d.integration))}: ${DROP_TEXT[d.reason] || esc(d.reason)} (${Number(d.count) || 0} ${Number(d.count) === 1 ? "entity" : "entities"})`
      );
      body += `<div class="ss-note">Dropped, not recovered, in the last day: ${parts.join(" · ")}</div>`;
    }

    const filterVal = esc(this._filter || "");
    const anyExpanded = orderedKeys.some((k) => !this._isCollapsed(k));
    const toggleAllBtn = orderedKeys.length
      ? `<button class="ss-expandall" data-toggleall>
           <ha-icon icon="${anyExpanded ? "mdi:unfold-less-horizontal" : "mdi:unfold-more-horizontal"}"></ha-icon>
           <span>${anyExpanded ? "Collapse all" : "Expand all"}</span>
         </button>`
      : "";
    this.innerHTML = this._wrap(`
      <div class="ss-head">
        <div class="ss-count ${shown ? "bad" : "ok"}">${shown}</div>
        <div class="ss-headmeta">
          <div class="ss-title">Sensor Sentinel</div>
          <div class="ss-sub">${count && byDevice ? `${shown === 1 ? "thing" : "things"} to fix · ${count} ${count === 1 ? "entity" : "entities"} down` : count ? "entities down and/or unavailable" : staleCount > 0 ? `all active clear · ${staleCount} stale` : "all clear"}</div>
        </div>
        ${toggleAllBtn}
      </div>
      ${this._sparklineSVG()}
      ${count || incidents.length || this._filter ? `<input class="ss-search" type="search" placeholder="Filter by name, area, integration…" value="${filterVal}" />` : ""}
      <div class="ss-list">${body}</div>
    `) + this._renderModal();
    this._bind();
  }

  _isCollapsed(key) {
    return key in this._collapsed ? this._collapsed[key] : !!this._config.collapse_by_default;
  }

  _currentGroupKeys() {
    const st = this._stateObj();
    const all =
      this._full && Array.isArray(this._incidents)
        ? this._incidents
        : st?.attributes?.entities || [];
    const keys = new Set();
    for (const inc of all) {
      if (this._matchesFilter(inc)) keys.add(this._groupKey(inc));
    }
    return [...keys];
  }

  _toggleAll() {
    const keys = this._currentGroupKeys();
    // If anything is expanded, collapse everything; otherwise expand everything.
    const collapse = keys.some((k) => !this._isCollapsed(k));
    keys.forEach((k) => this._setCollapsed(k, collapse));
    this._render();
  }

  _renderGroup(key, rows) {
    const collapsed = this._isCollapsed(key);
    const silent = key === SILENT_KEY;
    const units = this._units(rows);
    const items = collapsed
      ? ""
      : this._byDevice()
        ? this._renderIssues(rows)
        : rows.map((inc) => this._renderRow(inc)).join("");
    const countText = units === rows.length ? `${units}` : `${units} · ${rows.length} entities`;
    return `
      <div class="ss-group${silent ? " ss-group-silent" : ""}">
        <div class="ss-group-head">
          <span class="ss-caret" data-toggle="${encodeURIComponent(key)}">${collapsed ? "▸" : "▾"}</span>
          <span class="ss-group-name" data-toggle="${encodeURIComponent(key)}">${
            silent ? '<ha-icon icon="mdi:battery-alert" class="ss-silent-icon"></ha-icon>' : ""
          }${esc(this._groupLabel(key))} <span class="ss-group-count">(${countText})</span></span>
          <span class="ss-group-actions">
            <button data-gact="snooze" data-gkey="${encodeURIComponent(key)}" title="Snooze all in group">💤</button>
            <button data-gact="exclude" data-gkey="${encodeURIComponent(key)}" title="Exclude all in group">⚠️</button>
            ${
              this._config.group_by === "integration" && this._config.show_reload && !silent
                ? `<button data-gact="reload" data-gkey="${encodeURIComponent(key)}" title="Reload this integration"><ha-icon icon="mdi:reload" class="ss-reload"></ha-icon></button>`
                : `<span class="ss-slot"></span>`
            }
          </span>
        </div>
        ${items}
      </div>`;
  }

  _renderIssues(rows) {
    const order = [];
    const by = {};
    for (const inc of rows) {
      const k = this._issueOf(inc);
      if (!by[k]) {
        by[k] = [];
        order.push(k);
      }
      by[k].push(inc);
    }
    return order
      .map((k) => (by[k].length === 1 ? this._renderRow(by[k][0]) : this._renderIssue(k, by[k])))
      .join("");
  }

  _renderIssue(issue, rows) {
    this._openIssues = this._openIssues || new Set();
    this._issueNames = this._issueNames || {};
    const open = this._openIssues.has(issue);
    const kind = issue.split(":")[0];
    const id = issue.slice(kind.length + 1);
    const first = rows[0];
    const name = first.issue_name || first.device || first.name || first.entity_id;
    this._issueNames[issue] = name;
    const oldest = rows.reduce((a, b) => ((b.since || "") < (a.since || "") ? b : a));
    const states = [...new Set(rows.map((r) => r.state))].join(" / ");
    const href =
      kind === "device"
        ? `/config/devices/device/${id}`
        : kind === "integration" && first.integration
          ? `/config/integrations/integration/${first.integration}`
          : null;
    const gkey = encodeURIComponent(ISSUE_PREFIX + issue);
    const ikey = encodeURIComponent(issue);
    const badges =
      ` <span class="ss-badge ss-ents">${rows.length} entities</span>` +
      (kind === "integration" ? ' <span class="ss-badge ss-whole">whole integration</span>' : "") +
      (rows.some((r) => r.flapping) ? ' <span class="ss-badge ss-flap">flapping</span>' : "") +
      (rows.every((r) => r.stale) ? ' <span class="ss-badge ss-stale">stale</span>' : "");
    const canPing = kind === "device" && first.integration === "zwave_js" && this._config.zwave_ping;
    const canReload = kind === "integration" && this._config.show_reload;
    const actions = `
      ${canPing ? `<button data-act="ping" data-eid="${esc(first.entity_id)}" title="Ping Z-Wave node">📡</button>` : ""}
      ${canReload ? `<button data-gact="reload" data-gkey="${gkey}" title="Reload this integration"><ha-icon icon="mdi:reload" class="ss-reload"></ha-icon></button>` : ""}
      <button data-gact="snooze" data-gkey="${gkey}" title="Snooze all ${rows.length}">💤</button>
      <button data-gact="exclude" data-gkey="${gkey}" title="Exclude all ${rows.length} from Sentinel">⚠️</button>`;
    const mainOpen = href
      ? `<a class="ss-row-main" href="${href}" data-nav="${esc(href)}" title="Open ${esc(name)}">`
      : `<div class="ss-row-main" data-itoggle="${ikey}">`;
    const mainClose = href ? "</a>" : "</div>";
    const children = open ? rows.map((inc) => this._renderRow(inc)).join("") : "";
    return `
      <div class="ss-issue">
        <div class="ss-row ss-issue-row">
          <span class="ss-caret ss-icaret" data-itoggle="${ikey}" title="${open ? "Hide" : "Show"} its entities">${open ? "▾" : "▸"}</span>
          ${mainOpen}
            <div class="ss-name">${esc(name)}${badges}</div>
            <div class="ss-meta">${esc(first.area || "—")} · ${esc(states)} · ${this._duration(oldest.since)}</div>
          ${mainClose}
          <div class="ss-actions">${actions}</div>
        </div>
        ${children ? `<div class="ss-children">${children}</div>` : ""}
      </div>`;
  }

  _renderRow(inc) {
    const eid = inc.entity_id;
    const canPing = inc.integration === "zwave_js" && this._config.zwave_ping;
    // A flat cell is the likeliest reason a battery device drops off, so
    // surface it next to the name rather than making the user go and look.
    const lowBattery =
      typeof inc.battery === "number" && inc.battery <= 20
        ? ` <span class="ss-badge ss-batt">${inc.battery}% battery</span>`
        : "";
    const silent = inc.reason === "silent";
    const badges =
      lowBattery +
      (inc.flapping ? ' <span class="ss-badge ss-flap">flapping</span>' : "") +
      (inc.stale ? ' <span class="ss-badge ss-stale">stale</span>' : "");

    const actions = `
      <button data-act="why" data-eid="${esc(eid)}" title="Why?">?</button>
      ${canPing ? `<button data-act="ping" data-eid="${esc(eid)}" title="Ping Z-Wave node">📡</button>` : ""}
      <button data-act="snooze" data-eid="${esc(eid)}" title="Snooze">💤</button>
      <button data-act="exclude" data-eid="${esc(eid)}" title="Exclude from Sentinel">⚠️</button>
      <button data-act="disable" data-eid="${esc(eid)}" title="Disable entity in Home Assistant">🚫</button>`;
    // Render the clickable area as a real <a> to the device page when the
    // entity has a device, so right-click / cmd-click / middle-click can open
    // it in a new tab. Plain left-clicks are intercepted for in-app nav.
    const deviceId = this._hass?.entities?.[eid]?.device_id;
    const href = deviceId ? `/config/devices/device/${deviceId}` : null;
    const mainOpen = href
      ? `<a class="ss-row-main" href="${href}" data-info="${esc(eid)}" title="Open device page for ${esc(eid)}">`
      : `<div class="ss-row-main" data-info="${esc(eid)}" title="Open ${esc(eid)}">`;
    const mainClose = href ? "</a>" : "</div>";
    return `
      <div class="ss-row">
        ${mainOpen}
          <div class="ss-name">${esc(inc.name || eid)}${badges}</div>
          <div class="ss-meta">${
            silent
              ? `${esc(inc.area || "—")} · not heard from in ${this._duration(inc.since)}${
                  typeof inc.battery === "number" && inc.battery > 20
                    ? ` · last reported ${inc.battery}% battery`
                    : ""
                }`
              : `${esc(inc.area || "—")} · ${esc(inc.state)} · ${this._duration(inc.since)}${
                  typeof inc.battery === "number" && inc.battery > 20
                    ? ` · ${inc.battery}% battery`
                    : ""
                }`
          }</div>
        ${mainClose}
        <div class="ss-actions">${actions}</div>
      </div>`;
  }

  _bind() {
    const search = this.querySelector(".ss-search");
    if (search) {
      search.addEventListener("input", (e) => {
        this._filter = e.target.value;
        const pos = e.target.selectionStart;
        this._render();
        // Restore focus + caret after re-render.
        const again = this.querySelector(".ss-search");
        if (again) {
          again.focus();
          try {
            again.setSelectionRange(pos, pos);
          } catch (_) {}
        }
      });
    }

    this.querySelectorAll("[data-toggle]").forEach((el) =>
      el.addEventListener("click", () => {
        const k = decodeURIComponent(el.getAttribute("data-toggle"));
        this._setCollapsed(k, !this._isCollapsed(k));
        this._render();
      })
    );

    this.querySelectorAll("[data-itoggle]").forEach((el) =>
      el.addEventListener("click", (e) => {
        e.preventDefault();
        this._openIssues = this._openIssues || new Set();
        const k = decodeURIComponent(el.getAttribute("data-itoggle"));
        if (this._openIssues.has(k)) this._openIssues.delete(k);
        else this._openIssues.add(k);
        this._render();
      })
    );

    this.querySelectorAll(".ss-row-main[data-nav]").forEach((el) =>
      el.addEventListener("click", (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        this._navigate(el.getAttribute("data-nav"));
      })
    );

    const toggleAll = this.querySelector("[data-toggleall]");
    if (toggleAll) toggleAll.addEventListener("click", () => this._toggleAll());

    this.querySelectorAll(".ss-row-main[data-info]").forEach((el) =>
      el.addEventListener("click", (e) => {
        // Let modifier / non-left clicks fall through so the browser can open
        // the link in a new tab; intercept plain left-clicks for in-app nav.
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        this._openEntity(el.getAttribute("data-info"));
      })
    );

    this.querySelectorAll("button[data-act]").forEach((btn) =>
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        const eid = btn.getAttribute("data-eid");
        const act = btn.getAttribute("data-act");
        if (act === "why") this._why(eid);
        else if (act === "snooze") this._openModal({ kind: "snooze", eid, name: this._nameFor(eid) });
        else if (act === "exclude") this._openModal({ kind: "exclude", eid, name: this._nameFor(eid) });
        else if (act === "ping") this._ping(eid);
        else if (act === "disable") this._openModal({ kind: "disable", eid, name: this._nameFor(eid) });
      })
    );

    this._bindModal();

    this.querySelectorAll("button[data-gact]").forEach((btn) =>
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        const key = decodeURIComponent(btn.getAttribute("data-gkey"));
        const count = this._idsForGroup(key).length;
        if (!count) return;
        const act = btn.getAttribute("data-gact");
        const kind =
          act === "snooze" ? "gsnooze" : act === "exclude" ? "gexclude" : "reload";
        this._openModal({
          kind,
          key,
          label: this._groupLabel(key),
          count,
          issue: key.startsWith(ISSUE_PREFIX),
        });
      })
    );
  }

  _renderModal() {
    const m = this._modal;
    if (!m) return "";
    let title = "";
    let bodyHtml = "";
    let actionsHtml = `<button class="ss-mbtn" data-mact="close">Close</button>`;
    if (m.kind === "why") {
      title = esc(m.name);
      bodyHtml = m.rows
        .map(
          ([k, v]) =>
            `<div class="ss-mrow"><span class="ss-mk">${esc(k)}</span><span class="ss-mv">${esc(v)}</span></div>`
        )
        .join("");
    } else if (m.kind === "snooze") {
      title = `Snooze ${esc(m.name)}`;
      bodyHtml =
        `<div class="ss-msub">Mute this entity so it drops off the list for a while.</div>` +
        `<div class="ss-mgrid">` +
        SNOOZE_PRESETS.map(
          ([lbl, mins]) => `<button class="ss-mbtn ss-mgridbtn" data-mact="snooze" data-min="${mins}">${lbl}</button>`
        ).join("") +
        `</div>`;
      actionsHtml = `<button class="ss-mbtn" data-mact="close">Cancel</button>`;
    } else if (m.kind === "exclude") {
      title = `Exclude ${esc(m.name)}?`;
      bodyHtml = `<div class="ss-msub">Adds a Sentinel rule so this entity is never reported as down. It stays fully active in Home Assistant — undo anytime in the integration's <b>Configure</b> dialog. (To remove it from Home Assistant entirely, use <b>Disable</b> instead.)</div>`;
      actionsHtml =
        `<button class="ss-mbtn" data-mact="close">Cancel</button>` +
        `<button class="ss-mbtn ss-mprimary" data-mact="exclude">Exclude</button>`;
    } else if (m.kind === "disable") {
      title = `Disable ${esc(m.name)}?`;
      bodyHtml = `<div class="ss-msub">This disables the entity in Home Assistant — it is removed until you re-enable it in <b>Settings → Devices &amp; Services → Entities</b> (needs a reload). This is different from <b>Exclude</b>, which only hides it from Sensor Sentinel.</div>`;
      actionsHtml =
        `<button class="ss-mbtn" data-mact="close">Cancel</button>` +
        `<button class="ss-mbtn ss-mdanger" data-mact="disable">Disable</button>`;
    } else if (m.kind === "gexclude") {
      title = m.issue ? `Exclude ${esc(m.label)}?` : `Exclude all in ${esc(m.label)}?`;
      bodyHtml = `<div class="ss-msub">Adds Sentinel exclusion rules for all <b>${m.count}</b> currently-listed ${m.count === 1 ? "entity" : "entities"} ${m.issue ? `of ${esc(m.label)} (entities added to it later aren't covered)` : "in this group"}. They stay fully active in Home Assistant — undo in the integration's <b>Configure</b> dialog.</div>`;
      actionsHtml =
        `<button class="ss-mbtn" data-mact="close">Cancel</button>` +
        `<button class="ss-mbtn ss-mprimary" data-mact="gexclude">Exclude ${m.count}</button>`;
    } else if (m.kind === "reload") {
      title = `Reload ${esc(m.label)}?`;
      bodyHtml = `<div class="ss-msub">Reloads this integration's config entry. Its entities briefly go unavailable and come back — often the quickest fix when a whole integration has gone dark. Needs an admin user.</div>`;
      actionsHtml =
        `<button class="ss-mbtn" data-mact="close">Cancel</button>` +
        `<button class="ss-mbtn ss-mprimary" data-mact="reload">Reload</button>`;
    } else if (m.kind === "gsnooze") {
      title = m.issue ? `Snooze ${esc(m.label)}` : `Snooze all in ${esc(m.label)}`;
      bodyHtml =
        `<div class="ss-msub">Mute all <b>${m.count}</b> currently-listed ${m.count === 1 ? "entity" : "entities"} ${m.issue ? `of ${esc(m.label)}` : "in this group"} for…</div>` +
        `<div class="ss-mgrid">` +
        SNOOZE_PRESETS.map(
          ([lbl, mins]) => `<button class="ss-mbtn ss-mgridbtn" data-mact="gsnooze" data-min="${mins}">${lbl}</button>`
        ).join("") +
        `</div>`;
      actionsHtml = `<button class="ss-mbtn" data-mact="close">Cancel</button>`;
    }
    return `
      <div class="ss-modal-overlay">
        <div class="ss-modal" role="dialog" aria-modal="true">
          <div class="ss-modal-title">${title}</div>
          <div class="ss-modal-body">${bodyHtml}</div>
          <div class="ss-modal-actions">${actionsHtml}</div>
        </div>
      </div>`;
  }

  _bindModal() {
    const overlay = this.querySelector(".ss-modal-overlay");
    if (!overlay) return;
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) this._closeModal(); // backdrop click closes
    });
    this.querySelectorAll(".ss-modal [data-mact]").forEach((el) =>
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        const act = el.getAttribute("data-mact");
        if (act === "close") this._closeModal();
        else if (act === "snooze")
          this._snoozeMinutes(this._modal.eid, Number(el.getAttribute("data-min")));
        else if (act === "exclude") this._doExclude(this._modal.eid);
        else if (act === "disable") this._disableEntity(this._modal.eid);
        else if (act === "gexclude") this._bulkExclude(this._modal.key);
        else if (act === "reload") this._reloadIntegration(this._modal.key);
        else if (act === "gsnooze")
          this._bulkSnooze(this._modal.key, Number(el.getAttribute("data-min")));
      })
    );
  }

  _wrap(inner) {
    return `
      <ha-card>
        <style>
          ha-card { padding: 12px 16px 16px; }
          .ss-head { display:flex; align-items:center; gap:6px; }
          .ss-count { font-size:2.2rem; font-weight:700; min-width:2ch; text-align:center;
            border-radius:12px; padding:2px 10px; }
          .ss-count.bad { color:var(--error-color,#db4437); }
          .ss-count.ok { color:var(--success-color,#43a047); }
          .ss-title { font-weight:600; }
          .ss-sub { color:var(--secondary-text-color); font-size:.85rem; }
          .ss-expandall { margin-left:auto; align-self:center; display:inline-flex;
            align-items:center; gap:4px; background:none; border:1px solid var(--divider-color);
            cursor:pointer; padding:5px 10px; border-radius:8px; font-size:.85rem;
            color:var(--secondary-text-color); white-space:nowrap; }
          .ss-expandall:hover { background:var(--secondary-background-color); }
          .ss-expandall ha-icon { --mdc-icon-size:18px; }
          .ss-spark-wrap { margin:10px 0 2px; }
          .ss-spark-cap { color:var(--secondary-text-color); font-size:.72rem; margin-bottom:2px; }
          .ss-spark { width:100%; height:40px; display:block; }
          .ss-spark-line { fill:none; stroke:var(--primary-color,#03a9f4); stroke-width:1.5;
            vector-effect:non-scaling-stroke; }
          .ss-spark-area { fill:var(--primary-color,#03a9f4); opacity:.12; stroke:none; }
          .ss-spark-dot { fill:var(--primary-color,#03a9f4); }
          .ss-spark-empty { color:var(--secondary-text-color); font-size:.75rem; font-style:italic; }
          .ss-search { width:100%; box-sizing:border-box; margin:10px 0 4px; padding:6px 10px;
            border:1px solid var(--divider-color); border-radius:8px;
            background:var(--card-background-color); color:var(--primary-text-color); font-size:.9rem; }
          .ss-group { margin-top:8px; }
          .ss-group-head { display:flex; align-items:center; gap:8px;
            font-weight:600; padding:4px 0; border-bottom:1px solid var(--divider-color); }
          .ss-caret, .ss-group-name { cursor:pointer; }
          /* Stretch the name across the dead space up to the action buttons so
             the whole header strip (name + the blank area right of it) toggles
             the group, not just the few characters of the label itself. */
          .ss-group-name { flex:1; min-width:0; }
          .ss-caret { width:1ch; color:var(--secondary-text-color); }
          .ss-group-count { color:var(--secondary-text-color); font-weight:400; }
          .ss-group-actions { display:flex; align-items:center; gap:8px; margin-left:auto; }
          .ss-group-actions button, .ss-actions button { display:inline-flex; align-items:center;
            justify-content:center; width:28px; height:28px; padding:0; background:none;
            border:none; cursor:pointer; font-size:1rem; border-radius:6px; }
          .ss-group-actions button:hover, .ss-actions button:hover { background:var(--secondary-background-color); }
          .ss-slot { width:28px; flex:0 0 28px; }
          .ss-reload { --mdc-icon-size:20px; color:var(--primary-color,#03a9f4); }
          .ss-row { display:flex; align-items:center; gap:8px; padding:6px 0 6px 18px; }
          .ss-row-main { flex:1; min-width:0; cursor:pointer; text-decoration:none; color:inherit; }
          .ss-name { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
          .ss-meta { color:var(--secondary-text-color); font-size:.78rem; }
          .ss-badge { font-size:.7rem; border:1px solid; border-radius:6px; padding:0 4px; }
          .ss-flap { color:var(--warning-color,#ffa600); }
          .ss-stale { color:var(--secondary-text-color); }
          .ss-batt { color:var(--error-color,#db4437); }
          .ss-ents { color:var(--secondary-text-color); }
          .ss-whole { color:var(--error-color,#db4437); }
          .ss-issue-row { padding-left:4px; }
          .ss-icaret { flex:0 0 14px; cursor:pointer; text-align:center; }
          .ss-children .ss-row { padding-left:36px; }
          /* Flex, not vertical-align: centres the icon on the text line at any font size. */
          .ss-group-silent .ss-group-name { color:var(--warning-color,#ff9800);
            display:flex; align-items:center; gap:6px; }
          .ss-silent-icon { --mdc-icon-size:20px; display:flex; flex:none; }
          .ss-actions { display:flex; align-items:center; gap:8px; flex-shrink:0; }
          .ss-mdi { --mdc-icon-size:18px; width:18px; height:18px; vertical-align:middle;
            color:var(--secondary-text-color); }
          .ss-empty { padding:14px 2px 14px 20px; color:var(--secondary-text-color); }
          .ss-cleartext { margin-left:24px; }
          .ss-note { color:var(--secondary-text-color); font-size:.75rem; margin-top:8px; font-style:italic; }
          .ss-modal-overlay { position:fixed; inset:0; z-index:10; background:rgba(0,0,0,.55);
            display:flex; align-items:center; justify-content:center; padding:16px; }
          .ss-modal { background:var(--ha-card-background,var(--card-background-color,#fff));
            color:var(--primary-text-color); border-radius:16px; padding:20px 22px; width:100%;
            max-width:440px; box-sizing:border-box; box-shadow:0 10px 48px rgba(0,0,0,.45); }
          .ss-modal-title { font-size:1.25rem; font-weight:700; margin-bottom:12px; word-break:break-word; }
          .ss-modal-body { font-size:1rem; line-height:1.55; }
          .ss-mrow { display:flex; gap:12px; padding:7px 0; border-bottom:1px solid var(--divider-color); }
          .ss-mrow:last-child { border-bottom:none; }
          .ss-mk { color:var(--secondary-text-color); min-width:96px; flex-shrink:0; }
          .ss-mv { font-weight:500; word-break:break-word; }
          .ss-msub { color:var(--secondary-text-color); margin-bottom:14px; }
          .ss-mgrid { display:grid; grid-template-columns:repeat(2,1fr); gap:10px; }
          .ss-modal-actions { display:flex; justify-content:flex-end; gap:10px; margin-top:20px; }
          .ss-mbtn { font-size:1rem; padding:10px 18px; border-radius:10px; cursor:pointer;
            border:1px solid var(--divider-color); background:var(--secondary-background-color);
            color:var(--primary-text-color); }
          .ss-mbtn:hover { background:var(--divider-color); }
          .ss-mgridbtn { padding:14px; font-size:1.05rem; font-weight:600; }
          .ss-mdanger { border-color:var(--error-color,#db4437); color:var(--error-color,#db4437);
            background:transparent; }
          .ss-mprimary { border-color:var(--primary-color,#03a9f4); color:var(--primary-color,#03a9f4);
            background:transparent; }
        </style>
        ${inner}
      </ha-card>`;
  }
}

/**
 * Visual editor for the card — an ha-form driven by EDITOR_SCHEMA.
 */
class SensorSentinelCardEditor extends HTMLElement {
  setConfig(config) {
    this._config = { ...CONFIG_DEFAULTS, ...(config || {}) };
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    this._render();
  }

  connectedCallback() {
    // Same pre-upgrade property re-routing as the card (see there for why).
    if (Object.prototype.hasOwnProperty.call(this, "hass")) {
      const v = this.hass;
      delete this.hass;
      this.hass = v;
    }
  }

  _render() {
    if (!this._hass || !this._config) return;
    if (!this._form) {
      this._form = document.createElement("ha-form");
      this._form.computeLabel = (schema) => EDITOR_LABELS[schema.name] || schema.name;
      this._form.addEventListener("value-changed", (ev) => {
        ev.stopPropagation();
        const config = { ...this._config, ...ev.detail.value };
        this.dispatchEvent(
          new CustomEvent("config-changed", { detail: { config }, bubbles: true, composed: true })
        );
      });
      this.appendChild(this._form);
    }
    this._form.hass = this._hass;
    this._form.schema = EDITOR_SCHEMA;
    this._form.data = this._config;
  }
}

// Registration. Home Assistant frontends that load the
// scoped-custom-element-registry polyfill (tabbed-card, layout-card, …) patch
// customElements globally, and around that install a define() can THROW while
// get() still returns undefined — i.e. the element is genuinely NOT defined
// and never will be unless the define is retried. (Captured live 2026-07-25:
// Lovelace kept rebuilding the card into "Custom element doesn't exist:
// sensor-sentinel-card" for 20+ seconds while this module was demonstrably
// running — the initial define() had thrown and been swallowed as if benign.)
// So: treat a define() throw as retryable with backoff until get() confirms
// registration, and never assume a throw means "someone else defined it".
const _SS_ELEMENTS = [
  ["sensor-sentinel-card-editor", SensorSentinelCardEditor],
  ["sensor-sentinel-card", SensorSentinelCard],
];

const _ssEnsureDefined = (noisy) => {
  let ok = true;
  for (const [name, cls] of _SS_ELEMENTS) {
    if (customElements.get(name)) continue;
    try {
      customElements.define(name, cls);
    } catch (e) {
      ok = false;
      if (noisy) console.warn(`sensor-sentinel: define(${name}) failed — will retry`, e);
    }
  }
  return ok;
};

let _ssDefineTries = 0;
const _ssDefineLoop = () => {
  if (_ssEnsureDefined(_ssDefineTries > 0)) return;
  if (++_ssDefineTries > 8) {
    console.error("sensor-sentinel: giving up defining elements after repeated define() failures");
    return;
  }
  setTimeout(_ssDefineLoop, 250 * _ssDefineTries);
};
_ssDefineLoop();

window.customCards = window.customCards || [];
if (!window.customCards.some((c) => c.type === "sensor-sentinel-card")) {
  window.customCards.push({
    type: "sensor-sentinel-card",
    name: "Sensor Sentinel Card",
    description: "Live unavailable-entity incidents with search, grouping, and one-click actions.",
    preview: true,
    documentationURL: "https://github.com/petergCA/sensor-sentinel",
  });
  console.info(`%c SENSOR-SENTINEL-CARD %c v${CARD_VERSION} `, "background:#0288d1;color:#fff", "");

  // Self-heal stuck "Configuration error" cards. When Lovelace builds a view
  // in a race window (module still loading, a transient throw, polyfill
  // timing), hui-card swaps in a hui-error-card — and for several of those
  // paths nothing ever rebuilds it, so the red card sticks until a manual
  // refresh. Once this module IS loaded the card is known-good, so: sweep the
  // (shadow-piercing) DOM a few times after load and whenever the tab becomes
  // visible, and for any error card that belongs to us, record its message to
  // localStorage (finally capturing the root cause for diagnosis) and fire
  // HA's ll-rebuild so the wrapper rebuilds the real card in place.
  const rebuiltNodes = new WeakSet();
  let rebuildBudget = 10; // hard cap: never thrash if a card genuinely can't build

  const findStuckErrorCards = () => {
    const found = [];
    const walk = (root) => {
      for (const el of root.querySelectorAll("*")) {
        if (el.localName === "hui-error-card") {
          const cfg = el._config || {};
          // hui-card renders in light DOM, so the error card's parent IS the
          // hui-card wrapper holding the original card config — the reliable
          // ownership signal (the error config itself may be just
          // {type:"error"} with no message at all on some paths).
          const wrapperType =
            el.parentElement?.localName === "hui-card" ? el.parentElement.config?.type : null;
          const blob = `${wrapperType || ""} ${JSON.stringify(cfg.origConfig || cfg) || ""} ${cfg.error || ""}`;
          if (blob.includes("sensor-sentinel-card")) found.push(el);
        }
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    try {
      walk(document);
    } catch (_) {
      /* never break the page over diagnostics */
    }
    return found;
  };

  const healStuckErrorCards = () => {
    const stuck = findStuckErrorCards();
    if (!stuck.length) return;
    // A rebuild re-runs customElements.get() — pointless while the tag is
    // undefined (the polyfill-thrown-define case), so repair that first.
    const definedBefore = !!customElements.get("sensor-sentinel-card");
    if (!definedBefore) _ssEnsureDefined(true);
    for (const el of stuck) {
      if (rebuiltNodes.has(el) || rebuildBudget <= 0) continue;
      rebuiltNodes.add(el);
      rebuildBudget--;
      const cfg = el._config || {};
      const message = String(
        cfg.error || cfg.message || (el.shadowRoot?.textContent || el.textContent || "").trim()
      ).slice(0, 300);
      try {
        const key = "sensor-sentinel-error-log";
        const log = JSON.parse(window.localStorage.getItem(key) || "[]");
        log.push({ when: new Date().toISOString(), message, defined: definedBefore });
        window.localStorage.setItem(key, JSON.stringify(log.slice(-20)));
      } catch (_) {
        /* private mode / quota — logging is best-effort */
      }
      console.warn("sensor-sentinel: rebuilding stuck error card —", message, "| tag was defined:", definedBefore);
      el.dispatchEvent(new Event("ll-rebuild", { bubbles: true, composed: true }));
    }
  };

  // Lovelace may not have painted yet when this module evaluates; sweep on a
  // tapering schedule, and again when a background tab (which defers view
  // rendering) becomes visible.
  for (const delay of [300, 1000, 3000, 8000, 20000, 45000]) setTimeout(healStuckErrorCards, delay);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) setTimeout(healStuckErrorCards, 1000);
  });
}
