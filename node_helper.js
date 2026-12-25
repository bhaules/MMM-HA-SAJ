/* MMM-HA-SAJ node helper
 *
 * - Live power + today's counters: Home Assistant REST API (local, every updateInterval).
 * - Solar forecast: Solcast entities in Home Assistant (curve for today, total for tomorrow).
 * - Actual PV curve for today: Home Assistant history of the PV power sensor.
 * - Daily comparison: yesterday's actual vs the morning forecast, and (optional) vs the SAJ cloud.
 */
const NodeHelper = require("node_helper");
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");

const CACHE_FILE = path.join(__dirname, ".saj-cloud-cache.json");
const BUCKET_MS = 30 * 60 * 1000; // same as Solcast's detailedForecast periods

module.exports = NodeHelper.create({
	start () {
		this.config = null;
		this.started = false;
		this.state = { live: null, forecast: null, yesterday: null, errors: {} };
		this.yesterdayKey = null;
			},

	socketNotificationReceived (notification, payload) {
		if (notification !== "HA_SAJ_CONFIG") return;
		// Each browser (re)load sends the config again: only start the timers once.
		if (this.started) {
			this.push();
			return;
		}
		this.started = true;
		this.config = payload;
		this.loop("live", () => this.updateLive(), payload.updateInterval);
		this.loop("forecast", () => this.updateForecast(), payload.forecastInterval);
	},

	loop (name, fn, interval) {
		const run = async () => {
			try {
				await fn();
				delete this.state.errors[name];
			} catch (e) {
				console.error(`[MMM-HA-SAJ] ${name}: ${e.message}`);
				this.state.errors[name] = e.message;
			}
			this.push();
		};
		run();
		setInterval(run, interval);
	},

	push () {
		this.sendSocketNotification("HA_SAJ_DATA", this.state);
	},

	/* ---------- Home Assistant ---------- */

	haGet (apiPath) {
		const url = new URL(this.config.haUrl.replace(/\/$/, "") + apiPath);
		const lib = url.protocol === "https:" ? https : http;
		return new Promise((resolve, reject) => {
			const req = lib.get(url, { headers: { Authorization: `Bearer ${this.config.haToken}` } }, (res) => {
				let data = "";
				res.on("data", (c) => { data += c; });
				res.on("end", () => {
					if (res.statusCode !== 200) return reject(new Error(`HA HTTP ${res.statusCode} for ${url.pathname}`));
					try {
						resolve(JSON.parse(data));
					} catch (e) {
						reject(new Error(`HA bad JSON: ${e.message}`));
					}
				});
			});
			req.on("error", reject);
			req.setTimeout(20000, () => req.destroy(new Error("HA request timeout")));
		});
	},

	async haStates (ids) {
		const out = {};
		await Promise.all(ids.filter(Boolean).map(async (id) => {
			out[id] = await this.haGet(`/api/states/${id}`);
		}));
		return out;
	},

	/* History of the given entities as {id: [{t, v}]} (v = number or null when unavailable). */
	async haHistory (ids, start, end) {
		const q = `/api/history/period/${start.toISOString()}?filter_entity_id=${ids.join(",")}`
			+ `&end_time=${encodeURIComponent(end.toISOString())}&minimal_response&no_attributes`;
		const series = await this.haGet(q);
		const out = {};
		for (const s of series) {
			if (!s.length) continue;
			out[s[0].entity_id] = s.map((p) => ({ t: Date.parse(p.last_changed), v: num(p.state) }));
		}
		return out;
	},

	/* When a "likely" event's power flow stopped (ms), or null while it runs. From HA history, so it survives
	   a restart. Below 300 W counts as stopped (the detector's own limit), after 2 min so a dip doesn't show. */
	async vppFlowEnd (st, since, now = Date.now()) {
		const e = this.config.entities;
		const LIMIT = 300;
		const ids = [e.vppFlowOut, e.vppFlowIn].filter((id) => id && st[id]);
		const values = ids.map((id) => num(st[id].state));
		if (!ids.length || values.some((x) => x === null || x >= LIMIT)) return null;
		try {
			const hist = await this.haHistory(ids, new Date(since), new Date(now));
			let end = null;
			for (const id of ids) {
				const pts = hist[id] || [];
				let i = pts.length - 1;
				while (i >= 0 && !(pts[i].v >= LIMIT)) i--;
				if (i >= 0 && i < pts.length - 1) end = Math.max(end || 0, pts[i + 1].t);
			}
			return end && now - end >= 2 * 60 * 1000 ? end : null;
		} catch (err) {
			return null;
		}
	},

	async updateLive () {
		const e = this.config.entities;
		const keys = ["pvPower", "loadPower", "batteryPower", "batterySoc", "gridPower",
			"pvToday", "loadToday", "importToday", "exportToday", "batChargeToday", "batDischargeToday",
			"chargeLimit", "hotDayMax", "forecastTomorrow"];
		const flags = ["hotDay", "calibration", "calibrationPending"];
		const st = await this.haStates(keys.concat(flags, ["vppDispatch", "vppDetector", "vppFlowOut", "vppFlowIn"]).map((k) => e[k]));
		const v = {};
		for (const k of keys) v[k] = e[k] && st[e[k]] ? num(st[e[k]].state) : null;
		const on = (k) => !!(e[k] && st[e[k]] && st[e[k]].state === "on");
		// Why the target is 100 % (same order as the battery automation's reasons)
		const reasons = [];
		if (on("hotDay")) reasons.push(v.hotDayMax !== null ? `hot day ${Math.round(v.hotDayMax)}\u00b0` : "hot day");
		if (on("calibration") || on("calibrationPending")) reasons.push("weekly calibration");
		const cloudyKwh = this.config.cloudyTomorrowKwh || 20; // the automation's cloudy_tomorrow_kwh
		if (v.forecastTomorrow !== null && v.forecastTomorrow < cloudyKwh) reasons.push(`cloudy tomorrow (${Math.round(v.forecastTomorrow)} kWh)`);
		v.chargeReason = reasons.join(", ");
		// Synergy VPP event from the SAJ cloud (pyscript saj_cloud.py): active / upcoming, with times
		const vpp = e.vppDispatch && st[e.vppDispatch];
		v.vpp = vpp && (vpp.state === "active" || vpp.state === "upcoming")
			? { state: vpp.state, start: Date.parse(vpp.attributes.start), end: Date.parse(vpp.attributes.end), exportW: vpp.attributes.export_w }
			: null;
		// Not confirmed by SAJ, but HA's detector sees the battery feeding the grid: "likely" (it switches on
		// after 5 min of flow). Left out when SAJ's own event has just ended (detector stays on ~15 min longer).
		const det = e.vppDetector && st[e.vppDetector];
		if (det && det.state === "on" && !(vpp && vpp.state === "active")) {
			const since = Date.parse(det.last_changed);
			const justEnded = vpp && vpp.state === "none" && Date.parse(vpp.last_changed) > since;
			if (!justEnded) v.vpp = { state: "likely", start: since - 5 * 60 * 1000, end: await this.vppFlowEnd(st, since) };
		}
		if (this.config.invertBatteryPower && v.batteryPower !== null) v.batteryPower = -v.batteryPower;
		if (this.config.invertGridPower && v.gridPower !== null) v.gridPower = -v.gridPower;
		const pvState = st[e.pvPower];
		v.updated = pvState ? Date.parse(pvState.last_updated) : Date.now();
		this.state.live = v;
	},

	async updateForecast () {
		const e = this.config.entities;
		const now = new Date();
		const midnight = startOfDay(now);
		const st = await this.haStates([e.forecastToday, e.forecastTomorrow]);
		const today = st[e.forecastToday];
		const periods = ((today && today.attributes.detailedForecast) || []).map((p) => ({
			t: Date.parse(p.period_start),
			est: p.pv_estimate,
			p10: p.pv_estimate10,
			p90: p.pv_estimate90
		}));

		const hist = await this.haHistory([e.pvPower], midnight, now);
		const actual = bucketAverage(hist[e.pvPower] || [], midnight.getTime(), now.getTime(), BUCKET_MS)
			.map((b) => ({ t: b.t, kw: b.avg === null ? null : b.avg / 1000, partial: b.partial }));

		this.state.forecast = {
			today: today ? num(today.state) : null,
			tomorrow: st[e.forecastTomorrow] ? num(st[e.forecastTomorrow].state) : null,
			periods,
			actual,
			now: now.getTime()
		};

		const key = dayKey(now);
		if (this.yesterdayKey !== key) {
			await this.updateYesterday(midnight);
			this.yesterdayKey = key;
		}
	},

	async updateYesterday (todayMidnight) {
		const e = this.config.entities;
		const yStart = new Date(todayMidnight);
		yStart.setDate(yStart.getDate() - 1);
		// The daily counter resets just after midnight (00:01 seen), so start a bit later.
		const from = new Date(yStart.getTime() + 10 * 60 * 1000);
		const hist = await this.haHistory([e.pvToday], from, todayMidnight);
		const vals = (hist[e.pvToday] || []).map((p) => p.v).filter((v) => v !== null);
		const actual = vals.length ? Math.max(...vals) : null;

		// "Forecast" = what Solcast said that morning (later in the day it converges to the actual).
		const at = new Date(yStart);
		at.setHours(this.config.forecastMorningHour, 0, 0, 0);
		const fh = await this.haHistory([e.forecastToday], at, new Date(at.getTime() + 1000));
		const fv = (fh[e.forecastToday] || []).map((p) => p.v).filter((v) => v !== null);
		const forecast = fv.length ? fv[0] : null;

		// SAJ's own figure for yesterday: HA's sensor from the pyscript saj_cloud.py (SAJ cloud, hourly 06-22,
		// last read 21:58). Use yesterday's last value: history only shows changes, and the figure stops
		// changing once the sun is down (e.g. last change 19:02), so its time says nothing about the last read.
		// Before 2026-12-18 the module polled SAJ itself and kept a cache file: still read as a fallback.
		let saj = null;
		if (e.sajCloudToday) {
			const sh = await this.haHistory([e.sajCloudToday], from, todayMidnight);
			const pts = (sh[e.sajCloudToday] || []).filter((p) => p.v !== null);
			if (pts.length) saj = pts[pts.length - 1].v;
		}
		if (saj === null) {
			const sajY = readCache()[dayKey(yStart)];
			if (sajY && sajY.hour >= this.config.sajFinalHour) saj = sajY.pv;
		}

		this.state.yesterday = { day: dayKey(yStart), actual, forecast, saj };
	},
});

