'use strict';
// iv-sonar report: pull numbers from the SonarQube Web API and write an executive report (Thai).
//
// Output (in ./reports/):
//   sonar-report-<YYYY-MM>.json   Inter Vision document spec (always)
//   sonar-report-<YYYY-MM>.md     plain Markdown copy (always)
//   sonar-report-<YYYY-MM>.docx   Inter Vision branded Word file, built with the local
//                                 intervision-docs skill (General template) when it is found
//   sonar-report-<YYYY-MM>.pdf    when --pdf is given and LibreOffice (soffice) is installed
//
// Config (env or a .env file in the current folder):
//   SONAR_URL           default http://localhost:9000 (SSM port-forward)
//   SONAR_REPORT_TOKEN  user token of an account with Browse permission (read-only is enough)
//   IV_DOCS_DIR         optional: folder of the intervision-docs skill (auto-detected otherwise)

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// ---------------- config ----------------
function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

// ---------------- SonarQube API ----------------
function makeApi(baseUrl, token) {
  const auth = 'Basic ' + Buffer.from(`${token}:`).toString('base64');
  return async function api(pathname, params = {}) {
    const url = new URL(pathname, baseUrl);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    let res;
    try {
      res = await fetch(url, { headers: { Authorization: auth, Accept: 'application/json' } });
    } catch (e) {
      throw new Error(`cannot reach ${baseUrl} (${e.cause ? e.cause.code || e.cause.message : e.message}). Is the SSM port-forward running?`);
    }
    if (res.status === 401) throw new Error('401 Unauthorized: SONAR_REPORT_TOKEN is wrong or expired (it must be a USER token, not an analysis token)');
    if (res.status === 403) throw new Error(`403 Forbidden on ${pathname}: the token's user needs Browse permission on the projects`);
    if (!res.ok) throw new Error(`${res.status} on ${pathname}: ${(await res.text()).slice(0, 300)}`);
    return res.json();
  };
}

const METRICS = [
  'alert_status',
  'ncloc',
  'coverage',
  'duplicated_lines_density',
  'software_quality_reliability_issues',
  'software_quality_security_issues',
  'software_quality_maintainability_issues',
  'security_hotspots',
  'reliability_rating',
  'security_rating',
  'sqale_rating',
];
const TREND_METRICS = [
  'coverage',
  'software_quality_reliability_issues',
  'software_quality_security_issues',
  'software_quality_maintainability_issues',
];

const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
const parseDate = (s) => new Date(String(s).replace(/([+-]\d\d)(\d\d)$/, '$1:$2'));
const ymd = (d) => {
  const t = new Date(d.getTime() + 7 * 3600e3); // Asia/Bangkok
  return t.toISOString().slice(0, 10);
};

