// Dynamic IUC (Casa C100G / vCCAP) tab on the modem details page.
// Per mini-slot MER, active vs configured bit loading and FEC statistics for the modem's OFDMA channel(s).
// All data comes from the PyPNM API through the GUI backend; the browser never talks to a CMTS or agent.
(() => {
    'use strict';
    if (window.DynamicIuc) return;

    const PURPLE = '#4b126b', MAGENTA = '#8e1f78', ORANGE = '#f36f21', GOLD = '#ffd36b';
    const IUC_COLOURS = ['#4b126b', '#8e1f78', '#f36f21', '#1b998b', '#2e86ab', '#c44536', '#7a9e3b', '#6d597a'];
    const REFRESH_CHOICES = [[0, 'Off'], [5, '5 s'], [10, '10 s'], [30, '30 s'], [60, '60 s']];
    const API = () => `${window.BASE_PATH || ''}/api/admin/dynamic-iuc/modem`;

    const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    const num = (v, d = 1) => (v === null || v === undefined || Number.isNaN(Number(v)) ? '–' : Number(v).toFixed(d));
    const clock = date => date.toLocaleTimeString([], { hour12: false });

    const state = {
        mac: '', data: null, channel: 0, view: 'active', xMode: 'freq', refreshSec: 10,
        timer: null, tick: null, abort: null, loading: false, lastOk: null, error: '',
        charts: { mer: null, fec: null }, signature: '', render: null, rendering: false,
        active: false, heat: null,
    };

    const $ = id => document.getElementById(id);
    const root = () => $('dynamic-iuc-root');
    const pane = () => $('dynamiciuc');
    const channelData = () => (state.data && state.data.channels ? state.data.channels[state.channel] : null);

    // ── skeleton ─────────────────────────────────────────────────────────────
    function buildSkeleton() {
        const el = root();
        if (!el || el.dataset.built === '1') return;
        el.dataset.built = '1';
        el.innerHTML = `
        <div class="d-flex flex-wrap align-items-center gap-2 mb-3" id="diuc-toolbar">
            <button class="btn btn-sm btn-primary" id="diuc-refresh"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button>
            <div class="input-group input-group-sm" style="width:auto">
                <span class="input-group-text">Auto-refresh</span>
                <select class="form-select" id="diuc-interval">${REFRESH_CHOICES.map(([s, l]) =>
                    `<option value="${s}" ${s === state.refreshSec ? 'selected' : ''}>${l}</option>`).join('')}</select>
            </div>
            <div class="btn-group btn-group-sm" id="diuc-xmode" role="group" title="Horizontal axis of the MER and FEC charts">
                <button class="btn btn-outline-secondary" data-x="freq">Frequency</button>
                <button class="btn btn-outline-secondary" data-x="slot">Mini-slot</button>
            </div>
            <button class="btn btn-sm btn-outline-secondary" id="diuc-render"><i class="bi bi-image me-1"></i>High-detail render</button>
            <button class="btn btn-sm btn-outline-secondary" id="diuc-csv"><i class="bi bi-filetype-csv me-1"></i>CSV</button>
            <span class="ms-auto small text-muted" id="diuc-status"></span>
        </div>
        <div id="diuc-alert"></div>
        <div id="diuc-channels" class="d-flex flex-wrap gap-2 mb-3"></div>
        <div id="diuc-body"></div>`;
        $('diuc-refresh').addEventListener('click', () => load(true));
        $('diuc-interval').addEventListener('change', event => {
            state.refreshSec = Number(event.target.value) || 0;
            schedule();
        });
        $('diuc-xmode').addEventListener('click', event => {
            const x = event.target.closest('button')?.dataset.x;
            if (x) { state.xMode = x; state.signature = ''; renderAll(); }
        });
        $('diuc-render').addEventListener('click', renderDetailed);
        $('diuc-csv').addEventListener('click', downloadCsv);
    }

    // ── loading / refresh ────────────────────────────────────────────────────
    async function load(manual = false, withRender = false) {
        if (!state.mac || state.loading && !manual) return;
        state.abort?.abort();
        const controller = new AbortController();
        state.abort = controller;
        state.loading = true;
        setStatus();
        try {
            const response = await fetch(API(), {
                method: 'POST', signal: controller.signal,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ mac_address: state.mac, render: withRender }),
            });
            const data = await response.json().catch(() => ({}));
            if (controller.signal.aborted) return;
            if (!response.ok || data.success === false) {
                throw new Error(data.error || data.message || `HTTP ${response.status}`);
            }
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
        const el = $('diuc-status');
        if (!el) return;
        const age = state.lastOk ? Math.max(0, Math.round((Date.now() - state.lastOk) / 1000)) : null;
        let badge;
        if (state.loading) badge = '<span class="badge bg-info text-dark"><span class="spinner-border spinner-border-sm me-1"></span>reading CMTS…</span>';
        else if (state.error) badge = '<span class="badge bg-danger">error</span>';
        else if (state.data && state.refreshSec) badge = '<span class="badge bg-success">live</span>';
        else if (state.data) badge = '<span class="badge bg-secondary">snapshot</span>';
        else badge = '';
        const when = state.lastOk ? ` · updated ${clock(state.lastOk)} (${age}s ago)` : '';
        el.innerHTML = `${badge}${when}`;
        $('diuc-xmode')?.querySelectorAll('button').forEach(button =>
            button.classList.toggle('active', button.dataset.x === state.xMode));
    }

    // ── rendering ────────────────────────────────────────────────────────────
    function renderAll() {
        if (!root()) return;
        buildSkeleton();
        const alertBox = $('diuc-alert');
        alertBox.innerHTML = state.error
            ? `<div class="alert alert-danger py-2 small"><i class="bi bi-exclamation-triangle me-1"></i>${esc(state.error)}${state.data ? ' — showing the last successful read.' : ''}</div>`
            : '';
        const data = state.data;
        if (!data) { $('diuc-channels').innerHTML = ''; $('diuc-body').innerHTML = state.loading ? '' : ''; return; }

        renderChannelPills();
        const ch = channelData();
        if (!ch || !ch.has_data) { destroyCharts(); renderEmpty(data); setStatus(); return; }
        const hasFreq = Array.isArray(ch.freq_mhz) && ch.freq_mhz.length;
        if (!hasFreq && state.xMode === 'freq') state.xMode = 'slot';
        $('diuc-xmode').style.display = hasFreq ? '' : 'none';

        const body = $('diuc-body');
        if (body.dataset.mode !== 'data') {
            body.dataset.mode = 'data';
            body.innerHTML = `
            <div class="row g-2 mb-3" id="diuc-kpis"></div>
            <div class="card mb-3"><div class="card-header bg-white py-2"><strong>Upstream MER per mini-slot</strong>
                <span class="small text-muted ms-2">triangles mark mini-slots where the CMTS changed the bit loading · drag to zoom, legend toggles series</span>
                <span class="badge text-bg-success ms-2" id="diuc-mer-note" style="display:none"></span></div>
                <div class="card-body" style="height:340px"><canvas id="diuc-chart-mer"></canvas></div></div>
            <div class="card mb-3"><div class="card-header bg-white py-2 d-flex flex-wrap align-items-center gap-2">
                <strong>Bit loading per IUC and mini-slot</strong>
                <div class="btn-group btn-group-sm ms-auto" id="diuc-viewmode">
                    <button class="btn btn-outline-secondary" data-v="active">Active</button>
                    <button class="btn btn-outline-secondary" data-v="configured">Configured</button>
                    <button class="btn btn-outline-secondary" data-v="change">Change (Δ)</button></div></div>
                <div class="card-body position-relative"><canvas id="diuc-heat" style="width:100%"></canvas>
                    <div id="diuc-heat-tip" class="position-absolute bg-dark text-white rounded small px-2 py-1" style="display:none;pointer-events:none;z-index:5;white-space:pre"></div>
                    <div id="diuc-heat-legend" class="small text-muted mt-2"></div></div></div>
            <div class="card mb-3"><div class="card-header bg-white py-2"><strong>FEC statistics per mini-slot</strong>
                <span class="small text-muted ms-2">corrected solid · uncorrected dashed · IUCs with only zeros start hidden</span></div>
                <div class="card-body position-relative" style="height:280px"><canvas id="diuc-chart-fec"></canvas>
                    <div id="diuc-fec-note" class="position-absolute top-50 start-50 translate-middle text-center small px-3 py-2 rounded border bg-white"
                         style="display:none;pointer-events:none;opacity:.95"></div></div></div>
            <div class="card mb-3"><div class="card-header bg-white py-2"><strong>IUC summary</strong></div>
                <div class="table-responsive"><table class="table table-sm table-striped mb-0" id="diuc-table"></table></div></div>
            <div id="diuc-render-card"></div>`;
            $('diuc-viewmode').addEventListener('click', event => {
                const v = event.target.closest('button')?.dataset.v;
                if (v) { state.view = v; drawHeat(); markViewButtons(); }
            });
            bindHeatHover();
        }
        renderKpis(ch);
        renderCharts(ch);
        drawHeat();
        markViewButtons();
        renderTable(ch);
        renderRenderCard();
        setStatus();
    }

    function renderChannelPills() {
        const box = $('diuc-channels');
        const channels = state.data.channels || [];
        box.innerHTML = channels.map((ch, i) => {
            const label = `ifIndex ${esc(ch.ifindex)}${ch.description ? ' · ' + esc(ch.description) : ''}`;
            if (!ch.has_data) {
                return `<span class="badge rounded-pill text-bg-light border text-muted" title="${esc(ch.error || 'The CMTS reports no Dynamic IUC rows for this interface')}">${label} · no data</span>`;
            }
            return `<button class="btn btn-sm ${i === state.channel ? 'btn-primary' : 'btn-outline-primary'} rounded-pill" data-ch="${i}">${label} · ${ch.summary.mini_slots} mini-slots</button>`;
        }).join('') + `<span class="small text-muted align-self-center ms-1">${esc(state.data.cmts)} · ${esc(state.data.mac_address)}</span>`;
        box.querySelectorAll('button[data-ch]').forEach(button => button.addEventListener('click', () => {
            state.channel = Number(button.dataset.ch);
            state.signature = '';
            renderAll();
        }));
    }

    function renderEmpty(data) {
        destroyCharts();
        const body = $('diuc-body');
        body.dataset.mode = 'empty';
        const withOverview = (data.channels || []).find(ch => ch.table_overview);
        const ov = withOverview?.table_overview || {};
        const reach = ov.reachability || {};
        const tables = Object.keys(ov.mer_ifindexes || {}).concat(Object.keys(ov.scheduler_ifindexes || {}));
        const mine = (data.channels || []).map(ch => ch.ifindex).join(', ');
        let why;
        if (reach.error || ov.error) why = `The CMTS could not be queried (${esc(reach.error || ov.error)}).`;
        else if (reach.dynamic_iuc_subtree_rows_sampled === 0 && !tables.length) {
            why = 'This CMTS answers SNMP, but it publishes no Dynamic IUC rows at all. Dynamic IUC is not live on this system (feature disabled or not in this software release).';
        } else if (tables.length) {
            why = `The Dynamic IUC tables hold data for other interfaces (${esc([...new Set(tables)].slice(0, 8).join(', '))}${tables.length > 8 ? ', …' : ''}), but not for this modem's OFDMA interface(s): ${esc(mine)}.`;
        } else why = 'The CMTS returned no Dynamic IUC rows for this modem.';
        body.innerHTML = `<div class="alert alert-secondary mb-0"><div class="fw-semibold mb-1"><i class="bi bi-info-circle me-1"></i>No Dynamic IUC data for this modem</div>
            <div class="small">${why}</div>
            ${reach.sys_descr ? `<div class="small text-muted mt-2">CMTS: ${esc(reach.sys_descr)}</div>` : ''}</div>`;
    }

    function renderKpis(ch) {
        const s = ch.summary || {};
        const worstIdx = ch.mini_slots.indexOf(s.mer_worst_mini_slot);
        const worstMhz = worstIdx >= 0 && ch.freq_mhz ? ` · ≈${num(ch.freq_mhz[worstIdx], 1)} MHz` : '';
        const edges = ch.geometry && ch.geometry.lower_hz
            ? `${num(ch.geometry.lower_hz / 1e6, 1)}–${num(ch.geometry.upper_hz / 1e6, 1)} MHz` : '–';
        const card = (label, value, sub = '', tone = '') => `
            <div class="col-6 col-md-4 col-xl-2"><div class="border rounded p-2 h-100 bg-light">
                <div class="small text-muted">${label}</div><div class="fs-5 fw-semibold ${tone}">${value}</div>
                <div class="small text-muted">${sub}</div></div></div>`;
        $('diuc-kpis').innerHTML =
            card('Mini-slots', s.mini_slots, `${s.iucs} IUC · ${edges}`) +
            card('MER min / avg / max', `${num(s.mer_min)} / ${num(s.mer_avg)} / ${num(s.mer_max)}`, 'dB') +
            card('Worst mini-slot', s.mer_worst_mini_slot ?? '–', `${num(s.mer_min)} dB${worstMhz}`, s.mer_min !== undefined && s.mer_min < 25 ? 'text-danger' : '') +
            card('Dynamic changes', s.changed_mini_slots, 'mini-slots lowered/raised', s.changed_mini_slots ? 'text-warning' : '') +
            card('Max uncorrected FEC', num(s.ufec_max), '', s.ufec_max > 0 ? 'text-danger' : '') +
            card('Max corrected FEC', num(s.cfec_max), `read in ${num(ch.walk_seconds, 1)} s${ch.cached ? ' (cached)' : ''}`);
    }

    // ── charts ───────────────────────────────────────────────────────────────
    function destroyCharts() {
        for (const key of Object.keys(state.charts)) { state.charts[key]?.destroy(); state.charts[key] = null; }
        state.signature = '';
    }

    function xValues(ch) {
        return state.xMode === 'freq' && ch.freq_mhz ? ch.freq_mhz : ch.mini_slots;
    }

    function points(ch, values) {
        const xs = xValues(ch);
        const out = [];
        for (let i = 0; i < xs.length; i++) {
            if (values[i] !== null && values[i] !== undefined) out.push({ x: xs[i], y: values[i], i });
        }
        return out;
    }

    function tooltipBody(ch, context) {
        const i = context[0]?.raw?.i;
        if (i === undefined) return [];
        const lines = [`mini-slot ${ch.mini_slots[i]}${ch.freq_mhz ? ` · ≈${num(ch.freq_mhz[i], 2)} MHz` : ''}`];
        for (const iuc of ch.iucs) {
            const cfg = iuc.config_mod[i], act = iuc.act_mod[i];
            if (!act && !cfg) continue;
            lines.push(`IUC ${iuc.iuc_id}: ${act || '–'}${iuc.changed[i] ? `  (configured ${cfg})` : ''}`);
        }
        return lines;
    }

    function renderCharts(ch) {
        const xTitle = state.xMode === 'freq' && ch.freq_mhz ? 'Frequency (MHz, approximate)' : 'Mini-slot';
        const signature = `${ch.ifindex}|${ch.iucs.map(i => i.iuc_id).join(',')}|${state.xMode}|${ch.mini_slots.length}`;

        const changedAny = ch.mini_slots.map((_, i) => ch.iucs.some(iuc => iuc.changed[i]));
        const merSets = [
            { label: 'MER per mini-slot (dB)', data: points(ch, ch.mer_db), borderColor: PURPLE, backgroundColor: 'rgba(142,31,120,0.12)',
              fill: 'start', borderWidth: 1.6, pointRadius: 0, tension: 0 },
            { label: 'Dynamic change', data: points(ch, ch.mer_db).filter(p => changedAny[p.i]), showLine: false,
              pointStyle: 'triangle', pointRadius: 5, backgroundColor: '#dc3545', borderColor: '#dc3545' },
            ...ch.iucs.map((iuc, k) => ({
                label: `IUC ${iuc.iuc_id} MER`, data: points(ch, iuc.mer_db), hidden: true,
                borderColor: IUC_COLOURS[k % IUC_COLOURS.length], borderWidth: 1, pointRadius: 0, tension: 0 })),
        ];
        const fecSets = [];
        const anyFec = ch.iucs.some(iuc => iuc.cfec.some(v => v > 0) || iuc.ufec.some(v => v > 0));
        ch.iucs.forEach((iuc, k) => {
            const colour = IUC_COLOURS[k % IUC_COLOURS.length];
            const cf = iuc.cfec.some(v => v > 0), uf = iuc.ufec.some(v => v > 0);
            fecSets.push({ label: `IUC ${iuc.iuc_id} corrected`, data: points(ch, iuc.cfec), borderColor: colour,
                backgroundColor: colour, borderWidth: 1.4, pointRadius: 0, tension: 0, hidden: anyFec && !cf });
            fecSets.push({ label: `IUC ${iuc.iuc_id} uncorrected`, data: points(ch, iuc.ufec), borderColor: colour,
                backgroundColor: colour, borderWidth: 1.6, borderDash: [5, 4], pointRadius: 0, tension: 0, hidden: anyFec && !uf });
        });

        // Notices: an impairment-free channel must not look like a broken (blank or exaggerated) graph.
        const merVals = ch.mer_db.filter(v => v !== null && v !== undefined);
        const merLo = merVals.length ? Math.min(...merVals) : 0, merHi = merVals.length ? Math.max(...merVals) : 0;
        const flatMer = merVals.length > 0 && merHi - merLo < 3;
        const merNote = $('diuc-mer-note');
        if (merNote) {
            merNote.style.display = flatMer ? '' : 'none';
            merNote.textContent = flatMer ? `No impairment visible: MER stays within ${num(merLo)}–${num(merHi)} dB` : '';
        }
        const fecNote = $('diuc-fec-note');
        if (fecNote) {
            fecNote.style.display = anyFec ? 'none' : '';
            fecNote.innerHTML = anyFec ? '' : '<i class="bi bi-check-circle text-success me-1"></i><strong>No FEC errors</strong><br>corrected and uncorrected rates are 0.0 on every mini-slot';
        }
        const merScale = flatMer ? { suggestedMin: Math.floor(merLo - 6), suggestedMax: Math.ceil(merHi + 6) }
                                 : { suggestedMin: undefined, suggestedMax: undefined };
        const fecScale = anyFec ? { suggestedMin: undefined, suggestedMax: undefined } : { suggestedMin: 0, suggestedMax: 1 };

        if (state.charts.mer && state.signature === signature) {          // refresh in place: keeps zoom and hidden series
            state.charts.mer.data.datasets.forEach((set, i) => { if (merSets[i]) set.data = merSets[i].data; });
            state.charts.fec.data.datasets.forEach((set, i) => { if (fecSets[i]) set.data = fecSets[i].data; });
            state.charts.mer.$ch = ch;
            Object.assign(state.charts.mer.options.scales.y, merScale);
            Object.assign(state.charts.fec.options.scales.y, fecScale);
            state.charts.mer.update('none');
            state.charts.fec.update('none');
            return;
        }
        destroyCharts();
        state.signature = signature;
        const baseOptions = yTitle => ({
            responsive: true, maintainAspectRatio: false, animation: false, parsing: false,
            interaction: { mode: 'nearest', axis: 'x', intersect: false },
            scales: {
                x: { type: 'linear', title: { display: true, text: xTitle } },
                y: { title: { display: true, text: yTitle } },
            },
            plugins: { legend: { position: 'bottom', labels: { boxWidth: 14 } } },
        });
        const merOptions = baseOptions('MER (dB)');
        Object.assign(merOptions.scales.y, merScale);
        merOptions.plugins.tooltip = { callbacks: {
            title: context => (context[0] ? `${num(context[0].parsed.y)} dB` : ''),
            afterBody: context => tooltipBody(state.charts.mer.$ch, context),
        } };
        state.charts.mer = new Chart($('diuc-chart-mer').getContext('2d'), { type: 'line', data: { datasets: merSets }, options: merOptions });
        state.charts.mer.$ch = ch;
        const fecOptions = baseOptions('FEC rate');
        Object.assign(fecOptions.scales.y, fecScale);
        fecOptions.plugins.tooltip = { callbacks: { afterBody: context => tooltipBody(state.charts.mer.$ch, context) } };
        state.charts.fec = new Chart($('diuc-chart-fec').getContext('2d'), { type: 'line', data: { datasets: fecSets }, options: fecOptions });
    }

    // ── heatmap (canvas) ─────────────────────────────────────────────────────
    function lerp(a, b, t) { return a + (b - a) * t; }
    function hex(c) { return [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16)); }
    const RAMP = [PURPLE, MAGENTA, ORANGE, GOLD].map(hex);
    function ramp(t) {
        t = Math.min(1, Math.max(0, t));
        const scaled = t * (RAMP.length - 1), i = Math.min(RAMP.length - 2, Math.floor(scaled)), f = scaled - i;
        return `rgb(${[0, 1, 2].map(k => Math.round(lerp(RAMP[i][k], RAMP[i + 1][k], f))).join(',')})`;
    }
    function diverge(delta, limit) {
        if (!delta) return '#f1eff3';
        const t = Math.min(1, Math.abs(delta) / limit);
        const from = [241, 239, 243], to = delta < 0 ? [178, 24, 43] : [33, 102, 172];
        return `rgb(${[0, 1, 2].map(k => Math.round(lerp(from[k], to[k], t))).join(',')})`;
    }

    function markViewButtons() {
        $('diuc-viewmode')?.querySelectorAll('button').forEach(button =>
            button.classList.toggle('active', button.dataset.v === state.view));
    }

    function drawHeat() {
        const ch = channelData();
        const canvas = $('diuc-heat');
        if (!ch || !canvas) return;
        const iucs = ch.iucs, n = ch.mini_slots.length;
        const dpr = window.devicePixelRatio || 1;
        const width = Math.max(320, canvas.parentElement.clientWidth - 2 * 16);
        const left = 118, top = 6, axis = 34, rowH = 26;
        const height = top + iucs.length * rowH + axis;
        canvas.style.width = `${width}px`;
        canvas.style.height = `${height}px`;
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
        const g = canvas.getContext('2d');
        g.scale(dpr, dpr);
        g.clearRect(0, 0, width, height);
        const plotW = width - left - 8, cellW = plotW / n;

        const bitsOf = (iuc, i) => (state.view === 'configured' ? iuc.config_bits[i] : iuc.act_bits[i]);
        const all = iucs.flatMap(iuc => (state.view === 'change' ? [] : iuc.config_bits.concat(iuc.act_bits))).filter(v => v !== null);
        const lo = all.length ? Math.min(...all) : 1, hi = all.length ? Math.max(...all) : 12;
        const deltas = iucs.flatMap(iuc => iuc.act_bits.map((a, i) => (a !== null && iuc.config_bits[i] !== null ? a - iuc.config_bits[i] : 0)));
        const limit = Math.max(1, ...deltas.map(Math.abs));

        iucs.forEach((iuc, row) => {
            const y = top + row * rowH;
            g.fillStyle = '#28283a';
            g.font = '12px system-ui, sans-serif';
            g.textBaseline = 'middle';
            g.textAlign = 'right';
            g.fillText(`IUC ${iuc.iuc_id} · ${iuc.dominant_mod || '?'}`, left - 8, y + rowH / 2);
            for (let i = 0; i < n; i++) {
                const x = left + i * cellW;
                let colour = '#f1eff3', has = true;
                if (state.view === 'change') {
                    const a = iuc.act_bits[i], c = iuc.config_bits[i];
                    has = a !== null && c !== null;
                    colour = has ? diverge(a - c, limit) : '#faf9fb';
                } else {
                    const b = bitsOf(iuc, i);
                    has = b !== null;
                    colour = has ? ramp(hi === lo ? 1 : (b - lo) / (hi - lo)) : '#faf9fb';
                }
                g.fillStyle = colour;
                g.fillRect(x, y, Math.ceil(cellW) + 0.5, rowH - 1);
                if (state.view === 'active' && iuc.changed[i]) {          // CMTS lowered or raised this cell
                    g.strokeStyle = '#ffffff';
                    g.lineWidth = 1.5;
                    g.strokeRect(x + 0.75, y + 0.75, Math.max(1, cellW - 1.5), rowH - 2.5);
                }
            }
        });
        // x axis: mini-slot index with frequency when known
        g.strokeStyle = '#9a93a1';
        g.fillStyle = '#4a4553';
        g.font = '11px system-ui, sans-serif';
        g.textAlign = 'center';
        g.textBaseline = 'top';
        const ticks = Math.max(2, Math.min(12, Math.floor(plotW / 90)));
        for (let k = 0; k <= ticks; k++) {
            const i = Math.min(n - 1, Math.round((k / ticks) * (n - 1)));
            const x = left + (i + 0.5) * cellW, y = top + iucs.length * rowH;
            g.beginPath(); g.moveTo(x, y); g.lineTo(x, y + 4); g.stroke();
            g.fillText(String(ch.mini_slots[i]), x, y + 6);
            if (ch.freq_mhz) g.fillText(`${num(ch.freq_mhz[i], 1)} MHz`, x, y + 19);
        }
        const nothingChanged = !deltas.some(d => d !== 0);
        if (state.view === 'change' && nothingChanged) {
            const text = 'No dynamic changes: active bit loading equals the configured profile on every mini-slot';
            g.font = '600 13px system-ui, sans-serif';
            const w = g.measureText(text).width + 28;
            const cx = left + plotW / 2, cy = top + (iucs.length * rowH) / 2;
            g.fillStyle = 'rgba(255,255,255,0.92)';
            g.strokeStyle = '#198754';
            g.lineWidth = 1;
            g.beginPath();
            g.roundRect ? g.roundRect(cx - w / 2, cy - 15, w, 30, 6) : g.rect(cx - w / 2, cy - 15, w, 30);
            g.fill();
            g.stroke();
            g.fillStyle = '#146c43';
            g.textAlign = 'center';
            g.textBaseline = 'middle';
            g.fillText(text, cx, cy);
        }
        state.heat = { ch, left, top, rowH, cellW, n, width, height, nothingChanged };
        const legend = $('diuc-heat-legend');
        if (legend) {
            legend.innerHTML = state.view === 'change'
                ? '<span style="color:#b2182b">■</span> lowered by the CMTS &nbsp; <span style="color:#2166ac">■</span> raised &nbsp; <span style="color:#bdbdbd">■</span> unchanged &nbsp; (white = not reported)'
                : `<span style="display:inline-block;width:160px;height:10px;vertical-align:middle;background:linear-gradient(90deg,${PURPLE},${MAGENTA},${ORANGE},${GOLD})"></span>
                   ${num(lo, 0)} → ${num(hi, 0)} bits/symbol · white = not reported by the CMTS${state.view === 'active' ? ' · white outline = changed from the configured profile' : ''}`;
        }
    }

    function bindHeatHover() {
        const canvas = $('diuc-heat'), tip = $('diuc-heat-tip');
        if (!canvas || canvas.dataset.bound) return;
        canvas.dataset.bound = '1';
        canvas.addEventListener('mousemove', event => {
            const h = state.heat;
            if (!h) return;
            const rect = canvas.getBoundingClientRect();
            const x = event.clientX - rect.left, y = event.clientY - rect.top;
            const i = Math.floor((x - h.left) / h.cellW), row = Math.floor((y - h.top) / h.rowH);
            if (i < 0 || i >= h.n || row < 0 || row >= h.ch.iucs.length) { tip.style.display = 'none'; return; }
            const iuc = h.ch.iucs[row];
            const lines = [`IUC ${iuc.iuc_id} · mini-slot ${h.ch.mini_slots[i]}${h.ch.freq_mhz ? ` · ≈${num(h.ch.freq_mhz[i], 2)} MHz` : ''}`,
                `configured ${iuc.config_mod[i] || '–'}  →  active ${iuc.act_mod[i] || '–'}`,
                `MER (IUC) ${num(iuc.mer_db[i])} dB · slot MER ${num(h.ch.mer_db[i])} dB`,
                `FEC corrected ${num(iuc.cfec[i])} · uncorrected ${num(iuc.ufec[i])}`];
            tip.textContent = lines.join('\n');
            tip.style.display = 'block';
            const box = canvas.parentElement.getBoundingClientRect();
            tip.style.left = `${Math.min(event.clientX - box.left + 14, box.width - 280)}px`;
            tip.style.top = `${event.clientY - box.top + 14}px`;
        });
        canvas.addEventListener('mouseleave', () => { tip.style.display = 'none'; });
    }

    // ── table / csv / detailed render ────────────────────────────────────────
    function renderTable(ch) {
        const stat = values => {
            const v = values.filter(x => x !== null && x !== undefined);
            return v.length ? [Math.min(...v), v.reduce((a, b) => a + b, 0) / v.length, Math.max(...v)] : [null, null, null];
        };
        const rows = ch.iucs.map((iuc, k) => {
            const [mn, av, mx] = stat(iuc.mer_db);
            const reported = iuc.act_bits.filter(b => b !== null).length;
            return `<tr><td><span class="badge" style="background:${IUC_COLOURS[k % IUC_COLOURS.length]}">IUC ${iuc.iuc_id}</span></td>
                <td>${esc(iuc.dominant_mod || '–')}</td><td class="text-end">${reported}/${ch.mini_slots.length}</td>
                <td class="text-end ${iuc.changed_count ? 'text-warning fw-semibold' : ''}">${iuc.changed_count}</td>
                <td class="text-end">${num(mn)} / ${num(av)} / ${num(mx)}</td>
                <td class="text-end">${num(Math.max(0, ...iuc.cfec.filter(v => v !== null)))}</td>
                <td class="text-end ${iuc.ufec.some(v => v > 0) ? 'text-danger fw-semibold' : ''}">${num(Math.max(0, ...iuc.ufec.filter(v => v !== null)))}</td></tr>`;
        }).join('');
        $('diuc-table').innerHTML = `<thead><tr><th>IUC</th><th>Dominant modulation</th><th class="text-end">Mini-slots reported</th>
            <th class="text-end">Changed</th><th class="text-end">MER min / avg / max (dB)</th><th class="text-end">Max corrected</th><th class="text-end">Max uncorrected</th></tr></thead><tbody>${rows}</tbody>`;
    }

    function downloadCsv() {
        const ch = channelData();
        if (!ch || !ch.has_data) return;
        const head = ['mini_slot', 'freq_mhz_approx', 'mer_db'];
        ch.iucs.forEach(i => head.push(`iuc${i.iuc_id}_configured`, `iuc${i.iuc_id}_active`, `iuc${i.iuc_id}_mer_db`, `iuc${i.iuc_id}_cfec`, `iuc${i.iuc_id}_ufec`));
        const lines = [head.join(',')];
        ch.mini_slots.forEach((slot, i) => {
            const row = [slot, ch.freq_mhz ? ch.freq_mhz[i] : '', ch.mer_db[i] ?? ''];
            ch.iucs.forEach(iuc => row.push(iuc.config_mod[i] ?? '', iuc.act_mod[i] ?? '', iuc.mer_db[i] ?? '', iuc.cfec[i] ?? '', iuc.ufec[i] ?? ''));
            lines.push(row.join(','));
        });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
        link.download = `dynamic-iuc_${(state.data.cmts || 'cmts')}_${state.mac.replace(/:/g, '')}_${ch.ifindex}.csv`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    }

    function captureRender() {
        const channels = state.data?.channels || [];
        state.render = channels.filter(ch => ch.plot_png_base64)
            .map(ch => ({ ifindex: ch.ifindex, png: ch.plot_png_base64, at: new Date(), error: ch.plot_error }));
    }

    async function renderDetailed() {
        if (state.rendering) return;
        state.rendering = true;
        renderRenderCard();
        try { await load(true, true); } finally { state.rendering = false; renderRenderCard(); }
    }

    function renderRenderCard() {
        const host = $('diuc-render-card');
        if (!host) return;
        const ch = channelData();
        const mine = ch && state.render ? state.render.find(r => r.ifindex === ch.ifindex) : null;
        if (state.rendering) {
            host.innerHTML = '<div class="card mb-3"><div class="card-body text-muted"><span class="spinner-border spinner-border-sm me-2"></span>Rendering the high-detail plot (matplotlib)…</div></div>';
            return;
        }
        if (!mine) { host.innerHTML = ''; return; }
        const src = `data:image/png;base64,${mine.png}`;
        host.innerHTML = `<div class="card mb-3"><div class="card-header bg-white py-2 d-flex align-items-center gap-2">
            <strong>High-detail render (matplotlib)</strong><span class="small text-muted">rendered ${clock(mine.at)} · does not follow auto-refresh, use the button to re-render</span>
            <a class="btn btn-sm btn-outline-secondary ms-auto" download="dynamic-iuc_${esc(state.mac.replace(/:/g, ''))}_${esc(mine.ifindex)}.png" href="${src}"><i class="bi bi-download me-1"></i>PNG</a></div>
            <div class="card-body text-center"><img class="img-fluid border rounded" alt="Dynamic IUC high-detail render" src="${src}"></div></div>`;
    }

    // ── lifecycle ────────────────────────────────────────────────────────────
    function readMac() { return (pane()?.dataset.mac || '').trim(); }
    function supported() { return pane()?.dataset.supported === 'true'; }

    function reset() {
        state.abort?.abort();
        clearTimeout(state.timer);
        destroyCharts();
        Object.assign(state, { data: null, channel: 0, error: '', lastOk: null, render: null, rendering: false, loading: false });
        const el = root();
        if (el) { el.dataset.built = ''; el.innerHTML = ''; }
    }

    function activate() {
        state.active = true;
        const mac = readMac();
        if (!mac) return;
        if (mac !== state.mac) { reset(); state.mac = mac; }
        buildSkeleton();
        setStatus();
        if (!state.data || !state.lastOk || Date.now() - state.lastOk > 5000) load(true);
        else { renderAll(); schedule(); }
    }

    function deactivate() {
        state.active = false;
        clearTimeout(state.timer);
        state.abort?.abort();
        state.loading = false;
    }

    document.addEventListener('shown.bs.tab', event => {
        if (event.target?.id === 'dynamiciuc-tab') activate();
        else if (state.active) deactivate();
    });
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) clearTimeout(state.timer);
        else if (state.active) { if (state.lastOk && Date.now() - state.lastOk > (state.refreshSec || 10) * 1000) load(false); else schedule(); }
    });
    window.addEventListener('resize', () => { if (state.active && state.data) drawHeat(); });
    setInterval(() => { if (state.active) setStatus(); }, 1000);

    // The modem can change under an open tab, or lose Casa support: follow the pane's data attributes.
    const watch = () => {
        const target = pane();
        if (!target) return false;
        new MutationObserver(() => {
            const mac = readMac();
            if (!supported() || !mac) {
                if (state.active) {
                    deactivate();
                    window.bootstrap?.Tab.getOrCreateInstance(document.getElementById('overview-tab'))?.show();
                }
                state.mac = '';
                reset();
            } else if (mac !== state.mac) {
                const wasActive = state.active;
                reset();
                state.mac = mac;
                if (wasActive) activate();
            }
        }).observe(target, { attributes: true, attributeFilter: ['data-mac', 'data-supported'] });
        return true;
    };
    if (!watch()) document.addEventListener('DOMContentLoaded', watch);

    window.DynamicIuc = Object.freeze({ reload: () => load(true), state });
})();
