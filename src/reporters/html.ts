import type { AuditReport } from '../types.js';

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderAuditHtml(report: AuditReport): string {
  const s = report.summary;
  const maxAmp = s.maxEffectiveAttempts === null ? 'UNBOUNDED' : `${s.maxEffectiveAttempts}x`;

  const chainRows = report.chains
    .map((c) => {
      const chainBadges = c.nodes
        .map(
          (n) =>
            `<span class="node">${escapeHtml(n.library)} <b>(${n.attempts ?? '∞'})</b></span>`
        )
        .join(' <span class="arrow">→</span> ');
      return `<tr>
        <td><code>${escapeHtml(c.rootFunction)}</code></td>
        <td><code>${escapeHtml(c.rootFile)}:${c.rootLine}</code></td>
        <td>${chainBadges}</td>
        <td><span class="badge ${c.effectiveAttempts && c.effectiveAttempts >= 6 ? 'crit' : 'high'}">${c.effectiveAttempts ?? '∞'}x</span></td>
        <td>${c.timeoutInversion ? '<span class="badge high">YES</span>' : 'No'}</td>
      </tr>`;
    })
    .join('\n');

  const findingCards = report.findings
    .map(
      (f) => `<article class="finding" data-sev="${f.severity}">
        <header>
          <span class="badge ${f.severity}">${f.severity.toUpperCase()}</span>
          <code>${f.ruleId}</code>
          <strong>${escapeHtml(f.title)}</strong>
          <span class="loc">${escapeHtml(f.file)}:${f.line} (${escapeHtml(f.functionName)})</span>
        </header>
        <p>${escapeHtml(f.message)}</p>
        <p class="fix"><strong>Remediation:</strong> ${escapeHtml(f.remediation)}</p>
        ${
          f.snippet
            ? `<pre><code>${escapeHtml(f.snippet)}</code></pre>`
            : ''
        }
        ${
          f.patch
            ? `<div class="diff"><strong>Auto-Patch:</strong> <code>${escapeHtml(f.patch.before)}</code> → <code>${escapeHtml(f.patch.after)}</code></div>`
            : ''
        }
      </article>`
    )
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>RetryGuard Audit Report</title>
  <style>
    :root { --bg:#0b1120; --card:#111827; --border:#1f2937; --text:#e5e7eb; --muted:#9ca3af; --crit:#ef4444; --high:#f97316; --med:#eab308; --low:#38bdf8; --ok:#10b981; }
    * { box-sizing: border-box; }
    body { margin:0; font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif; background:var(--bg); color:var(--text); padding:28px; line-height:1.5; }
    .wrap { max-width: 1120px; margin: 0 auto; }
    h1 { margin:0 0 6px; font-size:26px; }
    .sub { color:var(--muted); margin-bottom:22px; font-size:14px; }
    .grid { display:grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap:12px; margin-bottom:24px; }
    .kpi { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:14px 16px; }
    .kpi .label { color:var(--muted); font-size:12px; text-transform:uppercase; letter-spacing:.05em; }
    .kpi .val { font-size:24px; font-weight:700; margin-top:4px; }
    .pass { color:var(--ok); } .fail { color:var(--crit); }
    section { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:18px; margin-bottom:20px; }
    h2 { margin:0 0 12px; font-size:17px; }
    table { width:100%; border-collapse:collapse; font-size:13px; }
    th, td { text-align:left; padding:10px 8px; border-bottom:1px solid var(--border); vertical-align:top; }
    th { color:var(--muted); font-weight:600; }
    .node { display:inline-block; background:#1e293b; border:1px solid #334155; padding:2px 8px; border-radius:6px; font-size:12px; }
    .arrow { color:var(--muted); margin:0 4px; }
    .badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:11px; font-weight:700; }
    .badge.critical, .badge.crit { background:rgba(239,68,68,.18); color:#fca5a5; }
    .badge.high { background:rgba(249,115,22,.18); color:#fdba74; }
    .badge.medium { background:rgba(234,179,8,.18); color:#fde047; }
    .badge.low { background:rgba(56,189,248,.18); color:#7dd3fc; }
    .filters { display:flex; gap:8px; margin-bottom:14px; flex-wrap:wrap; }
    .filters button { background:#1e293b; color:var(--text); border:1px solid #334155; border-radius:6px; padding:6px 12px; cursor:pointer; font-size:12px; }
    .filters button.active { border-color:var(--low); color:var(--low); }
    .finding { border:1px solid var(--border); border-radius:10px; padding:14px; margin-bottom:12px; background:#0f172a; }
    .finding header { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-bottom:8px; }
    .loc { color:var(--muted); font-size:12px; margin-left:auto; }
    pre { background:#020617; border:1px solid #1e293b; border-radius:8px; padding:10px 12px; overflow:auto; font-size:12px; margin:8px 0 0; }
    .fix { color:#cbd5e1; font-size:13px; margin:6px 0 0; }
    .diff { margin-top:8px; font-size:12px; background:rgba(16,185,129,.08); border:1px solid rgba(16,185,129,.25); padding:8px 10px; border-radius:6px; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>RetryGuard Audit Report</h1>
    <div class="sub">Target: <code>${escapeHtml(report.targetDir)}</code> · Generated ${escapeHtml(report.generatedAt)}</div>
    <div class="grid">
      <div class="kpi"><div class="label">Gate Status</div><div class="val ${s.passed ? 'pass' : 'fail'}">${s.passed ? 'PASS' : 'FAIL'}</div></div>
      <div class="kpi"><div class="label">Resilience Score</div><div class="val">${s.resilienceScore}/100</div></div>
      <div class="kpi"><div class="label">Max Amplification</div><div class="val">${escapeHtml(maxAmp)}</div></div>
      <div class="kpi"><div class="label">Files Scanned</div><div class="val">${s.filesScanned}</div></div>
      <div class="kpi"><div class="label">Total Findings</div><div class="val">${s.totalFindings}</div></div>
    </div>

    ${
      report.chains.length > 0
        ? `<section>
      <h2>Compound Retry Amplification Chains</h2>
      <table>
        <thead><tr><th>Function</th><th>Location</th><th>Chain</th><th>Effective</th><th>Timeout Inversion</th></tr></thead>
        <tbody>${chainRows}</tbody>
      </table>
    </section>`
        : ''
    }

    <section>
      <h2>Findings (${s.totalFindings})</h2>
      <div class="filters">
        <button class="active" data-filter="all">All (${s.totalFindings})</button>
        <button data-filter="critical">Critical (${s.bySeverity.critical})</button>
        <button data-filter="high">High (${s.bySeverity.high})</button>
        <button data-filter="medium">Medium (${s.bySeverity.medium})</button>
        <button data-filter="low">Low (${s.bySeverity.low})</button>
      </div>
      ${findingCards || '<p>No findings detected.</p>'}
    </section>
  </div>
  <script>
    const btns = document.querySelectorAll('.filters button');
    const cards = document.querySelectorAll('.finding');
    for (const btn of btns) {
      btn.addEventListener('click', () => {
        for (const b of btns) b.classList.remove('active');
        btn.classList.add('active');
        const filter = btn.getAttribute('data-filter');
        for (const card of cards) {
          const sev = card.getAttribute('data-sev');
          card.style.display = filter === 'all' || sev === filter ? 'block' : 'none';
        }
      });
    }
  </script>
</body>
</html>`;
}