async function collect(api, period, only) {
  const projects = [];
  for (let page = 1; ; page++) {
    const r = await api('/api/components/search', { qualifiers: 'TRK', ps: 500, p: page });
    projects.push(...r.components.map((c) => ({ key: c.key, name: c.name })));
    if (projects.length >= r.paging.total || r.components.length === 0) break;
  }
  if (only && only.length) {
    const want = only.map((s) => s.toLowerCase());
    const missing = want.filter((w) => !projects.some((p) => p.key.toLowerCase() === w || p.name.toLowerCase() === w));
    if (missing.length) {
      throw new Error(`project not found: ${missing.join(', ')}\n  available: ${projects.map((p) => p.key).join(', ')}`);
    }
    projects.splice(0, projects.length, ...projects.filter((p) => want.includes(p.key.toLowerCase()) || want.includes(p.name.toLowerCase())));
  }

  const out = [];
  for (const p of projects) {
    const [measures, gate, analyses, history, high] = await Promise.all([
      api('/api/measures/component', { component: p.key, metricKeys: METRICS.join(',') }),
      api('/api/qualitygates/project_status', { projectKey: p.key }),
      api('/api/project_analyses/search', { project: p.key, ps: 500 }),
      api('/api/measures/search_history', { component: p.key, metrics: TREND_METRICS.join(','), ps: 1000 }),
      api('/api/issues/search', {
        components: p.key,
        resolved: 'false',
        impactSeverities: 'BLOCKER,HIGH',
        s: 'SEVERITY',
        asc: 'false',
        ps: 5,
        additionalFields: '_all',
      }),
    ]);

    const m = {};
    for (const x of measures.component.measures || []) m[x.metric] = x.value;

    // Trend inside the period: baseline = last analysis on/before period start (else first in period),
    // end = last analysis on/before period end.
    const trend = {};
    for (const h of history.measures || []) {
      const pts = (h.history || [])
        .filter((x) => x.value !== undefined)
        .map((x) => ({ d: parseDate(x.date), v: num(x.value) }))
        .filter((x) => x.d <= period.end);
      const before = pts.filter((x) => x.d < period.start);
      const inPeriod = pts.filter((x) => x.d >= period.start);
      const start = before.length ? before[before.length - 1] : inPeriod[0];
      const end = pts[pts.length - 1];
      trend[h.metric] = start && end ? { start: start.v, end: end.v, fromBaseline: before.length > 0 } : null;
    }

    const allAnalyses = (analyses.analyses || []).map((a) => ({ d: parseDate(a.date), version: a.projectVersion }));
    const inPeriodScans = allAnalyses.filter((a) => a.d >= period.start && a.d <= period.end).length;
    const last = allAnalyses[0] || null;
    const first = allAnalyses[allAnalyses.length - 1] || null;

    out.push({
      ...p,
      m,
      gate: gate.projectStatus,
      trend,
      lastScan: last ? ymd(last.d) : null,
      firstScan: first ? ymd(first.d) : null,
      version: last ? last.version : null,
      scansInPeriod: inPeriodScans,
      highTotal: high.paging ? high.paging.total : high.total || 0,
      highTop: (high.issues || []).map((i) => ({
        severity: worstImpact(i),
        quality: (i.impacts || []).map((x) => x.softwareQuality).join(', '),
        file: (i.component || '').split(':').slice(1).join(':'),
        line: i.line || (i.textRange && i.textRange.startLine) || '',
        message: i.message,
      })),
    });
  }
  return out;
}

function worstImpact(issue) {
  const order = ['BLOCKER', 'HIGH', 'MEDIUM', 'LOW', 'INFO'];
  const sev = (issue.impacts || []).map((x) => x.severity).sort((a, b) => order.indexOf(a) - order.indexOf(b));
  return sev[0] || issue.severity || '';
}

// ---------------- formatting ----------------
const TH_MONTH = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];
const pct = (v) => (v === null || v === undefined || Number.isNaN(v) ? '–' : `${Number(v).toFixed(1)}%`);
const int = (v) => (v === null || v === undefined || Number.isNaN(v) ? '–' : String(Math.round(v)));
const rating = (v) => (v === null || v === undefined ? '–' : 'ABCDE'[Math.max(0, Math.min(4, Math.round(Number(v)) - 1))]);
const delta = (t, fmt, betterWhenUp) => {
  if (!t) return '–';
  const d = t.end - t.start;
  const arrow = Math.abs(d) < 1e-9 ? '→' : d > 0 ? '↑' : '↓';
  const good = Math.abs(d) < 1e-9 ? '' : (d > 0) === betterWhenUp ? ' (ดีขึ้น)' : ' (แย่ลง)';
  return `${fmt(t.start)} ${arrow} ${fmt(t.end)}${good}`;
};
const SEV_TH = { BLOCKER: 'Blocker', HIGH: 'High' };
const QUALITY_TH = { RELIABILITY: 'ความเสถียร', SECURITY: 'ความปลอดภัย', MAINTAINABILITY: 'การดูแลรักษา' };
const METRIC_TH = {
  new_coverage: 'Coverage ของโค้ดใหม่',
  coverage: 'Coverage',
  new_duplicated_lines_density: 'โค้ดซ้ำในโค้ดใหม่',
  duplicated_lines_density: 'โค้ดซ้ำ',
  new_software_quality_blocker_issues: 'Issue ระดับ Blocker ในโค้ดใหม่',
  new_software_quality_high_issues: 'Issue ระดับ High ในโค้ดใหม่',
  new_blocker_violations: 'Issue ระดับ Blocker ในโค้ดใหม่',
  new_critical_violations: 'Issue ระดับ Critical ในโค้ดใหม่',
  new_reliability_rating: 'Reliability rating ของโค้ดใหม่',
  new_security_rating: 'Security rating ของโค้ดใหม่',
  new_maintainability_rating: 'Maintainability rating ของโค้ดใหม่',
  new_security_hotspots_reviewed: 'Hotspot ที่รีวิวแล้วในโค้ดใหม่',
};
const isPct = (metric) => /coverage|density|reviewed/.test(metric);

