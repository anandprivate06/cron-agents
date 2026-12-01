/** Minimal HTML helpers: every interpolated value goes through `esc`. */
export function esc(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const STYLE = `
:root{color-scheme:light dark;--fg:#1b1b1f;--muted:#6b6b76;--bg:#fff;--line:#e4e4e9;--accent:#2b59c3}
@media (prefers-color-scheme:dark){:root{--fg:#e8e8ee;--muted:#9a9aa6;--bg:#141418;--line:#2c2c34;--accent:#7ea2ff}}
*{box-sizing:border-box}body{font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;color:var(--fg);background:var(--bg)}
header{display:flex;gap:1rem;align-items:baseline;padding:.8rem 1.5rem;border-bottom:1px solid var(--line)}
header a.brand{font-weight:700;text-decoration:none;color:var(--fg)}main{padding:1rem 1.5rem;max-width:1200px}
a{color:var(--accent)}table{border-collapse:collapse;width:100%;margin:.5rem 0 1.5rem}
th,td{text-align:left;padding:.4rem .6rem;border-bottom:1px solid var(--line);vertical-align:top}
th{font-weight:600;color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.03em}
.muted{color:var(--muted)}.mono,pre,code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px}
pre{background:color-mix(in srgb,var(--fg) 5%,transparent);padding:.75rem;border-radius:6px;overflow:auto;max-height:480px;white-space:pre-wrap;word-break:break-word}
.badge{display:inline-block;padding:0 .45rem;border-radius:999px;font-size:12px;font-weight:600;border:1px solid currentColor}
.s-success{color:#1a7f37}.s-halted{color:#6b6b76}.s-failed,.s-timeout{color:#cf222e}.s-running,.s-queued{color:#9a6700}.s-cancelled,.s-skipped{color:#8250df}
button{font:inherit;padding:.25rem .7rem;border-radius:6px;border:1px solid var(--line);background:var(--bg);color:var(--fg);cursor:pointer}
button:hover{border-color:var(--accent)}form{display:inline}.lvl-error{color:#cf222e}.lvl-warn{color:#9a6700}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.25rem 1rem}dt{color:var(--muted)}dd{margin:0}
`;

export function page(title: string, body: string, opts: { refreshSeconds?: number } = {}): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${opts.refreshSeconds ? `<meta http-equiv="refresh" content="${opts.refreshSeconds}">` : ""}
<title>${esc(title)} · cron-agents</title><style>${STYLE}</style></head>
<body><header><a class="brand" href="/">cron-agents</a><span class="muted">${esc(title)}</span></header><main>${body}</main></body></html>`;
}

export function badge(status: string): string {
  return `<span class="badge s-${esc(status)}">${esc(status)}</span>`;
}

export function fmtTime(ms: number | null | undefined, tz?: string): string {
  if (ms === null || ms === undefined) return "-";
  const d = new Date(ms);
  try {
    return d.toLocaleString("en-GB", { timeZone: tz ?? "UTC", year: "numeric", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short" });
  } catch {
    return d.toISOString();
  }
}

export function relative(ms: number | null | undefined, now = Date.now()): string {
  if (ms === null || ms === undefined) return "";
  const diff = ms - now;
  const abs = Math.abs(diff);
  const unit = abs < 60_000 ? `${Math.round(abs / 1000)}s` : abs < 3_600_000 ? `${Math.round(abs / 60_000)}m` : abs < 86_400_000 ? `${Math.round(abs / 3_600_000)}h` : `${Math.round(abs / 86_400_000)}d`;
  return diff >= 0 ? `in ${unit}` : `${unit} ago`;
}