/* ---------- helpers ---------- */

function num (s) {
	const n = parseFloat(s);
	return Number.isFinite(n) ? n : null;
}

function startOfDay (d) {
	const m = new Date(d);
	m.setHours(0, 0, 0, 0);
	return m;
}

function dayKey (d) {
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/* Time-weighted average of a step series per bucket. Unavailable spans are left out. */
function bucketAverage (points, start, end, size) {
	const buckets = [];
	for (let t = start; t < end; t += size) buckets.push({ t, sum: 0, w: 0, partial: t + size > end });
	const pts = points.filter((p) => !Number.isNaN(p.t)).sort((a, b) => a.t - b.t);
	for (let i = 0; i < pts.length; i++) {
		const v = pts[i].v;
		if (v === null) continue;
		const a = Math.max(pts[i].t, start);
		const b = Math.min(i + 1 < pts.length ? pts[i + 1].t : end, end);
		for (let t = a; t < b;) {
			const idx = Math.floor((t - start) / size);
			const bEnd = Math.min(start + (idx + 1) * size, b);
			buckets[idx].sum += v * (bEnd - t);
			buckets[idx].w += bEnd - t;
			t = bEnd;
		}
	}
	return buckets.map((x) => ({ t: x.t, avg: x.w ? x.sum / x.w : null, partial: x.partial }));
}

function readCache () {
	try {
		return JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
	} catch (e) {
		return {};
	}
}


module.exports._test = { bucketAverage, dayKey };