function failingConditions(gate) {
  return (gate.conditions || [])
    .filter((c) => c.status === 'ERROR')
    .map((c) => {
      const name = METRIC_TH[c.metricKey] || c.metricKey;
      const f = isPct(c.metricKey) ? pct : int;
      const op = c.comparator === 'LT' ? 'ต้องไม่ต่ำกว่า' : 'ต้องไม่เกิน';
      return `${name} = ${f(num(c.actualValue))} (${op} ${f(num(c.errorThreshold))})`;
    });
}

function buildSpec(data, opts) {
  const { period, monthLabel, generatedOn } = opts;
  const total = data.length;
  const passed = data.filter((p) => p.gate.status === 'OK').length;
  const failed = data.filter((p) => p.gate.status === 'ERROR');
  const noScan = data.filter((p) => !p.lastScan);
  const totalLoc = data.reduce((s, p) => s + (num(p.m.ncloc) || 0), 0);
  const covered = data.filter((p) => num(p.m.coverage) !== null && num(p.m.ncloc));
  const wCov = covered.length
    ? covered.reduce((s, p) => s + num(p.m.coverage) * num(p.m.ncloc), 0) / covered.reduce((s, p) => s + num(p.m.ncloc), 0)
    : null;
  const highTotal = data.reduce((s, p) => s + p.highTotal, 0);
  const sum = (k) => data.reduce((s, p) => s + (num(p.m[k]) || 0), 0);
  const earliest = data.map((p) => p.firstScan).filter(Boolean).sort()[0];

  const covUp = data.filter((p) => p.trend.coverage && p.trend.coverage.end > p.trend.coverage.start).length;
  const covDown = data.filter((p) => p.trend.coverage && p.trend.coverage.end < p.trend.coverage.start).length;

  const summary = [
    `**Quality Gate ผ่าน ${passed} จาก ${total} โปรเจกต์**${failed.length ? ` — ไม่ผ่าน: ${failed.map((p) => p.name).join(', ')}` : ''}`,
    `**Test coverage รวม ${pct(wCov)}** (ถ่วงน้ำหนักตามจำนวนบรรทัดโค้ด ${totalLoc.toLocaleString('en-US')} บรรทัด) เกณฑ์บริษัทสำหรับโค้ดใหม่คือ 70%`,
    `**Issue ร้ายแรง (Blocker/High) ค้าง ${highTotal} รายการ** ควรแก้ก่อนส่งมอบ`,
    `Issue ทั้งหมดที่ค้าง: ความเสถียร ${int(sum('software_quality_reliability_issues'))} · ความปลอดภัย ${int(sum('software_quality_security_issues'))} · การดูแลรักษา ${int(sum('software_quality_maintainability_issues'))}`,
  ];
  if (covUp || covDown) summary.push(`แนวโน้มเดือนนี้: coverage ดีขึ้น ${covUp} โปรเจกต์ แย่ลง ${covDown} โปรเจกต์`);
  if (noScan.length) summary.push(`ยังไม่มีผล scan: ${noScan.map((p) => p.name).join(', ')}`);

  const gateCell = (p) =>
    p.gate.status === 'OK' ? { status: 'done', text: 'ผ่าน' } : p.gate.status === 'ERROR' ? { status: 'pending', text: 'ไม่ผ่าน' } : { status: 'pending', text: 'ไม่มีข้อมูล' };

  const body = [
    { h1: 'สรุปสำหรับผู้บริหาร' },
    { bullets: summary },
    { h1: 'ภาพรวมรายโปรเจกต์' },
    {
      table: {
        headers: ['โปรเจกต์', 'Quality Gate', 'Coverage', 'ความเสถียร', 'ความปลอดภัย', 'ดูแลรักษา', 'โค้ดซ้ำ', 'Scan ล่าสุด'],
        widths: [25, 11, 12, 11, 11, 10, 8, 12],
        rows: data.map((p) => [
          { bold: p.name },
          gateCell(p),
          pct(num(p.m.coverage)),
          `${int(num(p.m.software_quality_reliability_issues))} (${rating(p.m.reliability_rating)})`,
          `${int(num(p.m.software_quality_security_issues))} (${rating(p.m.security_rating)})`,
          `${int(num(p.m.software_quality_maintainability_issues))} (${rating(p.m.sqale_rating)})`,
          pct(num(p.m.duplicated_lines_density)),
          p.lastScan || '–',
        ]),
      },
    },
    'ตัวเลขในคอลัมน์ความเสถียร ความปลอดภัย และดูแลรักษา คือจำนวน issue ที่ค้าง ส่วนตัวอักษรในวงเล็บคือเกรด A (ดีที่สุด) ถึง E',
    { h1: `แนวโน้มเดือน${monthLabel}` },
    {
      table: {
        headers: ['โปรเจกต์', 'Coverage', 'Issue ความเสถียร', 'Issue ความปลอดภัย', 'Scan ในเดือน'],
        widths: [26, 24, 20, 20, 10],
        rows: data.map((p) => [
          { bold: p.name },
          delta(p.trend.coverage, pct, true),
          delta(p.trend.software_quality_reliability_issues, int, false),
          delta(p.trend.software_quality_security_issues, int, false),
          String(p.scansInPeriod),
        ]),
      },
    },
    'ค่าเริ่มต้นคือผล scan ครั้งล่าสุดก่อนเริ่มเดือน (ถ้าไม่มี ใช้ scan แรกในเดือน) ค่าปลายคือผล scan ล่าสุดในช่วงรายงาน',
  ];

  if (failed.length) {
    body.push({ h1: 'โปรเจกต์ที่ Quality Gate ไม่ผ่าน' });
    body.push({ kv: failed.map((p) => [p.name, failingConditions(p.gate).length ? failingConditions(p.gate) : ['ไม่ผ่านเงื่อนไข (ดูรายละเอียดใน SonarQube)']]), labelWidth: 0.3 });
  }

  const withHigh = data.filter((p) => p.highTotal > 0);
  body.push({ h1: 'Issue ร้ายแรงที่ค้าง (Blocker / High)' });
  if (!withHigh.length) body.push('ไม่มี issue ระดับ Blocker หรือ High ค้างอยู่');
  for (const p of withHigh) {
    body.push({ h2: `${p.name} — ${p.highTotal} รายการ${p.highTotal > p.highTop.length ? ` (แสดง ${p.highTop.length} รายการแรก)` : ''}` });
    body.push({
      table: {
        headers: ['ระดับ', 'ด้าน', 'ไฟล์', 'รายละเอียด'],
        widths: [10, 14, 30, 46],
        rows: p.highTop.map((i) => [
          SEV_TH[i.severity] || i.severity,
          i.quality.split(', ').map((q) => QUALITY_TH[q] || q).join(', '),
          `${i.file}${i.line ? `:${i.line}` : ''}`,
          i.message,
        ]),
      },
    });
  }

  body.push({ h1: 'ขอบเขตและข้อจำกัดของรายงาน' });
  body.push({
    bullets: [
      `ช่วงรายงาน: ${ymd(period.start)} ถึง ${ymd(period.end)} · ดึงข้อมูลเมื่อ ${generatedOn}`,
      `โปรเจกต์ที่ครอบคลุม (${total}): ${data.map((p) => p.name).join(', ') || '–'}`,
      'วิเคราะห์เฉพาะ branch main ที่ merge แล้ว (SonarQube Community Build เก็บผลได้ branch เดียวต่อโปรเจกต์ ไม่มีผลของ PR หรือ branch อื่น)',
      'Coverage มาจาก unit test ที่รันใน pipeline ถ้า test บางตัว fail ตัวเลขอาจต่ำกว่าความจริง',
      `ข้อมูลย้อนหลังมีตั้งแต่ ${earliest || '–'} (เซิร์ฟเวอร์ SonarQube ถูกติดตั้งใหม่เมื่อ 2026-12-15 ประวัติก่อนหน้านั้นไม่ได้ย้ายมา)`,
      'Quality Gate ของบริษัท (IV Way) วัดเฉพาะโค้ดใหม่: coverage ≥ 70%, โค้ดซ้ำ < 3%, ไม่มี issue ระดับ Blocker/High',
    ],
  });
  body.push({ h2: 'ความหมายของตัวชี้วัด' });
  body.push({
    kv: [
      ['Quality Gate', 'เกณฑ์ผ่าน/ไม่ผ่านอัตโนมัติของแต่ละโปรเจกต์ ตามเงื่อนไข IV Way'],
      ['Coverage', 'สัดส่วนของโค้ดที่ถูกทดสอบด้วย unit test'],
      ['ความเสถียร (Reliability)', 'จุดที่น่าจะทำให้ระบบทำงานผิดหรือล่ม (bug)'],
      ['ความปลอดภัย (Security)', 'ช่องโหว่ที่อาจถูกโจมตีได้'],
      ['การดูแลรักษา (Maintainability)', 'โค้ดที่อ่านยาก ซับซ้อน หรือแก้ไขยากในอนาคต (code smell)'],
      ['โค้ดซ้ำ (Duplication)', 'สัดส่วนบรรทัดที่คัดลอกซ้ำกัน ทำให้แก้ไขหลายจุด'],
    ],
    labelWidth: 0.32,
  });

  return {
    lang: 'th',
    meta: {
      title: `รายงานคุณภาพโค้ด ประจำเดือน${monthLabel}`,
      subtitle: opts.selected ? `สรุปผลวิเคราะห์จาก SonarQube: ${data.map((p) => p.name).join(', ')}` : 'สรุปผลวิเคราะห์จาก SonarQube ทุกโปรเจกต์',
      category: 'รายงาน · ฝ่ายพัฒนาระบบ',
      author: opts.author,
      date: generatedOn,
      classification: 'Internal',
    },
    body,
  };
}

