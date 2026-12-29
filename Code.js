/**
 * HRMS  -  Code.gs  (everything the web app runs on the server)
 *
 *  PROJECT FILES
 *    Code.gs       this file
 *    Setup.gs      System tab, database setup, triggers, tracker sync, permissions, test data
 *    Index.html    the HRMS app: shell + all tab pages
 *    Public.html   pages opened from email links: job approval, document upload, exit form
 *    Assets.html   styles, logo, letterheads and fonts (generated data, not edited by hand)
 *
 *  SECTIONS  (search "SECTION: name" to jump)
 *    Code             CORE: config, database, login, access, pipeline, mail, RPC router, doGet, JD templates, dropdowns
 *    HubTheme         CENTRAL DASHBOARD: dark / light theme
 *    HubAccess        CENTRAL DASHBOARD: sign in from the hub
 *    Employeemaster   EMPLOYEE MASTER
 *    DashboardServer  TAB: DASHBOARD
 *    JobPosting       TAB: JOB POSTING (requisitions, approval, portals)
 *    Recruitment      TAB: RECRUITMENT PROCESS (screening to final decision, documents)
 *    Letters          LETTERS (offer, joining, confirmation)
 *    Onboarding       TAB: ONBOARDING
 *    Exit             TAB: EXIT PROCESS
 *    Flow             PAGE: PROCESS FLOW
 */


////////////////////////////////////////////////////////////////////////////////////////////////////
// SECTION: Code  -  CORE: config, database, login, access, pipeline, mail, RPC router, doGet, JD templates, dropdowns
////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * ============================================================================
 *  HEECPL HRMS v2  —  Code.gs   (CORE)
 * ============================================================================
 *  Core layer of the system. Every tab builds on top of this file.
 *
 *    1. Config         Sheets, stages, statuses
 *    2. Utils + Errors
 *    3. Db             Fast sheet access: one read per request, batched writes,
 *                      formula cells are never overwritten
 *    4. Cache          Versioned CacheService helper
 *    5. Settings       Typed values from the SETTINGS sheet
 *    6. Users + Auth   Signed session tokens, hashed passwords, login rate limit
 *    7. Access         Data visibility rules (incl. Admin "View As")
 *    8. Pipeline       Single source of truth for "which stage is a candidate in"
 *    9. Transition     Standard way to complete a stage
 *   10. Audit, Tokens, Mailer
 *   11. RPC router     The only server entry point used by the browser
 *   12. Web entry      doGet(), include()
 *
 *  Each tab section exposes routes_xxx_() functions that are registered in allRoutes_().
 *
 *  SECURITY NOTE: In Apps Script, any top-level function whose name does NOT
 *  end with "_" can be invoked from the browser via google.script.run.
 *  Only rpc(), doGet() and include() are intended to be public. All other
 *  helpers either end with "_" or live inside objects.
 * ============================================================================
 */


// ============================================================================
// 1. CONFIG
// ============================================================================
const APP = { NAME: 'HRMS', VERSION: '2.4.0 (Tab-wise files)' };

/**
 * Sheet definitions.
 *  headerRow     Row number that contains the column headers.
 *                'auto' = detect by searching the top 15 rows for the `detect` column.
 *  protectedCols Column numbers that code must never write to (1 = column A).
 *  presenceCol   Column used to find the last used row when appending.
 */
const SHEETS = {
  USERS:      { name: 'USERS',                  headerRow: 1 },
  FMS:        { name: 'FMS',                    headerRow: 'auto', detect: 'Request_No' },
  CANDIDATES: { name: 'Candidate_Data',         headerRow: 7, protectedCols: [1], presenceCol: 2 },
  MJA:        { name: 'Master Job Application', headerRow: 1 },
  LEADS:      { name: 'LEAD_MASTER',            headerRow: 1 },
  CALLS:      { name: 'CALL_HISTORY',           headerRow: 1 },
  QUESTIONS:  { name: 'Calling_Questions',      headerRow: 1 },
  DOCS:       { name: 'Candidate_Documents',    headerRow: 1 },
  EMPLOYEES:  { name: 'Employee_Master',        headerRow: 1 },
  HOLIDAYS:   { name: 'Holidays',               headerRow: 1 },
  DROPDOWNS:  { name: 'Dropdowns',              headerRow: 1 },
  SETTINGS:   { name: 'SETTINGS',               headerRow: 1 },
  AUDIT:      { name: 'AUDIT_LOG',              headerRow: 1 },
  EXIT:       { name: 'Exit_Process',           headerRow: 1 }
};

const STATUS = {
  HIRED: ['Hired', 'Joined', 'Offer Accepted'],
  PRESCREEN_DONE: ['shortlisted', 'rejected', 'pipeline']   // compared in lowercase
};

/** Step 3 (Pre-Screening) – precedes the recruitment pipeline */
const PRESCREEN = {
  key: 'prescreen', step: '3', label: 'Pre-Screening',
  statusCol: 'Screening_Status', remarkCol: 'Screening_Remarks', actorCol: 'Screened_By',
  actualCol: 'Actual4', nextPlannedCol: 'Planned5', pass: ['Shortlisted']
};

/**
 * Recruitment stages. ORDER MATTERS – Pipeline and Transition both iterate this list.
 * pass = statuses that clear the stage ('Skipped' always clears a stage).
 */
const STAGES = [
  { key: 'calling',         step: '2',   label: 'Call Round',       route: 'calling',
    statusCol: 'Calling_Status',         remarkCol: 'Calling_Remark',          actorCol: 'Caller_Name',
    plannedCol: 'Planned5',   actualCol: 'Actual5',   nextPlannedCol: 'Planned7',   pass: ['Approved'],   sla: 'SLA_CALLING' },
  { key: 'technical',       step: '3',   label: 'Technical Round',  route: 'tech_round',
    statusCol: 'HR_Decision_Status',     remarkCol: 'HR_Interview_Remarks',    actorCol: '',
    plannedCol: 'Planned7',   actualCol: 'Actual7',   nextPlannedCol: 'Planned8',   pass: ['Selected'],   sla: 'SLA_TECH' },
  { key: 'management',      step: '4',   label: 'Management Round', route: 'mgmt_round',
    statusCol: 'CEO_Decision_Status',    remarkCol: 'CEO_Interview_Remarks',   actorCol: '',
    plannedCol: 'Planned8',   actualCol: 'Actual8',   nextPlannedCol: 'Planned9',   pass: ['Selected'],   sla: 'SLA_MGMT' },
  { key: 'final_round',     step: '5',   label: 'Final Round',      route: 'final_round',
    statusCol: 'Final_Interview_Status', remarkCol: 'Final_Interview_Remarks', actorCol: '',
    plannedCol: 'Planned9',   actualCol: 'Actual9',   nextPlannedCol: 'Planned10',  pass: ['Selected'],   sla: 'SLA_FINALRD' },
  { key: 'decision',        step: '6',   label: 'Final Decision',   route: 'decision',
    statusCol: 'Final_Status',           remarkCol: 'HR_Remarks',              actorCol: '',
    plannedCol: 'Planned10',  actualCol: 'Actual10',  nextPlannedCol: 'PLANNED_11', pass: STATUS.HIRED, sla: 'SLA_DECISION' }
];
const STAGE_BY_KEY = STAGES.reduce((m, s) => { m[s.key] = s; return m; }, { prescreen: PRESCREEN });

/** Stages that can be left out of a candidate's journey at shortlisting. Final Decision always runs. */
const SKIPPABLE = ['calling', 'technical', 'management', 'final_round'];

/** Status written to a stage that was left out of the journey */
const BYPASS = 'Bypass';

const CALL_OUTCOMES = ['Shortlist', 'Call Later', 'Did Not Pick', 'Reject', 'Not Interested', 'Wrong Number'];


// ============================================================================
// 2. UTILS + ERRORS
// ============================================================================
/** Expected, user-facing error. The message is shown to the user as-is. */
class AppError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'AppError';
    this.code = code || 400;
  }
}

/** Header normalisation: "Candidate ID", "candidate_id", "CANDIDATE-ID" → "candidateid" */
function norm_(h) { return String(h == null ? '' : h).toLowerCase().replace(/[^a-z0-9]/g, ''); }

function tz_() { return Session.getScriptTimeZone(); }

function fmtDate_(d, pattern) {
  return (d instanceof Date && !isNaN(d)) ? Utilities.formatDate(d, tz_(), pattern || 'dd-MMM-yyyy') : '';
}

function toDate_(v) {
  if (v instanceof Date) return isNaN(v) ? null : v;
  if (v === '' || v == null) return null;
  const d = new Date(v);
  return isNaN(d) ? null : d;
}

function addDays_(date, days) {
  const d = new Date(date);
  d.setDate(d.getDate() + Number(days || 0));
  return d;
}

/** Filters out formula/summary rows such as "0.375" in name columns */
function isRealName_(name) { return !!name && isNaN(Number(name)); }

function hex_(bytes) {
  return bytes.map(b => ((b + 256) % 256).toString(16).padStart(2, '0')).join('');
}

function digest_(s) {
  return hex_(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, String(s), Utilities.Charset.UTF_8));
}

/** Constant-time string comparison (passwords, signatures) */
function safeEq_(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

/** Searches the top 15 rows for a header. Returns the 1-based row number, or 0. */
function detectHeaderRow_(values, name) {
  const target = norm_(name);
  const max = Math.min(values.length, 15);
  for (let r = 0; r < max; r++) {
    if (values[r].some(c => norm_(c) === target)) return r + 1;
  }
  return 0;
}

/** Serialises writes so concurrent requests cannot corrupt data */
function withLock_(fn, waitMs) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(waitMs || 20000)) {
    throw new AppError('The system is busy. Please try again in a few seconds.', 503);
  }
  try { return fn(); } finally { lock.releaseLock(); }
}

function normalizeSource_(s) {
  const v = String(s || '').trim();
  const l = v.toLowerCase();
  if (!v) return 'Other';
  if (l.includes('naukri') || l.includes('nokri')) return 'Naukri';
  if (l.includes('linkedin')) return 'LinkedIn';
  if (l.includes('indeed')) return 'Indeed';
  return v;
}

function normalizeOutcome_(o) {
  const l = String(o || '').trim().toLowerCase();
  if (['connected', 'shortlist', 'approved', 'evaluate'].includes(l)) return 'Shortlist';
  if (l.startsWith('call later')) return 'Call Later';
  if (['not picked', 'did not pick', "didn't pick"].includes(l)) return 'Did Not Pick';
  if (l === 'reject' || l === 'rejected') return 'Reject';
  if (l === 'not interested') return 'Not Interested';
  if (l === 'wrong number') return 'Wrong Number';
  return '';
}

/** HTML-escapes a value for safe use inside generated HTML (emails, letters) */
function esc_(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** "2026-10-12" → Date at local midnight (script time zone); '' → null */
function parseYmd_(s) {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

/** Skip_Steps cell value ("iqtest,assessment") → valid keys only, in pipeline order */
function parseSkipPlan_(v) {
  const arr = (Array.isArray(v) ? v : String(v || '').split(',')).map(s => String(s).trim());
  return SKIPPABLE.filter(k => arr.includes(k));
}


// ============================================================================
// 3. DB LAYER
// ============================================================================
/**
 * In-memory view of a sheet. Each sheet is read at most once per request.
 *
 *   const t = Db.table('CANDIDATES');
 *   t.rows                                    → data rows (arrays)
 *   t.str(row, 'Calling_Status')              → trimmed string, looked up by header name
 *   t.findIndex('Candidate ID', 'CAN-0012')   → index into t.rows
 *   t.update(t.rowNumber(i), { Calling_Status: 'Approved', Actual5: new Date() })
 */
class Table {
  constructor(key, def) {
    this.key = key;
    this.def = def;
    const t0 = Date.now();
    this.sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(def.name);
    if (!this.sheet) {
      throw new AppError(`Sheet "${def.name}" was not found. Run setupDatabase() from the Apps Script editor.`, 404);
    }
    const lastRow = this.sheet.getLastRow();
    const lastCol = this.sheet.getLastColumn();
    let values = [];
    if (lastRow > 0 && lastCol > 0) {
      values = this.sheet.getRange(1, 1, lastRow, lastCol).getValues();
    }
    let hr = def.headerRow;
    if (hr === 'auto') {
      hr = detectHeaderRow_(values, def.detect);
      if (!hr) throw new AppError(`Could not find the header row containing "${def.detect}" in sheet "${def.name}".`, 500);
    }
    this.headerRow = hr;
    this.firstDataRow = hr + 1;
    this.headers = (values[hr - 1] || []).map(h => String(h).trim());
    this.col_ = {};
    this.headers.forEach((h, i) => {
      const k = norm_(h);
      if (k && this.col_[k] === undefined) this.col_[k] = i;
    });
    this.rows = values.slice(hr);
    console.log(`[Db] ${def.name}: ${values.length} rows x ${(values[0] || []).length} cols in ${Date.now() - t0} ms`);
    this.index_ = {};
  }

  has(name) { return this.col_[norm_(name)] !== undefined; }

  idx(name) {
    const i = this.col_[norm_(name)];
    return i === undefined ? -1 : i;
  }

  get(row, name) {
    const i = this.idx(name);
    return (i < 0 || !row) ? '' : row[i];
  }

  str(row, name) {
    const v = this.get(row, name);
    if (v == null) return '';
    if (v instanceof Date) return isNaN(v) ? '' : v.toISOString();
    return String(v).trim();
  }

  rowNumber(ri) { return this.firstDataRow + ri; }

  /** Index of the first matching row, or -1. The lookup map is built once per column. */
  findIndex(name, value) {
    const i = this.idx(name);
    if (i < 0) throw new AppError(`Column "${name}" does not exist in sheet "${this.def.name}".`, 500);
    const k = norm_(name);
    if (!this.index_[k]) {
      const m = new Map();
      this.rows.forEach((r, ri) => {
        const v = String(r[i] == null ? '' : r[i]).trim();
        if (v && !m.has(v)) m.set(v, ri);
      });
      this.index_[k] = m;
    }
    const ri = this.index_[k].get(String(value == null ? '' : value).trim());
    return ri === undefined ? -1 : ri;
  }

  /**
   * Updates a single row using the minimum number of API calls.
   *  - Only the given columns are written; adjacent columns are written in one call.
   *  - Cells containing formulas are skipped by default (opts.overwriteFormulas = true to override).
   *  - protectedCols (e.g. column A) are never written.
   *  - Unknown columns raise an error (opts.ignoreMissing = true to skip silently).
   * Returns the number of cells written.
   */
  update(rowNum, patch, opts) {
    opts = opts || {};
    const protectedCols = this.def.protectedCols || [];
    const entries = [];
    const missing = [];
    Object.keys(patch).forEach(name => {
      const i = this.idx(name);
      if (i < 0) { missing.push(name); return; }
      if (protectedCols.includes(i + 1)) return;
      entries.push([i, patch[name] === undefined ? '' : patch[name]]);
    });
    if (missing.length && !opts.ignoreMissing) {
      throw new AppError(`Sheet "${this.def.name}" is missing these columns: ${missing.join(', ')}. Run setupDatabase() from the Apps Script editor.`, 500);
    }
    if (!entries.length) return 0;
    entries.sort((a, b) => a[0] - b[0]);

    let isFormula = () => false;
    if (!opts.overwriteFormulas) {
      this.fc_ = this.fc_ || {};
      let f = this.fc_[rowNum];
      if (!f) f = this.fc_[rowNum] = this.sheet.getRange(rowNum, 1, 1, this.headers.length).getFormulas()[0];
      isFormula = i => !!f[i];
    }

    const runs = [];
    let cur = null;
    let written = 0;
    entries.forEach(([i, v]) => {
      if (isFormula(i)) return;
      if (cur && i === cur.start + cur.vals.length) cur.vals.push(v);
      else { cur = { start: i, vals: [v] }; runs.push(cur); }
      written++;
    });
    runs.forEach(r => this.sheet.getRange(rowNum, r.start + 1, 1, r.vals.length).setValues([r.vals]));

    // Keep the in-memory copy in sync for the rest of this request
    const ri = rowNum - this.firstDataRow;
    if (ri >= 0) {
      if (!this.rows[ri]) this.rows[ri] = new Array(this.headers.length).fill('');
      entries.forEach(([i, v]) => { if (!isFormula(i)) this.rows[ri][i] = v; });
    }
    this.index_ = {};
    return written;
  }

  /**
   * Writes a new row below the last non-empty cell of the presence column
   * (opts.presenceName, or the sheet's presenceCol). Safe for column A formulas.
   */
  append(obj, opts) {
    opts = opts || {};
    const pc = opts.presenceName ? this.idx(opts.presenceName) : (this.def.presenceCol || 1) - 1;
    if (pc < 0) throw new AppError(`Column "${opts.presenceName}" does not exist in sheet "${this.def.name}".`, 500);
    let last = -1;
    for (let i = this.rows.length - 1; i >= 0; i--) {
      const v = this.rows[i][pc];
      if (v !== '' && v != null) { last = i; break; }
    }
    const ri = last + 1;
    const rowNum = this.rowNumber(ri);
    const maxRows = this.sheet.getMaxRows();
    if (rowNum > maxRows) this.sheet.insertRowsAfter(maxRows, rowNum - maxRows);
    if (!this.rows[ri]) this.rows[ri] = new Array(this.headers.length).fill('');
    this.update(rowNum, obj, opts);
    return { ri, rowNum };
  }
}

const Db = {
  memo_: {},
  table(key) {
    if (!this.memo_[key]) {
      const def = SHEETS[key];
      if (!def) throw new AppError('Unknown table: ' + key, 500);
      this.memo_[key] = new Table(key, def);
    }
    return this.memo_[key];
  },
  /** Returns null instead of throwing when the sheet does not exist */
  tryTable(key) {
    try { return this.table(key); }
    catch (e) { if (e instanceof AppError) return null; throw e; }
  },
  reset(key) { if (key) delete this.memo_[key]; else this.memo_ = {}; }
};


// ============================================================================
// 4. CACHE
// ============================================================================
/**
 * Namespaced cache. Call Cache_.bump('dash') to invalidate a whole namespace.
 * (CacheService cannot delete by prefix, so each namespace carries a version.)
 */
const Cache_ = {
  c_() { return CacheService.getScriptCache(); },
  ver_(ns) {
    const k = 'ver_' + ns;
    let v = this.c_().get(k);
    if (!v) { v = String(Date.now()); this.c_().put(k, v, 21600); }
    return v;
  },
  get(ns, key, ttlSec, compute) {
    const full = ns + '_' + this.ver_(ns) + '_' + digest_(key);
    const hit = this.c_().get(full);
    if (hit) { try { return JSON.parse(hit); } catch (e) { /* fall through and recompute */ } }
    const val = compute();
    try {
      const s = JSON.stringify(val);
      if (s.length < 95000) this.c_().put(full, s, ttlSec);
    } catch (e) { /* values that are too large are simply not cached */ }
    return val;
  },
  bump(ns) { this.c_().put('ver_' + ns, String(Date.now()) + Math.random(), 21600); },

  /**
   * Like get(), for a JSON string of any size up to about 1.9 MB: stored in parts, because one
   * cache value is limited to 100 KB. compute() returns the JSON string.
   */
  PART_CHARS: 32000,   // at most 3 bytes per character, so every part stays below 100 KB
  MAX_PARTS: 60,
  getJson(ns, key, ttlSec, compute) {
    const c = this.c_();
    const base = ns + '_' + this.ver_(ns) + '_' + digest_(key);
    const head = c.get(base);
    if (head) {
      const n = Number(head);
      const keys = [];
      for (let i = 0; i < n; i++) keys.push(base + '_' + i);
      const got = n ? c.getAll(keys) : {};
      if (keys.every(k => got[k] != null)) return keys.map(k => got[k]).join('');
    }
    const json = compute();
    try {
      const n = Math.ceil(json.length / this.PART_CHARS);
      if (n <= this.MAX_PARTS) {
        const parts = {};
        for (let i = 0; i < n; i++) parts[base + '_' + i] = json.slice(i * this.PART_CHARS, (i + 1) * this.PART_CHARS);
        c.putAll(parts, ttlSec);
        c.put(base, String(n), ttlSec);
      }
    } catch (e) { /* the cache is full or unavailable: the answer is simply not kept */ }
    return json;
  }
};

/**
 * Page lists kept in the script cache for a short time, so a repeat visit (also by another tab or
 * after reopening the app) answers in a fraction of a second instead of reading every sheet again.
 *  - The key holds the user, role, visible scope and payload, so nobody sees another person's list.
 *  - Every action that is not listed in SAFE clears these answers (see rpc), and so does a change
 *    typed straight into the spreadsheet (hrmsSheetChanged, installed by installTriggers()).
 *  - TTL is the longest a change made outside the HRMS (another script, a form) stays unseen.
 */
const READ_CACHE = {
  TTL: 90,
  ACTIONS: ['dashboard.load', 'jobs.bootstrap', 'approval.track', 'prescreen.bootstrap', 'calling.bootstrap',
            'iqtest.bootstrap', 'assessment.bootstrap', 'interview.bootstrap', 'negotiation.bootstrap',
            'decision.bootstrap', 'journey.list', 'onboarding.bootstrap', 'exit.bootstrap'],
  /** Actions that change no sheet data: they leave the cached answers in place */
  SAFE: /^(auth\.(login|me|switchRole)|system\.ping|app\.bootstrap|dashboard\.details|exit\.(people|formView)|recruit\.profile|calling\.history|docs\.(get|file)|journey\.(list|detail|editLoad)|prescreen\.(editLoad|addLoad)|settings\.list|dropdown\.list|tracker\.link|jdtpl\.(list|preview|export|editLink|discard)|letters\.(prepare|preview|download|assets))$/,
  isRead(action) { return this.ACTIONS.includes(action) || this.SAFE.test(action); }
};


// ============================================================================
// 5. SETTINGS
// ============================================================================
/**
 * All settings live in the SETTINGS sheet (Key | Value | Type | Description | Updated_By | Updated_At).
 * Defaults below apply when a key is missing. setupDatabase() writes any missing keys to the sheet.
 * Format: [key, default, type, description, exposedToBrowser]
 */
const Settings = {
  DEFAULTS: [
    ['COMPANY_NAME',          'DURAGRACE_HRMS', 'text',   'Company name used in emails and pages', true],
    ['COMPANY_LOGO_URL',      'https://drive.google.com/thumbnail?id=ABC123xyz&sz=w1000', 'text', 'Company logo (https image URL) shown in the app header, login page and emails', true],
    ['SESSION_HOURS',         8,        'number', 'Login session duration in hours', false],
    ['SCREEN_MAX_SCORE',      10,       'number', 'Maximum pre-screening score', true],
    ['SCREEN_PASS_SCORE',     0,        'number', 'Minimum pre-screening score needed to shortlist (0 = no minimum)', true],
    ['CALL_PASS_SCORE',       30,       'number', 'Minimum calling score required to shortlist', true],
    ['CALL_MAX_SCORE',        50,       'number', 'Maximum calling score', true],
    ['IQ_PASS_SCORE',         10,       'number', 'IQ test passing score', true],
    ['IQ_MAX_SCORE',          20,       'number', 'IQ test maximum score', true],
    ['IQ_DEFAULT_LINK',       'https://script.google.com/a/macros/intensiv-filter-himenviro.com/s/AKfycbxSfgLjMyNMox_emd5Bg9oYuaSPI0WIBkGMvp2iDQWdOfG5j4Z4Q3mONZ0Y_0SL-jcZ/exec', 'text', 'Default IQ test link', true],
    ['ASSESSMENT_PASS_SCORE', 6,        'number', 'Assessment score at or above which "Pass" is suggested', true],
    ['ASSESSMENT_MAX_SCORE',  10,       'number', 'Maximum assessment score', true],
    ['ASSESSMENT_TYPES',      'Technical Task,Case Study,Creative Task,Practical Test,Presentation', 'list', 'Task types offered when sending an assessment', false],
    ['ASSESSMENT_DUE_DAYS',   2,        'number', 'Default number of days a candidate gets to submit the assessment', false],
    ['OFFER_VALID_DAYS',      3,        'number', 'Default number of days a candidate gets to reply to an offer', false],
    ['INTERVIEW_MINUTES',     45,       'number', 'Default interview length in minutes (calendar invite)', false],
    ['STEP_TAT_DAYS',         1,        'number', 'Days for the next stage\'s planned date when that stage has no SLA setting', false],
    ['APPROVAL_TAT_DAYS',     1,        'number', 'Days after job creation by which approval is planned', false],
    ['JD_POST_TAT_DAYS',      1,        'number', 'Days after approval by which JD posting is planned', false],
    ['LINK_EXPIRY_DAYS',      7,        'number', 'Validity of approval and document upload links (days)', false],
    ['EXIT_FORM_DAYS',        15,       'number', 'Validity of the exit interview form link sent to a leaving employee (days)', false],
    ['DAILY_CALL_TARGET',     0,        'number', 'Default daily call target per HR (overridden by USERS.Daily_Call_Target)', false],
    ['SLA_PRESCREEN',         1,        'number', 'SLA in days: Pre-Screening', false],
    ['SLA_CALLING',           2,        'number', 'SLA in days: Active Calling', false],
    ['SLA_IQ',                2,        'number', 'SLA in days: IQ Testing', false],
    ['SLA_ASSESSMENT',        3,        'number', 'SLA in days: Assessment', false],
    ['SLA_MID',               3,        'number', 'SLA in days: Mid Interview', false],
    ['SLA_FINAL',             3,        'number', 'SLA in days: Final Interview', false],
    ['SLA_NEGOTIATION',       2,        'number', 'SLA in days: Negotiation', false],
    ['SLA_DECISION',          3,        'number', 'SLA in days: Final Decision', false],
    ['SLA_TECH',              1,        'number', 'SLA in days: Technical Round', false],
    ['SLA_MGMT',              1,        'number', 'SLA in days: Management Round', false],
    ['SLA_FINALRD',           1,        'number', 'SLA in days: Final Round', false],
    ['OFF_SATURDAYS',         '1,3',    'list',   'Saturdays of the month that are holidays (1,3 = first and third)', false],
    ['FULL_ACCESS_ROLES',     'Admin',  'list',   'Roles that can see all data and use "View As"', false],
    ['HUB_DEFAULT_ROLE',      'HR',     'text',   'Role given to a Central Dashboard user (not a hub admin) who opens HRMS for the first time', false],
    ['JD_TEMPLATE_ROLES',     'HR',     'list',   'Roles (besides Admin) that can upload, rename, delete and manage JD templates and placeholders', false],
    ['APPROVAL_READONLY_ROLES', 'Doer', 'list',   'Roles that can only view Job Approval: no approve, reject or hold', true],
    ['JOBS_ALL_ROLES',        '',       'list',   'Roles that see every requisition in the Job Posting tab, not only their own (empty: only Admin sees all)', false],
    ['APPROVAL_STEP_ROLES',   'HR=HR Head; MGMT=Management; MD=MD', 'text', 'Which role may approve which approval step (STEP=Role1,Role2; ...). Full-access roles (Admin) can approve every step; others only view it', true],
    ['APPROVER_HR_ROLES',     'HR Head', 'list', 'Roles allowed to give HR approval', false],
    ['APPROVER_MGMT_ROLES',   'Admin,Management,MD', 'list', 'Roles allowed to give Management approval', false],
    ['APPROVER_MD_ROLES',     'Admin,MD', 'list', 'Roles allowed to give MD approval', false],
    ['APPROVAL_STAGES',       'HR,MGMT', 'list', 'Job approval stages in order. Any of HR, MGMT, MD. Leave empty to approve new requisitions automatically', false],
    ['TRACKER_APP_URL',       'https://script.google.com/macros/s/AKfycbzRHeG-lCHMdSpWPInDH06l9F-ltfoPKoWQy72SprT2fTXfBN2iiiGxtJPTVtYVfJL3/exec', 'text', 'Candidate Tracker web app link, opened from the More menu with auto login', false],
    ['JOB_ID_PREFIX',         'REQ',    'text',   'Prefix for new requisition numbers (REQ001, REQ002 ...)', false],
    ['DEPARTMENTS',           'IT,HR,Sales,Marketing,Finance,Operations,MIS,Project,Design,Production,Purchase,Store', 'list', 'Departments offered in job forms and filters', false],
    ['PORTAL_CHANNELS',       'Website:Website,Naukri:Naukri,LinkedIn:LinkedIn,Indeed:Indeed,Shine:Shine', 'list', 'Job posting channels as Column:Label pairs. Allowed columns: Website, Naukri, LinkedIn, Indeed, Shine', false],
    ['ENABLED_STAGES',        'calling,technical,management,final_round,decision', 'list', 'Recruitment stages in use. Stages removed from this list are skipped automatically', false],
    ['COMPANY_ADDRESS',       '',       'text',   'Company address printed on generated letters', false],
    ['COMPANY_HR_EMAIL',      '',       'text',   'HR contact email printed on generated letters', false],
    ['COMPANY_WEBSITE',       '',       'text',   'Company website printed on generated letters', false],
    ['FOLDER_ROOT',           '1jGvS046dJuO9IDd46aTMVf6qydguLDk2', 'text', 'Root Google Drive folder ID (JDs are stored here)', false],
    ['FOLDER_RESUMES',        '',       'text',   'Resumes folder ID (filled by setup)', false],
    ['FOLDER_CANDIDATE_DOCS', '',       'text',   'Candidate documents folder ID (filled by setup)', false],
    ['LETTER_SIGNATORY',      'Harshit Jain', 'text', 'Name printed under the signature of the offer and joining letters', false],
    ['LETTER_REF_PREFIX',     'HRD/DGI/', 'text', 'DuraGrace offer letter reference prefix', false],
    ['LETTER_REF_PREFIX_SANICO', 'HRD/SIDPL/', 'text', 'Sanico offer letter reference prefix', false],
    ['LETTER_REF_START',      '0',      'text',   'Last offer letter number already used this financial year', false],
    ['FOLDER_ASSIGNMENTS',    '',       'text',   'Assignment files folder ID (filled by setup)', false],
    ['FOLDER_JD_TEMPLATES',   '',       'text',   'JD templates folder ID (created automatically on first use)', false],
    ['CANDIDATE_FORM_URL',    'https://script.google.com/macros/s/AKfycbwyMPjQ85OVC-yWCuhuMxn1Cv52Z60nufjipVFjl8S_re_D0AzNjPPbcTJHSKvj32O2lg/exec', 'text', 'Link opened by the "Form" button in the header', true],
    ['FALLBACK_ADMIN_EMAIL',  'hr@if-himenviro.in', 'text', 'Recipient for system emails when no Admin is found', false],
    ['CANDIDATE_DOC_TYPES',   'Aadhaar Card*,PAN Card*,Educational Certificates*,Experience Letter,Relieving Letter,Last 3 Salary Slips,Passport Size Photo*', 'list', 'Documents HR can request from candidates. Add * after a name to make it required by default', false],
    ['DOC_MAX_MB',            10,       'number', 'Maximum size of one uploaded candidate document (MB)', false],
    ['NOC_DEPARTMENTS',       'HR,IT,Accounts,Admin,Store,Reporting Manager', 'list', 'Departments that must give a No Objection Certificate (NOC) before an employee exits', false]
  ],
  map_: null,

  load_() {
    if (this.map_) return this.map_;
    this.map_ = Cache_.get('settings', 'all', 300, () => {
      const out = {};
      this.DEFAULTS.forEach(([k, v, t]) => { out[k] = { value: v, type: t }; });
      const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEETS.SETTINGS.name);
      if (sh && sh.getLastRow() > 1) {
        sh.getRange(2, 1, sh.getLastRow() - 1, 3).getValues().forEach(([k, v, t]) => {
          k = String(k).trim();
          if (!k) return;
          out[k] = { value: v, type: String(t || (out[k] && out[k].type) || 'text').trim() };
        });
      }
      return out;
    });
    return this.map_;
  },

  raw(key) { const e = this.load_()[key]; return e ? e.value : undefined; },
  num(key, fallback) { const n = Number(this.raw(key)); return (this.raw(key) === '' || isNaN(n)) ? (fallback || 0) : n; },
  str(key, fallback) { const v = this.raw(key); return (v == null || v === '') ? (fallback || '') : String(v).trim(); },
  list(key) { return this.str(key).split(',').map(s => s.trim()).filter(Boolean); },

  /** Only settings flagged as public are sent to the browser */
  publicView() {
    const out = {};
    this.DEFAULTS.filter(d => d[4]).forEach(([k]) => { out[k] = this.raw(k); });
    return out;
  },

  listForAdmin() {
    const map = this.load_();
    const defKeys = this.DEFAULTS.map(d => d[0]);
    const extra = Object.keys(map).filter(k => !defKeys.includes(k));
    return defKeys.concat(extra).map(k => {
      const d = this.DEFAULTS.find(x => x[0] === k);
      const e = map[k] || {};
      return {
        key: k,
        value: e.value == null ? '' : e.value,
        type: (d && d[2]) || e.type || 'text',
        description: d ? d[3] : ''
      };
    });
  },

  /** Writes a value to the SETTINGS sheet (appends a row if the key does not exist yet) */
  save(key, value, byEmail) {
    key = String(key || '').trim();
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEETS.SETTINGS.name);
    if (!sh) throw new AppError('The SETTINGS sheet does not exist. Run setupDatabase() from the Apps Script editor.', 500);
    const def = this.DEFAULTS.find(d => d[0] === key);
    const last = sh.getLastRow();
    const keys = last > 1 ? sh.getRange(2, 1, last - 1, 1).getValues().map(r => String(r[0]).trim()) : [];
    const i = keys.indexOf(key);
    if (!def && i < 0) throw new AppError('Unknown setting: ' + key);

    const type = def ? def[2] : String(sh.getRange(i + 2, 3).getValue() || 'text');
    let v = value;
    if (type === 'number') {
      v = Number(value);
      if (value === '' || value == null || isNaN(v)) throw new AppError(`"${key}" must be a number.`);
    } else {
      v = String(value == null ? '' : value).trim();
    }
    const row = [key, v, type, def ? def[3] : '', byEmail || 'system', new Date()];
    if (i >= 0) sh.getRange(i + 2, 2, 1, 5).setValues([row.slice(1)]);
    else sh.getRange(last + 1, 1, 1, 6).setValues([row]);

    this.map_ = null;
    Cache_.bump('settings');
    return v;
  }
};


// ============================================================================
// 6. USERS + AUTH
// ============================================================================
const Users = {
  list_: null,
  all() {
    if (this.list_) return this.list_;
    this.list_ = Cache_.get('users', 'all', 300, () => {
      const t = Db.table('USERS');
      return t.rows.map(r => ({
        email:  t.str(r, 'Email').toLowerCase(),
        name:   t.str(r, 'Name'),
        role:   t.str(r, 'Role'),
        status: t.str(r, 'Status'),
        sv:     t.str(r, 'SessionVersion') || '1',
        tags:   t.str(r, 'REQ_RES_BY').toUpperCase(),
        report: t.str(r, 'Report'),
        target: t.str(r, 'Daily_Call_Target')
      })).filter(u => u.email);   // passwords are never included here
    });
    return this.list_;
  },
  byEmail(email) {
    const e = String(email || '').trim().toLowerCase();
    return this.all().find(u => u.email === e) || null;
  },
  /** The row of this email for one role (a person with several roles has one USERS row per role) */
  byEmailRole(email, role) {
    const e = String(email || '').trim().toLowerCase();
    const r = String(role || '').trim().toLowerCase();
    return this.all().find(u => u.email === e && u.role.toLowerCase() === r) || null;
  },
  /** Active roles of an email, in sheet order → [{ role, name }] */
  rolesOf(email) {
    const e = String(email || '').trim().toLowerCase();
    const seen = new Set();
    return this.all().filter(u => u.email === e && u.status === 'Active' && u.role && !seen.has(u.role) && seen.add(u.role))
      .map(u => ({ role: u.role, name: u.name }));
  },
  /**
   * Names of active users carrying a REQ / RES tag (dropdowns and "View As").
   * If nobody is tagged yet, all active users are returned.
   */
  namesByTag(tag) {
    const active = this.all().filter(u => u.status === 'Active' && u.name);
    const tagged = active.filter(u => u.tags.includes(tag));
    return (tagged.length ? tagged : active).map(u => u.name).sort((a, b) => a.localeCompare(b));
  },
  /** Recruiters for the "Responsible" lists: active users (RES-tagged if any), never Admin */
  recruiterNames() {
    const active = this.all().filter(u => u.status === 'Active' && u.name &&
      u.role.toLowerCase() !== 'admin' && u.name.toLowerCase() !== 'admin');
    const tagged = active.filter(u => u.tags.includes('RES'));
    return Array.from(new Set((tagged.length ? tagged : active).map(u => u.name))).sort((a, b) => a.localeCompare(b));
  },
  reset() { this.list_ = null; Cache_.bump('users'); }
};

const Auth = {
  ROUNDS: 300,
  HUB_VISIT_MS: 15 * 60 * 1000,

  secret_() {
    const p = PropertiesService.getScriptProperties();
    let s = p.getProperty('HRMS_SECRET');
    if (!s) { s = Utilities.getUuid() + Utilities.getUuid(); p.setProperty('HRMS_SECRET', s); }
    return s;
  },
  enc_(s) { return Utilities.base64EncodeWebSafe(s, Utilities.Charset.UTF_8); },
  dec_(s) { return Utilities.newBlob(Utilities.base64DecodeWebSafe(s, Utilities.Charset.UTF_8)).getDataAsString(); },
  sig_(data) { return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(data, this.secret_())); },

  /** Shown in the Password column once a password has been stored securely as PasswordHash */
  PW_MASK: '🔒 Saved securely',

  /**
   * Token = base64(payload) + "." + HMAC signature.
   * The payload names the role the user is signed in as; the role's USERS row is checked on every request.
   */
  issue(u) {
    const exp = Date.now() + Settings.num('SESSION_HOURS', 8) * 3600 * 1000;
    const body = this.enc_(JSON.stringify({ e: u.email, r: u.role || '', v: String(u.sv || '1'), x: exp }));
    return { token: body + '.' + this.sig_(body), exp };
  },

  /** Returns { email, name, role } for a valid token, otherwise null */
  verify(token) {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    if (!safeEq_(parts[1], this.sig_(parts[0]))) return null;
    let p;
    try { p = JSON.parse(this.dec_(parts[0])); } catch (e) { return null; }
    if (!p || !p.x || Date.now() > p.x) return null;
    const find = () => (p.r ? Users.byEmailRole(p.e, p.r) : Users.byEmail(p.e));
    let u = find();
    if (!u) { Users.reset(); u = find(); }   // the list may be a few minutes old
    if (!u || u.status !== 'Active' || String(u.sv) !== String(p.v)) return null;
    return { email: u.email, name: u.name, role: u.role };
  },

  hash_(pw, salt) {
    let h = salt + '|' + pw;
    for (let i = 0; i < this.ROUNDS; i++) h = hex_(Utilities.computeHmacSha256Signature(h, salt));
    return h;
  },
  makeHash(pw) {
    const salt = Utilities.getUuid().replace(/-/g, '');
    return 'v1$' + salt + '$' + this.hash_(pw, salt);
  },
  checkHash_(pw, stored) {
    const p = String(stored).split('$');
    if (p.length !== 3 || p[0] !== 'v1') return false;
    return safeEq_(this.hash_(pw, p[1]), p[2]);
  },

  /**
   * Password rules (one password per email, shared by all of that person's roles):
   *  - If any of the email's rows has a typed "Password" (new user or an Admin reset), only typed
   *    passwords are accepted. On success the password is stored as "PasswordHash" on every row of
   *    that email and the Password cell shows PW_MASK instead of the password.
   *  - Otherwise "PasswordHash" is used.
   *  - The user is signed in to the role used last (latest LastLogin); the header lets them switch.
   */
  login(email, password) {
    email = String(email || '').trim().toLowerCase();
    password = String(password || '');
    if (!email || !password) throw new AppError('Please enter both email and password.');

    const cache = CacheService.getScriptCache();
    const failKey = 'lf_' + digest_(email);
    const fails = Number(cache.get(failKey) || 0);
    if (fails >= 5) throw new AppError('Too many failed attempts. Please try again in 10 minutes.', 429);

    Db.reset('USERS');
    Users.reset();   // a role added a moment ago must be visible at once
    const t = Db.table('USERS');
    const mine = [];
    t.rows.forEach((r, i) => { if (t.str(r, 'Email').toLowerCase() === email) mine.push(i); });
    const typed = i => { const v = t.str(t.rows[i], 'Password'); return v && v !== this.PW_MASK ? v : ''; };

    let ok = false;
    let upgrade = false;
    if (mine.length) {
      const plains = mine.map(typed).filter(Boolean);
      if (plains.length) { ok = plains.some(v => safeEq_(v, password)); upgrade = ok; }
      else ok = mine.some(i => { const h = t.str(t.rows[i], 'PasswordHash'); return !!h && this.checkHash_(password, h); });
    }
    if (!ok) {
      cache.put(failKey, String(fails + 1), 600);
      throw new AppError('Invalid email or password.', 400);
    }
    const active = mine.filter(i => t.str(t.rows[i], 'Status') === 'Active' && t.str(t.rows[i], 'Role'));
    if (!active.length) throw new AppError('Your account is inactive. Please contact an administrator.', 403);
    cache.remove(failKey);

    // Sign in to the role used last
    const when = i => { const d = toDate_(t.get(t.rows[i], 'LastLogin')); return d ? d.getTime() : 0; };
    const ri = active.slice().sort((a, b) => when(b) - when(a))[0];
    const row = t.rows[ri];

    withLock_(() => {
      if (upgrade && t.has('PasswordHash')) {
        const hash = this.makeHash(password);
        mine.forEach(i => t.update(t.rowNumber(i), { PasswordHash: hash, Password: this.PW_MASK }, { ignoreMissing: true }));
      }
      t.update(t.rowNumber(ri), { LastLogin: new Date() }, { ignoreMissing: true });
    });

    const u = {
      email: email,
      name: t.str(row, 'Name'),
      role: t.str(row, 'Role'),
      sv: t.str(row, 'SessionVersion') || '1'
    };
    const tok = this.issue(u);
    Audit.log(u, 'login', 'USERS', '');
    return { token: tok.token, exp: tok.exp, user: { email: u.email, name: u.name, role: u.role }, roles: Users.rolesOf(email) };
  },

  /**
   * Signs a person in without a password (the Central Dashboard has already checked who it is).
   * Same role choice as login(): the active role used last. Returns the HRMS session token.
   */
  /**
   * Signs in by email (Central Dashboard). hub = { name, admin } of the hub user: the hub decides who may open
   * HRMS, so a hub user missing from USERS is added by itself (hub admin → Admin, others → HUB_DEFAULT_ROLE)
   * and a USERS row marked inactive is made active again. People already in USERS keep their HRMS role.
   */
  signInByEmail_(email, via, hub) {
    email = String(email || '').trim().toLowerCase();
    const t = Db.table('USERS');   // read straight from the sheet, so a user added a moment ago is found
    const mine = [];
    t.rows.forEach((r, i) => { if (t.str(r, 'Email').toLowerCase() === email) mine.push(i); });
    if (!mine.length && hub) return this.addHubUser_(t, email, hub);
    if (!mine.length) throw new AppError(`Your email (${email}) is not in the HRMS users list. Ask the HRMS admin to add you.`, 403);
    let active = mine.filter(i => t.str(t.rows[i], 'Status') === 'Active' && t.str(t.rows[i], 'Role'));
    if (!active.length && hub) {
      const withRole = mine.filter(i => t.str(t.rows[i], 'Role'));
      if (!withRole.length) return this.addHubUser_(t, email, hub);
      withLock_(() => withRole.forEach(i => t.update(t.rowNumber(i), { Status: 'Active' }, { ignoreMissing: true })));
      Users.reset();
      Audit.log({ email, name: t.str(t.rows[withRole[0]], 'Name'), role: t.str(t.rows[withRole[0]], 'Role') }, 'user.activate', 'USERS', 'made active by the Central Dashboard');
      active = withRole;
    }
    if (!active.length) throw new AppError('Your HRMS account is inactive. Please contact the HRMS admin.', 403);
    const when = i => { const d = toDate_(t.get(t.rows[i], 'LastLogin')); return d ? d.getTime() : 0; };
    const ri = active.slice().sort((a, b) => when(b) - when(a))[0];
    const row = t.rows[ri];
    const u = { email: email, name: t.str(row, 'Name'), role: t.str(row, 'Role'), sv: t.str(row, 'SessionVersion') || '1' };
    // Opening the app again within a few minutes (page refresh, another tab) is the same visit:
    // the last-login time and the audit line are written only once per visit, which keeps the page fast
    if (Date.now() - when(ri) > this.HUB_VISIT_MS) {
      withLock_(() => t.update(t.rowNumber(ri), { LastLogin: new Date() }, { ignoreMissing: true }));
      Audit.log(u, 'login', 'USERS', 'via ' + (via || 'hub'));
    }
    return this.issue(u).token;
  },

  /** New USERS row for a Central Dashboard user opening HRMS for the first time → session token */
  addHubUser_(t, email, hub) {
    // The Central Dashboard sends the role set on its Access screen (Admin, HR, Doer); older hub links do not
    const role = hub.role || (hub.admin ? 'Admin' : (Settings.str('HUB_DEFAULT_ROLE', 'HR') || 'HR'));
    const name = String(hub.name || '').trim() || email.split('@')[0];
    withLock_(() => t.append({ Name: name, Email: email, Role: role, Status: 'Active', SessionVersion: 1, LastLogin: new Date() },
      { presenceName: 'Email', ignoreMissing: true }));
    Users.reset();
    const u = { email, name, role, sv: '1' };
    Audit.log(u, 'user.add', 'USERS', 'added by the Central Dashboard (' + role + ')');
    return this.issue(u).token;
  },

  /** Switches a signed-in person to another of their roles (another USERS row with the same email) */
  switchRole(user, role) {
    const u = Users.byEmailRole(user.email, role);
    if (!u || u.status !== 'Active') throw new AppError(`You do not have an active "${role}" role.`, 403);
    if (u.role === user.role) return { token: '', user, roles: Users.rolesOf(user.email), same: true };
    const t = Db.table('USERS');
    const ri = t.rows.findIndex(r => t.str(r, 'Email').toLowerCase() === u.email && t.str(r, 'Role') === u.role);
    if (ri >= 0) withLock_(() => t.update(t.rowNumber(ri), { LastLogin: new Date() }, { ignoreMissing: true }));
    const tok = this.issue(u);
    const next = { email: u.email, name: u.name, role: u.role };
    Audit.log(next, 'switchRole', 'USERS', `${user.role} → ${u.role}`);
    return { token: tok.token, exp: tok.exp, user: next, roles: Users.rolesOf(u.email) };
  },

  /** Signs the user out of all devices (every role) by incrementing SessionVersion */
  logoutAll(user) {
    const t = Db.table('USERS');
    if (!t.has('SessionVersion')) throw new AppError('The USERS sheet has no SessionVersion column. Run setupDatabase().', 500);
    const rows = [];
    t.rows.forEach((r, i) => { if (t.str(r, 'Email').toLowerCase() === user.email) rows.push(i); });
    if (!rows.length) throw new AppError('User not found.', 404);
    withLock_(() => rows.forEach(i => {
      const next = (Number(t.str(t.rows[i], 'SessionVersion')) || 1) + 1;
      t.update(t.rowNumber(i), { SessionVersion: next });
    }));
    Users.reset();
    Audit.log(user, 'logoutAll', 'USERS', '');
    return { done: true };
  }
};


// ============================================================================
// 7. ACCESS (data visibility)
// ============================================================================
const Access = {
  isFull(user) {
    const roles = Settings.list('FULL_ACCESS_ROLES');
    return (roles.length ? roles : ['Admin']).includes(user.role);
  },

  /** "View As" names (cheap – does not read FMS). Full access with no names selected = null (all data). */
  names_(ctx) {
    if (ctx.allJobs) return null;   // Job Posting tab for JOBS_ALL_ROLES (see RoleGuard.allJobs)
    if (this.isFull(ctx.user)) {
      const va = ctx.viewAs;
      const arr = Array.isArray(va) ? va : ((va && va !== 'All') ? [va] : []);
      const names = arr.map(n => String(n).trim()).filter(Boolean);
      return names.length ? names : null;
    }
    return [ctx.user.name];
  },

  scopeKey(ctx) {
    const n = this.names_(ctx);
    return n ? n.slice().sort().join('|') : 'ALL';
  },

  /** { isAll, names, reqs:Set, depts:Set, label } – computed once per request */
  scope(ctx) {
    if (ctx.scope_) return ctx.scope_;
    const names = this.names_(ctx);
    if (!names) {
      ctx.scope_ = { isAll: true, names: [], reqs: new Set(), depts: new Set(), label: 'All Company' };
      return ctx.scope_;
    }
    const reqs = new Set();
    const depts = new Set();
    const fms = Db.tryTable('FMS');
    if (fms) {
      fms.rows.forEach(r => {
        const req = fms.str(r, 'Request_No');
        if (!req) return;
        const resp = fms.str(r, 'Responsible_Person').split(',').map(s => s.trim());
        if (names.some(n => resp.includes(n))) {
          reqs.add(req);
          const d = fms.str(r, 'Department').toLowerCase();
          if (d) depts.add(d);
        }
      });
    }
    ctx.scope_ = { isAll: false, names, reqs, depts, label: names.join(', ') };
    return ctx.scope_;
  },

  canSeeReq(scope, req) {
    return scope.isAll || scope.reqs.has(String(req || '').trim());
  },

  /** Master Job Application rows: by linked job if present, otherwise by department */
  canSeeApplicant(scope, linkJob, dept) {
    if (scope.isAll) return true;
    linkJob = String(linkJob || '').trim();
    if (linkJob) return scope.reqs.has(linkJob);
    dept = String(dept || '').trim().toLowerCase();
    return !dept || scope.depts.has(dept);
  }
};


// ============================================================================
// 8. PIPELINE ENGINE  —  single source of truth for a candidate's stage
// ============================================================================
/**
 * Used by the dashboard, every stage list, Candidate Status, Journey, reports and SLA checks,
 * so that all counts are always consistent.
 *
 * Returns: { type, key, step, label, status, since }
 *   type = 'hired' | 'rejected' | 'pipeline' | 'prescreen' | 'active'
 */
const Pipeline = {
  reader(t, row) {
    return { s: c => t.str(row, c), raw: c => t.get(row, c) };
  },

  statusOf(rd, st) {
    if (st.key === 'negotiation') {
      if (!rd.s('Actual8.5')) return '';
      const amount = rd.s('Negotiation_Amount');
      return (amount === 'Skipped' || amount === BYPASS) ? amount : 'Done';
    }
    return rd.s(st.statusCol);
  },

  enabled_: null,

  /** Stages listed in ENABLED_STAGES are in use; the others are treated as cleared. */
  isEnabled(key) {
    if (key === 'decision' || key === 'prescreen') return true;
    if (!this.enabled_) {
      const list = Settings.list('ENABLED_STAGES');
      this.enabled_ = new Set(list.length ? list : STAGES.map(s => s.key));
    }
    return this.enabled_.has(key);
  },

  enabledKeys() { return STAGES.map(s => s.key).filter(k => this.isEnabled(k)); },

  isCleared(st, status) {
    return !this.isEnabled(st.key) || status === 'Skipped' || status === BYPASS || st.pass.includes(status);
  },

  locate(rd) {
    const finalStatus = rd.s('Final_Status');
    if (STATUS.HIRED.includes(finalStatus)) {
      return { type: 'hired', key: 'hired', step: '9', label: 'Hired', status: finalStatus, since: toDate_(rd.raw('Actual10')) };
    }
    // Rejected: the LATEST stage marked 'Rejected'
    for (let i = STAGES.length - 1; i >= 0; i--) {
      const s = STAGES[i];
      if (s.statusCol && rd.s(s.statusCol) === 'Rejected') {
        return { type: 'rejected', key: s.key, step: s.step, label: s.label, status: 'Rejected', since: toDate_(rd.raw(s.actualCol)) };
      }
    }
    const screening = rd.s('Screening_Status');
    if (screening === 'Rejected') {
      return { type: 'rejected', key: 'prescreen', step: '3', label: PRESCREEN.label, status: 'Rejected', since: toDate_(rd.raw('Timestamp')) };
    }
    if (screening === 'Pipeline') {
      return { type: 'pipeline', key: 'prescreen', step: '3', label: PRESCREEN.label, status: 'Pipeline', since: toDate_(rd.raw('Timestamp')) };
    }
    if (screening !== 'Shortlisted') {
      return { type: 'prescreen', key: 'prescreen', step: '3', label: PRESCREEN.label, status: screening || 'Pending', since: toDate_(rd.raw('Timestamp')) };
    }
    for (let i = 0; i < STAGES.length; i++) {
      const s = STAGES[i];
      const status = this.statusOf(rd, s);
      if (!this.isCleared(s, status)) {
        const prevActual = i === 0 ? PRESCREEN.actualCol : STAGES[i - 1].actualCol;
        return {
          type: 'active', key: s.key, step: s.step, label: s.label, status: status || 'Pending',
          since: toDate_(rd.raw(prevActual)) || toDate_(rd.raw('Timestamp'))
        };
      }
    }
    return { type: 'hired', key: 'hired', step: '9', label: 'Hired', status: finalStatus, since: null };
  }
};


// ============================================================================
// 9. TRANSITION ENGINE  —  standard way to complete a stage
// ============================================================================
/**
 * Always performs the same steps, in order:
 *   1. Status + remark + actor + actual date (+ any extra fields)
 *   2. If rejected: Screening_Status = 'Rejected'
 *   3. If cleared: apply the skip plan to the following stages
 *   4. Next stage's planned date (only if empty and not a formula)
 *   5. Sync LEAD_MASTER
 *   6. Invalidate the dashboard cache
 * Send emails AFTER calling this function (persist data first, then notify).
 *
 *   Transition.apply('CAN-0012', 'iqtest', { status: 'Passed', remarks: '...', actor: user.name,
 *                                            extra: { IQ_Score: 14 } })
 */
/** The signed-in user of the current request (set in rpc); used to record who changed a candidate's outcome */
let CURRENT_USER_ = null;
/** Names of route modules that were not found in the project (filled by allRoutes_) */
let MISSING_ROUTES_ = [];

const Transition = {
  apply(candidateId, stageKey, opts) {
    opts = opts || {};
    const st = STAGE_BY_KEY[stageKey];
    if (!st) throw new AppError('Invalid stage: ' + stageKey, 500);

    return withLock_(() => {
      const t = Db.table('CANDIDATES');
      const ri = t.findIndex('Candidate ID', candidateId);
      if (ri < 0) throw new AppError('Candidate ' + candidateId + ' was not found.', 404);
      const rowNum = t.rowNumber(ri);
      const now = new Date();
      const status = opts.status;

      const patch = Object.assign({}, opts.extra || {});
      if (st.statusCol && status !== undefined) patch[st.statusCol] = status;
      if (st.remarkCol && opts.remarks !== undefined) patch[st.remarkCol] = opts.remarks;
      if (st.actorCol && opts.actor) patch[st.actorCol] = opts.actor;
      if (opts.markActual !== false) patch[st.actualCol] = now;
      if (status === 'Rejected') patch.Screening_Status = 'Rejected';
      t.update(rowNum, patch);

      const cleared = (st.key === 'negotiation') || status === 'Skipped' || status === BYPASS || (st.pass || []).includes(status);
      let skipped = [];
      if (cleared) {
        skipped = this.applySkipPlan_(t, ri, st, now);
        const lastDone = skipped.length ? skipped[skipped.length - 1] : st;
        const pc = this.nextPlannedCol_(lastDone);
        if (pc && t.has(pc) && !t.get(t.rows[ri], pc)) {
          t.update(rowNum, { [pc]: addDays_(now, this.plannedDays_(pc)) });
        }
      }

      const loc = Pipeline.locate(Pipeline.reader(t, t.rows[ri]));
      this.writeOutcome_(t, ri, loc, now, opts.outcomeLabel);
      this.syncLead_(candidateId, loc, opts.leadAction || `${st.label}: ${status || 'Done'}`, now);
      Cache_.bump('dash');
      return { location: loc, skipped: skipped.map(s => s.label) };
    });
  },

  /** Candidate_Data columns that record the outcome and who decided it */
  OUTCOME_COLS: { text: 'Final Status of candidate', by: 'Final_Status_By', at: 'Final_Status_At' },

  /** "Rejected at Active Calling" / "Pipeline at Pre-Screening" / "Hired" / '' while still in process */
  outcomeText_(loc, label) {
    if (loc.type === 'rejected') return 'Rejected at ' + (label || loc.label);
    if (loc.type === 'pipeline') return 'Pipeline at ' + (label || loc.label);
    if (loc.type === 'hired') return 'Hired';
    return '';
  },

  /** Updates the outcome columns when the outcome changes (cleared again when a candidate is brought back) */
  writeOutcome_(t, ri, loc, now, label) {
    const C = this.OUTCOME_COLS;
    if (!t.has(C.text)) return;
    const text = this.outcomeText_(loc, label);
    if (text === t.str(t.rows[ri], C.text)) return;
    const patch = {};
    patch[C.text] = text;
    patch[C.by] = text ? (CURRENT_USER_ && CURRENT_USER_.name ? CURRENT_USER_.name : 'System') : '';
    patch[C.at] = text ? now : '';
    t.update(t.rowNumber(ri), patch, { ignoreMissing: true });
  },

  /** Days until a stage is due, from that stage's own SLA (SLA_CALLING, SLA_IQ ...); STEP_TAT_DAYS if it has none */
  plannedDays_(plannedCol) {
    const st = STAGES.find(s => s.plannedCol === plannedCol);
    const fallback = Settings.num('STEP_TAT_DAYS', 1);
    return st && st.sla ? Settings.num(st.sla, fallback) : fallback;
  },

  /** Planned-date column of the next ENABLED stage (disabled stages are passed over) */
  nextPlannedCol_(fromStage) {
    const start = fromStage.key === 'prescreen' ? 0 : STAGES.indexOf(fromStage) + 1;
    for (let i = start; i < STAGES.length; i++) {
      if (Pipeline.isEnabled(STAGES[i].key)) return STAGES[i].plannedCol;
    }
    return fromStage.nextPlannedCol;
  },

  /** Applies the skip plan saved at shortlisting (Skip_Steps) once the preceding stage is cleared */
  applySkipPlan_(t, ri, fromStage, now) {
    const row = t.rows[ri];
    if (!t.has('Skip_Steps')) return [];
    const plan = parseSkipPlan_(t.str(row, 'Skip_Steps'));
    if (!plan.length) return [];
    const by = t.str(row, 'Screened_By');
    const remark = 'Bypassed as planned at shortlisting' + (by ? ' (by ' + by + ')' : '');
    const start = fromStage.key === 'prescreen' ? 0 : STAGES.indexOf(fromStage) + 1;
    const patch = {};
    const done = [];
    for (let i = start; i < STAGES.length; i++) {
      const s = STAGES[i];
      if (!Pipeline.isEnabled(s.key)) continue;
      if (!plan.includes(s.key)) break;
      if (s.key === 'negotiation') {
        if (t.str(row, s.actualCol)) break;
        patch.Negotiation_Amount = BYPASS;
      } else {
        if (!s.statusCol || t.str(row, s.statusCol)) break;
        patch[s.statusCol] = BYPASS;
      }
      patch[s.remarkCol] = remark;
      patch[s.actualCol] = now;
      done.push(s);
    }
    if (done.length) t.update(t.rowNumber(ri), patch, { ignoreMissing: true });
    return done;
  },

  syncLead_(candidateId, loc, action, now) {
    const lt = Db.tryTable('LEADS');
    if (!lt || !lt.has('Lead_ID')) return;
    const li = lt.findIndex('Lead_ID', candidateId);
    if (li < 0) return;
    lt.update(lt.rowNumber(li), {
      Current_Stage: loc.type === 'hired' ? 'Hired' : loc.label,
      Status: loc.type === 'rejected' ? 'Inactive' : 'Active',
      LastAction: action,
      Timestamp: now
    }, { ignoreMissing: true });
  }
};


// ============================================================================
// 10. AUDIT, TOKENS, MAILER
// ============================================================================
const Audit = {
  log(user, action, entity, details) {
    try {
      const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEETS.AUDIT.name);
      if (!sh) return;
      sh.appendRow([
        new Date(),
        user ? (user.email || user.name || '') : 'system',
        action,
        entity || '',
        typeof details === 'string' ? details : JSON.stringify(details || '')
      ]);
    } catch (e) {
      console.warn('Audit log failed: ' + e);
    }
  }
};

/**
 * One-time links (email approvals, candidate upload links, ...).
 * One active token per (kind, id): issuing a new link invalidates the previous one.
 * Expired tokens are removed by cleanupExpiredTokens() (see installTriggers() in Setup.gs [System]).
 */
const Tokens = {
  PREFIX: 'TK_',
  props_() { return PropertiesService.getScriptProperties(); },
  key_(kind, id) { return this.PREFIX + kind + '_' + digest_(id); },

  issue(kind, id, data, days) {
    const token = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
    this.props_().setProperty(this.key_(kind, id), JSON.stringify({
      t: token, x: Date.now() + Number(days || 7) * 86400000, d: data || {}
    }));
    return token;
  },

  /** Returns the stored data, or throws an AppError with a user-friendly reason */
  verify(kind, id, token) {
    const raw = this.props_().getProperty(this.key_(kind, id));
    if (!raw) throw new AppError('This link has already been used or is no longer valid.');
    let rec;
    try { rec = JSON.parse(raw); } catch (e) { throw new AppError('This link is no longer valid.'); }
    if (!token || !safeEq_(rec.t, token)) throw new AppError('This link is no longer valid. A newer link may have been sent.');
    if (Date.now() > rec.x) throw new AppError('This link has expired. Please ask HR to send a new one.');
    return rec.d || {};
  },

  revoke(kind, id) { this.props_().deleteProperty(this.key_(kind, id)); },

  cleanup() {
    const props = this.props_();
    const all = props.getProperties();
    let removed = 0;
    Object.keys(all).forEach(k => {
      if (k.indexOf(this.PREFIX) !== 0) return;
      try { if (Date.now() > JSON.parse(all[k]).x) { props.deleteProperty(k); removed++; } }
      catch (e) { props.deleteProperty(k); removed++; }
    });
    return removed;
  }
};

/**
 * HTML emails, all in the same plain format as the letter emails (no card, no coloured title bar):
 * the logo (or the company name) on the right, then the body. Escape every dynamic value with esc_().
 */
const Mailer = {
  brand() { return Settings.str('COMPANY_NAME', 'HEECPL'); },

  /** The logo for emails and public pages: only a real https image link ('' for empty, http or the sample placeholder) */
  logo() {
    const u = Settings.str('COMPANY_LOGO_URL');
    return /^https:\/\//i.test(u) && !/ABC123xyz/.test(u) ? u : '';
  },

  /** Top line of every email: the logo on the right, or the company name in capitals */
  top(company) {
    const logo = this.logo();
    return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:0 0 28px"><tr>' +
      '<td align="right" style="padding:8px 0">' +
      (logo
        ? '<img src="' + esc_(logo) + '" alt="' + esc_(company) + '" height="40" style="height:40px;width:auto;max-width:220px;border:0">'
        : '<span style="font-size:18px;font-weight:700;letter-spacing:1px;color:#1e3a8a">' + esc_(String(company).toUpperCase()) + '</span>') +
      '</td></tr></table>';
  },

  /** title: kept for the callers (the email subject says it); the body has its own greeting and sign-off */
  layout(title, bodyHtml) {
    return '<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6;color:#222">' + this.top(this.brand()) + bodyHtml + '</div>';
  },

  button(href, label) {
    return '<p style="margin:22px 0"><a href="' + esc_(href) + '" target="_blank" ' +
      'style="background:#1e3a8a;color:#ffffff;padding:10px 22px;text-decoration:none;border-radius:6px;font-weight:bold;display:inline-block">' +
      esc_(label) + '</a></p>';
  },

  /** rows: [[label, value], ...] */
  details(rows) {
    return '<table style="border-collapse:collapse;margin:14px 0;font-size:14px">' +
      rows.map(([k, v]) => '<tr><td style="padding:6px 18px 6px 0;color:#555;vertical-align:top">' + esc_(k) + ':</td>' +
        '<td style="padding:6px 0;font-weight:bold;color:#222">' + esc_(v || '-') + '</td></tr>').join('') +
      '</table>';
  },

  /** o.fromName: sender name shown in the inbox (default: COMPANY_NAME + ' HR') */
  send(o) {
    const msg = { to: o.to, subject: o.subject, htmlBody: o.html, name: o.fromName || this.brand() + ' HR' };
    if (o.cc) msg.cc = o.cc;
    if (o.attachments && o.attachments.length) msg.attachments = o.attachments;
    MailApp.sendEmail(msg);
  }
};


// ============================================================================
// 11. RPC ROUTER  —  the single server entry point for the browser
// ============================================================================
/**
 * Browser:  google.script.run.rpc(token, 'dashboard.load', { viewAs: [...] })
 * Returns:  { ok: true, data } | { ok: false, code, error }
 * code 401 = session expired → the browser shows the login screen
 */
/**
 * Job Approval is view-only for the roles in APPROVAL_READONLY_ROLES (default: Doer).
 * rpc() refuses any job / approval action that would approve, reject, hold or re-send for them,
 * whatever the browser shows. Reading (bootstrap, list, view, track, status...) stays allowed.
 */
const RoleGuard = {
  readOnly(user) {
    const roles = Settings.list('APPROVAL_READONLY_ROLES').map(r => r.toLowerCase());
    return !!user && roles.includes(String(user.role || '').toLowerCase());
  },
  /** Job Posting tab (jobs, approvals, JD templates) for roles in JOBS_ALL_ROLES: every requisition, not only their own */
  allJobs(user, action) {
    if (!user || !/^(jobs?|approvals?|fms|requisitions?|jdtpl)\./i.test(String(action || ''))) return false;
    const roles = Settings.list('JOBS_ALL_ROLES').map(r => r.toLowerCase());
    return roles.includes(String(user.role || '').toLowerCase());
  },
  /** Approval step an action is for, read from the request data or the action name → 'HR' | 'MGMT' | 'MD' | '' */
  stageOf(action, p) {
    const pick = v => {
      const s = String(v == null ? '' : v).toLowerCase().replace(/[^a-z]/g, '');
      if (!s) return '';
      if (/^(hr|hrapproval|hrstage|hrstep|hrteam|humanresources?)$/.test(s)) return 'HR';
      if (/^(mgmt|management|manager|mgmtapproval|managementapproval|mgmtstage)$/.test(s)) return 'MGMT';
      if (/^(md|mdapproval|managingdirector|director)$/.test(s)) return 'MD';
      return '';
    };
    for (const k of ['stage', 'step', 'level', 'approvalStage', 'approver', 'approverType', 'approvalType', 'role', 'type']) {
      const st = pick(p && p[k]);
      if (st) return st;
    }
    const a = String(action || '');
    if (/mgmt|manage/i.test(a)) return 'MGMT';
    if (/(?:^|[._])md|md(?=approv|decid|reject|hold)/i.test(a)) return 'MD';
    if (/(?:^|[._])hr|hr(?=approv|decid|reject|hold)/i.test(a)) return 'HR';
    return '';
  },

  /** APPROVAL_STEP_ROLES "HR=HR Head; MGMT=Management; MD=MD" → { HR: ['hr'], MGMT: ['management'], MD: ['md'] } */
  stepRoles_() {
    const out = {};
    Settings.str('APPROVAL_STEP_ROLES', 'HR=HR Head; MGMT=Management; MD=MD').split(';').forEach(part => {
      const m = part.split('=');
      if (m.length < 2) return;
      const k = m[0].trim().toUpperCase().replace('MANAGEMENT', 'MGMT');
      out[k] = m[1].split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
    });
    return out;
  },

  /** Admin (full access) can act on every step; everyone else only on the steps given to their role */
  canActOn(user, stage) {
    if (!stage || !user || Access.isFull(user)) return true;
    const roles = this.stepRoles_()[stage];
    return !roles || roles.includes(String(user.role || '').toLowerCase());
  },

  isApprovalChange(action) {
    const a = String(action || '');
    return /^(jobs?|approvals?|fms|requisitions?)\./i.test(a) &&
      /approv|reject|decid|decision|withdraw|hold|resend|remind/i.test(a) &&
      !/bootstrap|list|load|get|view|track|status|history|preview|download|summary/i.test(a);
  }
};

/**
 * Job approvals: who approved each step, and only your own requisitions.
 *   Before an approval action runs, the approval columns of FMS are noted; afterwards every step that
 *   changed gets "<Step>_Approved_By" = "Name (Role)" and "<Step>_Approved_At" = now.
 *   An approval through the e-mail link is recorded as "<approver email> (email link)".
 *   A non-admin who changed a requisition they are not responsible for has the change undone.
 * Works with any approval action (it only looks at the sheet), so the Job Posting code needs no changes.
 */
const APPROVAL_STEP_COLS = {
  HR:   { col: 'HR_Approved',         by: 'HR_Approved_By',         at: 'HR_Approved_At',         mail: 'HR_Mail' },
  MGMT: { col: 'Management_Approved', by: 'Management_Approved_By', at: 'Management_Approved_At', mail: 'Management_Mail' },
  MD:   { col: 'MD_Status_1.5',       by: 'MD_Approved_By',         at: 'MD_Approved_At',         mail: 'MD_Mail' }
};

const ApprovalAudit = {
  REQ_KEYS: ['req', 'reqNo', 'requestNo', 'request_no', 'Request_No', 'reqId', 'jobId', 'requisition', 'id'],
  WATCH: ['Approval_Status'],

  /** Request number sent with the action, if any */
  reqOf(p) {
    for (const k of this.REQ_KEYS) {
      const v = p && p[k];
      if ((typeof v === 'string' || typeof v === 'number') && String(v).trim()) return String(v).trim();
    }
    return '';
  },

  cols_(t) {
    const c = [];
    Object.keys(APPROVAL_STEP_COLS).forEach(k => { if (t.has(APPROVAL_STEP_COLS[k].col)) c.push(APPROVAL_STEP_COLS[k].col); });
    this.WATCH.forEach(x => { if (t.has(x)) c.push(x); });
    return c;
  },

  /** Request_No → current values of the approval columns */
  snapshot() {
    Db.reset('FMS');
    const t = Db.tryTable('FMS');
    if (!t) return null;
    const cols = this.cols_(t), snap = {};
    t.rows.forEach(r => {
      const id = t.str(r, 'Request_No');
      if (id) snap[id] = cols.reduce((o, c) => { o[c] = t.get(r, c); return o; }, {});
    });
    return { cols, snap };
  },

  /** Stamps who / when on changed steps; undoes changes outside the user's scope → [denied request numbers] */
  record(before, user, scope) {
    if (!before) return [];
    return withLock_(() => {
      Db.reset('FMS');
      const t = Db.table('FMS');
      const now = new Date();
      const denied = [];
      t.rows.forEach((r, ri) => {
        const id = t.str(r, 'Request_No');
        const old = before.snap[id];
        if (!old) return;
        const changed = before.cols.filter(c => String(t.get(r, c)) !== String(old[c]));
        if (!changed.length) return;
        if (user && scope && !Access.canSeeReq(scope, id)) {
          const undo = {};
          changed.forEach(c => { undo[c] = old[c]; });
          t.update(t.rowNumber(ri), undo, { ignoreMissing: true });
          denied.push(id);
          return;
        }
        const patch = {};
        Object.keys(APPROVAL_STEP_COLS).forEach(k => {
          const S = APPROVAL_STEP_COLS[k];
          if (!changed.includes(S.col) || !String(t.get(r, S.col)).trim()) return;
          const mail = t.has(S.mail) ? t.str(r, S.mail).split(/[,;\s]+/).find(x => /@/.test(x)) : '';
          const who = user ? `${user.name} (${user.role})` : (mail ? `${mail} (email link)` : 'Email link');
          if (t.has(S.by)) patch[S.by] = who;
          if (t.has(S.at)) patch[S.at] = now;
        });
        if (Object.keys(patch).length) t.update(t.rowNumber(ri), patch, { ignoreMissing: true });
      });
      if (denied.length && user) Audit.log(user, 'approval.denied', denied.join(','), 'change undone: not responsible');
      return denied;
    });
  }
};



function rpc(token, action, payload) {
  const started = Date.now();
  let changes = false;
  try {
    const routes = allRoutes_();
    const route = routes[action];
    if (!route) {
      throw new AppError('Unknown action: ' + action +
        (MISSING_ROUTES_.length ? '. These server files or functions are missing: ' + MISSING_ROUTES_.join(', ') : ''), 404);
    }

    let user = null;
    if (!route.public) {
      user = Auth.verify(token);
      if (!user) return { ok: false, code: 401, error: 'Your session has expired. Please sign in again.' };
      if (route.roles && !route.roles.includes(user.role)) {
        throw new AppError('You do not have permission to perform this action.', 403);
      }
      if (RoleGuard.readOnly(user) && RoleGuard.isApprovalChange(action)) {
        throw new AppError('Job Approval is view-only for your role. HR or Management give the approval.', 403);
      }
      if (RoleGuard.isApprovalChange(action)) {
        const step = RoleGuard.stageOf(action, payload);
        if (!RoleGuard.canActOn(user, step)) {
          const name = { HR: 'HR', MGMT: 'Management', MD: 'MD' }[step] || step;
          throw new AppError(`The ${name} approval is view-only for you. Only ${name} or an Admin can approve or reject it.`, 403);
        }
      }
    }
    payload = payload || {};
    const ctx = { user, viewAs: payload.viewAs };
    ctx.allJobs = RoleGuard.allJobs(user, action);
    CURRENT_USER_ = user;
    // Job approvals: only your own requisitions (Admin: all); who approved each step is recorded
    const approval = RoleGuard.isApprovalChange(action);
    if (approval && user && !Access.isFull(user)) {
      const req = ApprovalAudit.reqOf(payload);
      if (req && !Access.canSeeReq(Access.scope(ctx), req)) {
        throw new AppError(`You can approve only the requisitions you are responsible for. ${req} belongs to someone else.`, 403);
      }
    }
    // Page lists: answered from the script cache when the same person asked within READ_CACHE.TTL
    if (user && READ_CACHE.ACTIONS.includes(action)) {
      const key = [action, user.email, user.role, Access.scopeKey(ctx), ctx.allJobs ? 1 : 0, JSON.stringify(payload)].join('|');
      const json = Cache_.getJson('dash', key, READ_CACHE.TTL, () => {
        const d = route.handler(payload, ctx);
        return JSON.stringify(d === undefined ? null : d);
      });
      return { ok: true, json, ms: Date.now() - started };
    }
    changes = !READ_CACHE.isRead(action);
    const before = approval ? ApprovalAudit.snapshot() : null;
    const data = route.handler(payload, ctx);
    if (before) {
      const denied = ApprovalAudit.record(before, user, user && !Access.isFull(user) ? Access.scope(ctx) : null);
      if (denied.length) {
        throw new AppError(`You can approve only the requisitions you are responsible for (${denied.join(', ')}). The change was undone.`, 403);
      }
    }
    const json = JSON.stringify(data === undefined ? null : data);
    // Big answers travel as one JSON string: much faster through google.script.run than a nested object
    if (json.length > 20000) return { ok: true, json, ms: Date.now() - started };
    return { ok: true, data: JSON.parse(json), ms: Date.now() - started };
  } catch (e) {
    const known = e instanceof AppError;
    if (!known) console.error('[' + action + '] ' + (e && e.stack ? e.stack : e));
    return {
      ok: false,
      code: known ? e.code : 500,
      error: known ? e.message : 'Server error: ' + (e && e.message ? e.message : e)
    };
  } finally {
    // A change (even one that failed half way) makes every cached page list out of date
    if (changes) { try { Cache_.bump('dash'); } catch (e) { /* cache unavailable */ } }
  }
}

/** Installable "on change" trigger (see installTriggers): an edit made straight in the sheet clears the cached lists */
function hrmsSheetChanged() {
  Cache_.bump('dash');
}

/**
 * Every tab file contributes its routes here:
 *   Code.gs         routes_core_
 *   Code.gs [DashboardServer]    routes_dashboard_
 *   Code.gs [JobPosting]   routes_jobs_
 *   Code.gs [Recruitment]  routes_recruit_, routes_docs_
 *   Setup.gs [System]       routes_system_
 * New tabs (Code.gs [Onboarding], Code.gs [Exit] ...) add their routes_xxx_ to this list.
 */
function allRoutes_() {
  const names = ['routes_core_', 'routes_dashboard_', 'routes_jobs_', 'routes_jdtpl_', 'routes_approvaltrack_',
                 'routes_dropdown_', 'routes_tracker_', 'routes_recruit_', 'routes_docs_', 'routes_onboarding_', 'routes_letters_', 'routes_exit_', 'routes_flow_', 'routes_system_'];
  const fns = [routes_core_, routes_jdtpl_];   // these two are defined in this file
  const lookup = {
    routes_dashboard_:     () => typeof routes_dashboard_     === 'function' ? routes_dashboard_     : null,
    routes_jobs_:          () => typeof routes_jobs_          === 'function' ? routes_jobs_          : null,
    routes_approvaltrack_: () => typeof routes_approvaltrack_ === 'function' ? routes_approvaltrack_ : null,
    routes_dropdown_:      () => typeof routes_dropdown_      === 'function' ? routes_dropdown_      : null,
    routes_tracker_:       () => typeof routes_tracker_       === 'function' ? routes_tracker_       : null,
    routes_recruit_:       () => typeof routes_recruit_       === 'function' ? routes_recruit_       : null,
    routes_docs_:          () => typeof routes_docs_          === 'function' ? routes_docs_          : null,
    routes_onboarding_:    () => typeof routes_onboarding_    === 'function' ? routes_onboarding_    : null,
    routes_letters_:       () => typeof routes_letters_       === 'function' ? routes_letters_       : null,
    routes_exit_:          () => typeof routes_exit_          === 'function' ? routes_exit_          : null,
    routes_flow_:          () => typeof routes_flow_          === 'function' ? routes_flow_          : null,
    routes_system_:        () => typeof routes_system_        === 'function' ? routes_system_        : null
  };
  const missing = [];
  names.forEach(n => {
    if (n === 'routes_core_' || n === 'routes_jdtpl_') return;
    const f = lookup[n]();
    if (f) fns.push(f); else missing.push(n);
  });
  MISSING_ROUTES_ = missing;
  if (missing.length) console.warn('Missing server route functions: ' + missing.join(', '));
  return Object.assign.apply(null, [{}].concat(fns.map(f => f())));
}
function routes_core_() {
  return {
    'auth.login':     { public: true, handler: p => Auth.login(p.email, p.password) },
    'auth.me':        { handler: (p, ctx) => ({ user: ctx.user }) },
    'system.ping':    { handler: () => ({ at: Date.now() }) },
    'auth.logoutAll': { handler: (p, ctx) => Auth.logoutAll(ctx.user) },
    'auth.switchRole': { handler: (p, ctx) => Auth.switchRole(ctx.user, Recruit.clean_(p.role, 40)) },
    'app.bootstrap':  { handler: (p, ctx) => {
      const full = Access.isFull(ctx.user);
      return {
        user: ctx.user,
        roles: Users.rolesOf(ctx.user.email),
        version: APP.VERSION,
        isAdmin: ctx.user.role === 'Admin',
        canViewAs: full,
        viewAsUsers: full ? Users.namesByTag('RES') : [],
        settings: Settings.publicView(),
        company: Settings.str('COMPANY_NAME', 'HEECPL'),
        enabledStages: Pipeline.enabledKeys(),
        sheetUrl: SpreadsheetApp.getActiveSpreadsheet().getUrl()
      };
    } }
  };
}


// ============================================================================
// 12. WEB ENTRY
// ============================================================================
/**
 * Pages:
 *   (default)              Internal HRMS app (Index.html)
 *   ?page=approve&...      Job approval from email link (Public.html [Public_Approval], token protected)
 *   ?page=docs&...         Candidate document upload (Public.html [Public_DocUpload], token protected)
 *   ?page=exitform&...     Exit interview form for a leaving employee (Public.html [Public_ExitForm], token protected)
 */
/** Web app entry: the page of this system, with the Central Dashboard theme (Code.gs [HubTheme]). */
function doGet(e) { return hubTheme_(doGetApp_(e), e); }

function doGetApp_(e) {
  const page = (e && e.parameter && e.parameter.page) || '';
  const company = Settings.str('COMPANY_NAME', 'HEECPL');
  let t;
  let title = 'Recruitment';
  if (page === 'approve') {
    t = HtmlService.createTemplate(htmlSection_('Public_Approval'));
    t.ctxJson = JSON.stringify(Jobs.emailContext_(e.parameter)).replace(/</g, '\\u003c');
    title = 'Job Approval - ' + company;
  } else if (page === 'docs') {
    t = HtmlService.createTemplate(htmlSection_('Public_DocUpload'));
    let docCtx = null;
    try { docCtx = Docs.publicContext_(e.parameter); }
    catch (err) { docCtx = { ok: false, error: 'Server error: ' + (err && err.message ? err.message : err) }; }
    if (!docCtx || typeof docCtx !== 'object') docCtx = { ok: false, error: 'This link is invalid or has expired.' };
    t.ctxJson = JSON.stringify(docCtx).replace(/</g, '\\u003c');
    title = 'Upload Documents - ' + company;
  } else if (page === 'exitform') {
    t = HtmlService.createTemplate(htmlSection_('Public_ExitForm'));
    let fctx = null;
    try { fctx = Exit.formContext_(e.parameter); }
    catch (err) { fctx = { ok: false, error: 'Server error: ' + (err && err.message ? err.message : err) }; }
    t.ctxJson = JSON.stringify(fctx).replace(/</g, '\\u003c');
    title = 'Exit Interview Form - ' + (fctx && fctx.company ? fctx.company : company);
  } else {
    t = HtmlService.createTemplate(htmlSection_('Index'));
    // Opened from the Central Dashboard: sign in with the hub user's email (see Code.gs [HubAccess])
    const hub = hubSignIn_(e);
    t.hubJson = JSON.stringify(hub).replace(/</g, '\\u003c');
  }
  t.company = company;
  t.logo = Settings.str('COMPANY_LOGO_URL');
  return t.evaluate()
    .setTitle(title)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1.0')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/**
 * The HTML files hold several pages each. Every page starts with a line  <!-- @@SECTION name -->
 * and ends where the next one starts. This says which file a section is in.
 */
const HTML_SECTIONS = {
  Index: ['Index', 'Page_Dashboard', 'Page_JobPosting', 'Page_Recruitment', 'Page_Onboarding', 'LetterMaker', 'Page_Exit', 'Page_System', 'Page_Flow'],
  Public: ['Public_Approval', 'Public_DocUpload', 'Public_ExitForm'],
  Assets: ['Styles', 'Logo', 'LetterAssets']
};
const HTML_FILE_TEXT_ = {};   // each file is read once per request

/** The text of one section, exactly as written in the file */
function htmlSection_(name) {
  const file = Object.keys(HTML_SECTIONS).find(f => HTML_SECTIONS[f].includes(name));
  if (!file) throw new Error('Unknown HTML section: ' + name);
  if (!HTML_FILE_TEXT_[file]) {
    HTML_FILE_TEXT_[file] = HtmlService.createTemplateFromFile(file).getRawContent().replace(/\r\n/g, '\n');
  }
  const text = HTML_FILE_TEXT_[file];
  const mark = '<!-- @@SECTION ' + name + ' -->\n';
  const at = text.indexOf(mark);
  if (at < 0) throw new Error('Section ' + name + ' was not found in ' + file + '.html');
  const start = at + mark.length;
  const next = text.indexOf('\n<!-- @@SECTION ', start);
  return next < 0 ? text.slice(start).replace(/\n$/, '') : text.slice(start, next);
}

/** Puts a section (styles, tab pages) into a page */
function include(name) {
  return HtmlService.createHtmlOutput(htmlSection_(name)).getContent();
}




// ============================================================================
// JD TEMPLATES — admin-uploaded Word templates with {{placeholders}}
// ============================================================================
/**
 * 1. Admin uploads a .docx with {{placeholders}}. It is converted to a Google Doc and kept in
 *    FOLDER_JD_TEMPLATES (created automatically). Needs the "Drive API" advanced service
 *    (Apps Script editor → Services → + → Drive API → Add).
 * 2. Preview: a temporary copy is filled with the job's values and returned as a PDF; the copy is deleted.
 * 3. Attach:  the filled PDF is saved in "JD Templates / Generated JDs" and linked to the requisition
 *    (FMS JD_File_Link + JD_Title). Without a requisition the PDF link is just returned (job form hook).
 * Default template: script property JD_TPL_DEFAULT. Placeholders found at upload are kept in the file description.
 */
const JD_PLACEHOLDERS = [
  { name: 'Job Title', col: 'Designation' },
  { name: 'Department', col: 'Department' },
  { name: 'Request ID', col: 'Request_No' },
  { name: 'Experience', col: 'Experience_Required' },
  { name: 'CTC', col: 'OFFERING CTC (in LPA)' },
  { name: 'Vacancies', col: 'Vacancy' },
  { name: 'Location', col: 'Work_Location' },
  { name: 'Qualification', col: 'Qualification' },
  { name: 'Skills', col: 'Essential_Skills' },
  { name: 'Job Description', col: 'JD' },
  { name: 'Job Type', col: 'JOB_Type' },
  { name: 'Profile Type', col: 'Profile Type' },

  { name: 'Remarks', col: 'Remarks' },
  { name: 'Requested By', col: 'Requested_By' },
  { name: 'Responsible Person', col: 'Responsible_Person' },
  { name: 'Company Name', setting: 'COMPANY_NAME' },
  { name: 'Company Address', setting: 'COMPANY_ADDRESS' },
  { name: 'HR Email', setting: 'COMPANY_HR_EMAIL' },
  { name: 'Date', today: true }
];

const JdTemplates = {
  MAX_MB: 10,
  DEFAULT_PROP: 'JD_TPL_DEFAULT',

  key_(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); },

  /** "{{ Job  Title }}" in any letter case → RE2 pattern used by findText */
  pattern_(name) {
    return '(?i)\\{\\{\\s*' + name.split(/\s+/).map(w => w.replace(/[^A-Za-z0-9]/g, '')).join('\\s*') + '\\s*\\}\\}';
  },

  PH_CUSTOM: 'JD_PH_CUSTOM',
  PH_HIDDEN: 'JD_PH_HIDDEN',
  RETIRED: ['Gender', 'Urgency'],

  readJson_(key) {
    try { const v = JSON.parse(PropertiesService.getScriptProperties().getProperty(key) || '[]'); return Array.isArray(v) ? v : []; }
    catch (e) { return []; }
  },
  hidden_() { return this.readJson_(this.PH_HIDDEN); },
  custom_() { return this.readJson_(this.PH_CUSTOM); },

  /** Placeholders in use: built-in ones not removed, plus the admin's custom ones */
  all_() {
    const gone = this.hidden_().concat(this.RETIRED).map(n => this.key_(n));
    return JD_PLACEHOLDERS.filter(x => !gone.includes(this.key_(x.name))).map(x => Object.assign({ builtin: true }, x))
      .concat(this.custom_());
  },

  /** Names whose leftover {{tokens}} are blanked in generated JDs */
  retired_() { return this.hidden_().concat(this.RETIRED); },

  /** Admin: add, remove or restore placeholders */
  managePlaceholder(p, ctx) {
    const op = String(p.op || '');
    return withLock_(() => {
      let hidden = this.hidden_(), custom = this.custom_(), message = '';
      if (op === 'add') {
        const name = String(p.name || '').replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
        if (!/^[A-Za-z0-9 ]{2,40}$/.test(name)) throw new AppError('Use 2 to 40 letters, numbers or spaces for the name.');
        if (this.all_().some(x => this.key_(x.name) === this.key_(name))) throw new AppError(`{{${name}}} already exists.`);
        const isCol = p.kind === 'column';
        const value = String(p.value || '').trim().slice(0, 500);
        if (!value) throw new AppError(isCol ? 'Choose the sheet column.' : 'Enter the fixed text.');
        if (isCol && !Db.table('FMS').has(value)) throw new AppError(`Column "${value}" does not exist in the FMS sheet.`);
        custom.push(isCol ? { name, col: value } : { name, text: value });
        hidden = hidden.filter(n => this.key_(n) !== this.key_(name));
        message = `{{${name}}} added.`;
      } else if (op === 'remove') {
        const x = this.all_().find(y => this.key_(y.name) === this.key_(p.name));
        if (!x) throw new AppError('Placeholder not found.', 404);
        custom = custom.filter(c => this.key_(c.name) !== this.key_(x.name));
        if (!hidden.some(n => this.key_(n) === this.key_(x.name))) hidden.push(x.name);
        message = `{{${x.name}}} removed. Existing templates will show it empty.`;
      } else if (op === 'restore') {
        hidden = [];
        message = 'Removed built-in placeholders restored.';
      } else {
        throw new AppError('Unknown action.');
      }
      const props = PropertiesService.getScriptProperties();
      props.setProperty(this.PH_CUSTOM, JSON.stringify(custom));
      props.setProperty(this.PH_HIDDEN, JSON.stringify(hidden));
      Audit.log(ctx.user, 'jdtpl.placeholder', op, String(p.name || ''));
      return { message };
    });
  },

  hasDriveApi_() {
    try { return typeof Drive !== 'undefined' && !!Drive.Files; } catch (e) { return false; }
  },

  /** Admin (full access) plus the roles in JD_TEMPLATE_ROLES (default HR) manage templates */
  managerRoles_() {
    const full = Settings.list('FULL_ACCESS_ROLES');
    return Array.from(new Set((full.length ? full : ['Admin']).concat(Settings.list('JD_TEMPLATE_ROLES'))));
  },

  canManage_(ctx) { return this.managerRoles_().includes(ctx.user.role); },

  folder_() {
    const id = Settings.str('FOLDER_JD_TEMPLATES');
    if (id) { try { return DriveApp.getFolderById(id); } catch (e) { /* folder gone: create again */ } }
    let root;
    try { root = DriveApp.getFolderById(Settings.str('FOLDER_ROOT')); } catch (e) { root = DriveApp.getRootFolder(); }
    const it = root.getFoldersByName('JD Templates');
    const f = it.hasNext() ? it.next() : root.createFolder('JD Templates');
    Settings.save('FOLDER_JD_TEMPLATES', f.getId(), 'system');
    return f;
  },

  outFolder_() {
    const parent = this.folder_();
    const it = parent.getFoldersByName('Generated JDs');
    return it.hasNext() ? it.next() : parent.createFolder('Generated JDs');
  },

  /** A template file, checked to really be one of our templates */
  tplFile_(id) {
    let f;
    try { f = DriveApp.getFileById(String(id || '')); } catch (e) { throw new AppError('Template not found. Refresh the page.', 404); }
    if (f.getMimeType() !== MimeType.GOOGLE_DOCS || f.isTrashed()) throw new AppError('Template not found. Refresh the page.', 404);
    const folderId = this.folder_().getId();
    const parents = f.getParents();
    while (parents.hasNext()) if (parents.next().getId() === folderId) return f;
    throw new AppError('This file is not a JD template.', 403);
  },

  meta_(f) { try { return JSON.parse(f.getDescription() || '{}'); } catch (e) { return {}; } },

  /** Body + every header and footer of a document */
  sections_(doc) {
    const out = [doc.getBody()];
    const parent = doc.getBody().getParent();
    for (let i = 0; i < parent.getNumChildren(); i++) {
      const c = parent.getChild(i), t = c.getType();
      if (t === DocumentApp.ElementType.HEADER_SECTION) out.push(c.asHeaderSection());
      else if (t === DocumentApp.ElementType.FOOTER_SECTION) out.push(c.asFooterSection());
    }
    return out;
  },

  /** Placeholders written in a template → { found: [known names], unknown: [typos / unsupported] } */
  scan_(docId) {
    const doc = DocumentApp.openById(docId);
    const text = this.sections_(doc).map(s => s.getText()).join('\n');
    const known = {};
    this.all_().forEach(x => { known[this.key_(x.name)] = x.name; });
    const found = new Set(), unknown = new Set();
    (text.match(/\{\{[^{}]{1,60}\}\}/g) || []).forEach(m => {
      const k = this.key_(m);
      if (known[k]) found.add(known[k]); else unknown.add(m.trim());
    });
    return { found: Array.from(found), unknown: Array.from(unknown) };
  },

  list(p, ctx) {
    // Reading the Drive folder is slow (about 1.5 s): the list is kept for 10 minutes and is cleared
    // whenever a template is uploaded, renamed, deleted or made the default
    const templates = Cache_.get('jdtpl', 'all', 600, () => {
      const folder = this.folder_();
      const def = PropertiesService.getScriptProperties().getProperty(this.DEFAULT_PROP) || '';
      const out = [];
      const it = folder.getFilesByType(MimeType.GOOGLE_DOCS);
      while (it.hasNext()) {
        const f = it.next();
        const m = this.meta_(f);
        out.push({
          id: f.getId(), name: f.getName(), url: f.getUrl(), updated: f.getLastUpdated().toISOString(),
          by: m.by || '', found: m.found || [], unknown: m.unknown || [], isDefault: f.getId() === def
        });
      }
      out.sort((a, b) => (b.isDefault - a.isDefault) || a.name.localeCompare(b.name));
      return out;
    });
    const scope = Access.scope(ctx);
    const jobs = Recruit.jobMap_();
    return {
      templates,
      placeholders: this.all_().map(x => ({ name: x.name, from: x.col || (x.setting ? 'Settings: ' + x.setting : x.text ? 'Fixed text' : "Today's date") })),
      hiddenCount: this.hidden_().length,
      columns: (Db.tryTable('FMS') ? Db.tryTable('FMS').headers : []).filter(Boolean),
      jobs: Object.keys(jobs).map(k => jobs[k]).filter(j => Access.canSeeReq(scope, j.id))
        .sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }))
        .map(j => ({ id: j.id, title: j.title, department: j.department, status: j.status })),
      canManage: this.canManage_(ctx),
      driveApi: this.hasDriveApi_(),
      maxMb: this.MAX_MB
    };
  },

  upload(p, ctx) {
    if (!this.hasDriveApi_()) {
      throw new AppError('Word files cannot be converted yet. In the Apps Script editor open Services → + → Drive API → Add, then try again.', 500);
    }
    const f = p.file || {};
    if (!f.data || !/\.docx$/i.test(String(f.name || ''))) throw new AppError('Upload a Word file (.docx).');
    if (Math.floor(String(f.data).length * 3 / 4) > this.MAX_MB * 1024 * 1024) throw new AppError(`The file is larger than ${this.MAX_MB} MB.`);
    const name = Recruit.clean_(p.name, 80) || String(f.name).replace(/\.docx$/i, '');
    const folder = this.folder_();
    const blob = Utilities.newBlob(Utilities.base64Decode(f.data), MimeType.MICROSOFT_WORD, f.name);

    let id;
    try {
      id = Drive.Files.create
        ? Drive.Files.create({ name, mimeType: MimeType.GOOGLE_DOCS, parents: [folder.getId()] }, blob).id            // Drive API v3
        : Drive.Files.insert({ title: name, mimeType: MimeType.GOOGLE_DOCS, parents: [{ id: folder.getId() }] }, blob, { convert: true }).id;  // v2
    } catch (e) {
      throw new AppError('The Word file could not be converted: ' + (e && e.message ? e.message : e), 500);
    }

    const scan = this.scan_(id);
    const file = DriveApp.getFileById(id);
    // Managers open "Edit in Google Docs" with their own account: share inside the company domain
    try { file.setSharing(DriveApp.Access.DOMAIN_WITH_LINK, DriveApp.Permission.EDIT); }
    catch (e) { console.warn('Template sharing blocked by domain policy: ' + e); }
    file.setDescription(JSON.stringify({ by: ctx.user.name, found: scan.found, unknown: scan.unknown, original: f.name }));
    const props = PropertiesService.getScriptProperties();
    if (!props.getProperty(this.DEFAULT_PROP)) props.setProperty(this.DEFAULT_PROP, id);
    Cache_.bump('jdtpl');
    Audit.log(ctx.user, 'jdtpl.upload', id, { name, found: scan.found.length, unknown: scan.unknown });

    let message = `Template "${name}" uploaded with ${scan.found.length} placeholder${scan.found.length === 1 ? '' : 's'}.`;
    if (!scan.found.length) message += ' No placeholders were found, so every JD from it will look the same.';
    if (scan.unknown.length) message += ` Not recognised: ${scan.unknown.join(', ')}. Check the spelling against the list.`;
    return { message, id, found: scan.found, unknown: scan.unknown };
  },

  setDefault(p, ctx) {
    const f = this.tplFile_(p.id);
    PropertiesService.getScriptProperties().setProperty(this.DEFAULT_PROP, f.getId());
    Cache_.bump('jdtpl');
    Audit.log(ctx.user, 'jdtpl.default', f.getId(), f.getName());
    return { message: `"${f.getName()}" is now the default template.` };
  },

  rename(p, ctx) {
    const f = this.tplFile_(p.id);
    const name = Recruit.clean_(p.name, 80);
    if (!name) throw new AppError('Enter a name.');
    f.setName(name);
    Cache_.bump('jdtpl');
    Audit.log(ctx.user, 'jdtpl.rename', f.getId(), name);
    return { message: 'Template renamed.' };
  },

  remove(p, ctx) {
    const f = this.tplFile_(p.id);
    const name = f.getName();
    f.setTrashed(true);
    const props = PropertiesService.getScriptProperties();
    if (props.getProperty(this.DEFAULT_PROP) === f.getId()) props.deleteProperty(this.DEFAULT_PROP);
    Cache_.bump('jdtpl');
    Audit.log(ctx.user, 'jdtpl.delete', f.getId(), name);
    return { message: `Template "${name}" deleted. It stays in Drive's trash for 30 days.` };
  },

  /** Values for every placeholder: requisition row (if any) → overridden by values typed in the form → settings / date */
  values_(p, scope) {
    const vals = {};
    const req = Recruit.clean_(p.req, 50);
    if (req) {
      if (!Access.canSeeReq(scope, req)) throw new AppError(`You do not have access to ${req}.`, 403);
      Db.reset('FMS');
      const t = Db.table('FMS');
      const ri = t.findIndex('Request_No', req);
      if (ri < 0) throw new AppError(`Requisition ${req} was not found.`, 404);
      this.all_().forEach(x => {
        if (!x.col || !t.has(x.col)) return;
        const v = t.get(t.rows[ri], x.col);
        vals[x.name] = v instanceof Date ? fmtDate_(v, 'dd MMM yyyy') : String(v == null ? '' : v).trim();
      });
    }
    // New requisition (not saved yet): show the number it will get when saved
    if (!req) {
      Db.reset('FMS');
      vals['Request ID'] = Jobs.nextId_(Db.table('FMS'));
    }
    const given = p.values || {};
    this.all_().forEach(x => {
      let v = given[x.name];
      if (v === undefined && x.col) v = given[x.col];
      if (v !== undefined && v !== null && String(v).trim() !== '') vals[x.name] = String(v).trim().slice(0, 5000);
      if (x.setting) vals[x.name] = Settings.str(x.setting);
      if (x.today) vals[x.name] = fmtDate_(new Date(), 'dd MMM yyyy');
      if (x.text) vals[x.name] = x.text;
    });
    return { vals, req };
  },

  /** Fills a temporary copy of the template and returns it as a PDF blob (the copy is always deleted) */
  fill_(tpl, vals, title, keep) {
    const copy = tpl.makeCopy((keep ? '~ JD draft ' : '~ JD preview ') + title, this.outFolder_());
    try {
      const doc = DocumentApp.openById(copy.getId());
      const sections = this.sections_(doc);
      this.all_().concat(this.retired_().map(n => ({ name: n }))).forEach(x => {
        const re = this.pattern_(x.name);
        const val = String(vals[x.name] == null ? '' : vals[x.name]);
        sections.forEach(s => {
          // Replace one match at a time: the value is inserted as plain text, so any character is safe
          for (let guard = 0, r = s.findText(re); r && guard < 300; guard++, r = s.findText(re)) {
            const el = r.getElement().asText();
            const start = r.getStartOffset();
            el.deleteText(start, r.getEndOffsetInclusive());
            if (val) el.insertText(start, val);
          }
        });
      });
      doc.saveAndClose();
      const pdf = copy.getAs(MimeType.PDF).setName(title + '.pdf');
      if (keep) this.lastDraft_ = copy;
      return pdf;
    } finally {
      if (!keep) copy.setTrashed(true);
    }
  },

  title_(vals) { return (vals['Job Title'] || 'Job') + ' – JD' + (vals['Request ID'] ? ' (' + vals['Request ID'] + ')' : ''); },

  preview(p, ctx) {
    const tpl = this.tplFile_(p.templateId);
    const { vals } = this.values_(p, Access.scope(ctx));
    const pdf = this.fill_(tpl, vals, this.title_(vals), true);
    const meta = this.meta_(tpl);
    const empty = (meta.found || []).filter(n => !String(vals[n] || '').trim());
    if (Math.random() < 0.1) this.cleanDrafts_();
    return { name: pdf.getName(), data: Utilities.base64Encode(pdf.getBytes()), empty, docId: this.lastDraft_ ? this.lastDraft_.getId() : '' };
  },

  /** A kept draft (Google Doc) of this module, checked by name and folder */
  draftFile_(id) {
    let f;
    try { f = DriveApp.getFileById(String(id || '')); } catch (e) { throw new AppError('The draft was not found. Open the preview again.', 404); }
    if (f.isTrashed() || f.getName().indexOf('~ JD draft') !== 0) throw new AppError('The draft was not found. Open the preview again.', 404);
    const outId = this.outFolder_().getId();
    const parents = f.getParents();
    while (parents.hasNext()) if (parents.next().getId() === outId) return f;
    throw new AppError('This file is not a JD draft.', 403);
  },

  /** Drafts older than 24 hours are moved to the trash */
  cleanDrafts_() {
    try {
      const cutoff = Date.now() - 86400000;
      const it = this.outFolder_().searchFiles("title contains '~ JD draft' and trashed = false");
      while (it.hasNext()) { const f = it.next(); if (f.getLastUpdated().getTime() < cutoff) f.setTrashed(true); }
    } catch (e) { console.warn('Draft cleanup failed: ' + e); }
  },

  /** Opens the draft for editing in Google Docs (shared inside the domain) */
  editLink(p) {
    const f = this.draftFile_(p.docId);
    try { f.setSharing(DriveApp.Access.DOMAIN_WITH_LINK, DriveApp.Permission.EDIT); }
    catch (e) { console.warn('Draft sharing blocked by domain policy: ' + e); }
    return { url: f.getUrl() };
  },

  /** Latest (edited) draft as PDF or DOCX, base64 */
  exportDraft(p) {
    const f = this.draftFile_(p.docId);
    const base = f.getName().replace(/^~ JD draft /, '').replace(/[\\/:*?"<>|]+/g, ' ');
    if (String(p.format).toLowerCase() === 'docx') {
      const res = UrlFetchApp.fetch(
        'https://www.googleapis.com/drive/v3/files/' + f.getId() + '/export?mimeType=' + encodeURIComponent(MimeType.MICROSOFT_WORD),
        { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true });
      if (res.getResponseCode() !== 200) throw new AppError('The Word file could not be created (' + res.getResponseCode() + ').', 500);
      return { name: base + '.docx', mime: MimeType.MICROSOFT_WORD, data: Utilities.base64Encode(res.getContent()) };
    }
    return { name: base + '.pdf', mime: 'application/pdf', data: Utilities.base64Encode(f.getAs(MimeType.PDF).getBytes()) };
  },

  discard(p) {
    try { this.draftFile_(p.docId).setTrashed(true); } catch (e) { /* already gone */ }
    return { done: true };
  },

  attach(p, ctx) {
    const tpl = this.tplFile_(p.templateId);
    const scope = Access.scope(ctx);
    const { vals, req } = this.values_(p, scope);
    const title = this.title_(vals);
    // If the user edited a draft, the edited draft is the JD; otherwise fill the template again
    const pdfBlob = p.docId ? this.draftFile_(p.docId).getAs(MimeType.PDF).setName(title + '.pdf') : this.fill_(tpl, vals, title);
    const file = this.outFolder_().createFile(pdfBlob);
    if (p.docId) { try { this.draftFile_(p.docId).setTrashed(true); } catch (e) { /* ignore */ } }
    // A JD is published on job portals, so anyone with the link may view it
    try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); }
    catch (e) { console.warn('JD sharing blocked by domain policy: ' + e); }
    const url = file.getUrl();

    if (req) {
      withLock_(() => {
        Db.reset('FMS');
        const t = Db.table('FMS');
        const ri = t.findIndex('Request_No', req);
        if (ri < 0) throw new AppError(`Requisition ${req} was not found.`, 404);
        t.update(t.rowNumber(ri), { JD_File_Link: url, JD_Title: title }, { ignoreMissing: true });
      });
      Cache_.bump('dash');
    }
    Audit.log(ctx.user, 'jdtpl.attach', req || file.getId(), { template: tpl.getName(), file: file.getId() });
    return {
      message: req ? `JD attached to ${req}.` : 'JD created. It will be linked when the job is saved.',
      url, fileId: file.getId(), name: file.getName()
    };
  }
};

function routes_jdtpl_() {
  const roles = JdTemplates.managerRoles_();
  return {
    'jdtpl.list':       { handler: (p, ctx) => JdTemplates.list(p, ctx) },
    'jdtpl.preview':    { handler: (p, ctx) => JdTemplates.preview(p, ctx) },
    'jdtpl.attach':     { handler: (p, ctx) => JdTemplates.attach(p, ctx) },
    'jdtpl.editLink':   { handler: (p, ctx) => JdTemplates.editLink(p) },
    'jdtpl.export':     { handler: (p, ctx) => JdTemplates.exportDraft(p) },
    'jdtpl.discard':    { handler: (p, ctx) => JdTemplates.discard(p) },
    'jdtpl.upload':     { roles, handler: (p, ctx) => JdTemplates.upload(p, ctx) },
    'jdtpl.setDefault': { roles, handler: (p, ctx) => JdTemplates.setDefault(p, ctx) },
    'jdtpl.rename':     { roles, handler: (p, ctx) => JdTemplates.rename(p, ctx) },
    'jdtpl.delete':     { roles, handler: (p, ctx) => JdTemplates.remove(p, ctx) },
    'jdtpl.placeholder': { roles, handler: (p, ctx) => JdTemplates.managePlaceholder(p, ctx) }
  };
}

/** Reads one column of the Dropdowns sheet (unique, non-empty values) */
const DropdownMaster = {
  list(col) {
    const t = Db.tryTable('DROPDOWNS');
    if (!t || !t.has(col)) return [];
    const seen = new Set();
    return t.rows.map(r => t.str(r, col)).filter(v => v && !seen.has(v) && seen.add(v));
  }
};
function checkRoutes() {
  Logger.log('routes_dashboard_: ' + typeof routes_dashboard_);
  Logger.log('Dashboard: ' + typeof Dashboard);
  Logger.log('routes_exit_: ' + typeof routes_exit_);
}


function testDocsLink() {
  const token = 'PASTE_THE_TOKEN_HERE';   // the text after token= in the email link
  const r = Docs.publicContext_({ page: 'docs', ref: 'CAN-0004', token: token });
  Logger.log(JSON.stringify(r));
}

function testOnboardingList() {
  Db.reset('CANDIDATES');
  const t = Db.table('CANDIDATES');
  const r = t.rows.find(x => t.str(x, 'Candidate ID') === 'CAN-0006');
  Logger.log(r
    ? 'Final_Status=[' + t.str(r, 'Final_Status') + ']  Name=[' + t.str(r, 'Candidate_Name') + ']  Request=[' + t.str(r, 'Request_No') + ']'
    : 'CAN-0006 not found in the CANDIDATES sheet');
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// SECTION: HubTheme  -  CENTRAL DASHBOARD: dark / light theme
////////////////////////////////////////////////////////////////////////////////////////////////////

/*****************************************************************
 *  HUB THEME  -  dark mode of this system, switched by the theme toggle of the Central Dashboard.
 *
 *  Same file in every system. The master copy is tools/shared/HubTheme.gs and CI checks that every
 *  copy is identical, so change the master and copy it (node tools/ci/sync-hub-theme.js).
 *
 *  In the system only doGet is wrapped:
 *      function doGet(e) { return hubTheme_(doGetApp_(e), e); }
 *
 *  How it works
 *   - The hub opens the system with &hubTheme=dark|light, and sends { type: 'hubTheme', theme } to the
 *     system when the user switches the theme. The page also asks the hub once when it loads.
 *   - Dark mode reads the page's own CSS and adds a dark copy of its colours under html.hub-dark:
 *     surfaces become dark slate, text becomes light, brand colours (orange buttons, green / red
 *     badges) stay. Colours that scripts set inline are converted too. Bootstrap 5.3 pages also get
 *     its own dark mode (data-bs-theme). Light mode removes all of it: the page is as before.
 *   - Opened directly (not in the hub) the page stays light unless the link says hubTheme=dark.
 *****************************************************************/

/** Adds the theme script to an HTML page. Anything else (JSON, text, redirects) is returned as it is. */
function hubTheme_(out, e) {
  try {
    if (!out || typeof out.getContent !== 'function' || typeof out.setContent !== 'function' ||
        typeof out.setXFrameOptionsMode !== 'function') return out;
    var p = (e && e.parameter) || {};
    var t = p.hubTheme === 'dark' || p.hubTheme === 'light' ? p.hubTheme : '';
    var tag = '<script>(' + hubThemeClient_.toString() + ')(' + JSON.stringify(t) + ');</' + 'script>';
    var html = String(out.getContent() || '');
    var i = html.search(/<\/head\s*>/i);
    out.setContent(i >= 0 ? html.slice(0, i) + tag + html.slice(i) : tag + html);
  } catch (err) { /* the theme must never break the page */ }
  return out;
}

/* Runs in the BROWSER (sent to the page as text). No Apps Script services here. */
function hubThemeClient_(initial) {
  if (window.__hubTheme) return;
  var H = window.__hubTheme = { cur: 'light' };
  var root = document.documentElement;
  var KEY = 'hubTheme';
  var SLATE = 220;                                     // hue of the dark surfaces (matches the hub)

  /* ---------- colours ---------- */
  var cx = null, parsed = {};
  function parse(str) {
    str = String(str).trim().toLowerCase();
    if (parsed.hasOwnProperty(str)) return parsed[str];
    var c = null, m;
    if ((m = /^#([0-9a-f]{3,8})$/.exec(str))) {
      var h = m[1];
      if (h.length === 3 || h.length === 4) h = h.split('').map(function (x) { return x + x; }).join('');
      if (h.length === 6 || h.length === 8) {
        c = { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16),
              a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1 };
      }
    } else if ((m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,\/]\s*([\d.]+%?))?\s*\)$/.exec(str))) {
      var al = m[4] === undefined ? 1 : (m[4].slice(-1) === '%' ? parseFloat(m[4]) / 100 : parseFloat(m[4]));
      c = { r: +m[1], g: +m[2], b: +m[3], a: al };
    } else if (str === 'transparent') {
      c = { r: 0, g: 0, b: 0, a: 0 };
    } else if (/^(hsla?\(|[a-z]+$)/.test(str) && str !== 'currentcolor' && str !== 'inherit' && str !== 'initial' &&
               str !== 'unset' && str !== 'none' && str !== 'auto') {
      try {                                            // named colours and hsl(): let the browser read them
        cx = cx || document.createElement('canvas').getContext('2d');
        cx.fillStyle = '#010203'; cx.fillStyle = str; var a1 = cx.fillStyle;
        cx.fillStyle = '#040506'; cx.fillStyle = str; var a2 = cx.fillStyle;
        if (a1 === a2) c = parse(a1);
      } catch (e) { c = null; }
    }
    parsed[str] = c;
    return c;
  }
  function hsl(c) {
    var r = c.r / 255, g = c.g / 255, b = c.b / 255;
    var mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, h = 0, s = 0, d = mx - mn;
    if (d) {
      s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
      h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
      h *= 60;
    }
    return { h: h, s: s, l: l };
  }
  function out(h, s, l, a) {
    s = Math.max(0, Math.min(1, s)); l = Math.max(0, Math.min(1, l));
    var q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
    function f(t) {
      t = (t % 360 + 360) % 360 / 360;
      var v = t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p;
      return Math.round(v * 255);
    }
    return rgba(f(h + 120), f(h), f(h - 120), a);
  }
  function rgba(r, g, b, a) {
    return a >= 1 ? 'rgb(' + r + ', ' + g + ', ' + b + ')' : 'rgba(' + r + ', ' + g + ', ' + b + ', ' + (Math.round(a * 1000) / 1000) + ')';
  }

  /* role: page (html / body), bg, text, border, shadow */
  function conv(c, role) {
    if (!c.a) return null;                                       // transparent stays
    var x = hsl(c), s = x.s, l = x.l, a = c.a, neutral = s < 0.2 || (l > 0.95 && s < 0.6);
    if (role === 'shadow') return rgba(0, 0, 0, Math.min(0.6, a * 2 + 0.08));
    if (role === 'page') return out(SLATE, 0.16, 0.068, 1);
    if (role === 'bg') {
      if (a < 0.4) {
        if (!neutral) return null;                               // a light tint of a brand colour reads well on dark
        return l < 0.5 ? rgba(255, 255, 255, Math.min(0.14, a * 1.1 + 0.02)) : out(SLATE, 0.14, 0.12, a);
      }
      if (l >= 0.8) {
        if (neutral || l > 0.88) return out(SLATE, 0.14, 0.085 + (l - 0.8) * 0.33, a);    // white / cream card = dark slate
        return out(x.h, Math.min(s, 0.35), 0.17 + (l - 0.8) * 0.25, a);                   // pastel badge: soft tint
      }
      if (l >= 0.55) return neutral ? out(SLATE, 0.11, 0.165 + (0.8 - l) * 0.3, a) : out(x.h, s * 0.92, l * 0.9, a);
      if (!neutral && l >= 0.4) return out(x.h, s * 0.92, l * 0.9, a);   // brand surfaces: a little calmer
      return null;                                               // dark colours stay
    }
    if (role === 'text') {
      if (a < 0.4 && neutral && l < 0.5) return rgba(232, 234, 237, Math.min(1, a * 1.4 + 0.1));
      if (neutral) return l < 0.62 ? out(SLATE, 0.1, 0.93 - l * 0.5, a) : null;
      if (l < 0.56) return out(x.h, Math.min(s, 0.8) * (l < 0.22 ? 0.45 : 1), 0.68 + (0.56 - l) * 0.25, a);   // very dark brand text: soft tint
      return null;
    }
    /* border */
    if (a < 0.4) return neutral ? rgba(255, 255, 255, Math.max(0.08, Math.min(0.16, a * 0.9))) : null;
    if (neutral) return l > 0.5 ? out(SLATE, 0.1, 0.2 + (1 - l) * 0.3, a) : out(SLATE, 0.1, 0.3, a);
    if (l > 0.8) return out(x.h, Math.min(s, 0.5), 0.32, a);
    return null;
  }

  var COLOR_RE = /#[0-9a-fA-F]{3,8}\b|(?:rgba?|hsla?)\([^()]*\)|\b(?:white|black|transparent|gray|grey|silver|whitesmoke|gainsboro|lightgr[ae]y|darkgr[ae]y|dimgr[ae]y|ghostwhite|snow|ivory|beige|linen|aliceblue|azure|honeydew|mintcream|seashell|oldlace|floralwhite|lavender|lightyellow|lightcyan|cornsilk|antiquewhite|papayawhip|blanchedalmond|bisque|mistyrose|lavenderblush|red|green|blue|orange|navy|maroon|darkred|darkgreen|darkblue)\b/g;
  var VAR_RE = /var\(\s*(--[\w-]+)\s*(?:,\s*((?:[^()]|\([^()]*\))*))?\)/g;
  var vars = {};
  function resolveVars(v, depth) {
    if (v.indexOf('var(') < 0 || depth > 4) return v;
    var cs = null;
    return resolveVars(v.replace(VAR_RE, function (all, name, fb) {
      var r = '';
      try { cs = cs || getComputedStyle(root); r = cs.getPropertyValue(name).trim(); } catch (e) { r = ''; }
      if (!r && vars[name]) r = vars[name];
      if (!r && fb) r = fb.trim();
      return r || all;
    }), (depth || 0) + 1);
  }
  var convCache = {};
  function convValue(v, role) {
    var k = role + '|' + v;
    if (convCache.hasOwnProperty(k)) return convCache[k];
    var res = resolveVars(String(v), 0), changed = res !== v;
    res = res.replace(COLOR_RE, function (tok) {
      var c = parse(tok);
      if (!c) return tok;
      var n = conv(c, role);
      if (n === null) return tok;
      changed = true;
      return n;
    });
    var r = changed && res.indexOf('var(') < 0 ? res : v;
    convCache[k] = r;
    return r;
  }

  /* ---------- the page's CSS -> a dark copy ---------- */
  var PROPS = [['color', 'text'], ['background-color', 'bg'], ['background-image', 'bg'],
    ['border-top-color', 'border'], ['border-right-color', 'border'], ['border-bottom-color', 'border'],
    ['border-left-color', 'border'], ['outline-color', 'border'], ['box-shadow', 'shadow'],
    ['text-shadow', 'shadow'], ['fill', 'text'], ['stroke', 'text'], ['caret-color', 'text'],
    ['text-decoration-color', 'text'], ['column-rule-color', 'border']];
  var SHORT = [['background', 'bg'], ['border', 'border'], ['border-top', 'border'], ['border-right', 'border'],
    ['border-bottom', 'border'], ['border-left', 'border'], ['border-color', 'border'], ['outline', 'border']];

  function splitSel(sel) {
    var parts = [], depth = 0, cur = '';
    for (var i = 0; i < sel.length; i++) {
      var ch = sel[i];
      if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') depth--;
      if (ch === ',' && !depth) { parts.push(cur); cur = ''; } else cur += ch;
    }
    parts.push(cur);
    return parts.map(function (p) { return p.trim(); }).filter(String);
  }
  var PAGE_RE = /^(html|body|:root)$/i;
  var LOGO_RE = /logo|brand-mark|brand-img/i;
  function scope(part) {
    if (/^(html|:root)(?![\w-])/i.test(part)) return part.replace(/^(html|:root)/i, 'html.hub-dark');
    return 'html.hub-dark ' + part;
  }
  /* one rule: decls = [{ p: property, v: value, imp: true/false }] in source order */
  var COLOR_PROP = /^(color|fill|stroke|caret-color|text-decoration-color|background(-color|-image)?|(border|outline|column-rule)(-(top|right|bottom|left|block|inline)(-(start|end))?)?(-color)?|box-shadow|text-shadow)$/;
  function roleOf(p) {
    if (/shadow$/.test(p)) return 'shadow';
    if (/^background/.test(p)) return 'bg';
    if (/^(border|outline|column-rule)/.test(p)) return 'border';
    return 'text';
  }
  function emitRule(selectorText, decls) {
    var parts = splitSel(selectorText || '');
    if (!parts.length || !decls.length) return '';
    var page = parts.every(function (p) { return PAGE_RE.test(p); });
    var hasBg = decls.some(function (d) { return /^background/.test(d.p); });
    // logo boxes stay white: named like a logo, or a box that holds only an image
    var keepBg = hasBg && (parts.every(function (p) { return LOGO_RE.test(p); }) ||
      parts.every(function (p) {
        try { return !!document.querySelector(p + ' > img:only-child'); } catch (e) { return false; }
      }));
    var out = '';
    decls.forEach(function (d) {
      var role = roleOf(d.p), v = d.v;
      if (role === 'bg' && keepBg) return;
      if (role === 'bg' && page && d.p !== 'background-image') role = 'page';
      var nv = convValue(v, role);
      out += d.p + ':' + nv + (d.imp ? ' !important' : '') + ';';
    });
    return out ? parts.map(scope).join(',') + '{' + out + '}' : '';
  }

  /* the page's own <style> text (the browser loses shorthands written with var(), the text keeps them) */
  function closeOf(str, j) {                               // index of the } matching the { at j
    var depth = 0, q = '';
    for (var k = j; k < str.length; k++) {
      var ch = str[k];
      if (q) { if (ch === '\\') k++; else if (ch === q) q = ''; continue; }
      if (ch === '"' || ch === "'") q = ch;
      else if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (!depth) return k; }
    }
    return str.length;
  }
  function declsOf(body) {
    var list = [], depth = 0, q = '', cur = '';
    function push(x) {
      var i = x.indexOf(':');
      if (i < 1 || x.indexOf('{') >= 0) return;
      var p = x.slice(0, i).trim().toLowerCase(), v = x.slice(i + 1).trim(), imp = false;
      if (/!\s*important\s*$/i.test(v)) { imp = true; v = v.replace(/!\s*important\s*$/i, '').trim(); }
      if (p.indexOf('--') === 0) { vars[p] = v; return; }
      if (v && COLOR_PROP.test(p)) list.push({ p: p, v: v, imp: imp });
    }
    for (var k = 0; k < body.length; k++) {
      var ch = body[k];
      if (q) { cur += ch; if (ch === '\\') { cur += body[++k] || ''; } else if (ch === q) q = ''; continue; }
      if (ch === '"' || ch === "'") q = ch;
      else if (ch === '(') depth++;
      else if (ch === ')') depth--;
      if (ch === ';' && depth <= 0) { push(cur); cur = ''; } else cur += ch;
    }
    push(cur);
    return list;
  }
  function textCss(str) {
    var css = '', i = 0;
    while (i < str.length) {
      var j = str.indexOf('{', i), sc = str.indexOf(';', i);
      if (j < 0) break;
      if (sc >= 0 && sc < j && /^\s*@/.test(str.slice(i, sc))) { i = sc + 1; continue; }   // @import / @charset
      var pre = str.slice(i, j).trim(), k = closeOf(str, j), body = str.slice(j + 1, k);
      if (/^@(media|supports|container|layer)\b/i.test(pre)) { var inner = textCss(body); if (inner) css += pre + '{' + inner + '}'; }
      else if (pre && pre.charAt(0) !== '@') css += emitRule(pre, declsOf(body));
      i = k + 1;
    }
    return css;
  }

  /* other stylesheets (rules added by scripts): read through the browser */
  function ruleCss(rule) {
    var st = rule.style, decls = [];
    for (var i = 0; i < st.length; i++) if (st[i].indexOf('--') === 0) vars[st[i]] = st.getPropertyValue(st[i]).trim();
    PROPS.concat(SHORT).forEach(function (p) {
      var v = st.getPropertyValue(p[0]);
      if (!v || (p[0] === 'background-image' && v.indexOf('gradient') < 0)) return;
      if (SHORT.indexOf(p) >= 0 && v.indexOf('var(') < 0) return;           // longhands already cover it
      decls.push({ p: p[0], v: v, imp: !!st.getPropertyPriority(p[0]) });
    });
    return emitRule(rule.selectorText, decls);
  }
  function rulesCss(list) {
    var css = '';
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      try {
        if (r.type === 1) css += ruleCss(r);
        else if (r.type === 4 && r.media) { var m = rulesCss(r.cssRules); if (m) css += '@media ' + r.media.mediaText + '{' + m + '}'; }
        else if (r.type === 12) { var s = rulesCss(r.cssRules); if (s) css += '@supports ' + r.conditionText + '{' + s + '}'; }
      } catch (e) { /* skip a rule the browser cannot read */ }
    }
    return css;
  }
  function pageCss() {
    var css = '', sheets = document.styleSheets;
    for (var i = 0; i < sheets.length; i++) {
      var sh = sheets[i], node = sh.ownerNode;
      if (node && node.id === 'hubThemeCss') continue;
      try {
        var txt = node && node.tagName === 'STYLE' ? String(node.textContent || '') : '';
        if (txt.trim()) css += textCss(txt.replace(/\/\*[\s\S]*?\*\//g, ''));
        else if (sh.cssRules) css += rulesCss(sh.cssRules);
      } catch (e) { /* another site's stylesheet */ }
    }
    return css;
  }

  var BASE = [
    'html.hub-dark{color-scheme:dark;background-color:#0F1115;scrollbar-color:#3A404C #0F1115}',
    'html.hub-dark body{background-color:#0F1115;color:#E6E8EB}',
    'html.hub-dark-wait body{opacity:0}',
    'html.hub-dark ::selection{background:rgba(245,158,63,.35);color:#fff}',
    ':where(html.hub-dark) a{color:#8AB4F8}',
    ':where(html.hub-dark) input,:where(html.hub-dark) select,:where(html.hub-dark) textarea{background-color:#1A1E26;color:#E6E8EB;border-color:rgba(255,255,255,.14)}',
    ':where(html.hub-dark) ::placeholder{color:#7D8590}',
    'html.hub-theme-anim,html.hub-theme-anim *,html.hub-theme-anim *::before,html.hub-theme-anim *::after{' +
      'transition:background-color .28s ease,color .28s ease,border-color .28s ease,fill .28s ease,box-shadow .28s ease!important}'
  ].join('\n');

  var styleEl = null, builtFor = -1;
  function ensureStyle() {
    if (styleEl && styleEl.parentNode) return styleEl;
    styleEl = document.createElement('style');
    styleEl.id = 'hubThemeCss';
    styleEl.textContent = BASE;
    (document.head || root).appendChild(styleEl);
    return styleEl;
  }
  function build(force) {
    ensureStyle();
    var n = document.styleSheets.length;
    if (!force && n === builtFor) return;
    builtFor = n;
    convCache = {};
    var css = '';
    try { css = pageCss(); } catch (e) { css = ''; }
    styleEl.textContent = BASE + '\n' + css;
    if (styleEl.parentNode && styleEl !== styleEl.parentNode.lastElementChild && styleEl.parentNode === document.head) {
      document.head.appendChild(styleEl);                // keep it after the page's own styles
    }
  }

  /* ---------- colours set inline by the page ---------- */
  var INL = [['color', 'text'], ['background-color', 'bg'], ['background-image', 'bg'], ['border-top-color', 'border'],
    ['border-right-color', 'border'], ['border-bottom-color', 'border'], ['border-left-color', 'border'], ['box-shadow', 'shadow'],
    ['fill', 'text'], ['stroke', 'text']];
  var touched = new Set(), rec = new WeakMap();
  function inline(el) {
    var st = el.style;
    if (!st || !st.length) return;
    var r = rec.get(el) || { o: {}, a: {} }, any = false;
    INL.forEach(function (p) {
      var v = st.getPropertyValue(p[0]);
      if (!v) return;
      if (r.a[p[0]] === v) { any = true; return; }                 // our own value
      if (p[0] === 'background-image' && v.indexOf('gradient') < 0) return;
      var nv = convValue(v, p[1]);
      r.o[p[0]] = v; r.a[p[0]] = nv; any = true;
      if (nv !== v) st.setProperty(p[0], nv, st.getPropertyPriority(p[0]));
    });
    if (any) { rec.set(el, r); touched.add(el); }
  }
  function inlineIn(node) {
    if (!node || node.nodeType !== 1) return;
    if (node.hasAttribute('style')) inline(node);
    var list = node.querySelectorAll('[style]');
    for (var i = 0; i < list.length; i++) inline(list[i]);
  }
  function restoreInline() {
    touched.forEach(function (el) {
      var r = rec.get(el);
      if (!r) return;
      Object.keys(r.o).forEach(function (p) {
        if (el.style.getPropertyValue(p) === r.a[p]) el.style.setProperty(p, r.o[p], el.style.getPropertyPriority(p));
      });
      rec.delete(el);
    });
    touched.clear();
  }

  var mo = null, queue = [], qT = 0, sheetT = 0;
  function flush() {
    qT = 0;
    var q = queue; queue = [];
    if (H.cur !== 'dark') return;
    q.forEach(function (n) { if (n.isConnected) inlineIn(n); });
  }
  function observe() {
    if (mo || !window.MutationObserver) return;
    mo = new MutationObserver(function (list) {
      var restyle = false;
      list.forEach(function (m) {
        if (m.type === 'attributes') { if (m.target.nodeType === 1) queue.push(m.target); return; }
        m.addedNodes.forEach(function (n) {
          if (n.nodeType !== 1) return;
          if (n.tagName === 'STYLE' || (n.tagName === 'LINK' && /stylesheet/i.test(n.rel))) { if (n.id !== 'hubThemeCss') restyle = true; }
          else queue.push(n);
        });
      });
      if (restyle) { clearTimeout(sheetT); sheetT = setTimeout(function () { if (H.cur === 'dark') build(true); }, 60); }
      if (queue.length && !qT) qT = (window.requestAnimationFrame || setTimeout)(flush);
    });
    mo.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['style'] });
  }
  function unobserve() { if (mo) { mo.disconnect(); mo = null; } queue = []; }

  /* ---------- Chart.js ---------- */
  var chartOld = null;
  function charts(dark) {
    var C = window.Chart;
    if (!C || !C.defaults) return;
    try {
      var d = C.defaults, g = d.global || null;
      if (dark) {
        if (!chartOld) chartOld = { c: d.color, b: d.borderColor, g: g ? g.defaultFontColor : undefined };
        d.color = '#C9CED6'; d.borderColor = 'rgba(255,255,255,.10)';
        if (g) g.defaultFontColor = '#C9CED6';
      } else if (chartOld) {
        d.color = chartOld.c; d.borderColor = chartOld.b;
        if (g) g.defaultFontColor = chartOld.g;
        chartOld = null;
      }
      var inst = C.instances || {};
      Object.keys(inst).forEach(function (k) { try { inst[k].update(); } catch (e) { /* ignore */ } });
    } catch (e) { /* ignore */ }
  }

  /* ---------- switch ---------- */
  function apply(t, animate) {
    t = t === 'dark' ? 'dark' : 'light';
    try { sessionStorage.setItem(KEY, t); } catch (e) { /* storage blocked */ }
    if (t === H.cur) return;
    H.cur = t;
    ensureStyle();
    if (animate && document.body && document.getElementsByTagName('*').length < 6000) {
      root.classList.add('hub-theme-anim');
      clearTimeout(H.animT);
      H.animT = setTimeout(function () { root.classList.remove('hub-theme-anim'); }, 420);
    }
    if (t === 'dark') {
      root.setAttribute('data-bs-theme', 'dark');
      build(true);
      root.classList.add('hub-dark');
      if (document.body) inlineIn(document.body);
      observe();
      charts(true);
    } else {
      unobserve();
      root.classList.remove('hub-dark');
      if (root.getAttribute('data-bs-theme') === 'dark') root.removeAttribute('data-bs-theme');
      restoreInline();
      charts(false);
    }
  }
  H.apply = apply;
  H.convValue = convValue;                             // used by the tests

  var saved = '';
  try { saved = sessionStorage.getItem(KEY) || ''; } catch (e) { saved = ''; }
  var want = initial || saved;

  if (want === 'dark') {                                  // dark from the first paint, no white flash
    root.classList.add('hub-dark-wait');
    apply('dark', false);
    var shown = false;
    var show = function () {
      if (shown) return;
      shown = true;
      try { if (H.cur === 'dark') { build(true); if (document.body) inlineIn(document.body); } } catch (e) { /* ignore */ }
      root.classList.remove('hub-dark-wait');
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', show); else show();
    setTimeout(show, 1500);
    window.addEventListener('load', function () { if (H.cur === 'dark') { build(); charts(true); } });
  }

  /* the hub tells the theme; ask it once (opened directly nobody answers and the page stays light) */
  window.addEventListener('message', function (e) {
    var d = e.data;
    if (d && d.type === 'hubTheme' && (d.theme === 'dark' || d.theme === 'light')) apply(d.theme, true);
  });
  try {
    var w = window.parent, n = 0;
    while (w && w !== window && n < 6) {
      try { w.postMessage({ type: 'hubThemeAsk' }, '*'); } catch (e) { /* ignore */ }
      if (w === window.top) break;
      w = w.parent; n++;
    }
  } catch (e) { /* ignore */ }
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// SECTION: HubAccess  -  CENTRAL DASHBOARD: sign in from the hub
////////////////////////////////////////////////////////////////////////////////////////////////////

/*****************************************************************
 *  CENTRAL DASHBOARD ACCESS  (sign in from the hub, no second password)
 *
 *  The Central Dashboard opens HRMS with  ?hubToken=<signed token>&embed=1
 *  doGet checks the hub signature and looks the hub user's email up in the HRMS USERS sheet.
 *  The hub decides who may open HRMS: a hub user missing from USERS is added by itself
 *  (hub admin → Admin, others → Settings HUB_DEFAULT_ROLE, default HR), an inactive row is made active again.
 *  The page gets a normal HRMS session (the same token the login form gives) for the role the person
 *  used last; roles, View As and role switching work as before.
 *  Opened directly (no hub link), HRMS works as before with its own login form.
 *
 *  ONE-TIME SETUP (Project Settings > Script properties of THIS project):
 *    HUB_SECRET    = the hub secret (same value as in the other hub systems)
 *    HUB_SYSTEM_ID = the System ID of HRMS in the hub "Systems" sheet (e.g. SYS-030)
 *  Run checkHubSetup() to check it. In the hub Systems sheet, the URL of HRMS is its /exec link.
 *
 *  3BF CENTRAL DASHBOARD:  ?ssoEmail=..&ssoToken=<signed token>&embed=1   (see ssoCheckToken_)
 *    SSO_SECRET    = the value of SSO_SECRET in the Central Dashboard Code.gs
 *    SSO_SYSTEM_ID = the SystemID of HRMS in the Central "Systems" sheet (only when it is not SYS03)
 *  People already in USERS keep their HRMS role; a new person gets the role set on Central's Access screen.
 *****************************************************************/

var HUB_SYSTEM_LABEL = 'HRMS';

/** Checks the hub signature + expiry. Returns { p: payload } when valid, otherwise { why: reason }. */
function hubCheckToken_(token) {
  var props = PropertiesService.getScriptProperties();
  var secret = String(props.getProperty('HUB_SECRET') || '').trim();
  var parts = String(token || '').split('.');
  if (!secret) return { why: 'Setup missing: Script property HUB_SECRET is not set in the ' + HUB_SYSTEM_LABEL + ' project.' };
  if (parts.length !== 2) return { why: 'The dashboard link is damaged (bad token format).' };
  var sig = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(parts[0], secret));
  var diff = sig.length === parts[1].length ? 0 : 1;             // constant-time compare
  for (var i = 0; i < sig.length && i < parts[1].length; i++) diff |= sig.charCodeAt(i) ^ parts[1].charCodeAt(i);
  if (diff !== 0) return { why: 'HUB_SECRET of ' + HUB_SYSTEM_LABEL + ' does not match the Central Dashboard. Copy it again without spaces.' };
  var p;
  try { p = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString()); }
  catch (err) { return { why: 'The dashboard link is damaged (cannot read the token).' }; }
  if (!p || p.t !== 'launch' || !p.exp) return { why: 'The dashboard link is not a launch link.' };
  if (Date.now() > p.exp) return { why: 'The dashboard link has expired. Please open ' + HUB_SYSTEM_LABEL + ' again from the dashboard.' };
  var myId = String(props.getProperty('HUB_SYSTEM_ID') || '').trim();
  if (myId && String(p.sid) !== myId) {
    return { why: 'HUB_SYSTEM_ID is "' + myId + '" here, but the dashboard opened system "' + p.sid + '" (' + (p.sys || '') + '). Set HUB_SYSTEM_ID = ' + p.sid + '.' };
  }
  return { p: p };                                               // { u, fn, em, sid, sys, r, v, st, exp }
}

/** SystemID of HRMS in the Central Dashboard "Systems" sheet. Script property SSO_SYSTEM_ID overrides it. */
const SSO_SYSTEM_ID_DEFAULT = 'SYS03';

/**
 * Checks the ssoToken of the 3BF Central Dashboard: base64(JSON) + "." + HMAC signature (createToken_ in its Code.gs).
 * The token must be signed with the shared secret, not expired and issued for HRMS (a token made for another
 * system, or Central's own session token, is refused). Returns { p: { em, fn, role } } or { why }.
 */
function ssoCheckToken_(token) {
  const props = PropertiesService.getScriptProperties();
  const secret = String(props.getProperty('SSO_SECRET') || '').trim();
  if (!secret) return { why: 'Setup missing: Script property SSO_SECRET is not set in the HRMS project.' };
  const parts = String(token || '').split('.');
  if (parts.length !== 2) return { why: 'The Central Dashboard link is damaged. Please open HRMS again.' };
  const sig = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(parts[0], secret));
  if (!safeEq_(parts[1], sig)) return { why: 'SSO_SECRET of HRMS does not match the Central Dashboard.' };
  let d;
  try { d = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString()); }
  catch (err) { return { why: 'The Central Dashboard link is damaged. Please open HRMS again.' }; }
  if (!d || !d.x || Date.now() > d.x) return { why: 'The Central Dashboard link has expired. Please open HRMS again from the dashboard.' };
  const myId = String(props.getProperty('SSO_SYSTEM_ID') || SSO_SYSTEM_ID_DEFAULT).trim();
  if (String(d.s || '') !== myId) {
    return { why: 'This link was made for system "' + (d.s || 'none') + '", but HRMS is "' + myId + '". Set the Script property SSO_SYSTEM_ID to the SystemID of HRMS in the Systems sheet.' };
  }
  return { p: { em: d.e, fn: d.n, role: String(d.r || '').trim() } };
}

/**
 * Called from doGet for the main app. Returns null when not opened from the hub, otherwise
 * { embed, token, error }: token = HRMS session token ('' when the user cannot be signed in).
 */
function hubSignIn_(e) {
  var p = (e && e.parameter) || {};
  if (!p.hubToken && !p.ssoToken) return null;
  var out = { embed: p.embed === '1', token: '', error: '' };
  var chk = p.ssoToken ? ssoCheckToken_(p.ssoToken) : hubCheckToken_(p.hubToken);
  if (!chk.p) { out.error = chk.why; return out; }
  var email = String(chk.p.em || '').trim().toLowerCase();
  if (!email) {
    out.error = 'Your Central Dashboard account has no email, so HRMS cannot find you. Ask the admin to add your email in the dashboard Users sheet.';
    return out;
  }
  try {
    out.token = Auth.signInByEmail_(email, 'hub', { name: String(chk.p.fn || chk.p.u || '').trim(), admin: chk.p.r === 'admin', role: chk.p.role || '' });
  } catch (err) {
    out.error = (err && err.message) ? err.message : String(err);
  }
  return out;
}

/** Run once from the editor after setting the Script properties. */
function checkHubSetup() {
  var props = PropertiesService.getScriptProperties();
  Logger.log('SSO_SECRET (3BF Central Dashboard): ' + (props.getProperty('SSO_SECRET') ? 'set' : 'MISSING'));
  Logger.log('SSO_SYSTEM_ID: ' + (props.getProperty('SSO_SYSTEM_ID') || SSO_SYSTEM_ID_DEFAULT + ' (default)'));
  Logger.log('HUB_SECRET: ' + (props.getProperty('HUB_SECRET') ? 'set' : 'MISSING'));
  Logger.log('HUB_SYSTEM_ID: ' + (props.getProperty('HUB_SYSTEM_ID') || '(not set: any hub system id is accepted)'));
  Logger.log('Web app link for the hub Systems sheet: ' + (ScriptApp.getService().getUrl() || 'not deployed yet'));
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// SECTION: Employeemaster  -  EMPLOYEE MASTER
////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * ============================================================================
 *  IFH HRMS v2  —  Code.gs [Employeemaster]   (existing employees, for replacement hiring)
 * ============================================================================
 *  Sheet "Employee_Master" (created by setupDatabase): the client pastes or imports its employee list here.
 *  The Job Creation form uses it when Job Type = Replacement: "Replacing Employee" becomes a search
 *  (name, code, department, designation), and picking someone fills their last CTC.
 *  While the sheet is empty the form works exactly as before (name and CTC typed by hand), and a name
 *  that is not in the list can always be typed.
 *
 *  Columns are found by name, so the client's own headers work too (see EMPLOYEE_COLS).
 *  CTC is read as LPA; a yearly amount in rupees (e.g. 520000) is turned into LPA (5.2).
 *  CTC is sensitive: it is only sent to the roles in EMPLOYEE_CTC_ROLES (default: Admin, HR).
 * ============================================================================
 */

/** Field → accepted column headers (first one found is used) */
const EMPLOYEE_COLS = {
  code:        ['Employee_Code', 'Employee Code', 'Emp Code', 'Emp_Code', 'Employee ID', 'Emp ID', 'Code'],
  name:        ['Employee_Name', 'Employee Name', 'Emp Name', 'Name', 'Full Name'],
  department:  ['Department', 'Function', 'Dept'],
  designation: ['Designation', 'Role', 'Position'],
  location:    ['Location', 'Work Location', 'Branch'],
  ctc:         ['Current_CTC_LPA', 'CTC (LPA)', 'CTC', 'Current CTC', 'Annual CTC', 'Last CTC'],
  status:      ['Status', 'Employee Status', 'Employment Status']
};

const EmployeeMaster = {
  /** Yearly CTC → LPA (values of 1000 and above are taken as rupees) */
  lpa_(v) {
    if (v === '' || v == null) return '';
    const n = Number(String(v).replace(/[^0-9.]/g, ''));
    if (!n) return '';
    return Math.round((n >= 1000 ? n / 100000 : n) * 100) / 100;
  },

  canSeeCtc_(user) {
    let roles = [];
    try { roles = Settings.list('EMPLOYEE_CTC_ROLES'); } catch (e) { roles = []; }
    if (!roles.length) roles = ['Admin', 'HR'];
    return !!user && roles.map(r => r.toLowerCase()).includes(String(user.role || '').toLowerCase());
  },

  /** Everyone in the Employee Master → [{ code, name, department, designation, location, status, ctc }] */
  list(user) {
    const t = Db.tryTable('EMPLOYEES');
    if (!t || !t.rows.length) return [];
    const col = {};
    Object.keys(EMPLOYEE_COLS).forEach(k => { col[k] = EMPLOYEE_COLS[k].find(h => t.has(h)) || ''; });
    if (!col.name) return [];
    const ctc = this.canSeeCtc_(user) && !!col.ctc;
    const s = (r, k) => col[k] ? t.str(r, col[k]) : '';
    return t.rows
      .map(r => ({
        code: s(r, 'code'), name: s(r, 'name'), department: s(r, 'department'), designation: s(r, 'designation'),
        location: s(r, 'location'), status: s(r, 'status'), ctc: ctc ? this.lpa_(t.get(r, col.ctc)) : ''
      }))
      .filter(e => e.name)
      .sort((a, b) => a.name.localeCompare(b.name));
  }
};


////////////////////////////////////////////////////////////////////////////////////////////////////
// SECTION: DashboardServer  -  TAB: DASHBOARD
////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * ============================================================================
 *  HEECPL HRMS v2  —  Code.gs [DashboardServer]   (TAB: DASHBOARD)
 * ============================================================================
 *  Routes: dashboard.load, dashboard.details
 * ============================================================================
 */

const Dashboard = {
  /** Order of the steps; a candidate "reached" a step when their index is at or beyond it (hired = 8) */
  ORDER: ['prescreen', 'calling', 'technical', 'management', 'final_round', 'decision'],

  /** Reason groups for rejections, checked top to bottom (first match wins) */
  REASONS: [
    ['High CTC / expectation', /ctc|salary|expect|budget|package|hike|compensation/i],
    ['Not interested / no response', /not interested|declin|no response|not respon|did not pick|not pick|wrong number|unreachable|withdr/i],
    ['Location / notice period', /location|relocat|notice|distance|transfer/i],
    ['Domain / skill mismatch', /domain|skill|mismatch|not relevant|irrelevant|not suitable|profile|experience|qualif|technical|not fit|fit/i]
  ],

  CAP: 300,   // rows kept in one detail list

  load(ctx) {
    return Cache_.get('dash', Access.scopeKey(ctx), 60, () => {
      const r = this.compute_(Access.scope(ctx));
      delete r.detail;
      return r;
    });
  },

  /** Detail lists for the popups (fetched by the browser after the dashboard has drawn) */
  details(ctx) {
    return Cache_.get('dash', Access.scopeKey(ctx) + '|detail', 60, () => this.compute_(Access.scope(ctx)).detail);
  },

  // ------------------------------------------------------------------ helpers
  n_(v) {
    if (v == null || v === '' || v instanceof Date) return null;
    const m = String(v).replace(/,/g, '').match(/\d+(\.\d+)?/);
    return m ? Number(m[0]) : null;
  },
  d_(a, b) { return Math.round((b.getTime() - a.getTime()) / 86400000); },
  avg_(a) { return a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null; },
  med_(a) {
    if (!a.length) return null;
    const s = a.slice().sort((x, y) => x - y), m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  },
  r1_(n) { return Math.round(n * 10) / 10; },

  /** Free-text rejection remark → reason group */
  reason_(text) {
    const t = String(text || '').replace(/^[^:]{0,40}:\s*/, '').trim();
    if (!t || /^(reject(ed)?|not interested)$/i.test(t)) return 'Reason not recorded';
    const hit = this.REASONS.find(r => r[1].test(t));
    return hit ? hit[0] : 'Other';
  },

  // ------------------------------------------------------------------ compute
  compute_(scope) {
    const now = new Date();
    const fd = d => (d ? fmtDate_(d, 'dd MMM yyyy') : '-');

    // 1. Requisitions (rejected ones are not vacancies)
    const reqs = {};
    const fms = Db.tryTable('FMS');
    if (fms) {
      fms.rows.forEach(r => {
        const id = fms.str(r, 'Request_No');
        if (!id || !Access.canSeeReq(scope, id)) return;
        const status = fms.str(r, 'Approval_Status') || 'Pending';
        if (status === 'Rejected') return;
        const pt = fms.str(r, 'Profile Type');
        reqs[id] = {
          id, status, title: fms.str(r, 'Designation') || id, dept: fms.str(r, 'Department') || 'Other',
          vac: Number(fms.get(r, 'Vacancy')) || 0, closing: fms.str(r, 'Closing_Status'),
          approvedAt: toDate_(fms.get(r, 'Actual_Approved')) || (status === 'Approved' ? toDate_(fms.get(r, 'Timestamp')) : null),
          createdAt: toDate_(fms.get(r, 'Timestamp')),
          hiring: Recruit.hiringType_(fms.str(r, 'JOB_Type') + ' ' + pt, fms.str(r, 'Employees_Name')),
          repName: fms.str(r, 'Employees_Name'),
          intern: /intern/i.test(pt),
          repCtc: fms.has('Replacement_Last_CTC') ? this.n_(fms.get(r, 'Replacement_Last_CTC')) : null,
          hired: [], active: 0, maxIdx: -1, profiles: 0, rejected: 0
        };
      });
    }

    // 2. People: Candidate_Data and applicants still in Master Job Application
    const people = [];
    const fun = [0, 0, 0, 0, 0, 0];   // sourced, cleared CV, technical round, management round, final round, offer stage
    const sources = {}, reasons = {};
    const hikes = [];
    const money = { committed: 0, hires: 0, uplift: 0, replacements: 0 };
    let offered = 0, declined = 0, hiredN = 0, joinedN = 0, rejTotal = 0, mgmtReach = 0, mgmtRej = 0, mgmtWait = 0;
    const addReason = text => { const k = this.reason_(text); reasons[k] = (reasons[k] || 0) + 1; rejTotal++; return k; };

    const cand = Db.tryTable('CANDIDATES');
    if (cand) {
      cand.rows.forEach(r => {
        if (!isRealName_(cand.str(r, 'Candidate_Name'))) return;
        const req = cand.str(r, 'Request_No');
        if (!Access.canSeeReq(scope, req)) return;
        const rd = Pipeline.reader(cand, r);
        const loc = Pipeline.locate(rd);
        const idx = loc.type === 'hired' ? 6 : Math.max(0, this.ORDER.indexOf(loc.key));
        const src = normalizeSource_(cand.str(r, 'Source'));
        sources[src] = (sources[src] || 0) + 1;

        fun[0]++;
        if (idx >= 1) fun[1]++;
        if (idx >= 2) fun[2]++;
        if (idx >= 3) { fun[3]++; mgmtReach++; }
        if (idx >= 4) fun[4]++;
        if (idx >= 5) fun[5]++;

        const R = reqs[req];
        if (R) {
          R.profiles++;
          if (loc.type === 'rejected') R.rejected++;
          if (loc.type === 'active') { R.active++; R.maxIdx = Math.max(R.maxIdx, idx); }
        }

        const offerAmt = this.n_(rd.raw('Offer_CTC')), finalAmt = this.n_(rd.raw('Final_Offered_CTC'));
        const amt = offerAmt != null ? offerAmt : finalAmt;
        const offerDate = toDate_(rd.raw('Offer_Date'));
        const wasOffered = loc.type === 'hired' || !!offerDate || offerAmt != null || rd.s('Final_Status') === 'Offer Sent';
        if (wasOffered) offered++;

        const cur = this.n_(rd.raw('Current CTC'));
        const joinDate = toDate_(rd.raw('Joining_Date'));
        let joined = false, hike = null, reason = '', remark = '';

        if (loc.type === 'hired') {
          hiredN++;
          joined = !!toDate_(rd.raw('Joined_On')) || /^joined$/i.test(rd.s('Joining_Confirmation'));
          if (joined) joinedN++;
          if (amt != null) {
            money.committed += amt; money.hires++;
            if (cur) { hike = this.r1_(((amt - cur) / cur) * 100); hikes.push(hike); }
          }
          if (R) {
            R.hired.push({ offer: offerDate, join: joinDate });
            if (R.hiring === 'Replacement' && R.repCtc && amt != null) { money.uplift += amt - R.repCtc; money.replacements++; }
          }
        } else if (loc.type === 'rejected') {
          if (wasOffered) declined++;
          if (idx === 3) mgmtRej++;
          const S = Journey.STEPS[loc.key];
          remark = S ? Journey.lastLine_(rd.s(S.remarks)) : '';
          reason = addReason(remark);
        } else if (loc.type === 'active' && loc.key === 'management') {
          mgmtWait++;
        }

        people.push({
          name: cand.str(r, 'Candidate_Name'), req, R, pos: cand.str(r, 'Designation') || (R ? R.title : ''),
          src, idx, type: loc.type, step: loc.type === 'hired' ? 'Hired' : loc.label, status: loc.status || '',
          offered: wasOffered, amt, cur, hike, offerDate, joinDate, joined, reason, remark: String(remark).slice(0, 120)
        });
      });
    }
    const mja = Db.tryTable('MJA');
    if (mja) {
      mja.rows.forEach(r => {
        if (!isRealName_(mja.str(r, 'Candidate_Name'))) return;
        const bucket = Screening.bucket_(mja.str(r, 'Status'));
        if (bucket === 'shortlisted') return;   // already counted in Candidate_Data
        if (!Access.canSeeApplicant(scope, mja.str(r, 'Link Job ID'), mja.str(r, 'Department'))) return;
        fun[0]++;
        const src = normalizeSource_(mja.str(r, 'Source'));
        sources[src] = (sources[src] || 0) + 1;
        let reason = '';
        const remark = mja.str(r, 'Screening_Remarks');
        if (bucket === 'rejected') reason = addReason(remark);
        const req = mja.str(r, 'Link Job ID');
        people.push({
          name: mja.str(r, 'Candidate_Name'), req, R: reqs[req] || null, pos: mja.str(r, 'Designation') || (reqs[req] ? reqs[req].title : ''),
          src, idx: 0, type: bucket, step: 'Pre-Screening', status: bucket === 'pending' ? 'Pending review' : bucket === 'pipeline' ? 'Pipeline' : 'Rejected',
          offered: false, amt: null, cur: null, hike: null, offerDate: null, joinDate: null, joined: false, reason, remark: String(remark).slice(0, 120)
        });
      });
    }

    // 3. Vacancies, departments, closed and open
    const list = Object.keys(reqs).map(k => reqs[k]);
    const capHired = R => Math.min(R.hired.length, R.vac || R.hired.length);
    const totalVac = list.reduce((a, R) => a + R.vac, 0);
    const closed = list.reduce((a, R) => a + capHired(R), 0);
    const approvedReqs = list.filter(R => R.status === 'Approved').length;
    const deptMap = {};
    list.forEach(R => {
      const d = deptMap[R.dept] || (deptMap[R.dept] = { name: R.dept, closed: 0, open: 0 });
      const c = capHired(R);
      d.closed += c;
      d.open += Math.max(0, R.vac - c);
    });
    const depts = Object.keys(deptMap).map(k => deptMap[k]).sort((a, b) => (b.closed + b.open) - (a.closed + a.open));

    // 4. Time to hire, per requisition with at least one hire
    const tth = [], toOffer = [], toJoin = [], rowsOffer = [], rowsJoin = [];
    list.filter(R => R.hired.length).forEach(R => {
      const ms = f => R.hired.map(h => h[f]).filter(Boolean).map(d => d.getTime());
      const o = ms('offer'), j = ms('join');
      const off = o.length ? new Date(Math.min.apply(null, o)) : null;
      const jn = j.length ? new Date(Math.min.apply(null, j)) : null;
      const a = R.approvedAt && off ? Math.max(0, this.d_(R.approvedAt, off)) : null;
      const b = off && jn ? Math.max(0, this.d_(off, jn)) : null;
      if (a != null) { toOffer.push(a); rowsOffer.push([R.id, R.title, fd(R.approvedAt), fd(off), a]); }
      if (R.approvedAt && jn) {
        const days = Math.max(0, this.d_(R.approvedAt, jn));
        toJoin.push(days); rowsJoin.push([R.id, R.title, fd(R.approvedAt), fd(jn), days]);
      }
      if (a != null || b != null) tth.push({ id: R.id, label: R.title, a: a || 0, b: b || 0, total: (a || 0) + (b || 0) });
    });
    tth.sort((x, y) => y.total - x.total);

    // 5. Open positions and risk (every vacancy not filled yet; jobs waiting for approval are grey)
    const RANK = { red: 0, amber: 1, green: 2, grey: 3 };
    const open = list.filter(R => !/closed|filled|cancel/i.test(R.closing) && capHired(R) < R.vac)
      .map(R => {
        const pending = R.status !== 'Approved';
        const from = R.approvedAt || R.createdAt;
        const age = from ? Math.max(0, this.d_(from, now)) : null;
        const risk = pending ? 'grey' : R.maxIdx >= 3 ? 'green' : (R.active > 0 && !(age != null && age > 60)) ? 'amber' : 'red';
        return { id: R.id, title: R.title, dept: R.dept, type: R.hiring === 'Replacement' ? 'Replacement' : R.hiring === 'Fresh' ? 'New' : '-',
                 approved: R.approvedAt ? R.approvedAt.toISOString() : '', pending, age, risk, left: R.vac - capHired(R), active: R.active };
      })
      .sort((a, b) => (RANK[a.risk] - RANK[b.risk]) || ((b.age || 0) - (a.age || 0)));

    // 6. Closed mix and CTC hike
    const closedReqs = list.filter(R => R.hired.length);
    const mix = {
      replacement: closedReqs.filter(R => !R.intern && R.hiring === 'Replacement').length,
      fresh: closedReqs.filter(R => !R.intern && R.hiring === 'Fresh').length,
      intern: closedReqs.filter(R => R.intern).length
    };
    const hikeSorted = hikes.slice().sort((a, b) => a - b);

    // 7. Funnel
    const FUN = [
      ['Profiles sourced', 'All requisitions', 'pre_screening'], ['Cleared CV validation', 'Recruiter round onward', 'calling'],
      ['Technical round', '2nd level', 'tech_round'], ['Management round', '3rd level', 'mgmt_round'],
      ['Final round', 'Final interview', 'final_round'], ['Offer stage', 'Offered / joined', 'decision']
    ];
    const funnel = FUN.map((f, i) => ({ label: f[0], sub: f[1], route: f[2], n: fun[i], pct: i === 0 ? 100 : (fun[i - 1] ? Math.round((fun[i] / fun[i - 1]) * 100) : 0) }));

    // 8. Drop-out reasons
    const dropRows = Object.keys(reasons).map(k => ({ label: k, n: reasons[k], pct: rejTotal ? Math.round((reasons[k] / rejTotal) * 100) : 0 }))
      .sort((a, b) => (a.label === 'Other') - (b.label === 'Other') || b.n - a.n);

    // 9. Key insights (each points to the detail list it comes from)
    const insights = [];
    if (totalVac) insights.push({ key: 'closed', tone: 'green', text: `${Math.round((closed / totalVac) * 100)}% of the plan is delivered. ${closed} of ${totalVac} positions are closed, ${joinedN} joined and ${Math.max(0, hiredN - joinedN)} yet to join.` });
    if (toJoin.length) {
      const slow = tth.slice().sort((a, b) => b.total - a.total)[0];
      insights.push({ key: 'toJoin', tone: 'amber', text: `Approval to joining takes ${this.avg_(toJoin)} days on average` + (slow ? `; slowest was ${slow.label} (${slow.total} days).` : '.') });
    }
    const topReq = list.slice().sort((a, b) => b.profiles - a.profiles)[0];
    if (topReq && topReq.profiles > 0 && fun[0]) {
      insights.push({ key: 'req:' + topReq.id, tone: 'red', text: `${topReq.title} (${topReq.id}) has the most profiles: ${topReq.profiles}, ${Math.round((topReq.profiles / fun[0]) * 100)}% of all. ${Math.round((topReq.rejected / topReq.profiles) * 100)}% of them are rejected.` });
    }
    if (offered) insights.push({ key: 'accept', tone: declined ? 'amber' : 'green', text: declined ? `${declined} of ${offered} offers were not accepted. Check those positions again for fresh candidates.` : `All ${offered} offers made so far have been accepted or are still open.` });
    const old = open.filter(o => o.age != null && o.age > 60 && !o.pending);
    if (old.length) insights.push({ key: 'open', tone: 'red', text: `${old.length} open position${old.length === 1 ? ' is' : 's are'} older than 60 days: ${old.slice(0, 3).map(o => o.title).join(', ')}${old.length > 3 ? ' and more' : ''}.` });

    const calls = this.callsThisMonth_(scope);
    const callLists = calls.lists;
    delete calls.lists;

    // 10. Detail lists for the popups
    const D = {};
    const mk = (title, sub, cols, rows, route, note) => ({ title, sub, cols, rows: rows.slice(0, this.CAP), total: rows.length, route: route || '', note: note || '' });
    const typeOf = R => (R.hiring === 'Replacement' ? 'Replacement' : R.hiring === 'Fresh' ? 'New' : '-');
    const reqRow = R => [R.id, R.title, R.dept, typeOf(R), R.vac, capHired(R), Math.max(0, R.vac - capHired(R)), R.status];
    const hiredP = people.filter(p => p.type === 'hired');
    const stepOf = p => p.step + (p.type === 'active' && p.status ? ' \u00B7 ' + p.status : '');
    const personRow = p => [p.name, p.req || '-', p.pos || '-', stepOf(p)];
    const money1 = v => (v == null ? '-' : v);

    D.vac = mk('Total vacancies', `${list.length} requisitions \u00B7 ${totalVac} positions`,
      ['Request', 'Position', 'Department', 'Type', 'Vacancies', 'Closed', 'Open', 'Approval'], list.map(reqRow), 'job_creation');
    D.closed = mk('Positions closed', `${closed} of ${totalVac} positions \u00B7 ${joinedN} joined`,
      ['Candidate', 'Request', 'Position', 'Offer CTC (LPA)', 'Joining date', 'Status'],
      hiredP.map(p => [p.name, p.req || '-', p.pos || '-', money1(p.amt), fd(p.joinDate), p.joined ? 'Joined' : 'Yet to join']), 'rejected_pipeline');
    D.open = mk('Open positions', `${open.length} positions not filled yet`,
      ['Position', 'Request', 'Department', 'Type', 'Open', 'In process', 'Ageing (days)', 'Status'],
      open.map(o => [o.title, o.id, o.dept, o.type, o.left, o.active, o.age == null ? '-' : o.age,
        o.pending ? 'Waiting for approval' : ({ red: 'No pipeline / aged', amber: 'In process', green: 'Closure likely' }[o.risk])]), 'job_creation');
    open.forEach(o => {
      const rows = people.filter(p => p.req === o.id && (p.type === 'active' || p.type === 'pending' || p.type === 'pipeline' || p.type === 'prescreen'))
        .map(p => [p.name, p.step, p.status || '-']);
      D['pos:' + o.id] = mk(`${o.title} (${o.id})`, `${o.dept} \u00B7 ${o.left} open \u00B7 ${rows.length} candidate${rows.length === 1 ? '' : 's'} in process`,
        ['Candidate', 'Current step', 'Status'], rows, 'calling');
    });
    D.accept = mk('Offer acceptance', `${hiredN} accepted of ${offered} offers`,
      ['Candidate', 'Request', 'Position', 'Offer CTC (LPA)', 'Result', 'Offer date'],
      people.filter(p => p.offered).map(p => [p.name, p.req || '-', p.pos || '-', money1(p.amt),
        p.type === 'hired' ? 'Accepted' : p.type === 'rejected' ? 'Declined' : 'Awaiting reply', fd(p.offerDate)]), 'decision');
    D.toOffer = mk('Approval \u2192 offer', 'Days from vacancy approval to the first offer, per requisition',
      ['Request', 'Position', 'Approved', 'First offer', 'Days'], rowsOffer);
    D.toJoin = mk('Approval \u2192 joining', 'Days from vacancy approval to the first joining, per requisition',
      ['Request', 'Position', 'Approved', 'Joining', 'Days'], rowsJoin);
    D.hike = mk('CTC hike', 'Offered CTC against the candidate\u2019s current CTC',
      ['Candidate', 'Request', 'Position', 'Current CTC', 'Offered CTC', 'Hike %'],
      hiredP.filter(p => p.hike != null).map(p => [p.name, p.req || '-', p.pos || '-', p.cur, p.amt, (p.hike > 0 ? '+' : '') + p.hike + '%']));
    D.profiles = mk('Profiles evaluated', `${people.length} profiles in all requisitions`,
      ['Candidate', 'Request', 'Position', 'Current step'], people.map(personRow), 'rejected_pipeline');
    depts.forEach(dp => {
      D['dept:' + dp.name] = mk(dp.name, `${dp.closed} closed \u00B7 ${dp.open} open`,
        ['Request', 'Position', 'Type', 'Vacancies', 'Closed', 'Open', 'Approval'],
        list.filter(R => R.dept === dp.name).map(R => [R.id, R.title, typeOf(R), R.vac, capHired(R), Math.max(0, R.vac - capHired(R)), R.status]), 'job_creation');
    });
    D.committed = mk('Annual CTC committed', `\u20B9${this.r1_(money.committed)} L across ${money.hires} hire${money.hires === 1 ? '' : 's'}`,
      ['Candidate', 'Request', 'Position', 'Offered CTC (LPA)', 'Current CTC'],
      hiredP.filter(p => p.amt != null).map(p => [p.name, p.req || '-', p.pos || '-', p.amt, money1(p.cur)]));
    D.uplift = mk('Against exiting incumbents', `${money.uplift >= 0 ? '+' : '-'}\u20B9${this.r1_(Math.abs(money.uplift))} L a year across ${money.replacements} replacement${money.replacements === 1 ? '' : 's'}`,
      ['Candidate', 'Request', 'Replacing', 'Their last CTC', 'Offered CTC', 'Difference'],
      hiredP.filter(p => p.R && p.R.hiring === 'Replacement' && p.R.repCtc && p.amt != null)
        .map(p => [p.name, p.req, p.R.repName || '-', p.R.repCtc, p.amt, this.r1_(p.amt - p.R.repCtc)]));
    const THR = [0, 1, 2, 3, 4, 5];
    funnel.forEach((f, i) => {
      const rows = people.filter(p => p.idx >= THR[i]).map(p => [p.name, p.req || '-', p.pos || '-', stepOf(p)]);
      D[i === 0 ? 'profiles' : 'fun:' + i] = i === 0 ? D.profiles : mk(f.label, `${f.sub} \u00B7 ${f.n} candidates`, ['Candidate', 'Request', 'Position', 'Current step'], rows, f.route);
    });
    tth.forEach(x => {
      const R = reqs[x.id];
      D['tth:' + x.id] = mk(`${x.label} (${x.id})`, `Approved ${fd(R.approvedAt)} \u00B7 ${x.a} days to offer, ${x.b} days to joining`,
        ['Candidate', 'Offer date', 'Joining date', 'Offer CTC (LPA)'],
        hiredP.filter(p => p.req === x.id).map(p => [p.name, fd(p.offerDate), fd(p.joinDate), money1(p.amt)]));
    });
    Object.keys(reasons).forEach(k => {
      D['drop:' + k] = mk(k, `${reasons[k]} rejection${reasons[k] === 1 ? '' : 's'}`,
        ['Candidate', 'Request', 'Position', 'Rejected at', 'Remark'],
        people.filter(p => p.type === 'rejected' && p.reason === k).map(p => [p.name, p.req || '-', p.pos || '-', p.step, p.remark || '-']), 'rejected_pipeline');
    });
    Object.keys(sources).forEach(s => {
      D['src:' + s] = mk('Source: ' + s, `${sources[s]} candidate${sources[s] === 1 ? '' : 's'}`,
        ['Candidate', 'Request', 'Position', 'Current step'], people.filter(p => p.src === s).map(personRow), 'rejected_pipeline');
    });
    if (topReq && topReq.profiles > 0) {
      D['req:' + topReq.id] = mk(`${topReq.title} (${topReq.id})`, `${topReq.profiles} profiles`,
        ['Candidate', 'Current step', 'Status'], people.filter(p => p.req === topReq.id).map(p => [p.name, p.step, p.status || '-']), 'rejected_pipeline');
    }
    const monthLabel = fmtDate_(now, 'MMM yyyy');
    Object.keys(callLists).forEach(day => {
      D['call:' + day] = mk(`Calls on ${day} ${monthLabel}`, `${callLists[day].length} call${callLists[day].length === 1 ? '' : 's'}`,
        ['Time', 'Candidate', 'Outcome', 'Caller', 'Remarks'], callLists[day], 'calling');
    });

    return {
      scopeLabel: scope.label,
      today: now.toISOString(),
      kpi: {
        totalVac, departments: depts.length, approvedReqs,
        closed, closedPct: totalVac ? Math.round((closed / totalVac) * 100) : 0, joined: joinedN, joining: Math.max(0, hiredN - joinedN),
        open: Math.max(0, totalVac - closed), reopened: declined,
        acceptPct: offered ? Math.round((hiredN / offered) * 100) : null, accepted: hiredN, offered,
        toOfferAvg: this.avg_(toOffer), toOfferMed: this.med_(toOffer),
        toJoinAvg: this.avg_(toJoin), toJoinMin: toJoin.length ? Math.min.apply(null, toJoin) : null, toJoinMax: toJoin.length ? Math.max.apply(null, toJoin) : null,
        hikeAvg: hikes.length ? this.r1_(hikes.reduce((a, b) => a + b, 0) / hikes.length) : null,
        hikeMed: this.med_(hikeSorted), hikeMin: hikeSorted.length ? hikeSorted[0] : null, hikeMax: hikeSorted.length ? hikeSorted[hikeSorted.length - 1] : null,
        profiles: fun[0]
      },
      depts,
      money: { committed: this.r1_(money.committed), hires: money.hires, uplift: this.r1_(money.uplift), replacements: money.replacements },
      mix,
      funnel,
      funnelNote: mgmtReach ? `${mgmtRej} of ${mgmtReach} candidates reaching management were rejected there; ${mgmtWait} await a management decision today.` : '',
      tth: tth.slice(0, 30),
      open: { total: open.length, rows: open.slice(0, 60) },
      drops: { total: rejTotal, rows: dropRows },
      insights: insights.slice(0, 5),
      sources,
      calls,
      detail: D,
      generatedAt: now.toISOString()
    };
  },

  /** Calls in the current month, based on CALL_HISTORY.Caller (year is checked as well); lists = the calls of each day */
  callsThisMonth_(scope) {
    const now = new Date();
    const ym = fmtDate_(now, 'yyyy-MM');
    const y = Number(fmtDate_(now, 'yyyy'));
    const m = Number(fmtDate_(now, 'M'));
    const days = new Date(y, m, 0).getDate();
    const byDay = {}, lists = {};
    for (let d = 1; d <= days; d++) {
      byDay[d] = {};
      CALL_OUTCOMES.forEach(c => { byDay[d][c] = 0; });
    }
    const t = Db.tryTable('CALLS');
    if (t) {
      const names = scope.isAll ? null : new Set(scope.names);
      t.rows.forEach(r => {
        const ts = toDate_(t.get(r, 'Timestamp'));
        if (!ts || fmtDate_(ts, 'yyyy-MM') !== ym) return;
        if (names && !names.has(t.str(r, 'Caller'))) return;
        const out = normalizeOutcome_(t.str(r, 'Outcome'));
        if (!out) return;
        const day = Number(fmtDate_(ts, 'd'));
        byDay[day][out]++;
        (lists[day] = lists[day] || []).push([fmtDate_(ts, 'hh:mm a'), t.str(r, 'Name'), out, t.str(r, 'Caller'), t.str(r, 'Remarks').slice(0, 100)]);
      });
    }
    return { days, categories: CALL_OUTCOMES, byDay, lists };
  }
};


// ============================================================================
// ROUTES
// ============================================================================
function routes_dashboard_() {
  return {
    'dashboard.load':    { handler: (p, ctx) => Dashboard.load(ctx) },
    'dashboard.details': { handler: (p, ctx) => Dashboard.details(ctx) }
  };
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// SECTION: JobPosting  -  TAB: JOB POSTING (requisitions, approval, portals)
////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * ============================================================================
 *  HRMS v2  —  Code.gs [JobPosting]   (PHASE 2: REQUISITIONS, APPROVALS, JD POSTING)
 * ============================================================================
 *  Requisition lifecycle:
 *    1. Create / edit requisition (optional JD PDF upload)
 *    2. Approval – stages are configurable through APPROVAL_STAGES:
 *         HR, MGMT, MD in any combination and order, or none (auto-approve).
 *       Approvers act through a one-time email link (the Job Approval tab is removed from the menu).
 *    3. JD posting – channels and their labels are configurable through PORTAL_CHANNELS.
 *
 *  Settings used: APPROVAL_STAGES, APPROVER_HR_ROLES, APPROVER_MGMT_ROLES, APPROVER_MD_ROLES,
 *                 PORTAL_CHANNELS, DEPARTMENTS, JOB_ID_PREFIX, APPROVAL_TAT_DAYS,
 *                 JD_POST_TAT_DAYS, LINK_EXPIRY_DAYS, FOLDER_ROOT
 * ============================================================================
 */

/** Available approval stages and the FMS columns each one uses */
const APPROVAL_STAGE_DEFS = {
  HR:   { key: 'HR',   label: 'HR',         statusCol: 'HR_Approved',         mailCol: 'HR_Mail',
          remarkCol: 'HR_Approval_Remarks',         rolesSetting: 'APPROVER_HR_ROLES' },
  MGMT: { key: 'MGMT', label: 'Management', statusCol: 'Management_Approved', mailCol: 'Management_Mail',
          remarkCol: 'Management_Approval_Remarks', rolesSetting: 'APPROVER_MGMT_ROLES' },
  MD:   { key: 'MD',   label: 'MD',         statusCol: 'MD_Status_1.5',       mailCol: 'MD_Mail',
          remarkCol: 'Remarks1.5',                  rolesSetting: 'APPROVER_MD_ROLES', actualCol: 'Actual1.5' }
};

/** FMS columns that can be used as posting channels (labels come from PORTAL_CHANNELS) */
const PORTAL_COLUMNS = ['Website', 'Naukri', 'LinkedIn', 'Indeed', 'Shine'];

const Jobs = {
  /** Payload field → FMS header */
  FIELD_MAP: {
    requestedBy: 'Requested_By', responsible: 'Responsible_Person', department: 'Department',
    title: 'Designation', experience: 'Experience_Required', ctc: 'OFFERING CTC (in LPA)',
    profileType: 'Profile Type', jobType: 'JOB_Type', employeeName: 'Employees_Name', replacementCtc: 'Replacement_Last_CTC',
    qualification: 'Qualification', specification: 'Essential_Skills',
    vacancies: 'Vacancy', location: 'Work_Location', subLocation: 'Sub_Location', remarks: 'Remarks', plannedPortals: 'Planned_Portals'
  },
  URGENCY: ['Low', 'Medium', 'High', 'Immediate'],
  /** Default budget choices (the admin can replace them in Dropdown Settings → Budget) */
  BUDGETS: ['Below 3 LPA', '3-5 LPA', '5-8 LPA', '8-12 LPA', '12-18 LPA', '18-25 LPA', '25+ LPA', 'As per competency'],

  /** Old requisitions hold a plain number (6.5): show it with its unit; ranges already carry their text */
  budgetText_(v) {
    v = String(v == null ? '' : v).trim();
    return !v ? '' : (/[a-z]/i.test(v) ? v : v + ' LPA');
  },
  PROFILE_TYPES: ['Full Time', 'Part Time', 'Internship', 'Contract'],

  // ------------------------------------------------------------------ config
  stages() {
    return [];   // approval off: new requisitions are approved automatically
    const seen = new Set();
    return Settings.list('APPROVAL_STAGES')
      .map(s => s.toUpperCase())
      .filter(k => APPROVAL_STAGE_DEFS[k] && !seen.has(k) && seen.add(k))
      .map(k => APPROVAL_STAGE_DEFS[k]);
  },

  channels() {
    const out = [];
    Settings.list('PORTAL_CHANNELS').forEach(pair => {
      const parts = pair.split(':').map(x => String(x || '').trim());
      const col = PORTAL_COLUMNS.find(c => c.toLowerCase() === parts[0].toLowerCase());
      if (col && !out.some(o => o.col === col)) out.push({ col, label: parts[1] || col });
    });
    return out.length ? out : PORTAL_COLUMNS.map(c => ({ col: c, label: c }));
  },

  canAct_(user, stage) { return Settings.list(stage.rolesSetting).includes(user.role); },

  isApprover_(user) { return this.stages().some(s => this.canAct_(user, s)); },

  /** Full-access roles, the requester and responsible persons may edit a requisition */
  canEdit_(user, t, row) {
    if (Access.isFull(user)) return true;
    const resp = t.str(row, 'Responsible_Person').split(',').map(s => s.trim());
    return resp.includes(user.name) || t.str(row, 'Requested_By') === user.name;
  },

  assertCanEdit_(user, t, row) {
    if (!this.canEdit_(user, t, row)) throw new AppError('You can only change requisitions you requested or are responsible for.', 403);
  },

  // ------------------------------------------------------------------ read
  dto_(t, r, stages, channels, user) {
    const iso = c => { const d = toDate_(t.get(r, c)); return d ? d.toISOString() : ''; };
    const jt = t.str(r, 'JOB_Type');
    const jtl = jt.toLowerCase();
    const approvals = {};
    stages.forEach(s => {
      approvals[s.key] = { status: t.str(r, s.statusCol) || 'Pending', mail: t.str(r, s.mailCol), remarks: t.str(r, s.remarkCol) };
    });
    const portals = {};
    channels.forEach(c => { portals[c.col] = t.str(r, c.col).toUpperCase() === 'YES'; });

    // Who rejected: the stage marked Rejected, with the approver's name from the *_Approved_By column (or the mail column)
    let rejectedBy = '';
    let rejectedStage = '';
    let rejectedRemark = '';
    const rej = stages.find(s => approvals[s.key].status === 'Rejected');
    if (rej) {
      const C = APPROVAL_STEP_COLS[rej.key];
      rejectedStage = rej.label;
      rejectedRemark = approvals[rej.key].remarks;
      rejectedBy = (C && t.has(C.by)) ? t.str(r, C.by) : '';
      if (!rejectedBy) {
        const e = String(approvals[rej.key].mail || '').split(/[,;\s]+/).find(x => /@/.test(x)) || '';
        const u = e ? Users.byEmail(e) : null;
        rejectedBy = u && u.name ? `${u.name} (${u.role})` : e;
      }
    }
    return {
      rejectedBy, rejectedStage, rejectedRemark,
      id: t.str(r, 'Request_No'),
      title: t.str(r, 'Designation'),
      requestedBy: t.str(r, 'Requested_By'),
      responsible: t.str(r, 'Responsible_Person'),
      department: t.str(r, 'Department'),
      experience: t.str(r, 'Experience_Required'),
      ctc: t.str(r, 'OFFERING CTC (in LPA)'),
      profileType: t.str(r, 'Profile Type'),
      jobType: (jtl === 'exciting' || jtl === 'existing') ? 'Existing' : (jtl === 'fresh' ? 'Fresh' : jt),
      employeeName: t.str(r, 'Employees_Name'),
      replacementCtc: t.has('Replacement_Last_CTC') ? t.str(r, 'Replacement_Last_CTC') : '',
      gender: t.str(r, 'Gender_Preffered') || 'Any',
      qualification: t.str(r, 'Qualification'),
      specification: t.str(r, 'Essential_Skills'),
      vacancies: Number(t.get(r, 'Vacancy')) || 0,
      location: t.str(r, 'Work_Location'),
      subLocation: t.has('Sub_Location') ? t.str(r, 'Sub_Location') : '',
      urgency: t.str(r, 'Urgency_Level') || 'Medium',
      remarks: t.str(r, 'Remarks'),
      jdLink: t.str(r, 'JD_File_Link') || t.str(r, 'JD'),
      status: t.str(r, 'Approval_Status') || 'Pending',
      closing: t.str(r, 'Closing_Status') || 'Open',
      createdAt: iso('Timestamp'),
      plannedApproval: iso('Planned_Approved'),
      actualApproval: iso('Actual_Approved'),
      plannedPosting: iso('Planned2'),
      actualPosting: iso('Actual2'),
      approvals,
      portals,
      postingRemarks: t.str(r, 'Remarks2'),
      changeNote: t.has('Change_Request_Note') ? t.str(r, 'Change_Request_Note') : '',
      plannedPortals: t.str(r, 'Planned_Portals').split(',').map(x => x.trim()).filter(Boolean),
      editable: user ? this.canEdit_(user, t, r) : false
    };
  },

  /**
   * Approvers who do not have full access still see every requisition on the approval page,
   * otherwise they could not approve jobs they are not responsible for.
   */
  scopeFor_(ctx, view) {
    if (view === 'approval' && !Access.isFull(ctx.user) && this.isApprover_(ctx.user)) {
      return { isAll: true, names: [], reqs: new Set(), depts: new Set(), label: 'All' };
    }
    return Access.scope(ctx);
  },

  list_(ctx, view) {
    const t = Db.table('FMS');
    const stages = this.stages();
    const channels = this.channels();
    const scope = this.scopeFor_(ctx, view);
    return t.rows
      .filter(r => t.str(r, 'Request_No') && t.str(r, 'Designation') && Access.canSeeReq(scope, t.str(r, 'Request_No')))
      .map(r => this.dto_(t, r, stages, channels, ctx.user))
      .reverse();
  },

  bootstrap(p, ctx) {
    return {
      jobs: this.list_(ctx, p.view),
      requesters: DropdownMaster.list('Requested_By').length ? DropdownMaster.list('Requested_By') : Users.namesByTag('REQ'),
      responsibles: Users.recruiterNames(),
      departments: DropdownMaster.list('Department').length ? DropdownMaster.list('Department') : Settings.list('DEPARTMENTS'),
      designations: DropdownMaster.list('Designation'),
      budgets: DropdownMaster.list('Budget').length ? DropdownMaster.list('Budget') : this.BUDGETS,
      locations: DropdownMaster.list('Work_Location'),
      profileTypes: this.PROFILE_TYPES,
      employees: p.view === 'creation' ? EmployeeMaster.list(ctx.user) : [],
      channels: this.channels(),
      stages: this.stages().map(s => ({ key: s.key, label: s.label, canAct: this.canAct_(ctx.user, s) })),
      company: Settings.str('COMPANY_NAME', 'DURAGRACE_HRMS')
    };
  },

  // ------------------------------------------------------------------ write
  nextId_(t) {
    let max = 0;
    t.rows.forEach(r => {
      const m = t.str(r, 'Request_No').match(/(\d+)\s*$/);
      if (m) max = Math.max(max, Number(m[1]));
    });
    return Settings.str('JOB_ID_PREFIX', 'REQ') + String(max + 1).padStart(3, '0');
  },

  validate_(p) {
    const s = v => String(v == null ? '' : v).trim();
    const d = {};
    Object.keys(this.FIELD_MAP).forEach(k => { d[k] = s(p[k]); });

    const resp = (Array.isArray(p.responsible) ? p.responsible : s(p.responsible).split(','))
      .map(x => String(x).trim()).filter(Boolean);
    const allowedResp = new Set(Users.recruiterNames());
    const unknown = resp.filter(n => !allowedResp.has(n));
    if (!resp.length) throw new AppError('Select at least one responsible person.');
    if (unknown.length) throw new AppError('Unknown responsible person: ' + unknown.join(', '));
    d.responsible = resp.join(', ');
    d.subLocation = d.subLocation.slice(0, 100);

    if (!d.title) throw new AppError('Designation / title is required.');
    if (!d.department) throw new AppError('Department is required.');
    if (!d.requestedBy) throw new AppError('Requested By is required.');

    const vac = Number(d.vacancies);
    if (!vac || vac < 1 || Math.floor(vac) !== vac) throw new AppError('Vacancy must be a whole number of at least 1.');
    d.vacancies = vac;

    const jt = d.jobType.toLowerCase();
    d.jobType = (jt === 'existing' || jt === 'exciting') ? 'Existing' : (jt === 'fresh' ? 'Fresh' : '');
    if (d.jobType === 'Existing' && !d.employeeName) throw new AppError('Enter the name of the employee being replaced.');
    if (d.jobType === 'Existing') {
      const c = Number(String(d.replacementCtc).replace(/,/g, ''));
      if (d.replacementCtc === '' || isNaN(c) || c < 0 || c > 1000) throw new AppError("Enter the replaced employee's last CTC in LPA (e.g. 5.2).");
      d.replacementCtc = c;
    } else {
      d.employeeName = '';
      d.replacementCtc = '';
    }

    // Platforms where the requester plans to post (must be configured channels)
    const allowedPortals = this.channels().map(c => c.col);
    const picked = (Array.isArray(p.plannedPortals) ? p.plannedPortals : s(p.plannedPortals).split(','))
      .map(x => String(x).trim()).filter(x => allowedPortals.includes(x));

    d.plannedPortals = picked.join(', ');

    d.plannedPosting = s(p.plannedPosting);
    if (d.plannedPosting && !parseYmd_(d.plannedPosting)) throw new AppError('Planned posting date is not valid.');
    return d;
  },

  uploadJd_(f, id) {
    if (!f || !f.data) return '';
    if (String(f.mimeType || '') !== 'application/pdf') throw new AppError('The JD must be a PDF file.');
    if (String(f.data).length > 14 * 1024 * 1024) throw new AppError('The JD file is larger than 10 MB.');
    let folder;
    try { folder = DriveApp.getFolderById(Settings.str('FOLDER_ROOT')); }
    catch (e) { throw new AppError('The JD folder (FOLDER_ROOT in Settings) could not be opened.', 500); }
    const file = folder.createFile(Utilities.newBlob(Utilities.base64Decode(f.data), 'application/pdf', id + '_JD.pdf'));
    // JDs are meant to be shared with candidates, so link sharing is intended here.
    try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); }
    catch (e) { console.warn('JD sharing blocked by domain policy: ' + e); }
    return file.getUrl();
  },

  /** Creates (no id) or updates (id) a requisition */
  save(p, ctx) {
    const d = this.validate_(p);
    const saved = withLock_(() => {
      Db.reset('FMS');
      const t = Db.table('FMS');
      const now = new Date();
      const patch = {};
      Object.keys(this.FIELD_MAP).forEach(k => { patch[this.FIELD_MAP[k]] = d[k]; });
      if (!t.has('Planned_Portals')) throw new AppError('The FMS sheet has no "Planned_Portals" column. Run setupDatabase() from the Apps Script editor, then save again.', 500);
      if (d.plannedPosting) patch.Planned2 = parseYmd_(d.plannedPosting);
      if (d.subLocation && !t.has('Sub_Location')) throw new AppError('Add a "Sub_Location" column header in the FMS sheet, then save again.', 500);

      let id = String(p.id || '').trim();
      let rowNum = 0;
      let resubmit = false;
      if (id) {
        const ri = t.findIndex('Request_No', id);
        if (ri < 0) throw new AppError('Requisition ' + id + ' was not found.', 404);
        this.assertCanEdit_(ctx.user, t, t.rows[ri]);
        rowNum = t.rowNumber(ri);
        // Editing a requisition that came back for changes restarts the approval from the first step
        if (t.str(t.rows[ri], 'Approval_Status') === 'Changes Requested') {
          resubmit = true;
          const rs = this.stages();
          patch.Approval_Status = rs.length ? 'Pending' : 'Approved';
          patch.Change_Request_Note = '';
          rs.forEach(s => { patch[s.statusCol] = 'Pending'; });
          if (rs.length) patch.Planned_Approved = addDays_(now, Settings.num('APPROVAL_TAT_DAYS', 1));
          else patch.Actual_Approved = now;
        }
      } else {
        id = this.nextId_(t);
        const stages = this.stages();
        Object.assign(patch, {
          Timestamp: now, Request_No: id, Request_ID: id, JD_ID: 'JD-' + id, JD_Title: d.title + ' JD',
          Closing_Status: 'Open', Approval_Status: stages.length ? 'Pending' : 'Approved'
        });
        if (stages.length) {
          patch.Planned_Approved = addDays_(now, Settings.num('APPROVAL_TAT_DAYS', 1));
          stages.forEach(s => { patch[s.statusCol] = 'Pending'; });
        } else {
          patch.Actual_Approved = now;
          if (!patch.Planned2) patch.Planned2 = addDays_(now, Settings.num('JD_POST_TAT_DAYS', 1));
        }
        this.channels().forEach(c => { patch[c.col] = 'No'; });
      }

      const jd = this.uploadJd_(p.jdFile, id);
      if (jd) { patch.JD = jd; patch.JD_File_Link = jd; }

      let newRi = -1;
      if (rowNum) t.update(rowNum, patch, { ignoreMissing: true });
      else newRi = t.append(patch, { presenceName: 'Request_No', ignoreMissing: true }).ri;

      // For a new request, send the finished row back so the browser can show it without reloading the list
      const job = (newRi >= 0 && t.rows[newRi]) ? this.dto_(t, t.rows[newRi], this.stages(), this.channels(), ctx.user) : null;
      return { id, isNew: !p.id, resubmit, job, message: p.id ? `Requisition ${id} updated.` : `Requisition ${id} created.` };
    });
    // Log and cache after the lock is released, so the next save does not wait for them
    Audit.log(ctx.user, p.id ? 'job.update' : 'job.create', saved.id, d.title);
    Cache_.bump('dash');

    // New requisition: the approval mail goes to the first approval step (HR) automatically
    if (saved.isNew || saved.resubmit) {
      const first = this.stages()[0];
      if (first) {
        const n = this.autoMail_(saved.id, first.key, (saved.resubmit ? 'Resubmitted after requested changes by ' : 'Raised by ') + ctx.user.name + '.');
        saved.message += n ? ` Approval email sent to ${first.label}.`
                           : ` ${this.noApprover_(first)}`;
      }
    }
    return { id: saved.id, job: saved.job, message: saved.message };
  },

  assign(p, ctx) {
    const names = (Array.isArray(p.names) ? p.names : []).map(n => String(n).trim()).filter(Boolean);
    if (!names.length) throw new AppError('Select at least one person.');
    const allowed = new Set(Users.recruiterNames());
    const bad = names.filter(n => !allowed.has(n));
    if (bad.length) throw new AppError('Unknown responsible person: ' + bad.join(', '));
    return withLock_(() => {
      Db.reset('FMS');
      const t = Db.table('FMS');
      const ri = t.findIndex('Request_No', p.id);
      if (ri < 0) throw new AppError('Requisition ' + p.id + ' was not found.', 404);
      this.assertCanEdit_(ctx.user, t, t.rows[ri]);
      const value = names.join(', ');
      t.update(t.rowNumber(ri), { Responsible_Person: value });
      Audit.log(ctx.user, 'job.assign', p.id, value);
      Cache_.bump('dash');
      return { responsible: value, message: 'Responsible persons updated.' };
    });
  },

  savePortals(p, ctx) {
    const channels = this.channels();
    const portals = p.portals || {};
    return withLock_(() => {
      Db.reset('FMS');
      const t = Db.table('FMS');
      const ri = t.findIndex('Request_No', p.id);
      if (ri < 0) throw new AppError('Requisition ' + p.id + ' was not found.', 404);
      const row = t.rows[ri];
      if (t.str(row, 'Approval_Status') !== 'Approved') throw new AppError('Only approved requisitions can be posted.');
      this.assertCanEdit_(ctx.user, t, row);

      const patch = {};
      let live = false;
      channels.forEach(c => {
        const on = portals[c.col] === true;
        patch[c.col] = on ? 'Yes' : 'No';
        if (on) live = true;
      });
      patch.Remarks2 = String(p.remarks || '').trim().slice(0, 1000);
      if (live && t.has('Actual2') && !t.get(row, 'Actual2')) patch.Actual2 = new Date();   // first time the JD goes live
      t.update(t.rowNumber(ri), patch, { ignoreMissing: true });
      Audit.log(ctx.user, 'job.portals', p.id, patch);
      return { message: 'Postings updated for ' + p.id + '.' };
    });
  },

  // ------------------------------------------------------------------ approvals
  stageOrThrow_(key) {
    const st = APPROVAL_STAGE_DEFS[String(key || '').toUpperCase()];
    if (!st || !this.stages().some(s => s.key === st.key)) throw new AppError('This approval stage is not in use.');
    return st;
  },
  /** Fields an approver may correct before deciding: payload key → [FMS header, label] */
  APPROVER_EDITABLE: {
    vacancies: ['Vacancy', 'Vacancy'], qualification: ['Qualification', 'Qualification'],
    experience: ['Experience_Required', 'Experience'], ctc: ['OFFERING CTC (in LPA)', 'Budget'],
    location: ['Work_Location', 'Work location'], specification: ['Essential_Skills', 'Skills']
  },

  /** HR / Management corrects platforms and position details before the requisition is approved */
  updatePlan(p, ctx) {
    const st = this.stageOrThrow_(p.stage);
    if (!this.canAct_(ctx.user, st)) throw new AppError(`Your role (${ctx.user.role}) cannot change this requisition.`, 403);
    const allowed = this.channels().map(c => c.col);
    const picked = Array.isArray(p.portals) ? p.portals.map(x => String(x).trim()).filter(x => allowed.includes(x)) : null;
    if (picked && !picked.length) throw new AppError('Select at least one platform.');
    const details = p.details || {};

    return withLock_(() => {
      Db.reset('FMS');
      const t = Db.table('FMS');
      const ri = t.findIndex('Request_No', p.id);
      if (ri < 0) throw new AppError('Requisition ' + p.id + ' was not found.', 404);
      const row = t.rows[ri];
      const job = this.dto_(t, row, this.stages(), this.channels(), null);
      if (['Approved', 'Rejected'].includes(job.status)) throw new AppError('Details cannot be changed after the final decision.');
      if (job.status === 'Changes Requested') throw new AppError('This requisition was sent back for changes.');
      if (['Approved', 'Rejected'].includes(job.approvals[st.key].status)) throw new AppError(`${st.label} has already decided.`);
      this.assertPrevApproved_(job.approvals, st);

      const patch = {};
      const changes = [];
      if (picked) {
        const before = job.plannedPortals.join(', ') || 'none';
        const after = picked.join(', ');
        if (before !== after) { patch.Planned_Portals = after; changes.push(`Platforms: ${before} → ${after}`); }
      }
      Object.keys(this.APPROVER_EDITABLE).forEach(k => {
        if (details[k] === undefined) return;
        const col = this.APPROVER_EDITABLE[k][0], label = this.APPROVER_EDITABLE[k][1];
        let v = String(details[k]).trim().slice(0, 500);
        if (k === 'vacancies') {
          const n = Number(v);
          if (!n || n < 1 || Math.floor(n) !== n) throw new AppError('Vacancy must be a whole number of at least 1.');
          v = n;
        }
        const old = t.str(row, col);
        if (String(v) === old) return;
        patch[col] = v;
        changes.push(`${label}: ${old || '-'} → ${v || '-'}`);
      });
      if (!changes.length) return { message: 'No change.' };

      const note = `Changed by ${ctx.user.name} (${st.label}): ${changes.join('; ')}`;
      const oldRemark = job.approvals[st.key].remarks;
      patch[st.remarkCol] = (oldRemark ? oldRemark + ' | ' : '') + note;
      t.update(t.rowNumber(ri), patch, { ignoreMissing: true });
      Audit.log(ctx.user, 'job.planPortals', p.id, note);
      Cache_.bump('dash');
      return { message: 'Requisition details updated.' };
    });
  },

  /** Emails of the requester and responsible persons of a requisition (matched by name in USERS) */
  requesterEmails_(job) {
    const names = [job.requestedBy].concat(String(job.responsible || '').split(','))
      .map(n => String(n).trim().toLowerCase()).filter(Boolean);
    return Array.from(new Set(Users.all()
      .filter(u => u.status === 'Active' && u.name && names.includes(u.name.toLowerCase()))
      .map(u => u.email)));
  },

  /** HR / Management sends the requisition back to the requester with a note. Approval restarts after resubmit. */
  requestChanges(p, ctx) {
    const st = this.stageOrThrow_(p.stage);
    if (!this.canAct_(ctx.user, st)) throw new AppError(`Your role (${ctx.user.role}) cannot request changes.`, 403);
    const note = String(p.remarks || '').trim().slice(0, 500);
    if (!note) throw new AppError('Write what should be changed in the remarks.');

    const job = withLock_(() => {
      Db.reset('FMS');
      const t = Db.table('FMS');
      const ri = t.findIndex('Request_No', p.id);
      if (ri < 0) throw new AppError('Requisition ' + p.id + ' was not found.', 404);
      const j = this.dto_(t, t.rows[ri], this.stages(), this.channels(), null);
      if (['Approved', 'Rejected', 'Changes Requested'].includes(j.status)) throw new AppError('Changes can be requested only while the requisition is pending approval.');
      if (['Approved', 'Rejected'].includes(j.approvals[st.key].status)) throw new AppError(`${st.label} has already decided.`);
      if (j.status === 'Changes Requested') throw new AppError('This requisition was sent back for changes.');
      this.assertPrevApproved_(j.approvals, st);

      const patch = { Approval_Status: 'Changes Requested', Change_Request_Note: `${ctx.user.name} (${st.label}): ${note}` };
      this.stages().forEach(s => { patch[s.statusCol] = 'Pending'; });
      t.update(t.rowNumber(ri), patch, { ignoreMissing: true });
      this.stages().forEach(s => Tokens.revoke('approval', j.id + '|' + s.key));
      Audit.log(ctx.user, 'job.requestChanges', j.id, { stage: st.key, note });
      Cache_.bump('dash');
      return j;
    });

    // Notify after saving; a mail problem must not undo the request
    const emails = this.requesterEmails_(job);
    let message = `${job.id} was sent back to the requester for changes.`;
    if (emails.length) {
      try {
        const link = ScriptApp.getService().getUrl() + '#job_creation';
        Mailer.send({
          to: emails[0], cc: emails.slice(1).join(','),
          subject: `Changes requested: ${job.id} – ${job.title}`,
          html: Mailer.layout('Changes requested',
            '<p>Hello,</p><p><b>' + esc_(ctx.user.name) + '</b> (' + esc_(st.label) + ') has asked for changes in this requisition before approval.</p>' +
            Mailer.details([['Request No', job.id], ['Position', job.title], ['Department', job.department], ['Requested changes', note]]) +
            '<p>Open <b>Job Creation</b>, edit the requisition and press <b>Save &amp; Resubmit</b>. Approval restarts from the first step.</p>' +
            Mailer.button(link, 'Open HRMS'))
        });
        message += ' The requester was notified by email.';
      } catch (e) {
        console.error('requestChanges mail failed: ' + e);
        message += ' The email could not be sent.';
      }
    } else {
      message += ' No email was sent: the requester was not found in USERS.';
    }
    return { message };
  },

  /** Changes the planned platforms of a pending requisition (used by the email link, where there is no signed-in user) */
  applyPlan_(id, st, portals, who) {
    const allowed = this.channels().map(c => c.col);
    const picked = (Array.isArray(portals) ? portals : []).map(x => String(x).trim()).filter(x => allowed.includes(x));
    if (!picked.length) throw new AppError('Select at least one platform.');
    withLock_(() => {
      Db.reset('FMS');
      const t = Db.table('FMS');
      const ri = t.findIndex('Request_No', id);
      if (ri < 0) throw new AppError('Requisition ' + id + ' was not found.', 404);
      const job = this.dto_(t, t.rows[ri], this.stages(), this.channels(), null);
      if (['Approved', 'Rejected', 'Changes Requested'].includes(job.status)) throw new AppError('Platforms cannot be changed now.');
      if (['Approved', 'Rejected'].includes(job.approvals[st.key].status)) throw new AppError(`${st.label} has already decided.`);
      this.assertPrevApproved_(job.approvals, st);
      const before = job.plannedPortals.join(', ') || 'none';
      const after = picked.join(', ');
      if (before === after) return;
      const note = `Platforms changed by ${who} (${st.label}): ${before} → ${after}`;
      const old = job.approvals[st.key].remarks;
      const patch = { Planned_Portals: after };
      patch[st.remarkCol] = (old ? old + ' | ' : '') + note;
      t.update(t.rowNumber(ri), patch, { ignoreMissing: true });
      Audit.log(null, 'job.planPortals', id, note);
      Cache_.bump('dash');
    });
  },

  /** In-app approve / reject */
  decide(p, ctx) {
    const st = this.stageOrThrow_(p.stage);
    if (!this.canAct_(ctx.user, st)) {
      throw new AppError(`Your role (${ctx.user.role}) cannot give ${st.label} approval.`, 403);
    }
    return this.apply_(p.id, st.key, p.decision, ctx.user.email, String(p.remarks || '').slice(0, 500), ctx.user);
  },

  /** Core approval logic shared by the app and email links */
  apply_(id, stageKey, decision, approverEmail, remarks, actor) {
    if (!['Approved', 'Rejected'].includes(decision)) throw new AppError('Invalid decision.');
    const st = this.stageOrThrow_(stageKey);
    const stages = this.stages();

    const out = withLock_(() => {
      Db.reset('FMS');
      const t = Db.table('FMS');
      if (!t.has(st.statusCol)) {
        throw new AppError(`FMS has no "${st.statusCol}" column. Run setupDatabase() from the Apps Script editor.`, 500);
      }
      const ri = t.findIndex('Request_No', id);
      if (ri < 0) throw new AppError('Requisition ' + id + ' was not found.', 404);
      const row = t.rows[ri];
      const current = t.str(row, 'Approval_Status');
      if (current === 'Approved') throw new AppError('This requisition is already fully approved.');
      if (current === 'Rejected') throw new AppError('This requisition has already been rejected.');
      if (current === 'Changes Requested') throw new AppError('This requisition was sent back for changes. It can be approved after the requester resubmits it.');
      if (['Approved', 'Rejected'].includes(t.str(row, st.statusCol))) {
        throw new AppError(`${st.label} has already decided on this requisition.`);
      }
      // A step can decide only after every earlier step has approved (HR first, then Management)
      const si = stages.findIndex(s => s.key === st.key);
      const waitingFor = stages.slice(0, si).find(s => t.str(row, s.statusCol) !== 'Approved');
      if (waitingFor) throw new AppError(`${st.label} can decide only after ${waitingFor.label} has approved this requisition.`);

      const now = new Date();
      const patch = {};
      patch[st.statusCol] = decision;
      if (approverEmail) patch[st.mailCol] = approverEmail;
      if (remarks) {
        const oldRemark = t.str(row, st.remarkCol);
        patch[st.remarkCol] = oldRemark ? oldRemark + ' | ' + remarks : remarks;
      }
      if (st.actualCol) patch[st.actualCol] = now;

      const values = stages.map(s => (s.key === st.key ? decision : t.str(row, s.statusCol)));
      let final;
      if (values.includes('Rejected')) {
        final = 'Rejected';
        patch.Actual_Approved = now;
      } else if (values.every(v => v === 'Approved')) {
        final = 'Approved';
        patch.Actual_Approved = now;
        if (!t.get(row, 'Planned2')) patch.Planned2 = addDays_(now, Settings.num('JD_POST_TAT_DAYS', 1));
      } else {
        final = stages.filter((s, i) => values[i] === 'Approved').map(s => s.label).join(' & ') + ' Approved';
      }
      patch.Approval_Status = final;
      t.update(t.rowNumber(ri), patch, { ignoreMissing: true });

      Tokens.revoke('approval', id + '|' + st.key);
      if (final === 'Approved' || final === 'Rejected') stages.forEach(s => Tokens.revoke('approval', id + '|' + s.key));
      Audit.log(actor, 'job.approval', id, { stage: st.key, decision, final });
      Cache_.bump('dash');
      return {
        status: final,
        message: final === 'Approved' ? `${id} is fully approved. JD posting has been planned.`
               : final === 'Rejected' ? `${id} has been rejected.`
               : `${id}: ${st.label} ${decision.toLowerCase()}.`
      };
    });

    // This step approved but the requisition is not finished: mail the next step automatically
    if (decision === 'Approved' && out.status !== 'Approved' && out.status !== 'Rejected') {
      const next = stages[stages.findIndex(s => s.key === st.key) + 1];
      if (next) {
        const n = this.autoMail_(id, next.key, `${st.label} has approved this requisition.`);
        out.message += n ? ` Approval email sent to ${next.label}.`
                         : ` ${this.noApprover_(next)}`;
      }
    }
    return out;
  },

  /** A step can be handled only after every earlier step (APPROVAL_STAGES order) is Approved */
  assertPrevApproved_(approvals, st) {
    const stages = this.stages();
    const i = stages.findIndex(s => s.key === st.key);
    const waiting = stages.slice(0, i).find(s => (approvals[s.key] || {}).status !== 'Approved');
    if (waiting) throw new AppError(`${st.label} can decide only after ${waiting.label} has approved this requisition.`);
  },

  /** Approver emails of a step: *_APPROVAL_EMAILS setting, otherwise active users with that role */
  /** Message shown when no approver could be found for a step */
  noApprover_(st) {
    return st.key === 'HR' ? 'No active user with the role "HR Head" was found. Add one in the USERS sheet.'
      : `No ${st.label} approver email found. Add it in Settings (${st.key}_APPROVAL_EMAILS).`;
  },

  approverEmails_(st) {
    const valid = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
    // The HR step goes only to users whose role is "HR Head" (HR_APPROVAL_EMAILS is ignored for it)
    const configured = st.key === 'HR' ? [] : Settings.list(st.key + '_APPROVAL_EMAILS').filter(valid);
    if (configured.length) return configured;
    const role = { HR: 'hr head', MGMT: 'management', MD: 'md' }[st.key];
    return Array.from(new Set(Users.all()
      .filter(u => u.status === 'Active' && u.role.toLowerCase() === role && valid(u.email))
      .map(u => u.email)));
  },

  /**
   * Sends the one-time approval link of a step to its approver(s) automatically.
   * Never throws (a mail problem must not break saving or approving). Returns the number of recipients.
   * Only the *_Mail column is written, so the approval status columns stay untouched.
   */
  autoMail_(id, stageKey, note) {
    try {
      const st = APPROVAL_STAGE_DEFS[stageKey];
      const emails = this.approverEmails_(st);
      if (!emails.length) { console.warn('No approver email found for ' + st.label); return 0; }
      Db.reset('FMS');
      const t = Db.table('FMS');
      const ri = t.findIndex('Request_No', id);
      if (ri < 0) return 0;
      const job = this.dto_(t, t.rows[ri], this.stages(), this.channels(), null);
      if (['Approved', 'Rejected'].includes(job.status)) return 0;

      const days = Settings.num('LINK_EXPIRY_DAYS', 7);
      const token = Tokens.issue('approval', job.id + '|' + st.key, { email: emails.join(', '), by: 'System' }, days);
      const link = ScriptApp.getService().getUrl() + '?page=approve&req=' + encodeURIComponent(job.id) +
                   '&stage=' + st.key + '&token=' + token;
      const html = Mailer.layout(st.label + ' approval required',
        '<p>Hello,</p><p>A job requisition is waiting for your <b>' + esc_(st.label) + '</b> approval.</p>' +
        (note ? '<p style="color:#475569">' + esc_(note) + '</p>' : '') +
        Mailer.details([
          ['Request No', job.id], ['Position', job.title], ['Department', job.department],
          ['Vacancy', job.vacancies], ['Experience', job.experience], ['Location', job.location],
          ['Budget', this.budgetText_(job.ctc)], ['Planned platforms', job.plannedPortals.join(', ')], ['Requested by', job.requestedBy]
        ]) +
        Mailer.button(link, 'Review and decide') +
        '<p style="font-size:12px;color:#64748b">This link works once and expires in ' + days + ' days. Sent automatically by the system.</p>');

      withLock_(() => {
        const patch = {};
        patch[st.mailCol] = emails.join(', ');
        t.update(t.rowNumber(ri), patch, { ignoreMissing: true });
      });
      Mailer.send({ to: emails[0], cc: emails.slice(1).join(','),
        subject: `Approval required: ${job.id} – ${job.title} (${st.label})`, html });
      Audit.log(null, 'job.autoMail', job.id, { stage: st.key, to: emails });
      return emails.length;
    } catch (e) {
      console.error('autoMail_ failed: ' + (e && e.stack ? e.stack : e));
      return 0;
    }
  },

  /** Sends a one-time approval link. Does NOT change the decision. */
  sendApprovalMail(p, ctx) {
    const st = this.stageOrThrow_(p.stage);
    const email = String(p.email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError('Please enter a valid email address.');

    const t = Db.table('FMS');
    const ri = t.findIndex('Request_No', p.id);
    if (ri < 0) throw new AppError('Requisition ' + p.id + ' was not found.', 404);
    const row = t.rows[ri];
    if (!this.canEdit_(ctx.user, t, row) && !this.isApprover_(ctx.user)) {
      throw new AppError('You cannot send approval requests for this requisition.', 403);
    }
    const job = this.dto_(t, row, this.stages(), this.channels(), null);
    if (['Approved', 'Rejected'].includes(job.status)) throw new AppError(`This requisition is already ${job.status.toLowerCase()}.`);
    if (job.status === 'Changes Requested') throw new AppError('This requisition was sent back for changes. Wait for the requester to resubmit.');
    if (['Approved', 'Rejected'].includes(job.approvals[st.key].status)) throw new AppError(`${st.label} has already decided.`);
    this.assertPrevApproved_(job.approvals, st);

    const days = Settings.num('LINK_EXPIRY_DAYS', 7);
    const token = Tokens.issue('approval', job.id + '|' + st.key, { email, by: ctx.user.name }, days);
    const link = ScriptApp.getService().getUrl() + '?page=approve&req=' + encodeURIComponent(job.id) +
                 '&stage=' + st.key + '&token=' + token;

    const html = Mailer.layout(st.label + ' approval required',
      '<p>Hello,</p><p>A job requisition is waiting for your <b>' + esc_(st.label) + '</b> approval.</p>' +
      Mailer.details([
        ['Request No', job.id], ['Position', job.title], ['Department', job.department],
        ['Vacancy', job.vacancies], ['Experience', job.experience], ['Location', job.location],
        ['Budget', this.budgetText_(job.ctc)], ['Planned platforms', job.plannedPortals.join(', ')], ['Requested by', job.requestedBy]
      ]) +
      Mailer.button(link, 'Review and decide') +
      '<p style="font-size:12px;color:#64748b">This link works once and expires in ' + days + ' days. ' +
      'Sent by ' + esc_(ctx.user.name) + ' (' + esc_(ctx.user.email) + ').</p>');

    // Save state first, then send – a failed email must not leave a half-written row
    withLock_(() => {
      const patch = {};
      patch[st.mailCol] = email;
      patch[st.statusCol] = 'Mail Sent';
      t.update(t.rowNumber(ri), patch, { ignoreMissing: true });
    });
    Mailer.send({ to: email, subject: `Approval required: ${job.id} – ${job.title} (${st.label})`, html });
    Audit.log(ctx.user, 'job.approvalMail', job.id, { stage: st.key, email });
    return { message: `Approval link sent to ${email}. The status changes after they decide.` };
  },

  /** Context for Approval.html (called from doGet, never throws) */
  emailContext_(q) {
    try {
      const st = this.stageOrThrow_(q.stage);
      if (!q.req || !q.token) throw new AppError('This approval link is incomplete.');
      Tokens.verify('approval', q.req + '|' + st.key, q.token);
      const t = Db.table('FMS');
      const ri = t.findIndex('Request_No', q.req);
      if (ri < 0) throw new AppError('The requisition was not found.');
      const j = this.dto_(t, t.rows[ri], this.stages(), this.channels(), null);
      if (['Approved', 'Rejected'].includes(j.status)) throw new AppError(`This requisition has already been ${j.status.toLowerCase()}.`);
      this.assertPrevApproved_(j.approvals, st);
      return {
        ok: true, req: j.id, stage: st.key, stageLabel: st.label, token: q.token,
        logo: Settings.str('COMPANY_LOGO_URL'),
        channels: this.channels(),
        company: Settings.str('COMPANY_NAME', 'DURAGRACE_HRMS'),
        job: {
          title: j.title, department: j.department, vacancies: j.vacancies, experience: j.experience,
          location: j.location,ctc: this.budgetText_(j.ctc), plannedPortals: j.plannedPortals.join(', '), requestedBy: j.requestedBy, status: j.status
        }
      };
    } catch (e) {
      return { ok: false, error: e instanceof AppError ? e.message : 'This link could not be opened.' };
    }
  },

  /** Public: decision submitted from the email link page */
  emailConfirm(p) {
    const st = this.stageOrThrow_(p.stage);
    const data = Tokens.verify('approval', String(p.req || '') + '|' + st.key, p.token);
    // The approver may have changed the platforms on the page; save them before the decision
    if (p.decision === 'Approved' && Array.isArray(p.portals)) this.applyPlan_(String(p.req || ''), st, p.portals, data.email);
    return this.apply_(p.req, st.key, p.decision, data.email, String(p.remarks || '').slice(0, 500),
      { email: data.email + ' (email link)' });
  }
};

function routes_jobs_() {
  return {
    'jobs.bootstrap':    { handler: (p, ctx) => Jobs.bootstrap(p, ctx) },
    'jobs.save':         { handler: (p, ctx) => Jobs.save(p, ctx) },
    'jobs.assign':       { handler: (p, ctx) => Jobs.assign(p, ctx) },
    'jobs.portals':      { handler: (p, ctx) => Jobs.savePortals(p, ctx) },
    'jobs.decide':       { handler: (p, ctx) => Jobs.decide(p, ctx) },
    'jobs.approvalMail': { handler: (p, ctx) => Jobs.sendApprovalMail(p, ctx) },
    'jobs.approvalPlan': { handler: (p, ctx) => Jobs.updatePlan(p, ctx) },
    'jobs.requestChanges': { handler: (p, ctx) => Jobs.requestChanges(p, ctx) },
    'approval.confirm':  { public: true, handler: p => Jobs.emailConfirm(p) }
  };
}



// ============================================================================
// APPROVAL TRACKER — read-only view of where every requisition is waiting
// ============================================================================
/**
 * Used by the Job Approval tab for roles in APPROVAL_READONLY_ROLES (default: Doer).
 * Shows each requisition's approval steps (APPROVAL_STAGES order) and who it is pending with.
 * A user sees the requisitions they are responsible for, plus the ones they requested.
 * Nothing here changes data; approve / reject actions are blocked for these roles in rpc() (RoleGuard).
 */
const APPROVAL_TRACK_STAGES = {
  HR:   { label: 'HR',         col: 'HR_Approved',         remarks: 'HR_Approval_Remarks',         mail: 'HR_Mail' },
  MGMT: { label: 'Management', col: 'Management_Approved', remarks: 'Management_Approval_Remarks', mail: 'Management_Mail' },
  MD:   { label: 'MD',         col: 'MD_Status_1.5',       remarks: 'Remarks1.5',                  mail: 'MD_Mail' }
};

const ApprovalTrack = {
  order_() {
    const l = Settings.list('APPROVAL_STAGES').map(x => x.toUpperCase().replace(/\s+/g, '').replace('MANAGEMENT', 'MGMT'));
    const o = l.filter(k => APPROVAL_TRACK_STAGES[k]);
    return o.length ? o : ['HR', 'MGMT'];
  },

  /** Sheet value of one approval step → approved | rejected | hold | pending */
  state_(v) {
    const s = String(v || '').trim().toLowerCase();
    if (!s) return 'pending';
    if (/reject|declin|^no$|not approved|cancel/.test(s)) return 'rejected';
    if (/^(yes|y|approved?|true|ok|accepted?|done)\b/.test(s)) return 'approved';
    if (/hold|later/.test(s)) return 'hold';
    return 'pending';
  },

  /** Approver email(s) in a *_Mail column → the user's name when known */
  person_(v) {
    const e = String(v || '').split(/[,;\s]+/).find(x => /@/.test(x));
    if (!e) return '';
    const u = Users.byEmail(e);
    return u && u.name ? u.name : e;
  },

  list(p, ctx) {
    const scope = Access.scope(ctx);
    const me = String(ctx.user.name || '').trim().toLowerCase();
    const order = this.order_();
    const items = [];
    const t = Db.tryTable('FMS');
    if (t) {
      t.rows.forEach(r => {
        const id = t.str(r, 'Request_No');
        if (!id) return;
        const requestedBy = t.str(r, 'Requested_By');
        const mine = !!me && requestedBy.toLowerCase().split(/\s*,\s*/).includes(me);
        if (!Access.canSeeReq(scope, id) && !mine) return;
        const overall = t.str(r, 'Approval_Status');
        const allOk = /^approved$/i.test(overall);
        const stages = order.map(k => {
          const S = APPROVAL_TRACK_STAGES[k];
          let state = this.state_(t.has(S.col) ? t.str(r, S.col) : '');
          if (allOk && state === 'pending') state = 'approved';
          return {
            key: k, label: S.label, state,
            remarks: t.has(S.remarks) ? t.str(r, S.remarks) : '',
            by: t.has(S.mail) ? this.person_(t.str(r, S.mail)) : ''
          };
        });
        const rejected = stages.find(s => s.state === 'rejected') || (/reject/i.test(overall) ? { label: 'Approval' } : null);
        const waiting = rejected ? null : stages.find(s => s.state !== 'approved');
        const ts = toDate_(t.get(r, 'Timestamp'));
        items.push({
          id,
          title: t.str(r, 'Designation'),
          department: t.str(r, 'Department'),
          vacancy: t.str(r, 'Vacancy'),
          ctc: t.str(r, 'OFFERING CTC (in LPA)'),
          requestedBy,
          responsible: t.str(r, 'Responsible_Person'),
          urgency: t.str(r, 'Urgency_Level'),
          createdAt: ts ? ts.toISOString() : '',
          status: /changes/i.test(overall) ? 'changes' : rejected ? 'rejected' : waiting ? (waiting.state === 'hold' ? 'hold' : 'pending') : 'approved',
          changeNote: t.has('Change_Request_Note') ? t.str(r, 'Change_Request_Note') : '',
          overall,
          pendingWith: /changes/i.test(overall) ? 'Requester' : waiting ? waiting.label : '',
          rejectedAt: rejected ? rejected.label : '',
          stages,
          mine
        });
      });
    }
    items.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    return { items, stages: order.map(k => APPROVAL_TRACK_STAGES[k].label), readOnly: RoleGuard.readOnly(ctx.user) };
  }
};

function routes_approvaltrack_() {
  return { 'approval.track': { handler: (p, ctx) => ApprovalTrack.list(p, ctx) } };
}

/** Admin-only editor for the Dropdowns sheet. Each column is an independent list. */
const DropdownAdmin = {
  COLUMNS: [
    { key: 'Designation',   label: 'Designation' },
    { key: 'Department',    label: 'Department' },
    { key: 'Work_Location', label: 'Work Location' },
    { key: 'Requested_By',  label: 'Requested By' },
    { key: 'Budget',        label: 'Budget (ranges)' }
  ],

  load() {
    Db.reset('DROPDOWNS');
    // Until the admin saves a Budget list, the page shows the default ranges so they can be edited
    return { columns: this.COLUMNS.map(c => ({ column: c.key, label: c.label,
      values: (DropdownMaster.list(c.key).length || c.key !== 'Budget') ? DropdownMaster.list(c.key) : Jobs.BUDGETS.slice() })) };
  },

  /** Replaces the whole list of one column (used for add, rename and delete) */
  save(p, ctx) {
    const col = this.COLUMNS.find(c => c.key === p.column);
    if (!col) throw new AppError('Unknown dropdown column.');
    const seen = new Set();
    const values = (Array.isArray(p.values) ? p.values : [])
      .map(v => String(v == null ? '' : v).trim().slice(0, 100))
      .filter(v => v && !seen.has(v.toLowerCase()) && seen.add(v.toLowerCase()));
    if (values.length > 500) throw new AppError('A list can have at most 500 values.');

    withLock_(() => {
      const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEETS.DROPDOWNS.name);
      if (!sh) throw new AppError('The Dropdowns sheet was not found. Run setupDropdownSheet() from the Apps Script editor.', 404);

      // Find the column by header; create the header if it does not exist yet
      const lastCol = Math.max(1, sh.getLastColumn());
      const headers = sh.getRange(1, 1, 1, lastCol).getValues()[0];
      let ci = headers.findIndex(h => norm_(h) === norm_(col.key));
      if (ci < 0) {
        ci = headers.some(h => String(h).trim()) ? lastCol : 0;
        sh.getRange(1, ci + 1).setValue(col.key).setFontWeight('bold');
      }
      const c = ci + 1;

      // Only this column is cleared and rewritten; other columns are never touched
      const maxRows = sh.getMaxRows();
      if (maxRows > 1) sh.getRange(2, c, maxRows - 1, 1).clearContent();
      if (values.length) {
        if (values.length + 1 > maxRows) sh.insertRowsAfter(maxRows, values.length + 1 - maxRows);
        sh.getRange(2, c, values.length, 1).setValues(values.map(v => [v]));
      }
    });
    Db.reset('DROPDOWNS');
    Audit.log(ctx.user, 'dropdown.save', col.key, { count: values.length });
    let message = `${col.label} list saved (${values.length} value${values.length === 1 ? '' : 's'}).`;
    if (col.key === 'Requested_By') {
      const known = new Set(Users.all().map(u => u.name.toLowerCase()));
      const unmatched = values.filter(v => !known.has(v.toLowerCase()));
      if (unmatched.length) message += ` Not found in USERS (no email, and "Only my requests" will not match): ${unmatched.join(', ')}.`;
    }
    return { values, message };
  }
};

function routes_dropdown_() {
  const admin = Settings.list('FULL_ACCESS_ROLES');
  const roles = admin.length ? admin : ['Admin'];
  return {
    'dropdown.list': { roles, handler: () => DropdownAdmin.load() },
    'dropdown.save': { roles, handler: (p, ctx) => DropdownAdmin.save(p, ctx) }
  };
}

function approveAllPendingJobs() {
  const t = Db.table('FMS');
  const now = new Date();
  let n = 0;
  withLock_(() => {
    t.rows.forEach((r, ri) => {
      if (!t.str(r, 'Request_No') || !t.str(r, 'Designation')) return;
      if (/^(approved|rejected|changes requested)$/i.test(t.str(r, 'Approval_Status'))) return;
      const patch = { Approval_Status: 'Approved', Actual_Approved: now };
      if (!t.get(r, 'Planned2')) patch.Planned2 = addDays_(now, Settings.num('JD_POST_TAT_DAYS', 1));
      t.update(t.rowNumber(ri), patch, { ignoreMissing: true });
      n++;
    });
  });
  Cache_.bump('dash');
  Logger.log(n + ' pending requisitions were approved.');
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// SECTION: Recruitment  -  TAB: RECRUITMENT PROCESS (screening to final decision, documents)
////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * ============================================================================
 *  HEECPL HRMS v2  —  Code.gs [Recruitment]   (TAB: RECRUITMENT PROCESS)
 * ============================================================================
 *  Server side of the Recruitment Process tab. Browser side: Index.html [Page_Recruitment]
 *
 *  SECTIONS
 *    A. Shared helpers (Recruit)
 *    B. Step 3  Pre-Screening (Screening)
 *               Applicants in "Master Job Application" (MJA) are edited, asked for
 *               documents, shortlisted into Candidate_Data, parked in the pipeline,
 *               or rejected. Legacy Candidate_Data rows that were never screened are
 *               handled here too (through the Transition engine). HR can also add an
 *               applicant by hand ("+ Add Candidate Details").
 *    C. Step 4  Active Calling (Calling)
 *               Every call is written to CALL_HISTORY.
 *                 Shortlist (score >= CALL_PASS_SCORE) → stage cleared ('Approved')
 *                 Reject / Not Interested               → candidate rejected
 *                 Call Later / Did Not Pick / Wrong No. → stays in the calling queue
 *               Calling_Status is only written for final outcomes, so existing
 *               dropdown validation on that column is never broken.
 *    D. Candidate documents (Docs)
 *               1. HR picks the documents to collect and emails the candidate a
 *                  one-time upload link (?page=docs → Public.html [Public_DocUpload]).
 *               2. The candidate uploads each document (no login). Files go to Drive
 *                  (FOLDER_CANDIDATE_DOCS / <ref> - <name>) and a row is added to
 *                  Candidate_Documents with Status = "Pending Review".
 *               3. HR previews every file inside the HRMS, approves it or asks for a
 *                  re-upload with a remark, and can resend the link.
 *               4. When every required document is approved the candidate is
 *                  "Verified" and HR can shortlist in one step.
 *               Reference ("ref") used to link documents to a person:
 *                 MJA applicant      → MJA "Candidate ID" (APP-yyMMdd-row if empty)
 *                 Candidate_Data row → "Candidate ID"
 *               On shortlisting, documents are re-linked to the new Candidate_Data ID.
 *    E. Routes
 *
 *  Later stages (IQ Test, Assessment, Interviews, Negotiation, Final Decision,
 *  Candidate Status) are added to this file as new sections.
 * ============================================================================
 */

/** Candidate details copied from MJA into Candidate_Data when the column exists in both sheets */
const PRESCREEN_COPY_COLS = [
  'Candidate_Name', 'Candidate_email', 'Candidate_Contact', 'Resume_Link', 'Current_Location', 'Permanent_Location',
  'Qualification', 'Other_Qualification', 'Total_experience', 'Current_Company', 'Previous_Companies',
  'Current CTC', 'Expected_CTC', 'Verify_Documents'
];

/** Fields HR can edit (or fill when adding) in Pre-Screening. Only columns that exist in the sheet are shown. */
const EDIT_FIELDS = [
  { col: 'Candidate_Name', label: 'Full name', required: true },
  { col: 'Candidate_email', label: 'Email', type: 'email' },
  { col: 'Candidate_Contact', label: 'Phone', type: 'tel' },
  { col: 'Source', label: 'Source', options: ['Naukri', 'LinkedIn', 'Indeed', 'Website', 'Referral', 'Walk-in', 'Other'] },
  { col: 'Department', label: 'Function / Department', optionsSetting: 'DEPARTMENTS' },
  { col: 'Designation', label: 'Role' },
  { col: 'Total_experience', label: 'No. of years of experience' },
  { col: 'Qualification', label: 'Qualification' },
  { col: 'Other_Qualification', label: 'Other qualification' },
  { col: 'Current_Company', label: 'Current company' },
  { col: 'Previous_Companies', label: 'Previous companies worked for', wide: true },
  { col: 'Current_Location', label: 'Current location' },
  { col: 'Permanent_Location', label: 'Permanent location' },
  { col: 'Current CTC', label: 'Current CTC' },
  { col: 'Expected_CTC', label: 'Expected CTC' },
  { col: 'Resume_Link', label: 'Resume link', type: 'url', wide: true }
];

/** Call outcome → final Calling_Status. Outcomes not listed keep the candidate in the queue. */
const CALL_RESULT = { 'Shortlist': 'Approved', 'Reject': 'Rejected', 'Not Interested': 'Rejected' };

/** Values HR can record in Verify_Documents at Pre-Screening */
const VERIFY_DOC_OPTIONS = ['Verified', 'Not verified', 'Not required'];

const DOC_STATUS = { PENDING: 'Pending Review', APPROVED: 'Approved', REUPLOAD: 'Re-upload', REPLACED: 'Replaced' };
const DOC_MIME = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' };
const DOC_STATE_LABEL = {
  none: 'Not requested', requested: 'Awaiting upload', partial: 'Partly uploaded',
  review: 'To review', reupload: 'Re-upload asked', approved: 'Verified'
};


// ============================================================================
// A. SHARED HELPERS
// ============================================================================
const Recruit = {
  clean_(v, max) { return String(v == null ? '' : v).trim().slice(0, max || 1000); },

  iso_(v) { const d = toDate_(v); return d ? d.toISOString() : ''; },

  phone10_(v) { return String(v || '').replace(/\D/g, '').slice(-10); },

  /** Request_No → basic job info (all requisitions) */
  jobMap_() {
    const m = {};
    const t = Db.tryTable('FMS');
    if (!t) return m;
    t.rows.forEach(r => {
      const id = t.str(r, 'Request_No');
      if (!id) return;
      m[id] = {
        id,
        title: t.str(r, 'Designation'),
        department: t.str(r, 'Department'),
        status: t.str(r, 'Approval_Status'),
        closing: t.str(r, 'Closing_Status') || 'Open',
        vacancies: Number(t.get(r, 'Vacancy')) || 0,
        budget: t.str(r, 'OFFERING CTC (in LPA)'),
        hiringType: this.hiringType_(t.str(r, 'JOB_Type') + ' ' + t.str(r, 'Profile Type'), t.str(r, 'Employees_Name')),
        replacementOf: t.str(r, 'Employees_Name'),
        replacementCtc: t.has('Replacement_Last_CTC') ? t.str(r, 'Replacement_Last_CTC') : ''
      };
    });
    return m;
  },

  /** Requisition's "Job Type" (JOB_Type) → 'Fresh' | 'Replacement' | '' (not set) */
  hiringType_(profileType, employee) {
    const s = String(profileType || '').toLowerCase();
    if (/replac|exist|exciting/.test(s)) return 'Replacement';
    if (/fresh|new|addition|additional/.test(s)) return 'Fresh';
    return employee ? 'Replacement' : '';
  },

  /** Approved, still-open requisitions the user may shortlist into */
  openJobs_(scope, jobs) {
    return Object.keys(jobs).map(k => jobs[k])
      .filter(j => j.status === 'Approved' && !/closed|filled|cancel|hold/i.test(j.closing) && Access.canSeeReq(scope, j.id))
      .sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }));
  },

  /** "M12" = MJA sheet row 12 · "CCAN-0012" = Candidate_Data row with ID CAN-0012 */
  parseKey_(key) {
    key = String(key || '');
    if (/^M\d+$/.test(key)) return { src: 'mja', rowNum: Number(key.slice(1)) };
    if (key.length > 1 && key.charAt(0) === 'C') return { src: 'cand', id: key.slice(1) };
    throw new AppError('Invalid candidate reference.');
  },

  /** Row index of an MJA applicant; the name guards against rows that moved since the list was loaded */
  mjaRow_(t, rowNum, name) {
    const ri = rowNum - t.firstDataRow;
    const row = t.rows[ri];
    if (ri < 0 || !row || t.str(row, 'Candidate_Name') !== String(name || '').trim()) {
      throw new AppError('The applicant list has changed since it was loaded. Refresh and try again.', 409);
    }
    return ri;
  },

  /** Candidate_Data row index, with a visibility check */
  candRow_(t, id, scope) {
    const ri = t.findIndex('Candidate ID', id);
    if (ri < 0) throw new AppError('Candidate ' + id + ' was not found.', 404);
    if (!Access.canSeeReq(scope, t.str(t.rows[ri], 'Request_No'))) {
      throw new AppError('You do not have access to this candidate.', 403);
    }
    return ri;
  },

  /** Fresh, access-checked row for a list key → { src, key, t, ri, row, rowNum | id } */
  entity_(key, name, scope) {
    const ref = this.parseKey_(key);
    if (ref.src === 'mja') {
      Db.reset('MJA');
      const t = Db.table('MJA');
      const ri = this.mjaRow_(t, ref.rowNum, name);
      const row = t.rows[ri];
      if (!Access.canSeeApplicant(scope, t.str(row, 'Link Job ID'), t.str(row, 'Department'))) {
        throw new AppError('You do not have access to this applicant.', 403);
      }
      return { src: 'mja', key, t, ri, row, rowNum: ref.rowNum };
    }
    Db.reset('CANDIDATES');
    const t = Db.table('CANDIDATES');
    const ri = this.candRow_(t, ref.id, scope);
    return { src: 'cand', key, t, ri, row: t.rows[ri], id: ref.id };
  },

  /** Every non-empty field of a candidate / applicant row (full profile view) */
  profile(p, ctx) {
    const e = this.entity_(p.key, p.name, Access.scope(ctx));
    const fields = [];
    e.t.headers.forEach((h, i) => {
      if (!h || /password/i.test(h)) return;
      let v = e.row[i];
      if (v instanceof Date) {
        if (isNaN(v)) v = '';
        else v = fmtDate_(v, (v.getHours() || v.getMinutes()) ? 'dd-MMM-yyyy HH:mm' : 'dd-MMM-yyyy');
      }
      v = String(v == null ? '' : v).trim();
      if (v) fields.push({ label: h, value: v.slice(0, 1000), link: /^https?:\/\/\S+$/i.test(v) });
    });
    return { sheet: e.t.def.name, fields };
  }
};


// ============================================================================
// B. STEP 3 — PRE-SCREENING
// ============================================================================
const Screening = {
  bucket_(status) {
    const s = String(status || '').trim().toLowerCase();
    if (s === 'shortlisted') return 'shortlisted';
    if (s === 'rejected') return 'rejected';
    if (s === 'pipeline') return 'pipeline';
    return 'pending';
  },

  docSummary_(t, r, ref, docIdx) {
    return Docs.summary_(Docs.parseRequested_(t.str(r, 'Docs_Requested')), ref ? docIdx[ref] : null);
  },

  mjaDto_(t, r, ri, jobs, docIdx) {
    const link = t.str(r, 'Link Job ID');
    const ref = t.str(r, 'Candidate ID');
    return {
      key: 'M' + t.rowNumber(ri),
      src: 'mja',
      bucket: this.bucket_(t.str(r, 'Status')),
      appliedAt: Recruit.iso_(t.get(r, 'Timestamp')),
      ref,
      name: t.str(r, 'Candidate_Name'),
      email: t.str(r, 'Candidate_email'),
      phone: t.str(r, 'Candidate_Contact'),
      source: normalizeSource_(t.str(r, 'Source')),
      department: t.str(r, 'Department'),
      designation: t.str(r, 'Designation'),
      experience: t.str(r, 'Total_experience'),
      resume: t.str(r, 'Resume_Link'),
      linkJob: link,
      linkJobTitle: jobs[link] ? jobs[link].title : '',
      formSent: /^(yes|true|sent)$/i.test(t.str(r, 'Form_Sent')),
      formSentAt: Recruit.iso_(t.get(r, 'Form_Sent_Time')),
      remarks: t.str(r, 'Screening_Remarks'),
      score: t.str(r, 'Screening_Score'),
      verifyDocs: t.str(r, 'Verify_Documents'),
      location: t.str(r, 'Current_Location'),
      qualification: t.str(r, 'Qualification'),
      otherQual: t.str(r, 'Other_Qualification'),
      currentCompany: t.str(r, 'Current_Company'),
      prevCompanies: t.str(r, 'Previous_Companies'),
      permLocation: t.str(r, 'Permanent_Location'),

      notice: t.str(r, 'If Employed Notice_period Time'),
      currentCtc: t.str(r, 'Current CTC'),
      expectedCtc: t.str(r, 'Expected_CTC'),
//
      decidedBy: t.str(r, 'Screened_By'),
      decidedAt: Recruit.iso_(t.get(r, 'Screened_At')),
      docs: this.docSummary_(t, r, ref, docIdx)
    };
  },

  candDto_(t, r, loc, jobs, docIdx) {
    const req = t.str(r, 'Request_No');
    const job = jobs[req] || {};
    const ref = t.str(r, 'Candidate ID');
    return {
      key: 'C' + ref,
      src: 'cand',
      bucket: loc.type === 'pipeline' ? 'pipeline' : 'pending',
      appliedAt: Recruit.iso_(t.get(r, 'Timestamp')),
      ref,
      name: t.str(r, 'Candidate_Name'),
      email: t.str(r, 'Candidate_email'),
      phone: t.str(r, 'Candidate_Contact'),
      source: normalizeSource_(t.str(r, 'Source')),
      department: t.str(r, 'Department') || job.department || '',
      designation: t.str(r, 'Designation') || job.title || '',
      experience: t.str(r, 'Total_experience'),
      resume: t.str(r, 'Resume_Link'),
      linkJob: req,
      linkJobTitle: job.title || '',
      formSent: false,
      formSentAt: '',
      remarks: t.str(r, 'Screening_Remarks'),
      score: t.str(r, 'Screening_Score'),
      verifyDocs: t.str(r, 'Verify_Documents'),
      location: t.str(r, 'Current_Location'),
//
      qualification: t.str(r, 'Qualification'),
      otherQual: t.str(r, 'Other_Qualification'),
      currentCompany: t.str(r, 'Current_Company'),
      prevCompanies: t.str(r, 'Previous_Companies'),
      permLocation: t.str(r, 'Permanent_Location'),
//
      notice: t.str(r, 'If Employed Notice_period Time'),
      currentCtc: t.str(r, 'Current CTC'),
      expectedCtc: t.str(r, 'Expected_CTC'),
//
      decidedBy: t.str(r, 'Screened_By'),
      decidedAt: '',
      docs: this.docSummary_(t, r, ref, docIdx)
    };
  },

  bootstrap(p, ctx) {
    const scope = Access.scope(ctx);
    const jobs = Recruit.jobMap_();
    const docIdx = Docs.index_();
    const items = [];

    const mja = Db.tryTable('MJA');
    if (mja) {
      mja.rows.forEach((r, ri) => {
        if (!isRealName_(mja.str(r, 'Candidate_Name'))) return;
        if (!Access.canSeeApplicant(scope, mja.str(r, 'Link Job ID'), mja.str(r, 'Department'))) return;
        items.push(this.mjaDto_(mja, r, ri, jobs, docIdx));
      });
    }

    // Legacy Candidate_Data rows that were never screened (same rule as the Pipeline engine)
    const cand = Db.tryTable('CANDIDATES');
    if (cand) {
      cand.rows.forEach(r => {
        if (!cand.str(r, 'Candidate ID') || !isRealName_(cand.str(r, 'Candidate_Name'))) return;
        if (!Access.canSeeReq(scope, cand.str(r, 'Request_No'))) return;
        const loc = Pipeline.locate(Pipeline.reader(cand, r));
        if (loc.type === 'prescreen' || loc.type === 'pipeline') items.push(this.candDto_(cand, r, loc, jobs, docIdx));
      });
    }

    items.sort((a, b) => (b.appliedAt || '').localeCompare(a.appliedAt || ''));
    // Shortlisted and rejected people are only listed here, so their detail fields are not sent
    // (the full profile is still one click away). This keeps the page fast as the list grows.
    const HEAVY = ['location', 'qualification', 'otherQual', 'currentCompany', 'prevCompanies', 'permLocation', 'notice', 'currentCtc', 'expectedCtc', 'formSentAt'];
    items.forEach(i => { if (i.bucket !== 'pending' && i.bucket !== 'pipeline') HEAVY.forEach(k => { delete i[k]; }); });
    return {
      items,
      jobs: Recruit.openJobs_(scope, jobs),
      skippable: SKIPPABLE.filter(k => Pipeline.isEnabled(k)).map(k => ({ key: k, label: STAGE_BY_KEY[k].label, step: STAGE_BY_KEY[k].step })),
      hasForm: !!Settings.str('CANDIDATE_FORM_URL'),
      screenMax: Settings.num('SCREEN_MAX_SCORE', 10),
      screenPass: Settings.num('SCREEN_PASS_SCORE', 0),
      canAdd: !!mja && mja.has('Candidate_Name'),
      slaDays: Settings.num('SLA_PRESCREEN', 1)
    };
  },

  // ------------------------------------------------------------------ field helpers (edit + add)
  assertEditable_(e) {
    if (e.src === 'mja') {
      if (this.bucket_(e.t.str(e.row, 'Status')) === 'shortlisted') {
        throw new AppError('This applicant is already shortlisted. Update their details in the later stages.');
      }
      return;
    }
    const loc = Pipeline.locate(Pipeline.reader(e.t, e.row));
    if (loc.type !== 'prescreen' && loc.type !== 'pipeline') throw new AppError(`This candidate is already at ${loc.label}.`);
  },

  cellText_(v) {
    if (v instanceof Date) return isNaN(v) ? '' : fmtDate_(v, 'dd-MMM-yyyy');
    return String(v == null ? '' : v).trim();
  },

  /** Form definition for the edit / add modal. row = null gives empty values. */
  fieldDefs_(t, row) {
    return EDIT_FIELDS.filter(f => t.has(f.col)).map(f => ({
      col: f.col, label: f.label, type: f.type || 'text', required: !!f.required, wide: !!f.wide,
      options: f.optionsSetting ? Settings.list(f.optionsSetting) : (f.options || null),
      value: row ? this.cellText_(t.get(row, f.col)) : ''
    }));
  },

  /** Cleans and validates one submitted value. Returns '' for empty, a Number for number fields. */
  fieldValue_(f, raw) {
    const v = Recruit.clean_(raw, f.type === 'url' ? 1000 : 300);
    if (f.required && !v) throw new AppError(f.label + ' is required.');
    if (!v) return '';
    if (f.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw new AppError('Enter a valid email address.');
    if (f.type === 'tel') {
      const d = v.replace(/\D/g, '');
      if (d.length < 10 || d.length > 13) throw new AppError('Enter a valid phone number (10 digits).');
    }
    if (f.type === 'url' && !/^https?:\/\//i.test(v)) throw new AppError('The resume link must start with http:// or https://');
    if (f.type === 'number') {
      if (isNaN(Number(v))) throw new AppError(f.label + ' must be a number.');
      return Number(v);
    }
    return v;
  },

  // ------------------------------------------------------------------ edit candidate details
  editLoad(p, ctx) {
    const e = Recruit.entity_(p.key, p.name, Access.scope(ctx));
    this.assertEditable_(e);
    return { sheet: e.t.def.name, fields: this.fieldDefs_(e.t, e.row) };
  },

  update(p, ctx) {
    const vals = p.values || {};
    const scope = Access.scope(ctx);
    const res = withLock_(() => {
      const e = Recruit.entity_(p.key, p.name, scope);
      this.assertEditable_(e);
      const patch = {};
      const changed = [];
      EDIT_FIELDS.forEach(f => {
        if (!e.t.has(f.col) || !Object.prototype.hasOwnProperty.call(vals, f.col)) return;
        const v = this.fieldValue_(f, vals[f.col]);
        if (String(v) === this.cellText_(e.t.get(e.row, f.col))) return;
        patch[f.col] = v;
        changed.push(f.label);
      });
      if (changed.length) e.t.update(e.t.rowNumber(e.ri), patch);
      return { changed, name: e.t.str(e.t.rows[e.ri], 'Candidate_Name'), where: e.src === 'mja' ? 'MJA row ' + e.rowNum : e.id };
    });

    if (!res.changed.length) return { message: 'No changes to save.' };
    Audit.log(ctx.user, 'prescreen.edit', res.where, res.changed.join(', '));
    Cache_.bump('dash');
    return { message: `Saved ${res.changed.length} change${res.changed.length > 1 ? 's' : ''} for ${res.name}.` };
  },

  // ------------------------------------------------------------------ add applicant by hand
  addLoad(p, ctx) {
    const t = Db.table('MJA');
    if (!t.has('Candidate_Name')) throw new AppError('Master Job Application has no "Candidate_Name" column.', 500);
    return { sheet: t.def.name, fields: this.fieldDefs_(t, null), jobs: Recruit.openJobs_(Access.scope(ctx), Recruit.jobMap_()) };
  },

  add(p, ctx) {
    const vals = p.values || {};
    const scope = Access.scope(ctx);
    const req = Recruit.clean_(p.req, 50);
    const job = req ? Recruit.jobMap_()[req] : null;
    if (req && (!job || !Access.canSeeReq(scope, req))) throw new AppError(`Requisition ${req} is not available to you.`);

    const out = withLock_(() => {
      Db.reset('MJA');
      const t = Db.table('MJA');
      if (!t.has('Candidate_Name')) throw new AppError('Master Job Application has no "Candidate_Name" column.', 500);

      const patch = {};
      EDIT_FIELDS.forEach(f => {
        if (!t.has(f.col)) return;
        const v = this.fieldValue_(f, vals[f.col]);
        if (v !== '') patch[f.col] = v;
      });

      const email = String(patch.Candidate_email || '').toLowerCase();
      const phone = Recruit.phone10_(patch.Candidate_Contact);
      if (!email && phone.length !== 10) throw new AppError('Enter an email address or a phone number.');
      const dup = t.rows.find(r =>
        (email && t.str(r, 'Candidate_email').toLowerCase() === email) ||
        (phone.length === 10 && Recruit.phone10_(t.str(r, 'Candidate_Contact')) === phone));
      if (dup) throw new AppError(`${t.str(dup, 'Candidate_Name')} is already in the applicant list with the same email or phone.`);

      if (job) {
        patch['Link Job ID'] = req;
        if (!patch.Department) patch.Department = job.department;
        if (!patch.Designation) patch.Designation = job.title;
      }
      if (!Access.canSeeApplicant(scope, patch['Link Job ID'] || '', patch.Department || '')) {
        throw new AppError('You can only add applicants for your own requisitions or departments.', 403);
      }

      patch.Timestamp = new Date();
      patch.Added_By = ctx.user.name;
      if (t.has('Candidate ID')) patch['Candidate ID'] = this.nextApplicationId_(t);
      const res = t.append(patch, { presenceName: 'Candidate_Name', ignoreMissing: true });
      return { name: patch.Candidate_Name, rowNum: res.rowNum };
    });

    Audit.log(ctx.user, 'prescreen.add', 'MJA row ' + out.rowNum, out.name);
    Cache_.bump('dash');
    return { message: `${out.name} added to the Pre-Screening pool.` };
  },

  /** Screening score + HR's document check, sent from the candidate popup */
  screenInput_(p, forShortlist) {
    const max = Settings.num('SCREEN_MAX_SCORE', 10);
    const pass = Settings.num('SCREEN_PASS_SCORE', 0);
    const out = {};
    if (p.score === '' || p.score == null) {
      if (forShortlist) throw new AppError(`Enter the screening score (0–${max}).`);
    } else {
      const v = Number(p.score);
      if (isNaN(v) || v < 0 || v > max) throw new AppError(`The screening score must be between 0 and ${max}.`);
      if (forShortlist && pass > 0 && v < pass) {
        throw new AppError(`Score ${v}/${max} is below the pass mark of ${pass}. Re-check the score or choose Reject.`);
      }
      out.Screening_Score = v;
    }
    const vd = Recruit.clean_(p.verifyDocs, 30);
    if (vd) {
      if (!VERIFY_DOC_OPTIONS.includes(vd)) throw new AppError('Choose a valid value for the document check.');
      out.Verify_Documents = vd;
    }
    return out;
  },

  // ------------------------------------------------------------------ shortlist
  shortlist(p, ctx) {
    const req = Recruit.clean_(p.req, 50);
    const remarks = Recruit.clean_(p.remarks, 1000);
    const skip = parseSkipPlan_(p.skip).filter(k => Pipeline.isEnabled(k));
    const screen = this.screenInput_(p, false);
    const scope = Access.scope(ctx);
    const jobs = Recruit.jobMap_();
    const job = jobs[req];
    if (!req || !job) throw new AppError('Select the requisition this candidate is shortlisted for.');
    if (job.status !== 'Approved') throw new AppError(`Requisition ${req} is not approved yet.`);
    if (!Access.canSeeReq(scope, req)) throw new AppError(`You are not responsible for requisition ${req}.`, 403);

    const ref = Recruit.parseKey_(p.key);
    if (ref.src === 'cand') {
      return this.decideCand_(ref.id, 'Shortlisted', { req, remarks, skip, screen }, ctx, scope);
    }

    const out = withLock_(() => {
      ['MJA', 'CANDIDATES', 'LEADS', 'DOCS'].forEach(k => Db.reset(k));
      const mja = Db.table('MJA');
      const mri = Recruit.mjaRow_(mja, ref.rowNum, p.name);
      const m = mja.rows[mri];
      if (!Access.canSeeApplicant(scope, mja.str(m, 'Link Job ID'), mja.str(m, 'Department'))) {
        throw new AppError('You do not have access to this applicant.', 403);
      }
      const bucket = this.bucket_(mja.str(m, 'Status'));
      if (bucket === 'shortlisted') throw new AppError('This applicant has already been shortlisted.');
      if (bucket === 'rejected') throw new AppError('This applicant was rejected. Move them back to the pool first.');

      const cand = Db.table('CANDIDATES');
      ['Candidate ID', 'Request_No', 'Candidate_Name', 'Screening_Status'].forEach(c => {
        if (!cand.has(c)) throw new AppError(`Candidate_Data has no "${c}" column. Run setupDatabase() from the Apps Script editor.`, 500);
      });

      // Same person already in the pipeline for this requisition?
      const name = mja.str(m, 'Candidate_Name');
      const email = mja.str(m, 'Candidate_email').toLowerCase();
      const phone = Recruit.phone10_(mja.str(m, 'Candidate_Contact'));
      const dup = cand.rows.find(cr => cand.str(cr, 'Request_No') === req && (
        (email && cand.str(cr, 'Candidate_email').toLowerCase() === email) ||
        (phone.length === 10 && Recruit.phone10_(cand.str(cr, 'Candidate_Contact')) === phone)));
      if (dup) throw new AppError(`${name} is already in the pipeline for ${req} (${cand.str(dup, 'Candidate ID') || 'existing row'}).`);

      const now = new Date();
      const appRef = mja.str(m, 'Candidate ID');
      const genId = this.nextCandidateId_(cand);
      const patch = {
        'Candidate ID': genId,
        Request_No: req,
        Timestamp: toDate_(mja.get(m, 'Timestamp')) || now,
        Department: job.department || mja.str(m, 'Department'),
        Designation: job.title || mja.str(m, 'Designation'),
        Source: normalizeSource_(mja.str(m, 'Source')),
        Created_Date: now,
        App_ID: appRef || ('MJA-' + ref.rowNum),
        Screening_Status: 'Shortlisted',
        Screening_Remarks: remarks,
        Screened_By: ctx.user.name,
        Planned4: addDays_(toDate_(mja.get(m, 'Timestamp')) || now, Settings.num('SLA_PRESCREEN', 1)),
        Actual4: now,
        Skip_Steps: skip.join(',')
      };
      PRESCREEN_COPY_COLS.forEach(c => {
        if (!mja.has(c) || !cand.has(c)) return;
        const v = mja.get(m, c);
        if (v !== '' && v != null) patch[c] = v;
      });
      Object.assign(patch, screen);

      // Document request state travels with the candidate
      const docSum = this.docSummary_(mja, m, appRef, appRef ? Docs.index_(appRef) : {});
      if (docSum.requested) {
        ['Docs_Requested', 'Docs_Requested_At', 'Docs_Requested_By', 'Docs_Approved_By', 'Docs_Approved_At'].forEach(c => {
          if (mja.has(c)) patch[c] = mja.get(m, c);
        });
        patch.Docs_Status = docSum.label;
        if (docSum.status === 'approved') patch.Document_Verified = 'Yes';
      }

      const res = cand.append(patch, { ignoreMissing: true });

      // Column A may hold an ID formula: read back the value the sheet actually shows
      SpreadsheetApp.flush();
      const idCol = cand.idx('Candidate ID') + 1;
      const idCell = cand.sheet.getRange(res.rowNum, idCol);
      let id = String(idCell.getValue() || '').trim();
      if (!id && !idCell.getFormula()) {
        // No ID formula in this column: write the generated ID ourselves
        idCell.setValue(genId);
        id = genId;
      }
      if (!id) {
        this.rollback_(cand, res.rowNum, patch);
        throw new AppError(`Candidate_Data did not produce a Candidate ID in row ${res.rowNum}. ` +
          'Check the formula in the Candidate ID column, then shortlist again.', 500);
      }
      cand.rows[res.ri][idCol - 1] = id;

      const mPatch = Object.assign({ Status: 'Shortlisted', 'Link Job ID': req, Screening_Remarks: remarks, Screened_By: ctx.user.name, Screened_At: now }, screen);
      if (!appRef) mPatch['Candidate ID'] = id;
      mja.update(mja.rowNumber(mri), mPatch, { ignoreMissing: true });

      if (appRef && appRef !== id) Docs.rekey_(appRef, id);

      // Steps left out of the journey right after Pre-Screening are bypassed now; later ones when their turn comes
      const bypassed = Transition.applySkipPlan_(cand, res.ri, PRESCREEN, now);
      const pc = Transition.nextPlannedCol_(bypassed.length ? bypassed[bypassed.length - 1] : PRESCREEN);
      if (pc && cand.has(pc)) cand.update(res.rowNum, { [pc]: addDays_(now, Transition.plannedDays_(pc)) });

      const loc = Pipeline.locate(Pipeline.reader(cand, cand.rows[res.ri]));
      this.ensureLead_(id, req, cand, cand.rows[res.ri], loc, now);
      return { id, name, loc, appRef, bypassed: bypassed.map(s => s.label) };
    });

    if (out.appRef) Tokens.revoke('docs', out.appRef);
    Audit.log(ctx.user, 'prescreen.shortlist', out.id, { req, skip });
    Cache_.bump('dash');
    const bp = out.bypassed.length ? ` Bypassed: ${out.bypassed.join(', ')}.` : '';
    return { id: out.id, message: `${out.name} shortlisted for ${req} as ${out.id}.${bp} Next step: ${out.loc.label}.` };
  },

  /** Next "APP-00001" style reference for Master Job Application rows */
  nextApplicationId_(t) {
    let max = 0;
    t.rows.forEach(r => {
      const m = t.str(r, 'Candidate ID').match(/^APP-(\d+)$/i);
      if (m) max = Math.max(max, Number(m[1]));
    });
    return 'APP-' + String(max + 1).padStart(5, '0');
  },

  nextCandidateId_(t) {
    let max = 0, prefix = 'CAN-', width = 4;
    t.rows.forEach(r => {
      const m = t.str(r, 'Candidate ID').match(/^(.*?)(\d+)$/);
      if (m && Number(m[2]) >= max) { max = Number(m[2]); prefix = m[1]; width = m[2].length; }
    });
    return prefix + String(max + 1).padStart(width, '0');
  },

  /** Clears the cells written by a failed append (formula cells are left alone) */
  rollback_(t, rowNum, patch) {
    const prot = t.def.protectedCols || [];
    Object.keys(patch).forEach(h => {
      const i = t.idx(h);
      if (i < 0 || prot.includes(i + 1)) return;
      const rg = t.sheet.getRange(rowNum, i + 1);
      if (!rg.getFormula()) rg.setValue('');
    });
  },

  /** Creates the LEAD_MASTER row so later stages can keep it in sync */
  ensureLead_(id, req, cand, row, loc, now) {
    const lt = Db.tryTable('LEADS');
    if (!lt || !lt.has('Lead_ID') || lt.findIndex('Lead_ID', id) >= 0) return;
    lt.append({
      Lead_ID: id, Job_ID: req,
      Name: cand.str(row, 'Candidate_Name'), Email: cand.str(row, 'Candidate_email'),
      Phone: cand.str(row, 'Candidate_Contact'), Source: cand.str(row, 'Source'),
      Current_Stage: loc.type === 'hired' ? 'Hired' : loc.label, Status: 'Active',
      LastAction: 'Pre-Screening: Shortlisted', Timestamp: now
    }, { presenceName: 'Lead_ID', ignoreMissing: true });
  },

  // ------------------------------------------------------------------ reject / pipeline / back to pool
  decide(p, ctx) {
    const action = String(p.action || '');
    const status = { reject: 'Rejected', pipeline: 'Pipeline', restore: '' }[action];
    if (status === undefined) throw new AppError('Invalid action.');
    const remarks = Recruit.clean_(p.remarks, 1000);
    if (action === 'reject' && !remarks) throw new AppError('Enter a reason for the rejection.');
    const screen = action === 'restore' ? {} : this.screenInput_(p, false);
    const scope = Access.scope(ctx);
    const ref = Recruit.parseKey_(p.key);

    if (ref.src === 'cand') return this.decideCand_(ref.id, status, { remarks, screen }, ctx, scope);

    const name = withLock_(() => {
      const e = Recruit.entity_(p.key, p.name, scope);
      const t = e.t;
      if (!t.has('Status')) throw new AppError('Master Job Application has no "Status" column. Run setupDatabase().', 500);
      const cur = this.bucket_(t.str(e.row, 'Status'));
      if (cur === 'shortlisted') throw new AppError('This applicant is already shortlisted. Manage them from the recruitment stages.');
      if (action === 'restore' && cur === 'pending') throw new AppError('This applicant is already in the pool.');
      t.update(t.rowNumber(e.ri), Object.assign({
        Status: status, Screening_Remarks: remarks, Screened_By: ctx.user.name, Screened_At: new Date()
      }, screen), { ignoreMissing: true });
      return t.str(e.row, 'Candidate_Name');
    });

    Audit.log(ctx.user, 'prescreen.' + action, 'MJA row ' + ref.rowNum, { name, remarks });
    Cache_.bump('dash');
    const msg = { reject: `${name} rejected.`, pipeline: `${name} moved to the pipeline.`, restore: `${name} moved back to the pool.` };
    return { message: msg[action] };
  },

  /** Legacy Candidate_Data rows go through the standard Transition engine */
  decideCand_(id, status, o, ctx, scope) {
    Db.reset('CANDIDATES');
    const t = Db.table('CANDIDATES');
    const ri = Recruit.candRow_(t, id, scope);
    const loc = Pipeline.locate(Pipeline.reader(t, t.rows[ri]));
    if (loc.type !== 'prescreen' && loc.type !== 'pipeline') {
      throw new AppError(`This candidate is no longer in Pre-Screening (current step: ${loc.label}).`);
    }
    if (status === '' && loc.type !== 'pipeline') throw new AppError('This candidate is already pending review.');

    const extra = {};
    Object.keys(o.screen || {}).forEach(k => { if (t.has(k)) extra[k] = o.screen[k]; });
    if (status === 'Shortlisted') {
      extra.Request_No = o.req;
      if (t.has('Skip_Steps')) extra.Skip_Steps = (o.skip || []).join(',');
    }
    const res = Transition.apply(id, 'prescreen', {
      status, remarks: o.remarks || '', actor: ctx.user.name, extra,
      markActual: status === 'Shortlisted' || status === 'Rejected',
      leadAction: 'Pre-Screening: ' + (status || 'Back to pool')
    });
    if (status === 'Shortlisted' || status === 'Rejected') Tokens.revoke('docs', id);
    const name = t.str(t.rows[ri], 'Candidate_Name');
    Audit.log(ctx.user, 'prescreen.decide', id, { status: status || 'pool', remarks: o.remarks });
    const msg = status === 'Shortlisted' ? `${name} shortlisted. Next step: ${res.location.label}.`
      : status === 'Rejected' ? `${name} rejected.`
      : status === 'Pipeline' ? `${name} moved to the pipeline.` : `${name} moved back to the pool.`;
    return { id, message: msg };
  },

  // ------------------------------------------------------------------ application form email
  sendForm(p, ctx) {
    const ref = Recruit.parseKey_(p.key);
    if (ref.src !== 'mja') throw new AppError('The application form can only be sent to applicants in the pool.');
    const base = Settings.str('CANDIDATE_FORM_URL');
    if (!base) throw new AppError('CANDIDATE_FORM_URL is empty. Set it in System → Settings.');

    const e = Recruit.entity_(p.key, p.name, Access.scope(ctx));
    const t = e.t, r = e.row;
    const name = t.str(r, 'Candidate_Name');
    const email = t.str(r, 'Candidate_email');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError('This applicant has no valid email address.');

    const req = t.str(r, 'Link Job ID');
    const job = Recruit.jobMap_()[req];
    const q = [];
    if (req) q.push('req=' + encodeURIComponent(req));
    if (job) q.push('title=' + encodeURIComponent(job.title), 'dept=' + encodeURIComponent(job.department));
    q.push('name=' + encodeURIComponent(name), 'email=' + encodeURIComponent(email));
    const link = base + (base.indexOf('?') >= 0 ? '&' : '?') + q.join('&');
    const company = Mailer.brand();

    const html = Mailer.layout('Complete your application',
      '<p>Dear ' + esc_(name) + ',</p>' +
      '<p>Thank you for your interest in ' + esc_(company) +
      (job ? ' for the position of <b>' + esc_(job.title) + '</b>' : '') + '. ' +
      'Please complete your application form so we can take your profile forward.</p>' +
      Mailer.button(link, 'Complete application form') +
      '<p style="font-size:12px;color:#64748b">If the button does not work, copy this link into your browser:<br>' + esc_(link) + '</p>' +
      '<p>Regards,<br>HR Team, ' + esc_(company) + '</p>');

    // Marked as sent only after the email actually went out
    Mailer.send({ to: email, subject: company + ' – Complete your job application', html });
    withLock_(() => {
      const e2 = Recruit.entity_(p.key, p.name, Access.scope(ctx));
      e2.t.update(e2.t.rowNumber(e2.ri), { Form_Sent: 'Yes', Form_Sent_By: ctx.user.name, Form_Sent_Time: new Date() }, { ignoreMissing: true });
    });
    Audit.log(ctx.user, 'prescreen.sendForm', 'MJA row ' + ref.rowNum, email);
    return { message: 'Application form sent to ' + email + '.' };
  }
};


// ============================================================================
// C. STEP 4 — ACTIVE CALLING
// ============================================================================
const Calling = {
  stage_() { return STAGE_BY_KEY.calling; },

  questions_() {
    const t = Db.tryTable('QUESTIONS');
    if (!t) return [];
    return t.rows.map((r, i) => ({
      id: t.str(r, 'Question_ID') || ('Q' + (i + 1)),
      text: t.str(r, 'Question'),
      weight: Math.max(0, Number(t.get(r, 'Weightage')) || 0)
    })).filter(q => q.text && q.weight > 0);
  },

  maxScore_(qs) {
    return qs.length ? qs.reduce((a, q) => a + q.weight, 0) : Settings.num('CALL_MAX_SCORE', 50);
  },

  /** One pass over CALL_HISTORY: last call per candidate + today's numbers */
  callIndex_(me) {
    const out = { last: {}, today: { mine: 0, team: 0, byOutcome: {} } };
    CALL_OUTCOMES.forEach(o => { out.today.byOutcome[o] = 0; });
    const t = Db.tryTable('CALLS');
    if (!t) return out;
    const dayStart = parseYmd_(fmtDate_(new Date(), 'yyyy-MM-dd')).getTime(), dayEnd = dayStart + 86400000;
    t.rows.forEach(r => {
      const id = t.str(r, 'Candidate_ID');
      if (!id) return;
      const ts = toDate_(t.get(r, 'Timestamp'));
      const ms = ts ? ts.getTime() : 0;
      const raw = t.str(r, 'Outcome');
      const rec = out.last[id] || (out.last[id] = { count: 0, ms: -1 });
      rec.count++;
      if (ms >= rec.ms) {
        rec.ms = ms;
        rec.at = ts ? ts.toISOString() : '';
        rec.outcome = normalizeOutcome_(raw) || raw;
        rec.by = t.str(r, 'Caller');
        rec.callback = Recruit.iso_(t.get(r, 'Callback_Time'));
      }
      if (ms >= dayStart && ms < dayEnd) {
        out.today.team++;
        if (t.str(r, 'Caller') === me) {
          out.today.mine++;
          const o = normalizeOutcome_(raw);
          if (o) out.today.byOutcome[o]++;
        }
      }
    });
    return out;
  },

  dto_(t, r, loc, jobs, last) {
    const st = this.stage_();
    const req = t.str(r, 'Request_No');
    const job = jobs[req] || {};
    let followup = Recruit.iso_(t.get(r, 'Followup'));
    if (!followup && last && last.outcome === 'Call Later') followup = last.callback || '';
    return {
      id: t.str(r, 'Candidate ID'),
      name: t.str(r, 'Candidate_Name'),
      email: t.str(r, 'Candidate_email'),
      phone: t.str(r, 'Candidate_Contact'),
      req,
      reqTitle: job.title || '',
      position: t.str(r, 'Designation') || job.title || '',
      department: t.str(r, 'Department') || job.department || '',
      source: normalizeSource_(t.str(r, 'Source')),
      resume: t.str(r, 'Resume_Link'),
      experience: t.str(r, 'Total_experience'),
      currentCtc: t.str(r, 'Current CTC'),
      expectedCtc: t.str(r, 'Expected_CTC'),
      notice: t.str(r, 'If Employed Notice_period Time'),
      location: t.str(r, 'Current_Location'),
      attempts: Math.max(Number(t.get(r, 'Calling_Attempt')) || 0, last ? last.count : 0),
      remark: t.str(r, 'Calling_Remark'),
      caller: t.str(r, 'Caller_Name'),
      screeningRemarks: t.str(r, 'Screening_Remarks'),
      screenedBy: t.str(r, 'Screened_By'),
      docsStatus: t.str(r, 'Docs_Status'),
      followup,
      planned: Recruit.iso_(t.get(r, st.plannedCol)),
      since: loc.since ? loc.since.toISOString() : '',
      last: last ? { outcome: last.outcome, at: last.at, by: last.by } : null
    };
  },

  bootstrap(p, ctx) {
    const scope = Access.scope(ctx);
    const jobs = Recruit.jobMap_();
    const calls = this.callIndex_(ctx.user.name);
    const items = [];
    const t = Db.tryTable('CANDIDATES');
    if (t && Pipeline.isEnabled('calling')) {
      t.rows.forEach(r => {
        if (!t.str(r, 'Candidate ID')) return;
        if (!Access.canSeeReq(scope, t.str(r, 'Request_No'))) return;
        const loc = Pipeline.locate(Pipeline.reader(t, r));
        if (loc.type !== 'active' || loc.key !== 'calling') return;
        items.push(this.dto_(t, r, loc, jobs, calls.last[t.str(r, 'Candidate ID')]));
      });
    }
    const qs = this.questions_();
    const u = Users.byEmail(ctx.user.email);
    return {
      items,
      questions: qs,
      outcomes: CALL_OUTCOMES,
      passScore: Settings.num('CALL_PASS_SCORE', 30),
      maxScore: this.maxScore_(qs),
      slaDays: Settings.num('SLA_CALLING', 2),
      me: ctx.user.name,
      today: {
        mine: calls.today.mine,
        team: calls.today.team,
        byOutcome: calls.today.byOutcome,
        target: Number(u && u.target) || Settings.num('DAILY_CALL_TARGET', 0)
      }
    };
  },

  /** Server-side score check; the browser total is never trusted */
  score_(p) {
    const qs = this.questions_();
    const max = this.maxScore_(qs);
    if (!qs.length) {
      const total = Number(p.total);
      if (p.total === '' || p.total == null || isNaN(total) || total < 0 || total > max) {
        throw new AppError(`Enter a total score between 0 and ${max}.`);
      }
      return { total, max, breakdown: '' };
    }
    const scores = p.scores || {};
    let total = 0;
    const parts = qs.map(q => {
      const raw = scores[q.id];
      const v = Number(raw);
      if (raw === '' || raw == null || isNaN(v)) throw new AppError('Score every question (missing: ' + q.text + ').');
      const s = Math.max(0, Math.min(q.weight, Math.round(v)));
      total += s;
      return q.id + ' ' + s + '/' + q.weight;
    });
    return { total, max, breakdown: parts.join(', ') };
  },

  /** "2026-10-12T15:30" (browser datetime-local) → Date in the script time zone */
  parseLocal_(s) {
    const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
    return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : null;
  },

  log(p, ctx) {
    const outcome = String(p.outcome || '');
    if (!CALL_OUTCOMES.includes(outcome)) throw new AppError('Choose a valid call outcome.');
    const id = Recruit.clean_(p.id, 50);
    const remarks = Recruit.clean_(p.remarks, 1000);
    const final = CALL_RESULT[outcome] || '';
    if (final === 'Rejected' && !remarks) throw new AppError('Add a remark explaining why the candidate is not moving forward.');

    const scope = Access.scope(ctx);
    Db.reset('CANDIDATES');
    const t = Db.table('CANDIDATES');
    const ri = Recruit.candRow_(t, id, scope);
    const row = t.rows[ri];
    const loc0 = Pipeline.locate(Pipeline.reader(t, row));
    if (loc0.type !== 'active' || loc0.key !== 'calling') {
      throw new AppError(`This candidate is no longer in Active Calling (current step: ${loc0.label}). Refresh the list.`);
    }

    const name = t.str(row, 'Candidate_Name');
    const now = new Date();
    const attempts = (Number(t.get(row, 'Calling_Attempt')) || 0) + 1;

    const sc = null;   // no call score: Shortlist clears the Call Round directly
    let callback = null;
    if (outcome === 'Call Later') {
      callback = this.parseLocal_(p.callback);
      if (!callback) throw new AppError('Pick the date and time for the callback.');
      if (callback.getTime() < now.getTime() - 5 * 60000) throw new AppError('The callback time must be in the future.');
    }

    const remarkText = outcome + (remarks ? ': ' + remarks : '');
    let location;

    if (final) {
      const extra = { Calling_Attempt: attempts, Followup: '' };
      if (sc) extra.Calling_Score = sc.total;
      const res = Transition.apply(id, 'calling', {
        status: final, remarks: remarkText, actor: ctx.user.name, extra,
        leadAction: 'Active Calling: ' + outcome
      });
      location = res.location;
    } else {
      location = withLock_(() => {
        Db.reset('CANDIDATES');
        const t2 = Db.table('CANDIDATES');
        const ri2 = Recruit.candRow_(t2, id, scope);
        t2.update(t2.rowNumber(ri2), {
          Calling_Attempt: attempts, Calling_Remark: remarkText, Caller_Name: ctx.user.name, Followup: callback || ''
        });
        const loc = Pipeline.locate(Pipeline.reader(t2, t2.rows[ri2]));
        Transition.syncLead_(id, loc, 'Active Calling: ' + outcome, now);
        return loc;
      });
      Cache_.bump('dash');
    }

    withLock_(() => {
      Db.reset('CALLS');
      const ch = Db.table('CALLS');
      ch.append({
        History_ID: this.nextHistoryId_(ch), Candidate_ID: id, Name: name, Outcome: outcome,
        Callback_Time: callback || '', Total_Score: sc ? sc.total : '',
        Remarks: remarks + (sc && sc.breakdown ? (remarks ? ' | ' : '') + 'Scores: ' + sc.breakdown : ''),
        Caller: ctx.user.name, Timestamp: now
      }, { presenceName: 'Candidate_ID', ignoreMissing: true });

      if (sc) {
        const lt = Db.tryTable('LEADS');
        if (lt && lt.has('Lead_ID') && lt.has('Score')) {
          const li = lt.findIndex('Lead_ID', id);
          if (li >= 0) lt.update(lt.rowNumber(li), { Score: sc.total });
        }
      }
    });

    Audit.log(ctx.user, 'calling.log', id, { outcome, score: sc ? sc.total : '', attempt: attempts });

    let message;
    if (outcome === 'Shortlist') message = `${name} cleared the Call Round. Next step: ${location.type === 'hired' ? 'Hired' : location.label}.`;
    else if (final === 'Rejected') message = `${name} marked as ${outcome.toLowerCase()} and rejected.`;
    else if (callback) message = `Callback for ${name} scheduled on ${fmtDate_(callback, 'dd-MMM HH:mm')}.`;
    else message = `Call logged for ${name} (${outcome}).`;
    return { message, location };
  },

  nextHistoryId_(t) {
    let max = 0;
    t.rows.forEach(r => {
      const m = t.str(r, 'History_ID').match(/(\d+)\s*$/);
      if (m) max = Math.max(max, Number(m[1]));
    });
    return 'CH-' + String(max + 1).padStart(5, '0');
  },

  history(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const t = Db.table('CANDIDATES');
    Recruit.candRow_(t, id, Access.scope(ctx));
    const ch = Db.tryTable('CALLS');
    if (!ch) return { calls: [] };
    const calls = ch.rows.filter(r => ch.str(r, 'Candidate_ID') === id).map(r => {
      const raw = ch.str(r, 'Outcome');
      return {
        outcome: normalizeOutcome_(raw) || raw,
        at: Recruit.iso_(ch.get(r, 'Timestamp')),
        by: ch.str(r, 'Caller'),
        score: ch.str(r, 'Total_Score'),
        remarks: ch.str(r, 'Remarks'),
        callback: Recruit.iso_(ch.get(r, 'Callback_Time'))
      };
    }).sort((a, b) => (b.at || '').localeCompare(a.at || ''));
    return { calls };
  }
};


// ============================================================================
// C2. STEP 5 — IQ TESTING
// ============================================================================
/**
 * Flow: send the test link by email → the candidate takes the test → HR enters the score.
 *   score >= IQ_PASS_SCORE → IQ_Test_Status 'Passed' (stage cleared, next step planned, bypass plan applied)
 *   score <  IQ_PASS_SCORE → 'Rejected'
 * HR can also reject without a score (for example, the candidate never took the test).
 * While waiting for the result IQ_Test_Status = 'Sent'. If that column has a dropdown,
 * it must allow: Sent, Passed, Rejected, Bypass.
 */
const IQTest = {
  SENT: 'Sent',

  isToday_(v, today) {
    const d = toDate_(v);
    if (!d) return false;
    const s = parseYmd_(today).getTime();
    return d.getTime() >= s && d.getTime() < s + 86400000;
  },

  dto_(t, r, loc, jobs) {
    const req = t.str(r, 'Request_No');
    const job = jobs[req] || {};
    return {
      id: t.str(r, 'Candidate ID'),
      name: t.str(r, 'Candidate_Name'),
      email: t.str(r, 'Candidate_email'),
      phone: t.str(r, 'Candidate_Contact'),
      req,
      reqTitle: job.title || '',
      position: t.str(r, 'Designation') || job.title || '',
      department: t.str(r, 'Department') || job.department || '',
      resume: t.str(r, 'Resume_Link'),
      sent: /^(yes|true|sent)$/i.test(t.str(r, 'IQ_Test_Sent')),
      sentAt: Recruit.iso_(t.get(r, 'IQ_Test_Sent_Actual_time')),
      link: t.str(r, 'IQ_Test_Link'),
      status: t.str(r, 'IQ_Test_Status'),
      score: t.str(r, 'IQ_Score'),
      remarks: t.str(r, 'IQ_Remarks'),
      screeningScore: t.str(r, 'Screening_Score'),
      callingScore: t.str(r, 'Calling_Score'),
      planned: Recruit.iso_(t.get(r, 'Planned6')),
      since: loc.since ? loc.since.toISOString() : ''
    };
  },

  bootstrap(p, ctx) {
    const scope = Access.scope(ctx);
    const jobs = Recruit.jobMap_();
    const today = fmtDate_(new Date(), 'yyyy-MM-dd');
    const stats = { planned: 0, sent: 0, evaluated: 0, passed: 0 };
    const items = [];
    const t = Db.tryTable('CANDIDATES');
    if (t && Pipeline.isEnabled('iqtest')) {
      t.rows.forEach(r => {
        if (!t.str(r, 'Candidate ID')) return;
        if (!Access.canSeeReq(scope, t.str(r, 'Request_No'))) return;
        const status = t.str(r, 'IQ_Test_Status');
        if (status !== BYPASS && status !== 'Skipped') {
          if (this.isToday_(t.get(r, 'Planned6'), today)) stats.planned++;
          if (this.isToday_(t.get(r, 'IQ_Test_Sent_Actual_time'), today)) stats.sent++;
          if ((status === 'Passed' || status === 'Rejected') && this.isToday_(t.get(r, 'Actual6'), today)) {
            stats.evaluated++;
            if (status === 'Passed') stats.passed++;
          }
        }
        const loc = Pipeline.locate(Pipeline.reader(t, r));
        if (loc.type === 'active' && loc.key === 'iqtest') items.push(this.dto_(t, r, loc, jobs));
      });
    }
    return {
      items,
      today: stats,
      passScore: Settings.num('IQ_PASS_SCORE', 10),
      maxScore: Settings.num('IQ_MAX_SCORE', 20),
      defaultLink: Settings.str('IQ_DEFAULT_LINK'),
      slaDays: Settings.num('SLA_IQ', 2)
    };
  },

  /** Fresh, access-checked row of a candidate who is at IQ Testing */
  row_(id, scope) {
    Db.reset('CANDIDATES');
    const t = Db.table('CANDIDATES');
    const ri = Recruit.candRow_(t, id, scope);
    const loc = Pipeline.locate(Pipeline.reader(t, t.rows[ri]));
    if (loc.type !== 'active' || loc.key !== 'iqtest') {
      throw new AppError(`This candidate is no longer in IQ Testing (current step: ${loc.label}). Refresh the list.`);
    }
    return { t, ri, row: t.rows[ri] };
  },

  send(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const link = Recruit.clean_(p.link, 1000);
    const note = Recruit.clean_(p.note, 1000);
    if (!/^https?:\/\/\S+$/i.test(link)) throw new AppError('Enter a valid test link starting with http:// or https://');
    const scope = Access.scope(ctx);
    const e = this.row_(id, scope);
    const name = e.t.str(e.row, 'Candidate_Name');
    const email = e.t.str(e.row, 'Candidate_email');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError('This candidate has no valid email address.');
    const resend = /^(yes|true|sent)$/i.test(e.t.str(e.row, 'IQ_Test_Sent'));
    const position = e.t.str(e.row, 'Designation');
    const company = Mailer.brand();
    const days = Settings.num('SLA_IQ', 2);

    const html = Mailer.layout('Online aptitude test',
      '<p>Dear ' + esc_(name) + ',</p>' +
      '<p>Thank you for your time so far' + (position ? ' for the position of <b>' + esc_(position) + '</b>' : '') + '. ' +
      'The next step is a short online aptitude test. Please complete it within ' + days + ' day' + (days === 1 ? '' : 's') + '.</p>' +
      (note ? '<p style="background:#f8fafc;border-left:3px solid #4f46e5;padding:10px 14px;margin:16px 0">' + esc_(note) + '</p>' : '') +
      Mailer.button(link, 'Start the test') +
      '<p style="font-size:12px;color:#64748b">If the button does not work, copy this link into your browser:<br>' + esc_(link) + '</p>' +
      '<p>All the best,<br>' + esc_(ctx.user.name) + '<br>HR Team, ' + esc_(company) + '</p>');

    // Marked as sent only after the email actually went out
    Mailer.send({ to: email, subject: company + ' – Online aptitude test' + (position ? ' (' + position + ')' : ''), html });
    withLock_(() => {
      const e2 = this.row_(id, scope);
      e2.t.update(e2.t.rowNumber(e2.ri), {
        IQ_Test_Sent: 'Yes', IQ_Test_Sent_Actual_time: new Date(), IQ_Test_Link: link, IQ_Test_Status: this.SENT,
        IQ_Remarks: 'Test link ' + (resend ? 're-sent' : 'sent') + ' by ' + ctx.user.name + (note ? ': ' + note : '')
      }, { ignoreMissing: true });
      const loc = Pipeline.locate(Pipeline.reader(e2.t, e2.t.rows[e2.ri]));
      Transition.syncLead_(id, loc, 'IQ Testing: link ' + (resend ? 're-sent' : 'sent'), new Date());
    });
    Audit.log(ctx.user, 'iqtest.send', id, { email, link, resend });
    Cache_.bump('dash');
    return { message: `IQ test link ${resend ? 're-sent' : 'sent'} to ${email}.` };
  },

  evaluate(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const remarks = Recruit.clean_(p.remarks, 1000);
    const max = Settings.num('IQ_MAX_SCORE', 20);
    const pass = Settings.num('IQ_PASS_SCORE', 10);
    const score = Number(p.score);
    if (p.score === '' || p.score == null || isNaN(score) || score < 0 || score > max) {
      throw new AppError(`Enter a score between 0 and ${max}.`);
    }
    const passed = score >= pass;
    const e = this.row_(id, Access.scope(ctx));
    const name = e.t.str(e.row, 'Candidate_Name');
    const res = Transition.apply(id, 'iqtest', {
      status: passed ? 'Passed' : 'Rejected',
      remarks: `Score ${score}/${max} (pass mark ${pass}), by ${ctx.user.name}` + (remarks ? ': ' + remarks : ''),
      extra: { IQ_Score: score },
      leadAction: `IQ Testing: ${passed ? 'Passed' : 'Failed'} (${score}/${max})`
    });
    Audit.log(ctx.user, 'iqtest.evaluate', id, { score, passed });
    const by = res.skipped.length ? ` Bypassed: ${res.skipped.join(', ')}.` : '';
    return {
      message: passed
        ? `${name} passed with ${score}/${max}.${by} Next step: ${res.location.label}.`
        : `${name} scored ${score}/${max}, below the pass mark of ${pass}, and was rejected.`,
      location: res.location
    };
  },

  /** Rejection without a score, e.g. the candidate did not take the test */
  reject(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const remarks = Recruit.clean_(p.remarks, 1000);
    if (!remarks) throw new AppError('Add a remark explaining why the candidate is rejected.');
    const e = this.row_(id, Access.scope(ctx));
    const name = e.t.str(e.row, 'Candidate_Name');
    Transition.apply(id, 'iqtest', {
      status: 'Rejected', remarks: `Rejected by ${ctx.user.name}: ${remarks}`, leadAction: 'IQ Testing: Rejected'
    });
    Audit.log(ctx.user, 'iqtest.reject', id, remarks);
    return { message: `${name} rejected at IQ Testing.` };
  }
};


// ============================================================================
// C3. STEP 6 — ASSESSMENT
// ============================================================================
/**
 * Flow: send the task (file and/or link, with a due date) by email → the candidate submits → HR reviews.
 *   Review = score (0–ASSESSMENT_MAX_SCORE) + decision. 'Passed' clears the step, 'Rejected' ends the process.
 *   Bypass = HR decides this candidate does not need the task (a reason is required).
 *   Sending again works as a reminder: without a new file or link the task already sent is used.
 * While waiting, Assignment_Status = 'Sent'. A dropdown on that column must allow: Sent, Passed, Rejected, Bypass.
 */
const Assessment = {
  SENT: 'Sent',
  MAX_FILE_MB: 10,

  types_() {
    const l = Settings.list('ASSESSMENT_TYPES');
    return l.length ? l : ['Technical Task', 'Case Study', 'Creative Task', 'Practical Test', 'Presentation'];
  },

  isToday_(v, today) {
    const d = toDate_(v);
    if (!d) return false;
    const s = parseYmd_(today).getTime();
    return d.getTime() >= s && d.getTime() < s + 86400000;
  },

  dto_(t, r, loc, jobs) {
    const req = t.str(r, 'Request_No');
    const job = jobs[req] || {};
    return {
      id: t.str(r, 'Candidate ID'),
      name: t.str(r, 'Candidate_Name'),
      email: t.str(r, 'Candidate_email'),
      phone: t.str(r, 'Candidate_Contact'),
      req,
      reqTitle: job.title || '',
      position: t.str(r, 'Designation') || job.title || '',
      department: t.str(r, 'Department') || job.department || '',
      resume: t.str(r, 'Resume_Link'),
      sent: /^(yes|true|sent)$/i.test(t.str(r, 'Assignment_Sent')),
      sentAt: Recruit.iso_(t.get(r, 'Assignment_Sent_Actual_Time')),
      due: Recruit.iso_(t.get(r, 'Assignment_Due')),
      link: t.str(r, 'Assignment_Link'),
      type: t.str(r, 'Assignment_Type'),
      status: t.str(r, 'Assignment_Status'),
      score: t.str(r, 'Assignment_Score'),
      remarks: t.str(r, 'Assignment_Remark'),
      screeningScore: t.str(r, 'Screening_Score'),
      callingScore: t.str(r, 'Calling_Score'),
      iqScore: t.str(r, 'IQ_Score'),
      planned: Recruit.iso_(t.get(r, 'Planned7')),
      since: loc.since ? loc.since.toISOString() : ''
    };
  },

  bootstrap(p, ctx) {
    const scope = Access.scope(ctx);
    const jobs = Recruit.jobMap_();
    const today = fmtDate_(new Date(), 'yyyy-MM-dd');
    const stats = { planned: 0, sent: 0, reviewed: 0, passed: 0 };
    const items = [];
    const t = Db.tryTable('CANDIDATES');
    if (t && Pipeline.isEnabled('assessment')) {
      t.rows.forEach(r => {
        if (!t.str(r, 'Candidate ID')) return;
        if (!Access.canSeeReq(scope, t.str(r, 'Request_No'))) return;
        const status = t.str(r, 'Assignment_Status');
        if (status !== BYPASS && status !== 'Skipped') {
          if (this.isToday_(t.get(r, 'Planned7'), today)) stats.planned++;
          if (this.isToday_(t.get(r, 'Assignment_Sent_Actual_Time'), today)) stats.sent++;
          if ((status === 'Passed' || status === 'Rejected') && this.isToday_(t.get(r, 'Actual7'), today)) {
            stats.reviewed++;
            if (status === 'Passed') stats.passed++;
          }
        }
        const loc = Pipeline.locate(Pipeline.reader(t, r));
        if (loc.type === 'active' && loc.key === 'assessment') items.push(this.dto_(t, r, loc, jobs));
      });
    }
    return {
      items,
      today: stats,
      types: this.types_(),
      passScore: Settings.num('ASSESSMENT_PASS_SCORE', 6),
      maxScore: Settings.num('ASSESSMENT_MAX_SCORE', 10),
      dueDays: Settings.num('ASSESSMENT_DUE_DAYS', 2),
      slaDays: Settings.num('SLA_ASSESSMENT', 3),
      maxFileMb: this.MAX_FILE_MB
    };
  },

  /** Fresh, access-checked row of a candidate who is at Assessment */
  row_(id, scope) {
    Db.reset('CANDIDATES');
    const t = Db.table('CANDIDATES');
    const ri = Recruit.candRow_(t, id, scope);
    const loc = Pipeline.locate(Pipeline.reader(t, t.rows[ri]));
    if (loc.type !== 'active' || loc.key !== 'assessment') {
      throw new AppError(`This candidate is no longer in Assessment (current step: ${loc.label}). Refresh the list.`);
    }
    return { t, ri, row: t.rows[ri] };
  },

  /** Saves the task file in FOLDER_ASSIGNMENTS → { url, blob } */
  upload_(id, type, f) {
    if (!f || !f.data) return null;
    const b64 = String(f.data);
    if (Math.floor(b64.length * 3 / 4) > this.MAX_FILE_MB * 1024 * 1024) throw new AppError(`The task file is larger than ${this.MAX_FILE_MB} MB.`);
    let folder;
    try { folder = DriveApp.getFolderById(Settings.str('FOLDER_ASSIGNMENTS') || Settings.str('FOLDER_ROOT')); }
    catch (e) { throw new AppError('The assignments folder (FOLDER_ASSIGNMENTS in Settings) could not be opened.', 500); }
    const ext = (String(f.name || '').match(/\.[A-Za-z0-9]{1,6}$/) || [''])[0];
    const fileName = id + '_' + type.replace(/[^\w]+/g, '_') + '_' + fmtDate_(new Date(), 'yyyyMMdd_HHmm') + ext;
    const blob = Utilities.newBlob(Utilities.base64Decode(b64), f.mimeType || 'application/octet-stream', fileName);
    const file = folder.createFile(blob);
    // The candidate must be able to open the task, so link sharing is intended here
    try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); }
    catch (e) { console.warn('Assignment sharing blocked by domain policy: ' + e); }
    return { url: file.getUrl(), blob };
  },

  send(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const type = Recruit.clean_(p.type, 60) || 'Task';
    const note = Recruit.clean_(p.note, 1500);
    let link = Recruit.clean_(p.link, 1000);
    if (link && !/^https?:\/\/\S+$/i.test(link)) throw new AppError('The task link must start with http:// or https://');
    const due = parseYmd_(p.due);
    if (!due) throw new AppError('Pick the submission due date.');
    if (due.getTime() < parseYmd_(fmtDate_(new Date(), 'yyyy-MM-dd')).getTime()) throw new AppError('The due date cannot be in the past.');

    const scope = Access.scope(ctx);
    const e = this.row_(id, scope);
    const name = e.t.str(e.row, 'Candidate_Name');
    const email = e.t.str(e.row, 'Candidate_email');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError('This candidate has no valid email address.');
    const resend = /^(yes|true|sent)$/i.test(e.t.str(e.row, 'Assignment_Sent'));
    if (!link && !(p.file && p.file.data)) link = e.t.str(e.row, 'Assignment_Link');   // reminder: reuse the task already sent
    const up = this.upload_(id, type, p.file);
    if (up) link = up.url;
    if (!link) throw new AppError('Attach the task file or paste a task link.');

    const position = e.t.str(e.row, 'Designation');
    const company = Mailer.brand();
    const dueText = fmtDate_(due, 'dd MMM yyyy');
    const html = Mailer.layout(resend ? 'Reminder: your assessment task' : 'Your assessment task',
      '<p>Dear ' + esc_(name) + ',</p>' +
      '<p>' + (resend ? 'This is a reminder about your assessment task' : 'As the next step') +
      (position ? ' for the position of <b>' + esc_(position) + '</b>' : '') +
      ', please complete the <b>' + esc_(type) + '</b> below and send us your work by <b>' + esc_(dueText) + '</b>.</p>' +
      (note ? '<p style="background:#f8fafc;border-left:3px solid #4f46e5;padding:10px 14px;margin:16px 0;white-space:pre-wrap">' + esc_(note) + '</p>' : '') +
      Mailer.button(link, 'Open the task') +
      (up ? '<p style="font-size:13px;color:#64748b">The task file is also attached to this email.</p>' : '') +
      '<p>To submit, simply reply to this email with your file or a link to your work.</p>' +
      '<p>All the best,<br>' + esc_(ctx.user.name) + '<br>HR Team, ' + esc_(company) + '</p>');

    // Marked as sent only after the email actually went out
    Mailer.send({
      to: email,
      subject: (resend ? 'Reminder: ' : '') + company + ' – ' + type + (position ? ' (' + position + ')' : ''),
      html,
      attachments: up ? [up.blob] : null
    });
    withLock_(() => {
      const e2 = this.row_(id, scope);
      e2.t.update(e2.t.rowNumber(e2.ri), {
        Assignment_Sent: 'Yes', Assignment_Sent_Actual_Time: new Date(), Assignment_Link: link, Assignment_Type: type,
        Assignment_Due: due, Assignment_Status: this.SENT,
        Assignment_Remark: type + ' ' + (resend ? 're-sent' : 'sent') + ' by ' + ctx.user.name + ', due ' + dueText + (note ? ': ' + note : '')
      }, { ignoreMissing: true });
      const loc = Pipeline.locate(Pipeline.reader(e2.t, e2.t.rows[e2.ri]));
      Transition.syncLead_(id, loc, 'Assessment: task ' + (resend ? 're-sent' : 'sent'), new Date());
    });
    Audit.log(ctx.user, 'assessment.send', id, { email, type, due: dueText, resend });
    Cache_.bump('dash');
    return { message: `${type} ${resend ? 're-sent' : 'sent'} to ${email}, due ${dueText}.` };
  },

  review(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const decision = p.decision === 'Passed' ? 'Passed' : p.decision === 'Rejected' ? 'Rejected' : '';
    if (!decision) throw new AppError('Choose Pass or Reject.');
    const max = Settings.num('ASSESSMENT_MAX_SCORE', 10);
    const score = Number(p.score);
    if (p.score === '' || p.score == null || isNaN(score) || score < 0 || score > max) {
      throw new AppError(`Enter a score between 0 and ${max}.`);
    }
    const remarks = Recruit.clean_(p.remarks, 1000);
    if (decision === 'Rejected' && !remarks) throw new AppError('Add a remark explaining the rejection.');
    const submission = Recruit.clean_(p.submission, 1000);
    if (submission && !/^https?:\/\/\S+$/i.test(submission)) throw new AppError('The submission link must start with http:// or https://');

    const e = this.row_(id, Access.scope(ctx));
    const name = e.t.str(e.row, 'Candidate_Name');
    const text = `${decision} with ${score}/${max}, by ${ctx.user.name}` + (remarks ? ': ' + remarks : '') +
      (submission ? ' | Submission: ' + submission : '');
    const res = Transition.apply(id, 'assessment', {
      status: decision, remarks: text, extra: { Assignment_Score: score },
      leadAction: `Assessment: ${decision} (${score}/${max})`
    });
    Audit.log(ctx.user, 'assessment.review', id, { decision, score });
    const by = res.skipped.length ? ` Bypassed: ${res.skipped.join(', ')}.` : '';
    return {
      message: decision === 'Passed'
        ? `${name} passed the assessment with ${score}/${max}.${by} Next step: ${res.location.label}.`
        : `${name} was rejected at Assessment (${score}/${max}).`,
      location: res.location
    };
  },

  /** HR decides this candidate does not need the task */
  bypass(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const reason = Recruit.clean_(p.reason, 1000);
    if (!reason) throw new AppError('Give a reason for bypassing the assessment.');
    const e = this.row_(id, Access.scope(ctx));
    const name = e.t.str(e.row, 'Candidate_Name');
    const res = Transition.apply(id, 'assessment', {
      status: BYPASS, remarks: `Bypassed by ${ctx.user.name}: ${reason}`, leadAction: 'Assessment: Bypassed'
    });
    Audit.log(ctx.user, 'assessment.bypass', id, reason);
    return { message: `${name} bypassed Assessment. Next step: ${res.location.label}.`, location: res.location };
  }
};


// ============================================================================
// C4. STEP 7 & 8 — INTERVIEWS (one engine for Mid and Final Interview)
// ============================================================================
/**
 * Flow: schedule (online or offline) → interview happens → decision.
 *   Schedule  creates a Google Calendar event with the candidate and panel as guests and emails the
 *             candidate. Online without a link: a Google Meet link is created automatically when the
 *             "Google Calendar API" advanced service is enabled (Services → + → Google Calendar API).
 *             Rescheduling replaces the old calendar event; cancelling removes it.
 *   Decision  Selected → step cleared (next step planned, bypass plan applied)
 *             Rejected → candidate leaves the process
 *             On Hold  → stays in this step
 *             No Show  → stays in this step, ready to be rescheduled
 *   Optional emails to the candidate on Selected / Rejected.
 * Dropdowns, if any: schedule status = Scheduled, Rescheduled, Done, No Show, Cancelled;
 *                    decision = Selected, Rejected, On Hold, Bypass.
 */
const INTERVIEW_ROUNDS = {
  technical: {
    stage: 'technical', label: 'Technical Round', planned: 'Planned7', actual: 'Actual7', sla: 'SLA_TECH',
    scoreCol: 'HR_Interview_Score',
    cols: { sched: 'HR_Schedule_Status', date: 'HR_Interview_Date', panel: 'HR_Interview_Panel', panelEmails: 'HR_Panel_Emails',
            address: 'HR_Interview_Addresh', link: 'HR_Interview_Link', schedRemarks: 'HR_Schedule_Remarks',
            decision: 'HR_Decision_Status', remarks: 'HR_Interview_Remarks', event: 'HR_Event_ID' }
  },
  management: {
    stage: 'management', label: 'Management Round', planned: 'Planned8', actual: 'Actual8', sla: 'SLA_MGMT',
    scoreCol: 'CEO_Interview_Score', prevRemarksCol: 'HR_Interview_Remarks',
    cols: { sched: 'CEO_Schedule_Status', date: 'CEO_Interview_Date', panel: 'CEO_Interview_Panel', panelEmails: 'CEO_Panel_Emails',
            address: 'CEO_Interview_Addresh', link: 'CEO_Interview_Link', schedRemarks: 'CEO_Schedule_Remarks',
            decision: 'CEO_Decision_Status', remarks: 'CEO_Interview_Remarks', event: 'CEO_Event_ID' }
  },
  final_round: {
    stage: 'final_round', label: 'Final Round', planned: 'Planned9', actual: 'Actual9', sla: 'SLA_FINALRD',
    ctcCol: 'Final_Offered_CTC', prevRemarksCol: 'CEO_Interview_Remarks',
    cols: { sched: 'Final_Schedule_Status', date: 'Final_Interview_Date', panel: 'Panel_Name', panelEmails: 'Final_Panel_Emails',
            address: 'Final_Interview_Addresh', link: 'Final_Interview_Link', schedRemarks: 'Final_Schedule_Remarks',
            decision: 'Final_Interview_Status', remarks: 'Final_Interview_Remarks', event: 'Final_Event_ID' }
  }
};

const Interview = {
  OUTCOMES: ['Selected', 'Rejected', 'On Hold', 'No Show'],

  round_(key) {
    const R = INTERVIEW_ROUNDS[String(key || '')];
    if (!R) throw new AppError('Unknown interview round.');
    return R;
  },

  /** Automatic Meet links need the "Google Calendar API" advanced service */
  canMeet_() {
    try { return typeof Calendar !== 'undefined' && !!Calendar.Events; } catch (e) { return false; }
  },

  isToday_(v, today) {
    const d = toDate_(v);
    if (!d) return false;
    const s = parseYmd_(today).getTime();
    return d.getTime() >= s && d.getTime() < s + 86400000;
  },

  dto_(t, r, loc, jobs, R) {
    const c = R.cols;
    const req = t.str(r, 'Request_No');
    const job = jobs[req] || {};
    const link = t.str(r, c.link), address = t.str(r, c.address);
    return {
      id: t.str(r, 'Candidate ID'),
      name: t.str(r, 'Candidate_Name'),
      email: t.str(r, 'Candidate_email'),
      phone: t.str(r, 'Candidate_Contact'),
      req,
      reqTitle: job.title || '',
      position: t.str(r, 'Designation') || job.title || '',
      department: t.str(r, 'Department') || job.department || '',
      source: normalizeSource_(t.str(r, 'Source')),
      experience: t.str(r, 'Total_experience'),
      resume: t.str(r, 'Resume_Link'),
      sched: t.str(r, c.sched),
      date: Recruit.iso_(t.get(r, c.date)),
      panel: t.str(r, c.panel),
      panelEmails: t.str(r, c.panelEmails),
      address,
      link,
      mode: link ? 'Online' : address ? 'Offline' : '',
      schedRemarks: t.str(r, c.schedRemarks),
      decision: t.str(r, c.decision),
      remarks: t.str(r, c.remarks),
      currentCtc: t.str(r, 'Current CTC'),
      expectedCtc: t.str(r, 'Expected_CTC'),
      agreedCtc: R.ctcCol ? t.str(r, R.ctcCol) : '',
      prevRemarks: R.prevRemarksCol ? t.str(r, R.prevRemarksCol) : '',
      scores: {
        screening: t.str(r, 'Screening_Score'), calling: t.str(r, 'Calling_Score'),
        iq: t.str(r, 'IQ_Score'), assessment: t.str(r, 'Assignment_Score')
      },
      planned: Recruit.iso_(t.get(r, R.planned)),
      since: loc.since ? loc.since.toISOString() : ''
    };
  },

  bootstrap(p, ctx) {
    const R = this.round_(p.round), c = R.cols;
    const scope = Access.scope(ctx);
    const jobs = Recruit.jobMap_();
    const today = fmtDate_(new Date(), 'yyyy-MM-dd');
    const from = Date.now() - 60 * 86400000, to = Date.now() + 120 * 86400000;
    const stats = { planned: 0, conducted: 0, selected: 0 };
    const items = [], events = [];
    const t = Db.tryTable('CANDIDATES');
    if (t && Pipeline.isEnabled(R.stage)) {
      t.rows.forEach(r => {
        const id = t.str(r, 'Candidate ID');
        if (!id) return;
        if (!Access.canSeeReq(scope, t.str(r, 'Request_No'))) return;
        const decision = t.str(r, c.decision);
        if (decision === BYPASS || decision === 'Skipped') return;
        const loc = Pipeline.locate(Pipeline.reader(t, r));
        const active = loc.type === 'active' && loc.key === R.stage;
        const when = toDate_(t.get(r, c.date));
        const sched = t.str(r, c.sched);
        if (when && sched !== 'Cancelled') {
          if (this.isToday_(when, today)) stats.planned++;
          const ms = when.getTime();
          if (ms >= from && ms <= to) {
            events.push({ id, active, name: t.str(r, 'Candidate_Name'), date: when.toISOString(),
                          panel: t.str(r, c.panel), sched, decision });
          }
        }
        if ((decision === 'Selected' || decision === 'Rejected') && this.isToday_(t.get(r, R.actual), today)) {
          stats.conducted++;
          if (decision === 'Selected') stats.selected++;
        }
        if (active) items.push(this.dto_(t, r, loc, jobs, R));
      });
    }
    return {
      round: p.round,
      label: R.label,
      items,
      events,
      today: stats,
      panelUsers: Users.all().filter(u => u.status === 'Active' && u.name).map(u => ({ name: u.name, email: u.email }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      autoMeet: this.canMeet_(),
      askCtc: !!R.ctcCol,
      defaultAddress: Settings.str('COMPANY_ADDRESS'),
      minutes: Settings.num('INTERVIEW_MINUTES', 45),
      slaDays: Settings.num(R.sla, 3)
    };
  },

  /** Fresh, access-checked row of a candidate who is in this round */
  row_(id, R, scope) {
    Db.reset('CANDIDATES');
    const t = Db.table('CANDIDATES');
    const ri = Recruit.candRow_(t, id, scope);
    const loc = Pipeline.locate(Pipeline.reader(t, t.rows[ri]));
    if (loc.type !== 'active' || loc.key !== R.stage) {
      throw new AppError(`This candidate is no longer in ${R.label} (current step: ${loc.label}). Refresh the list.`);
    }
    return { t, ri, row: t.rows[ri] };
  },

  /** Creates the calendar event (with a Meet link when asked) → { id, meetLink } */
  createEvent_(R, o) {
    const end = new Date(o.when.getTime() + o.minutes * 60000);
    const title = `${R.label}: ${o.name}${o.position ? ' – ' + o.position : ''}`;
    const desc = [
      `${R.label} with ${o.name}` + (o.position ? ` for ${o.position}` : ''),
      `Mode: ${o.mode}`,
      o.mode === 'Online' && o.link ? `Join: ${o.link}` : '',
      o.mode === 'Offline' ? `Address: ${o.address}` : '',
      `Panel: ${o.panel}`,
      o.note ? `\n${o.note}` : ''
    ].filter(Boolean).join('\n');
    const guests = [o.email].concat(o.panelEmails);

    if (this.canMeet_()) {
      const body = {
        summary: title, description: desc,
        location: o.mode === 'Offline' ? o.address : (o.link || ''),
        start: { dateTime: o.when.toISOString() }, end: { dateTime: end.toISOString() },
        attendees: guests.map(e => ({ email: e })),
        reminders: { useDefault: true }
      };
      if (o.mode === 'Online' && !o.link) {
        body.conferenceData = { createRequest: { requestId: Utilities.getUuid(), conferenceSolutionKey: { type: 'hangoutsMeet' } } };
      }
      const ev = Calendar.Events.insert(body, 'primary', { conferenceDataVersion: 1, sendUpdates: 'all' });
      const video = ((ev.conferenceData && ev.conferenceData.entryPoints) || []).find(x => x.entryPointType === 'video');
      return { id: ev.id, meetLink: ev.hangoutLink || (video && video.uri) || '' };
    }
    const ev = CalendarApp.getDefaultCalendar().createEvent(title, o.when, end, {
      description: desc, location: o.mode === 'Offline' ? o.address : (o.link || ''),
      guests: guests.join(','), sendInvites: true
    });
    return { id: ev.getId(), meetLink: '' };
  },

  removeEvent_(id) {
    if (!id) return;
    try {
      if (this.canMeet_() && id.indexOf('@') < 0) Calendar.Events.remove('primary', id, { sendUpdates: 'all' });
      else { const ev = CalendarApp.getDefaultCalendar().getEventById(id); if (ev) ev.deleteEvent(); }
    } catch (e) {
      console.warn('Old calendar event could not be removed: ' + e);
    }
  },

  schedule(p, ctx) {
    const R = this.round_(p.round), c = R.cols;
    const id = Recruit.clean_(p.id, 50);
    const mode = p.mode === 'Offline' ? 'Offline' : 'Online';
    const when = Calling.parseLocal_(p.date);
    if (!when) throw new AppError('Pick the interview date and time.');
    if (when.getTime() < Date.now() - 5 * 60000) throw new AppError('The interview time must be in the future.');
    const minutes = Math.max(15, Math.min(240, Number(p.minutes) || Settings.num('INTERVIEW_MINUTES', 45)));
    const panel = Recruit.clean_(p.panel, 300);
    if (!panel) throw new AppError('Choose or enter the interviewer / panel.');
    const panelEmails = Array.from(new Set(String(p.panelEmails || '').split(/[,;\s]+/).map(s => s.trim().toLowerCase()).filter(Boolean)));
    const badEmail = panelEmails.find(x => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x));
    if (badEmail) throw new AppError(`"${badEmail}" is not a valid email address.`);
    if (panelEmails.length > 15) throw new AppError('Add at most 15 panel emails.');
    let link = Recruit.clean_(p.link, 1000);
    const address = Recruit.clean_(p.address, 500);
    const note = Recruit.clean_(p.note, 1500);
    const reason = Recruit.clean_(p.reason, 300);
    if (mode === 'Online' && link && !/^https?:\/\/\S+$/i.test(link)) throw new AppError('The meeting link must start with http:// or https://');
    if (mode === 'Offline' && !address) throw new AppError('Enter the interview address.');
    if (mode === 'Online' && !link && !this.canMeet_()) {
      throw new AppError('Paste a meeting link. Automatic Google Meet links need the "Google Calendar API" service to be enabled in the Apps Script editor.');
    }

    const scope = Access.scope(ctx);
    const e = this.row_(id, R, scope);
    const name = e.t.str(e.row, 'Candidate_Name');
    const email = e.t.str(e.row, 'Candidate_email');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError('This candidate has no valid email address.');
    const position = e.t.str(e.row, 'Designation');
    const oldEvent = e.t.str(e.row, c.event);
    const rescheduled = !!toDate_(e.t.get(e.row, c.date)) && !/^cancelled$/i.test(e.t.str(e.row, c.sched));
    // Same plain format as the letter, probation and exit emails, from DuraGrace
    const co = LETTER_COMPANIES[Letters.CONFIRM_COMPANY];
    const company = co.legal;

    // 1. Calendar: create the new event (Meet link if needed), then drop the old one
    let ev = { id: '', meetLink: '' }, calendarNote = '';
    try {
      ev = this.createEvent_(R, { name, email, position, panel, panelEmails, when, minutes, mode, link, address, note });
    } catch (err) {
      if (mode === 'Online' && !link) throw new AppError('The Google Meet link could not be created: ' + (err && err.message ? err.message : err));
      calendarNote = ' The calendar invite could not be created, so only the email was sent.';
      console.warn('Calendar event failed: ' + err);
    }
    if (mode === 'Online' && !link) link = ev.meetLink;
    if (mode === 'Online' && !link) {
      this.removeEvent_(ev.id);
      throw new AppError('No meeting link was created. Paste a link and try again.');
    }
    if (oldEvent && oldEvent !== ev.id) this.removeEvent_(oldEvent);

    // 2. Email to the candidate
    const whenText = fmtDate_(when, "EEEE, dd MMM yyyy 'at' hh:mm a");
    const where = mode === 'Online' ? link : address;
    const list = '<ul style="margin-top:0">' + [
      ['Round', R.label], position ? ['Position', position] : null, ['Date and time', whenText], ['Duration', minutes + ' minutes'],
      ['Mode', mode], [mode === 'Online' ? 'Meeting link' : 'Address', where], ['Interviewer / panel', panel]
    ].filter(Boolean).map(([k, v]) => '<li>' + esc_(k) + ': ' + esc_(v || '-') + '</li>').join('') + '</ul>';
    const html = Letters.plainEmail_(co, name,
      '<p>' + (rescheduled ? 'Your ' + esc_(R.label) + ' has been rescheduled' : 'We are pleased to invite you to the ' + esc_(R.label)) +
      (position ? ' for the position of <b>' + esc_(position) + '</b>' : '') + '.</p>' +
      '<p style="margin-bottom:4px"><b>Your Interview Details:</b></p>' + list +
      (mode === 'Online'
        ? '<p><a href="' + esc_(link) + '" style="display:inline-block;background:#1e3a8a;color:#ffffff;padding:10px 20px;' +
          'border-radius:6px;text-decoration:none;font-weight:bold">Join the interview</a></p>'
        : '') +
      (note ? '<p style="white-space:pre-wrap">' + esc_(note) + '</p>' : '') +
      '<p>' + (mode === 'Online' ? 'Please join a few minutes early from a quiet place with a stable internet connection.'
                                 : 'Please arrive 10 minutes early and carry a copy of your resume and a photo ID.') + '</p>' +
      '<p>If this time does not work for you, please reply to this email.</p>');
    Mailer.send({ to: email, fromName: co.family + ' HR', subject: (rescheduled ? 'Rescheduled: ' : '') + R.label + ' – ' + company + (position ? ' (' + position + ')' : ''), html });

    // 3. Sheet
    withLock_(() => {
      const e2 = this.row_(id, R, scope);
      const patch = {};
      patch[c.sched] = rescheduled ? 'Rescheduled' : 'Scheduled';
      patch[c.date] = when;
      patch[c.panel] = panel;
      patch[c.panelEmails] = panelEmails.join(', ');
      patch[c.address] = mode === 'Offline' ? address : '';
      patch[c.link] = mode === 'Online' ? link : '';
      patch[c.event] = ev.id;
      if (e2.t.str(e2.t.rows[e2.ri], c.decision) === 'On Hold') patch[c.decision] = '';
      patch[c.schedRemarks] = `${mode}, ${rescheduled ? 'rescheduled' : 'scheduled'} by ${ctx.user.name} for ${whenText}` + (reason ? '. Reason: ' + reason : '') + (note ? ': ' + note : '');
      e2.t.update(e2.t.rowNumber(e2.ri), patch, { ignoreMissing: true });
      const loc = Pipeline.locate(Pipeline.reader(e2.t, e2.t.rows[e2.ri]));
      Transition.syncLead_(id, loc, `${R.label}: ${rescheduled ? 'rescheduled' : 'scheduled'} for ${fmtDate_(when, 'dd-MMM HH:mm')}`, new Date());
    });
    Audit.log(ctx.user, 'interview.schedule', id, { round: p.round, when: whenText, mode, rescheduled, reason });
    Cache_.bump('dash');
    return { message: `${R.label} ${rescheduled ? 'rescheduled' : 'scheduled'} for ${name} on ${fmtDate_(when, 'dd MMM, hh:mm a')}.` + calendarNote };
  },

  cancel(p, ctx) {
    const R = this.round_(p.round), c = R.cols;
    const id = Recruit.clean_(p.id, 50);
    const reason = Recruit.clean_(p.reason, 500);
    if (!reason) throw new AppError('Give a reason for cancelling.');
    const scope = Access.scope(ctx);
    const e = this.row_(id, R, scope);
    const name = e.t.str(e.row, 'Candidate_Name');
    const email = e.t.str(e.row, 'Candidate_email');
    const when = toDate_(e.t.get(e.row, c.date));
    if (!when || /^cancelled$/i.test(e.t.str(e.row, c.sched))) throw new AppError('There is no scheduled interview to cancel.');
    this.removeEvent_(e.t.str(e.row, c.event));
    if (p.notify && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      const co = LETTER_COMPANIES[Letters.CONFIRM_COMPANY];
      Mailer.send({
        to: email, fromName: co.family + ' HR', subject: R.label + ' cancelled – ' + co.legal,
        html: Letters.plainEmail_(co, name,
          '<p>Your ' + esc_(R.label) + ' planned for <b>' + esc_(fmtDate_(when, "dd MMM yyyy 'at' hh:mm a")) +
          '</b> has been cancelled. We will contact you with a new time.</p>')
      });
    }
    withLock_(() => {
      const e2 = this.row_(id, R, scope);
      const patch = {};
      patch[c.sched] = 'Cancelled';
      patch[c.event] = '';
      patch[c.schedRemarks] = `Cancelled by ${ctx.user.name}: ${reason}`;
      e2.t.update(e2.t.rowNumber(e2.ri), patch, { ignoreMissing: true });
    });
    Audit.log(ctx.user, 'interview.cancel', id, { round: p.round, reason });
    Cache_.bump('dash');
    return { message: `Interview with ${name} cancelled.` };
  },

  /** Skips this round at once: the candidate moves to the next step, the round is marked Bypass */
  skip(p, ctx) {
    const R = this.round_(p.round), c = R.cols;
    if (R.stage === 'final_round') throw new AppError('The Final Round cannot be skipped.');
    const id = Recruit.clean_(p.id, 50);
    const e = this.row_(id, R, Access.scope(ctx));
    const name = e.t.str(e.row, 'Candidate_Name');
    this.removeEvent_(e.t.str(e.row, c.event));
    const extra = {};
    extra[c.event] = '';
    const res = Transition.apply(id, R.stage, {
      status: BYPASS, remarks: 'Skipped by ' + ctx.user.name, extra, leadAction: R.label + ': Skipped'
    });
    Audit.log(ctx.user, 'interview.skip', id, { round: p.round });
    return { message: `${name} skipped the ${R.label}. Next step: ${res.location.type === 'hired' ? 'Hired' : res.location.label}.`, location: res.location };
  },

  decide(p, ctx) {
    const R = this.round_(p.round), c = R.cols;
    const id = Recruit.clean_(p.id, 50);
    const outcome = String(p.outcome || '');
    if (!this.OUTCOMES.includes(outcome)) throw new AppError('Choose an outcome.');
    const feedback = Recruit.clean_(p.feedback, 1500);
    if (!feedback && R.stage === 'final_round') throw new AppError('Interview feedback is required.');
    const rating = Number(p.rating) || 0;
    if (rating && (rating < 1 || rating > 5)) throw new AppError('The rating must be between 1 and 5.');
    const scope = Access.scope(ctx);
    const e = this.row_(id, R, scope);
    const name = e.t.str(e.row, 'Candidate_Name');
    const email = e.t.str(e.row, 'Candidate_email');
    const position = e.t.str(e.row, 'Designation');
    let ctc = '';
    if (outcome === 'Selected' && R.ctcCol) {
      ctc = Number(p.ctc);
      if (p.ctc === '' || p.ctc == null || isNaN(ctc) || ctc <= 0 || ctc > 1000) throw new AppError('Enter the agreed CTC in LPA (for example 5.5).');
    }
    const text = `${outcome}${rating ? ' (rating ' + rating + '/5)' : ''}${ctc ? ', agreed CTC ' + ctc + ' LPA' : ''} by ${ctx.user.name}` + (feedback ? ': ' + feedback : '');
    let message, location = null;

    if (outcome === 'Selected' || outcome === 'Rejected') {
      const extra = {};
      extra[c.sched] = 'Done';
      if (ctc) extra[R.ctcCol] = ctc;
      if (rating && R.scoreCol) extra[R.scoreCol] = rating;
      const res = Transition.apply(id, R.stage, {
        status: outcome, remarks: text, extra, leadAction: `${R.label}: ${outcome}`
      });
      location = res.location;
      const by = res.skipped.length ? ` Bypassed: ${res.skipped.join(', ')}.` : '';
      message = outcome === 'Selected'
        ? `${name} cleared the ${R.label}.${by} Next step: ${res.location.type === 'hired' ? 'Hired' : res.location.label}.`
        : `${name} was rejected at the ${R.label}.`;

      if (p.notify && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        // Same plain format and sender as the interview emails (no card)
        const co = LETTER_COMPANIES[Letters.CONFIRM_COMPANY];
        const company = co.legal;
        const body = outcome === 'Selected'
          ? '<p>Congratulations! You have cleared the <b>' + esc_(R.label) + '</b>' + (position ? ' for the position of <b>' + esc_(position) + '</b>' : '') +
            '. Our team will contact you shortly about the next step.</p>'
          : '<p>Thank you for taking the time to interview with us' + (position ? ' for the position of <b>' + esc_(position) + '</b>' : '') +
            '. After careful consideration, we have decided not to move forward with your application at this time.</p>' +
            '<p>We appreciate your interest in ' + esc_(company) + ' and wish you all the best.</p>';
        Mailer.send({
          to: email, fromName: co.family + ' HR',
          subject: (outcome === 'Selected' ? 'You have cleared the ' + R.label + ' – ' : 'Update on your application – ') + company +
            (position ? ' (' + position + ')' : ''),
          html: Letters.plainEmail_(co, name, body)
        });
      }
    } else {
      withLock_(() => {
        const e2 = this.row_(id, R, scope);
        const patch = {};
        if (outcome === 'No Show') {
          patch[c.sched] = 'No Show';
          patch[c.event] = '';
        } else {
          patch[c.sched] = 'Done';
          patch[c.decision] = 'On Hold';
        }
        patch[c.remarks] = text;
        e2.t.update(e2.t.rowNumber(e2.ri), patch, { ignoreMissing: true });
        const loc = Pipeline.locate(Pipeline.reader(e2.t, e2.t.rows[e2.ri]));
        Transition.syncLead_(id, loc, `${R.label}: ${outcome}`, new Date());
      });
      Cache_.bump('dash');
      message = outcome === 'No Show'
        ? `${name} marked as no-show. Reschedule the interview when ready.`
        : `${name} is on hold in the ${R.label}.`;
    }
    Audit.log(ctx.user, 'interview.decide', id, { round: p.round, outcome, rating });
    return { message, location };
  }
};


// ============================================================================
// C5. STEP 8.5 — NEGOTIATION
// ============================================================================
/**
 * Columns: Company_Amount (company offer), Candidates_Amount (candidate ask), Negotiation_Amount (agreed),
 *          Negotiation_Remarks (dated history of every round), Planned8.5 / Actual8.5.
 *   Save progress → records the latest offer / counter-offer, the candidate stays here
 *   Agree         → Negotiation_Amount + Final_Offered_CTC = agreed amount, step cleared (Actual8.5)
 *   Bypass        → Negotiation_Amount = 'Bypass', step cleared (a reason is required)
 *   Declined      → the candidate did not accept: Final_Status = 'Rejected' (shown as rejected at Final Decision)
 * The company offer starts from the "agreed CTC" entered at Final Interview.
 */
const Negotiation = {
  isToday_(v, today) {
    const d = toDate_(v);
    if (!d) return false;
    const s = parseYmd_(today).getTime();
    return d.getTime() >= s && d.getTime() < s + 86400000;
  },

  /** Budget text → the highest amount in it: "5-8 LPA" → 8, "Below 3 LPA" → 3, "As per competency" → '' */
  budgetMax_(v) {
    const nums = (String(v == null ? '' : v).replace(/,/g, '').match(/\d+(\.\d+)?/g) || []).map(Number);
    return nums.length ? Math.max.apply(null, nums) : '';
  },

  /** "6.5 LPA" → 6.5, '' → '' */
  lpa_(v) { const m = String(v == null ? '' : v).replace(/,/g, '').match(/\d+(\.\d+)?/); return m ? Number(m[0]) : ''; },

  dto_(t, r, loc, jobs) {
    const req = t.str(r, 'Request_No');
    const job = jobs[req] || {};
    return {
      id: t.str(r, 'Candidate ID'),
      name: t.str(r, 'Candidate_Name'),
      email: t.str(r, 'Candidate_email'),
      phone: t.str(r, 'Candidate_Contact'),
      req,
      reqTitle: job.title || '',
      position: t.str(r, 'Designation') || job.title || '',
      department: t.str(r, 'Department') || job.department || '',
      resume: t.str(r, 'Resume_Link'),
      currentCtc: t.str(r, 'Current CTC'),
      expectedCtc: t.str(r, 'Expected_CTC'),
      notice: t.str(r, 'If Employed Notice_period Time'),
      budget: this.budgetMax_(job.budget),
      hiringType: job.hiringType || '', replacementOf: job.replacementOf || '', replacementCtc: this.lpa_(job.replacementCtc),
      company: this.lpa_(t.get(r, 'Company_Amount')),
      candidate: this.lpa_(t.get(r, 'Candidates_Amount')),
      history: t.str(r, 'Negotiation_Remarks'),
      finalFeedback: t.str(r, 'Final_Interview_Remarks'),
      planned: Recruit.iso_(t.get(r, 'Planned8.5')),
      since: loc.since ? loc.since.toISOString() : ''
    };
  },

  bootstrap(p, ctx) {
    const scope = Access.scope(ctx);
    const jobs = Recruit.jobMap_();
    const today = fmtDate_(new Date(), 'yyyy-MM-dd');
    const stats = { planned: 0, agreed: 0 };
    const items = [];
    const t = Db.tryTable('CANDIDATES');
    if (t && Pipeline.isEnabled('negotiation')) {
      t.rows.forEach(r => {
        if (!t.str(r, 'Candidate ID')) return;
        if (!Access.canSeeReq(scope, t.str(r, 'Request_No'))) return;
        const amount = t.str(r, 'Negotiation_Amount');
        if (amount !== BYPASS && amount !== 'Skipped') {
          if (this.isToday_(t.get(r, 'Planned8.5'), today)) stats.planned++;
          if (amount && this.isToday_(t.get(r, 'Actual8.5'), today)) stats.agreed++;
        }
        const loc = Pipeline.locate(Pipeline.reader(t, r));
        if (loc.type === 'active' && loc.key === 'negotiation') items.push(this.dto_(t, r, loc, jobs));
      });
    }
    return { items, today: stats, slaDays: Settings.num('SLA_NEGOTIATION', 2) };
  },

  /** Fresh, access-checked row of a candidate who is at Negotiation */
  row_(id, scope) {
    Db.reset('CANDIDATES');
    const t = Db.table('CANDIDATES');
    const ri = Recruit.candRow_(t, id, scope);
    const loc = Pipeline.locate(Pipeline.reader(t, t.rows[ri]));
    if (loc.type !== 'active' || loc.key !== 'negotiation') {
      throw new AppError(`This candidate is no longer in Negotiation (current step: ${loc.label}). Refresh the list.`);
    }
    return { t, ri, row: t.rows[ri] };
  },

  /** Adds a dated line to the negotiation history (kept under the sheet's cell limit) */
  history_(old, user, text) {
    const all = (old ? old + '\n' : '') + `[${fmtDate_(new Date(), 'dd-MMM HH:mm')}] ${user}: ${text}`;
    return all.length > 40000 ? all.slice(all.length - 40000) : all;
  },

  amount_(v, label, required) {
    if (v === '' || v == null) {
      if (required) throw new AppError(`Enter the ${label} in LPA.`);
      return '';
    }
    const n = Number(v);
    if (isNaN(n) || n <= 0 || n > 1000) throw new AppError(`The ${label} must be an amount in LPA, for example 6.5.`);
    return Math.round(n * 100) / 100;
  },

  save(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const agree = p.action === 'agree';
    const company = this.amount_(p.company, 'company offer', agree);
    const candidate = this.amount_(p.candidate, 'candidate expectation', agree);
    const final = this.amount_(p.final, 'final agreed amount', agree);
    const note = Recruit.clean_(p.note, 1000);
    if (!agree && company === '' && candidate === '' && !note) throw new AppError('Enter an amount or a note to save.');

    const scope = Access.scope(ctx);
    const e = this.row_(id, scope);
    const name = e.t.str(e.row, 'Candidate_Name');
    const parts = [];
    if (company !== '') parts.push('company offer ' + company);
    if (candidate !== '') parts.push('candidate asks ' + candidate);
    if (agree) parts.push('AGREED at ' + final + ' LPA');
    if (note) parts.push(note);
    const history = this.history_(e.t.str(e.row, 'Negotiation_Remarks'), ctx.user.name, parts.join(', '));

    if (agree) {
      const res = Transition.apply(id, 'negotiation', {
        remarks: history,
        extra: { Company_Amount: company, Candidates_Amount: candidate, Negotiation_Amount: final, Final_Offered_CTC: final },
        leadAction: `Negotiation: agreed at ${final} LPA`
      });
      Audit.log(ctx.user, 'negotiation.agree', id, { company, candidate, final });
      const by = res.skipped.length ? ` Bypassed: ${res.skipped.join(', ')}.` : '';
      return { message: `${name} agreed at ${final} LPA.${by} Next step: ${res.location.type === 'hired' ? 'Hired' : res.location.label}.` };
    }

    withLock_(() => {
      const e2 = this.row_(id, scope);
      const patch = { Negotiation_Remarks: history };
      if (company !== '') patch.Company_Amount = company;
      if (candidate !== '') patch.Candidates_Amount = candidate;
      e2.t.update(e2.t.rowNumber(e2.ri), patch, { ignoreMissing: true });
      const loc = Pipeline.locate(Pipeline.reader(e2.t, e2.t.rows[e2.ri]));
      Transition.syncLead_(id, loc, 'Negotiation: round saved', new Date());
    });
    Audit.log(ctx.user, 'negotiation.save', id, { company, candidate, note });
    Cache_.bump('dash');
    return { message: `Negotiation round saved for ${name}.` };
  },

  bypass(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const reason = Recruit.clean_(p.reason, 1000);
    if (!reason) throw new AppError('Give a reason for bypassing negotiation.');
    const e = this.row_(id, Access.scope(ctx));
    const name = e.t.str(e.row, 'Candidate_Name');
    const res = Transition.apply(id, 'negotiation', {
      remarks: this.history_(e.t.str(e.row, 'Negotiation_Remarks'), ctx.user.name, 'Bypassed: ' + reason),
      extra: { Negotiation_Amount: BYPASS },
      leadAction: 'Negotiation: Bypassed'
    });
    Audit.log(ctx.user, 'negotiation.bypass', id, reason);
    return { message: `${name} bypassed Negotiation. Next step: ${res.location.type === 'hired' ? 'Hired' : res.location.label}.` };
  },

  /** The candidate did not accept the offer: the process ends for this candidate */
  decline(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const reason = Recruit.clean_(p.reason, 1000);
    if (!reason) throw new AppError('Give the reason the candidate did not accept.');
    const e = this.row_(id, Access.scope(ctx));
    const name = e.t.str(e.row, 'Candidate_Name');
    Transition.apply(id, 'decision', {
      status: 'Rejected',
      remarks: 'Did not agree at negotiation: ' + reason,
      outcomeLabel: STAGE_BY_KEY.negotiation.label,
      extra: { Negotiation_Remarks: this.history_(e.t.str(e.row, 'Negotiation_Remarks'), ctx.user.name, 'Candidate did not agree: ' + reason) },
      leadAction: 'Negotiation: candidate did not agree'
    });
    Audit.log(ctx.user, 'negotiation.decline', id, reason);
    return { message: `${name} closed: did not agree at negotiation.` };
  }
};


// ============================================================================
// C6. STEP 9 — FINAL DECISION & OFFER
// ============================================================================
/**
 * Flow: send the offer (CTC, joining date, reply-by date, optional letter) → candidate replies → decision.
 *   Send offer     → Final_Status 'Offer Sent', Offer_CTC, Offer_Date, Joining_Date, Offer_Attachment, Offer_Letter_Issued.
 *                    Sending again = revised offer (Negociation_Offer_Date is set).
 *   Hired          → Final_Status 'Hired' (step cleared, candidate moves to Onboarding). Optional welcome email.
 *                    When hires reach the requisition's vacancies, FMS Closing_Status becomes 'Filled'.
 *   Declined / Withdrawn → Final_Status 'Rejected' with the reason in HR_Remarks.
 * Offer letters are stored in FOLDER_OFFER_LETTERS and are NOT shared by link (they go as email attachments).
 * A dropdown on Final_Status must allow: Offer Sent, Hired, Rejected.
 */
const Decision = {
  OFFER_SENT: 'Offer Sent',
  MAX_FILE_MB: 10,

  isToday_(v, today) {
    const d = toDate_(v);
    if (!d) return false;
    const s = parseYmd_(today).getTime();
    return d.getTime() >= s && d.getTime() < s + 86400000;
  },
  lpa_(v) { const m = String(v == null ? '' : v).replace(/,/g, '').match(/\d+(\.\d+)?/); return m ? Number(m[0]) : ''; },

  dto_(t, r, loc, jobs) {
    const req = t.str(r, 'Request_No');
    const job = jobs[req] || {};
    const neg = t.str(r, 'Negotiation_Amount');
    return {
      id: t.str(r, 'Candidate ID'),
      name: t.str(r, 'Candidate_Name'),
      email: t.str(r, 'Candidate_email'),
      phone: t.str(r, 'Candidate_Contact'),
      req,
      reqTitle: job.title || '',
      position: t.str(r, 'Designation') || job.title || '',
      department: t.str(r, 'Department') || job.department || '',
      resume: t.str(r, 'Resume_Link'),
      status: t.str(r, 'Final_Status'),
      agreedCtc: this.lpa_(t.get(r, 'Final_Offered_CTC')) || (neg && neg !== BYPASS ? this.lpa_(neg) : ''),
      offerCtc: this.lpa_(t.get(r, 'Offer_CTC')),
      offerDate: Recruit.iso_(t.get(r, 'Offer_Date')),
      revisedDate: Recruit.iso_(t.get(r, 'Negociation_Offer_Date')),
      joiningDate: Recruit.iso_(t.get(r, 'Joining_Date')),
      letter: t.str(r, 'Offer_Attachment'),
      refCheck: t.str(r, 'Reference_Check_Status'),
      remarks: t.str(r, 'HR_Remarks'),
      currentCtc: t.str(r, 'Current CTC'),
      expectedCtc: t.str(r, 'Expected_CTC'),
      notice: t.str(r, 'If Employed Notice_period Time'),
      appliedAt: Recruit.iso_(t.get(r, 'Timestamp')),
      planned: Recruit.iso_(t.get(r, 'Planned10')),
      since: loc.since ? loc.since.toISOString() : ''
    };
  },

  bootstrap(p, ctx) {
    const scope = Access.scope(ctx);
    const jobs = Recruit.jobMap_();
    const today = fmtDate_(new Date(), 'yyyy-MM-dd');
    const stats = { planned: 0, offers: 0, hired: 0, declined: 0 };
    const items = [];
    const t = Db.tryTable('CANDIDATES');
    if (t) {
      t.rows.forEach(r => {
        if (!t.str(r, 'Candidate ID')) return;
        if (!Access.canSeeReq(scope, t.str(r, 'Request_No'))) return;
        const status = t.str(r, 'Final_Status');
        if (this.isToday_(t.get(r, 'Planned10'), today)) stats.planned++;
        if (this.isToday_(t.get(r, 'Offer_Date'), today) || this.isToday_(t.get(r, 'Negociation_Offer_Date'), today)) stats.offers++;
        if (this.isToday_(t.get(r, 'Actual10'), today)) {
          if (STATUS.HIRED.includes(status)) stats.hired++;
          else if (status === 'Rejected') stats.declined++;
        }
        const loc = Pipeline.locate(Pipeline.reader(t, r));
        if (loc.type === 'active' && loc.key === 'decision') items.push(this.dto_(t, r, loc, jobs));
      });
    }
    return {
      items,
      today: stats,
      validDays: Settings.num('OFFER_VALID_DAYS', 3),
      slaDays: Settings.num('SLA_DECISION', 3),
      maxFileMb: this.MAX_FILE_MB
    };
  },

  /** Fresh, access-checked row of a candidate who is at Final Decision */
  row_(id, scope) {
    Db.reset('CANDIDATES');
    const t = Db.table('CANDIDATES');
    const ri = Recruit.candRow_(t, id, scope);
    const loc = Pipeline.locate(Pipeline.reader(t, t.rows[ri]));
    if (loc.type !== 'active' || loc.key !== 'decision') {
      throw new AppError(`This candidate is no longer in Final Decision (current step: ${loc.label}). Refresh the list.`);
    }
    return { t, ri, row: t.rows[ri] };
  },

  ctc_(v, required) {
    if (v === '' || v == null) { if (required) throw new AppError('Enter the offered CTC in LPA.'); return ''; }
    const n = Number(v);
    if (isNaN(n) || n <= 0 || n > 1000) throw new AppError('The CTC must be an amount in LPA, for example 6.5.');
    return Math.round(n * 100) / 100;
  },

  /** Offer letter → FOLDER_OFFER_LETTERS (kept private) → { url, blob } */
  upload_(id, name, f) {
    if (!f || !f.data) return null;
    const b64 = String(f.data);
    if (Math.floor(b64.length * 3 / 4) > this.MAX_FILE_MB * 1024 * 1024) throw new AppError(`The offer letter is larger than ${this.MAX_FILE_MB} MB.`);
    let folder;
    try { folder = DriveApp.getFolderById(Settings.str('FOLDER_OFFER_LETTERS') || Settings.str('FOLDER_ROOT')); }
    catch (e) { throw new AppError('The offer letters folder (FOLDER_OFFER_LETTERS in Settings) could not be opened.', 500); }
    const ext = (String(f.name || '').match(/\.[A-Za-z0-9]{1,6}$/) || ['.pdf'])[0];
    const fileName = id + '_Offer_Letter_' + String(name || '').replace(/[^\w]+/g, '_') + '_' + fmtDate_(new Date(), 'yyyyMMdd_HHmm') + ext;
    const blob = Utilities.newBlob(Utilities.base64Decode(b64), f.mimeType || 'application/pdf', fileName);
    const file = folder.createFile(blob);
    return { url: file.getUrl(), blob };
  },

  sendOffer(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const ctc = this.ctc_(p.ctc, true);
    const offerDate = parseYmd_(p.offerDate) || parseYmd_(fmtDate_(new Date(), 'yyyy-MM-dd'));
    const joining = parseYmd_(p.joiningDate);
    if (!joining) throw new AppError('Pick the joining date.');
    if (joining.getTime() < offerDate.getTime()) throw new AppError('The joining date cannot be before the offer date.');
    const days = Math.max(1, Math.min(30, Number(p.validDays) || Settings.num('OFFER_VALID_DAYS', 3)));
    const note = Recruit.clean_(p.note, 1500);
    const refCheck = Recruit.clean_(p.refCheck, 40);

    const scope = Access.scope(ctx);
    const e = this.row_(id, scope);
    const name = e.t.str(e.row, 'Candidate_Name');
    const email = e.t.str(e.row, 'Candidate_email');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError('This candidate has no valid email address.');
    const revised = e.t.str(e.row, 'Final_Status') === this.OFFER_SENT;
    const position = e.t.str(e.row, 'Designation');
    const up = this.upload_(id, name, p.file);
    const company = Mailer.brand();
    const replyBy = addDays_(new Date(), days);
    const replyText = fmtDate_(replyBy, 'dd MMM yyyy');
    const joinText = fmtDate_(joining, 'dd MMM yyyy');

    const html = Mailer.layout(revised ? 'Revised offer of employment' : 'Offer of employment',
      '<p>Dear ' + esc_(name) + ',</p>' +
      '<p>' + (revised ? 'Following our discussion, we are pleased to share a <b>revised offer</b>' : 'We are delighted to offer you a position') +
      ' with ' + esc_(company) + (position ? ' as <b>' + esc_(position) + '</b>' : '') + '.</p>' +
      Mailer.details([
        ['Position', position], ['Annual CTC', ctc + ' LPA'], ['Joining date', joinText], ['Please reply by', replyText]
      ]) +
      (note ? '<p style="background:#f8fafc;border-left:3px solid #059669;padding:10px 14px;margin:16px 0;white-space:pre-wrap">' + esc_(note) + '</p>' : '') +
      (up ? '<p>Your offer letter is attached to this email.</p>' : '') +
      '<p>Please reply to this email to <b>accept</b> the offer, or let us know if you have any questions.</p>' +
      '<p>We look forward to welcoming you to the team.</p>' +
      '<p>Warm regards,<br>' + esc_(ctx.user.name) + '<br>HR Team, ' + esc_(company) + '</p>');

    // Marked as sent only after the email actually went out
    Mailer.send({
      to: email,
      subject: (revised ? 'Revised offer – ' : 'Offer of employment – ') + company + (position ? ' (' + position + ')' : ''),
      html,
      attachments: up ? [up.blob] : null
    });

    withLock_(() => {
      const e2 = this.row_(id, scope);
      const row = e2.t.rows[e2.ri];
      const patch = { Final_Status: this.OFFER_SENT, Offer_CTC: ctc, Joining_Date: joining };
      if (revised) patch.Negociation_Offer_Date = new Date(); else patch.Offer_Date = offerDate;
      if (up) { patch.Offer_Attachment = up.url; patch.Offer_Letter_Issued = 'Yes'; }
      if (refCheck) patch.Reference_Check_Status = refCheck;
      const old = e2.t.str(row, 'HR_Remarks');
      const line = `[${fmtDate_(new Date(), 'dd-MMM')}] ${revised ? 'Revised offer' : 'Offer'} sent by ${ctx.user.name}: ${ctc} LPA, joining ${joinText}, reply by ${replyText}` + (note ? '. ' + note : '');
      patch.HR_Remarks = ((old ? old + '\n' : '') + line).slice(-40000);
      e2.t.update(e2.t.rowNumber(e2.ri), patch, { ignoreMissing: true });
      const loc = Pipeline.locate(Pipeline.reader(e2.t, e2.t.rows[e2.ri]));
      Transition.syncLead_(id, loc, `Final Decision: ${revised ? 'revised offer' : 'offer'} sent (${ctc} LPA)`, new Date());
    });
    Audit.log(ctx.user, 'decision.offer', id, { ctc, joining: joinText, revised, letter: !!up });
    Cache_.bump('dash');
    return { message: `${revised ? 'Revised offer' : 'Offer'} sent to ${email} (${ctc} LPA, joining ${joinText}).` };
  },

  /** When a requisition's hires reach its vacancies, mark it Filled in FMS */
  fillCheck_(req) {
    try {
      if (!req) return '';
      Db.reset('CANDIDATES');
      const t = Db.table('CANDIDATES');
      const hired = t.rows.filter(r => t.str(r, 'Request_No') === req && STATUS.HIRED.includes(t.str(r, 'Final_Status'))).length;
      Db.reset('FMS');
      const fms = Db.table('FMS');
      const ri = fms.findIndex('Request_No', req);
      if (ri < 0) return '';
      const vac = Number(fms.get(fms.rows[ri], 'Vacancy')) || 0;
      if (!vac) return '';
      if (hired >= vac && !/filled|closed/i.test(fms.str(fms.rows[ri], 'Closing_Status'))) {
        withLock_(() => fms.update(fms.rowNumber(ri), { Closing_Status: 'Filled' }, { ignoreMissing: true }));
        return ` ${req} is now filled (${hired}/${vac}).`;
      }
      return ` ${req}: ${hired} of ${vac} position(s) filled.`;
    } catch (e) {
      console.warn('Vacancy check failed: ' + e);
      return '';
    }
  },

  decide(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const outcome = { hired: 'Hired', declined: 'Declined', withdrawn: 'Withdrawn' }[p.outcome];
    if (!outcome) throw new AppError('Choose the outcome.');
    const remarks = Recruit.clean_(p.remarks, 1000);
    const refCheck = Recruit.clean_(p.refCheck, 40);
    const scope = Access.scope(ctx);
    const e = this.row_(id, scope);
    const name = e.t.str(e.row, 'Candidate_Name');
    const email = e.t.str(e.row, 'Candidate_email');
    const position = e.t.str(e.row, 'Designation');
    const req = e.t.str(e.row, 'Request_No');
    const extra = {};
    if (refCheck) extra.Reference_Check_Status = refCheck;
    const old = e.t.str(e.row, 'HR_Remarks');
    let text;

    if (outcome === 'Hired') {
      const ctc = this.ctc_(p.ctc, true);
      const joining = parseYmd_(p.joiningDate);
      if (!joining) throw new AppError('Pick the joining date.');
      extra.Offer_CTC = ctc;
      extra.Joining_Date = joining;
      if (!e.t.str(e.row, 'Offer_Date')) extra.Offer_Date = new Date();
      const applied = toDate_(e.t.get(e.row, 'Timestamp'));
      const days = applied ? Math.max(0, Math.round((Date.now() - applied.getTime()) / 86400000)) : null;
      text = `Hired by ${ctx.user.name}: ${ctc} LPA, joining ${fmtDate_(joining, 'dd MMM yyyy')}` +
        (days != null ? `, ${days} day(s) from application` : '') + (remarks ? '. ' + remarks : '');
      Transition.apply(id, 'decision', {
        status: 'Hired', remarks: ((old ? old + '\n' : '') + text).slice(-40000), extra,
        leadAction: `Hired at ${ctc} LPA`
      });

      let mailNote = '';
      if (p.welcome && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        try {
          const company = Mailer.brand();
          Mailer.send({
            to: email,
            subject: 'Welcome to ' + company + '!',
            html: Mailer.layout('Welcome aboard!',
              '<p>Dear ' + esc_(name) + ',</p><p>Thank you for accepting our offer' + (position ? ' for the position of <b>' + esc_(position) + '</b>' : '') +
              '. We are excited to have you join us.</p>' +
              Mailer.details([['Joining date', fmtDate_(joining, 'EEEE, dd MMM yyyy')], ['Position', position]]) +
              '<p>Our HR team will contact you shortly with your onboarding details and the documents to bring on your first day.</p>' +
              '<p>Warm regards,<br>' + esc_(ctx.user.name) + '<br>HR Team, ' + esc_(company) + '</p>')
          });
          mailNote = ' Welcome email sent.';
        } catch (err) { mailNote = ' The welcome email could not be sent.'; }
      }
      Audit.log(ctx.user, 'decision.hired', id, { ctc, joining: fmtDate_(joining, 'dd-MMM-yyyy') });
      return { message: `🎉 ${name} is hired.${mailNote}${this.fillCheck_(req)}` };
    }

    if (!remarks) throw new AppError(outcome === 'Declined' ? 'Add the reason the candidate declined.' : 'Add the reason the offer is withdrawn.');
    text = (outcome === 'Declined' ? 'Offer declined by the candidate' : 'Offer withdrawn by the company') + ` (recorded by ${ctx.user.name}): ${remarks}`;
    Transition.apply(id, 'decision', {
      status: 'Rejected', remarks: ((old ? old + '\n' : '') + text).slice(-40000), extra,
      leadAction: 'Final Decision: ' + (outcome === 'Declined' ? 'offer declined' : 'offer withdrawn')
    });
    Audit.log(ctx.user, 'decision.' + outcome.toLowerCase(), id, remarks);
    return { message: outcome === 'Declined' ? `${name} declined the offer. The candidate is closed.` : `Offer to ${name} withdrawn. The candidate is closed.` };
  }
};


// ============================================================================
// C7. CANDIDATE STATUS + CANDIDATE JOURNEY (read-only views of the whole process)
// ============================================================================
/**
 * journey.list    every applicant and candidate with where they stand:
 *                 process (in a step), hired, rejected (at which step), pipeline (parked)
 *                 → used by Candidate Status and by the Candidate Journey picker
 * journey.detail  step-by-step timeline of one person (Pre-Screening → Final Decision)
 *                 state per step: done | skipped | rejected | current | upcoming | blocked
 * Applicants still in Master Job Application are included (key "M<row>"); Candidate_Data rows use "C<id>".
 */
const Journey = {
  /** What each step shows in the timeline */
  STEPS: {
    prescreen:   { status: 'Screening_Status', date: 'Actual4', remarks: 'Screening_Remarks', actor: 'Screened_By',
                   info: rd => rd.s('Screening_Score') ? 'Screening score ' + rd.s('Screening_Score') : '' },
    calling:     { status: 'Calling_Status', date: 'Actual5', remarks: 'Calling_Remark', actor: 'Caller_Name',
                   info: rd => [rd.s('Calling_Score') && 'Call score ' + rd.s('Calling_Score'),
                                rd.s('Calling_Attempt') && rd.s('Calling_Attempt') + ' call(s)'].filter(Boolean).join(', ') },
    technical:   { status: 'HR_Decision_Status', date: 'Actual7', remarks: 'HR_Interview_Remarks', actor: 'HR_Interview_Panel',
                   info: rd => { const d = toDate_(rd.raw('HR_Interview_Date')); return d ? 'Interview on ' + fmtDate_(d, 'dd MMM yyyy, hh:mm a') : ''; } },
    management:  { status: 'CEO_Decision_Status', date: 'Actual8', remarks: 'CEO_Interview_Remarks', actor: 'CEO_Interview_Panel',
                   info: rd => { const d = toDate_(rd.raw('CEO_Interview_Date')); return d ? 'Interview on ' + fmtDate_(d, 'dd MMM yyyy, hh:mm a') : ''; } },
    final_round: { status: 'Final_Interview_Status', date: 'Actual9', remarks: 'Final_Interview_Remarks', actor: 'Panel_Name',
                   info: rd => { const d = toDate_(rd.raw('Final_Interview_Date')); return d ? 'Interview on ' + fmtDate_(d, 'dd MMM yyyy, hh:mm a') : ''; } },
    decision:    { status: 'Final_Status', date: 'Actual10', remarks: 'HR_Remarks', actor: '',
                   info: rd => { const j = toDate_(rd.raw('Joining_Date'));
                                 return [rd.s('Offer_CTC') && 'Offer ' + rd.s('Offer_CTC') + ' LPA', j && 'Joining ' + fmtDate_(j, 'dd MMM yyyy')].filter(Boolean).join(', '); } }
  },
  lastLine_(v) { const l = String(v || '').split('\n').map(s => s.trim()).filter(Boolean); return l.length ? l[l.length - 1] : ''; },
  tail_(v, n) { const s = String(v || ''); return s.length > n ? '…' + s.slice(s.length - n) : s; },
  isBypass_(s) { return s === BYPASS || s === 'Skipped'; },

  statusOf_(rd, key) {
    return key === 'negotiation' ? Pipeline.statusOf(rd, STAGE_BY_KEY.negotiation) : rd.s(this.STEPS[key].status);
  },

  /** Candidate_Data row → one row of the status list */
  candItem_(t, r, jobs) {
    const rd = Pipeline.reader(t, r);
    const loc = Pipeline.locate(rd);
    const req = t.str(r, 'Request_No');
    const job = jobs[req] || {};
    const S = this.STEPS[loc.key] || this.STEPS.decision;
    const type = loc.type === 'hired' ? 'hired' : loc.type === 'rejected' ? 'rejected' : loc.type === 'pipeline' ? 'pipeline' : 'process';
    let remark = this.lastLine_(rd.s(S.remarks)), by = S.actor ? rd.s(S.actor) : '', date = loc.since, extra = '';
    if (type === 'hired') {
      remark = this.lastLine_(rd.s('HR_Remarks'));
      date = toDate_(rd.raw('Actual10')) || loc.since;
      extra = this.STEPS.decision.info(rd);
    } else if (type === 'rejected') {
      date = toDate_(rd.raw(S.date)) || loc.since;
    } else if (type === 'pipeline') {
      remark = rd.s('Screening_Remarks');
      by = rd.s('Screened_By');
    } else {
      extra = S.info ? S.info(rd) : '';
    }
    // Who rejected / parked / hired, recorded by the HRMS ("Final Status of candidate" columns)
    const outcome = rd.s(Transition.OUTCOME_COLS.text);
    const outcomeBy = rd.s(Transition.OUTCOME_COLS.by);
    if (type !== 'process' && outcomeBy) {
      by = outcomeBy;
      date = toDate_(rd.raw(Transition.OUTCOME_COLS.at)) || date;
    }
    const at = type === 'rejected' && /^Rejected at (.+)$/.exec(outcome);
    return {
      key: 'C' + t.str(r, 'Candidate ID'), src: 'cand', id: t.str(r, 'Candidate ID'), docsReq_: t.str(r, 'Docs_Requested'),
      name: t.str(r, 'Candidate_Name'), email: t.str(r, 'Candidate_email'), phone: t.str(r, 'Candidate_Contact'),
      req, reqTitle: job.title || '', position: t.str(r, 'Designation') || job.title || '',
      department: t.str(r, 'Department') || job.department || '', source: normalizeSource_(t.str(r, 'Source')),
      resume: t.str(r, 'Resume_Link'), appliedAt: Recruit.iso_(t.get(r, 'Timestamp')),
      type, stageKey: loc.key, stage: type === 'hired' ? 'Hired' : (at ? at[1] : loc.label), step: loc.step, status: loc.status || '',
      remark: this.tail_(remark, 300), by, date: date ? date.toISOString() : '', extra,
      outcome: outcome || Transition.outcomeText_(loc),
      canRestore: type === 'pipeline',
      hiringType: job.hiringType || '', replacementOf: job.replacementOf || '', replacementCtc: job.replacementCtc || '',
      expectedCtc: t.str(r, 'Expected_CTC'),
      offerCtc: t.str(r, 'Offer_CTC') || t.str(r, 'Final_Offered_CTC') || t.str(r, 'Company_Amount')
    };
  },

  /** Values and choices for the Candidate Status edit form */
  editLoad(p, ctx) {
    const scope = Access.scope(ctx);
    const e = Recruit.entity_(p.key, p.name, scope);
    const t = e.t, r = e.row;
    const jobs = Recruit.jobMap_();
    const req = t.str(r, e.src === 'mja' ? 'Link Job ID' : 'Request_No');
    const job = jobs[req] || {};
    const val = c => t.has(c) && !(t.get(r, c) instanceof Date) ? t.str(r, c) : '';
    const sources = ['LinkedIn', 'Naukri', 'Indeed', 'Referral', 'Website', 'Walk-in', 'Campus', 'Consultant', 'Other'];
    const src = normalizeSource_(val('Source'));
    if (src && !sources.includes(src)) sources.unshift(src);
    return {
      key: p.key, src: e.src, name: t.str(r, 'Candidate_Name'),
      values: {
        req, source: src, location: val('Current_Location'), permLocation: val('Permanent_Location'),
        qualification: val('Qualification'), experience: val('Total_experience'), company: val('Current_Company'),
        currentCtc: val('Current CTC'), expectedCtc: val('Expected_CTC'),
        hiringType: job.hiringType || '', replacementOf: job.replacementOf || '', replacementCtc: job.replacementCtc || ''
      },
      reqs: Object.keys(jobs).map(k => jobs[k]).filter(j => j.id === req || Access.canSeeReq(scope, j.id))
        .sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }))
        .map(j => ({ id: j.id, title: j.title, department: j.department, status: j.status })),
      sources,
      qualifications: ['10th', '12th', 'ITI', 'Diploma', 'B.A.', 'B.Com', 'B.Sc', 'BBA', 'BCA', 'B.Tech / B.E.',
        'M.A.', 'M.Com', 'M.Sc', 'MBA', 'MCA', 'M.Tech / M.E.', 'CA', 'PhD']
    };
  },

  /** Saves the Candidate Status edit form. Hiring type, replaced employee and last CTC go on the requisition. */
  update(p, ctx) {
    const scope = Access.scope(ctx);
    const v = p.values || {};
    const C = s => Recruit.clean_(s, 200);
    const num = (s, label) => {
      const x = String(s == null ? '' : s).trim();
      if (!x) return '';
      const n = Number(x);
      if (isNaN(n) || n < 0 || n > 1000) throw new AppError(`Enter a valid number for ${label}.`);
      return n;
    };
    const jobs = Recruit.jobMap_();
    const req = C(v.req);
    if (req && !jobs[req]) throw new AppError(`Request ID ${req} was not found.`);
    const hiring = C(v.hiringType);
    if (hiring && !['Fresh', 'Replacement'].includes(hiring)) throw new AppError('Choose Fresh or Replacement.');
    if (hiring === 'Replacement' && !C(v.replacementOf)) throw new AppError('Enter the name of the employee being replaced.');
    const patch = {
      Source: C(v.source), Current_Location: C(v.location), Permanent_Location: C(v.permLocation),
      Qualification: C(v.qualification), Total_experience: num(v.experience, 'years of experience'),
      Current_Company: C(v.company), 'Current CTC': num(v.currentCtc, 'current CTC'), Expected_CTC: num(v.expectedCtc, 'expected CTC')
    };
    const lastCtc = hiring === 'Replacement' ? num(v.replacementCtc, "the replaced employee's last CTC") : '';

    const out = withLock_(() => {
      const e = Recruit.entity_(p.key, p.name, scope);
      const t = e.t;
      const reqCol = e.src === 'mja' ? 'Link Job ID' : 'Request_No';
      const oldReq = t.str(e.row, reqCol);
      if (req !== oldReq) {
        if (req && !Access.canSeeReq(scope, req)) throw new AppError(`You do not have access to ${req}.`, 403);
        patch[reqCol] = req;
        if (req) { patch.Department = jobs[req].department; patch.Designation = jobs[req].title; }
      }
      t.update(t.rowNumber(e.ri), patch, { ignoreMissing: true });
      // Hiring type belongs to the requisition, so every candidate of it shows the same
      if (req && hiring) {
        if (!Access.canSeeReq(scope, req)) throw new AppError(`You do not have access to ${req}.`, 403);
        Db.reset('FMS');
        const f = Db.table('FMS');
        const fi = f.findIndex('Request_No', req);
        if (fi >= 0) {
          f.update(f.rowNumber(fi), {
            JOB_Type: hiring === 'Replacement' ? 'Existing' : 'Fresh',
            Employees_Name: hiring === 'Replacement' ? C(v.replacementOf) : '',
            Replacement_Last_CTC: lastCtc
          }, { ignoreMissing: true });
        }
      }
      return { name: t.str(e.row, 'Candidate_Name'), changedReq: req !== oldReq };
    });
    Audit.log(ctx.user, 'journey.update', p.key, { req, hiring, fields: Object.keys(patch).length });
    Cache_.bump('dash');
    return { message: `${out.name}: details saved${hiring ? '. Hiring type saved on ' + req + ' for all its candidates' : ''}.` };
  },

  /** Master Job Application row (not shortlisted yet) → one row of the status list */
  mjaItem_(t, r, ri, jobs) {
    const bucket = Screening.bucket_(t.str(r, 'Status'));
    const link = t.str(r, 'Link Job ID');
    const job = jobs[link] || {};
    const type = bucket === 'rejected' ? 'rejected' : bucket === 'pipeline' ? 'pipeline' : 'process';
    const when = toDate_(t.get(r, type === 'process' ? 'Timestamp' : 'Screened_At')) || toDate_(t.get(r, 'Timestamp'));
    return {
      key: 'M' + t.rowNumber(ri), src: 'mja', id: t.str(r, 'Candidate ID'), docsReq_: t.str(r, 'Docs_Requested'),
      name: t.str(r, 'Candidate_Name'), email: t.str(r, 'Candidate_email'), phone: t.str(r, 'Candidate_Contact'),
      req: link, reqTitle: job.title || '', position: t.str(r, 'Designation') || job.title || '',
      department: t.str(r, 'Department') || job.department || '', source: normalizeSource_(t.str(r, 'Source')),
      resume: t.str(r, 'Resume_Link'), appliedAt: Recruit.iso_(t.get(r, 'Timestamp')),
      type, stageKey: 'prescreen', stage: PRESCREEN.label, step: PRESCREEN.step,
      status: type === 'process' ? 'Pending review' : type === 'pipeline' ? 'Pipeline' : 'Rejected',
      remark: this.tail_(t.str(r, 'Screening_Remarks'), 300), by: t.str(r, 'Screened_By'),
      date: when ? when.toISOString() : '', extra: '',
      outcome: type === 'rejected' ? 'Rejected at ' + PRESCREEN.label : type === 'pipeline' ? 'Pipeline at ' + PRESCREEN.label : '',
      canRestore: type !== 'process',
      hiringType: job.hiringType || '', replacementOf: job.replacementOf || '', replacementCtc: job.replacementCtc || '',
      expectedCtc: t.str(r, 'Expected_CTC'), offerCtc: ''
    };
  },

  list(p, ctx) {
    const scope = Access.scope(ctx);
    const jobs = Recruit.jobMap_();
    const items = [];
    const cand = Db.tryTable('CANDIDATES');
    if (cand) {
      cand.rows.forEach(r => {
        if (!cand.str(r, 'Candidate ID') || !isRealName_(cand.str(r, 'Candidate_Name'))) return;
        if (!Access.canSeeReq(scope, cand.str(r, 'Request_No'))) return;
        items.push(this.candItem_(cand, r, jobs));
      });
    }
    const mja = Db.tryTable('MJA');
    if (mja) {
      mja.rows.forEach((r, ri) => {
        if (!isRealName_(mja.str(r, 'Candidate_Name'))) return;
        if (Screening.bucket_(mja.str(r, 'Status')) === 'shortlisted') return;   // already in Candidate_Data
        if (!Access.canSeeApplicant(scope, mja.str(r, 'Link Job ID'), mja.str(r, 'Department'))) return;
        items.push(this.mjaItem_(mja, r, ri, jobs));
      });
    }
    // Documents: one read of the documents sheet for the whole list
    const docIndex = Docs.index_();
    items.forEach(it => { it.docs = Docs.listSummary_(it.docsReq_, it.id ? docIndex[it.id] : null); delete it.docsReq_; });
    items.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    return { items, steps: ['prescreen'].concat(Pipeline.enabledKeys()).map(k => STAGE_BY_KEY[k].label).concat(['Hired']) };
  },

  /** Step-by-step timeline of a Candidate_Data row */
  timeline_(t, row) {
    const rd = Pipeline.reader(t, row);
    const loc = Pipeline.locate(rd);
    const keys = ['prescreen'].concat(Pipeline.enabledKeys());
    const at = keys.indexOf(loc.key);
    const plan = parseSkipPlan_(rd.s('Skip_Steps'));
    const timeline = keys.map((k, idx) => {
      const S = this.STEPS[k], st = STAGE_BY_KEY[k];
      const status = this.statusOf_(rd, k);
      const date = toDate_(rd.raw(S.date));
      let state;
      if (loc.type === 'hired' || idx < at) state = this.isBypass_(status) ? 'skipped' : (status || date ? 'done' : 'skipped');
      else if (idx === at) state = loc.type === 'rejected' ? 'rejected' : 'current';
      else state = loc.type === 'rejected' ? 'blocked' : 'upcoming';
      const shown = state === 'upcoming' ? (plan.includes(k) ? 'Bypass planned' : 'Not started')
        : state === 'blocked' ? 'Not reached'
        : status || (state === 'current' ? (loc.type === 'pipeline' ? 'Pipeline' : 'Pending') : state === 'skipped' ? 'Not recorded' : 'Done');
      const live = state !== 'upcoming' && state !== 'blocked';
      return {
        idx, key: k, step: st.step, label: st.label, state, status: shown,
        date: live && date ? date.toISOString() : '',
        remarks: live ? this.tail_(rd.s(S.remarks), 2000) : '',
        actor: live && S.actor ? rd.s(S.actor) : '',
        info: live && S.info ? S.info(rd) : ''
      };
    });
    const focus = timeline.findIndex(x => x.state === 'rejected' || x.state === 'current');
    return {
      timeline,
      summary: {
        outcome: loc.type === 'hired' ? 'Hired' : loc.type === 'rejected' ? 'Rejected' : loc.type === 'pipeline' ? 'Pipeline' : 'Active',
        label: loc.type === 'hired' ? 'Hired'
          : ((/^(?:Rejected|Pipeline) at (.+)$/.exec(rd.s(Transition.OUTCOME_COLS.text)) || [])[1] || loc.label),
        step: loc.step, status: loc.status || '',
        date: loc.since ? loc.since.toISOString() : '',
        outcomeText: rd.s(Transition.OUTCOME_COLS.text),
        by: rd.s(Transition.OUTCOME_COLS.by),
        at: Recruit.iso_(rd.raw(Transition.OUTCOME_COLS.at)),
        focusIdx: focus >= 0 ? focus : timeline.length - 1
      }
    };
  },

  detail(p, ctx) {
    const e = Recruit.entity_(p.key, p.name, Access.scope(ctx));
    const t = e.t, r = e.row;
    const jobs = Cache_.get('dash', 'jobtitles', 300, () => { const m = {}; const jm = Recruit.jobMap_(); Object.keys(jm).forEach(k => { m[k] = { title: jm[k].title, department: jm[k].department }; }); return m; });
    const req = e.src === 'mja' ? t.str(r, 'Link Job ID') : t.str(r, 'Request_No');
    const job = jobs[req] || {};
    const basic = {
      key: p.key, id: t.str(r, 'Candidate ID'), name: t.str(r, 'Candidate_Name'), email: t.str(r, 'Candidate_email'),
      phone: t.str(r, 'Candidate_Contact'), req, reqTitle: job.title || '',
      designation: t.str(r, 'Designation') || job.title || '', department: t.str(r, 'Department') || job.department || '',
      source: normalizeSource_(t.str(r, 'Source')), resume: t.str(r, 'Resume_Link'),
      appliedAt: Recruit.iso_(t.get(r, 'Timestamp')),
      currentCtc: t.str(r, 'Current CTC'), expectedCtc: t.str(r, 'Expected_CTC')
    };
    const docRef = e.src === 'cand' ? e.id : t.str(r, 'Candidate ID');
    const idx = docRef ? (Docs.index_(docRef)[docRef] || {}) : {};
    basic.docs = Docs.listSummary_(t.str(r, 'Docs_Requested'), idx);
    let docsData = null;
    try {
      const requested = Docs.parseRequested_(t.str(r, 'Docs_Requested'));
      const list = requested.map(rq => Object.assign({ type: rq.name, required: rq.required, extra: false },
        idx[rq.name] ? Docs.docDto_(idx[rq.name]) : { status: '' }));
      Object.keys(idx).forEach(type => {
        if (!requested.some(x => x.name === type)) list.push(Object.assign({ type, required: false, extra: true }, Docs.docDto_(idx[type])));
      });
      docsData = { ref: docRef, name: basic.name, email: basic.email, requested, docs: list, summary: Docs.summary_(requested, idx),
                   catalog: Docs.catalog_(), requestedAt: Recruit.iso_(t.get(r, 'Docs_Requested_At')), requestedBy: t.str(r, 'Docs_Requested_By'), maxMb: Docs.maxMb_() };
    } catch (err) { docsData = null; }
    if (e.src === 'cand') return Object.assign({ basic, docsData }, this.timeline_(t, r));

    // Applicant still in Master Job Application: only Pre-Screening has happened (or is happening)
    const bucket = Screening.bucket_(t.str(r, 'Status'));
    const rejected = bucket === 'rejected';
    const keys = ['prescreen'].concat(Pipeline.enabledKeys());
    const when = toDate_(t.get(r, 'Screened_At'));
    const timeline = keys.map((k, idx) => idx === 0
      ? { idx, key: k, step: PRESCREEN.step, label: PRESCREEN.label, state: rejected ? 'rejected' : 'current',
          status: rejected ? 'Rejected' : bucket === 'pipeline' ? 'Pipeline' : 'Pending review',
          date: when && bucket !== 'pending' ? when.toISOString() : '', remarks: this.tail_(t.str(r, 'Screening_Remarks'), 2000),
          actor: t.str(r, 'Screened_By'), info: t.str(r, 'Screening_Score') ? 'Screening score ' + t.str(r, 'Screening_Score') : '' }
      : { idx, key: k, step: STAGE_BY_KEY[k].step, label: STAGE_BY_KEY[k].label, state: rejected ? 'blocked' : 'upcoming',
          status: rejected ? 'Not reached' : 'Not started', date: '', remarks: '', actor: '', info: '' });
    return {
      basic, docsData, timeline,
      summary: { outcome: rejected ? 'Rejected' : bucket === 'pipeline' ? 'Pipeline' : 'Active', label: PRESCREEN.label,
                 step: PRESCREEN.step, status: timeline[0].status, date: timeline[0].date, focusIdx: 0,
                 by: bucket === 'pending' ? '' : t.str(r, 'Screened_By'), at: timeline[0].date }
    };
  }
};


// ============================================================================
// D. CANDIDATE DOCUMENTS
// ============================================================================
const Docs = {
  // ------------------------------------------------------------------ config + parsing
  maxMb_() { return Math.max(1, Math.min(20, Settings.num('DOC_MAX_MB', 10))); },

  cleanType_(s) { return String(s || '').replace(/[,*|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60); },

  /** Catalog from CANDIDATE_DOC_TYPES. "Aadhaar Card*" = required by default */
  catalog_() {
    const list = Settings.list('CANDIDATE_DOC_TYPES');
    const src = list.length ? list : ['Aadhaar Card*', 'PAN Card*', 'Educational Certificates*', 'Experience Letter',
                                      'Relieving Letter', 'Last 3 Salary Slips', 'Passport Size Photo*'];
    const seen = new Set();
    return src.map(s => ({ name: this.cleanType_(s), required: /\*\s*$/.test(s) }))
      .filter(x => x.name && !seen.has(x.name) && seen.add(x.name));
  },

  /** Docs_Requested cell "Aadhaar Card*, Experience Letter" → [{ name, required }] */
  parseRequested_(v) {
    return String(v || '').split(',').map(s => s.trim()).filter(Boolean)
      .map(s => ({ name: this.cleanType_(s), required: /\*\s*$/.test(s) })).filter(x => x.name);
  },

  formatRequested_(list) { return list.map(x => x.name + (x.required ? '*' : '')).join(', '); },

  requireCols_(t, cols) {
    const miss = cols.filter(c => !t.has(c));
    if (miss.length) throw new AppError(`Sheet "${t.def.name}" is missing: ${miss.join(', ')}. Run setupDatabase() from the Apps Script editor.`, 500);
  },

  // ------------------------------------------------------------------ document index
  /** ref → { type → latest upload } (replaced uploads are ignored) */
  index_(onlyRef) {
    const out = {};
    const t = Db.tryTable('DOCS');
    if (!t) return out;
    t.rows.forEach((r, ri) => {
      const ref = t.str(r, 'Candidate ID');
      if (!ref || (onlyRef && ref !== onlyRef)) return;
      const status = t.str(r, 'Status') || DOC_STATUS.PENDING;
      const type = t.str(r, 'Document Type');
      if (!type || status === DOC_STATUS.REPLACED) return;
      const at = toDate_(t.get(r, 'Uploaded At'));
      const ms = at ? at.getTime() : 0;
      const m = out[ref] || (out[ref] = {});
      if (m[type] && m[type].ms > ms) return;
      m[type] = {
        docId: t.str(r, 'Doc_ID') || ('ROW' + t.rowNumber(ri)),
        type, ms, status,
        fileName: t.str(r, 'File Name'),
        mime: t.str(r, 'Mime_Type'),
        link: t.str(r, 'File Link'),
        uploadedAt: at ? at.toISOString() : '',
        remarks: t.str(r, 'Review_Remarks'),
        reviewedBy: t.str(r, 'Reviewed_By'),
        reviewedAt: Recruit.iso_(t.get(r, 'Reviewed_At'))
      };
    });
    return out;
  },

  /** Overall state of a request. "approved" = every required document approved and nothing left to review. */
  summary_(requested, docs) {
    docs = docs || {};
    const s = { requested: requested.length, required: 0, uploaded: 0, approved: 0, pending: 0, reupload: 0, status: 'none', label: '' };
    if (requested.length) {
      let gate = true;
      requested.forEach(rq => {
        if (rq.required) s.required++;
        const d = docs[rq.name];
        if (!d) { if (rq.required) gate = false; return; }
        s.uploaded++;
        if (d.status === DOC_STATUS.APPROVED) s.approved++;
        else { gate = false; if (d.status === DOC_STATUS.REUPLOAD) s.reupload++; else s.pending++; }
      });
      s.status = (gate && s.approved > 0) ? 'approved'
        : s.reupload ? 'reupload' : s.pending ? 'review' : s.uploaded ? 'partial' : 'requested';
    }
    s.label = DOC_STATE_LABEL[s.status];
    return s;
  },

  /** Summary for lists: also counts files HR uploaded without a request. null = nothing requested or uploaded. */
  listSummary_(requestedCell, docs) {
    const requested = this.parseRequested_(requestedCell);
    const have = docs ? Object.keys(docs) : [];
    if (!requested.length && !have.length) return null;
    const s = this.summary_(requested, docs || {});
    s.files = have.length;
    if (s.status === 'none') { s.status = 'partial'; s.label = have.length + ' file' + (have.length > 1 ? 's' : ''); }
    return s;
  },

  docDto_(d) {
    return { docId: d.docId, fileName: d.fileName, mime: d.mime, link: d.link, uploadedAt: d.uploadedAt,
             status: d.status, remarks: d.remarks, reviewedBy: d.reviewedBy, reviewedAt: d.reviewedAt };
  },

  // ------------------------------------------------------------------ entity lookup
  /** HR side: key from the Pre-Screening list (access-checked). ensureRef creates an MJA reference if missing. */
  entityForStaff_(key, name, scope, ensureRef) {
    const e = Recruit.entity_(key, name, scope);
    e.ref = e.src === 'mja' ? e.t.str(e.row, 'Candidate ID') : e.id;
    if (!e.ref && ensureRef) {
      if (!e.t.has('Candidate ID')) throw new AppError('Master Job Application has no "Candidate ID" column. Run setupDatabase().', 500);
      e.ref = Screening.nextApplicationId_(e.t);
      e.t.update(e.t.rowNumber(e.ri), { 'Candidate ID': e.ref });
    }
    return e;
  },

  /** Candidate side: located by reference only (the token has already been verified) */
  locateByRef_(ref, src) {
    const t = Db.table(src === 'cand' ? 'CANDIDATES' : 'MJA');
    const ri = t.findIndex('Candidate ID', ref);
    if (ri < 0) throw new AppError('We could not find your application. Please contact HR.');
    return { src, t, ri, row: t.rows[ri], ref };
  },

  /** Recomputes the request state and writes Docs_Status (+ approval fields) on the person's row */
  writeState_(e, actorName) {
    const row = e.t.rows[e.ri];
    const requested = this.parseRequested_(e.t.str(row, 'Docs_Requested'));
    const sum = this.summary_(requested, this.index_(e.ref)[e.ref]);
    const ok = sum.status === 'approved';
    const patch = {
      Docs_Status: sum.label,
      Docs_Approved_By: ok ? (actorName || e.t.str(row, 'Docs_Approved_By')) : '',
      Docs_Approved_At: ok ? new Date() : ''
    };
    if (e.src === 'cand') patch.Document_Verified = ok ? 'Yes' : '';
    e.t.update(e.t.rowNumber(e.ri), patch, { ignoreMissing: true });
    return sum;
  },

  docRow_(dt, docId) {
    const m = String(docId || '').match(/^ROW(\d+)$/);
    if (m) {
      const ri = Number(m[1]) - dt.firstDataRow;
      return (ri >= 0 && dt.rows[ri]) ? ri : -1;
    }
    return dt.has('Doc_ID') ? dt.findIndex('Doc_ID', docId) : -1;
  },

  nextDocId_(dt) {
    let max = 0;
    dt.rows.forEach(r => {
      const m = dt.str(r, 'Doc_ID').match(/(\d+)\s*$/);
      if (m) max = Math.max(max, Number(m[1]));
    });
    return 'DOC-' + String(max + 1).padStart(5, '0');
  },

  /** Moves document rows to a new reference (MJA applicant → Candidate_Data ID). Call inside a lock. */
  rekey_(fromRef, toRef) {
    const dt = Db.tryTable('DOCS');
    if (!dt || !fromRef || fromRef === toRef) return 0;
    let n = 0;
    dt.rows.forEach((r, ri) => {
      if (dt.str(r, 'Candidate ID') === fromRef) { dt.update(dt.rowNumber(ri), { 'Candidate ID': toRef }); n++; }
    });
    return n;
  },

  uploadUrl_(ref, token) {
    return ScriptApp.getService().getUrl() + '?page=docs&ref=' + encodeURIComponent(ref) + '&token=' + token;
  },

  folderFor_(ref, name) {
    const id = Settings.str('FOLDER_CANDIDATE_DOCS') || Settings.str('FOLDER_ROOT');
    let root;
    try { root = DriveApp.getFolderById(id); }
    catch (e) { throw new AppError('Uploads are not available right now. Please contact HR.', 500); }
    const it = root.getFolders();
    while (it.hasNext()) {
      const f = it.next();
      const n = f.getName();
      if (n === ref || n.indexOf(ref + ' - ') === 0) return f;
    }
    return root.createFolder(ref + ' - ' + String(name || '').replace(/[\\/]/g, ' ').slice(0, 60));
  },

  // ------------------------------------------------------------------ HR: read
  get(p, ctx) {
    const e = this.entityForStaff_(p.key, p.name, Access.scope(ctx), false);
    const row = e.row;
    const requested = this.parseRequested_(e.t.str(row, 'Docs_Requested'));
    const docs = e.ref ? (this.index_(e.ref)[e.ref] || {}) : {};
    const list = requested.map(rq => Object.assign({ type: rq.name, required: rq.required, extra: false },
      docs[rq.name] ? this.docDto_(docs[rq.name]) : { status: '' }));
    Object.keys(docs).forEach(type => {
      if (!requested.some(r => r.name === type)) list.push(Object.assign({ type, required: false, extra: true }, this.docDto_(docs[type])));
    });
    return {
      ref: e.ref,
      name: e.t.str(row, 'Candidate_Name'),
      email: e.t.str(row, 'Candidate_email'),
      requested,
      docs: list,
      summary: this.summary_(requested, docs),
      catalog: this.catalog_(),
      requestedAt: Recruit.iso_(e.t.get(row, 'Docs_Requested_At')),
      requestedBy: e.t.str(row, 'Docs_Requested_By'),
      maxMb: this.maxMb_()
    };
  },

  // ------------------------------------------------------------------ HR: request / resend
  request(p, ctx) {
    const types = [];
    const seen = new Set();
    (Array.isArray(p.types) ? p.types : []).forEach(x => {
      const name = this.cleanType_(x && x.name);
      if (name && !seen.has(name)) { seen.add(name); types.push({ name, required: !!(x && x.required) }); }
    });
    if (!types.length) throw new AppError('Select at least one document to request.');
    if (types.length > 25) throw new AppError('Request at most 25 documents at a time.');
    const note = Recruit.clean_(p.note, 500);
    const scope = Access.scope(ctx);
    const now = new Date();

    const info = withLock_(() => {
      const e0 = Recruit.entity_(p.key, p.name, scope);
      if (e0.src === 'mja') {
        const b = Screening.bucket_(e0.t.str(e0.row, 'Status'));
        if (b === 'shortlisted') throw new AppError('This applicant is already shortlisted.');
        if (b === 'rejected') throw new AppError('This applicant was rejected. Move them back to the pool first.');
      }
      const email = e0.t.str(e0.row, 'Candidate_email');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError('This candidate has no valid email. Use Edit to add one first.');
      this.requireCols_(e0.t, ['Docs_Requested', 'Docs_Status']);

      const e = this.entityForStaff_(p.key, p.name, scope, true);
      e.t.update(e.t.rowNumber(e.ri), {
        Docs_Requested: this.formatRequested_(types), Docs_Requested_At: now, Docs_Requested_By: ctx.user.name
      }, { ignoreMissing: true });
      const sum = this.writeState_(e, '');
      return {
        ref: e.ref, src: e.src, email, sum,
        name: e.t.str(e.t.rows[e.ri], 'Candidate_Name'),
        docs: this.index_(e.ref)[e.ref] || {}
      };
    });

    const days = Settings.num('LINK_EXPIRY_DAYS', 7);
    const token = Tokens.issue('docs', info.ref, { src: info.src, by: ctx.user.name }, days);
    this.mailRequest_(info, types, note, this.uploadUrl_(info.ref, token), days, ctx.user);
    Audit.log(ctx.user, 'docs.request', info.ref, { types: this.formatRequested_(types), email: info.email });
    return { message: `Upload link sent to ${info.email}.`, summary: info.sum };
  },

  mailRequest_(info, types, note, link, days, user) {
    const company = Mailer.brand();
    const rows = types.map(t => {
      const d = info.docs[t.name];
      let st = 'Please upload', color = '#4f46e5';
      if (d && d.status === DOC_STATUS.APPROVED) { st = 'Verified'; color = '#059669'; }
      else if (d && d.status === DOC_STATUS.REUPLOAD) { st = 'Please upload again' + (d.remarks ? ': ' + d.remarks : ''); color = '#e11d48'; }
      else if (d) { st = 'Received, under review'; color = '#64748b'; }
      return '<tr><td style="padding:8px 14px;border-bottom:1px solid #eef2f7">' + esc_(t.name) +
        (t.required ? ' <span style="color:#e11d48">*</span>' : ' <span style="color:#94a3b8">(if available)</span>') +
        '</td><td style="padding:8px 14px;border-bottom:1px solid #eef2f7;font-weight:600;color:' + color + '">' + esc_(st) + '</td></tr>';
    }).join('');
    const reupload = types.some(t => info.docs[t.name] && info.docs[t.name].status === DOC_STATUS.REUPLOAD);

    const html = Mailer.layout(reupload ? 'Please re-upload some documents' : 'Documents required for your application',
      '<p>Dear ' + esc_(info.name) + ',</p>' +
      '<p>' + (reupload
        ? 'Thank you for sharing your documents. A few of them need to be uploaded again – the reasons are listed below.'
        : 'Thank you for your interest in ' + esc_(company) + '. To take your application forward, please upload the documents listed below.') + '</p>' +
      (note ? '<p style="background:#f8fafc;border-left:3px solid #4f46e5;padding:10px 14px;margin:16px 0">' + esc_(note) + '</p>' : '') +
      '<table style="width:100%;border-collapse:collapse;background:#f8fafc;border-radius:8px;margin:16px 0;font-size:14px">' + rows + '</table>' +
      '<p style="font-size:13px;color:#64748b">Accepted formats: PDF, JPG or PNG, up to ' + this.maxMb_() + ' MB per file. ' +
      'Clear phone photos are fine. <span style="color:#e11d48">*</span> marks a required document.</p>' +
      Mailer.button(link, 'Upload documents') +
      '<p style="font-size:12px;color:#64748b">This personal link is valid for ' + days + ' days. Do not share it. ' +
      'If the button does not work, copy this link into your browser:<br>' + esc_(link) + '</p>' +
      '<p>Regards,<br>' + esc_(user.name) + '<br>HR Team, ' + esc_(company) + '</p>');

    Mailer.send({
      to: info.email,
      subject: (reupload ? 'Action needed: re-upload documents – ' : 'Documents required – ') + company,
      html
    });
  },

  // ------------------------------------------------------------------ HR: approve / ask re-upload
  review(p, ctx) {
    const decision = p.decision === 'Approved' ? DOC_STATUS.APPROVED : p.decision === 'Re-upload' ? DOC_STATUS.REUPLOAD : '';
    if (!decision) throw new AppError('Invalid decision.');
    const remarks = Recruit.clean_(p.remarks, 500);
    if (decision === DOC_STATUS.REUPLOAD && !remarks) throw new AppError('Tell the candidate what is wrong with the document.');
    const ids = Array.from(new Set((Array.isArray(p.docIds) ? p.docIds : []).map(String))).slice(0, 50);
    if (!ids.length) throw new AppError('Select a document.');
    const scope = Access.scope(ctx);

    const res = withLock_(() => {
      const e = this.entityForStaff_(p.key, p.name, scope, false);
      if (!e.ref) throw new AppError('No documents were found for this candidate.', 404);
      Db.reset('DOCS');
      const dt = Db.table('DOCS');
      this.requireCols_(dt, ['Status', 'Review_Remarks', 'Reviewed_By', 'Reviewed_At']);
      const now = new Date();
      ids.forEach(id => {
        const ri = this.docRow_(dt, id);
        if (ri < 0) throw new AppError('Document ' + id + ' was not found. Refresh and try again.', 404);
        const r = dt.rows[ri];
        if (dt.str(r, 'Candidate ID') !== e.ref) throw new AppError('This document belongs to a different candidate.', 403);
        if ((dt.str(r, 'Status') || DOC_STATUS.PENDING) === DOC_STATUS.REPLACED) {
          throw new AppError('The candidate has uploaded a newer file. Refresh and review the new one.', 409);
        }
        dt.update(dt.rowNumber(ri), { Status: decision, Review_Remarks: remarks, Reviewed_By: ctx.user.name, Reviewed_At: now });
      });
      const sum = this.writeState_(e, ctx.user.name);
      return { sum, ref: e.ref, name: e.t.str(e.t.rows[e.ri], 'Candidate_Name') };
    });

    if (res.sum.status === 'approved') Tokens.revoke('docs', res.ref);
    Audit.log(ctx.user, 'docs.review', res.ref, { decision, docs: ids, remarks });
    Cache_.bump('dash');
    const n = ids.length;
    const message = res.sum.status === 'approved'
      ? `All documents of ${res.name} are verified.`
      : decision === DOC_STATUS.APPROVED
        ? `${n} document${n > 1 ? 's' : ''} approved.`
        : `Marked for re-upload. Send the link so ${res.name} can upload again.`;
    return { message, summary: res.sum };
  },

  // ------------------------------------------------------------------ HR: upload / replace a file, edit a record
  /**
   * HR uploads a file for a document type (a missing one, or a replacement of the current file).
   * The new file is saved as Approved (HR checked it); the previous file of that type is kept as "Replaced".
   * A type that was not requested is added to the request as optional, so it shows everywhere.
   */
  replace(p, ctx) {
    const type = this.cleanType_(p.type);
    if (!type) throw new AppError('Choose the document type.');
    const mime = String(p.mimeType || '');
    const ext = DOC_MIME[mime];
    if (!ext) throw new AppError('Upload a PDF, JPG or PNG file.');
    const b64 = String(p.data || '');
    if (!b64) throw new AppError('The file is empty.');
    const max = this.maxMb_();
    if (Math.floor(b64.length * 3 / 4) > max * 1024 * 1024) throw new AppError(`The file is larger than ${max} MB.`);
    const remarks = Recruit.clean_(p.remarks, 300);
    const scope = Access.scope(ctx);
    this.requireCols_(Db.table('DOCS'), ['Doc_ID', 'File_ID', 'Status', 'Review_Remarks', 'Reviewed_By', 'Reviewed_At']);

    // The candidate reference first (created for an applicant that has none yet)
    const first = withLock_(() => {
      const e = this.entityForStaff_(p.key, p.name, scope, true);
      return { ref: e.ref, name: e.t.str(e.row, 'Candidate_Name') };
    });

    // 1. Save the file in Drive (outside the lock: Drive calls are slow)
    let bytes;
    try { bytes = Utilities.base64Decode(b64); }
    catch (e) { throw new AppError('The file could not be read. Please try again.'); }
    const stamp = fmtDate_(new Date(), 'yyyyMMdd_HHmmss');
    const file = this.folderFor_(first.ref, first.name)
      .createFile(Utilities.newBlob(bytes, mime, first.ref + '_' + type.replace(/[^\w]+/g, '_') + '_' + stamp + '.' + ext));
    const original = Recruit.clean_(p.fileName, 120).replace(/[\\/]/g, '_') || file.getName();

    // 2. Record it; every earlier file of this type becomes "Replaced"
    const res = withLock_(() => {
      const e = this.entityForStaff_(p.key, p.name, scope, false);
      Db.reset('DOCS');
      const dt = Db.table('DOCS');
      let replaced = 0;
      dt.rows.forEach((r, ri) => {
        if (dt.str(r, 'Candidate ID') !== e.ref || dt.str(r, 'Document Type') !== type) return;
        if ((dt.str(r, 'Status') || DOC_STATUS.PENDING) === DOC_STATUS.REPLACED) return;
        dt.update(dt.rowNumber(ri), { Status: DOC_STATUS.REPLACED }); replaced++;
      });
      dt.append({
        Doc_ID: this.nextDocId_(dt), 'Candidate ID': e.ref, 'Candidate Name': first.name, 'Document Type': type,
        'File Name': original, 'File Link': file.getUrl(), File_ID: file.getId(), Mime_Type: mime,
        'Uploaded At': new Date(), Status: DOC_STATUS.APPROVED,
        Review_Remarks: remarks || (replaced ? 'File replaced by HR' : 'Uploaded by HR'), Reviewed_By: ctx.user.name, Reviewed_At: new Date()
      }, { presenceName: 'Candidate ID', ignoreMissing: true });
      this.addToRequest_(e, type);
      const sum = this.writeState_(e, ctx.user.name);
      return { sum, ref: e.ref, replaced };
    });
    if (res.sum.status === 'approved') Tokens.revoke('docs', res.ref);
    Audit.log(ctx.user, 'docs.replace', res.ref, { type, file: original, replaced: res.replaced });
    Cache_.bump('dash');
    return { message: `${type}: ${res.replaced ? 'file replaced' : 'file uploaded'}.`, summary: res.sum };
  },

  /** Adds a document type to the person's request (optional) when it is not there yet. Call inside a lock. */
  addToRequest_(e, type) {
    if (!e.t.has('Docs_Requested')) return;
    const list = this.parseRequested_(e.t.str(e.t.rows[e.ri], 'Docs_Requested'));
    if (list.some(x => x.name === type)) return;
    list.push({ name: type, required: false });
    e.t.update(e.t.rowNumber(e.ri), { Docs_Requested: this.formatRequested_(list) });
  },

  /** HR edits a record: the document type it is filed under and the HR note. The file itself is not changed. */
  edit(p, ctx) {
    const type = this.cleanType_(p.type);
    if (!type) throw new AppError('Choose the document type.');
    const remarks = Recruit.clean_(p.remarks, 500);
    const scope = Access.scope(ctx);
    const res = withLock_(() => {
      const e = this.entityForStaff_(p.key, p.name, scope, false);
      if (!e.ref) throw new AppError('No documents were found for this candidate.', 404);
      Db.reset('DOCS');
      const dt = Db.table('DOCS');
      const ri = this.docRow_(dt, p.docId);
      if (ri < 0) throw new AppError('Document not found. Refresh and try again.', 404);
      const r = dt.rows[ri];
      if (dt.str(r, 'Candidate ID') !== e.ref) throw new AppError('This document belongs to a different candidate.', 403);
      if ((dt.str(r, 'Status') || DOC_STATUS.PENDING) === DOC_STATUS.REPLACED) throw new AppError('A newer file exists for this document. Refresh and edit that one.', 409);
      const oldType = dt.str(r, 'Document Type');
      if (type !== oldType) {
        const clash = (this.index_(e.ref)[e.ref] || {})[type];
        if (clash) throw new AppError(`"${type}" already has a file. Use Replace on that document instead.`, 409);
        this.addToRequest_(e, type);
      }
      const status = dt.str(r, 'Status') || DOC_STATUS.PENDING;
      const patch = { 'Document Type': type };
      if (dt.has('Review_Remarks')) patch.Review_Remarks = remarks;
      if (status === DOC_STATUS.REUPLOAD && !remarks) throw new AppError('A re-upload request needs a note for the candidate.');
      dt.update(dt.rowNumber(ri), patch, { ignoreMissing: true });
      const sum = this.writeState_(e, ctx.user.name);
      return { sum, ref: e.ref, oldType };
    });
    Audit.log(ctx.user, 'docs.edit', res.ref, { docId: p.docId, from: res.oldType, to: type });
    Cache_.bump('dash');
    return { message: 'Document details saved.', summary: res.sum };
  },

  /** Returns the file content so HR can preview it without Drive permissions */
  file(p, ctx) {
    const e = this.entityForStaff_(p.key, p.name, Access.scope(ctx), false);
    const dt = Db.table('DOCS');
    const ri = this.docRow_(dt, p.docId);
    if (ri < 0) throw new AppError('Document not found.', 404);
    const r = dt.rows[ri];
    if (!e.ref || dt.str(r, 'Candidate ID') !== e.ref) throw new AppError('This document belongs to a different candidate.', 403);
    let fid = dt.str(r, 'File_ID');
    if (!fid) { const m = dt.str(r, 'File Link').match(/[-\w]{25,}/); fid = m ? m[0] : ''; }
    if (!fid) throw new AppError('This record has no file attached.');
    let f;
    try { f = DriveApp.getFileById(fid); }
    catch (err) { throw new AppError('The file could not be opened. It may have been deleted or moved.', 404); }
    if (f.getSize() > 20 * 1024 * 1024) throw new AppError('This file is too large to preview here. Use "Open in Drive".');
    const blob = f.getBlob();
    return { name: f.getName(), mime: blob.getContentType(), data: Utilities.base64Encode(blob.getBytes()), link: f.getUrl() };
  },

  // ------------------------------------------------------------------ candidate (public, token protected)
  /** Context for Public.html [Public_DocUpload] (called from doGet, never throws) */
  publicContext_(q) {
    try {
      const ref = String(q.ref || '').trim();
      if (!ref || !q.token) throw new AppError('This link is incomplete. Please open the full link from the email.');
      const data = Tokens.verify('docs', ref, q.token);
      return Object.assign({ ok: true, token: q.token }, this.publicState_(ref, data.src));
    } catch (e) {
      return { ok: false, error: e instanceof AppError ? e.message : 'This link could not be opened.', company: Settings.str('COMPANY_NAME', 'HEECPL') };
    }
  },

  /** Only what the candidate needs: no file links, no HR names */
  publicState_(ref, src) {
    const e = this.locateByRef_(ref, src);
    const row = e.t.rows[e.ri];
    const requested = this.parseRequested_(e.t.str(row, 'Docs_Requested'));
    const docs = this.index_(ref)[ref] || {};
    return {
      ref,
      company: Settings.str('COMPANY_NAME', 'HEECPL'),
      name: e.t.str(row, 'Candidate_Name'),
      items: requested.map(rq => {
        const d = docs[rq.name];
        return {
          type: rq.name, required: rq.required,
          status: d ? d.status : '', fileName: d ? d.fileName : '', uploadedAt: d ? d.uploadedAt : '',
          remarks: d && d.status === DOC_STATUS.REUPLOAD ? d.remarks : ''
        };
      }),
      summary: this.summary_(requested, docs),
      maxMb: this.maxMb_(),
      hrEmail: Settings.str('COMPANY_HR_EMAIL')
    };
  },

  upload(p) {
    const ref = String(p.ref || '').trim();
    const data = Tokens.verify('docs', ref, p.token);
    const type = this.cleanType_(p.type);
    const mime = String(p.mimeType || '');
    const ext = DOC_MIME[mime];
    if (!ext) throw new AppError('Upload a PDF, JPG or PNG file.');
    const b64 = String(p.data || '');
    if (!b64) throw new AppError('The file is empty.');
    const max = this.maxMb_();
    if (Math.floor(b64.length * 3 / 4) > max * 1024 * 1024) throw new AppError(`The file is larger than ${max} MB. Please upload a smaller file.`);
    this.requireCols_(Db.table('DOCS'), ['Doc_ID', 'File_ID', 'Status']);

    const st = this.publicState_(ref, data.src);
    const item = st.items.find(i => i.type === type);
    if (!item) throw new AppError('This document was not requested.');
    if (item.status === DOC_STATUS.APPROVED) throw new AppError('This document is already verified. No need to upload it again.');
    const count = Db.table('DOCS').rows.filter(r => String(r[Db.table('DOCS').idx('Candidate ID')]).trim() === ref).length;
    if (count >= 60) throw new AppError('Too many uploads on this link. Please contact HR.');

    // 1. Save the file in Drive (outside the lock: Drive calls are slow)
    let bytes;
    try { bytes = Utilities.base64Decode(b64); }
    catch (e) { throw new AppError('The file could not be read. Please try again.'); }
    const stamp = fmtDate_(new Date(), 'yyyyMMdd_HHmmss');
    const file = this.folderFor_(ref, st.name)
      .createFile(Utilities.newBlob(bytes, mime, ref + '_' + type.replace(/[^\w]+/g, '_') + '_' + stamp + '.' + ext));
    const original = Recruit.clean_(p.fileName, 120).replace(/[\\/]/g, '_') || file.getName();

    // 2. Record it; earlier un-approved uploads of the same type are marked "Replaced"
    withLock_(() => {
      Db.reset('DOCS');
      Db.reset(data.src === 'cand' ? 'CANDIDATES' : 'MJA');
      const dt = Db.table('DOCS');
      dt.rows.forEach((r, ri) => {
        if (dt.str(r, 'Candidate ID') !== ref || dt.str(r, 'Document Type') !== type) return;
        const s = dt.str(r, 'Status') || DOC_STATUS.PENDING;
        if (s !== DOC_STATUS.APPROVED && s !== DOC_STATUS.REPLACED) dt.update(dt.rowNumber(ri), { Status: DOC_STATUS.REPLACED });
      });
      dt.append({
        Doc_ID: this.nextDocId_(dt), 'Candidate ID': ref, 'Candidate Name': st.name, 'Document Type': type,
        'File Name': original, 'File Link': file.getUrl(), File_ID: file.getId(), Mime_Type: mime,
        'Uploaded At': new Date(), Status: DOC_STATUS.PENDING
      }, { presenceName: 'Candidate ID', ignoreMissing: true });
      this.writeState_(this.locateByRef_(ref, data.src), '');
    });

    Audit.log({ email: 'candidate:' + ref }, 'docs.upload', ref, type);
    Cache_.bump('dash');
    return Object.assign({ message: type + ' uploaded.' }, this.publicState_(ref, data.src));
  }
};


// ============================================================================
// E. ROUTES  (both are registered in allRoutes_() in Code.gs)
// ============================================================================
function routes_recruit_() {
  return {
    'recruit.profile':     { handler: (p, ctx) => Recruit.profile(p, ctx) },
    'prescreen.bootstrap': { handler: (p, ctx) => Screening.bootstrap(p, ctx) },
    'prescreen.editLoad':  { handler: (p, ctx) => Screening.editLoad(p, ctx) },
    'prescreen.update':    { handler: (p, ctx) => Screening.update(p, ctx) },
    'prescreen.addLoad':   { handler: (p, ctx) => Screening.addLoad(p, ctx) },
    'prescreen.add':       { handler: (p, ctx) => Screening.add(p, ctx) },
    'prescreen.shortlist': { handler: (p, ctx) => Screening.shortlist(p, ctx) },
    'prescreen.decide':    { handler: (p, ctx) => Screening.decide(p, ctx) },
    'prescreen.sendForm':  { handler: (p, ctx) => Screening.sendForm(p, ctx) },
    'calling.bootstrap':   { handler: (p, ctx) => Calling.bootstrap(p, ctx) },
    'calling.log':         { handler: (p, ctx) => Calling.log(p, ctx) },
    'calling.history':     { handler: (p, ctx) => Calling.history(p, ctx) },
    'iqtest.bootstrap':    { handler: (p, ctx) => IQTest.bootstrap(p, ctx) },
    'iqtest.send':         { handler: (p, ctx) => IQTest.send(p, ctx) },
    'iqtest.evaluate':     { handler: (p, ctx) => IQTest.evaluate(p, ctx) },
    'iqtest.reject':       { handler: (p, ctx) => IQTest.reject(p, ctx) },
    'assessment.bootstrap': { handler: (p, ctx) => Assessment.bootstrap(p, ctx) },
    'assessment.send':      { handler: (p, ctx) => Assessment.send(p, ctx) },
    'assessment.review':    { handler: (p, ctx) => Assessment.review(p, ctx) },
    'assessment.bypass':    { handler: (p, ctx) => Assessment.bypass(p, ctx) },
    'interview.bootstrap':  { handler: (p, ctx) => Interview.bootstrap(p, ctx) },
    'interview.schedule':   { handler: (p, ctx) => Interview.schedule(p, ctx) },
    'interview.cancel':     { handler: (p, ctx) => Interview.cancel(p, ctx) },
    'interview.decide':     { handler: (p, ctx) => Interview.decide(p, ctx) },
    'interview.skip':       { handler: (p, ctx) => Interview.skip(p, ctx) },
    'negotiation.bootstrap': { handler: (p, ctx) => Negotiation.bootstrap(p, ctx) },
    'negotiation.save':      { handler: (p, ctx) => Negotiation.save(p, ctx) },
    'negotiation.bypass':    { handler: (p, ctx) => Negotiation.bypass(p, ctx) },
    'negotiation.decline':   { handler: (p, ctx) => Negotiation.decline(p, ctx) },
    'decision.bootstrap':    { handler: (p, ctx) => Decision.bootstrap(p, ctx) },
    'decision.offer':        { handler: (p, ctx) => Decision.sendOffer(p, ctx) },
    'decision.decide':       { handler: (p, ctx) => Decision.decide(p, ctx) },
    'journey.list':          { handler: (p, ctx) => Journey.list(p, ctx) },
    'journey.detail':        { handler: (p, ctx) => Cache_.get('dash', 'jd|' + Access.scopeKey(ctx) + '|' + String(p.key) + '|' + String(p.name || ''), 300, () => Journey.detail(p, ctx)) },
    'journey.editLoad':      { handler: (p, ctx) => Journey.editLoad(p, ctx) },
    'journey.update':        { handler: (p, ctx) => Journey.update(p, ctx) }
  };
}

function routes_docs_() {
  return {
    'docs.get':     { handler: (p, ctx) => Docs.get(p, ctx) },
    'docs.request': { handler: (p, ctx) => Docs.request(p, ctx) },
    'docs.review':  { handler: (p, ctx) => Docs.review(p, ctx) },
    'docs.file':    { handler: (p, ctx) => Docs.file(p, ctx) },
    'docs.replace': { handler: (p, ctx) => Docs.replace(p, ctx) },
    'docs.edit':    { handler: (p, ctx) => Docs.edit(p, ctx) },
    'docs.upload':  { public: true, handler: p => Docs.upload(p) }
  };
}

/**
 * Run ONCE from the Apps Script editor (Run → migrateRounds).
 * Adds the missing round columns to Candidate_Data and switches ENABLED_STAGES to the new flow.
 */
function migrateRounds() {
  const def = SHEETS.CANDIDATES;
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(def.name);
  if (!sh) throw new Error('Sheet "' + def.name + '" was not found.');
  const wanted = [
    'HR_Schedule_Status', 'HR_Interview_Date', 'HR_Interview_Panel', 'HR_Panel_Emails', 'HR_Interview_Addresh',
    'HR_Interview_Link', 'HR_Schedule_Remarks', 'HR_Decision_Status', 'HR_Interview_Score', 'HR_Interview_Remarks', 'HR_Event_ID',
    'CEO_Schedule_Status', 'CEO_Interview_Date', 'CEO_Interview_Panel', 'CEO_Panel_Emails', 'CEO_Interview_Addresh',
    'CEO_Interview_Link', 'CEO_Schedule_Remarks', 'CEO_Decision_Status', 'CEO_Interview_Score', 'CEO_Interview_Remarks', 'CEO_Event_ID',
    'Final_Schedule_Status', 'Final_Interview_Date', 'Panel_Name', 'Final_Panel_Emails', 'Final_Interview_Addresh',
    'Final_Interview_Link', 'Final_Schedule_Remarks', 'Final_Interview_Status', 'Final_Interview_Remarks', 'Final_Event_ID',
    'Planned7', 'Actual7', 'Planned8', 'Actual8', 'Planned9', 'Actual9', 'Final_Offered_CTC'
  ];
  const hr = def.headerRow;
  const width = Math.max(sh.getLastColumn(), 1);
  const heads = sh.getRange(hr, 1, 1, width).getValues()[0].map(h => String(h).trim());
  let last = heads.length;
  while (last > 0 && !heads[last - 1]) last--;
  const have = new Set(heads.map(norm_).filter(Boolean));
  const need = wanted.filter(c => !have.has(norm_(c)));
  if (need.length) {
    const needCols = last + need.length;
    if (needCols > sh.getMaxColumns()) sh.insertColumnsAfter(sh.getMaxColumns(), needCols - sh.getMaxColumns());
    sh.getRange(hr, last + 1, 1, need.length).setValues([need]);
  }
  Settings.save('ENABLED_STAGES', 'calling,technical,management,final_round,decision', 'migration');
  Cache_.bump('dash');
  Logger.log((need.length ? 'Added ' + need.length + ' columns: ' + need.join(', ') : 'All columns already exist.') + ' ENABLED_STAGES updated.');
}

function fixSheetLabels() {
  const def = SHEETS.CANDIDATES;
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(def.name);
  const hr = def.headerRow;
  const heads = sh.getRange(hr, 1, 1, sh.getLastColumn()).getValues()[0].map(norm_);
  const G = [
    ['Planned4',  'STEP 1', 'Screening Round',            'HR',                  'HRMS › Recruitment › Screening',        '1 day after the application'],
    ['Planned5',  'STEP 2', 'Call Round',                 'HR',                  'HRMS › Recruitment › Call Round',       '1 day after the previous step'],
    ['Planned7',  'STEP 3', 'Technical Round',            'HR / Technical panel','HRMS › Recruitment › Technical Round',  '1 day after the previous step'],
    ['Planned8',  'STEP 4', 'Management Round',           'CEO / Management',    'HRMS › Recruitment › Management Round', '1 day after the previous step'],
    ['Planned9',  'STEP 5', 'Final Round',                'HR',                  'HRMS › Recruitment › Final Round',      '1 day after the previous step'],
    ['Planned10', 'STEP 6', 'Final Decision / Onboarding','HR',                  'HRMS › Recruitment › Final Decision',   'Before joining']
  ];
  G.forEach(g => {
    const c = heads.indexOf(norm_(g[0])) + 1;
    if (!c) { Logger.log('Column not found: ' + g[0]); return; }
    let r = 0;
    for (let i = 1; i < hr; i++) if (/^step/i.test(String(sh.getRange(i, c).getValue()).trim())) { r = i; break; }
    if (!r) { Logger.log('No STEP cell above ' + g[0] + ' (column ' + c + ')'); return; }
    sh.getRange(r, c, 5, 1).setValues([[g[1]], [g[2]], [g[3]], [g[4]], [g[5]]]);
    Logger.log(g[0] + ': labels written in rows ' + r + '-' + (r + 4));
  });
}


const OLD_ROUND_COLS = [
  'Planned6', 'Actual6', 'IQ_Test_Sent', 'IQ_Test_Sent_Actual_time', 'IQ_Test_Link', 'IQ_Test_Status', 'IQ_Score', 'IQ_Remarks', 'Timedelay6',
  'Assignment_Sent', 'Assignment_Sent_Actual_Time', 'Assignment_Due', 'Assignment_Link', 'Assignment_Type', 'Assignment_Status', 'Assignment_Score', 'Assignment_Remark',
  'Mid_Schedule_Status', 'Mid_Interview_Date', 'Mid_Interview_Panel', 'Mid_Interview_Addresh', 'Mid_Interview_Link', 'Mid_Schedule_Remarks',
  'Mid_Decision_Status', 'Mid_Interview_Remarks', 'Mid_Panel_Emails', 'Mid_Event_ID',
  'Company_Amount', 'Candidates_Amount', 'Negotiation_Amount', 'Negotiation_Remarks', 'Planned8.5', 'Actual8.5', 'Timedelay8.5'
];

function previewOldRoundColumns() { removeOldRoundColumns_(false); }
function deleteOldRoundColumns() { removeOldRoundColumns_(true); }

function removeOldRoundColumns_(doDelete) {
  const def = SHEETS.CANDIDATES;
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(def.name);
  if (!sh) throw new Error('Sheet "' + def.name + '" was not found.');
  const hr = def.headerRow;
  const heads = sh.getRange(hr, 1, 1, sh.getLastColumn()).getValues()[0].map(h => norm_(h));
  const found = [];
  OLD_ROUND_COLS.forEach(name => {
    const i = heads.indexOf(norm_(name));
    if (i >= 0) found.push({ name, col: i + 1 });
  });
  Logger.log('Found ' + found.length + ' old columns:\n' + found.map(f => f.name + ' (column ' + f.col + ')').join('\n'));
  if (!doDelete) { Logger.log('Preview only. Nothing was deleted.'); return; }
  if (!found.length) return;
  const backup = sh.copyTo(ss).setName(def.name + '_backup_' + fmtDate_(new Date(), 'yyyyMMdd_HHmm'));
  backup.hideSheet();
  found.sort((a, b) => b.col - a.col).forEach(f => sh.deleteColumn(f.col));
  Db.reset('CANDIDATES');
  Cache_.bump('dash');
  Logger.log('Deleted ' + found.length + ' columns. Backup tab: ' + backup.getName() + ' (hidden).');
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// SECTION: Letters  -  LETTERS (offer, joining, confirmation)
////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * ============================================================================
 *  HEECPL HRMS v2  —  Code.gs [Letters]   (TAB: ONBOARDING › Offer & appointment)
 * ============================================================================
 *  Offer letter and joining letter for a new hire, and the confirmation letter when the probation is over.
 *  Browser side: Index.html [Page_Onboarding] (LtUI)
 *
 *  Ways to get a letter to the candidate:
 *    1. CREATE   the browser makes the PDF on the company letterhead (Index.html [LetterMaker], with the
 *               letterhead pages and fonts of Assets.html [LetterAssets]) from the details checked here → saved in Drive
 *               (HR picks DuraGrace or Sanico; PREVIEW shows the same PDF before it is saved)
 *    2. UPLOAD   a file HR made outside (PDF, Word, JPG, PNG)
 *    3. DOWNLOAD the saved file from the screen
 *    4. EMAIL    the saved letter to the candidate as an attachment (HR gets a copy if COMPANY_HR_EMAIL is set)
 *
 *  Where it is saved (Candidate_Data columns, created by Onboarding.ensureColumns_ on its own):
 *    offer    → Offer_Attachment      (link)   sent flag: Offer_Letter_Issued
 *    joining  → Joining_Letter_Link   (link)   sent flag: Appointment Letter Over Mail
 *    confirmation → Confirmation_Letter_Link (link) sent flag: Confirmation_Letter_Sent
 *               (its date, title and signatory are kept in Letter_Terms → confirm)
 *    details  → Letter_Company, Letter_Address, Letter_Area, Offer_Ref_No, Salary_Breakup, Letter_Terms
 *               (typed once, reused next time; the columns are created by themselves)
 *
 *  Settings (Admin settings screen):
 *    LETTER_REF_PREFIX, LETTER_REF_START        DuraGrace offer letter number, e.g. HRD/DGI/2025-26/61
 *    LETTER_REF_PREFIX_SANICO                   Sanico offer letter number prefix (default HRD/SIDPL/)
 *    LETTER_SIGNATORY                           name printed under the signature
 *    FOLDER_OFFER_LETTERS                       Drive folder for the PDFs (kept private, not shared by link)
 *
 *  Salary rule (matches the Annexure A of the sample joining letter):
 *    Sub total A = the 5 monthly components added up.   Bonus (yearly) = one month of Sub total A.
 *    15 days paid leave (yearly) = half a month of Sub total A.   Total = A + B.
 *
 *  Letter format: copied point by point from the two approved samples
 *    offer letter   = DuraGrace sample (Times New Roman), joining letter = Sanico sample (Calibri),
 *    confirmation letter = "Confirmation of Employment" sample (Times New Roman), always on DuraGrace.
 *    Assets.html [LetterAssets] holds the blank letterhead pages taken from those samples, the signature
 *    pictures and the fonts (Tinos and Carlito: the same widths as Times New Roman and Calibri).
 * ============================================================================
 */

/** The two letterheads. HR picks one for each candidate. */
const LETTER_COMPANIES = {
  duragrace: {
    label: 'DuraGrace India Private Limited',
    legal: 'DuraGrace India Private Limited',
    short: 'DuraGrace India Pvt Ltd',
    family: 'DuraGrace',
    court: 'New Delhi',
    office: 'New Delhi',          // "Corporate Office" line in the letter emails
    refPrefix: 'HRD/DGI/'
  },
  sanico: {
    label: 'Sanico India Distributors Private Limited',
    legal: 'Sanico India Distributors Private Limited',
    short: 'Sanico India Distributors Pvt Ltd',
    family: 'Sanico',
    court: 'Kolkata',
    refPrefix: 'HRD/SIDPL/'
  }
};

/** Candidate_Data columns that keep what HR typed for the letters (added by addOnboardingColumns) */
const LETTER_DETAIL_COLS = ['Letter_Company', 'Letter_Address', 'Letter_Area', 'Offer_Ref_No', 'Salary_Breakup', 'Letter_Terms'];

const Letters = {
  KINDS: {
    offer:   { label: 'Offer letter',   linkCol: 'Offer_Attachment',    sentCol: 'Offer_Letter_Issued',          tag: 'Offer_Letter' },
    joining: { label: 'Joining letter', linkCol: 'Joining_Letter_Link', sentCol: 'Appointment Letter Over Mail', tag: 'Joining_Letter' },
    confirmation: { label: 'Confirmation letter', linkCol: 'Confirmation_Letter_Link', sentCol: 'Confirmation_Letter_Sent', tag: 'Confirmation_Letter' }
  },
  /** The confirmation letter is always a DuraGrace letter */
  CONFIRM_COMPANY: 'duragrace',
  /** Who signs the confirmation letter until HR types someone else (the last one typed is kept per company) */
  CONFIRM_SIGN: {
    duragrace: { name: '', title: 'HR Manager' }
  },
  MAX_FILE_MB: 10,
  MAX_PDF_MB: 5,
  NUMBER_WORDS: ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
    'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty',
    'twenty-one', 'twenty-two', 'twenty-three', 'twenty-four'],
  TITLES: ['Mr.', 'Ms.', 'Mrs.', 'Dr.'],
  SALARY_KEYS: ['BASIC', 'HRA', 'MEDICAL', 'PROF', 'PDA'],
  MIME: {
    '.pdf': 'application/pdf', '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png'
  },

  kind_(key) {
    const k = this.KINDS[String(key || '')];
    if (!k) throw new AppError('Choose the letter: offer, joining or confirmation.');
    return Object.assign({ key: String(key) }, k);
  },

  // ---------------------------------------------------------------- small helpers
  text_(v, max) {
    return String(v == null ? '' : v).replace(/\r/g, '').split('\n')
      .map(s => s.replace(/[\u0000-\u001f]/g, ' ').trim()).filter(Boolean).join('\n').slice(0, max || 300);
  },

  money_(n) { return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ','); },

  company_(key) {
    const c = LETTER_COMPANIES[String(key || '')];
    if (!c) throw new AppError('Choose the company for the letter.');
    return Object.assign({ key: String(key) }, c);
  },

  /** 21 → "st" */
  ordinal_(n) {
    const s = ['th', 'st', 'nd', 'rd'], v = n % 100;
    return s[(v - 20) % 10] || s[v] || s[0];
  },

  folder_() {
    try { return DriveApp.getFolderById(Settings.str('FOLDER_OFFER_LETTERS') || Settings.str('FOLDER_ROOT')); }
    catch (e) { throw new AppError('The letters folder (FOLDER_OFFER_LETTERS in Settings) could not be opened.', 500); }
  },

  fileName_(k, id, name, ext) {
    return id + '_' + k.tag + '_' + String(name || '').replace(/[^\w]+/g, '_') + '_' + fmtDate_(new Date(), 'yyyyMMdd_HHmm') + ext;
  },

  /** One line added to the HR notes of the new hire */
  log_(t, ri, text) {
    const out = {};
    if (!t.has('Letters_History')) return out;
    const old = t.str(t.rows[ri], 'Letters_History');
    out.Letters_History = ((old ? old + '\n' : '') + '[' + fmtDate_(new Date(), 'dd-MMM HH:mm') + '] ' + text).slice(-1900);
    return out;
  },

  /** Fresh row → patch from patchFn(entry) → light item for the screen */
  save_(id, scope, patchFn) {
    return withLock_(() => {
      const e = Onboarding.row_(id, scope);
      const patch = patchFn(e);
      e.t.update(e.t.rowNumber(e.ri), patch, { ignoreMissing: true });
      return Onboarding.dto_(e.t, e.t.rows[e.ri], {}, {});
    });
  },

  // ---------------------------------------------------------------- reference number (offer letter)
  /** "HRD/DGI/2026-27/" for the company's current financial year */
  refPrefix_(company) {
    const now = new Date();
    const y = Number(fmtDate_(now, 'yyyy')), m = Number(fmtDate_(now, 'M'));
    const fy = m >= 4 ? y : y - 1;
    const c = this.company_(company);
    const base = c.key === 'sanico' ? Settings.str('LETTER_REF_PREFIX_SANICO', c.refPrefix) : Settings.str('LETTER_REF_PREFIX', c.refPrefix);
    return base + fy + '-' + String((fy + 1) % 100).padStart(2, '0') + '/';
  },
  seqKey_(company) { return 'LREF_' + this.refPrefix_(company).replace(/[^\w]+/g, '_'); },
  seq_(company) {
    const v = PropertiesService.getScriptProperties().getProperty(this.seqKey_(company));
    if (v != null) return Number(v) || 0;
    return company === 'duragrace' ? Settings.num('LETTER_REF_START', 0) : 0;
  },
  nextRef_(company) { return this.refPrefix_(company) + (this.seq_(company) + 1); },
  bumpRef_(company, refNo) {
    if (refNo === this.nextRef_(company)) PropertiesService.getScriptProperties().setProperty(this.seqKey_(company), String(this.seq_(company) + 1));
  },

  // ---------------------------------------------------------------- salary (Annexure A)
  salary_(m) {
    const a = m.reduce((x, y) => x + y, 0);
    const bonusA = a, leaveA = Math.round(a / 2);
    const bonusM = Math.round(bonusA / 12), leaveM = Math.round(leaveA / 12);
    const o = {};
    this.SALARY_KEYS.forEach((k, i) => { o[k + '_M'] = this.money_(m[i]); o[k + '_A'] = this.money_(m[i] * 12); });
    o.SUBA_M = this.money_(a);                  o.SUBA_A = this.money_(a * 12);
    o.BONUS_M = this.money_(bonusM);            o.BONUS_A = this.money_(bonusA);
    o.LEAVE_M = this.money_(leaveM);            o.LEAVE_A = this.money_(leaveA);
    o.SUBB_M = this.money_(bonusM + leaveM);    o.SUBB_A = this.money_(bonusA + leaveA);
    o.TOTAL_M = this.money_(a + bonusM + leaveM);
    o.TOTAL_A = this.money_(a * 12 + bonusA + leaveA);
    return o;
  },

  // ---------------------------------------------------------------- form → placeholders (validated)
  data_(k, f, name) {
    if (k.key === 'confirmation') return this.confirmData_(f, name);
    const need = (v, msg) => { if (!v) throw new AppError(msg); return v; };
    const date = parseYmd_(f.date) || parseYmd_(fmtDate_(new Date(), 'yyyy-MM-dd'));
    const join = parseYmd_(f.joining);
    if (!join) throw new AppError('Pick the date of joining.');
    if (!this.TITLES.includes(f.title)) throw new AppError('Choose Mr., Ms., Mrs. or Dr.');
    const company = this.company_(f.company).key;
    const map = {
      REF_NO: this.text_(f.refNo, 60),
      DATE: fmtDate_(date, 'dd/MM/yyyy'),
      DATE_DOT: fmtDate_(date, 'dd.MM.yyyy'),
      TITLE: f.title,
      NAME: String(name || '').trim(),
      FIRST_NAME: String(name || '').trim().split(/\s+/)[0],
      ADDRESS: need(this.text_(f.address, 300), 'Enter the candidate\'s postal address.'),
      DESIGNATION: need(this.text_(f.designation, 120), 'Enter the designation.'),
      DEPARTMENT: need(this.text_(f.department, 120), 'Enter the department.'),
      LOCATION: need(this.text_(f.location, 120), 'Enter the place of posting.'),
      AREA: this.text_(f.area, 200),
      JOINING_DATE: fmtDate_(join, 'dd-MM-yyyy')
    };
    let salary = null;
    if (k.key === 'offer') need(map.REF_NO, 'Enter the reference number.');
    const probation = Math.round(Number(f.probation) || 6);
    if (probation < 1 || probation > 24) throw new AppError('The probation period must be 1 to 24 months.');
    const timing = this.text_(f.timing, 60) || '10 a.m. to 7 p.m.';
    const fieldVisits = f.fieldTerms ? (this.text_(f.fieldVisits, 20) || '7–8') : '';
    if (k.key === 'joining') {
      salary = (Array.isArray(f.salary) ? f.salary : []).slice(0, 5)
        .map(x => Math.round(Number(String(x == null ? '' : x).replace(/,/g, '')) || 0));
      while (salary.length < 5) salary.push(0);
      if (salary.some(x => x < 0 || x > 10000000)) throw new AppError('Check the salary amounts. They are monthly rupee amounts.');
      if (!(salary[0] > 0)) throw new AppError('Enter the monthly basic pay.');
      Object.assign(map, this.salary_(salary));
    }
    return { map, join, salary, company, probation, timing, fieldVisits };
  },

  /** Confirmation letter (after probation): form → checked details */
  confirmData_(f, name) {
    const need = (v, msg) => { if (!v) throw new AppError(msg); return v; };
    if (!this.TITLES.includes(f.title)) throw new AppError('Choose Mr., Ms., Mrs. or Dr.');
    const company = this.CONFIRM_COMPANY;
    const confirm = parseYmd_(f.confirmDate);
    if (!confirm) throw new AppError('Pick the confirmation date.');
    const probation = Math.round(Number(f.probation) || 6);
    if (probation < 1 || probation > 24) throw new AppError('The probation period must be 1 to 24 months.');
    const nm = String(name || '').trim();
    return {
      confirmation: true, company, probation, confirm, title: f.title,
      map: { TITLE: f.title, NAME: nm, FIRST_NAME: nm.split(/\s+/)[0],
        DESIGNATION: need(this.text_(f.designation, 120), 'Enter the designation.') },
      sign: { name: need(this.text_(f.signName, 80), 'Enter the name of the person who signs the letter.'),
        title: this.text_(f.signTitle, 80) }
    };
  },

  /** Signatory of the confirmation letter for a company: the last one used, else CONFIRM_SIGN */
  confirmSign_(company) {
    const def = this.CONFIRM_SIGN[company] || { name: '', title: '' };
    let s = null;
    try { s = JSON.parse(PropertiesService.getScriptProperties().getProperty('LCONF_SIGN_' + company) || 'null'); } catch (e) { s = null; }
    return {
      name: (s && s.name) || def.name || Settings.str('LETTER_SIGNATORY', ''),
      title: s && s.name ? (s.title || '') : def.title
    };
  },

  /** What the browser needs to draw the letter (Index.html [LetterMaker]) */
  letter_(d) {
    const m = d.map, c = this.company_(d.company);
    if (d.confirmation) {
      const day = Number(fmtDate_(d.confirm, 'd'));
      return {
        company: c.key,
        co: { legal: c.legal, short: c.short, family: c.family, court: c.court },
        title: m.TITLE, name: m.NAME, firstName: m.FIRST_NAME, designation: m.DESIGNATION,
        probation: d.probation, probationWords: this.NUMBER_WORDS[d.probation] || String(d.probation),
        confirmDate: day + this.ordinal_(day) + ' ' + fmtDate_(d.confirm, 'MMMM yyyy'),
        signName: d.sign.name, signTitle: d.sign.title
      };
    }
    const day = Number(fmtDate_(d.join, 'd'));
    const out = {
      company: c.key,
      co: { legal: c.legal, short: c.short, family: c.family, court: c.court },
      refNo: m.REF_NO, date: m.DATE, dateDot: m.DATE_DOT,
      title: m.TITLE, name: m.NAME, firstName: m.FIRST_NAME,
      address: m.ADDRESS.split('\n'),
      designation: m.DESIGNATION, department: m.DEPARTMENT, location: m.LOCATION, area: m.AREA,
      joining: m.JOINING_DATE, joinDay: String(day), joinSuffix: this.ordinal_(day), joinRest: fmtDate_(d.join, 'MMMM yyyy'),
      probation: d.probation, probationWords: this.NUMBER_WORDS[d.probation] || String(d.probation),
      timing: d.timing, fieldVisits: d.fieldVisits,
      signatory: Settings.str('LETTER_SIGNATORY', 'Harshit Jain') || 'Harshit Jain'
    };
    if (d.salary) {
      out.salary = {};
      ['BASIC', 'HRA', 'MEDICAL', 'PROF', 'PDA', 'SUBA', 'BONUS', 'LEAVE', 'SUBB', 'TOTAL'].forEach(k => {
        out.salary[k + '_M'] = m[k + '_M'];
        out.salary[k + '_A'] = m[k + '_A'];
      });
    }
    return out;
  },

  /** Letter details saved last time for this candidate (Candidate_Data columns) */
  saved_(t, row) {
    const g = c => (t.has(c) ? t.str(row, c) : '');
    let terms = {};
    try { terms = JSON.parse(g('Letter_Terms') || '{}') || {}; } catch (e) { terms = {}; }
    return { company: g('Letter_Company'), address: g('Letter_Address'), area: g('Letter_Area'), refNo: g('Offer_Ref_No'),
      salary: g('Salary_Breakup'), terms };
  },

  /** Columns to write after a letter was created (e = the candidate's fresh row: Letter_Terms keeps what is already in it) */
  detailsPatch_(k, d, e) {
    const terms = e ? this.saved_(e.t, e.t.rows[e.ri]).terms : {};
    if (k.key === 'confirmation') {
      terms.confirm = { date: fmtDate_(d.confirm, 'yyyy-MM-dd'), title: d.title, probation: d.probation,
        signName: d.sign.name, signTitle: d.sign.title };
      return { Letter_Terms: JSON.stringify(terms) };
    }
    const patch = { Joining_Date: d.join, Letter_Company: d.company, Letter_Address: d.map.ADDRESS, Letter_Area: d.map.AREA };
    if (k.key === 'offer') {
      patch.Offer_Ref_No = d.map.REF_NO;
      patch.Letter_Terms = JSON.stringify(Object.assign(terms, { probation: d.probation, timing: d.timing, fieldVisits: d.fieldVisits }));
    }
    if (k.key === 'joining') patch.Salary_Breakup = d.salary.join(',');
    return patch;
  },

  /** Makes sure the letter detail columns exist (created once, by themselves) */
  ensureColumns_() {
    const t = Db.tryTable('CANDIDATES');
    if (!t || LETTER_DETAIL_COLS.concat(['Confirmation_Letter_Link', 'Confirmation_Letter_Sent']).every(c => t.has(c))) return;
    withLock_(() => addOnboardingColumns());
    Db.reset('CANDIDATES');
  },

  // ---------------------------------------------------------------- 1. form defaults
  prepare(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const k = this.kind_(p.kind);
    const e = Onboarding.row_(id, Access.scope(ctx));
    const row = e.t.rows[e.ri];
    const it = Onboarding.dto_(e.t, row, Recruit.jobMap_(), Onboarding.locations_());
    const v = it.vals;
    const s = this.saved_(e.t, row);
    const company = LETTER_COMPANIES[s.company] ? s.company : 'duragrace';
    if (k.key === 'confirmation') {
      const c = s.terms.confirm || {};
      const probation = Number(c.probation || s.terms.probation) || 6;
      // Default date: joined on (or planned joining) + the probation months, else today
      let date = c.date || '';
      const joined = parseYmd_(v.Joined_On) || parseYmd_(v.Joining_Date);
      if (!date && joined) { const d = new Date(joined.getTime()); d.setMonth(d.getMonth() + probation); date = fmtDate_(d, 'yyyy-MM-dd'); }
      const co = this.CONFIRM_COMPANY;
      const sign = this.confirmSign_(co);
      return {
        companyLabel: LETTER_COMPANIES[co].label,
        titles: this.TITLES,
        fields: {
          company: co,
          title: c.title || '',
          designation: it.position,
          probation: String(probation),
          confirmDate: date || fmtDate_(new Date(), 'yyyy-MM-dd'),
          signName: c.signName || sign.name,
          signTitle: c.signName ? (c.signTitle || '') : sign.title
        }
      };
    }
    const sal = String(s.salary || '').split(',').map(x => { const n = Number(x.trim()); return n ? String(n) : ''; });
    while (sal.length < 5) sal.push('');
    const nextRefs = {};
    Object.keys(LETTER_COMPANIES).forEach(c => { nextRefs[c] = this.nextRef_(c); });
    const field = /sales|marketing/i.test(it.department + ' ' + it.position);
    return {
      companies: Object.keys(LETTER_COMPANIES).map(c => ({ key: c, label: LETTER_COMPANIES[c].label })),
      nextRefs,
      titles: this.TITLES,
      fields: {
        company,
        refNo: s.refNo || nextRefs[company],
        date: fmtDate_(new Date(), 'yyyy-MM-dd'),
        title: '',
        designation: it.position,
        department: it.department,
        location: it.location,
        joining: v.Joining_Date || '',
        area: s.area,
        address: s.address || e.t.str(row, 'Permanent_Location'),
        probation: String(s.terms.probation || 6),
        timing: s.terms.timing || '10 a.m. to 7 p.m.',
        fieldTerms: s.terms.fieldVisits !== undefined ? !!s.terms.fieldVisits : field,
        fieldVisits: s.terms.fieldVisits || '7–8',
        salary: sal.slice(0, 5)
      }
    };
  },

  // ---------------------------------------------------------------- checked details for the PDF (nothing is saved)
  preview(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const k = this.kind_(p.kind);
    const e = Onboarding.row_(id, Access.scope(ctx));
    const d = this.data_(k, p.fields || {}, e.t.str(e.t.rows[e.ri], 'Candidate_Name'));
    return { letter: this.letter_(d) };
  },

  /** Letterhead pages, signatures and fonts for Index.html [LetterMaker] (one JSON text, about 380 KB) */
  assets() {
    return { json: include('LetterAssets') };
  },

  // ---------------------------------------------------------------- 2. save the PDF made in the browser
  generate(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const k = this.kind_(p.kind);
    const b64 = String(p.pdf || '');
    if (!b64) throw new AppError('The letter PDF is missing. Click Create PDF again.');
    if (Math.floor(b64.length * 3 / 4) > this.MAX_PDF_MB * 1024 * 1024) throw new AppError(`The letter PDF is larger than ${this.MAX_PDF_MB} MB.`);
    const bytes = Utilities.base64Decode(b64);
    if (String.fromCharCode.apply(null, bytes.slice(0, 5).map(x => x & 255)) !== '%PDF-') throw new AppError('The letter file is not a PDF. Click Create PDF again.');
    this.ensureColumns_();
    const scope = Access.scope(ctx);
    const e = Onboarding.row_(id, scope);
    const name = e.t.str(e.t.rows[e.ri], 'Candidate_Name');
    const d = this.data_(k, p.fields || {}, name);
    const pdf = this.folder_().createFile(Utilities.newBlob(bytes, 'application/pdf', this.fileName_(k, id, name, '.pdf')));
    const url = pdf.getUrl();
    const item = this.save_(id, scope, e2 => {
      const patch = this.detailsPatch_(k, d, e2);
      patch[k.linkCol] = url;
      if (k.key === 'offer') this.bumpRef_(d.company, d.map.REF_NO);
      if (k.key === 'confirmation') PropertiesService.getScriptProperties().setProperty('LCONF_SIGN_' + d.company, JSON.stringify(d.sign));
      return Object.assign(patch, this.log_(e2.t, e2.ri, `${k.label} created by ${ctx.user.name} (${LETTER_COMPANIES[d.company].label}` +
        (k.key === 'offer' ? ', ' + d.map.REF_NO : '') + ')'));
    });
    Audit.log(ctx.user, 'letters.generate', id, { kind: k.key, company: d.company, ref: d.map.REF_NO });
    Cache_.bump('dash');
    return { url, item, message: `${k.label} created. Download or open it to check, then email it.` };
  },

  // ---------------------------------------------------------------- download the saved file
  download(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const k = this.kind_(p.kind);
    const e = Onboarding.row_(id, Access.scope(ctx));
    const url = e.t.has(k.linkCol) ? e.t.str(e.t.rows[e.ri], k.linkCol) : '';
    const fid = (url.match(/[-\w]{25,}/) || [])[0];
    if (!fid) throw new AppError(`Create or upload the ${k.label.toLowerCase()} first.`);
    let f;
    try { f = DriveApp.getFileById(fid); }
    catch (err) { throw new AppError('The saved letter could not be opened from Drive. Create or upload it again.', 500); }
    const blob = f.getBlob();
    return { name: f.getName(), mime: blob.getContentType(), b64: Utilities.base64Encode(blob.getBytes()) };
  },

  // ---------------------------------------------------------------- 3. upload a ready file
  upload(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const k = this.kind_(p.kind);
    const f = p.file || {};
    if (!f.data) throw new AppError('Choose a file to upload.');
    const ext = (String(f.name || '').match(/\.(pdf|docx?|jpe?g|png)$/i) || [''])[0].toLowerCase();
    if (!ext) throw new AppError('Upload a PDF, Word, JPG or PNG file.');
    const b64 = String(f.data);
    if (Math.floor(b64.length * 3 / 4) > this.MAX_FILE_MB * 1024 * 1024) throw new AppError(`The file is larger than ${this.MAX_FILE_MB} MB.`);
    this.ensureColumns_();
    const scope = Access.scope(ctx);
    const e = Onboarding.row_(id, scope);
    const name = e.t.str(e.t.rows[e.ri], 'Candidate_Name');
    const file = this.folder_().createFile(Utilities.newBlob(Utilities.base64Decode(b64), this.MIME[ext], this.fileName_(k, id, name, ext)));
    const url = file.getUrl();
    const item = this.save_(id, scope, e2 => {
      const patch = {};
      patch[k.linkCol] = url;
      return Object.assign(patch, this.log_(e2.t, e2.ri, `${k.label} file uploaded by ${ctx.user.name}`));
    });
    Audit.log(ctx.user, 'letters.upload', id, { kind: k.key, file: String(f.name || '').slice(0, 100) });
    Cache_.bump('dash');
    return { url, item, message: `${k.label} saved. Open it to check, then email it.` };
  },

  /**
   * A plain email (no branded card), used by the letter emails and the probation completion email:
   * the company logo on the right (or its name when COMPANY_LOGO_URL is empty), "Dear ...", "Greetings from ...",
   * the body, then the HR Department sign-off. co = a LETTER_COMPANIES entry (or null: COMPANY_NAME).
   */
  plainEmail_(co, name, bodyHtml) {
    const company = co ? co.legal : Mailer.brand();
    const top = Mailer.top(company);
    return '<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6;color:#222">' + top +
      '<p>Dear ' + esc_(name) + ',</p>' +
      '<p>Greetings from ' + esc_(company) + '!</p>' + bodyHtml +
      '<p>Best Regards,<br><b>HR Department</b><br>' + esc_(company) +
        (co && co.office ? '<br>Corporate Office: ' + esc_(co.office) : '') + '</p></div>';
  },

  // ---------------------------------------------------------------- 4. email the saved letter
  send(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const k = this.kind_(p.kind);
    const note = Recruit.clean_(p.note, 1000);
    const scope = Access.scope(ctx);
    const e = Onboarding.row_(id, scope);
    const row = e.t.rows[e.ri];
    const it = Onboarding.dto_(e.t, row, Recruit.jobMap_(), Onboarding.locations_());
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(it.email)) throw new AppError('This candidate has no valid email address.');
    const url = e.t.has(k.linkCol) ? e.t.str(row, k.linkCol) : '';
    const fid = (url.match(/[-\w]{25,}/) || [])[0];
    if (!fid) throw new AppError(`Create or upload the ${k.label.toLowerCase()} first.`);
    let blob;
    try { blob = DriveApp.getFileById(fid).getBlob(); }
    catch (err) { throw new AppError('The saved letter could not be opened from Drive. Upload it again.', 500); }

    const savedAll = this.saved_(e.t, row);
    const isConfirm = k.key === 'confirmation';
    const saved = LETTER_COMPANIES[isConfirm ? this.CONFIRM_COMPANY : savedAll.company];
    const company = saved ? saved.legal : Mailer.brand();
    const family = saved ? saved.family : Mailer.brand();
    const join = parseYmd_(it.vals.Joining_Date);
    const isOffer = k.key === 'offer';
    const letter = isOffer ? 'Offer Letter' : isConfirm ? 'Confirmation Letter' : 'Joining Letter';
    const dept = String(it.department || '').trim();
    const deptText = dept ? (/department$/i.test(dept) ? dept : dept + ' Department') : '';
    const rows = [['Company', company], ['Designation', it.position]];
    if (dept) rows.push(['Department', dept]);
    if (isConfirm) {
      const cd = parseYmd_((savedAll.terms.confirm || {}).date);
      if (cd) rows.push(['Confirmed with effect from', fmtDate_(cd, 'dd MMMM yyyy')]);
    } else {
      if (it.location) rows.push(['Work Location', it.location]);
      if (join) rows.push(['Date of Joining', fmtDate_(join, 'dd MMMM yyyy')]);
    }
    const list = '<ul style="margin-top:0">' + rows.map(([k2, v]) => '<li>' + esc_(k2) + ': ' + esc_(v || '-') + '</li>').join('') + '</ul>';
    const noteHtml = note ? '<p style="white-space:pre-wrap">' + esc_(note) + '</p>' : '';
    const body = isConfirm
      ? '<p>We are pleased to inform you that you have successfully completed your probation period, and your employment with ' +
          esc_(company) + ' is now confirmed.</p>' +
        '<p>Please find attached your official Confirmation Letter.</p>' +
        '<p style="margin-bottom:4px"><b>Your Confirmation Details:</b></p>' + list + noteHtml +
        '<p>Kindly review the confirmation letter carefully, sign it, and share the signed copy with us as acknowledgment of your confirmation.</p>' +
        '<p>Please feel free to contact us if you have any questions or require further clarification.</p>' +
        '<p>We look forward to your continued commitment and valuable contributions to our team.</p>'
      : '<p>We are pleased to inform you that you have been selected for the position of <b>' + esc_(it.position || '-') + '</b>' +
          (deptText ? ' in our ' + esc_(deptText) : '') + '.</p>' +
        '<p>We are delighted to welcome you to the ' + esc_(family) + ' family.</p>' +
        '<p>Please find attached your official ' + letter + ', which contains the details of your ' +
          (isOffer ? 'offer' : 'appointment') + ', designation, department, salary structure, and terms and conditions of employment.</p>' +
        '<p style="margin-bottom:4px"><b>Your ' + (isOffer ? 'Offer' : 'Joining') + ' Details:</b></p>' + list + noteHtml +
        '<p>Kindly review the ' + letter.toLowerCase() + ' carefully, sign each page, and share the signed copy with us as confirmation of your acceptance.</p>' +
        '<p>Please feel free to contact us if you have any questions or require further clarification.</p>' +
        '<p>We look forward to having you on board!</p>';
    const hrMail = Settings.str('COMPANY_HR_EMAIL');

    // the saved letter (PDF) is attached
    Mailer.send({
      to: it.email,
      cc: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(hrMail) ? hrMail : '',
      subject: letter + ' – ' + company + (it.position ? ' (' + it.position + ')' : ''),
      html: this.plainEmail_(saved, it.name, body),
      attachments: [blob]
    });

    const item = this.save_(id, scope, e2 => {
      const patch = {};
      patch[k.sentCol] = 'Yes';
      return Object.assign(patch, this.log_(e2.t, e2.ri, `${k.label} emailed to ${it.email} by ${ctx.user.name}` + (note ? ': ' + note : '')));
    });
    Audit.log(ctx.user, 'letters.send', id, { kind: k.key, to: it.email });
    Cache_.bump('dash');
    return { item, message: `${k.label} emailed to ${it.email}.` };
  }
};


// ============================================================================
// ROUTES  (registered in allRoutes_() in Code.gs)
// ============================================================================
function routes_letters_() {
  return {
    'letters.prepare':  { handler: (p, ctx) => Letters.prepare(p, ctx) },
    'letters.preview':  { handler: (p, ctx) => Letters.preview(p, ctx) },
    'letters.assets':   { handler: () => Letters.assets() },
    'letters.generate': { handler: (p, ctx) => Letters.generate(p, ctx) },
    'letters.download': { handler: (p, ctx) => Letters.download(p, ctx) },
    'letters.upload':   { handler: (p, ctx) => Letters.upload(p, ctx) },
    'letters.send':     { handler: (p, ctx) => Letters.send(p, ctx) }
  };
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// SECTION: Onboarding  -  TAB: ONBOARDING
////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * ============================================================================
 *  HEECPL HRMS v2  —  Code.gs [Onboarding]   (TAB: ONBOARDING)
 * ============================================================================
 *  Server side of the Onboarding tab. Browser side: Index.html [Page_Onboarding]
 *
 *  Who is here: every Candidate_Data row whose Final_Status is a "hired" status
 *  (Hired / Joined / Offer Accepted), within the user's access scope.
 *
 *  Each onboarding stage is a checklist of Candidate_Data columns (ONBOARDING_STAGES).
 *  Every change is saved at once. Item types:
 *    check     Yes / empty (old values such as "Received" or "Verified" also count as done)
 *    select    one of `options`; done when the value is in `done`
 *    date      a date; done when filled
 *    text, textarea, link   done when filled (link must start with http)
 *  Items marked optional are not counted in the progress.
 *
 *  Where a hire stands (bucket):
 *    dropped    Joining "Not joined", Trial "Failed" or Probation "Terminated"
 *    confirmed  Probation "Confirmed"
 *    joined     Joined_On filled or Joining "Joined"
 *    prejoin    everything else
 *
 *  Joining documents can also be collected online with the candidate upload link
 *  (the same document flow as Pre-Screening, see Code.gs [Recruitment] › Docs).
 *
 *  NEW: stage "Company items issued" (key: assets) records what the company hands over to a
 *  new hire: laptop, mouse, keyboard, phone, SIM, ID card, e-mail ID, uniform ... Each physical item
 *  is "Not required", "To be issued" or "Issued". New Candidate_Data columns are needed for it:
 *  run addOnboardingColumns() once from the Apps Script editor (or setupDatabase() if it reads
 *  ONBOARDING_STAGES).
 * ============================================================================
 */

/** Options used by every physical item in the "Company items issued" stage */
const ASSET_OPTIONS = ['Not required', 'To be issued', 'Issued'];
/** "Not required" counts as done: nothing is pending for that item */
const ASSET_DONE = ['Issued', 'Not required'];

const ONBOARDING_STAGES = [
  { key: 'docs', label: 'Joining documents', icon: '🪪', items: [
    { col: 'Aadhar Card', label: 'Aadhaar card' },
    { col: 'PAN Card', label: 'PAN card' },
    { col: 'Educational Certificates', label: 'Educational certificates' },
    { col: 'Experience Letters', label: 'Experience / relieving letters', optional: true },
    { col: 'Bank Details', label: 'Bank details (cancelled cheque or passbook)' },
    { col: 'Passport-size Photos', label: 'Passport-size photos' },
    { col: 'Address Proof', label: 'Address proof' }
  ] },
  { key: 'bgv', label: 'Background verification', icon: '🔎', items: [
    { col: 'BGV Exp Letter 1', label: 'Experience letter verified (last company)' },
    { col: 'BGV Salary Slip 1', label: 'Salary slips verified (last company)' },
    { col: 'BGV Exp Letter 2', label: 'Experience letter verified (earlier company)', optional: true },
    { col: 'BGV Salary Slip 2', label: 'Salary slips verified (earlier company)', optional: true }
  ] },
  { key: 'letters', label: 'Offer & appointment', icon: '📄', items: [
    { col: 'Offer_Letter_Issued', label: 'Offer letter issued' },
    { col: 'Offer_Attachment', label: 'Offer letter file (link)', type: 'link', optional: true },
    { col: 'Joining_Letter_Link', label: 'Joining letter file (link)', type: 'link', optional: true },
    { col: 'Appointment Letter Over Mail', label: 'Appointment letter sent by email' },
    { col: 'Letters_History', label: 'Letters history (who uploaded / emailed, and when)', type: 'textarea', optional: true }
  ] },
  { key: 'joining', label: 'Joining', icon: '🚪', items: [
    { col: 'Joining_Date', label: 'Planned joining date', type: 'date' },
    { col: 'Joining_Confirmation', label: 'Joining status', type: 'select',
      options: ['Confirmed by candidate', 'Postponed', 'Joined', 'Not joined'], done: ['Joined'] },
    { col: 'Joined_On', label: 'Actually joined on', type: 'date' }
  ] },
  { key: 'assets', label: 'Company items issued', icon: '💻', items: [
    { col: 'Asset_Laptop', label: 'Laptop', type: 'select', options: ASSET_OPTIONS, done: ASSET_DONE },
    { col: 'Asset_Laptop_Details', label: 'Laptop details (make, serial / asset tag)', type: 'text', optional: true },
    { col: 'Asset_Mouse', label: 'Mouse', type: 'select', options: ASSET_OPTIONS, done: ASSET_DONE, optional: true },
    { col: 'Asset_Keyboard', label: 'Keyboard', type: 'select', options: ASSET_OPTIONS, done: ASSET_DONE, optional: true },
    { col: 'Asset_Headset', label: 'Headset', type: 'select', options: ASSET_OPTIONS, done: ASSET_DONE, optional: true },
    { col: 'Asset_Bag', label: 'Laptop bag', type: 'select', options: ASSET_OPTIONS, done: ASSET_DONE, optional: true },
    { col: 'Asset_Mobile', label: 'Mobile phone', type: 'select', options: ASSET_OPTIONS, done: ASSET_DONE, optional: true },
    { col: 'Asset_SIM', label: 'SIM card', type: 'select', options: ASSET_OPTIONS, done: ASSET_DONE, optional: true },
    { col: 'Asset_ID_Card', label: 'ID card', type: 'select', options: ASSET_OPTIONS, done: ASSET_DONE },
    { col: 'Asset_Email_ID', label: 'Company e-mail ID created' },
    { col: 'Asset_Uniform', label: 'Uniform / safety kit', type: 'select', options: ASSET_OPTIONS, done: ASSET_DONE, optional: true },
    { col: 'Asset_Other', label: 'Other items (write what was given)', type: 'textarea', optional: true },
    { col: 'Assets_Issued_On', label: 'Items handed over on', type: 'date', optional: true },
    { col: 'Assets_Issued_By', label: 'Handed over by', type: 'text', optional: true }
  ] },
  { key: 'induction', label: 'Induction & payroll', icon: '🎓', items: [
    { col: 'HR_Induction_Status', label: 'HR induction done' },
    { col: 'UAN_Number', label: 'UAN / PF number', type: 'text', optional: true }
  ] },
  { key: 'trial', label: 'Trial period', icon: '⏱️', items: [
    { col: 'Trial_Period_Status', label: 'Trial period result', type: 'select',
      options: ['In progress', 'Passed', 'Extended', 'Failed'], done: ['Passed'] },
    { col: 'Trial_Period_Feedback', label: 'Trial period feedback', type: 'textarea', optional: true }
  ] },
  { key: 'probation', label: 'Probation & confirmation', icon: '🏁', items: [
    { col: 'Probation_Status', label: 'Probation result', type: 'select',
      options: ['On probation', 'Extended', 'Confirmed', 'Terminated'], done: ['Confirmed'] },
    { col: 'Probation_Review_Remarks', label: 'Probation review remarks', type: 'textarea', optional: true },
    { col: 'Confirmation_Letter_Link', label: 'Confirmation letter (link)', type: 'link' },
    { col: 'Confirmation_Letter_Sent', label: 'Confirmation letter sent by email', optional: true }
  ] }
];

/** Free-text HR notes and the log of reminders sent */
const ONBOARDING_NOTES_COL = 'Onboarding_Remarks';

/** Old sheet values that also mean "done" for a check item */
const OB_CHECK_DONE = /^(yes|y|done|received|verified|completed|complete|issued|sent|submitted|ok|clear|true|not required|n\/?a)$/i;

const Onboarding = {
  items_() { return ONBOARDING_STAGES.reduce((a, s) => a.concat(s.items.map(i => Object.assign({ stage: s.key }, i))), []); },

  item_(col) { return this.items_().find(i => i.col === col) || null; },

  /** Creates any missing onboarding columns by itself, so no warning or manual run is needed */
  ensureColumns_() {
    try {
      const t0 = Db.tryTable('CANDIDATES');
      if (!t0) return;
      const missing = this.items_().map(i => i.col).concat([ONBOARDING_NOTES_COL]).filter(c => !t0.has(c));
      if (!missing.length) return;
      withLock_(() => addOnboardingColumns());
      Db.reset('CANDIDATES');
    } catch (e) {
      Logger.log('ensureColumns_ failed: ' + e.message);
    }
  },

  /** Company items that are ticked (Issued) for one candidate. Use this in the Candidate journey. */
  issuedItems_(candidateId) {
    const t = Db.tryTable('CANDIDATES');
    if (!t) return [];
    const r = t.rows.find(x => t.str(x, 'Candidate ID') === String(candidateId));
    if (!r) return [];
    return this.assetItems_()
      .filter(i => t.has(i.col) && t.str(r, i.col) === 'Issued')
      .map(i => i.label);
  },

  isDone_(item, v) {
    const s = String(v == null ? '' : v).trim();
    if (!s) return false;
    const type = item.type || 'check';
    if (type === 'check') return OB_CHECK_DONE.test(s);
    if (type === 'select') return (item.done || []).includes(s);
    return true;
  },

  /** Value as the browser needs it: dates as yyyy-mm-dd, everything else as text */
  cell_(t, r, item) {
    if (!t.has(item.col)) return '';
    const v = t.get(r, item.col);
    if ((item.type === 'date') || v instanceof Date) {
      const d = toDate_(v);
      return d ? fmtDate_(d, 'yyyy-MM-dd') : '';
    }
    return String(v == null ? '' : v).trim();
  },

  bucket_(vals) {
    if (vals.Joining_Confirmation === 'Not joined' || vals.Trial_Period_Status === 'Failed' || vals.Probation_Status === 'Terminated') return 'dropped';
    if (vals.Probation_Status === 'Confirmed') return 'confirmed';
    if (vals.Joined_On || vals.Joining_Confirmation === 'Joined') return 'joined';
    return 'prejoin';
  },

  /** Physical items of the "Company items issued" stage that have a status (laptop, mouse, ...) */
  assetItems_() {
    return ONBOARDING_STAGES.find(s => s.key === 'assets').items.filter(i => i.type === 'select');
  },

  dto_(t, r, jobs, locs) {
    const req = t.str(r, 'Request_No');
    const job = jobs[req] || {};
    const vals = {};
    this.items_().forEach(i => { vals[i.col] = this.cell_(t, r, i); });
    const stages = ONBOARDING_STAGES.map(s => {
      const counted = s.items.filter(i => !i.optional);
      return { key: s.key, done: counted.filter(i => this.isDone_(i, vals[i.col])).length, total: counted.length };
    });
    const done = stages.reduce((a, s) => a + s.done, 0), total = stages.reduce((a, s) => a + s.total, 0);
    const assets = this.assetItems_();
    return {
      id: t.str(r, 'Candidate ID'),
      name: t.str(r, 'Candidate_Name'),
      email: t.str(r, 'Candidate_email'),
      phone: t.str(r, 'Candidate_Contact'),
      req,
      reqTitle: job.title || '',
      position: t.str(r, 'Designation') || job.title || '',
      department: t.str(r, 'Department') || job.department || '',
      location: locs[req] || t.str(r, 'Current_Location'),
      ctc: t.str(r, 'Offer_CTC'),
      hiredAt: Recruit.iso_(t.get(r, 'Actual10')),
      docsStatus: t.str(r, 'Docs_Status'),
      notes: t.has(ONBOARDING_NOTES_COL) ? t.str(r, ONBOARDING_NOTES_COL) : '',
      missing: this.items_().filter(i => !t.has(i.col)).map(i => i.col),
      vals,
      stages,
      // Short summary of company items for lists: names of what is issued / still to be issued
      assetsIssued: assets.filter(i => vals[i.col] === 'Issued').map(i => i.label),
      assetsPending: assets.filter(i => vals[i.col] === 'To be issued').map(i => i.label),
      progress: { done, total, pct: total ? Math.round((done / total) * 100) : 0 },
      bucket: this.bucket_(vals)
    };
  },

  /** Request_No → Work_Location from the requisition */
  locations_() {
    const out = {};
    const t = Db.tryTable('FMS');
    if (t && t.has('Work_Location')) t.rows.forEach(r => { const id = t.str(r, 'Request_No'); if (id) out[id] = t.str(r, 'Work_Location'); });
    return out;
  },

  bootstrap(p, ctx) {
    this.ensureColumns_();
    const scope = Access.scope(ctx);
    const jobs = Recruit.jobMap_();
    const locs = this.locations_();
    const today = fmtDate_(new Date(), 'yyyy-MM-dd');
    const items = [];
    const t = Db.tryTable('CANDIDATES');
    if (t) {
      t.rows.forEach(r => {
        if (!t.str(r, 'Candidate ID') || !isRealName_(t.str(r, 'Candidate_Name'))) return;
        if (!STATUS.HIRED.includes(t.str(r, 'Final_Status'))) return;
        if (!Access.canSeeReq(scope, t.str(r, 'Request_No'))) return;
        items.push(this.dto_(t, r, jobs, locs));
      });
    }
    const stats = { joiningToday: 0, joinedToday: 0, itemsPending: 0 };
    items.forEach(i => {
      if (i.vals.Joining_Date === today && i.bucket === 'prejoin') stats.joiningToday++;
      if (i.vals.Joined_On === today) stats.joinedToday++;
      if (i.assetsPending.length && i.bucket !== 'dropped') stats.itemsPending++;
    });
    items.sort((a, b) => (a.vals.Joining_Date || '9999').localeCompare(b.vals.Joining_Date || '9999'));
    return {
      items,
      today,
      stats,
      stages: ONBOARDING_STAGES,
      notesCol: ONBOARDING_NOTES_COL,
      missingCols: items.length ? items[0].missing : this.items_().filter(i => t && !t.has(i.col)).map(i => i.col)
    };
  },

  /** Hired candidate's row, access-checked */
  row_(id, scope) {
    Db.reset('CANDIDATES');
    const t = Db.table('CANDIDATES');
    const ri = Recruit.candRow_(t, id, scope);
    if (!STATUS.HIRED.includes(t.str(t.rows[ri], 'Final_Status'))) {
      throw new AppError('This candidate is not marked as hired, so onboarding is not open for them.');
    }
    return { t, ri };
  },

  /** Cleans one value for its item type ('' clears it) */
  value_(item, raw) {
    const v = Recruit.clean_(raw, item.type === 'textarea' ? 2000 : 500);
    if (!v) return '';
    switch (item.type || 'check') {
      case 'check': return 'Yes';
      case 'select':
        if (!(item.options || []).includes(v)) throw new AppError(`Choose a valid value for "${item.label || item.col}".`);
        return v;
      case 'date': {
        const d = parseYmd_(v);
        if (!d) throw new AppError(`Enter a valid date for "${item.label || item.col}".`);
        return d;
      }
      case 'link':
        if (!/^https?:\/\/\S+$/i.test(v)) throw new AppError('A link must start with http:// or https://');
        return v;
      default: return v;
    }
  },

  update(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const col = String(p.col || '');
    const isNotes = col === ONBOARDING_NOTES_COL;
    const item = isNotes ? { col, type: 'textarea', label: 'HR notes' } : this.item_(col);
    if (!item) throw new AppError('This field cannot be changed here.');
    const value = this.value_(item, p.value);
    const scope = Access.scope(ctx);

    const out = withLock_(() => {
      const e = this.row_(id, scope);
      const t = e.t;
      if (!t.has(col)) throw new AppError(`Candidate_Data has no "${col}" column. Run addOnboardingColumns() (or setupDatabase()) from the Apps Script editor.`, 500);
      const patch = {};
      patch[col] = value;
      // Joining status and joined date keep each other in step
      const today = parseYmd_(fmtDate_(new Date(), 'yyyy-MM-dd'));
      if (col === 'Joining_Confirmation' && value === 'Joined' && t.has('Joined_On') && !t.str(t.rows[e.ri], 'Joined_On')) patch.Joined_On = today;
      if (col === 'Joined_On' && value && t.has('Joining_Confirmation') && t.str(t.rows[e.ri], 'Joining_Confirmation') !== 'Joined') patch.Joining_Confirmation = 'Joined';
      // First item marked "Issued": note the hand-over date and who did it (can still be edited by hand)
      if (item.stage === 'assets' && value === 'Issued') {
        if (t.has('Assets_Issued_On') && !t.str(t.rows[e.ri], 'Assets_Issued_On')) patch.Assets_Issued_On = today;
        if (t.has('Assets_Issued_By') && !t.str(t.rows[e.ri], 'Assets_Issued_By')) patch.Assets_Issued_By = ctx.user.name;
      }
      t.update(t.rowNumber(e.ri), patch, { ignoreMissing: true });
      return this.dto_(t, t.rows[e.ri], {}, {});   // light reply: the screen already has job and location
    });

    const shown = value instanceof Date ? fmtDate_(value, 'dd-MMM-yyyy') : value;
    Audit.log(ctx.user, 'onboarding.update', id, { col, value: String(shown).slice(0, 200) });
    Cache_.bump('dash');
    return { item: out, message: '' };   // result emails go only with the Send email button (sendStatus)
  },

  /** Several items in one call: one sheet read, one write */
  updateMany(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const list = (Array.isArray(p.changes) ? p.changes : []).slice(0, 30);
    if (!list.length) throw new AppError('Nothing to save.');
    const scope = Access.scope(ctx);
    const out = withLock_(() => {
      const e = this.row_(id, scope);
      const t = e.t;
      const row = t.rows[e.ri];
      const today = parseYmd_(fmtDate_(new Date(), 'yyyy-MM-dd'));
      const patch = {};
      list.forEach(ch => {
        const col = String(ch.col || '');
        const item = col === ONBOARDING_NOTES_COL ? { col, type: 'textarea', label: 'HR notes' } : this.item_(col);
        if (!item) throw new AppError('This field cannot be changed here.');
        if (!t.has(col)) throw new AppError(`Candidate_Data has no "${col}" column.`, 500);
        const value = this.value_(item, ch.value);
        patch[col] = value;
        if (item.stage === 'assets' && value === 'Issued') {
          if (t.has('Assets_Issued_On') && !t.str(row, 'Assets_Issued_On')) patch.Assets_Issued_On = today;
          if (t.has('Assets_Issued_By') && !t.str(row, 'Assets_Issued_By')) patch.Assets_Issued_By = ctx.user.name;
        }
      });
      t.update(t.rowNumber(e.ri), patch, { ignoreMissing: true });
      return this.dto_(t, t.rows[e.ri], {}, {});
    });
    Audit.log(ctx.user, 'onboarding.update', id, { cols: list.map(c => c.col).join(',').slice(0, 200) });
    Cache_.bump('dash');
    return { item: out, message: '' };
  },

  /**
   * Emails for a trial / probation result. Nothing goes by itself when the result changes: HR presses the
   * "Send email" button under the result (sendStatus), as often as needed.
   * subject / body get the company name; the body is HTML (the company name is escaped by the caller).
   */
  STATUS_MAILS: {
    Trial_Period_Status: {
      Passed: { what: 'Trial period passed', subject: c => 'Your trial period is completed – ' + c,
        body: c => '<p>Congratulations! We are pleased to inform you that you have successfully completed your trial period with ' + c + '.</p>' +
          '<p>We appreciate your efforts and look forward to your continued good performance and valuable contributions to our team.</p>' },
      Extended: { what: 'Trial period extended', subject: c => 'Your trial period has been extended – ' + c,
        body: c => '<p>This is to inform you that, after review, your trial period with ' + c + ' has been extended.</p>' +
          '<p>Your reporting manager or the HR department will share the details and the next review date with you. ' +
          'We look forward to seeing your continued progress.</p>' }
    },
    Probation_Status: {
      Extended: { what: 'Probation extended', subject: c => 'Your probation period has been extended – ' + c,
        body: c => '<p>This is to inform you that, after review, your probation period with ' + c + ' has been extended.</p>' +
          '<p>Your reporting manager or the HR department will share the details and the next review date with you. ' +
          'We look forward to seeing your continued progress.</p>' },
      Confirmed: { what: 'Probation completion', subject: c => 'Your probation is completed – ' + c,
        body: c => '<p>Congratulations! We are pleased to inform you that you have successfully completed your probation period, ' +
          'and your employment with ' + c + ' is now confirmed.</p>' +
          '<p>Your confirmation letter will be shared with you separately.</p>' +
          '<p>We wish you continued success with us and look forward to your valuable contributions to our team.</p>' }
    }
  },

  /** "Send email" button under the trial / probation result: the email for the current result */
  sendStatus(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const col = String(p.col || '');
    if (!this.STATUS_MAILS[col]) throw new AppError('This result has no email.');
    const e = this.row_(id, Access.scope(ctx));
    const value = e.t.str(e.t.rows[e.ri], col);
    if (!this.STATUS_MAILS[col][value]) {
      throw new AppError(`There is no email for "${value || 'no result'}". Emails go for: ${Object.keys(this.STATUS_MAILS[col]).join(', ')}.`);
    }
    const out = {};
    const message = this.mailStatus_(out, id, ctx, [{ col, value }]);
    return { message, notes: out.notes };
  },

  /** Sends the result emails [{ col, value }]; returns the text to show on screen */
  mailStatus_(out, id, ctx, changes) {
    const todo = (changes || []).filter(c => this.STATUS_MAILS[c.col] && this.STATUS_MAILS[c.col][c.value]);
    if (!todo.length) return '';
    try {
      const scope = Access.scope(ctx);
      const e = this.row_(id, scope);
      const t = e.t, r = t.rows[e.ri];
      const to = t.str(r, 'Candidate_email');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return 'No email was sent: the email address is missing or invalid.';
      const name = t.str(r, 'Candidate_Name');
      // Same plain format as the letter emails, from DuraGrace like the confirmation letter
      const co = LETTER_COMPANIES[Letters.CONFIRM_COMPANY];
      const company = co.legal;
      let notes = t.has(ONBOARDING_NOTES_COL) ? t.str(r, ONBOARDING_NOTES_COL) : '';
      const sent = [];
      todo.forEach(c => {
        const m = this.STATUS_MAILS[c.col][c.value];
        Mailer.send({ to, subject: m.subject(company), html: Letters.plainEmail_(co, name, m.body(esc_(company))) });
        notes = ((notes ? notes + '\n' : '') + `[${fmtDate_(new Date(), 'dd-MMM HH:mm')}] ${m.what} email sent to ${to}`).slice(-40000);
        Audit.log(ctx.user, 'onboarding.statusMail', id, c.col + '=' + c.value + ' → ' + to);
        sent.push(m.what.toLowerCase());
      });
      if (t.has(ONBOARDING_NOTES_COL)) {
        t.update(t.rowNumber(e.ri), { [ONBOARDING_NOTES_COL]: notes }, { ignoreMissing: true });
        out.notes = notes;
      }
      return 'Email sent to ' + to + ' (' + sent.join(', ') + ').';
    } catch (err) {
      console.error('Status mail failed: ' + err);
      return 'The email could not be sent. Try again.';
    }
  },

  /** Joining reminder to the new hire: date, place, the documents still to bring, and the items we will hand over */
  remind(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const note = Recruit.clean_(p.note, 1000);
    const scope = Access.scope(ctx);
    const e = this.row_(id, scope);
    const it = this.dto_(e.t, e.t.rows[e.ri], Recruit.jobMap_(), this.locations_());
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(it.email)) throw new AppError('This candidate has no valid email address.');
    const docs = ONBOARDING_STAGES[0].items.filter(i => !this.isDone_(i, it.vals[i.col])).map(i => i.label || i.col);
    const company = Mailer.brand();
    const join = parseYmd_(it.vals.Joining_Date);
    const rows = [['Position', it.position], ['Joining date', join ? fmtDate_(join, 'EEEE, dd MMM yyyy') : 'We will confirm it with you']];
    if (it.location) rows.push(['Work location', it.location]);
    const address = Settings.str('COMPANY_ADDRESS');
    if (address) rows.push(['Report at', address]);

    Mailer.send({
      to: it.email,
      subject: 'Your joining at ' + company + (join ? ' on ' + fmtDate_(join, 'dd MMM') : ''),
      html: Mailer.layout('We are looking forward to your joining',
        '<p>Dear ' + esc_(it.name) + ',</p><p>This is a reminder about your joining with ' + esc_(company) + '.</p>' +
        Mailer.details(rows) +
        (docs.length ? '<p><b>Please bring these documents</b> (originals and one photocopy):</p><ul>' +
          docs.map(d => '<li>' + esc_(d) + '</li>').join('') + '</ul>' : '') +
        (it.assetsPending.length ? '<p><b>On your joining day we will hand over:</b></p><ul>' +
          it.assetsPending.map(d => '<li>' + esc_(d) + '</li>').join('') + '</ul>' : '') +
        (note ? '<p style="background:#f8fafc;border-left:3px solid #d4691a;padding:10px 14px;margin:16px 0;white-space:pre-wrap">' + esc_(note) + '</p>' : '') +
        '<p>If anything changes, please reply to this email.</p>' +
        '<p>Regards,<br>' + esc_(ctx.user.name) + '<br>HR Team, ' + esc_(company) + '</p>')
    });

    withLock_(() => {
      const e2 = this.row_(id, scope);
      if (!e2.t.has(ONBOARDING_NOTES_COL)) return;
      const old = e2.t.str(e2.t.rows[e2.ri], ONBOARDING_NOTES_COL);
      const line = `[${fmtDate_(new Date(), 'dd-MMM HH:mm')}] Joining reminder sent by ${ctx.user.name}` + (note ? ': ' + note : '');
      e2.t.update(e2.t.rowNumber(e2.ri), { [ONBOARDING_NOTES_COL]: ((old ? old + '\n' : '') + line).slice(-40000) }, { ignoreMissing: true });
    });
    Audit.log(ctx.user, 'onboarding.remind', id, it.email);
    return { message: `Joining reminder sent to ${it.email}.` };
  }
};


// ============================================================================
// ROUTES  (registered in allRoutes_() in Code.gs)
// ============================================================================
function routes_onboarding_() {
  return {
    'onboarding.bootstrap': { handler: (p, ctx) => Onboarding.bootstrap(p, ctx) },
    'onboarding.update':    { handler: (p, ctx) => Onboarding.update(p, ctx) },
    'onboarding.updateMany': { handler: (p, ctx) => Onboarding.updateMany(p, ctx) },
    'onboarding.remind':    { handler: (p, ctx) => Onboarding.remind(p, ctx) },
    'onboarding.statusMail': { handler: (p, ctx) => Onboarding.sendStatus(p, ctx) }
  };
}


// ============================================================================
// ONE-TIME SETUP: new Candidate_Data columns
// ============================================================================
/**
 * Run ONCE from the Apps Script editor (choose "addOnboardingColumns" in the function list, then Run).
 * Adds every onboarding column that is missing from the header row of Candidate_Data, to the right of
 * the last used column. Existing columns and data are never touched. Safe to run again.
 * You may delete this function afterwards.
 */
function addOnboardingColumns() {
  const def = SHEETS.CANDIDATES;
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(def.name);
  if (!sh) throw new Error('Sheet "' + def.name + '" was not found.');
  const hr = def.headerRow;
  const width = Math.max(sh.getLastColumn(), 1);
  const heads = sh.getRange(hr, 1, 1, width).getValues()[0].map(h => String(h).trim());
  let last = heads.length;
  while (last > 0 && !heads[last - 1]) last--;
  const have = new Set(heads.map(norm_).filter(Boolean));
  const wanted = Onboarding.items_().map(i => i.col).concat([ONBOARDING_NOTES_COL])
    .concat(typeof LETTER_DETAIL_COLS !== 'undefined' ? LETTER_DETAIL_COLS : []);   // letter details (Code.gs [Letters])
  const need = wanted.filter(c => !have.has(norm_(c)));
  if (need.length) {
    const needCols = last + need.length;
    if (needCols > sh.getMaxColumns()) sh.insertColumnsAfter(sh.getMaxColumns(), needCols - sh.getMaxColumns());
    sh.getRange(hr, last + 1, 1, need.length).setValues([need]);
  }
  Logger.log(need.length ? 'Added ' + need.length + ' columns: ' + need.join(', ') : 'All onboarding columns already exist.');
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// SECTION: Exit  -  TAB: EXIT PROCESS
////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * HEECPL HRMS v2 — Code.gs [Exit]   (TAB: EXIT PROCESS)
 * Browser side: Index.html [Page_Exit]
 *
 * One row per exit in sheet "Exit_Process" (created automatically).
 * NOC (No Objection Certificate) is kept department-wise as JSON in the NOC_Data column.
 * Departments come from the setting NOC_DEPARTMENTS.
 *
 * Exit interview form: HR emails the employee a personal link (Public.html [Public_ExitForm], ?page=exitform).
 * The answers are kept as JSON in Interview_Data, and one readable row per form goes to the sheet "Exit_Interview"
 * (created by the first form, one column per question). HR reads them on the Exit Process page.
 */
const EXIT_INTERVIEW_SHEET = 'Exit_Interview';
const EXIT_COLS = ['Exit_ID', 'Candidate_ID', 'Employee_Name', 'Designation', 'Department', 'Joining_Date',
  'Resignation_Date', 'Last_Working_Day', 'Exit_Reason', 'Status', 'NOC_Data', 'Remarks', 'Created_By', 'Created_At', 'Employee_Email',
  'Interview_Status', 'Interview_Sent_At', 'Interview_Sent_By', 'Interview_At', 'Interview_Data',
  'Interview_Conducted_By', 'Interview_Conducted_At'];

/**
 * The exit interview form (same questions and numbers as the paper form). Used by the public page to draw it,
 * by the server to check the answers, and by the HR page to show them.
 *   type: choice (one option) | checks (several) | yesno | scale (1-5) | text | heading (starts a section: title, text)
 *   note: an extra text box under the question (always shown, like the blank lines of the paper form).
 *   requiredIf: the question must be answered only after that answer.
 */
const EXIT_FORM = [
  { type: 'heading', title: 'Your decision to leave' },
  { key: 'decided', num: '1', type: 'choice', required: true,
    q: 'At approximately what point in time did you begin making your decision to resign?',
    options: ['6-9 months ago', '3-5 months ago', '1-2 months ago', 'Other'],
    note: { key: 'decidedOther', label: 'Other (please specify)' } },
  { key: 'reasons', num: '2', type: 'checks', required: true,
    q: 'Please indicate the reason(s) below which contributed to your decision to resign your current position.',
    options: ['Salary', 'Family responsibilities', 'Job advancement', 'Dissatisfied with management', 'Personal',
      'Dissatisfied with seniors / colleagues', 'Academics', 'Job eliminated', 'Relocation', 'Benefits', 'Health / retirement', 'Other (please explain)'],
    note: { key: 'reasonsNote', label: 'Please explain' } },
  { key: 'event', num: '3', type: 'yesno', required: true,
    q: 'Was there a specific event or issue that prompted your resignation?',
    note: { key: 'eventNote', label: 'If yes, please briefly explain' } },
  { key: 'discussed', num: '', type: 'yesno', requiredIf: { key: 'event', value: 'Yes' },
    q: 'If yes, did you discuss this matter with your senior / manager?',
    note: { key: 'discussedNote', label: 'Comment' } },
  { type: 'heading', title: 'Ratings', text: 'On a scale of 1 to 5, with "1" being poor and "5" being outstanding, please rate the following:' },
  { key: 'training', num: '4', type: 'scale', required: true, q: 'Quantity and quality of training received for your position(s) here.' },
  { key: 'seniors', num: '5', type: 'scale', required: true, q: 'Working relationship with your current senior / management.' },
  { key: 'colleagues', num: '6', type: 'scale', required: true, q: 'Working relationship with fellow employees.' },
  { key: 'salary', num: '7', type: 'scale', required: true, q: 'Salary for your position.' },
  { key: 'benefits', num: '8', type: 'scale', required: true, q: 'Employee benefits package.',
    note: { key: 'benefitsNote', label: 'Please offer any comments or suggestions for improvement related to the benefits package.' } },
  { key: 'workload', num: '9', type: 'scale', required: true, q: 'Overall workload for your position.' },
  { key: 'satisfaction', num: '10', type: 'scale', required: true, q: 'Overall satisfaction and enjoyment in your current position.' },
  { key: 'problems', num: '11', type: 'yesno', required: true, q: 'Did you encounter any problems in your current position?',
    note: { key: 'problemsNote', label: 'If yes, please briefly comment' } },
  { type: 'heading', title: 'Your experience with DuraGrace' },
  { key: 'enjoyedMost', num: '12', type: 'text', q: 'What did you enjoy most about your employment with DuraGrace?' },
  { key: 'enjoyedLeast', num: '13', type: 'text', q: 'What did you enjoy least about your employment with DuraGrace?' },
  { key: 'recommend', num: '14', type: 'yesno', required: true,
    q: 'Based upon your experiences here, would you recommend DuraGrace as a potential employer for your friends, relatives, etc.?',
    note: { key: 'recommendNote', label: 'If no, please briefly explain' } },
  { key: 'reapply', num: '15', type: 'yesno', required: true, q: 'Would you reapply to DuraGrace if a future opportunity arose?',
    note: { key: 'reapplyNote', label: 'If no, please briefly explain' } },
  { key: 'comments', num: '', type: 'text', q: 'Please add any additional comments.' }
];

const Exit = {
  ymd_(v) { const d = toDate_(v); return d ? fmtDate_(d, 'yyyy-MM-dd') : ''; },

  ensureSheet_() {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    let sh = ss.getSheetByName(SHEETS.EXIT.name);
    if (!sh) {
      sh = ss.insertSheet(SHEETS.EXIT.name);
      sh.getRange(1, 1, 1, EXIT_COLS.length).setValues([EXIT_COLS]).setFontWeight('bold');
      sh.setFrozenRows(1);
      Db.reset('EXIT');
    } else {
      const last = Math.max(1, sh.getLastColumn());
      const heads = sh.getRange(1, 1, 1, last).getValues()[0].map(h => String(h).trim());
      const missing = EXIT_COLS.filter(c => !heads.includes(c));
      if (missing.length) {
        if (last + missing.length > sh.getMaxColumns()) sh.insertColumnsAfter(sh.getMaxColumns(), last + missing.length - sh.getMaxColumns());
        sh.getRange(1, last + 1, 1, missing.length).setValues([missing]).setFontWeight('bold');
        Db.reset('EXIT');
      }
    }
    return sh;
  },

  table_() { this.ensureSheet_(); Db.reset('EXIT'); return Db.table('EXIT'); },

  depts_() {
    const l = Settings.list('NOC_DEPARTMENTS');
    return l.length ? l : ['HR', 'IT', 'Accounts', 'Admin'];
  },

  row_(t, id) {
    const ri = t.findIndex('Exit_ID', id);
    if (ri < 0) throw new AppError('This exit record was not found.', 404);
    return ri;
  },

  nextId_(t) {
    let m = 0;
    t.rows.forEach(r => { const n = Number(String(t.str(r, 'Exit_ID')).replace(/\D/g, '')); if (n > m) m = n; });
    return 'EXT-' + String(m + 1).padStart(4, '0');
  },

  parseNoc_(t, r) {
    try { return JSON.parse(t.str(r, 'NOC_Data') || '{}') || {}; } catch (e) { return {}; }
  },

  /** Saved email, otherwise the one in Candidate_Data */
  emailOf_(t, r) {
    const own = t.str(r, 'Employee_Email');
    if (own) return own;
    const cid = t.str(r, 'Candidate_ID');
    const ct = cid ? Db.tryTable('CANDIDATES') : null;
    const ci = ct ? ct.findIndex('Candidate ID', cid) : -1;
    return ci >= 0 ? ct.str(ct.rows[ci], 'Candidate_email') : '';
  },

  dto_(t, r, depts) {
    const noc = this.parseNoc_(t, r);
    const list = depts.map(d => {
      const x = noc[d] || {};
      return { dept: d, status: x.status === 'Cleared' ? 'Cleared' : 'Pending', by: x.by || '', at: x.at || '', remark: x.remark || '' };
    });
    const done = list.filter(x => x.status === 'Cleared').length;
    return {
      id: t.str(r, 'Exit_ID'),
      candidateId: t.str(r, 'Candidate_ID'),
      name: t.str(r, 'Employee_Name'),
      email: this.emailOf_(t, r),
      designation: t.str(r, 'Designation'),
      department: t.str(r, 'Department'),
      joiningDate: this.ymd_(t.get(r, 'Joining_Date')),
      resignationDate: this.ymd_(t.get(r, 'Resignation_Date')),
      lastWorkingDay: this.ymd_(t.get(r, 'Last_Working_Day')),
      reason: t.str(r, 'Exit_Reason'),
      status: t.str(r, 'Status') || 'In progress',
      noc: list,
      nocDone: done,
      nocTotal: list.length,
      allCleared: list.length > 0 && done === list.length,
      interview: {
        status: t.has('Interview_Status') ? t.str(r, 'Interview_Status') : '',
        sentAt: t.has('Interview_Sent_At') ? this.stamp_(t.get(r, 'Interview_Sent_At')) : '',
        at: t.has('Interview_At') ? this.stamp_(t.get(r, 'Interview_At')) : ''
      }
    };
  },

  stamp_(v) { const d = toDate_(v); return d ? fmtDate_(d, 'dd-MMM-yyyy HH:mm') : '';
  },

  bootstrap(p, ctx) {
    const t = this.table_();
    const depts = this.depts_();
    const today = fmtDate_(new Date(), 'yyyy-MM-dd');
    const items = [];
    t.rows.forEach(r => {
      if (!t.str(r, 'Exit_ID') || t.str(r, 'Status') === 'Cancelled') return;
      items.push(this.dto_(t, r, depts));
    });
    items.sort((a, b) => (a.lastWorkingDay || '9999').localeCompare(b.lastWorkingDay || '9999'));

    return { items, depts, today };
  },

  /** Joined candidates who are not in an exit yet. Loaded only when "Start exit" opens. */
  people(p, ctx) {
    const t = this.table_();
    const items = [];
    t.rows.forEach(r => { if (t.str(r, 'Exit_ID') && t.str(r, 'Status') !== 'Cancelled') items.push({ candidateId: t.str(r, 'Candidate_ID') }); });
    const people = [];
    const ct = Db.tryTable('CANDIDATES');
    if (ct) {
      const scope = Access.scope(ctx);
      const taken = new Set(items.map(i => i.candidateId).filter(Boolean));
      ct.rows.forEach(r => {
        const id = ct.str(r, 'Candidate ID'), name = ct.str(r, 'Candidate_Name');
        if (!id || !isRealName_(name) || taken.has(id)) return;
        if (!STATUS.HIRED.includes(ct.str(r, 'Final_Status'))) return;
        if (!Access.canSeeReq(scope, ct.str(r, 'Request_No'))) return;
        const joined = ct.has('Joined_On') ? this.ymd_(ct.get(r, 'Joined_On')) : '';
        if (!joined && ct.str(r, 'Joining_Confirmation') !== 'Joined') return;
        people.push({
          id, name,
          email: ct.str(r, 'Candidate_email'),
          designation: ct.str(r, 'Designation'),
          department: ct.str(r, 'Department'),
          joiningDate: joined || (ct.has('Joining_Date') ? this.ymd_(ct.get(r, 'Joining_Date')) : '')
        });
      });
      people.sort((a, b) => a.name.localeCompare(b.name));
    }
    return { people };
  },

  save(p, ctx) {
    const name = Recruit.clean_(p.name, 100);
    if (!name) throw new AppError('Enter the employee name.');
    const join = parseYmd_(p.joiningDate);
    const lwd = parseYmd_(p.lastWorkingDay);
    const res = p.resignationDate ? parseYmd_(p.resignationDate) : null;
    if (!join) throw new AppError('Enter a valid joining date.');
    if (!lwd) throw new AppError('Enter a valid last working day.');
    if (p.resignationDate && !res) throw new AppError('Enter a valid resignation date.');
    if (lwd < join) throw new AppError('The last working day cannot be before the joining date.');
    const email = Recruit.clean_(p.email, 150);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError('Enter a valid employee email address.');
    const data = {
      Candidate_ID: Recruit.clean_(p.candidateId, 50),
      Employee_Name: name,
      Designation: Recruit.clean_(p.designation, 100),
      Department: Recruit.clean_(p.department, 100),
      Joining_Date: join,
      Resignation_Date: res || '',
      Last_Working_Day: lwd,
      Exit_Reason: Recruit.clean_(p.reason, 500)
    };
    const id = Recruit.clean_(p.id, 50);

    const out = withLock_(() => {
      const t = this.table_();
      const depts = this.depts_();
      if (id) {
        const ri = this.row_(t, id);
        t.update(t.rowNumber(ri), data);
        return this.dto_(t, t.rows[ri], depts);
      }
      if (data.Candidate_ID && t.rows.some(r => t.str(r, 'Candidate_ID') === data.Candidate_ID && t.str(r, 'Status') !== 'Cancelled')) {
        throw new AppError('An exit is already open for this candidate.');
      }
      const e = t.append(Object.assign({
        Exit_ID: this.nextId_(t), Status: 'In progress', NOC_Data: '{}',
        Created_By: ctx.user.name, Created_At: new Date()
      }, data), { presenceName: 'Exit_ID' });
      return this.dto_(t, t.rows[e.ri], depts);
    });
    Audit.log(ctx.user, id ? 'exit.update' : 'exit.start', out.id, name);
    return { item: out, message: id ? 'Exit details saved.' : 'Exit started.' };
  },

  setNoc(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const dept = Recruit.clean_(p.dept, 60);
    if (!this.depts_().includes(dept)) throw new AppError('Unknown NOC department.');
    const cleared = p.status === 'Cleared';
    const remark = Recruit.clean_(p.remark, 300);

    const out = withLock_(() => {
      const t = this.table_();
      const ri = this.row_(t, id);
      const noc = this.parseNoc_(t, t.rows[ri]);
      noc[dept] = cleared
        ? { status: 'Cleared', by: ctx.user.name, at: fmtDate_(new Date(), 'dd-MMM-yyyy HH:mm'), remark }
        : { status: 'Pending', remark };
      const patch = { NOC_Data: JSON.stringify(noc) };
      if (!cleared && t.str(t.rows[ri], 'Status') === 'Completed') patch.Status = 'In progress';
      t.update(t.rowNumber(ri), patch);
      return this.dto_(t, t.rows[ri], this.depts_());
    });
    Audit.log(ctx.user, 'exit.noc', id, dept + ': ' + (cleared ? 'Cleared' : 'Pending'));
    return { item: out };
  },

    complete(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const email = Recruit.clean_(p.email, 150);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError('Enter a valid email address.');

    const out = withLock_(() => {
      const t = this.table_();
      const ri = this.row_(t, id);
      const it = this.dto_(t, t.rows[ri], this.depts_());
      if (it.status === 'Completed') throw new AppError('This exit is already completed.');
      if (!it.allCleared) throw new AppError('All departments must give their NOC before the exit can be completed.');
      const patch = { Status: 'Completed' };
      if (email) patch.Employee_Email = email;
      t.update(t.rowNumber(ri), patch);
      return this.dto_(t, t.rows[ri], this.depts_());
    });
    Audit.log(ctx.user, 'exit.complete', id, out.name);

    // The exit stays completed even if the email fails
    let message = 'Exit completed. No email was sent.';
    if (email) {
      try {
        this.mailExit_(out, email);
        Audit.log(ctx.user, 'exit.mail', id, email);
        message = 'Exit completed. Email sent to ' + email + '.';
      } catch (e) {
        console.error('Exit mail failed: ' + e);
        message = 'Exit completed, but the email could not be sent.';
      }
    }
    return { item: out, message };
  },

  /** Feedback form link with the name and Exit ID already filled in ('' if the form is not set up) */
  feedbackUrl_(it) {
    try {
      const formId = PropertiesService.getScriptProperties().getProperty('EXIT_FEEDBACK_FORM_ID');
      if (!formId) return '';
      const form = FormApp.openById(formId);
      const items = form.getItems();
      return form.createResponse()
        .withItemResponse(items[0].asTextItem().createResponse(String(it.name)))
        .withItemResponse(items[1].asTextItem().createResponse(String(it.id)))
        .toPrefilledUrl();
    } catch (e) {
      console.error('Exit feedback link failed: ' + e);
      return '';
    }
  },

  // ---------------------------------------------------------------- exit interview form
  formUrl_(id, token) {
    return ScriptApp.getService().getUrl() + '?page=exitform&ref=' + encodeURIComponent(id) + '&token=' + token;
  },

  formDays_() { return Settings.num('EXIT_FORM_DAYS', 15); },

  /** HR: email the exit interview form link to the employee (again, if needed: the older link stops working) */
  formSend(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const email = Recruit.clean_(p.email, 150);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError('Enter a valid employee email address.');
    const it = withLock_(() => {
      const t = this.table_();
      const ri = this.row_(t, id);
      if (t.str(t.rows[ri], 'Interview_Status') === 'Submitted') throw new AppError('The employee has already filled in the exit interview form.');
      t.update(t.rowNumber(ri), { Employee_Email: email, Interview_Status: 'Sent', Interview_Sent_At: new Date(), Interview_Sent_By: ctx.user.name });
      return this.dto_(t, t.rows[ri], this.depts_());
    });
    const days = this.formDays_();
    const token = Tokens.issue('exitform', id, { by: ctx.user.name }, days);
    const link = this.formUrl_(id, token);
    const co = LETTER_COMPANIES[Letters.CONFIRM_COMPANY];
    try {
      Mailer.send({
        to: email,
        subject: 'Exit Interview Form – ' + co.legal,
        html: Letters.plainEmail_(co, it.name,
          '<p>As part of your exit process, we request you to fill in the exit interview form. Your honest feedback helps us improve ' +
          'and will be kept confidential.</p>' +
          '<p><a href="' + esc_(link) + '" style="display:inline-block;background:#1e3a8a;color:#ffffff;padding:10px 20px;' +
          'border-radius:6px;text-decoration:none;font-weight:bold">Fill in the exit interview form</a></p>' +
          '<p style="font-size:12px;color:#555">This personal link is valid for ' + days + ' days. If the button does not work, ' +
          'copy this link into your browser:<br>' + esc_(link) + '</p>')
      });
    } catch (e) {
      console.error('Exit form mail failed: ' + e);
      throw new AppError('The email could not be sent. Try again.');
    }
    Audit.log(ctx.user, 'exit.formSend', id, email);
    return { item: it, message: 'Exit interview form sent to ' + email + '.' };
  },

  /** Context for Public.html [Public_ExitForm] (called from doGet, never throws) */
  formContext_(q) {
    const co = LETTER_COMPANIES[Letters.CONFIRM_COMPANY];
    const base = { company: co.legal, short: co.short, logo: Mailer.logo(), hrEmail: Settings.str('COMPANY_HR_EMAIL') };
    try {
      const id = String(q.ref || '').trim();
      if (!id || !q.token) throw new AppError('This link is incomplete. Please open the full link from the email.');
      const t = this.table_();
      const ri = this.row_(t, id);
      if (t.str(t.rows[ri], 'Interview_Status') === 'Submitted') throw new AppError('You have already filled in this form. Thank you!');
      Tokens.verify('exitform', id, q.token);
      const it = this.dto_(t, t.rows[ri], this.depts_());
      return Object.assign(base, {
        ok: true, ref: id, token: q.token, form: EXIT_FORM,
        name: it.name, position: it.designation, joiningDate: it.joiningDate, lastWorkingDay: it.lastWorkingDay
      });
    } catch (e) {
      return Object.assign(base, { ok: false, error: e instanceof AppError ? e.message : 'This link could not be opened.' });
    }
  },

  /** Checks the answers against EXIT_FORM; returns only the known keys, cleaned */
  formAnswers_(a) {
    a = a || {};
    const out = { reportingPerson: Recruit.clean_(a.reportingPerson, 100) };
    if (!out.reportingPerson) throw new AppError('Enter the reporting person name.');
    EXIT_FORM.forEach(f => {
      if (!f.key) return;
      const label = (f.num ? 'Question ' + f.num : 'The question "' + f.q + '"');
      let v = a[f.key];
      if (f.type === 'choice') v = f.options.includes(v) ? v : '';
      else if (f.type === 'yesno') v = v === 'Yes' || v === 'No' ? v : '';
      else if (f.type === 'scale') v = [1, 2, 3, 4, 5].includes(Number(v)) ? Number(v) : '';
      else if (f.type === 'checks') v = Array.isArray(v) ? f.options.filter(o => v.includes(o)) : [];
      else v = Recruit.clean_(v, 2000);
      const empty = v === '' || (Array.isArray(v) && !v.length);
      const required = f.required || (f.requiredIf && out[f.requiredIf.key] === f.requiredIf.value);
      if (required && empty) throw new AppError(label + ' needs an answer.');
      out[f.key] = v;
      if (f.note) out[f.note.key] = Recruit.clean_(a[f.note.key], 1000);
    });
    // Last line of the paper form: "Exit interview conducted by: ____  Date/Time: ____" (may be left empty)
    out.conductedBy = Recruit.clean_(a.conductedBy, 100);
    out.conductedAt = a.conductedAt ? this.dateTime_(a.conductedAt) : null;
    return out;
  },

  /** "yyyy-MM-ddTHH:mm" (a datetime-local box) → Date; throws when the text is not a date and time */
  dateTime_(v) {
    const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
    if (!m) throw new AppError('Enter the date and time of the exit interview.');
    return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  },

  /** Headers of the Exit_Interview sheet: the employee details, one column per question and per text box, the last line */
  responseCols_() {
    const cols = ['Submitted_At', 'Exit_ID', 'Employee_Name', 'Current_Position', 'Joining_Date', 'Last_Working_Day', 'Reporting_Person'];
    EXIT_FORM.forEach(f => {
      if (!f.key) return;
      const head = (f.num ? 'Q' + f.num + '. ' : '') + f.q;
      cols.push(head);
      if (f.note) cols.push(head + ' – ' + f.note.label);
    });
    return cols.concat(['Conducted_By', 'Conducted_At']);
  },

  /** The Exit_Interview sheet; made with its headers on the first form, missing headers are added at the end */
  responseSheet_() {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const cols = this.responseCols_();
    let sh = ss.getSheetByName(EXIT_INTERVIEW_SHEET);
    if (!sh) {
      sh = ss.insertSheet(EXIT_INTERVIEW_SHEET);
      sh.setFrozenRows(1);
    }
    const last = sh.getLastColumn();
    const heads = last ? sh.getRange(1, 1, 1, last).getValues()[0].map(h => String(h).trim()) : [];
    const missing = cols.filter(c => !heads.includes(c));
    if (missing.length) {
      const need = heads.length + missing.length;
      if (need > sh.getMaxColumns()) sh.insertColumnsAfter(sh.getMaxColumns(), need - sh.getMaxColumns());
      sh.getRange(1, heads.length + 1, 1, missing.length).setValues([missing]).setFontWeight('bold');
    }
    return { sh, heads: heads.concat(missing) };
  },

  /** Saves one submitted form as a readable row of the Exit_Interview sheet */
  saveResponse_(it, a, at) {
    const { sh, heads } = this.responseSheet_();
    const v = {
      Submitted_At: at, Exit_ID: it.id, Employee_Name: it.name, Current_Position: it.designation,
      Joining_Date: parseYmd_(it.joiningDate) || '', Last_Working_Day: parseYmd_(it.lastWorkingDay) || '',
      Reporting_Person: a.reportingPerson, Conducted_By: a.conductedBy || '', Conducted_At: a.conductedAt || ''
    };
    EXIT_FORM.forEach(f => {
      if (!f.key) return;
      const head = (f.num ? 'Q' + f.num + '. ' : '') + f.q;
      v[head] = Array.isArray(a[f.key]) ? a[f.key].join(', ') : a[f.key];
      if (f.note) v[head + ' – ' + f.note.label] = a[f.note.key] || '';
    });
    const row = Math.max(sh.getLastRow(), 1) + 1;
    sh.getRange(row, 1, 1, heads.length).setValues([heads.map(h => (v[h] === undefined || v[h] === null ? '' : v[h]))]);
  },

  /** Updates "Conducted_By" / "Conducted_At" of the form row of this exit in the Exit_Interview sheet */
  updateResponse_(id, by, at) {
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(EXIT_INTERVIEW_SHEET);
    if (!sh || sh.getLastRow() < 2) return;
    const heads = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
    const ci = heads.indexOf('Exit_ID'), cb = heads.indexOf('Conducted_By'), ca = heads.indexOf('Conducted_At');
    if (ci < 0 || cb < 0 || ca < 0) return;
    const ids = sh.getRange(2, ci + 1, sh.getLastRow() - 1, 1).getValues();
    for (let i = ids.length - 1; i >= 0; i--) {
      if (String(ids[i][0]).trim() === id) {
        sh.getRange(i + 2, cb + 1).setValue(by);
        sh.getRange(i + 2, ca + 1).setValue(at);
        return;
      }
    }
  },

  /** Employee (public, token protected): saves the answers once */
  formSubmit(p) {
    const id = String(p.ref || '').trim();
    const answers = this.formAnswers_(p.answers);
    withLock_(() => {
      const t = this.table_();
      const ri = this.row_(t, id);
      if (t.str(t.rows[ri], 'Interview_Status') === 'Submitted') throw new AppError('You have already filled in this form. Thank you!');
      Tokens.verify('exitform', id, p.token);
      const now = new Date();
      const patch = { Interview_Status: 'Submitted', Interview_At: now, Interview_Data: JSON.stringify(answers) };
      if (answers.conductedBy) patch.Interview_Conducted_By = answers.conductedBy;
      if (answers.conductedAt) patch.Interview_Conducted_At = answers.conductedAt;
      t.update(t.rowNumber(ri), patch);
      // The readable copy in the Exit_Interview sheet (the sheet is made by the first form)
      this.saveResponse_(this.dto_(t, t.rows[ri], this.depts_()), answers, now);
    });
    Tokens.revoke('exitform', id);
    Audit.log({ name: 'Employee (exit form)', email: '' }, 'exit.formSubmit', id, '');
    return { message: 'Thank you! Your exit interview form has been submitted.' };
  },

  /** HR: the submitted answers with the questions */
  formView(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const t = this.table_();
    const ri = this.row_(t, id);
    const r = t.rows[ri];
    let answers = {};
    try { answers = JSON.parse(t.str(r, 'Interview_Data') || '{}') || {}; } catch (e) { answers = {}; }
    const it = this.dto_(t, r, this.depts_());
    const by = t.str(r, 'Interview_Conducted_By');
    const when = toDate_(t.get(r, 'Interview_Conducted_At'));
    return {
      form: EXIT_FORM, answers, name: it.name, position: it.designation, joiningDate: it.joiningDate, lastWorkingDay: it.lastWorkingDay,
      sentBy: t.str(r, 'Interview_Sent_By'), at: it.interview.at, submitted: it.interview.status === 'Submitted',
      // "Exit interview conducted by / Date/Time" of the paper form: HR fills it in (empty until saved)
      conductedBy: by, conductedAt: when ? fmtDate_(when, "yyyy-MM-dd'T'HH:mm") : '', conductedShown: when ? fmtDate_(when, 'dd-MMM-yyyy HH:mm') : ''
    };
  },

  /** HR: "Exit interview conducted by" and "Date/Time", the last line of the paper form */
  formConduct(p, ctx) {
    const id = Recruit.clean_(p.id, 50);
    const by = Recruit.clean_(p.by, 100);
    if (!by) throw new AppError('Enter who conducted the exit interview.');
    const at = this.dateTime_(p.at);
    withLock_(() => {
      const t = this.table_();
      const ri = this.row_(t, id);
      if (t.str(t.rows[ri], 'Interview_Status') !== 'Submitted') throw new AppError('The employee has not filled in the exit interview form yet.');
      t.update(t.rowNumber(ri), { Interview_Conducted_By: by, Interview_Conducted_At: at });
      this.updateResponse_(id, by, at);
    });
    Audit.log(ctx.user, 'exit.formConduct', id, by);
    return Object.assign(this.formView({ id }, ctx), { message: 'Saved.' });
  },

  mailExit_(it, email) {
    const company = Mailer.brand();
    const lwd = parseYmd_(it.lastWorkingDay);
    const url = this.feedbackUrl_(it);
    const feedback = url
      ? '<div style="background:#f8fafc;border-left:3px solid #d4691a;padding:12px 16px;margin:18px 0">' +
        '<p style="margin:0 0 6px"><b>Share your feedback</b></p>' +
        '<p style="margin:0 0 12px">Please take two minutes to tell us about your experience with us.</p>' +
        '<a href="' + esc_(url) + '" style="display:inline-block;background:#d4691a;color:#ffffff;padding:10px 18px;border-radius:6px;text-decoration:none">Give feedback</a>' +
        '</div>'
      : '';
    Mailer.send({
      to: email,
      subject: 'Your exit is completed – ' + company,
      html: Mailer.layout('Exit completed',   
        '<p>Dear ' + esc_(it.name) + ',</p>' +
        '<p>Your exit process with <b>' + esc_(company) + '</b> is now complete. ' +
        (lwd ? 'Your last working day was <b>' + esc_(fmtDate_(lwd, 'dd MMM yyyy')) + '</b>. ' : '') +
        'You are no longer a part of the company.</p>' +
        feedback +
        '<p>Thank you for your contribution. We wish you all the best for the future.</p>' +
        '<p>Regards,<br>HR Team, ' + esc_(company) + '</p>')
    });
  }
};

function routes_exit_() {
  return {
    'exit.bootstrap': { handler: (p, ctx) => Exit.bootstrap(p, ctx) },
    'exit.people':    { handler: (p, ctx) => Exit.people(p, ctx) },
    'exit.save':      { handler: (p, ctx) => Exit.save(p, ctx) },
    'exit.noc':       { handler: (p, ctx) => Exit.setNoc(p, ctx) },
    'exit.complete':  { handler: (p, ctx) => Exit.complete(p, ctx) },
    'exit.formSend':  { handler: (p, ctx) => Exit.formSend(p, ctx) },
    'exit.formView':  { handler: (p, ctx) => Exit.formView(p, ctx) },
    'exit.formConduct': { handler: (p, ctx) => Exit.formConduct(p, ctx) },
    'exit.formSubmit': { public: true, handler: p => Exit.formSubmit(p) }
  };
}

/** Run ONCE from the Apps Script editor. Creates the exit feedback form; answers go to this spreadsheet. */
function setupExitFeedbackForm() {
  const props = PropertiesService.getScriptProperties();
  const old = props.getProperty('EXIT_FEEDBACK_FORM_ID');
  if (old) {
    Logger.log('Form already exists: ' + FormApp.openById(old).getEditUrl());
    return;
  }
  const form = FormApp.create('Exit Feedback');
  form.setDescription('Your honest feedback helps us improve.');

  // Keep these two first: the email fills them in automatically
  form.addTextItem().setTitle('Your name').setRequired(true);
  form.addTextItem().setTitle('Exit ID').setRequired(true);

  form.addScaleItem().setTitle('How was your overall experience with us?').setBounds(1, 5).setLabels('Poor', 'Excellent').setRequired(true);
  form.addScaleItem().setTitle('How was the support from your manager?').setBounds(1, 5).setLabels('Poor', 'Excellent');
  form.addMultipleChoiceItem().setTitle('Main reason for leaving')
    .setChoiceValues(['Better opportunity', 'Salary', 'Personal reasons', 'Higher studies', 'Work environment', 'Other']);
  form.addMultipleChoiceItem().setTitle('Would you recommend us to others?').setChoiceValues(['Yes', 'Maybe', 'No']);
  form.addParagraphTextItem().setTitle('What did you like?');
  form.addParagraphTextItem().setTitle('What should we improve?');

  form.setDestination(FormApp.DestinationType.SPREADSHEET, SpreadsheetApp.getActiveSpreadsheet().getId());
  if (typeof form.setPublished === 'function') {
    try { form.setPublished(true); } catch (e) { Logger.log('Publish the form by hand: ' + e.message); }
  }
  try { form.setRequireLogin(false); } catch (e) { /* only for Google Workspace accounts */ }

  props.setProperty('EXIT_FEEDBACK_FORM_ID', form.getId());
  Logger.log('Edit the form: ' + form.getEditUrl());
  Logger.log('Test link: ' + form.getPublishedUrl());
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// SECTION: Flow  -  PAGE: PROCESS FLOW
////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * ============================================================================
 *  HRMS  —  Code.gs [Flow]   (PAGE: PROCESS FLOW, opened from the "Process Flow" button)
 * ============================================================================
 *  The HRMS standard operating procedure as one flow chart: every step with
 *  who does it (DOER), how (HOW) and by when (WHEN). Browser side: Index.html [Page_Flow]
 *
 *  The "When" days come from the live SETTINGS (SLA_..., APPROVAL_TAT_DAYS ...), so the chart
 *  always shows what the system really uses. Recruitment rounds removed from ENABLED_STAGES and
 *  approval steps not in APPROVAL_STAGES are shown as "Not in use".
 * ============================================================================
 */

const Flow = {
  /** "1 day" / "3 days" */
  days_(n) { n = Number(n) || 0; return n + (n === 1 ? ' day' : ' days'); },

  /** Settings value in days, as text */
  sla_(key, fallback) { return this.days_(Settings.num(key, fallback)); },

  get() {
    const enabled = Settings.list('ENABLED_STAGES');
    const useStage = k => !enabled.length || enabled.includes(k);
    const approvals = Settings.list('APPROVAL_STAGES').map(s => s.toUpperCase())
      .filter(s => APPROVAL_STAGE_DEFS[s]);
    const approvalText = approvals.length
      ? approvals.map(s => APPROVAL_STAGE_DEFS[s].label).join(' → ')
      : 'Approved automatically';
    const nocs = Settings.list('NOC_DEPARTMENTS');
    const stop = 'Rejected = process stops';

    let n = 0;
    const step = (s) => Object.assign({ no: ++n }, s);
    const round = (key, title, doer) => {
      const R = STAGE_BY_KEY[key];
      return step({
        title, doer, how: 'HRMS + email invite (Google Meet / office)',
        when: this.sla_(R.sla, 1), off: !useStage(key), stop
      });
    };

    const lanes = [
      { key: 'job', title: 'Job Posting', color: 'blue', steps: [
        step({ title: 'Create job requisition', doer: 'Hiring manager / HR', how: 'HRMS → Job Creation', when: 'Whenever needed' }),
        step({ title: 'Job approval', doer: approvalText, how: 'Approval link by email / HRMS',
          when: this.sla_('APPROVAL_TAT_DAYS', 1), off: !approvals.length, stop }),
        step({ title: 'Post the JD on job portals', doer: 'HR', how: 'Naukri / LinkedIn / Indeed / Website',
          when: this.sla_('JD_POST_TAT_DAYS', 1) })
      ] },
      { key: 'recruitment', title: 'Recruitment', color: 'orange', steps: [
        step({ title: 'Screening of applications', doer: 'HR', how: 'HRMS → Screening (score, shortlist)',
          when: this.sla_('SLA_PRESCREEN', 1), stop }),
        step({ title: 'Call round', doer: 'HR caller', how: 'Phone call + calling questions (score)',
          when: this.sla_('SLA_CALLING', 2), off: !useStage('calling'), stop }),
        round('technical', 'Technical round', 'Department head / panel'),
        round('management', 'Management round', 'Management'),
        round('final_round', 'Final round', 'MD / Management'),
        step({ title: 'Final decision & offer letter', doer: 'HR', how: 'Offer letter PDF by email',
          when: this.sla_('SLA_DECISION', 3), stop })
      ], note: 'Optional at any round: aptitude test and assessment task (by email link). Rounds can be skipped at shortlisting.' },
      { key: 'onboarding', title: 'Onboarding', color: 'green', steps: [
        step({ title: 'Joining documents & verification', doer: 'HR / candidate', how: 'Document upload link by email',
          when: 'Before joining' }),
        step({ title: 'Joining letter', doer: 'HR', how: 'Joining letter PDF by email', when: 'Before joining' }),
        step({ title: 'Joining & company items', doer: 'HR / IT / Admin', how: 'HRMS → Onboarding checklist',
          when: 'Joining day' }),
        step({ title: 'Induction & payroll', doer: 'HR', how: 'Induction, UAN / PF', when: 'First week' }),
        step({ title: 'Trial period result', doer: 'Reporting manager / HR', how: 'HRMS + result email',
          when: 'End of trial period', stop: 'Failed = process stops' }),
        step({ title: 'Probation & confirmation', doer: 'Management / HR', how: 'Confirmation letter PDF by email',
          when: 'End of probation', stop: 'Terminated = process stops' })
      ] },
      { key: 'exit', title: 'Exit', color: 'red', steps: [
        step({ title: 'Start the exit process', doer: 'HR', how: 'HRMS → Exit Process', when: 'On resignation' }),
        step({ title: 'NOC from departments', doer: nocs.length ? nocs.join(', ') : 'Departments', how: 'HRMS → NOC checklist',
          when: 'Before the last day' }),
        step({ title: 'Exit interview form', doer: 'Leaving employee', how: 'Form link by email',
          when: 'Link valid ' + this.sla_('EXIT_FORM_DAYS', 15) }),
        step({ title: 'Exit completed', doer: 'HR', how: 'HRMS + email to the employee', when: 'Last working day' })
      ] }
    ];
    return { company: Settings.str('COMPANY_NAME', 'HRMS'), lanes };
  }
};

function routes_flow_() {
  return {
    'flow.get': { handler: () => Flow.get() }
  };
}
