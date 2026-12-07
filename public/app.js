const state = {
  activeTab: 'backtest',
  connectedWallet: null,
  presets: null,
  backtest: null,
  walletAudit: null,
  orderSizer: null,
  latestProvenance: [],
  latestDataMode: 'sample-snapshot',
};

const COINGECKO_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
  <circle cx="12" cy="12" r="10" fill="#8DC63F" fill-opacity="0.18" stroke="#8DC63F" stroke-width="1.6"/>
  <circle cx="14.5" cy="9.5" r="1.5" fill="#8DC63F"/>
  <path d="M7.5 14.5C8.5 16.5 11.2 17.5 14.2 16.8C16.2 16.3 17.6 15 18 13.5" stroke="#8DC63F" stroke-width="1.6" stroke-linecap="round"/>
</svg>`;

const GECKOTERMINAL_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
  <rect x="2.5" y="3.5" width="19" height="17" rx="3" fill="#00E599" fill-opacity="0.12" stroke="#00E599" stroke-width="1.5"/>
  <path d="M7 10L10.5 13L7 16" stroke="#00E599" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>
  <line x1="12.5" y1="16" x2="17" y2="16" stroke="#00E599" stroke-width="1.7" stroke-linecap="round"/>
</svg>`;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtUsd(val, decimals = 2) {
  const num = Number(val) || 0;
  const sign = num < 0 ? '-' : '';
  return `${sign}$${Math.abs(num).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

function fmtSignedUsd(val) {
  const num = Number(val) || 0;
  const sign = num > 0 ? '+' : num < 0 ? '-' : '';
  return `${sign}$${Math.abs(num).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function fmtPct(val, signed = true) {
  const num = Number(val) || 0;
  const sign = signed && num > 0 ? '+' : '';
  return `${sign}${num.toFixed(2)}%`;
}

function shortAddr(addr) {
  if (!addr || addr.length < 12) return addr || '';
  return `${addr.slice(0, 5)}…${addr.slice(-4)}`;
}

function injectAttributionBadges() {
  const html = `
    <a class="cg-badge-link" href="https://www.coingecko.com/en/api" target="_blank" rel="noopener noreferrer">
      ${COINGECKO_SVG}
      <span>Powered by Coingecko API</span>
    </a>
    <a class="cg-badge-link" href="https://www.geckoterminal.com" target="_blank" rel="noopener noreferrer">
      ${GECKOTERMINAL_SVG}
      <span>On-chain data provided by GeckoTerminal</span>
    </a>
  `;
  for (const el of document.querySelectorAll('[data-cg-badges]')) {
    el.innerHTML = html;
  }
}

function updateProvenanceHeader(dataMode, trace) {
  state.latestDataMode = dataMode || 'sample-snapshot';
  state.latestProvenance = Array.isArray(trace) ? trace : [];
  const dot = document.getElementById('provenance-dot');
  const label = document.getElementById('provenance-label');
  const count = document.getElementById('provenance-count');

  dot.classList.remove('live', 'hybrid');
  if (dataMode === 'live-coingecko-pro') {
    dot.classList.add('live');
    label.textContent = 'LIVE COINGECKO PRO';
  } else if (dataMode === 'hybrid-live-coingecko') {
    dot.classList.add('hybrid');
    label.textContent = 'HYBRID LIVE COINGECKO';
  } else {
    label.textContent = 'SAMPLE SNAPSHOT';
  }
  count.textContent = `${state.latestProvenance.length} calls`;
  renderProvenanceDrawer();
}

function renderProvenanceDrawer() {
  const body = document.getElementById('provenance-body');
  const traces = state.latestProvenance;
  if (!traces.length) {
    body.innerHTML = `<div class="trace-card">Run any quant engine to inspect live API traces, cache TTLs (&lt; 24h), and fallback provenance.</div>`;
    return;
  }
  body.innerHTML = `
    <div class="trace-card">
      <strong>Active Mode:</strong> <code class="mono">${escapeHtml(state.latestDataMode)}</code>
      <span class="sub-meta">Cache policy: strictly &lt; 86,400s per CoinGecko API TOS §6. No raw /api/cg/* proxy exposed (§4.1.6).</span>
    </div>
    ${traces
      .map(
        (t) => `
      <div class="trace-card">
        <div style="display:flex;justify-content:space-between;gap:8px;align-items:center;">
          <span class="status-pill ${t.sourceMode === 'live-coingecko-pro' ? 'emerald' : 'amber'}">${escapeHtml(t.sourceMode)}</span>
          <span class="mono" style="font-size:11px;color:#94A3B8;">HTTP ${t.status} · ${t.cacheHit ? 'CACHE HIT' : 'FRESH'} · TTL ${t.ttlSeconds}s · ${t.latencyMs}ms</span>
        </div>
        <div class="mono" style="margin-top:6px;font-size:11.5px;word-break:break-all;color:#E2E8F0;">${escapeHtml(t.endpoint)}</div>
        <div class="sub-meta">${escapeHtml(t.note)}</div>
      </div>
    `,
      )
      .join('')}
  `;
}

async function apiJson(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const payload = await res.json();
  if (!res.ok) {
    throw new Error(payload?.error || `HTTP ${res.status}`);
  }
  return payload;
}

function renderFormulas(containerId, formulas) {
  const el = document.getElementById(containerId);
  el.innerHTML = (formulas || [])
    .map(
      (f, idx) => `
    <details class="formula-card" ${idx === 0 ? 'open' : ''}>
      <summary>
        <span>${escapeHtml(f.title)}</span>
        <span class="status-pill sky">Formula</span>
      </summary>
      <div class="formula-eq">${escapeHtml(f.latexLike)}</div>
      <div class="formula-eval">${escapeHtml(f.evaluatedSummary)}</div>
      <p class="formula-desc">${escapeHtml(f.explanation)}</p>
    </details>
  `,
    )
    .join('');
}

/* ==================== TAB 1: BACKTESTER RENDERING ==================== */
function renderBacktestChart(curves) {
  const wrap = document.getElementById('bt-chart-container');
  if (!curves || curves.length < 2) {
    wrap.innerHTML = '<p class="card-subtitle">No curve points available.</p>';
    return;
  }

  const W = 980;
  const H1 = 240;
  const H2 = 108;
  const padL = 72;
  const padR = 20;
  const padT = 18;
  const gap = 28;
  const totalH = H1 + gap + H2 + 24;
  const plotW = W - padL - padR;

  const allEq = curves.flatMap((c) => [c.naiveEquityUsd, c.realityEquityUsd, c.gatedEquityUsd]);
  const minEq = Math.min(...allEq) * 0.96;
  const maxEq = Math.max(...allEq) * 1.03;
  const eqSpan = Math.max(1, maxEq - minEq);

  const maxDd = Math.max(5, ...curves.map((c) => Math.max(c.realityDrawdownPct, c.naiveDrawdownPct, c.gatedDrawdownPct))) * 1.1;

  const xAt = (i) => padL + (i / (curves.length - 1)) * plotW;
  const yEq = (v) => padT + ((maxEq - v) / eqSpan) * (H1 - padT - 10);
  const ddTop = H1 + gap;
  const yDd = (pct) => ddTop + (pct / maxDd) * (H2 - 10);

  const naivePts = curves.map((c, i) => `${xAt(i).toFixed(1)},${yEq(c.naiveEquityUsd).toFixed(1)}`).join(' ');
  const gatedPts = curves.map((c, i) => `${xAt(i).toFixed(1)},${yEq(c.gatedEquityUsd).toFixed(1)}`).join(' ');
  const realPts = curves.map((c, i) => `${xAt(i).toFixed(1)},${yEq(c.realityEquityUsd).toFixed(1)}`).join(' ');

  // Shaded survivorship bias gap polygon between Naive and Reality
  const gapPolyPts = [
    ...curves.map((c, i) => `${xAt(i).toFixed(1)},${yEq(c.naiveEquityUsd).toFixed(1)}`),
    ...curves
      .slice()
      .reverse()
      .map((c, idx) => {
        const i = curves.length - 1 - idx;
        return `${xAt(i).toFixed(1)},${yEq(c.realityEquityUsd).toFixed(1)}`;
      }),
  ].join(' ');

  // Drawdown area for DeadPool Reality
  const ddAreaPts = [
    `${xAt(0).toFixed(1)},${ddTop.toFixed(1)}`,
    ...curves.map((c, i) => `${xAt(i).toFixed(1)},${yDd(c.realityDrawdownPct).toFixed(1)}`),
    `${xAt(curves.length - 1).toFixed(1)},${ddTop.toFixed(1)}`,
  ].join(' ');
  const ddNaiveLine = curves.map((c, i) => `${xAt(i).toFixed(1)},${yDd(c.naiveDrawdownPct).toFixed(1)}`).join(' ');

  const gridLines = [0, 0.25, 0.5, 0.75, 1]
    .map((f) => {
      const val = minEq + eqSpan * (1 - f);
      const y = yEq(val);
      return `
        <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="#1C273B" stroke-dasharray="3 3" />
        <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#64748B" font-size="10.5" font-family="ui-monospace, monospace">${fmtUsd(val, 0)}</text>
      `;
    })
    .join('');

  const ddTicks = [0, 0.5, 1]
    .map((f) => {
      const pct = maxDd * f;
      const y = yDd(pct);
      return `
        <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="#1C273B" stroke-dasharray="2 3" />
        <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#64748B" font-size="10" font-family="ui-monospace, monospace">-${pct.toFixed(0)}%</text>
      `;
    })
    .join('');

  const dateLabels = [0, Math.floor(curves.length / 2), curves.length - 1]
    .map((i) => `<text x="${xAt(i).toFixed(1)}" y="${totalH - 5}" text-anchor="${i === 0 ? 'start' : i === curves.length - 1 ? 'end' : 'middle'}" fill="#64748B" font-size="10.5" font-family="ui-monospace, monospace">${curves[i].isoDate}</text>`)
    .join('');

  wrap.innerHTML = `
    <svg id="bt-svg" viewBox="0 0 ${W} ${totalH}" role="img" aria-label="Equity and drawdown comparison chart">
      ${gridLines}
      <polygon points="${gapPolyPts}" fill="rgba(255, 77, 109, 0.12)" />
      <polyline points="${naivePts}" fill="none" stroke="#00E599" stroke-width="2" stroke-dasharray="6 4" />
      <polyline points="${gatedPts}" fill="none" stroke="#38BDF8" stroke-width="2.2" />
      <polyline points="${realPts}" fill="none" stroke="#FF4D6D" stroke-width="2.4" />

      <text x="${padL}" y="${ddTop - 8}" fill="#94A3B8" font-size="10.5" font-family="ui-monospace, monospace">UNDERWATER DRAWDOWN (%)</text>
      ${ddTicks}
      <polygon points="${ddAreaPts}" fill="rgba(255, 77, 109, 0.25)" />
      <polyline points="${ddNaiveLine}" fill="none" stroke="#00E599" stroke-width="1.4" stroke-dasharray="4 3" />
      <line id="bt-crosshair" x1="0" y1="${padT}" x2="0" y2="${ddTop + H2 - 10}" stroke="#94A3B8" stroke-width="1" stroke-dasharray="3 3" visibility="hidden" />
      ${dateLabels}
    </svg>
    <div id="bt-tooltip" class="chart-tooltip" style="display:none;"></div>
  `;

  const svg = document.getElementById('bt-svg');
  const tip = document.getElementById('bt-tooltip');
  const line = document.getElementById('bt-crosshair');

  svg.addEventListener('mousemove', (ev) => {
    const rect = svg.getBoundingClientRect();
    const relX = ((ev.clientX - rect.left) / rect.width) * W;
    const norm = Math.max(0, Math.min(1, (relX - padL) / plotW));
    const idx = Math.round(norm * (curves.length - 1));
    const pt = curves[idx];
    const cx = xAt(idx);

    line.setAttribute('x1', cx.toFixed(1));
    line.setAttribute('x2', cx.toFixed(1));
    line.setAttribute('visibility', 'visible');

    tip.style.display = 'block';
    const leftPct = (cx / W) * 100;
    tip.style.left = leftPct > 65 ? `${leftPct - 26}%` : `${leftPct + 2}%`;
    tip.style.top = '12px';
    tip.innerHTML = `
      <div style="color:#94A3B8;margin-bottom:4px;">${pt.isoDate}</div>
      <div class="pos">Naive Survivor: ${fmtUsd(pt.naiveEquityUsd)}</div>
      <div style="color:#38BDF8;">Risk-Gated: ${fmtUsd(pt.gatedEquityUsd)}</div>
      <div class="neg">DeadPool Reality: ${fmtUsd(pt.realityEquityUsd)} (-${pt.realityDrawdownPct.toFixed(1)}% DD)</div>
    `;
  });

  svg.addEventListener('mouseleave', () => {
    line.setAttribute('visibility', 'hidden');
    tip.style.display = 'none';
  });
}

function renderBacktest(data) {
  state.backtest = data;
  updateProvenanceHeader(data.dataMode, data.provenanceTrace);

  const { naiveSurvivorOnly: naive, deadPoolNetReality: real, deadPoolRiskGated: gated } = data.tracks;
  const cs = data.cohortSummary;

  const navBias = document.getElementById('nav-badge-bias');
  navBias.textContent = `${fmtPct(cs.survivorshipBiasAlphaInflationPct)} Bias`;

  document.getElementById('bt-kpis').innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label"><span>Naive Survivor-Only</span><span class="status-pill emerald">Ex-Post Biased</span></div>
      <div class="kpi-value ${naive.totalReturnPct >= 0 ? 'emerald' : 'crimson'}">${fmtPct(naive.totalReturnPct)}</div>
      <div class="kpi-sub">Eq ${fmtUsd(naive.finalEquityUsd)} · Sharpe ${naive.sharpeRatio.toFixed(2)} · MaxDD -${naive.maxDrawdownPct.toFixed(1)}%</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label"><span>DeadPool Net Reality</span><span class="status-pill crimson">${cs.deadOrRuggedPools} Dead Pools</span></div>
      <div class="kpi-value ${real.totalReturnPct >= 0 ? 'emerald' : 'crimson'}">${fmtPct(real.totalReturnPct)}</div>
      <div class="kpi-sub">Eq ${fmtUsd(real.finalEquityUsd)} · Slip ${fmtUsd(real.totalSlippageCostUsd)} + Fee ${fmtUsd(real.totalFeeCostUsd)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label"><span>DeadPool Risk-Gated</span><span class="status-pill sky">${cs.blockedRiskyEntries} Blocked</span></div>
      <div class="kpi-value sky">${fmtPct(gated.totalReturnPct)}</div>
      <div class="kpi-sub">Eq ${fmtUsd(gated.finalEquityUsd)} · Saved ${fmtSignedUsd(cs.authorityGateSavingsUsd)} vs Unfiltered</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label"><span>Survivorship Bias Alpha Illusion</span><span class="status-pill amber">Δα Inflation</span></div>
      <div class="kpi-value amber">${fmtPct(cs.survivorshipBiasAlphaInflationPct)}</div>
      <div class="kpi-sub">Phantom ${fmtSignedUsd(cs.survivorshipBiasDollarIllusionUsd)} · ΔSharpe ${cs.survivorshipBiasSharpeDelta.toFixed(2)}</div>
    </div>
  `;

  renderBacktestChart(data.curves);
  renderFormulas('bt-formulas', data.formulas);

  document.getElementById('bt-cohort-tbody').innerHTML = data.poolCohort
    .map((p) => {
      const statusCls = p.status === 'SURVIVOR' ? 'emerald' : 'crimson';
      const mintOk = p.mintAuthority === 'no';
      const freezeOk = p.freezeAuthority === 'no';
      return `
      <tr>
        <td>
          <strong>${escapeHtml(p.pair)}</strong>
          <span class="sub-meta mono">${escapeHtml(p.dex)} · ${shortAddr(p.poolAddress)}</span>
        </td>
        <td>
          <span class="status-pill ${statusCls}">${escapeHtml(p.status)}</span>
          <span class="sub-meta">${escapeHtml(p.provenance)}</span>
        </td>
        <td class="num">${p.gtScore.toFixed(1)}</td>
        <td>
          <span class="${mintOk ? 'pos' : 'neg'} mono">M:${mintOk ? 'revoked' : 'ACTIVE'}</span>
          <span class="${freezeOk ? 'pos' : 'neg'} sub-meta mono">F:${freezeOk ? 'revoked' : 'ACTIVE'}</span>
        </td>
        <td class="num ${p.top10HolderPct > 45 ? 'neg' : ''}">${p.top10HolderPct.toFixed(1)}%</td>
        <td class="num">${fmtUsd(p.initialReserveUsd, 0)} → <span class="${p.finalReserveUsd < p.initialReserveUsd * 0.25 ? 'neg' : ''}">${fmtUsd(p.finalReserveUsd, 0)}</span></td>
      </tr>
    `;
    })
    .join('');

  document.getElementById('bt-trades-tbody').innerHTML = data.trades
    .map(
      (t) => `
      <tr>
        <td>
          <strong class="mono">${escapeHtml(t.tradeId)}</strong> ${escapeHtml(t.pair)}
          <span class="sub-meta">${escapeHtml(t.poolStatus)} · Res ${fmtUsd(t.entryReserveUsd, 0)}</span>
        </td>
        <td class="num ${t.grossPnlUsd >= 0 ? 'pos' : 'neg'}">${fmtSignedUsd(t.grossPnlUsd)}</td>
        <td class="num warn">${t.entrySlippageBps.toFixed(1)} / ${t.exitSlippageBps.toFixed(1)} bps<span class="sub-meta">${fmtUsd(t.slippageCostUsd)}</span></td>
        <td class="num">${fmtUsd(t.feeCostUsd)}</td>
        <td class="num ${t.netPnlUsd >= 0 ? 'pos' : 'neg'}"><strong>${fmtSignedUsd(t.netPnlUsd)}</strong><span class="sub-meta">${fmtPct(t.netReturnPct)}</span></td>
        <td>
          ${t.authorityGateBlocked ? `<span class="status-pill sky">GATED</span>` : `<span class="status-pill ${t.netPnlUsd >= 0 ? 'emerald' : 'crimson'}">FILLED</span>`}
          <span class="sub-meta">${escapeHtml(t.authorityGateBlocked ? t.authorityGateReason : t.exitReason)}</span>
        </td>
      </tr>
    `,
    )
    .join('');
}

async function runBacktestRequest() {
  const btn = document.getElementById('btn-run-backtest');
  btn.disabled = true;
  btn.textContent = 'Running...';
  try {
    const data = await apiJson('/api/backtest', {
      method: 'POST',
      body: JSON.stringify({
        strategy: document.getElementById('bt-strategy').value,
        timeframe: document.getElementById('bt-timeframe').value,
        tradeSizeUsd: Number(document.getElementById('bt-trade-size').value),
        poolFeeBps: Number(document.getElementById('bt-fee-bps').value),
        initialCapitalUsd: Number(document.getElementById('bt-capital').value),
        applyAuthorityGate: document.getElementById('bt-auth-gate').value === 'true',
      }),
    });
    renderBacktest(data);
  } catch (err) {
    alert(`Backtest error: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Run Backtest';
  }
}

/* ==================== TAB 2: WALLET AUDITOR RENDERING ==================== */
function renderWalletChart(swaps, maxCapBps) {
  const wrap = document.getElementById('wa-chart-container');
  if (!swaps || swaps.length === 0) {
    wrap.innerHTML = '<p class="card-subtitle">No swaps found.</p>';
    return;
  }

  const ordered = swaps.slice().reverse();
  const W = 980;
  const H = 240;
  const padL = 64;
  const padR = 24;
  const padT = 20;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const maxBps = Math.max(
    maxCapBps * 1.25,
    60,
    ...ordered.map((s) => Math.max(s.adverseSlippageBps, s.estimatedAmmImpactBps)),
  ) * 1.1;
  const minBps = Math.min(0, ...ordered.map((s) => s.adverseSlippageBps)) * 1.2;
  const span = Math.max(20, maxBps - minBps);
  const yAt = (bps) => padT + ((maxBps - bps) / span) * plotH;
  const yZero = yAt(0);
  const yCap = yAt(maxCapBps);

  const barSlot = plotW / ordered.length;
  const barW = Math.min(34, Math.max(10, barSlot * 0.56));

  const grid = [0, maxCapBps, maxBps * 0.5, maxBps]
    .filter((v, idx, arr) => arr.indexOf(v) === idx)
    .map((v) => {
      const y = yAt(v);
      return `
        <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="${v === maxCapBps ? '#F59E0B' : '#1C273B'}" stroke-dasharray="${v === maxCapBps ? '5 4' : '3 3'}" />
        <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="${v === maxCapBps ? '#F59E0B' : '#64748B'}" font-size="10.5" font-family="ui-monospace, monospace">${v.toFixed(0)} bps</text>
      `;
    })
    .join('');

  const bars = ordered
    .map((s, idx) => {
      const cx = padL + idx * barSlot + barSlot / 2;
      const yVal = yAt(s.adverseSlippageBps);
      const yTop = Math.min(yVal, yZero);
      const height = Math.max(3, Math.abs(yZero - yVal));
      const color =
        s.mevFlag === 'SANDWICH_SUSPECT'
          ? '#FF4D6D'
          : s.mevFlag === 'THIN_POOL_IMPACT'
            ? '#F59E0B'
            : '#00E599';
      const yAmm = yAt(s.estimatedAmmImpactBps);
      return `
        <g>
          <rect x="${(cx - barW / 2).toFixed(1)}" y="${yTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${height.toFixed(1)}" rx="2" fill="${color}" fill-opacity="0.85" />
          <circle cx="${cx.toFixed(1)}" cy="${yAmm.toFixed(1)}" r="3.2" fill="#38BDF8" stroke="#080C14" stroke-width="1" />
          <text x="${cx.toFixed(1)}" y="${H - 12}" text-anchor="middle" fill="#94A3B8" font-size="10" font-family="ui-monospace, monospace">${escapeHtml(s.pair.split(' ')[0])}</text>
        </g>
      `;
    })
    .join('');

  wrap.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Wallet swap slippage vs candle mid">
      ${grid}
      <line x1="${padL}" y1="${yZero.toFixed(1)}" x2="${W - padR}" y2="${yZero.toFixed(1)}" stroke="#475569" stroke-width="1.2" />
      ${bars}
      <text x="${W - padR}" y="${(yCap - 5).toFixed(1)}" text-anchor="end" fill="#F59E0B" font-size="10.5" font-family="ui-monospace, monospace">Cap: ${maxCapBps} bps · Blue dot = Pure AMM Impact</text>
    </svg>
  `;
}

function renderWalletAudit(data) {
  state.walletAudit = data;
  updateProvenanceHeader(data.dataMode, data.provenanceTrace);
  const s = data.summary;

  const gradeBadge = document.getElementById('nav-badge-grade');
  gradeBadge.textContent = `Grade ${s.executionGrade}`;
  gradeBadge.className = `tab-badge ${s.executionGrade.startsWith('A') ? 'emerald' : s.executionGrade === 'B' ? 'amber' : 'crimson'}`;

  const gradeColor = s.executionGrade.startsWith('A') ? 'emerald' : s.executionGrade === 'B' ? 'amber' : 'crimson';

  document.getElementById('wa-kpis').innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label"><span>Execution Grade</span><span class="status-pill ${gradeColor}">${s.totalSwaps} Swaps</span></div>
      <div class="kpi-value ${gradeColor}">${s.executionGrade}</div>
      <div class="kpi-sub">${escapeHtml(s.gradeRationale)}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label"><span>Hidden Slippage / MEV Bleed</span><span class="status-pill crimson">${s.sandwichSuspectCount} Sandwich</span></div>
      <div class="kpi-value crimson">${fmtUsd(s.totalHiddenBleedUsd)}</div>
      <div class="kpi-sub">${s.bleedToVolumePct.toFixed(3)}% of ${fmtUsd(s.totalVolumeUsd, 0)} vol</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label"><span>Weighted Avg Adverse Drift</span><span class="status-pill amber">Cap ${data.maxAcceptableSlippageBps} bps</span></div>
      <div class="kpi-value amber">${s.weightedAvgSlippageBps.toFixed(1)} bps</div>
      <div class="kpi-sub">Worst single swap: ${s.worstSwapBps.toFixed(1)} bps</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label"><span>Realized PnL</span><span class="status-pill sky">PnL Drag</span></div>
      <div class="kpi-value ${s.realizedPnlUsd >= 0 ? 'emerald' : 'crimson'}">${fmtSignedUsd(s.realizedPnlUsd)}</div>
      <div class="kpi-sub">${
        Math.abs(s.realizedPnlUsd) < 1 && Math.abs(s.unrealizedPnlUsd) < 1
          ? `Unindexed PnL · Bleed ${s.bleedToVolumePct.toFixed(2)}% of vol`
          : `Unrealized ${fmtSignedUsd(s.unrealizedPnlUsd)} · Bleed ${s.bleedImpactOnPnlPct.toFixed(1)}% of PnL`
      }</div>
    </div>
  `;

  renderWalletChart(data.swaps, data.maxAcceptableSlippageBps);
  renderFormulas('wa-formulas', data.formulas);

  document.getElementById('wa-swaps-tbody').innerHTML = data.swaps
    .map((sw) => {
      const flagCls =
        sw.mevFlag === 'SANDWICH_SUSPECT'
          ? 'crimson'
          : sw.mevFlag === 'THIN_POOL_IMPACT'
            ? 'amber'
            : 'emerald';
      return `
      <tr>
        <td>
          <strong>${escapeHtml(sw.pair)}</strong>
          <span class="sub-meta mono">${escapeHtml(sw.isoTimestamp)} · ${shortAddr(sw.txHash)}</span>
        </td>
        <td>
          <span class="status-pill ${sw.kind === 'buy' ? 'emerald' : 'sky'}">${sw.kind.toUpperCase()}</span>
          <span class="sub-meta">${escapeHtml(sw.poolDex)}</span>
        </td>
        <td class="num">${fmtUsd(sw.volumeUsd)}</td>
        <td class="num">${sw.fillPriceUsd.toFixed(5)}<span class="sub-meta">mid ${sw.candleMidPriceUsd.toFixed(5)}</span></td>
        <td class="num ${sw.adverseSlippageBps > data.maxAcceptableSlippageBps ? 'neg' : sw.adverseSlippageBps < 0 ? 'pos' : ''}">${sw.adverseSlippageBps.toFixed(1)} bps</td>
        <td class="num">${sw.estimatedAmmImpactBps.toFixed(1)} bps</td>
        <td class="num ${sw.excessMevGapBps >= 20 ? 'neg' : ''}">${sw.excessMevGapBps.toFixed(1)} bps</td>
        <td class="num ${sw.hiddenBleedUsd > 10 ? 'neg' : ''}">${fmtUsd(sw.hiddenBleedUsd)}</td>
        <td><span class="status-pill ${flagCls}">${escapeHtml(sw.mevFlag)}</span></td>
      </tr>
    `;
    })
    .join('');
}

async function runWalletAuditRequest() {
  const btn = document.getElementById('btn-run-wallet-audit');
  btn.disabled = true;
  btn.textContent = 'Auditing...';
  try {
    const data = await apiJson('/api/wallet-audit', {
      method: 'POST',
      body: JSON.stringify({
        walletAddress: document.getElementById('wa-address').value.trim(),
        maxAcceptableSlippageBps: Number(document.getElementById('wa-max-bps').value),
      }),
    });
    renderWalletAudit(data);
  } catch (err) {
    alert(`Wallet audit error: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Audit Wallet Swaps';
  }
}

/* ==================== TAB 3: ORDER SIZER & RWA RENDERING ==================== */
function renderOrderSizerChart(data) {
  const wrap = document.getElementById('os-chart-container');
  const sc = data.sizingComparison;
  const clips = data.clips;
  const W = 980;
  const H = 220;
  const padL = 68;
  const padR = 24;
  const padT = 22;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const items = [
    { label: 'Single-Shot', bps: sc.singleShotSlippageBps, isSingle: true },
    ...clips.slice(0, 18).map((c) => ({
      label: `#${c.clipIndex} ${c.venue.split(' ')[0]}`,
      bps: c.expectedSlippageBps,
      isSingle: false,
    })),
  ];

  const maxBps = Math.max(sc.maxSlippageBps * 1.4, sc.singleShotSlippageBps * 1.12, 20);
  const yAt = (v) => padT + ((maxBps - v) / maxBps) * plotH;
  const yBase = yAt(0);
  const yCap = yAt(sc.maxSlippageBps);

  const slot = plotW / items.length;
  const barW = Math.min(44, Math.max(12, slot * 0.6));

  const grid = [0, sc.maxSlippageBps, maxBps]
    .map((v) => {
      const y = yAt(v);
      return `
        <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="${v === sc.maxSlippageBps ? '#F59E0B' : '#1C273B'}" stroke-dasharray="${v === sc.maxSlippageBps ? '5 4' : '3 3'}" />
        <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="${v === sc.maxSlippageBps ? '#F59E0B' : '#64748B'}" font-size="10.5" font-family="ui-monospace, monospace">${v.toFixed(0)} bps</text>
      `;
    })
    .join('');

  const bars = items
    .map((item, idx) => {
      const cx = padL + idx * slot + slot / 2;
      const yTop = yAt(item.bps);
      const h = Math.max(3, yBase - yTop);
      const fill = item.isSingle ? '#FF4D6D' : '#00E599';
      return `
        <g>
          <rect x="${(cx - barW / 2).toFixed(1)}" y="${yTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="${fill}" fill-opacity="0.88" />
          <text x="${cx.toFixed(1)}" y="${(yTop - 5).toFixed(1)}" text-anchor="middle" fill="${fill}" font-size="10" font-family="ui-monospace, monospace">${item.bps.toFixed(1)}</text>
          <text x="${cx.toFixed(1)}" y="${H - 12}" text-anchor="middle" fill="#94A3B8" font-size="9.5" font-family="ui-monospace, monospace">${escapeHtml(item.label)}</text>
        </g>
      `;
    })
    .join('');

  wrap.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Single shot vs liquidity-capped split clips">
      ${grid}
      ${bars}
      <text x="${W - padR}" y="${(yCap - 5).toFixed(1)}" text-anchor="end" fill="#F59E0B" font-size="10.5" font-family="ui-monospace, monospace">Max Slippage Cap: ${sc.maxSlippageBps} bps</text>
    </svg>
  `;
}

function renderOrderSizer(data) {
  state.orderSizer = data;
  updateProvenanceHeader(data.dataMode, data.provenanceTrace);

  const sc = data.sizingComparison;
  const rwa = data.rwaSpreadAnalysis;
  const navClips = document.getElementById('nav-badge-clips');
  navClips.textContent = `${sc.splitClipCount} Clips · ${fmtUsd(sc.estimatedSavingsUsd, 0)} Saved`;

  const rwaPanel = document.getElementById('os-rwa-panel');
  if (rwa.applicable) {
    rwaPanel.classList.remove('hidden-rwa');
    const sessionCls = rwa.nyseSessionStatus === 'REGULAR_HOURS' ? 'emerald' : 'amber';
    rwaPanel.innerHTML = `
      <div class="rwa-header">
        <div>
          <h2 class="card-title">RWA Equity Session Spread Monitor — ${escapeHtml(data.token.name)} (${escapeHtml(data.token.symbol)})</h2>
          <p class="card-subtitle">Compares NYSE/NASDAQ reference NAV against live Solana DEX AMM spreads (/rwas/${escapeHtml(data.token.rwaId || '')})</p>
        </div>
        <span class="status-pill ${sessionCls}">${escapeHtml(rwa.nyseSessionStatus)} · ${escapeHtml(rwa.nyseClockEt)}</span>
      </div>
      <div class="rwa-metrics-row">
        <div class="rwa-stat-box">
          <div class="field-label">Reference Equity NAV</div>
          <div class="num" style="font-size:17px;font-weight:700;">${fmtUsd(data.token.referencePriceUsd)}</div>
        </div>
        <div class="rwa-stat-box">
          <div class="field-label">Solana DEX Spot</div>
          <div class="num" style="font-size:17px;font-weight:700;">${fmtUsd(data.token.solanaDexPriceUsd)}</div>
        </div>
        <div class="rwa-stat-box">
          <div class="field-label">Regular vs. Off-Hours Spread</div>
          <div class="num" style="font-size:15px;font-weight:700;">${rwa.regularHoursSpreadBps.toFixed(1)} bps → <span class="warn">${rwa.offHoursSpreadBps.toFixed(1)} bps</span></div>
        </div>
        <div class="rwa-stat-box">
          <div class="field-label">Observed Spread / Depth Factor</div>
          <div class="num" style="font-size:15px;font-weight:700;"><span class="${rwa.currentObservedSpreadBps > 40 ? 'warn' : 'pos'}">${rwa.currentObservedSpreadBps.toFixed(1)} bps</span> · ${(rwa.offHoursLiquidityFactor * 100).toFixed(0)}%</div>
        </div>
      </div>
      ${rwa.spreadWarning ? `<div class="disclaimer-banner" style="margin-top:0;"><span class="disclaimer-tag">OFF-HOURS WARNING</span><span>${escapeHtml(rwa.spreadWarning)}</span></div>` : ''}
    `;
  } else {
    rwaPanel.classList.add('hidden-rwa');
    rwaPanel.innerHTML = '';
  }

  document.getElementById('os-kpis').innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label"><span>Single-Shot Market Order</span><span class="status-pill crimson">${escapeHtml(sc.singleShotVenue)}</span></div>
      <div class="kpi-value crimson">${sc.singleShotSlippageBps.toFixed(1)} bps</div>
      <div class="kpi-sub">Total Drag: ${fmtUsd(sc.singleShotTotalCostUsd)} (Slip ${fmtUsd(sc.singleShotSlippageUsd)} + Fee ${fmtUsd(sc.singleShotFeeUsd)})</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label"><span>Liquidity-Capped Split</span><span class="status-pill emerald">${sc.splitClipCount} Clips</span></div>
      <div class="kpi-value emerald">${sc.splitWeightedSlippageBps.toFixed(1)} bps</div>
      <div class="kpi-sub">Total Drag: ${fmtUsd(sc.splitTotalCostUsd)} (Cap ≤ ${sc.maxSlippageBps} bps/clip)</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label"><span>Slippage Cost Saved</span><span class="status-pill emerald">Jupiter / Multi-DEX</span></div>
      <div class="kpi-value emerald">${fmtUsd(sc.estimatedSavingsUsd)}</div>
      <div class="kpi-sub">${sc.estimatedSavingsBps.toFixed(1)} bps saved on ${fmtUsd(sc.orderSizeUsd, 0)} order</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label"><span>Wire Tx Simulation</span><span class="status-pill ${data.simulation.success ? 'emerald' : 'crimson'}">${escapeHtml(data.simulation.simulationSource)}</span></div>
      <div class="kpi-value sky">${data.transactionBlueprint.byteLength} B</div>
      <div class="kpi-sub">${data.simulation.unitsConsumed.toLocaleString('en-US')} CU · ${data.simulation.estimatedFeeLamports} lamports</div>
    </div>
  `;

  renderOrderSizerChart(data);
  renderFormulas('os-formulas', data.formulas);

  document.getElementById('os-venues-summary').textContent = data.venues
    .map((v) => `${v.venue}: ${fmtUsd(v.reserveUsd, 0)} res (max clip ${fmtUsd(v.maxClipUsdAtCap, 0)})`)
    .join(' · ');

  document.getElementById('os-clips-tbody').innerHTML = data.clips
    .map(
      (c) => `
      <tr>
        <td class="num"><strong>${c.clipIndex}/${c.totalClips}</strong></td>
        <td><strong>${escapeHtml(c.venue)}</strong><span class="sub-meta mono">${shortAddr(c.poolAddress)}</span></td>
        <td class="num">${fmtUsd(c.clipUsd)}</td>
        <td class="num">${fmtUsd(c.poolReserveUsd, 0)}</td>
        <td class="num pos">${c.expectedSlippageBps.toFixed(1)} bps</td>
        <td class="num">${fmtUsd(c.feeUsd)} <span class="sub-meta pos">saved ${fmtUsd(c.savedUsdVsSingleShot)}</span></td>
      </tr>
    `,
    )
    .join('');

  const bp = data.transactionBlueprint;
  const sim = data.simulation;
  document.getElementById('os-tx-inspector').innerHTML = `
    <div class="tx-meta-grid">
      <div class="tx-kv">
        <div class="field-label">Wire Format / MTU</div>
        <div class="mono" style="margin-top:3px;">Version ${escapeHtml(bp.version)} (0x80) · ${bp.byteLength} / ${bp.mtuLimitBytes} B (${bp.withinMtuLimit ? 'OK' : 'OVER'})</div>
      </div>
      <div class="tx-kv">
        <div class="field-label">Fee Payer / Quote Source</div>
        <div class="mono" style="margin-top:3px;">${shortAddr(bp.feePayer)} · ${escapeHtml(bp.jupiterRouteSource)}</div>
      </div>
    </div>
    <div>
      <div class="field-label" style="margin-bottom:4px;">Compiled Instructions (${bp.instructions.length})</div>
      ${bp.instructions
        .map(
          (ix, i) => `
        <div class="tx-kv" style="margin-bottom:5px;">
          <strong class="mono">${i + 1}. ${escapeHtml(ix.programName)}</strong>
          <span class="sub-meta mono">${escapeHtml(ix.summary)}</span>
        </div>
      `,
        )
        .join('')}
    </div>
    <div>
      <div class="field-label" style="margin-bottom:4px;">Serialized VersionedTransaction (Base64)</div>
      <div class="tx-code-box" id="tx-base64-box">${escapeHtml(bp.serializedTxBase64)}</div>
    </div>
    <div>
      <div class="field-label" style="margin-bottom:4px;">simulateTransaction Logs (${escapeHtml(sim.simulationSource)})</div>
      <pre class="tx-logs">${escapeHtml(sim.logs.join('\n'))}</pre>
    </div>
  `;
}