// ---------------- Markdown copy ----------------
function cellText(c) {
  if (c === null || c === undefined) return '';
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.join('; ');
  return c.bold || c.text || (c.lines || []).join(' / ') || '';
}
function toMarkdown(spec) {
  const out = [`# ${spec.meta.title}`, '', `_${spec.meta.subtitle} · ${spec.meta.date}_`, ''];
  for (const b of spec.body) {
    if (typeof b === 'string') out.push(b, '');
    else if (b.h1) out.push(`## ${b.h1}`, '');
    else if (b.h2) out.push(`### ${b.h2}`, '');
    else if (b.bullets) out.push(...b.bullets.map((x) => `- ${x}`), '');
    else if (b.kv) out.push(...b.kv.map(([k, v]) => `- **${k}**: ${Array.isArray(v) ? v.join('; ') : v}`), '');
    else if (b.table) {
      const t = b.table;
      out.push(`| ${t.headers.join(' | ')} |`, `|${t.headers.map(() => '---').join('|')}|`);
      for (const r of t.rows) out.push(`| ${r.map((c) => cellText(c).replace(/\|/g, '\\|')).join(' | ')} |`);
      out.push('');
    }
  }
  return out.join('\n');
}

// ---------------- Word build via the local intervision-docs skill ----------------
function findBuilder() {
  const want = path.join('templates', 'general', 'scripts', 'build_general.js');
  if (process.env.IV_DOCS_DIR) {
    const f = path.join(process.env.IV_DOCS_DIR, want);
    return fs.existsSync(f) ? f : null;
  }
  const roots = [path.join(os.homedir(), 'Library', 'Application Support', 'Claude'), path.join(os.homedir(), '.claude')];
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 9) return;
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (!e.isDirectory() || e.name === 'node_modules' || e.name.startsWith('.git')) continue;
      const full = path.join(dir, e.name);
      if (e.name === 'intervision-docs') {
        const f = path.join(full, want);
        if (fs.existsSync(f)) found.push({ f, t: fs.statSync(f).mtimeMs });
        continue;
      }
      walk(full, depth + 1);
    }
  };
  for (const r of roots) if (fs.existsSync(r)) walk(r, 0);
  found.sort((a, b) => b.t - a.t);
  return found.length ? found[0].f : null;
}

