// DS OFDM subcarrier modulation per profile (OFDM Stats page).
// Reads docsIf31CmtsDsOfdmSubcarrierStatusTable through the PyPNM API (via the GUI backend); no CMTS or agent access from the browser.
(() => {
    'use strict';
    if (window.OfdmSubcarrier) return;
    const PURPLE = '#4b126b', MAGENTA = '#8e1f78', ORANGE = '#f36f21', GOLD = '#ffd36b';
    const PROFILE_COLOURS = ['#4b126b', '#8e1f78', '#f36f21', '#1b998b', '#2e86ab', '#c44536', '#7a9e3b', '#6d597a'];
    const REFRESH_CHOICES = [[0, 'Off'], [5, '5 s'], [10, '10 s'], [30, '30 s'], [60, '60 s']];
    const API = () => `${window.BASE_PATH || ''}/api/admin/ofdm-subcarrier/modem`;
    const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    const num = (v, d = 1) => (v === null || v === undefined || Number.isNaN(Number(v)) ? '–' : Number(v).toFixed(d));
    const clock = date => date.toLocaleTimeString([], { hour12: false });
    const state = {
        mac: '', data: null, channel: 0, xMode: 'freq', refreshSec: 30, timer: null, abort: null, loading: false,
        lastOk: null, error: '', chart: null, signature: '', render: null, rendering: false, active: false,
        current: {}, heat: null, hidden: {},
    };
    const $ = id => document.getElementById(id);
    const root = () => $('ofdm-sc-root');
    const host = () => $('ofdm-sc-host');
    const channelData = () => (state.data && state.data.channels ? state.data.channels[state.channel] : null);
    // bits per symbol colour ramp: 0 = grey, then purple -> magenta -> orange -> gold with rising density
    function bitColour(bits) {
        if (bits === null || bits === undefined || bits < 0) return null;
        if (bits === 0) return '#d9d9de';
        const stops = [[2, [75, 18, 107]], [6, [142, 31, 120]], [10, [243, 111, 33]], [14, [255, 211, 107]]];
        if (bits <= stops[0][0]) return `rgb(${stops[0][1].join(',')})`;
        for (let i = 1; i < stops.length; i++) {
            if (bits <= stops[i][0]) {
                const [b0, c0] = stops[i - 1], [b1, c1] = stops[i], t = (bits - b0) / (b1 - b0);
                return `rgb(${c0.map((c, k) => Math.round(c + (c1[k] - c) * t)).join(',')})`;
            }
        }
        return `rgb(${stops[3][1].join(',')})`;
    }
    // per-subcarrier bits for one profile: Int8 array indexed from first_active; -1 = not listed
    function profileBits(profile, first, last) {
        const out = new Int8Array(Math.max(0, last - first + 1)).fill(-1);
        for (const r of profile.ranges || []) {
            for (let sc = Math.max(r.start, first); sc <= Math.min(r.end, last); sc++) {
                const odd = r.skip && ((sc - r.start) + (r.phase || 0)) % 2 === 1;
                const bits = odd ? r.skip_bits : r.main_bits;
                out[sc - first] = bits === null || bits === undefined ? -1 : bits;
            }
        }
        return out;
    }
    function scFreqMhz(ch, sc) { const g = ch.geometry; return (g.zero_hz + sc * g.spacing_khz * 1000) / 1e6; }
    function isCurrent(ch, profile) { return Number(state.current[ch.geometry.channel_id]) === Number(profile.profile_id); }
    function isModemProfile(ch, profile) { return (ch.modem_profiles || []).includes(profile.profile_id); }
    // ── skeleton ─────────────────────────────────────────────────────────────
    function buildSkeleton() {
        const el = root();
        if (!el || el.dataset.built === '1') return;
        el.dataset.built = '1';
        el.innerHTML = `
        <div class="d-flex flex-wrap align-items-center gap-2 mb-3">
            <button class="btn btn-sm btn-primary" id="osc-refresh"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button>
            <div class="input-group input-group-sm" style="width:auto"><span class="input-group-text">Auto-refresh</span>
                <select class="form-select" id="osc-interval">${REFRESH_CHOICES.map(([s, l]) =>
                    `<option value="${s}" ${s === state.refreshSec ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
            <div class="btn-group btn-group-sm" id="osc-xmode" role="group" title="Horizontal axis">
                <button class="btn btn-outline-secondary" data-x="freq">Frequency</button>
                <button class="btn btn-outline-secondary" data-x="sc">Subcarrier</button></div>
            <button class="btn btn-sm btn-outline-secondary" id="osc-render"><i class="bi bi-image me-1"></i>High-detail render</button>
            <button class="btn btn-sm btn-outline-secondary" id="osc-csv"><i class="bi bi-filetype-csv me-1"></i>CSV</button>
            <span class="ms-auto small text-muted" id="osc-status"></span>
        </div>
        <div id="osc-alert"></div>
        <div id="osc-channels" class="d-flex flex-wrap gap-2 mb-3"></div>
        <div id="osc-body"></div>`;
        $('osc-refresh').addEventListener('click', () => load(true));
        $('osc-interval').addEventListener('change', event => { state.refreshSec = Number(event.target.value) || 0; schedule(); });
        $('osc-xmode').addEventListener('click', event => {
            const x = event.target.closest('button')?.dataset.x;
            if (x) { state.xMode = x; state.signature = ''; renderAll(); }
        });
        $('osc-render').addEventListener('click', renderDetailed);
        $('osc-csv').addEventListener('click', downloadCsv);
    }
    // ── loading ──────────────────────────────────────────────────────────────
    async function load(manual = false, withRender = false) {
        if (!state.mac || state.loading && !manual) return;
        state.abort?.abort();
        const controller = new AbortController();
        state.abort = controller;
        state.loading = true;
        setStatus();
        try {
            const response = await fetch(API(), {
                method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ mac_address: state.mac, render: withRender, current_profiles: state.current }),
            });
            const data = await response.json().catch(() => ({}));
            if (controller.signal.aborted) return;
            if (!response.ok || data.success === false) throw new Error(data.error || data.message || `HTTP ${response.status}`);
            state.data = data;
            state.error = '';
            state.lastOk = new Date();
            if (state.channel >= data.channels.length) state.channel = 0;
            if (!channelData()?.has_data) {
                const first = data.channels.findIndex(ch => ch.has_data);
                if (first >= 0) state.channel = first;
            }
            if (withRender) captureRender();
            renderAll();
        } catch (error) {
            if (error.name === 'AbortError') return;
            state.error = error.message || 'Request failed';
            renderAll();
        } finally {
            if (state.abort === controller) { state.abort = null; state.loading = false; }
            setStatus();
            schedule();
        }
    }
    function schedule() {
        clearTimeout(state.timer);
        state.timer = null;
        if (!state.active || !state.refreshSec || document.hidden) return;
        state.timer = setTimeout(() => load(false), state.refreshSec * 1000);
    }
    function setStatus() {
        const el = $('osc-status');
        if (!el) return;
        const age = state.lastOk ? Math.max(0, Math.round((Date.now() - state.lastOk) / 1000)) : null;
        let badge = '';
        if (state.loading) badge = '<span class="badge bg-info text-dark"><span class="spinner-border spinner-border-sm me-1"></span>reading CMTS…</span>';
        else if (state.error) badge = '<span class="badge bg-danger">error</span>';
        else if (state.data && state.refreshSec) badge = '<span class="badge bg-success">live</span>';
        else if (state.data) badge = '<span class="badge bg-secondary">snapshot</span>';
        el.innerHTML = `${badge}${state.lastOk ? ` · updated ${clock(state.lastOk)} (${age}s ago)` : ''}`;
        $('osc-xmode')?.querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.x === state.xMode));
    }
    // ── rendering ────────────────────────────────────────────────────────────
    function renderAll() {
        if (!root()) return;
        buildSkeleton();
        $('osc-alert').innerHTML = state.error
            ? `<div class="alert alert-danger py-2 small"><i class="bi bi-exclamation-triangle me-1"></i>${esc(state.error)}${state.data ? ' — showing the last successful read.' : ''}</div>` : '';
        const data = state.data;
        const body = $('osc-body');
        if (!data) {
            destroyChart();
            if (body.dataset.mode !== 'prompt') {
                body.dataset.mode = 'prompt';
                body.innerHTML = '<div class="text-muted small"><i class="bi bi-info-circle me-1"></i>Reading the subcarrier modulation of every profile from the CMTS…</div>';
            }
            $('osc-channels').innerHTML = '';
            return;
        }
        renderChannelPills();
        const ch = channelData();
        if (!ch || !ch.has_data) { destroyChart(); renderEmpty(data); setStatus(); return; }
        const hasFreq = !!(ch.geometry && ch.geometry.zero_hz !== undefined && ch.geometry.spacing_khz);
        if (!hasFreq && state.xMode === 'freq') state.xMode = 'sc';
        $('osc-xmode').style.display = hasFreq ? '' : 'none';
        if (body.dataset.mode !== 'data') {
            body.dataset.mode = 'data';
            body.innerHTML = `
            <div class="row g-2 mb-3" id="osc-kpis"></div>
            <div id="osc-notes"></div>
            <div class="card mb-3"><div class="card-header bg-white py-2"><strong>Bits per symbol across the channel</strong>
                <span class="small text-muted ms-2">thick lines: profiles this modem can use · ★ current profile · gaps are subcarriers the CMTS does not list · drag to zoom, legend toggles</span></div>
                <div class="card-body" style="height:340px"><canvas id="osc-chart"></canvas></div></div>
            <div class="card mb-3"><div class="card-header bg-white py-2"><strong>Profile × subcarrier map</strong>
                <span class="small text-muted ms-2">colour = bits per symbol, hatched = not listed</span></div>
                <div class="card-body position-relative"><canvas id="osc-heat" style="width:100%"></canvas>
                    <div id="osc-heat-tip" class="position-absolute bg-dark text-white rounded small px-2 py-1" style="display:none;pointer-events:none;z-index:5;white-space:pre"></div>
                    <div id="osc-heat-legend" class="small text-muted mt-2"></div></div></div>
            <div class="card mb-3"><div class="card-header bg-white py-2"><strong>Modulation mix per profile</strong>
                <span class="small text-muted ms-2">share of active subcarriers</span></div>
                <div class="card-body" id="osc-mix"></div></div>
            <div class="card mb-3"><div class="card-header bg-white py-2"><strong>Profile summary</strong></div>
                <div class="table-responsive"><table class="table table-sm table-striped mb-0" id="osc-table"></table></div></div>
            <div id="osc-render-card"></div>`;
            bindHeatHover();
        }
        renderKpis(ch);
        renderNotes(ch);
        renderChart(ch);
        drawHeat();
        renderMix(ch);
        renderTable(ch);
        renderRenderCard();
        setStatus();
    }
    function renderChannelPills() {
        const box = $('osc-channels');
        box.innerHTML = (state.data.channels || []).map((ch, i) => {
            const g = ch.geometry || {};
            const range = g.lower_hz ? ` · ${num(g.lower_hz / 1e6, 0)}–${num(g.upper_hz / 1e6, 0)} MHz` : '';
            const label = `ifIndex ${esc(ch.ifindex)}${g.channel_id !== undefined ? ' · ch ' + esc(g.channel_id) : ''}${range}`;
            if (!ch.has_data) return `<span class="badge rounded-pill text-bg-light border text-muted" title="${esc(ch.error || 'No subcarrier rows for this interface')}">${label} · no data</span>`;
            return `<button class="btn btn-sm ${i === state.channel ? 'btn-primary' : 'btn-outline-primary'} rounded-pill" data-ch="${i}">${label} · ${ch.profiles.length} profiles</button>`;
        }).join('') + `<span class="small text-muted align-self-center ms-1">${esc(state.data.cmts || '')} · ${esc(state.data.mac_address || '')}</span>`;
        box.querySelectorAll('button[data-ch]').forEach(b => b.addEventListener('click', () => {
            state.channel = Number(b.dataset.ch); state.signature = ''; renderAll();
        }));
    }
    function renderEmpty(data) {
        destroyChart();
        const body = $('osc-body');
        body.dataset.mode = 'empty';
        const err = (data.channels || []).map(c => c.error).find(Boolean) || data.error;
        body.innerHTML = `<div class="alert alert-secondary mb-0"><div class="fw-semibold mb-1"><i class="bi bi-info-circle me-1"></i>No subcarrier data for this modem</div>
            <div class="small">${err ? `The CMTS could not be read (${esc(err)}).` : 'The CMTS returned no DS OFDM subcarrier rows for the downstream OFDM channels of this modem.'}</div></div>`;
    }
    function renderKpis(ch) {
        const g = ch.geometry, profiles = ch.profiles || [];
        const cur = profiles.find(p => isCurrent(ch, p));
        const best = profiles.reduce((a, p) => (!a || (p.stats.avg_bits || 0) > (a.stats.avg_bits || 0) ? p : a), null);
        const fastest = profiles.reduce((a, p) => (!a || (p.full_channel_speed_bps || 0) > (a.full_channel_speed_bps || 0) ? p : a), null);
        const card = (label, value, sub = '', tone = '') => `
            <div class="col-6 col-md-4 col-xl-2"><div class="border rounded p-2 h-100 bg-light">
                <div class="small text-muted">${label}</div><div class="fs-5 fw-semibold ${tone}">${value}</div>
                <div class="small text-muted">${sub}</div></div></div>`;
        $('osc-kpis').innerHTML =
            card('Active subcarriers', esc(g.num_active ?? '–'), `${esc(g.first_active)}–${esc(g.last_active)} · ${num(g.spacing_khz, 0)} kHz`) +
            card('Channel', `${num(g.lower_hz / 1e6, 1)}–${num(g.upper_hz / 1e6, 1)}`, `MHz · ch ${esc(g.channel_id)}`) +
            card('Profiles', profiles.length, `modem: ${esc((ch.modem_profiles || []).join(', ') || 'n/a')}`) +
            card('Current profile', cur ? `${esc(cur.profile_id)}` : '–', cur ? `${num(cur.stats.avg_bits, 2)} bits avg` : 'not reported') +
            card('Highest avg bits', best ? num(best.stats.avg_bits, 2) : '–', best ? `profile ${esc(best.profile_id)}` : '') +
            card('Highest speed', fastest && fastest.full_channel_speed_bps ? `${num(fastest.full_channel_speed_bps / 1e9, 2)} Gbps` : '–',
                 `${fastest ? 'profile ' + esc(fastest.profile_id) : ''} · read in ${num(ch.walk_seconds, 1)} s`);
    }
    function renderNotes(ch) {
        const notes = [], profiles = ch.profiles || [];
        const flat = profiles.length > 0 && profiles.every(p => (p.stats.min_bits === p.stats.max_bits));
        if (flat) notes.push('Every profile uses one modulation across the whole channel, so each line below is flat. Mixed loading appears only on channels with skip-modulation or per-range profiles.');
        const gaps = profiles.reduce((s, p) => s + (p.stats.unlisted_subcarriers || 0), 0);
        if (gaps) notes.push(`${gaps} subcarrier slots inside the active band are not listed by the CMTS (typically pilots or exclusions); they are drawn as breaks and hatched.`);
        $('osc-notes').innerHTML = notes.map(n => `<div class="alert alert-info py-2 small mb-2"><i class="bi bi-info-circle me-1"></i>${esc(n)}</div>`).join('');
    }
    // ── Chart.js stepped lines ───────────────────────────────────────────────
    function destroyChart() { state.chart?.destroy(); state.chart = null; state.signature = ''; }
    function profileLabel(ch, p) { return `Profile ${p.profile_id}${isCurrent(ch, p) ? ' ★' : ''}`; }
    function seriesFor(ch, p) {
        const g = ch.geometry, first = g.first_active, last = g.last_active;
        const bits = profileBits(p, first, last), out = [];
        const xOf = sc => (state.xMode === 'freq' ? scFreqMhz(ch, sc) : sc);
        // downsample on long channels: keep every change point and cap at ~2500 points
        const stride = Math.max(1, Math.floor(bits.length / 2500));
        let prev = null, gap = false;
        for (let i = 0; i < bits.length; i++) {
            const v = bits[i];
            if (v < 0) { if (!gap) out.push({ x: xOf(first + i), y: null }); gap = true; prev = null; continue; }
            gap = false;
            if (v !== prev || i % stride === 0 || i === bits.length - 1) out.push({ x: xOf(first + i), y: v, sc: first + i });
            prev = v;
        }
        return out;
    }
    function renderChart(ch) {
        const sets = ch.profiles.map((p, k) => {
            const colour = PROFILE_COLOURS[k % PROFILE_COLOURS.length], mine = isModemProfile(ch, p) || isCurrent(ch, p);
            return { label: profileLabel(ch, p), data: seriesFor(ch, p), borderColor: colour, backgroundColor: colour, stepped: true,
                borderWidth: mine ? 3 : 1.4, borderDash: mine ? [] : [5, 3], pointRadius: 0, spanGaps: false,
                hidden: !!state.hidden[`${ch.ifindex}:${p.profile_id}`] };
        });
        const signature = `${ch.ifindex}|${ch.profiles.map(p => p.profile_id).join(',')}|${state.xMode}|${JSON.stringify(state.current)}`;
        if (state.chart && state.signature === signature) {
            state.chart.data.datasets.forEach((s, i) => { if (sets[i]) s.data = sets[i].data; });
            state.chart.update('none');
            return;
        }
        destroyChart();
        const canvas = $('osc-chart');
        if (!canvas || !window.Chart) return;
        state.signature = signature;
        state.chart = new Chart(canvas.getContext('2d'), {
            type: 'line', data: { datasets: sets },
            options: {
                responsive: true, maintainAspectRatio: false, animation: false, parsing: false, interaction: { mode: 'nearest', axis: 'x', intersect: false },
                scales: {
                    x: { type: 'linear', title: { display: true, text: state.xMode === 'freq' ? 'Frequency (MHz)' : 'Subcarrier index' } },
                    y: { title: { display: true, text: 'Bits per symbol' }, suggestedMin: 0, suggestedMax: 14, ticks: { stepSize: 2 } },
                },
                plugins: {
                    legend: { onClick: (e, item, legend) => {
                        const idx = item.datasetIndex, vis = legend.chart.isDatasetVisible(idx);
                        legend.chart.setDatasetVisibility(idx, !vis); legend.chart.update('none');
                        state.hidden[`${ch.ifindex}:${ch.profiles[idx].profile_id}`] = vis;
                    } },
                    tooltip: { callbacks: { label: c => {
                        const p = ch.profiles[c.datasetIndex], sc = c.raw && c.raw.sc;
                        return `${c.dataset.label}: ${c.raw && c.raw.y !== null ? c.raw.y + ' bits' : 'not listed'}${sc !== undefined ? ` (sc ${sc})` : ''}`;
                    } } },
                },
            },
        });
        state.chart.$ch = ch;
    }
    // ── canvas heatmap ───────────────────────────────────────────────────────
    function drawHeat() {
        const ch = channelData(), canvas = $('osc-heat');
        if (!ch || !canvas || !ch.has_data) return;
        const g = ch.geometry, first = g.first_active, last = g.last_active, total = last - first + 1;
        const rows = ch.profiles, rowH = 26, left = 84, top = 6, axisH = 26;
        const cssW = Math.max(320, canvas.parentElement.clientWidth - 2), plotW = Math.max(100, cssW - left - 8);
        const cssH = top + rows.length * rowH + axisH, dpr = window.devicePixelRatio || 1;
        canvas.style.width = `${cssW}px`; canvas.style.height = `${cssH}px`;
        canvas.width = Math.round(cssW * dpr); canvas.height = Math.round(cssH * dpr);
        const c = canvas.getContext('2d');
        if (!c) return;
        c.setTransform(dpr, 0, 0, dpr, 0, 0);
        c.clearRect(0, 0, cssW, cssH);
        c.font = '11px system-ui, sans-serif';
        const perPixel = total / plotW;
        const cells = rows.map(p => profileBits(p, first, last));
        rows.forEach((p, r) => {
            const y = top + r * rowH, bits = cells[r];
            for (let px = 0; px < plotW; px++) {                         // majority/lowest-index sample per pixel column
                const lo = Math.floor(px * perPixel), hi = Math.max(lo, Math.min(total - 1, Math.floor((px + 1) * perPixel) - 1));
                let v = bits[lo];
                for (let i = lo + 1; i <= hi && v < 0; i++) v = bits[i];
                const col = bitColour(v);
                if (col) { c.fillStyle = col; c.fillRect(left + px, y, 1, rowH - 4); }
                else { c.fillStyle = (px % 4 < 2) ? '#f1f1f4' : '#c9c9d1'; c.fillRect(left + px, y, 1, rowH - 4); }
            }
            c.fillStyle = '#333'; c.textAlign = 'right'; c.textBaseline = 'middle';
            c.fillText(`${isCurrent(ch, p) ? '★ ' : ''}P${p.profile_id}${isModemProfile(ch, p) ? ' •' : ''}`, left - 8, y + (rowH - 4) / 2);
        });
        c.fillStyle = '#555'; c.textAlign = 'center'; c.textBaseline = 'top';
        const ticks = 6;
        for (let t = 0; t <= ticks; t++) {
            const sc = first + Math.round((total - 1) * t / ticks), x = left + (plotW - 1) * t / ticks;
            c.fillRect(x, top + rows.length * rowH - 2, 1, 4);
            c.fillText(state.xMode === 'freq' ? `${num(scFreqMhz(ch, sc), 1)}` : `${sc}`, x, top + rows.length * rowH + 4);
        }
        c.textAlign = 'right';
        c.fillText(state.xMode === 'freq' ? 'MHz' : 'subcarrier', cssW - 2, top + rows.length * rowH + 14);
        state.heat = { left, plotW, top, rowH, rows: rows.length, first, last, total, cells, ch };
        const levels = [...new Set(cells.flatMap(a => Array.from(a)).filter(v => v >= 0))].sort((a, b) => a - b);
        $('osc-heat-legend').innerHTML = `<span class="me-2">bits per symbol:</span>${levels.map(v =>
            `<span class="me-2"><span style="display:inline-block;width:12px;height:12px;background:${bitColour(v)};border:1px solid #bbb;vertical-align:-2px"></span> ${v}</span>`).join('')}
            <span class="ms-1"><span style="display:inline-block;width:12px;height:12px;background:repeating-linear-gradient(90deg,#f1f1f4 0 2px,#c9c9d1 2px 4px);border:1px solid #bbb;vertical-align:-2px"></span> not listed</span>
            <span class="ms-2">• modem profile · ★ current</span>`;
    }
    function bindHeatHover() {
        const canvas = $('osc-heat'), tip = $('osc-heat-tip');
        if (!canvas || !tip) return;
        canvas.addEventListener('mousemove', event => {
            const h = state.heat;
            if (!h) return;
            const rect = canvas.getBoundingClientRect(), x = event.clientX - rect.left - h.left, y = event.clientY - rect.top - h.top;
            const r = Math.floor(y / h.rowH);
            if (x < 0 || x >= h.plotW || r < 0 || r >= h.rows) { tip.style.display = 'none'; return; }
            const i = Math.min(h.total - 1, Math.floor(x * h.total / h.plotW)), sc = h.first + i, v = h.cells[r][i], p = h.ch.profiles[r];
            tip.textContent = `Profile ${p.profile_id}${isCurrent(h.ch, p) ? ' ★' : ''}\nsubcarrier ${sc} · ${num(scFreqMhz(h.ch, sc), 3)} MHz\n${v >= 0 ? v + ' bits per symbol' : 'not listed by the CMTS'}`;
            tip.style.display = 'block';
            tip.style.left = `${Math.min(event.clientX - rect.left + 12, rect.width - 190)}px`;
            tip.style.top = `${event.clientY - rect.top + 12}px`;
        });
        canvas.addEventListener('mouseleave', () => { tip.style.display = 'none'; });
    }
    // ── mix, table ───────────────────────────────────────────────────────────
    function renderMix(ch) {
        const labels = [...new Set(ch.profiles.flatMap(p => (p.stats.mix || []).map(m => m.modulation)))];
        const colour = m => {
            const bits = (ch.profiles.flatMap(p => p.ranges).find(r => r.main === m) || {}).main_bits
                ?? (ch.profiles.flatMap(p => p.ranges).find(r => r.skip_mod === m) || {}).skip_bits;
            return bitColour(bits) || '#999';
        };
        $('osc-mix').innerHTML = ch.profiles.map(p => {
            const segs = (p.stats.mix || []).map(m => `<div title="${esc(m.modulation)}: ${num(m.pct, 1)} % (${esc(m.count)})" style="width:${m.pct}%;background:${colour(m.modulation)};color:#fff;font-size:11px;line-height:22px;text-align:center;overflow:hidden;white-space:nowrap">${m.pct >= 8 ? esc(m.modulation) : ''}</div>`).join('');
            return `<div class="d-flex align-items-center mb-1"><div style="width:84px" class="small text-end pe-2">${isCurrent(ch, p) ? '★ ' : ''}P${esc(p.profile_id)}</div>
                <div class="d-flex flex-grow-1 rounded overflow-hidden border" style="height:22px">${segs || '<span class="small text-muted ps-2">no active subcarriers</span>'}</div></div>`;
        }).join('') + (labels.length ? '' : '');
    }
    function renderTable(ch) {
        const rows = ch.profiles.map(p => {
            const s = p.stats, mix = (s.mix || []).map(m => `${esc(m.modulation)} ${num(m.pct, 0)}%`).join(' · ');
            return `<tr><td>${isCurrent(ch, p) ? '★ ' : ''}${esc(p.profile_id)}${isModemProfile(ch, p) ? ' <span class="badge text-bg-primary">modem</span>' : ''}</td>
                <td class="text-end">${esc(s.active_subcarriers)}</td><td class="text-end">${num(s.avg_bits, 2)}</td>
                <td class="text-end">${esc(s.min_bits ?? '–')} / ${esc(s.max_bits ?? '–')}</td><td class="text-end">${esc(s.bits_per_symbol ?? '–')}</td>
                <td class="text-end">${esc(s.ranges)}${s.skip_ranges ? ` (${esc(s.skip_ranges)} skip)` : ''}</td>
                <td class="text-end">${p.full_channel_speed_bps ? num(p.full_channel_speed_bps / 1e9, 2) + ' Gbps' : '–'}</td>
                <td class="text-end">${esc(p.assigned_cms ?? '–')}</td><td>${mix}</td></tr>`;
        }).join('');
        $('osc-table').innerHTML = `<thead><tr><th>Profile</th><th class="text-end">Active sc</th><th class="text-end">Avg bits</th><th class="text-end">Min / max</th>
            <th class="text-end">Bits / symbol</th><th class="text-end">Ranges</th><th class="text-end">Full-channel speed</th><th class="text-end">CMs</th><th>Mix</th></tr></thead><tbody>${rows}</tbody>`;
    }
    // ── CSV / render ─────────────────────────────────────────────────────────
    function downloadCsv() {
        const ch = channelData();
        if (!ch || !ch.has_data) return;
        const g = ch.geometry, first = g.first_active, last = g.last_active;
        const cols = ch.profiles.map(p => profileBits(p, first, last));
        const lines = [['subcarrier', 'freq_mhz', ...ch.profiles.map(p => `profile${p.profile_id}_bits`)].join(',')];
        for (let sc = first; sc <= last; sc++) {
            lines.push([sc, num(scFreqMhz(ch, sc), 4), ...cols.map(a => (a[sc - first] >= 0 ? a[sc - first] : ''))].join(','));
        }
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
        link.download = `ofdm-subcarrier_${(state.data.cmts || 'cmts')}_${state.mac.replace(/:/g, '')}_${ch.ifindex}.csv`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    }
    function captureRender() {
        state.render = (state.data?.channels || []).filter(c => c.plot_png_base64)
            .map(c => ({ ifindex: c.ifindex, png: c.plot_png_base64, at: new Date(), error: c.plot_error }));
    }
    async function renderDetailed() {
        if (state.rendering) return;
        state.rendering = true;
        renderRenderCard();
        try { await load(true, true); } finally { state.rendering = false; renderRenderCard(); }
    }
    function renderRenderCard() {
        const el = $('osc-render-card');
        if (!el) return;
        const ch = channelData(), mine = ch && state.render ? state.render.find(r => r.ifindex === ch.ifindex) : null;
        if (state.rendering) { el.innerHTML = '<div class="card mb-3"><div class="card-body text-muted"><span class="spinner-border spinner-border-sm me-2"></span>Rendering the high-detail plot (matplotlib)…</div></div>'; return; }
        if (!mine) { el.innerHTML = ''; return; }
        const src = `data:image/png;base64,${mine.png}`;
        el.innerHTML = `<div class="card mb-3"><div class="card-header bg-white py-2 d-flex align-items-center gap-2">
            <strong>High-detail render (matplotlib)</strong><span class="small text-muted">rendered ${clock(mine.at)} · use the button to re-render</span>
            <a class="btn btn-sm btn-outline-secondary ms-auto" download="ofdm-subcarrier_${esc(state.mac.replace(/:/g, ''))}_${esc(mine.ifindex)}.png" href="${src}"><i class="bi bi-download me-1"></i>PNG</a></div>
            <div class="card-body text-center"><img class="img-fluid border rounded" alt="DS OFDM subcarrier high-detail render" src="${src}"></div></div>`;
    }
    // ── lifecycle ────────────────────────────────────────────────────────────
    function readMac() { return (host()?.dataset.mac || '').trim(); }
    function readCurrent() {
        try { const v = JSON.parse(host()?.dataset.current || '{}'); return v && typeof v === 'object' ? v : {}; } catch (e) { return {}; }
    }
    function reset() {
        state.abort?.abort();
        clearTimeout(state.timer);
        destroyChart();
        Object.assign(state, { data: null, channel: 0, error: '', lastOk: null, render: null, rendering: false, loading: false, hidden: {}, heat: null });
        const el = root();
        if (el) { el.dataset.built = ''; el.innerHTML = ''; }
    }
    // The host element is v-if'd by Vue: (re)attach whenever it appears or its data attributes change.
    function sync() {
        const mac = readMac();
        if (!host() || !mac) { if (state.mac) { state.mac = ''; reset(); } return; }
        const cur = readCurrent();
        const curChanged = JSON.stringify(cur) !== JSON.stringify(state.current);
        state.current = cur;
        if (mac !== state.mac) { reset(); state.mac = mac; }
        else if (curChanged && state.data) { state.signature = ''; renderAll(); }
        if (!root()?.dataset.built) { buildSkeleton(); renderAll(); }
        if (state.active && state.mac && !state.data && !state.loading && !state.error) load(true);
    }
    function activate() {
        state.active = true;
        state.error = '';
        sync();
        if (state.mac && state.data && (!state.lastOk || Date.now() - state.lastOk > 5000)) load(true);
        else schedule();
    }
    function deactivate() { state.active = false; clearTimeout(state.timer); state.abort?.abort(); state.loading = false; }
    document.addEventListener('shown.bs.tab', event => {
        if (event.target?.id === 'ofdmstats-tab') activate();
        else if (state.active) deactivate();
    });
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) clearTimeout(state.timer);
        else if (state.active) { if (state.lastOk && Date.now() - state.lastOk > (state.refreshSec || 10) * 1000) load(false); else schedule(); }
    });
    window.addEventListener('resize', () => { if (state.active && state.data) drawHeat(); });
    setInterval(() => { if (state.active) { sync(); setStatus(); } }, 1000);
    const observe = () => {
        const pane = document.getElementById('ofdmstats');
        if (!pane) return false;
        new MutationObserver(() => { if (state.active) sync(); })
            .observe(pane, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-mac', 'data-current'] });
        return true;
    };
    if (!observe()) document.addEventListener('DOMContentLoaded', observe);
    window.OfdmSubcarrier = Object.freeze({ reload: () => load(true), state });
})();