async function runOrderSizerRequest() {
  const btn = document.getElementById('btn-run-order-sizer');
  btn.disabled = true;
  btn.textContent = 'Simulating...';
  try {
    const data = await apiJson('/api/order-sizer', {
      method: 'POST',
      body: JSON.stringify({
        tokenIdOrMint: document.getElementById('os-token').value.trim(),
        orderSizeUsd: Number(document.getElementById('os-order-usd').value),
        maxSlippageBps: Number(document.getElementById('os-max-bps').value),
        sessionOverride: document.getElementById('os-session').value,
        walletPublicKey: state.connectedWallet || undefined,
      }),
    });
    renderOrderSizer(data);
  } catch (err) {
    alert(`Order sizer error: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Compute Split & Simulate';
  }
}

/* ==================== PHANTOM / SOLFLARE INTEGRATION ==================== */
async function connectSolanaWallet() {
  const provider = window.solana || window.solflare;
  const btn = document.getElementById('btn-connect-wallet');
  const lbl = document.getElementById('wallet-btn-label');

  if (!provider || typeof provider.connect !== 'function') {
    const fallback = '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1';
    state.connectedWallet = fallback;
    btn.classList.add('connected');
    lbl.textContent = `Demo Pubkey ${shortAddr(fallback)}`;
    document.getElementById('wa-address').value = fallback;
    alert('No browser wallet extension (Phantom/Solflare) detected. Loaded Demo Pubkey for audit & transaction simulation.');
    return;
  }

  try {
    const resp = await provider.connect();
    const pubkey = resp?.publicKey?.toString?.() || provider.publicKey?.toString?.();
    if (pubkey) {
      state.connectedWallet = pubkey;
      btn.classList.add('connected');
      lbl.textContent = `Connected ${shortAddr(pubkey)}`;
      document.getElementById('wa-address').value = pubkey;
    }
  } catch (err) {
    alert(`Wallet connection cancelled: ${err.message || err}`);
  }
}

async function signClip1WithWallet() {
  const bp = state.orderSizer?.transactionBlueprint;
  if (!bp) return;
  const provider = window.solana || window.solflare;
  if (!provider || typeof provider.signTransaction !== 'function') {
    alert('Phantom / Solflare wallet extension not found in this browser. Base64 VersionedTransaction v0 bytes are ready in the inspector for external signing.');
    return;
  }
  try {
    if (!provider.publicKey) {
      await provider.connect();
    }
    const raw = Uint8Array.from(atob(bp.serializedTxBase64), (c) => c.charCodeAt(0));
    const web3 = window.solanaWeb3;
    if (web3?.VersionedTransaction?.deserialize) {
      const vtx = web3.VersionedTransaction.deserialize(raw);
      const signed = await provider.signTransaction(vtx);
      alert(`Clip 1 signed in wallet (${signed.signatures?.length || 1} signature). Ready for submission (simulation-only mode).`);
    } else {
      alert('Wallet connected! Raw v0 VersionedTransaction wire bytes (' + raw.length + ' B) copied/verified for signing via @solana/web3.js VersionedTransaction.deserialize.');
    }
  } catch (err) {
    alert(`Signing aborted: ${err.message || err}`);
  }
}

/* ==================== LEGAL MODAL & DRAWER ==================== */
async function openLegalModal() {
  const modal = document.getElementById('legal-modal');
  const body = document.getElementById('legal-modal-body');
  modal.classList.remove('hidden');
  modal.setAttribute('aria-hidden', 'false');
  try {
    const legal = await apiJson('/api/legal');
    body.innerHTML = `
      <div class="trace-card">
        <strong>CoinGecko API TOS §6 Cache Policy</strong>
        <p class="sub-meta" style="color:#E2E8F0;">${escapeHtml(legal.tosCompliance.coingeckoTosSection6CachePolicy)}</p>
      </div>
      <div class="trace-card">
        <strong>CoinGecko API TOS §4.1.6 Anti-Proxy Guardrail</strong>
        <p class="sub-meta" style="color:#E2E8F0;">${escapeHtml(legal.tosCompliance.coingeckoTosSection4NoRawProxy)}</p>
      </div>
      <div class="trace-card">
        <strong>TOS §7 End-User Disclosures &amp; Non-Financial-Advice Notice</strong>
        <ul style="margin:6px 0 0;padding-left:18px;color:#CBD5E1;">
          ${legal.tosCompliance.coingeckoTosSection7Disclosures.map((d) => `<li style="margin-bottom:5px;">${escapeHtml(d)}</li>`).join('')}
        </ul>
      </div>
      <div class="trace-card">
        <strong>Required Data Attribution</strong>
        <div class="cg-badges" style="margin-top:8px;">
          ${legal.attribution
            .map(
              (a) =>
                `<a class="cg-badge-link" href="${escapeHtml(a.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(a.text)}</a>`,
            )
            .join('')}
        </div>
      </div>
    `;
  } catch (err) {
    body.innerHTML = `<div class="trace-card neg">Failed to load disclosures: ${escapeHtml(err.message)}</div>`;
  }
}

function closeLegalModal() {
  const modal = document.getElementById('legal-modal');
  modal.classList.add('hidden');
  modal.setAttribute('aria-hidden', 'true');
}

function openProvenanceDrawer() {
  const drawer = document.getElementById('provenance-drawer');
  drawer.classList.remove('hidden');
  drawer.setAttribute('aria-hidden', 'false');
}

function closeProvenanceDrawer() {
  const drawer = document.getElementById('provenance-drawer');
  drawer.classList.add('hidden');
  drawer.setAttribute('aria-hidden', 'true');
}

function switchTab(tabId) {
  state.activeTab = tabId;
  for (const btn of document.querySelectorAll('.nav-tab')) {
    const isMatch = btn.dataset.tab === tabId;
    btn.classList.toggle('active', isMatch);
    btn.setAttribute('aria-selected', String(isMatch));
  }
  for (const panel of document.querySelectorAll('.tab-panel')) {
    panel.classList.toggle('active', panel.id === `panel-${tabId}`);
  }
}

function renderPresetChips(presets) {
  state.presets = presets;

  const waRow = document.getElementById('wa-presets-row');
  waRow.innerHTML = presets.wallets
    .map(
      (w, idx) =>
        `<button type="button" class="preset-chip ${idx === 0 ? 'active' : ''}" data-wallet="${escapeHtml(w.walletAddress)}" title="${escapeHtml(w.description)}">${escapeHtml(w.label)}</button>`,
    )
    .join('');
  waRow.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.preset-chip');
    if (!btn) return;
    for (const c of waRow.querySelectorAll('.preset-chip')) c.classList.remove('active');
    btn.classList.add('active');
    document.getElementById('wa-address').value = btn.dataset.wallet;
    runWalletAuditRequest();
  });

  const osRow = document.getElementById('os-presets-row');
  osRow.innerHTML = presets.tokens
    .map(
      (t, idx) =>
        `<button type="button" class="preset-chip ${idx === 0 ? 'active' : ''}" data-token="${escapeHtml(t.symbol)}">${escapeHtml(t.symbol)}${t.isRwaTokenizedEquity ? ' (RWA)' : ''}</button>`,
    )
    .join('');
  osRow.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.preset-chip');
    if (!btn) return;
    for (const c of osRow.querySelectorAll('.preset-chip')) c.classList.remove('active');
    btn.classList.add('active');
    document.getElementById('os-token').value = btn.dataset.token;
    runOrderSizerRequest();
  });
}

async function initTerminal() {
  injectAttributionBadges();

  for (const tabBtn of document.querySelectorAll('.nav-tab')) {
    tabBtn.addEventListener('click', () => switchTab(tabBtn.dataset.tab));
  }

  document.getElementById('btn-run-backtest').addEventListener('click', runBacktestRequest);
  document.getElementById('btn-run-wallet-audit').addEventListener('click', runWalletAuditRequest);
  document.getElementById('btn-run-order-sizer').addEventListener('click', runOrderSizerRequest);

  document.getElementById('btn-connect-wallet').addEventListener('click', connectSolanaWallet);
  document.getElementById('btn-sign-tx').addEventListener('click', signClip1WithWallet);
  document.getElementById('btn-copy-tx').addEventListener('click', async () => {
    const b64 = state.orderSizer?.transactionBlueprint?.serializedTxBase64;
    if (!b64) return;
    await navigator.clipboard?.writeText(b64).catch(() => {});
    const btn = document.getElementById('btn-copy-tx');
    btn.textContent = 'Copied!';
    setTimeout(() => {
      btn.textContent = 'Copy Base64';
    }, 1200);
  });

  document.getElementById('btn-provenance').addEventListener('click', openProvenanceDrawer);
  for (const el of document.querySelectorAll('[data-close-drawer]')) {
    el.addEventListener('click', closeProvenanceDrawer);
  }

  document.getElementById('btn-legal-modal').addEventListener('click', openLegalModal);
  document.getElementById('btn-footer-legal').addEventListener('click', openLegalModal);
  for (const el of document.querySelectorAll('[data-close-legal]')) {
    el.addEventListener('click', closeLegalModal);
  }

  try {
    const presets = await apiJson('/api/presets');
    renderPresetChips(presets);
  } catch (err) {
    console.error('Failed loading presets:', err);
  }

  await Promise.all([
    runBacktestRequest(),
    runWalletAuditRequest(),
    runOrderSizerRequest(),
  ]);
}

initTerminal();