function buildDocx(specFile, docxFile) {
  const builder = findBuilder();
  if (!builder) return { ok: false, why: 'intervision-docs skill not found (set IV_DOCS_DIR to its folder)' };
  let nodePath;
  try {
    // walk up from docx's entry file to the node_modules folder that holds it
    let dir = path.dirname(require.resolve('docx'));
    while (path.basename(dir) !== 'node_modules' && path.dirname(dir) !== dir) dir = path.dirname(dir);
    nodePath = dir;
  } catch {
    return { ok: false, why: 'npm package "docx" missing (run via npx, or npm install in iv-sonarqube)' };
  }
  const r = spawnSync(process.execPath, [builder, specFile, docxFile], {
    env: { ...process.env, NODE_PATH: [nodePath, process.env.NODE_PATH].filter(Boolean).join(path.delimiter) },
    encoding: 'utf8',
  });
  if (r.status !== 0) return { ok: false, why: (r.stderr || r.stdout || '').trim().split('\n').slice(-3).join(' | ') };
  return { ok: true, builder };
}

// The template footer is a 2-column table. Long Thai lines wrap or drift in
// Pages / narrow viewers, so rebuild it as 3 plain lines with a right tab stop:
//   company ............................ classification
//   address ............................ page X of Y
//   phone · email
async function tidyFooter(docxFile) {
  const JSZip = require('jszip');
  const zip = await JSZip.loadAsync(fs.readFileSync(docxFile));
  const names = Object.keys(zip.files).filter((n) => /^word\/footer\d*\.xml$/.test(n));
  let changed = 0;
  for (const name of names) {
    const xml = await zip.file(name).async('string');
    if (!xml.includes('<w:tbl>')) continue;
    const open = xml.match(/^[\s\S]*?<w:ftr[^>]*>/);
    const texts = [...xml.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g)].map((m) => m[1]);
    const pageIdx = texts.findIndex((t) => /^(หน้า|Page)$/.test(t.trim()));
    if (!open || texts.length < 5 || pageIdx < 4) continue;
    const [company, address, contact] = texts;
    const classification = texts[pageIdx - 1];
    const pageWord = texts[pageIdx].trim();
    const ofWord = (texts[pageIdx + 1] || ' / ').trim();
    const width = (xml.match(/<w:tblW [^>]*w:w="(\d+)"/) || [])[1] || '9638';
    const border = (xml.match(/<w:top w:val="single" w:color="([0-9A-Fa-f]{6})"/) || [])[1] || 'D5DAE6';
    const run = (t, rpr = '') => `<w:r>${rpr ? `<w:rPr>${rpr}</w:rPr>` : ''}<w:t xml:space="preserve">${t}</w:t></w:r>`;
    const field = (code) =>
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve">${code}</w:instrText></w:r>` +
      `<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`;
    const tab = `<w:tabs><w:tab w:val="right" w:pos="${width}"/></w:tabs>`;
    const pPr = (extra = '') => `<w:pPr><w:pStyle w:val="FooterText"/>${extra}${tab}<w:spacing w:before="0" w:after="20"/></w:pPr>`;
    const bold = '<w:b/><w:bCs/><w:color w:val="12203D"/>';
    const body =
      `<w:p>${pPr(`<w:pBdr><w:top w:val="single" w:sz="6" w:space="4" w:color="${border}"/></w:pBdr>`)}` +
      `${run(company, bold)}<w:r><w:tab/></w:r>${run(classification, bold)}</w:p>` +
      `<w:p>${pPr()}${run(address)}<w:r><w:tab/></w:r>${run(pageWord + ' ')}${field('PAGE')}${run(' ' + ofWord + ' ')}${field('NUMPAGES')}</w:p>` +
      `<w:p>${pPr()}${run(contact)}</w:p>`;
    zip.file(name, `${open[0]}${body}</w:ftr>`);
    changed++;
  }
  if (changed) fs.writeFileSync(docxFile, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  return changed;
}

function buildPdf(docxFile) {
  const soffice = ['soffice', '/Applications/LibreOffice.app/Contents/MacOS/soffice'].find(
    (b) => spawnSync(b, ['--version'], { encoding: 'utf8' }).status === 0,
  );
  if (!soffice) return { ok: false, why: 'LibreOffice not installed (brew install --cask libreoffice), or open the .docx in Word and Save as PDF' };
  const r = spawnSync(soffice, ['--headless', '--convert-to', 'pdf', '--outdir', path.dirname(docxFile), docxFile], { encoding: 'utf8' });
  return r.status === 0 ? { ok: true } : { ok: false, why: (r.stderr || '').trim() };
}

// ---------------- entry ----------------
async function report(opts) {
  loadDotEnv(path.resolve('.env'));
  const baseUrl = (opts.url || process.env.SONAR_URL || 'http://localhost:9000').replace(/\/+$/, '') + '/';
  const token = process.env.SONAR_REPORT_TOKEN;
  if (!token) {
    throw new Error('SONAR_REPORT_TOKEN missing. Put it in .env in this folder:\n  SONAR_REPORT_TOKEN=squ_xxx\n(SonarQube > My Account > Security > User token)');
  }

  const now = new Date();
  const month = opts.month || ymd(now).slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error('--month must be YYYY-MM');
  const [y, mo] = month.split('-').map(Number);
  const start = new Date(Date.UTC(y, mo - 1, 1) - 7 * 3600e3); // 00:00 Bangkok
  const monthEnd = new Date(Date.UTC(y, mo, 1) - 7 * 3600e3 - 1);
  const period = { start, end: monthEnd < now ? monthEnd : now };
  if (period.start > now) throw new Error(`${month} is in the future`);
  const monthLabel = `${TH_MONTH[mo - 1]} ${y + 543}`;

  const api = makeApi(baseUrl, token);
  const status = await api('/api/system/status');
  console.log(`SonarQube ${status.version} at ${baseUrl} (${status.status})`);

  if (opts.list) {
    const rows = [];
    for (let page = 1; ; page++) {
      const r = await api('/api/components/search', { qualifiers: 'TRK', ps: 500, p: page });
      rows.push(...r.components);
      if (rows.length >= r.paging.total || r.components.length === 0) break;
    }
    rows.sort((a, b) => a.key.localeCompare(b.key));
    console.log(`\n${'KEY'.padEnd(40)} NAME`);
    for (const c of rows) console.log(`${c.key.padEnd(40)} ${c.name}`);
    console.log(`\n${rows.length} project(s). Use: report --project <KEY>[,<KEY>...]`);
    return;
  }
  const only = [].concat(opts.project || []).flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter(Boolean);
  const data = await collect(api, period, only);
  console.log(`projects: ${data.length}`);
  data.sort((a, b) => a.name.localeCompare(b.name));

  const generatedOn = ymd(now);
  const spec = buildSpec(data, { period, monthLabel, generatedOn, selected: only.length > 0, author: opts.author || process.env.REPORT_AUTHOR || 'ฝ่ายพัฒนาระบบ' });

  const outDir = path.resolve(opts.out || 'reports');
  fs.mkdirSync(outDir, { recursive: true });
  const suffix = only.length === 0 ? '' : '-' + (data.length <= 3 ? data.map((p) => p.key).join('_') : `${data.length}-projects`).replace(/[^A-Za-z0-9._-]+/g, '-');
  const base = path.join(outDir, `sonar-report-${month}${suffix}`);
  fs.writeFileSync(`${base}.json`, JSON.stringify(spec, null, 2));
  fs.writeFileSync(`${base}.md`, toMarkdown(spec));
  console.log(`  write  ${path.relative(process.cwd(), base)}.json  (document spec)`);
  console.log(`  write  ${path.relative(process.cwd(), base)}.md`);

  const d = buildDocx(`${base}.json`, `${base}.docx`);
  if (d.ok) {
    try {
      await tidyFooter(`${base}.docx`);
    } catch (e) {
      console.log(`  note   footer left as template (${e.message})`);
    }
  }
  if (d.ok) console.log(`  write  ${path.relative(process.cwd(), base)}.docx  (Inter Vision template)`);
  else console.log(`  skip   .docx: ${d.why}`);

  if (opts.pdf && d.ok) {
    const p = buildPdf(`${base}.docx`);
    console.log(p.ok ? `  write  ${path.relative(process.cwd(), base)}.pdf` : `  skip   .pdf: ${p.why}`);
  }
}

module.exports = { report, buildSpec, toMarkdown, collect, makeApi };
