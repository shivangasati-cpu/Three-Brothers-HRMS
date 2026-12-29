/**
 * HRMS  -  Setup.gs  (administration: setup, sync and maintenance)
 *
 *  SECTIONS  (search "SECTION: name" to jump)
 *    System           TAB: SYSTEM (settings, health) + database setup + triggers
 *    Tracker          CANDIDATE TRACKER sync and import
 *    Permissions      authorizeHRMS(): permission check
 *    GoLive           Company name, clear the dummy data, remove the old USERS sheet
 *    Testdata         Test data tools
 */


////////////////////////////////////////////////////////////////////////////////////////////////////
// SECTION: System  -  TAB: SYSTEM (settings, health) + database setup + triggers
////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * ============================================================================
 *  Three Brothers HRMS v2  —  Setup.gs [System]   (TAB: SYSTEM + DATABASE SETUP)
 * ============================================================================
 *  Server side of the System tab (Settings, Database Health) and the database
 *  setup tools. Browser side: Index.html [Page_System]
 *
 *  Run these from the Apps Script editor (select the function, then click ▶ Run):
 *
 *   1. checkDatabase()        Read-only check. Writes nothing. Execution log lists missing items.
 *   2. setupDatabase()        Creates missing sheets/columns, applies professional styling,
 *                             trims gaps/excess rows, and configures settings. (Non-destructive)
 *   3. beautifyAllSheets()    Fast UI Formatter: Re-aligns column widths, trims excess space,
 *                             sets font, and applies executive styling across all HRMS sheets.
 *   4. clearDummyData(), removeUsersSheet(), setBranding()   see SECTION: GoLive
 *   5. installTriggers()      Installs the daily maintenance cleanup trigger.
 *
 *  Routes: settings.list, settings.save, system.health, system.refresh
 * ============================================================================
 */

const UI_CONFIG = {
  FONT_FAMILY: 'Roboto',
  HEADER_BG: '#1E293B',         // Modern Slate Navy
  HEADER_TEXT: '#FFFFFF',       // Crisp White
  HEADER_HEIGHT: 38,            // Comfortable header breathing room
  DATA_ROW_HEIGHT: 28,          // Clean cell padding for data rows
  BORDER_COLOR: '#E2E8F0',       // Subtle clean border
  MIN_COL_WIDTH: 90,            // Prevent cramped short columns
  MAX_COL_WIDTH: 270,           // Prevent URLs/Remarks from blowing out the sheet
  EXTRA_BUFFER_ROWS: 30         // Clean buffer rows after existing data
};

/**
 * Candidate_Data layout (FMS format)
 *   Row 1     =NOW() and the day-start time (0.375 = 09:00)
 *   Rows 2-6  STEPS / What / Who / How / When for every step
 *   Row 7     column headers – the HRMS reads every column by these names, so the order can change freely
 *   Row 8+    one row per candidate
 * delay: [Timedelay column, from column, to column]. The value is days late (from → to, or from → now while pending).
 */
const CANDIDATE_LAYOUT = [
  { step: 'STEP 1-2', what: 'Application', who: 'Candidate / HR', how: 'Candidate form, or Add Candidate in HRMS', when: 'On submit', color: '#334155',
    cols: ['Candidate ID', 'Request_No', 'Timestamp', 'Candidate_Name', 'Candidate_email', 'Candidate_Contact', 'Source',
           'Resume_Link', 'Department', 'Designation', 'Current_Location', 'Permanent_Location', 'Qualification',
           'Other_Qualification', 'Total_experience', 'Current_Company', 'Previous_Companies', 'Current CTC', 'Expected_CTC',
           'Created_Date', 'App_ID', 'Timedelay3'],
    delay: ['Timedelay3', 'Timestamp', 'Created_Date'] },
  { step: 'STEP 3', what: 'Pre-Screening', who: 'HR', how: 'HRMS › Recruitment › Pre Screening', whenSla: 'SLA_PRESCREEN', color: '#4f46e5',
    cols: ['Planned4', 'Actual4', 'Screening_Status', 'Screening_Score', 'Screening_Remarks', 'Screened_By', 'Skip_Steps', 'Verify_Documents',
           'Docs_Status', 'Docs_Requested', 'Docs_Requested_At', 'Docs_Requested_By', 'Docs_Approved_By', 'Docs_Approved_At',
           'Document_Verified', 'Timedelay4'],
    delay: ['Timedelay4', 'Planned4', 'Actual4'] },
  { step: 'STEP 4', what: 'Active Calling', who: 'HR', how: 'HRMS › Recruitment › Active Calling', whenSla: 'SLA_CALLING', color: '#0284c7',
    cols: ['Planned5', 'Actual5', 'Calling_Status', 'Calling_Attempt', 'Followup', 'Calling_Remark', 'Calling_Score', 'Caller_Name', 'Timedelay5'],
    delay: ['Timedelay5', 'Planned5', 'Actual5'] },
  { step: 'STEP 5', what: 'IQ Testing', who: 'HR / Candidate', how: 'HRMS › Recruitment › IQ Testing', whenSla: 'SLA_IQ', color: '#2563eb',
    cols: ['Planned6', 'Actual6', 'IQ_Test_Sent', 'IQ_Test_Sent_Actual_time', 'IQ_Test_Link', 'IQ_Test_Status', 'IQ_Score', 'IQ_Remarks', 'Timedelay6'],
    delay: ['Timedelay6', 'Planned6', 'Actual6'] },
  { step: 'STEP 6', what: 'Assessment', who: 'HR / Candidate', how: 'HRMS › Recruitment › Assessment', whenSla: 'SLA_ASSESSMENT', color: '#0891b2',
    cols: ['Planned7', 'Actual7', 'Assignment_Sent', 'Assignment_Sent_Actual_Time', 'Assignment_Due', 'Assignment_Link', 'Assignment_Type',
           'Assignment_Status', 'Assignment_Score', 'Assignment_Remark', 'Timedelay7'],
    delay: ['Timedelay7', 'Planned7', 'Actual7'] },
  { step: 'STEP 7', what: 'Mid Interview', who: 'HR / Panel', how: 'HRMS › Recruitment › Mid Interview', whenSla: 'SLA_MID', color: '#0d9488',
    cols: ['Planned8', 'Actual8', 'Mid_Schedule_Status', 'Mid_Interview_Date', 'Mid_Interview_Panel', 'Mid_Interview_Addresh',
           'Mid_Interview_Link', 'Mid_Schedule_Remarks', 'Mid_Decision_Status', 'Mid_Interview_Remarks',
           'Mid_Panel_Emails', 'Mid_Event_ID', 'Timedelay8'],
    delay: ['Timedelay8', 'Planned8', 'Actual8'] },
  { step: 'STEP 8', what: 'Final Interview', who: 'HR / Panel', how: 'HRMS › Recruitment › Final Interview', whenSla: 'SLA_FINAL', color: '#059669',
    cols: ['Planned9', 'Actual9', 'Final_Schedule_Status', 'Final_Interview_Date', 'Panel_Name', 'Final_Interview_Addresh',
           'Final_Interview_Link', 'Final_Schedule_Remarks', 'Final_Interview_Status', 'Final_Interview_Remarks',
           'Final_Panel_Emails', 'Final_Event_ID', 'Timedelay9'],
    delay: ['Timedelay9', 'Planned9', 'Actual9'] },
  { step: 'STEP 8.5', what: 'Negotiation', who: 'HR / Management', how: 'HRMS › Recruitment › Negotiation', whenSla: 'SLA_NEGOTIATION', color: '#d97706',
    cols: ['Planned8.5', 'Actual8.5', 'Company_Amount', 'Candidates_Amount', 'Negotiation_Amount', 'Negotiation_Remarks', 'Timedelay8.5'],
    delay: ['Timedelay8.5', 'Planned8.5', 'Actual8.5'] },
  { step: 'STEP 9', what: 'Final Decision', who: 'HR / Management', how: 'HRMS › Recruitment › Final Decision', whenSla: 'SLA_DECISION', color: '#16a34a',
    cols: ['Planned10', 'Actual10', 'Final_Status', 'Final_Offered_CTC', 'Offer_CTC', 'Offer_Date', 'Negociation_Offer_Date',
           'Reference_Check_Status', 'HR_Remarks', 'Timedelay10'],
    delay: ['Timedelay10', 'Planned10', 'Actual10'] },
  { step: 'STEP 10', what: 'Pre Onboarding', who: 'HR', how: 'HRMS › Onboarding', when: 'Before joining', color: '#7c3aed',
    cols: ['Aadhar Card', 'PAN Card', 'Educational Certificates', 'Experience Letters', 'Bank Details', 'Passport-size Photos',
           'Address Proof', 'Trial_Period_Status', 'Trial_Period_Feedback', 'Offer_Letter_Issued', 'Offer_Attachment',
           'BGV Exp Letter 1', 'BGV Exp Letter 2', 'BGV Salary Slip 1', 'BGV Salary Slip 2', 'Joining_Confirmation',
           'Joining_Date', 'Joined_On', 'HR_Induction_Status', 'UAN_Number', 'Probation_Status', 'Probation_Review_Remarks',
           'Confirmation_Letter_Link', 'Appointment Letter Over Mail', 'Onboarding_Remarks',
           'Tracker_Remarks', 'Skills', 'Relevant_Experience', 'AI_Suitability_Score', 'Offered_Designation',
           'Resignation_Received', 'Joining_Remarks'] },
  { step: 'RESULT', what: 'Candidate outcome', who: 'HRMS (automatic)', how: 'Written on every reject, pipeline and hire',
    when: 'Automatic', color: '#0f172a',
    cols: ['Final Status of candidate', 'Final_Status_By', 'Final_Status_At'] }
];

const SCHEMA = [
  {
    key: 'FMS', mustHave: ['Request_No'],
    columns: ['Timestamp', 'Request_No', 'Requested_By', 'Responsible_Person', 'Department', 'Designation',
              'Experience_Required', 'OFFERING CTC (in LPA)', 'Profile Type', 'JOB_Type', 'Employees_Name', 'Replacement_Last_CTC',
              'Gender_Preffered', 'Qualification', 'Essential_Skills', 'JD', 'Vacancy', 'Work_Location',
              'Urgency_Level', 'Remarks', 'Approval_Status', 'Planned_Approved', 'Actual_Approved',
              'HR_Approved', 'HR_Mail', 'HR_Approval_Remarks', 'HR_Approved_By', 'HR_Approved_At',
              'Management_Approved', 'Management_Mail', 'Management_Approval_Remarks', 'Management_Approved_By', 'Management_Approved_At',
              'Planned2', 'Actual2', 'JD_ID', 'Request_ID', 'JD_Title', 'JD_File_Link',
              'Website', 'Naukri', 'LinkedIn', 'Indeed', 'Shine', 'Remarks2', 'Closing_Status',
              'Planned_Portals', 'Change_Request_Note'],
    extras: [
      { when: () => Settings.list('APPROVAL_STAGES').map(x => x.toUpperCase()).includes('MD'),
        columns: ['MD_Status_1.5', 'MD_Mail', 'Planned1.5', 'Actual1.5', 'Remarks1.5', 'MD_Approved_By', 'MD_Approved_At'] }
    ]
  },
  {
        key: 'CANDIDATES', mustHave: ['Candidate ID', 'Request_No', 'Candidate_Name'],
    columns: CANDIDATE_LAYOUT.reduce((a, g) => a.concat(g.cols), [])
  },
  {
    key: 'MJA', mustHave: ['Candidate_Name'],
    columns: ['Timestamp', 'Candidate ID', 'Candidate_Name', 'Candidate_email', 'Candidate_Contact', 'Source',
              'Department', 'Designation', 'Total_experience', 'Resume_Link', 'Status', 'Link Job ID',
              'Current_Location', 'Current CTC', 'Expected_CTC', 'Candidate_Remarks', 'Added_By', 'Qualification',
              'Other_Qualification', 'Current_Company', 'Previous_Companies', 'Permanent_Location',
              'Verify_Documents', 'Form_Sent', 'Form_Sent_By', 'Form_Sent_Time',
              'Screening_Remarks', 'Screened_By', 'Screened_At', 'Screening_Score',
              'Docs_Status', 'Docs_Requested', 'Docs_Requested_At', 'Docs_Requested_By', 'Docs_Approved_By', 'Docs_Approved_At']
  },
  {
    key: 'LEADS', mustHave: ['Lead_ID'],
    columns: ['Lead_ID', 'Job_ID', 'Name', 'Email', 'Phone', 'Source', 'Current_Stage', 'Score',
              'Status', 'LastAction', 'Timestamp']
  },
  {
    key: 'CALLS', mustHave: ['Candidate_ID', 'Outcome'],
    columns: ['History_ID', 'Candidate_ID', 'Name', 'Outcome', 'Callback_Time', 'Total_Score',
              'Remarks', 'Caller', 'Timestamp']
  },
  {
    key: 'QUESTIONS', mustHave: ['Question'],
    columns: ['Question_ID', 'Question', 'Weightage'],
    seed: 'questions'
  },
  {
    key: 'DOCS', mustHave: ['Candidate ID', 'Document Type'],
    columns: ['Candidate ID', 'Candidate Name', 'Document Type', 'File Name', 'File Link', 'Uploaded At',
              'Doc_ID', 'File_ID', 'Mime_Type', 'Status', 'Review_Remarks', 'Reviewed_By', 'Reviewed_At']
  },
  {
    // Existing employees from the client: used to pick the replaced employee in Job Creation
    key: 'EMPLOYEES', mustHave: ['Employee_Name'],
    columns: ['Employee_Code', 'Employee_Name', 'Department', 'Designation', 'Location', 'Current_CTC_LPA',
              'Date_of_Joining', 'Status', 'Exit_Date', 'Reporting_Manager', 'Email', 'Mobile', 'Remarks']
  },
  {
    key: 'HOLIDAYS', mustHave: ['Date'],
    columns: ['Date', 'Day', 'Occasion']
  },
  {
    key: 'SETTINGS', mustHave: ['Key'],
    columns: ['Key', 'Value', 'Type', 'Description', 'Updated_By', 'Updated_At']
  },
  {
    key: 'AUDIT', mustHave: ['Action'],
    columns: ['Timestamp', 'User', 'Action', 'Entity', 'Details']
  }
];

const LEGACY_CELLS = {
  QUESTIONS:  { C2: 'DAILY_CALL_TARGET' },
  CANDIDATES: { X6: 'SLA_PRESCREEN', AD6: 'SLA_CALLING', AM6: 'SLA_IQ', AV6: 'SLA_ASSESSMENT',
                BE6: 'SLA_MID', BO6: 'SLA_FINAL', BY6: 'SLA_DECISION' }
};

const SUB_FOLDERS = {
  FOLDER_RESUMES:        'HRMS_Resumes',
  FOLDER_CANDIDATE_DOCS: 'HRMS_Candidate_Documents',
  FOLDER_OFFER_LETTERS:  'HRMS_Offer_Letters',
  FOLDER_ASSIGNMENTS:    'HRMS_Assignments'
};


// ============================================================================
// EDITOR FUNCTIONS
// ============================================================================
function checkDatabase() {
  requireOwner_();
  logSetupReport_(Setup_.run_(true));
}

function setupDatabase() {
  requireOwner_();
  const report = withLock_(() => Setup_.run_(false), 45000);
  logSetupReport_(report);
}

/** Standalone beautifier to refresh formatting anytime */
function beautifyAllSheets() {
  requireOwner_();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  SCHEMA.forEach(s => {
    const def = SHEETS[s.key];
    const sh = ss.getSheetByName(def ? def.name : s.key);
    if (!sh) return;
    const hr = (def && def.headerRow !== 'auto') ? def.headerRow : 1;
    beautifySheet_(sh, hr);
  });
  SpreadsheetApp.flush();
  Logger.log('✨ All HRMS Sheets have been beautified and optimized.');
}

function installTriggers() {
  requireOwner_();
  ScriptApp.getProjectTriggers()
    .filter(t => ['cleanupExpiredTokens', 'hrmsSheetChanged'].includes(t.getHandlerFunction()))
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('cleanupExpiredTokens').timeBased().everyDays(1).atHour(2).create();
  ScriptApp.newTrigger('hrmsSheetChanged').forSpreadsheet(SpreadsheetApp.getActiveSpreadsheet()).onChange().create();
  Logger.log('Installed: cleanupExpiredTokens runs daily at about 02:00; hrmsSheetChanged refreshes the HRMS lists after a direct sheet edit.');
}

function cleanupExpiredTokens() {
  Logger.log(Tokens.cleanup() + ' expired link token(s) removed.');
}

function requireOwner_() {
  const active = String(Session.getActiveUser().getEmail() || '').toLowerCase();
  const owner = String(Session.getEffectiveUser().getEmail() || '').toLowerCase();
  if (!active || active !== owner) {
    throw new Error('This function can only be run by the script owner from the Apps Script editor.');
  }
}


// ============================================================================
// SETUP ENGINE
// ============================================================================
const Setup_ = {
  run_(dry) {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const rep = { dryRun: dry, created: [], addedColumns: [], settingsAdded: [], folders: [], notes: [], warnings: [] };

    SCHEMA.forEach(s => this.ensureSheet_(ss, s, dry, rep));
    this.ensureSettings_(ss, dry, rep);

    if (!dry) {
      Auth.secret_();
      this.ensureFolders_(rep);
      this.checkAdmin_(rep);
      SpreadsheetApp.flush();
      ['settings', 'users', 'dash'].forEach(ns => Cache_.bump(ns));
      Db.reset();
      Audit.log(null, 'setupDatabase', 'system', {
        created: rep.created, columns: rep.addedColumns.length, settings: rep.settingsAdded.length
      });
    }

    rep.pending = rep.created.length + rep.addedColumns.reduce((a, x) => a + x.columns.length, 0) + rep.settingsAdded.length;
    rep.ok = rep.warnings.length === 0 && (dry ? rep.pending === 0 : true);
    return rep;
  },

  columnsFor_(s) {
    let cols = s.columns.slice();
    (s.extras || []).forEach(x => {
      let on = false;
      try { on = !!x.when(); } catch (e) { on = false; }
      if (on) cols = cols.concat(x.columns);
    });
    return cols;
  },

  ensureSheet_(ss, s, dry, rep) {
    const def = SHEETS[s.key];
    const columns = this.columnsFor_(s);
    let sh = ss.getSheetByName(def.name);

    // 1. Create Sheet if missing
    if (!sh) {
      rep.created.push(def.name);
      if (dry) return;
      sh = ss.insertSheet(def.name);
      const hr = def.headerRow === 'auto' ? 1 : def.headerRow;
      if (sh.getMaxColumns() < columns.length) {
        sh.insertColumnsAfter(sh.getMaxColumns(), columns.length - sh.getMaxColumns());
      }
      sh.getRange(hr, 1, 1, columns.length).setValues([columns]);
      this.seed_(sh, s, hr, rep);
      beautifySheet_(sh, hr);
      return;
    }

    // 2. Identify header row
    const lastCol = Math.max(sh.getLastColumn(), 1);
    let hr = def.headerRow;
    if (hr === 'auto') {
      const top = sh.getRange(1, 1, Math.max(1, Math.min(15, sh.getLastRow())), lastCol).getValues();
      hr = detectHeaderRow_(top, def.detect);
      if (!hr) {
        rep.warnings.push(`${def.name}: Header row containing "${def.detect}" was not found.`);
        return;
      }
    }
    if (sh.getLastRow() < hr) {
      rep.warnings.push(`${def.name}: Header row ${hr} is empty. Skipped.`);
      return;
    }
    const headers = sh.getRange(hr, 1, 1, lastCol).getValues()[0].map(h => String(h).trim());
    const have = new Set(headers.map(norm_).filter(Boolean));

    if (s.mustHave && !s.mustHave.some(c => have.has(norm_(c)))) {
      rep.warnings.push(`${def.name}: Missing key identifier columns. Skipped to prevent overwriting.`);
      return;
    }

    // 3. Add missing columns in their place: right after the nearest earlier column of the schema
    //    (so a new Candidate_Data column lands inside its own STEP, not at the far right)
    const missing = columns.filter(c => !have.has(norm_(c)));
    if (missing.length > 0) {
      rep.addedColumns.push({ sheet: def.name, headerRow: hr, columns: missing });
      if (!dry) {
        missing.forEach(c => {
          const cur = sh.getRange(hr, 1, 1, Math.max(sh.getLastColumn(), 1)).getValues()[0].map(norm_);
          let after = -1;
          for (let i = columns.indexOf(c) - 1; i >= 0 && after < 0; i--) {
            const at = cur.indexOf(norm_(columns[i]));
            if (at >= 0) after = at + 1;
          }
          if (after < 0) after = sh.getLastColumn();          // no earlier neighbour: add at the end
          sh.insertColumnAfter(after);
          const col = after + 1;
          sh.getRange(hr, col).setValue(c);
          // The new column copies the format of its left neighbour; drop any dropdown it inherited
          if (sh.getMaxRows() > hr) sh.getRange(hr + 1, col, sh.getMaxRows() - hr, 1).clearDataValidations();
        });
      }
    }

    // Beautify and clean layout during live run
    if (!dry) {
      beautifySheet_(sh, hr);
    }
  },

  seed_(sh, s, hr, rep) {
    if (s.seed === 'questions') {
      const q = [
        ['Q1', 'Communication skills and clarity', 10],
        ['Q2', 'Relevant experience for the role', 10],
        ['Q3', 'Technical / domain knowledge', 10],
        ['Q4', 'Salary expectation and notice period fit', 10],
        ['Q5', 'Attitude and level of interest', 10]
      ];
      sh.getRange(hr + 1, 1, q.length, 3).setValues(q);
      rep.notes.push('Added 5 default questions to Calling_Questions.');
    }
  },

  ensureSettings_(ss, dry, rep) {
    const sh = ss.getSheetByName(SHEETS.SETTINGS.name);
    const existing = new Set();
    if (sh && sh.getLastRow() > 1) {
      sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues().forEach(r => existing.add(String(r[0]).trim()));
    }
    const legacy = this.legacyValues_(ss);
    const rows = [];
    Settings.DEFAULTS.forEach(([k, v, type, desc]) => {
      if (existing.has(k)) return;
      const fromOld = legacy[k] !== undefined;
      rows.push([k, fromOld ? legacy[k] : v, type, desc, 'setupDatabase', new Date()]);
      rep.settingsAdded.push(k + (fromOld ? ` (= ${legacy[k]}, migrated)` : ''));
    });
    if (dry || !rows.length) return;
    const target = ss.getSheetByName(SHEETS.SETTINGS.name);
    target.getRange(target.getLastRow() + 1, 1, rows.length, 6).setValues(rows);
  },

  legacyValues_(ss) {
    const out = {};
    Object.keys(LEGACY_CELLS).forEach(key => {
      const sh = ss.getSheetByName(SHEETS[key].name);
      if (!sh) return;
      Object.keys(LEGACY_CELLS[key]).forEach(a1 => {
        try {
          const v = sh.getRange(a1).getValue();
          const n = Number(v);
          if (v !== '' && v != null && !isNaN(n) && n > 0) out[LEGACY_CELLS[key][a1]] = n;
        } catch (e) {}
      });
    });
    return out;
  },

  ensureFolders_(rep) {
    Settings.map_ = null;
    Cache_.bump('settings');
    const rootId = Settings.str('FOLDER_ROOT');
    if (!rootId) { rep.warnings.push('FOLDER_ROOT is empty – Drive folders skipped.'); return; }
    let root;
    try { root = DriveApp.getFolderById(rootId); }
    catch (e) { rep.warnings.push('Could not access FOLDER_ROOT: ' + e.message); return; }

    Object.keys(SUB_FOLDERS).forEach(key => {
      if (Settings.str(key)) return;
      const name = SUB_FOLDERS[key];
      const it = root.getFoldersByName(name);
      const folder = it.hasNext() ? it.next() : root.createFolder(name);
      Settings.save(key, folder.getId(), 'setupDatabase');
      rep.folders.push(`${name} → ${folder.getId()}`);
    });
  },

  checkAdmin_(rep) {
    try {
      Users.reset();
      const admins = Users.all().filter(u => u.role === 'Admin' && u.status === 'Active');
      if (!admins.length) rep.warnings.push('Nobody has the HRMS role Admin in the Central Dashboard.');
    } catch (e) {
      rep.warnings.push('Could not read the users from the Central Dashboard: ' + e.message);
    }
  }
};


// ============================================================================
// BEAUTIFIER & LAYOUT ENGINE (PROFESSIONAL CORPORATE STYLING)
// ============================================================================
function beautifySheet_(sh, hr) {
  try {
    const lastCol = Math.max(sh.getLastColumn(), 1);
    const lastRow = Math.max(sh.getLastRow(), hr);

    // 1. Gridlines enabled for modern dashboard feel
    sh.setHiddenGridlines(false);

    // 2. Base typography & vertical alignment
    sh.getRange(1, 1, sh.getMaxRows(), sh.getMaxColumns())
      .setFontFamily(UI_CONFIG.FONT_FAMILY)
      .setVerticalAlignment('middle');

    // 3. Freeze Header Row
    if (hr > 0 && sh.getFrozenRows() !== hr) {
      sh.setFrozenRows(hr);
    }

    // 4. Header Styling (Slate Navy Executive Theme)
    const headerRange = sh.getRange(hr, 1, 1, lastCol);
    headerRange
      .setBackground(UI_CONFIG.HEADER_BG)
      .setFontColor(UI_CONFIG.HEADER_TEXT)
      .setFontSize(10)
      .setFontWeight('bold')
      .setHorizontalAlignment('center')
      .setWrap(true);

    sh.setRowHeight(hr, UI_CONFIG.HEADER_HEIGHT);

    // 5. Data Rows Height & Soft Borders
    if (lastRow > hr) {
      const dataRange = sh.getRange(hr + 1, 1, lastRow - hr, lastCol);
      dataRange.setFontSize(10);
      try {
        sh.setRowHeights(hr + 1, lastRow - hr, UI_CONFIG.DATA_ROW_HEIGHT);
      } catch (e) {}

      // Subtle light border on data table
      sh.getRange(hr, 1, (lastRow - hr) + 1, lastCol)
        .setBorder(true, true, true, true, true, true, UI_CONFIG.BORDER_COLOR, SpreadsheetApp.BorderStyle.SOLID);
    }

    // 6. Delete unnecessary trailing columns (prevents endless right horizontal scrolling)
    const maxCols = sh.getMaxColumns();
    if (maxCols > lastCol) {
      sh.deleteColumns(lastCol + 1, maxCols - lastCol);
    }

    // 7. Delete unnecessary trailing rows (keeps file fast, tight, and removes huge blank gaps)
    const maxRows = sh.getMaxRows();
    const desiredRows = Math.max(lastRow + UI_CONFIG.EXTRA_BUFFER_ROWS, hr + 15);
    if (maxRows > desiredRows) {
      sh.deleteRows(desiredRows + 1, maxRows - desiredRows);
    }

    // 8. Auto-adjust column widths with minimum & maximum caps
    for (let c = 1; c <= lastCol; c++) {
      sh.autoResizeColumn(c);
      const currWidth = sh.getColumnWidth(c);
      if (currWidth < UI_CONFIG.MIN_COL_WIDTH) {
        sh.setColumnWidth(c, UI_CONFIG.MIN_COL_WIDTH);
      } else if (currWidth > UI_CONFIG.MAX_COL_WIDTH) {
        sh.setColumnWidth(c, UI_CONFIG.MAX_COL_WIDTH);
      } else {
        sh.setColumnWidth(c, currWidth + 12); // Extra padding for breathing space
      }
    }
  } catch (err) {
    Logger.log(`Warning styling ${sh.getName()}: ${err.message}`);
  }
}

function styleHeader_(range) {
  return range.setFontWeight('bold')
              .setBackground(UI_CONFIG.HEADER_BG)
              .setFontColor(UI_CONFIG.HEADER_TEXT)
              .setVerticalAlignment('middle')
              .setHorizontalAlignment('center')
              .setWrap(true);
}

function logSetupReport_(r) {
  const L = [];
  L.push(r.dryRun ? '===== DATABASE CHECK (DRY RUN) =====' : '===== DATABASE SETUP & BEAUTIFY COMPLETE =====');
  L.push('Sheets Created: ' + (r.created.length ? r.created.join(', ') : 'none'));
  if (r.addedColumns.length) {
    r.addedColumns.forEach(a => L.push(`Columns Added → ${a.sheet} (Row ${a.headerRow}): ${a.columns.join(', ')}`));
  } else {
    L.push('Columns: Up to date.');
  }
  L.push('Settings Added: ' + (r.settingsAdded.length ? r.settingsAdded.join(' | ') : 'none'));
  r.folders.forEach(f => L.push('Folder: ' + f));
  r.notes.forEach(n => L.push('Note: ' + n));
  r.warnings.forEach(w => L.push('WARNING: ' + w));
  if (r.dryRun) L.push(r.pending ? 'Action required: Run setupDatabase().' : 'Database is fully configured.');
  Logger.log(L.join('\n'));
}


// ============================================================================
// ROUTES  (System tab: Settings, Database Health, Refresh button)
// ============================================================================
function routes_system_() {
  return {
    'settings.list':  { roles: ['Admin'], handler: () => Settings.listForAdmin() },
    'settings.save':  { roles: ['Admin'], handler: (p, ctx) => {
      const v = withLock_(() => Settings.save(p.key, p.value, ctx.user.email));
      Audit.log(ctx.user, 'settings.save', p.key, String(v));
      Cache_.bump('dash');
      return { key: p.key, value: v };
    } },
    'system.health':  { roles: ['Admin'], handler: () => Setup_.run_(true) },
    'system.refresh': { handler: () => {
      ['dash', 'settings', 'users'].forEach(ns => Cache_.bump(ns));
      return { done: true };
    } }
  };
}

/** One-time: gives an APP-xxxxx Candidate ID to every Master Job Application row that has none */
function backfillApplicationIds() {
  requireOwner_();
  withLock_(() => {
    Db.reset('MJA');
    const t = Db.table('MJA');
    if (!t.has('Candidate ID')) throw new Error('Master Job Application has no "Candidate ID" column.');
    let n = 0;
    t.rows.forEach((r, ri) => {
      if (!isRealName_(t.str(r, 'Candidate_Name')) || t.str(r, 'Candidate ID')) return;
      t.update(t.rowNumber(ri), { 'Candidate ID': Screening.nextApplicationId_(t) });
      n++;
    });
    Logger.log(n + ' applicant(s) got a Candidate ID.');
  }, 30000);
}



// ============================================================================
// CANDIDATE_DATA BUILDER  (FMS format, see CANDIDATE_LAYOUT at the top of this file)
// ============================================================================
/**
 * Step 1 of 2. Builds a NEW sheet "Candidate_Data_NEW" in the FMS layout and copies every
 * existing candidate into it by column name. Columns of the old sheet that the HRMS does not
 * use are kept at the far right under "OTHER", so no data is lost. The old sheet is not touched.
 */
function buildCandidateSheet() {
  requireOwner_();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const HR = SHEETS.CANDIDATES.headerRow;
  const NEW_NAME = SHEETS.CANDIDATES.name + '_NEW';
  if (ss.getSheetByName(NEW_NAME)) throw new Error(`Sheet "${NEW_NAME}" already exists. Delete it, then run again.`);

  // 1. Column plan
  const groups = CANDIDATE_LAYOUT.map(g => Object.assign({}, g));
  let cols = [];
  groups.forEach(g => { g.start = cols.length + 1; cols = cols.concat(g.cols); });

  // 2. Existing candidates, read by header name
  const old = ss.getSheetByName(SHEETS.CANDIDATES.name);
  let oldHead = [], oldRows = [];
  if (old && old.getLastRow() > HR) {
    const lc = old.getLastColumn();
    oldHead = old.getRange(HR, 1, 1, lc).getValues()[0].map(h => String(h).trim());
    const nameI = oldHead.findIndex(h => norm_(h) === 'candidatename');
    const reqI = oldHead.findIndex(h => norm_(h) === 'requestno');
    oldRows = old.getRange(HR + 1, 1, old.getLastRow() - HR, lc).getValues()
      .filter(r => (nameI >= 0 && String(r[nameI]).trim()) || (reqI >= 0 && String(r[reqI]).trim()));
  }
  const want = new Set(cols.map(norm_));
  const extra = [];
  oldHead.forEach((h, i) => {
    if (!h || want.has(norm_(h)) || extra.some(x => norm_(x) === norm_(h))) return;
    if (oldRows.some(r => r[i] !== '' && r[i] != null)) extra.push(h);
  });
  if (extra.length) {
    groups.push({ step: 'OTHER', what: 'Kept from the old sheet', who: '', how: 'Not used by the HRMS', when: '',
                  color: '#64748b', cols: extra, start: cols.length + 1 });
    cols = cols.concat(extra);
  }
  const n = cols.length;
  const idx = h => cols.findIndex(c => norm_(c) === norm_(h));

  // 3. New sheet, sized to the data plus 30 spare rows
  const sh = ss.insertSheet(NEW_NAME);
  const rowsNeeded = HR + Math.max(oldRows.length, 1) + 30;
  if (sh.getMaxColumns() < n) sh.insertColumnsAfter(sh.getMaxColumns(), n - sh.getMaxColumns());
  else if (sh.getMaxColumns() > n) sh.deleteColumns(n + 1, sh.getMaxColumns() - n);
  if (sh.getMaxRows() < rowsNeeded) sh.insertRowsAfter(sh.getMaxRows(), rowsNeeded - sh.getMaxRows());
  else if (sh.getMaxRows() > rowsNeeded) sh.deleteRows(rowsNeeded + 1, sh.getMaxRows() - rowsNeeded);
  sh.getRange(1, 1, sh.getMaxRows(), n).setFontFamily(UI_CONFIG.FONT_FAMILY).setFontSize(10).setVerticalAlignment('middle');

  // 4. Rows 1-6: date/time + STEPS / What / Who / How / When (column A holds the row labels)
  const top = [];
  for (let r = 0; r < 6; r++) top.push(new Array(n).fill(''));
  ['', 'STEPS', 'What', 'Who', 'How', 'When'].forEach((v, r) => { top[r][0] = v; });
  top[0][1] = 0.375;
  groups.forEach(g => {
    const c = Math.max(g.start, 2) - 1;
    const when = g.whenSla ? Settings.num(g.whenSla, 1) + ' day(s) after the previous step' : (g.when || '');
    [g.step, g.what, g.who, g.how, when].forEach((v, i) => { top[i + 1][c] = v; });
  });
  sh.getRange(1, 1, 6, n).setValues(top);
  sh.getRange(1, 1).setFormula('=NOW()').setNumberFormat('dd/MM/yyyy HH:mm:ss');
  sh.getRange(1, 2).setNumberFormat('0.000');
  sh.getRange(2, 1, 5, 1).setFontWeight('bold').setBackground('#0f172a').setFontColor('#ffffff');

  groups.forEach(g => {
    const c = Math.max(g.start, 2);
    const w = g.start + g.cols.length - c;
    if (w < 1) return;
    for (let r = 2; r <= 6; r++) {
      const rg = sh.getRange(r, c, 1, w);
      if (w > 1) rg.merge();
      rg.setHorizontalAlignment('center').setWrap(true);
    }
    sh.getRange(2, c, 1, w).setBackground(g.color).setFontColor('#ffffff').setFontWeight('bold');
    sh.getRange(3, c, 4, w).setBackground(tint_(g.color, 0.85)).setFontColor('#0f172a');
    sh.getRange(3, c, 1, w).setFontWeight('bold');
    sh.getRange(2, c, 5, w).setBorder(true, true, true, true, null, null, '#ffffff', SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
  });

  // 5. Row 7: column headers (Planned = amber, Actual = green, Timedelay = red)
  sh.getRange(HR, 1, 1, n).setValues([cols]);
  styleHeader_(sh.getRange(HR, 1, 1, n));
  sh.setRowHeight(HR, 42);
  cols.forEach((h, i) => {
    const k = norm_(h);
    const bg = /^planned/.test(k) ? '#b45309' : /^actual/.test(k) ? '#047857' : /^timedelay/.test(k) ? '#be123c' : '';
    if (bg) sh.getRange(HR, i + 1).setBackground(bg);
  });

  // 6. Candidates, copied by column name (Timedelay columns are left to their formulas)
  const delayNames = new Set(groups.filter(g => g.delay).map(g => norm_(g.delay[0])));
  if (oldRows.length) {
    const map = cols.map(h => delayNames.has(norm_(h)) ? -1 : oldHead.findIndex(o => norm_(o) === norm_(h)));
    sh.getRange(HR + 1, 1, oldRows.length, n).setValues(oldRows.map(r => map.map(i => (i < 0 ? '' : r[i]))));
  }

  // 7. Formats and Timedelay formulas (one ARRAYFORMULA per column, written in the header cell)
  const body = sh.getMaxRows() - HR;
  cols.forEach((h, i) => {
    const k = norm_(h);
    if (/^(planned|actual)/.test(k) || /(timestamp|date|at|time|followup)$/.test(k)) {
      sh.getRange(HR + 1, i + 1, body, 1).setNumberFormat('dd-MMM-yyyy HH:mm');
    }
  });
  const nameCol = colLetter_(idx('Candidate_Name') + 1);
  const s = HR + 1;
  groups.filter(g => g.delay).forEach(g => {
    const [d, from, to] = g.delay.map(idx);
    if (d < 0 || from < 0 || to < 0) return;
    const F = colLetter_(from + 1), T = colLetter_(to + 1);
    sh.getRange(HR, d + 1).setFormula(
      `={"${cols[d]}";ARRAYFORMULA(IF(LEN(${nameCol}${s}:${nameCol})=0,"",IF(${F}${s}:${F}="","",` +
      `IFERROR(ROUND(IF(${T}${s}:${T}="",$A$1,${T}${s}:${T})-${F}${s}:${F},2),""))))}`);
    sh.getRange(s, d + 1, body, 1).setNumberFormat('0.00');
  });

  sh.setFrozenRows(HR);
  sh.setFrozenColumns(1);
  sh.setColumnWidths(1, n, 130);
  SpreadsheetApp.flush();
  Logger.log(`"${NEW_NAME}" is ready: ${n} columns, ${oldRows.length} candidate(s) copied.` +
    (extra.length ? ` Kept old columns under OTHER: ${extra.join(', ')}.` : '') +
    ' Check it, then run switchToNewCandidateSheet().');
}

/**
 * Step 2 of 2. Renames the old sheet to "Candidate_Data_OLD_<date>" and the new one to "Candidate_Data".
 * Refuses if candidates were added to the old sheet after the new one was built.
 */
function switchToNewCandidateSheet() {
  requireOwner_();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const name = SHEETS.CANDIDATES.name;
  const HR = SHEETS.CANDIDATES.headerRow;
  const neu = ss.getSheetByName(name + '_NEW');
  if (!neu) throw new Error('Run buildCandidateSheet() first.');
  const count = sh => {
    if (!sh || sh.getLastRow() <= HR) return 0;
    const head = sh.getRange(HR, 1, 1, sh.getLastColumn()).getValues()[0].map(norm_);
    const i = head.indexOf('candidatename');
    if (i < 0) return 0;
    return sh.getRange(HR + 1, i + 1, sh.getLastRow() - HR, 1).getValues().filter(r => String(r[0]).trim()).length;
  };
  let oldName = '';
  withLock_(() => {
    const old = ss.getSheetByName(name);
    const a = count(old), b = count(neu);
    if (a > b) throw new Error(`${name} has ${a} candidates but ${name}_NEW has ${b}. Delete ${name}_NEW and run buildCandidateSheet() again.`);
    if (old) { oldName = name + '_OLD_' + fmtDate_(new Date(), 'yyyyMMdd_HHmm'); old.setName(oldName); }
    neu.setName(name);
  }, 30000);
  Db.reset();
  Cache_.bump('dash');
  Logger.log(`Done. "${name}" now uses the new layout.` + (oldName ? ` The old sheet is kept as "${oldName}".` : ''));
}

/** Mixes a hex colour with white (amt 0..1) */
function tint_(hex, amt) {
  const h = String(hex).replace('#', '');
  return '#' + [0, 2, 4].map(i => {
    const v = parseInt(h.substr(i, 2), 16);
    return Math.round(v + (255 - v) * amt).toString(16).padStart(2, '0');
  }).join('');
}

/** 1 → A, 27 → AA */
function colLetter_(n) {
  let s = '';
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}




// ============================================================================
// ONE-TIME CLEAN-UP: old application-form columns
// ============================================================================
/** Columns of the old candidate form that are no longer asked */
const OLD_FORM_COLUMNS = [
  'Age', 'Current_status Employed/Unemployed', 'If Employed Notice_period Time', 'Reason for Leaving Last Job',
  'What work/project have you done that you’re most proud of?', 'Why this role, and why now?'
];

/**
 * Deletes OLD_FORM_COLUMNS from Master Job Application and Candidate_Data.
 * A hidden backup copy of each sheet is made first (<sheet>_BACKUP_<date>); delete it once you are happy.
 * Run from the Apps Script editor. Running it again does nothing if the columns are already gone.
 */
function removeOldFormColumns() {
  requireOwner_();
  const norm = s => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, '');
  const drop = OLD_FORM_COLUMNS.map(norm);
  withLock_(() => {
    ['MJA', 'CANDIDATES'].forEach(key => {
      Db.reset(key);
      const t = Db.tryTable(key);
      if (!t) { Logger.log(key + ': sheet not found, skipped.'); return; }
      const cols = [];
      t.headers.forEach((h, i) => { if (h && drop.indexOf(norm(h)) >= 0) cols.push(i + 1); });
      if (!cols.length) { Logger.log(t.def.name + ': nothing to remove.'); return; }
      const names = cols.map(c => t.headers[c - 1]);
      const backup = t.sheet.copyTo(t.sheet.getParent())
        .setName(t.def.name + '_BACKUP_' + fmtDate_(new Date(), 'yyyyMMdd_HHmm'));
      backup.hideSheet();
      cols.sort((a, b) => b - a).forEach(c => t.sheet.deleteColumn(c));   // right to left, so positions stay valid
      Db.reset(key);
      Logger.log(`${t.def.name}: removed ${cols.length} column(s): ${names.join(', ')}. Backup: ${backup.getName()} (hidden).`);
    });
  }, 30000);
  Cache_.bump('dash');
}



// ============================================================================
// ONE-TIME: fill "Final Status of candidate" for candidates decided before it existed
// ============================================================================
/**
 * Writes "Rejected at <step>" / "Pipeline at <step>" / "Hired" for every Candidate_Data row whose
 * "Final Status of candidate" is still empty. Who did it is taken from the step's own column where one
 * exists (Screened_By, Caller_Name), otherwise it is left as "Before tracking". Safe to run again.
 */
function backfillFinalStatus() {
  requireOwner_();
  withLock_(() => {
    Db.reset('CANDIDATES');
    const t = Db.table('CANDIDATES');
    const C = Transition.OUTCOME_COLS;
    if (!t.has(C.text)) throw new Error(`Candidate_Data has no "${C.text}" column. Run setupDatabase() first.`);
    const actorOf = { prescreen: 'Screened_By', calling: 'Caller_Name' };
    let n = 0;
    t.rows.forEach((r, ri) => {
      if (!t.str(r, 'Candidate ID') || t.str(r, C.text)) return;
      const rd = Pipeline.reader(t, r);
      const loc = Pipeline.locate(rd);
      const text = Transition.outcomeText_(loc);
      if (!text) return;
      const st = STAGE_BY_KEY[loc.key];
      const at = loc.type === 'hired' ? toDate_(rd.raw('Actual10')) : (st && st.actualCol ? toDate_(rd.raw(st.actualCol)) : null);
      const patch = {};
      patch[C.text] = text;
      patch[C.by] = (actorOf[loc.key] && rd.s(actorOf[loc.key])) || 'Before tracking';
      patch[C.at] = at || '';
      t.update(t.rowNumber(ri), patch, { ignoreMissing: true });
      n++;
    });
    Logger.log(n + ' candidate(s) got a Final Status.');
  }, 30000);
  Cache_.bump('dash');
}

/** Run once from the editor: creates the Dropdowns sheet with sample rows */
function setupDropdownSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEETS.DROPDOWNS.name);
  if (!sh) sh = ss.insertSheet(SHEETS.DROPDOWNS.name);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, 3).setValues([['Designation', 'Department', 'Work_Location']]).setFontWeight('bold');
    sh.getRange(2, 1, 3, 3).setValues([
      ['Software Engineer', 'IT', 'Bhopal'],
      ['Accountant', 'Finance', 'Delhi'],
      ['HR Executive', 'HR', 'Pune']
    ]);
    sh.setFrozenRows(1);
  }
}
/** Logs the size of every HRMS sheet: a sheet much bigger than its data reads slowly */
function checkSheetSizes() {
  requireOwner_();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  SCHEMA.forEach(s => {
    const sh = ss.getSheetByName(SHEETS[s.key].name);
    if (sh) Logger.log(`${sh.getName()}: ${sh.getLastRow()} rows x ${sh.getLastColumn()} columns = ${sh.getLastRow() * sh.getLastColumn()} cells`);
  });
}

// ============================================================================
// ONE-TIME: approve every requisition in FMS (for migrated / already running jobs)
// ============================================================================
/**
 * approveAllRequisitions()   Approves every requisition that is not approved yet. No emails are sent.
 *   - Each approval step (HR / Management / MD in use) is set to Approved, "<Step>_Approved_By" = "Data migration".
 *   - Approval_Status = Approved. Actual_Approved keeps its value; if empty it becomes the creation date,
 *     so "approval to offer / joining" days on the dashboard stay realistic. Planned2 (JD posting date) is set if empty.
 *   - Rejected requisitions are left alone. To approve those too, run approveAllRequisitions(true).
 * previewApproveAll() shows what would change without writing anything.
 */
function previewApproveAll() { Logger.log(approveAllRequisitions_(false, true).join('\n')); }
function approveAllRequisitions(includeRejected) { Logger.log(approveAllRequisitions_(includeRejected === true, false).join('\n')); }

function approveAllRequisitions_(includeRejected, dry) {
  requireOwner_();
  const log = [];
  withLock_(() => {
    Db.reset('FMS');
    const t = Db.table('FMS');
    const stages = Jobs.stages();
    const now = new Date();
    let n = 0, skippedRejected = 0, already = 0;
    t.rows.forEach((r, ri) => {
      const id = t.str(r, 'Request_No');
      if (!id) return;
      const status = t.str(r, 'Approval_Status');
      if (status === 'Approved') { already++; return; }
      if (status === 'Rejected' && !includeRejected) { skippedRejected++; return; }

      const patch = { Approval_Status: 'Approved' };
      stages.forEach(s => {
        patch[s.statusCol] = 'Approved';
        const C = APPROVAL_STEP_COLS[s.key];
        if (C) { patch[C.by] = 'Data migration'; patch[C.at] = now; }
      });
      const done = toDate_(t.get(r, 'Actual_Approved')) || toDate_(t.get(r, 'Timestamp')) || now;
      patch.Actual_Approved = done;
      if (!t.get(r, 'Planned2')) patch.Planned2 = addDays_(done, Settings.num('JD_POST_TAT_DAYS', 1));
      if (!t.str(r, 'Closing_Status')) patch.Closing_Status = 'Open';
      log.push(`${id}: ${status || 'Pending'} -> Approved`);
      n++;
      if (!dry) t.update(t.rowNumber(ri), patch, { ignoreMissing: true });
    });
    log.unshift(`${dry ? 'PREVIEW: would approve' : 'Approved'} ${n} requisition(s). Already approved: ${already}. Rejected left as they are: ${skippedRejected}.`);
    if (!dry) {
      Audit.log(null, 'approveAllRequisitions', 'FMS', { approved: n, includeRejected });
      Cache_.bump('dash');
    }
  }, 45000);
  return log;
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// SECTION: Tracker  -  CANDIDATE TRACKER sync and import
////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * ============================================================================
 *  IFH HRMS v2  —  Setup.gs [Tracker]   (HRMS ↔ IFH Candidate Tracker)
 * ============================================================================
 *  The Candidate Tracker is a SEPARATE spreadsheet with the client's 27 columns. Its users have no
 *  access to the HRMS. This file (in the HRMS project) keeps it up to date.
 *
 *  syncTracker()  (every 15 minutes once installTrackerSync() has been run, or by hand)
 *    1. Every HRMS applicant / candidate gets one tracker row, found by Request Number + Mobile
 *       (Email when there is no mobile). Rows are never matched by position, so sorting is safe.
 *    2. Columns that belong to the HRMS (name, contact, CTC, Status ...) are written from the HRMS.
 *       Status is the client's wording of the HRMS step (TRACKER_STATUS below).
 *    3. Columns the tracker team owns (Other Remarks, Skills, Relevant Experience, AI Suitability Score,
 *       Offered Designation, Resignation Received, Other Joining Related Remarks) are read from the
 *       tracker and saved in Candidate_Data, so nothing typed there is lost.
 *    4. Offered CTC and DOJ come from the HRMS once the HRMS has them; until then the tracker value stays.
 *    5. Tracker rows that match nobody in the HRMS are IMPORTED into the HRMS first (TrackerImport):
 *         CV Screen From Source / CV Not Relevant → Master Job Application (pending / rejected applicant)
 *         any later status → Candidate_Data, placed on that step; earlier steps are marked done
 *         (IQ Testing and Assessment are bypassed: they are not part of the tracker process)
 *       A row that cannot be imported stays in the tracker with its Name cell in red and the reason in
 *       a note on that cell. Once it is fixed, the next sync imports it.
 *  S.No (A) and Outcome (R) are formulas in the tracker and are never written.
 * ============================================================================
 */

const TRACKER_SYNC = {
  SHEET_ID: '1XC-CGof05n5a9y_5dKryKH_qv_go7Nbcp0Xwkq3oda0',
  SHEET: 'Candidate Tracker',
  HEADER_ROW: 4,
  FIRST_ROW: 5,
  EVERY_MINUTES: 15,

  /** Tracker header → HRMS column (Candidate_Data / Master Job Application). Written from the HRMS. */
  FROM_HRMS: {
    'Request Number': { cand: 'Request_No', mja: 'Link Job ID' },
    'Function / Department Name': 'Department',
    'Role': 'Designation',
    'Name': 'Candidate_Name',
    'Mobile': 'Candidate_Contact',
    'Email': 'Candidate_email',
    'Qualification': 'Qualification',
    'Other Qualification': 'Other_Qualification',
    'Current Company': 'Current_Company',
    'Previous Companies worked for': 'Previous_Companies',
    'Nos. of years of experience': 'Total_experience',
    'Current Location': 'Current_Location',
    'Permanent Location': 'Permanent_Location',
    'CTC': 'Current CTC',
    'Expected CTC': 'Expected_CTC'
  },

  /** Owned by the tracker team; saved in Candidate_Data (new columns, see Setup.gs [System]) */
  OWNED: {
    'Other Remarks': 'Tracker_Remarks',
    'Skills': 'Skills',
    'Relevant Experience': 'Relevant_Experience',
    'AI Suitability Score': 'AI_Suitability_Score',
    'Offered Designation': 'Offered_Designation',
    'Resignation Received (Yes / No)': 'Resignation_Received',
    'Other Joining Related Remarks': 'Joining_Remarks'
  },

  /** The HRMS value wins once it exists; until then the tracker value is kept */
  HRMS_FIRST: {
    'Offered CTC': ['Offer_CTC', 'Final_Offered_CTC'],
    'DOJ': ['Joining_Date']
  },

  NUMBER_COLS: ['Nos. of years of experience', 'CTC', 'Expected CTC', 'Offered CTC']
};

/** HRMS step → the client's status wording (exactly the tracker dropdown values) */
const TRACKER_STATUS = {
  CV: 'CV Screen From Source',
  L1: '1st Level Validation Discussion by Recruiter',
  L2: '2nd Level Interaction by HR Head',
  L3: '3rd Level Interaction by Management',
  L4: '4th Level Discussion by Management',
  SALARY: 'Salary - HR Discussion',
  OFFER: 'Offer Rollout',
  ACCEPTED: 'Offer Accepted',
  JOINED: 'Joined',
  REGRET: 'Offer Regret',
  NEG_FAIL: 'Negotiation - Offer Stage Failed',
  CV_NOT: 'CV Not Relevant',
  REJ_L1: 'Reject during CV Validation',
  REJ_L2: 'Reject in 2nd Level by HR Head',
  REJ_L3: 'Reject in 3rd Level Management Round',
  REJ_L4: 'Reject in 4th Level Management Round',

  /** Step a candidate is on → status */
  ACTIVE: { prescreen: 'CV', calling: 'L1', iqtest: 'L1', assessment: 'L1', mid_interview: 'L2',
            final_interview: 'L3', negotiation: 'SALARY', decision: 'OFFER' },
  /** Step a candidate was rejected at → status */
  REJECTED: { prescreen: 'CV_NOT', calling: 'REJ_L1', iqtest: 'REJ_L1', assessment: 'REJ_L1', mid_interview: 'REJ_L2',
              final_interview: 'REJ_L3', negotiation: 'NEG_FAIL', decision: 'REGRET' }
};

/**
 * Tracker row (not in the HRMS yet) → new HRMS applicant / candidate on the right step.
 * Imports go through the same columns the HRMS itself writes, so every page shows them correctly.
 */
const TrackerImport = {
  ACTOR: 'Candidate Tracker',

  /** Client status → where the person is placed in the HRMS */
  PLACE: {
    'CV Screen From Source':                        { mja: 'Pending' },
    'CV Not Relevant':                              { mja: 'Rejected' },
    '1st Level Validation Discussion by Recruiter': { at: 'calling' },
    '2nd Level Interaction by HR Head':             { at: 'mid_interview' },
    '3rd Level Interaction by Management':          { at: 'final_interview' },
    '4th Level Discussion by Management':           { at: 'final_interview', round: 2 },
    'Salary - HR Discussion':                       { at: 'negotiation' },
    'Offer Rollout':                                { at: 'decision', offer: true },
    'Offer Accepted':                               { hired: true },
    'Joined':                                       { hired: true, joined: true },
    'Reject during CV Validation':                  { rejectAt: 'calling' },
    'Reject in 2nd Level by HR Head':               { rejectAt: 'mid_interview' },
    'Reject in 3rd Level Management Round':         { rejectAt: 'final_interview' },
    'Reject in 4th Level Management Round':         { rejectAt: 'final_interview', round: 2 },
    'Negotiation - Offer Stage Failed':             { rejectAt: 'negotiation' },
    'Offer Regret':                                 { rejectAt: 'decision' }
  },

  /** Problems with a row, '' when it can be imported */
  check_(v, jobs) {
    const S = TrackerSync;
    const place = this.PLACE[v.Status];
    if (!String(v['Request Number'] || '').trim()) return 'Request Number is empty.';
    if (!jobs[String(v['Request Number']).trim()]) return `Request Number ${v['Request Number']} is not in the HRMS.`;
    if (!String(v.Name || '').trim()) return 'Name is empty.';
    if (v.Mobile && !S.mobile_(v.Mobile)) return 'Mobile must be a 10-digit number.';
    if (!S.mobile_(v.Mobile) && !String(v.Email || '').trim()) return 'Mobile or Email is needed.';
    if (v.Email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v.Email).trim())) return 'Email is not valid.';
    if (!v.Status) return 'Status is empty.';
    if (!place) return `Status "${v.Status}" is not one of the dropdown values.`;
    const ctc = Number(S.num_(v['Offered CTC']));
    if ((place.offer || place.hired) && !(ctc > 0)) return `Offered CTC is needed for "${v.Status}".`;
    if (place.joined && !toDate_(v.DOJ)) return 'DOJ is needed for "Joined".';
    return '';
  },

  /** Columns common to both sheets, from the tracker row */
  base_(v, job, isMja) {
    const S = TrackerSync, C = TRACKER_SYNC;
    const out = {};
    Object.keys(C.FROM_HRMS).forEach(h => {
      const col = typeof C.FROM_HRMS[h] === 'string' ? C.FROM_HRMS[h] : C.FROM_HRMS[h][isMja ? 'mja' : 'cand'];
      let x = v[h];
      if (h === 'Mobile') x = S.mobile_(x);
      else if (C.NUMBER_COLS.includes(h)) x = S.num_(x);
      if (x !== '' && x != null) out[col] = typeof x === 'string' ? x.trim() : x;
    });
    if (!out.Department) out.Department = job.department;
    if (!out.Designation) out.Designation = job.title;
    out.Source = 'Candidate Tracker';
    return out;
  },

  /** Applicant row for Master Job Application */
  mjaPatch_(v, job, place, now, batch, t) {
    const p = this.base_(v, job, true);
    p.Timestamp = now;
    p.Status = place.mja;
    p.Added_By = this.ACTOR + ' (' + batch + ')';
    if (v['Other Remarks']) p.Candidate_Remarks = String(v['Other Remarks']);
    if (place.mja === 'Rejected') Object.assign(p, { Screening_Remarks: 'CV Not Relevant (from the Candidate Tracker)', Screened_By: this.ACTOR, Screened_At: now });
    if (t.has('Candidate ID')) p['Candidate ID'] = this.nextAppId_(t);
    return p;
  },

  /** Next "APP-00001" reference (same format as the Pre-Screening "Add candidate") */
  nextAppId_(t) {
    if (typeof Screening.nextApplicationId_ === 'function') return Screening.nextApplicationId_(t);
    let max = 0;
    t.rows.forEach(r => { const m = t.str(r, 'Candidate ID').match(/^APP-(\d+)$/i); if (m) max = Math.max(max, Number(m[1])); });
    return 'APP-' + String(max + 1).padStart(5, '0');
  },

  /** Candidate_Data row placed on the step the status points to */
  candPatch_(v, job, place, now, batch) {
    const S = TrackerSync, C = TRACKER_SYNC;
    const p = this.base_(v, job, false);
    const who = this.ACTOR;
    const note = `Imported from the Candidate Tracker (${batch}): ${v.Status}`;
    Object.assign(p, {
      Timestamp: now, Created_Date: now, App_ID: 'TRACKER-' + batch,
      Screening_Status: 'Shortlisted', Screening_Remarks: note, Screened_By: who, Planned4: now, Actual4: now
    });
    Object.keys(C.OWNED).forEach(h => { if (String(v[h] == null ? '' : v[h]).trim() !== '') p[C.OWNED[h]] = v[h]; });

    const target = place.at || place.rejectAt || (place.hired ? 'hired' : 'decision');
    const keys = STAGES.map(s => s.key).filter(k => Pipeline.isEnabled(k));
    const stop = target === 'hired' ? keys.length : keys.indexOf(target);
    const ctc = S.num_(v['Offered CTC']);
    const doj = toDate_(v.DOJ);

    // Steps before the target: done (IQ Testing and Assessment are bypassed, the tracker has no such step)
    keys.slice(0, stop).forEach(k => {
      const st = STAGE_BY_KEY[k];
      if (k === 'decision') return;   // only reached through "hired", handled below
      if (k === 'negotiation') {
        p.Negotiation_Amount = ctc > 0 ? ctc : BYPASS;
        if (ctc > 0) p.Final_Offered_CTC = ctc;
        p.Negotiation_Remarks = note;
      } else {
        p[st.statusCol] = (k === 'iqtest' || k === 'assessment') ? BYPASS : st.pass[0];
        if (st.remarkCol) p[st.remarkCol] = k === 'iqtest' || k === 'assessment' ? 'Not part of the tracker process' : note;
        if (st.actorCol) p[st.actorCol] = who;
      }
      p[st.actualCol] = now;
    });

    if (place.at) {
      const st = STAGE_BY_KEY[place.at];
      p[st.plannedCol] = addDays_(now, Transition.plannedDays_(st.plannedCol));
      if (place.round === 2) p.Final_Interview_Remarks = 'At the 4th level (second management round). ' + note;
      if (place.offer) Object.assign(p, { Final_Status: 'Offer Sent', Offer_CTC: ctc, Offer_Date: now, HR_Remarks: note });
      if (place.offer && doj) p.Joining_Date = doj;
    } else if (place.rejectAt) {
      const st = STAGE_BY_KEY[place.rejectAt];
      if (place.rejectAt === 'negotiation') {
        // Same as "candidate did not agree" in the HRMS: closed at Final Decision, recorded as Negotiation
        Object.assign(p, { Final_Status: 'Rejected', Actual10: now, HR_Remarks: note, Negotiation_Remarks: note });
      } else {
        p[st.statusCol] = 'Rejected';
        p[st.actualCol] = now;
        if (st.remarkCol) p[st.remarkCol] = note + (place.round === 2 ? ' (4th level)' : '');
        if (place.rejectAt === 'decision' && ctc > 0) p.Offer_CTC = ctc;
      }
      p.Screening_Status = 'Rejected';
      p[Transition.OUTCOME_COLS.text] = 'Rejected at ' + st.label;
      p[Transition.OUTCOME_COLS.by] = who;
      p[Transition.OUTCOME_COLS.at] = now;
    } else {
      // Offer Accepted / Joined
      Object.assign(p, { Final_Status: 'Hired', Actual10: now, Offer_CTC: ctc, Offer_Date: now, HR_Remarks: note });
      if (doj) p.Joining_Date = doj;
      if (place.joined) Object.assign(p, { Joining_Confirmation: 'Joined', Joined_On: doj || now });
      p[Transition.OUTCOME_COLS.text] = 'Hired';
      p[Transition.OUTCOME_COLS.by] = who;
      p[Transition.OUTCOME_COLS.at] = now;
    }
    return p;
  },

  /**
   * Imports the tracker rows at the given positions. Call inside the HRMS lock.
   * → { imported: n, errors: { rowIndex: reason } }
   */
  run(rows, col, todo) {
    const out = { imported: 0, errors: {}, done: [] };
    if (!todo.length) return out;
    const jobs = Recruit.jobMap_();
    const now = new Date();
    const batch = 'TRK-' + fmtDate_(now, 'yyMMdd-HHmm');
    const seen = {};
    todo.forEach(i => {
      const r = rows[i];
      const v = {};
      TRACKER_HEADERS_().forEach(h => { if (col(h) >= 0) v[h] = r[col(h)]; });
      v.Status = String(v.Status || '').trim();
      const why = this.check_(v, jobs);
      if (why) { out.errors[i] = why; return; }
      const key = TrackerSync.key_(v['Request Number'], v.Mobile, v.Email);
      if (seen[key] !== undefined) { out.errors[i] = `Same Request Number and Mobile as row ${seen[key] + TRACKER_SYNC.FIRST_ROW}.`; return; }
      seen[key] = i;
      const job = jobs[String(v['Request Number']).trim()];
      const place = this.PLACE[v.Status];
      let where = '';
      try {
        if (place.mja) {
          Db.reset('MJA');
          const t = Db.table('MJA');
          t.append(this.mjaPatch_(v, job, place, now, batch, t), { presenceName: 'Candidate_Name', ignoreMissing: true });
          where = 'Pre-Screening applicant (' + place.mja + ')';
        } else {
          Db.reset('CANDIDATES');
          const t = Db.table('CANDIDATES');
          const id = Screening.nextCandidateId_(t);
          const patch = Object.assign({ 'Candidate ID': id }, this.candPatch_(v, job, place, now, batch));
          const res = t.append(patch, { presenceName: 'Candidate_Name', ignoreMissing: true });
          // Candidate ID is a protected column: write it directly unless the sheet makes it with a formula
          const cell = t.sheet.getRange(res.rowNum, t.idx('Candidate ID') + 1);
          if (!String(cell.getValue()).trim() && !cell.getFormula()) cell.setValue(id);
          const realId = String(cell.getValue()).trim() || id;
          t.rows[res.ri][t.idx('Candidate ID')] = realId;
          const loc = Pipeline.locate(Pipeline.reader(t, t.rows[res.ri]));
          Screening.ensureLead_(realId, job.id, t, t.rows[res.ri], loc, now);
          where = realId + ' at ' + (loc.type === 'hired' ? 'Hired' : loc.label) + ' (' + v.Status + ')';
        }
        out.imported++;
        out.done.push({ i, where });
      } catch (e) {
        out.errors[i] = 'Could not be imported: ' + (e && e.message ? e.message : e);
      }
    });
    if (out.imported) {
      Audit.log({ email: 'tracker-sync', name: this.ACTOR }, 'tracker.import', batch, { imported: out.imported, errors: Object.keys(out.errors).length });
      Cache_.bump('dash');
    }
    return out;
  }
};

/** The tracker's 27 headers, in order */
function TRACKER_HEADERS_() {
  return ['S.No', 'Request Number', 'Function / Department Name', 'Role', 'Name', 'Mobile', 'Email', 'Qualification',
    'Other Qualification', 'Current Company', 'Previous Companies worked for', 'Nos. of years of experience',
    'Current Location', 'Permanent Location', 'CTC', 'Expected CTC', 'Status', 'Outcome', 'Other Remarks', 'Skills',
    'Relevant Experience', 'AI Suitability Score', 'Offered Designation', 'Offered CTC', 'DOJ',
    'Resignation Received (Yes / No)', 'Other Joining Related Remarks'];
}

const TrackerSync = {
  // ------------------------------------------------------------------ helpers
  /** Not an error: the row only waits for details (Status, Offered CTC, DOJ) before it can go to the HRMS */
  isWaiting_(msg) { return /^(Status is empty|Offered CTC is needed|DOJ is needed)/.test(String(msg || '')); },

  open_() {
    let ss;
    try { ss = SpreadsheetApp.openById(TRACKER_SYNC.SHEET_ID); }
    catch (e) { throw new Error('The Candidate Tracker spreadsheet could not be opened. Check TRACKER_SYNC.SHEET_ID in Setup.gs [Tracker] and that this account can edit it.'); }
    const sh = ss.getSheetByName(TRACKER_SYNC.SHEET);
    if (!sh) throw new Error(`The tracker has no "${TRACKER_SYNC.SHEET}" sheet. Run setupTracker() in the tracker project first.`);
    return sh;
  },

  /** Same rules as the tracker sheet's input checks. Returns the cleaned value, '' for empty, null when the sheet would refuse it */
  cleanCell_(h, v) {
    if (v === '' || v == null) return '';
    const s = String(v).trim();
    if (h === 'Mobile') return /^\d{10}$/.test(s) ? s : null;
    if (h === 'Email') return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
    if (TRACKER_SYNC.NUMBER_COLS.includes(h) || h === 'AI Suitability Score') {
      const n = typeof v === 'number' ? v : Number(s);
      return (s !== '' && !isNaN(n) && n >= 0 && n <= (h === 'AI Suitability Score' ? 100 : 1000)) ? n : null;
    }
    if (h === 'DOJ') return (v instanceof Date && !isNaN(v)) ? v : null;
    if (h === 'Resignation Received (Yes / No)') return (s === 'Yes' || s === 'No') ? s : null;
    if (h === 'Status') {
      const list = Object.keys(TRACKER_STATUS).map(k => TRACKER_STATUS[k]).filter(x => typeof x === 'string');
      return list.includes(s) ? s : null;
    }
    return v;
  },

  mobile_(v) {
    let d = String(v == null ? '' : v).replace(/\D/g, '');
    if (d.length > 10 && /^(91|0)/.test(d)) d = d.slice(-10);
    return d.length === 10 ? d : '';
  },

  /** Request Number + Mobile (or Email) → one key */
  key_(req, mobile, email) {
    const m = this.mobile_(mobile);
    const e = String(email || '').trim().toLowerCase();
    if (!m && !e) return '';
    return String(req || '').trim().toUpperCase() + '|' + (m || e);
  },

  /** "4.5 LPA" → 4.5 ; other text stays as it is */
  num_(v) {
    if (v === '' || v == null || typeof v === 'number') return v == null ? '' : v;
    const s = String(v).trim();
    return /^\d+(\.\d+)?\s*(lpa|l|lakhs?|lac|yrs?|years?)?$/i.test(s) ? Number(s.match(/\d+(\.\d+)?/)[0]) : s;
  },

  same_(a, b) {
    const n = v => v instanceof Date ? v.getTime() : String(v == null ? '' : v).trim();
    return n(a) === n(b);
  },

  // ------------------------------------------------------------------ status
  /** Candidate_Data row → client's status */
  candStatus_(t, r) {
    const rd = Pipeline.reader(t, r);
    const loc = Pipeline.locate(rd);
    const S = TRACKER_STATUS;
    if (loc.type === 'hired') {
      const join = rd.s('Joining_Confirmation');
      if (/^not joined$/i.test(join)) return S.REGRET;
      return rd.s('Joined_On') || /^joined$/i.test(join) ? S.JOINED : S.ACCEPTED;
    }
    // The 4th level is the second management round of the Final Interview
    const round2 = /4th level|second management round/i.test(rd.s('Final_Interview_Remarks'));
    if (loc.type === 'rejected') {
      // "Rejected at Negotiation" etc. is recorded by the HRMS; otherwise the step the candidate stopped at
      const at = (/^Rejected at (.+)$/.exec(rd.s(Transition.OUTCOME_COLS.text)) || [])[1];
      const st = at ? (at === PRESCREEN.label ? PRESCREEN : STAGES.find(s => s.label === at)) : null;
      const key = st ? st.key : loc.key;
      if (key === 'final_interview' && round2) return S.REJ_L4;
      return S[S.REJECTED[key] || 'REJ_L1'];
    }
    if (loc.type === 'pipeline' || loc.type === 'prescreen') return S.CV;
    if (loc.key === 'final_interview' && round2) return S.L4;
    return S[S.ACTIVE[loc.key] || 'CV'];
  },

  /** Applicant still in Master Job Application → client's status */
  mjaStatus_(t, r) {
    return Screening.bucket_(t.str(r, 'Status')) === 'rejected' ? TRACKER_STATUS.CV_NOT : TRACKER_STATUS.CV;
  },

  // ------------------------------------------------------------------ HRMS side
  /** Everyone in the HRMS → [{ key, src, ri, values: { header: value }, owned: { header: value }, first: { header: value } }] */
  people_() {
    const out = [];
    const seen = new Set();
    const C = TRACKER_SYNC;
    // Hiring type of the requisition (Fresh / Replacement of ...) and where the person came from
    const jobs = Recruit.jobMap_();
    const meta = (req, source) => {
      const j = jobs[String(req || '').trim()] || {};
      return { hiring: j.hiringType || '', replacing: j.hiringType === 'Replacement' ? (j.replacementOf || '') : '', source: normalizeSource_(source) || '' };
    };
    const cand = Db.tryTable('CANDIDATES');
    if (cand) {
      cand.rows.forEach((r, ri) => {
        if (!cand.str(r, 'Candidate ID') || !isRealName_(cand.str(r, 'Candidate_Name'))) return;
        const key = this.key_(cand.str(r, 'Request_No'), cand.str(r, 'Candidate_Contact'), cand.str(r, 'Candidate_email'));
        if (!key || seen.has(key)) return;
        seen.add(key);
        const values = {}, owned = {}, first = {};
        Object.keys(C.FROM_HRMS).forEach(h => {
          const col = typeof C.FROM_HRMS[h] === 'string' ? C.FROM_HRMS[h] : C.FROM_HRMS[h].cand;
          values[h] = cand.has(col) ? cand.get(r, col) : '';
        });
        values.Status = this.candStatus_(cand, r);
        Object.keys(C.OWNED).forEach(h => { owned[h] = cand.has(C.OWNED[h]) ? cand.get(r, C.OWNED[h]) : ''; });
        Object.keys(C.HRMS_FIRST).forEach(h => {
          const col = C.HRMS_FIRST[h].find(c => cand.has(c) && String(cand.get(r, c)).trim() !== '');
          first[h] = col ? cand.get(r, col) : '';
        });
        out.push({ key, src: 'cand', ri, values, owned, first, meta: meta(cand.str(r, 'Request_No'), cand.str(r, 'Source')) });
      });
    }
    const mja = Db.tryTable('MJA');
    if (mja) {
      mja.rows.forEach((r, ri) => {
        if (!isRealName_(mja.str(r, 'Candidate_Name'))) return;
        if (Screening.bucket_(mja.str(r, 'Status')) === 'shortlisted') return;   // already in Candidate_Data
        const key = this.key_(mja.str(r, 'Link Job ID'), mja.str(r, 'Candidate_Contact'), mja.str(r, 'Candidate_email'));
        if (!key || seen.has(key)) return;
        seen.add(key);
        const values = {};
        Object.keys(C.FROM_HRMS).forEach(h => {
          const col = typeof C.FROM_HRMS[h] === 'string' ? C.FROM_HRMS[h] : C.FROM_HRMS[h].mja;
          values[h] = mja.has(col) ? mja.get(r, col) : '';
        });
        values.Status = this.mjaStatus_(mja, r);
        out.push({ key, src: 'mja', ri, values, owned: {}, first: {}, meta: meta(mja.str(r, 'Link Job ID'), mja.str(r, 'Source')) });
      });
    }
    return out;
  },

  /**
   * Hidden "_sync" sheet in the tracker (the 27 tracker columns stay as they are):
   *   B1        time of the last sync
   *   A:D       each person in the HRMS: key, hiring type, replaced employee, source
   *             (the web app allows only note changes on these rows and shows the hiring type and source)
   *   F:H       each requisition: Request_No, hiring type, replaced employee (for rows typed in the tracker)
   * The replaced employee's CTC is NOT written here: tracker users do not see salaries.
   */
  writeLinked_(ss, people) {
    let sh = ss.getSheetByName('_sync');
    if (!sh) { sh = ss.insertSheet('_sync'); sh.hideSheet(); }
    sh.clearContents();
    sh.getRange(1, 1, 1, 8).setValues([['Rows in the HRMS (written by the HRMS sync, do not edit)', new Date(), 'Replacing', 'Source', '', 'Request', 'Hiring', 'Replacing']]);
    if (people.length) sh.getRange(2, 1, people.length, 4).setValues(people.map(p => [p.key, p.meta.hiring, p.meta.replacing, p.meta.source]));
    const jobs = Recruit.jobMap_();
    const reqs = Object.keys(jobs).filter(k => jobs[k].hiringType).map(k => [k, jobs[k].hiringType, jobs[k].hiringType === 'Replacement' ? (jobs[k].replacementOf || '') : '']);
    if (reqs.length) sh.getRange(2, 6, reqs.length, 3).setValues(reqs);
  },

  // ------------------------------------------------------------------ sync log (shown in the tracker's "Sync Log" tab)
  MAX_LOG: 5000,
  MAX_RUNS: 1000,

  /** Runs the sync and records what it did (and also a failed run) in the tracker's hidden log sheets */
  runLogged(by) {
    const t0 = Date.now();
    this.log_ = { entries: [], held: null };
    try {
      const s = this.run();
      this.writeLog_(by, Date.now() - t0, s, '');
      return s;
    } catch (e) {
      this.writeLog_(by, Date.now() - t0, null, String(e && e.message ? e.message : e));
      throw e;
    } finally {
      this.log_ = null;
    }
  },

  /** Never throws: a log problem must not break the sync */
  writeLog_(by, ms, s, err) {
    try {
      const L = this.log_ || { entries: [], held: null };
      const ss = SpreadsheetApp.openById(TRACKER_SYNC.SHEET_ID);
      const hidden = name => { let x = ss.getSheetByName(name); if (!x) { x = ss.insertSheet(name); x.hideSheet(); } return x; };
      const safe = v => { v = String(v == null ? '' : v); return /^[=+\-@]/.test(v) ? "'" + v : v; };
      const now = new Date();
      const run = fmtDate_(now, 'yyMMdd-HHmmss');
      const entries = L.entries.slice();

      // Rows held back: written when they first appear or when the reason changes, not on every run
      if (L.held) {
        const hs = hidden('_syncheld');
        const prev = {};
        if (hs.getLastRow() > 0) hs.getRange(1, 1, hs.getLastRow(), 2).getValues().forEach(r => { if (r[0]) prev[String(r[0])] = String(r[1]); });
        const keys = Object.keys(L.held);
        keys.forEach(k => {
          const h = L.held[k];
          if (prev[k] === h.why) return;
          entries.push([h.wait ? 'Held back (waiting)' : 'Held back (error)', h.name, h.req, h.contact, h.why]);
        });
        hs.clearContents();
        if (keys.length) hs.getRange(1, 1, keys.length, 2).setValues(keys.map(k => [safe(k), safe(L.held[k].why)]));
      }

      if (entries.length) {
        const ls = hidden('_synclog');
        if (ls.getLastRow() === 0) ls.getRange(1, 1, 1, 7).setValues([['Time', 'Run', 'Action', 'Name', 'Request', 'Contact', 'Detail']]);
        const start = ls.getLastRow() + 1;
        if (ls.getMaxRows() < start + entries.length) ls.insertRowsAfter(ls.getMaxRows(), start + entries.length - ls.getMaxRows());
        ls.getRange(start, 1, entries.length, 7).setValues(entries.map(e => [now, run, e[0], safe(e[1]), safe(e[2]), safe(e[3]), safe(e[4]).slice(0, 500)]));
        const extra = ls.getLastRow() - 1 - this.MAX_LOG;
        if (extra > 0) ls.deleteRows(2, extra);
      }

      const rs = hidden('_syncruns');
      if (rs.getLastRow() === 0) {
        rs.getRange(1, 1, 1, 13).setValues([['Time', 'Run', 'Started by', 'Result', 'Sent to HRMS', 'Added from HRMS', 'Updated from HRMS',
          'Notes saved in HRMS', 'Waiting for details', 'Needs fixing', 'Values left out', 'Seconds', 'Message']]);
      }
      const n = k => (s && s[k]) || 0;
      rs.appendRow([now, run, by, err ? 'Failed' : 'OK', n('imported'), n('added'), n('updated'), n('saved'), n('waiting'), n('errors'),
        n('droppedCells'), Math.round(ms / 100) / 10, err ? safe(err).slice(0, 300) : safe((s && s.droppedList) || '').slice(0, 300)]);
      const ex = rs.getLastRow() - 1 - this.MAX_RUNS;
      if (ex > 0) rs.deleteRows(2, ex);
    } catch (e) {
      console.warn('Sync log could not be written: ' + e);
    }
  },

  // ------------------------------------------------------------------ sync
  run() {
    const C = TRACKER_SYNC;
    const sh = this.open_();
    const headers = sh.getRange(C.HEADER_ROW, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
    const col = h => headers.indexOf(h);
    ['Request Number', 'Name', 'Mobile', 'Email', 'Status'].forEach(h => {
      if (col(h) < 0) throw new Error(`The tracker has no "${h}" column in row ${C.HEADER_ROW}. Run setupTracker() again.`);
    });
    const N = headers.length;

    // Tracker rows that hold data (found from the Name column; formula columns are ignored)
    const maxRows = sh.getMaxRows() - C.FIRST_ROW + 1;
    const names = sh.getRange(C.FIRST_ROW, col('Name') + 1, maxRows, 1).getValues();
    let used = 0;
    names.forEach((v, i) => { if (String(v[0]).trim()) used = i + 1; });
    const rows = used ? sh.getRange(C.FIRST_ROW, 1, used, N).getValues() : [];
    const original = rows.map(r => r.slice());   // the tracker's own values, kept for cells the sheet would refuse

    const byKey = {};
    const dup = {};   // the same person twice in the tracker: the later row is flagged
    rows.forEach((r, i) => {
      const k = this.key_(r[col('Request Number')], r[col('Mobile')], r[col('Email')]);
      if (!k) return;
      if (byKey[k] === undefined) byKey[k] = i;
      else dup[i] = `Duplicate of row ${byKey[k] + C.FIRST_ROW} (same Request Number and Mobile). Delete one of the two rows.`;
    });

    const stats = { added: 0, updated: 0, saved: 0, imported: 0, errors: 0, notInHrms: 0 };
    // One line per candidate for the Sync Log tab (only when the sync is started through runLogged)
    const logE = this.log_ ? this.log_.entries : null;
    const note = (action, r, detail) => {
      if (logE) logE.push([action, String(r[col('Name')] || ''), String(r[col('Request Number')] || ''), String(r[col('Mobile')] || r[col('Email')] || ''), detail || '']);
    };
    const patches = [];   // owned columns to save in Candidate_Data
    let errors = {};
    let held = {};
    let linkedKeys = [];

    withLock_(() => {
      // 1. Tracker rows the HRMS does not know yet → import them
      Db.reset('CANDIDATES');
      Db.reset('MJA');
      const known = new Set(this.people_().map(p => p.key));
      const todo = [];
      rows.forEach((r, i) => {
        const k = this.key_(r[col('Request Number')], r[col('Mobile')], r[col('Email')]);
        if ((!k || !known.has(k)) && !dup[i]) todo.push(i);
      });
      const imp = TrackerImport.run(rows, col, todo);
      stats.imported = imp.imported;
      (imp.done || []).forEach(d => note('Sent to HRMS', rows[d.i], d.where));
      errors = Object.assign({}, dup, imp.errors);
      const waiting = Object.keys(errors).filter(i => this.isWaiting_(errors[i])).length;
      stats.waiting = waiting;
      stats.errors = Object.keys(errors).length - waiting;
      Object.keys(errors).forEach(i => {
        const r = rows[i];
        const k = this.key_(r[col('Request Number')], r[col('Mobile')], r[col('Email')]) || ('row|' + r[col('Name')] + '|' + r[col('Request Number')]);
        held[k] = { why: errors[i], wait: !dup[i] && this.isWaiting_(errors[i]), name: String(r[col('Name')] || ''),
                    req: String(r[col('Request Number')] || ''), contact: String(r[col('Mobile')] || r[col('Email')] || '') };
      });

      // 2. Everyone in the HRMS (including what was just imported) → tracker rows
      Db.reset('CANDIDATES');
      Db.reset('MJA');
      const people = this.people_();
      linkedKeys = people;
      const matched = new Set();

      people.forEach(p => {
        let i = byKey[p.key];
        const isNew = i === undefined;
        const row = isNew ? new Array(N).fill('') : rows[i].slice();
        if (isNew) { rows.push(row); i = rows.length - 1; byKey[p.key] = i; }
        matched.add(i);

        Object.keys(p.values).forEach(h => {
          if (col(h) < 0) return;
          let v = p.values[h];
          if (h === 'Mobile') v = this.mobile_(v) || String(v || '');
          else if (C.NUMBER_COLS.includes(h)) v = this.num_(v);
          row[col(h)] = v;
        });
        Object.keys(C.HRMS_FIRST).forEach(h => {
          if (col(h) >= 0 && p.first[h] !== '' && p.first[h] != null) row[col(h)] = C.NUMBER_COLS.includes(h) ? this.num_(p.first[h]) : p.first[h];
        });
        // Owned columns: the tracker value is kept and saved in the HRMS; an empty tracker cell shows the HRMS value
        if (p.src === 'cand') {
          const patch = {};
          Object.keys(C.OWNED).forEach(h => {
            if (col(h) < 0) return;
            const tv = row[col(h)], hv = p.owned[h];
            if (String(tv).trim() !== '') { if (!this.same_(tv, hv)) patch[C.OWNED[h]] = tv; }
            else if (String(hv == null ? '' : hv).trim() !== '') row[col(h)] = hv;
          });
          if (Object.keys(patch).length) patches.push({ ri: p.ri, patch, who: row.slice() });
        }

        if (isNew) {
          stats.added++;
          note('Added from HRMS', row, 'Status: ' + (row[col('Status')] || '-') + (p.meta.source ? ' · Source: ' + p.meta.source : ''));
        } else {
          const ch = headers.filter((h, c) => c !== col('S.No') && c !== col('Outcome') && !this.same_(rows[i][c], row[c]));
          if (ch.length) {
            stats.updated++;
            note('Updated from HRMS', row, ch.map(h => h === 'Status'
              ? 'Status: ' + (rows[i][col('Status')] || '-') + ' → ' + (row[col('Status')] || '-') : h).join(', '));
          }
        }
        rows[i] = row;
      });
      stats.notInHrms = rows.length - matched.size;

      // Save what the tracker team typed
      if (patches.length) {
        const t = Db.table('CANDIDATES');
        patches.forEach(x => {
          const ok = {};
          Object.keys(x.patch).forEach(c => { if (t.has(c)) ok[c] = x.patch[c]; });
          if (Object.keys(ok).length) {
            t.update(t.rowNumber(x.ri), ok, { ignoreMissing: true });
            stats.saved++;
            note('Notes saved in HRMS', x.who, Object.keys(C.OWNED).filter(h => ok[C.OWNED[h]] !== undefined).join(', '));
          }
        });
      }
    }, 60000);

    // Values the tracker's input checks would refuse are not written: the old tracker value stays (or the cell is left empty)
    const CHECKED = ['Mobile', 'Email', 'Nos. of years of experience', 'CTC', 'Expected CTC', 'Offered CTC', 'AI Suitability Score',
      'DOJ', 'Resignation Received (Yes / No)', 'Status'];
    const dropped = {};
    rows.forEach((r, i) => {
      CHECKED.forEach(h => {
        const c = col(h);
        if (c < 0) return;
        const ok = this.cleanCell_(h, r[c]);
        if (ok !== null) { r[c] = ok; return; }
        const old = original[i] ? this.cleanCell_(h, original[i][c]) : '';
        r[c] = old === null ? '' : old;
        dropped[h] = (dropped[h] || 0) + 1;
      });
    });
    stats.droppedCells = Object.keys(dropped).reduce((a, h) => a + dropped[h], 0);
    stats.droppedList = Object.keys(dropped).map(h => `${h}: ${dropped[h]}`).join(', ');

    // Write back every column except the formula ones (S.No, Outcome); if a block fails, write it column by column
    const failedCols = [];
    if (rows.length) {
      const skip = [col('S.No'), col('Outcome')].filter(c => c >= 0).sort((a, b) => a - b);
      let start = 0;
      skip.concat([N]).forEach(stop => {
        if (stop > start) {
          const s0 = start;
          try {
            sh.getRange(C.FIRST_ROW, s0 + 1, rows.length, stop - s0).setValues(rows.map(r => r.slice(s0, stop)));
            SpreadsheetApp.flush();   // makes a refusal show up here, not at the end
          } catch (e) {
            for (let c = s0; c < stop; c++) {
              try {
                sh.getRange(C.FIRST_ROW, c + 1, rows.length, 1).setValues(rows.map(r => [r[c]]));
                SpreadsheetApp.flush();
              } catch (e2) { failedCols.push(headers[c]); }
            }
          }
        }
        start = stop + 1;
      });
    }
    if (failedCols.length) { stats.droppedCells += failedCols.length; stats.droppedList += (stats.droppedList ? '; ' : '') + 'not written: ' + failedCols.join(', '); }
    // Rows that could not be imported: red Name cell with the reason as a note (cleared once fixed)
    if (rows.length) {
      const nm = sh.getRange(C.FIRST_ROW, col('Name') + 1, rows.length, 1);
      const wait = i => !!errors[i] && !dup[i] && this.isWaiting_(errors[i]);
      nm.setNotes(rows.map((r, i) => [!errors[i] ? '' : dup[i] ? dup[i]
        : wait(i) ? 'Waiting for details: ' + errors[i] + '\nFill it in the tracker and it is imported at the next sync.'
        : 'Not in the HRMS yet: ' + errors[i] + '\nFix it and it is imported at the next sync.']));
      nm.setBackgrounds(rows.map((r, i) => [!errors[i] ? null : wait(i) ? '#FEF3C7' : '#FECACA']));
    }
    if (this.log_) this.log_.held = held;
    this.writeLinked_(sh.getParent(), linkedKeys);
    PropertiesService.getScriptProperties().setProperty('TRACKER_LAST_SYNC', JSON.stringify(Object.assign({ at: new Date().toISOString() }, stats)));
    return stats;
  }
};


// ============================================================================
// RUN THESE FROM THE APPS SCRIPT EDITOR
// ============================================================================
/** Syncs now and prints what happened */
function syncTracker(e) {
  // The time trigger passes an event object with triggerUid; a run from the editor does not
  const s = TrackerSync.runLogged(e && e.triggerUid ? 'Automatic (every ' + TRACKER_SYNC.EVERY_MINUTES + ' min)' : 'Run from the editor');
  Logger.log(`Tracker synced: ${s.imported} new row(s) imported into the HRMS, ${s.errors} row(s) need fixing (red Name cell), ${s.waiting || 0} waiting for details (yellow), ` +
    `${s.added} added to the tracker, ${s.updated} updated, ${s.saved} candidate(s) got tracker notes saved in the HRMS.` +
    (s.droppedCells ? ` ${s.droppedCells} value(s) were not valid for the tracker and were left out (${s.droppedList}).` : ''));
}

/** Runs syncTracker() every 15 minutes */
function installTrackerSync() {
  requireOwner_();
  removeTrackerSync();
  ScriptApp.newTrigger('syncTracker').timeBased().everyMinutes(TRACKER_SYNC.EVERY_MINUTES).create();
  Logger.log(`The Candidate Tracker now syncs every ${TRACKER_SYNC.EVERY_MINUTES} minutes.`);
}

function removeTrackerSync() {
  requireOwner_();
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'syncTracker').forEach(t => ScriptApp.deleteTrigger(t));
}


// ============================================================================
// "SYNC WITH HRMS" BUTTON OF THE TRACKER WEB APP
// ============================================================================
/**
 * The tracker web app (a separate project) asks the HRMS to sync now by POSTing
 * { action: 'tracker.sync', key } to the HRMS web app URL. Only the secret key opens it, and the
 * answer is just the sync counts: no HRMS data goes out this way.
 * Run trackerSyncKey() once to create the key and see the two values for the tracker's App.gs.
 */
function doPost(e) {
  const reply = o => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const props = PropertiesService.getScriptProperties();
    const key = props.getProperty('TRACKER_SYNC_KEY');
    if (!key || String(body.key || '') !== key) return reply({ ok: false, error: 'Not allowed.' });
    if (body.action !== 'tracker.sync') return reply({ ok: false, error: 'Unknown request.' });
    // The button may be pressed by several people: at most one sync a minute
    const last = JSON.parse(props.getProperty('TRACKER_LAST_SYNC') || '{}');
    if (last.at && Date.now() - new Date(last.at).getTime() < 60000) return reply({ ok: true, data: Object.assign({ recent: true }, last) });
    return reply({ ok: true, data: Object.assign({ at: new Date().toISOString() }, TrackerSync.runLogged('Sync with HRMS button')) });
  } catch (err) {
    console.error(err);
    return reply({ ok: false, error: 'The HRMS sync failed: ' + (err && err.message ? err.message : err) });
  }
}

/** Creates the secret key (once) and prints what to paste into HRMS_LINK in the tracker's App.gs */
function trackerSyncKey() {
  requireOwner_();
  const props = PropertiesService.getScriptProperties();
  let key = props.getProperty('TRACKER_SYNC_KEY');
  if (!key) { key = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, ''); props.setProperty('TRACKER_SYNC_KEY', key); }
  Logger.log('Paste these two values into HRMS_LINK at the top of App.gs in the TRACKER project:\n' +
    "  URL: '" + ScriptApp.getService().getUrl() + "',\n  KEY: '" + key + "'");
}

// ============================================================================
// OPEN THE CANDIDATE TRACKER FROM THE HRMS (auto login)
// ============================================================================
/**
 * "More → Candidate Tracker" asks for a link here. The link carries a short signed token
 * (2 minutes, used once) with the user's email, name and role. The tracker checks the signature
 * with the same secret key as the "Sync with HRMS" button (TRACKER_SYNC_KEY / HRMS_LINK.KEY).
 */
const TrackerLink = {
  make(user) {
    const key = PropertiesService.getScriptProperties().getProperty('TRACKER_SYNC_KEY');
    if (!key) throw new AppError('The Candidate Tracker link is not set up. Run trackerSyncKey() once in the HRMS project and paste its values into HRMS_LINK in the tracker project.', 500);
    const base = Settings.str('TRACKER_APP_URL');
    if (!/^https:\/\//.test(base)) throw new AppError('TRACKER_APP_URL is empty. Set it in More > Settings.', 500);
    const body = Utilities.base64EncodeWebSafe(
      JSON.stringify({ e: user.email, n: user.name, r: user.role, x: Date.now() + 120000, j: Utilities.getUuid() }),
      Utilities.Charset.UTF_8).replace(/=+$/, '');
    const sig = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(body, key)).replace(/=+$/, '');
    Audit.log(user, 'tracker.open', 'tracker', '');
    return { url: base + (base.indexOf('?') >= 0 ? '&' : '?') + 'sso=' + body + '.' + sig };
  }
};

function routes_tracker_() {
  return { 'tracker.link': { handler: (p, ctx) => TrackerLink.make(ctx.user) } };
}

/**
 * Finds one person in the HRMS (Candidate_Data and Master Job Application) and in the tracker sheet, and logs
 * where they are and why. Change NAME, select findCandidate and press Run. Reads only: nothing is changed.
 */
function findCandidate() {
  const NAME = 'Sandeep Kumar';
  requireOwner_();
  const q = NAME.trim().toLowerCase();
  const out = [`Looking for "${NAME}"`];

  Db.reset('CANDIDATES'); Db.reset('MJA');
  const cand = Db.tryTable('CANDIDATES');
  if (cand) cand.rows.forEach((r, ri) => {
    if (cand.str(r, 'Candidate_Name').toLowerCase().indexOf(q) < 0) return;
    const loc = Pipeline.locate(Pipeline.reader(cand, r));
    out.push(`HRMS Candidate_Data row ${cand.rowNumber(ri)}: ${cand.str(r, 'Candidate ID')} | ${cand.str(r, 'Candidate_Name')} | ${cand.str(r, 'Request_No')} | ` +
      `mobile ${cand.str(r, 'Candidate_Contact') || '-'} | email ${cand.str(r, 'Candidate_email') || '-'} | source ${cand.str(r, 'Source') || '-'}\n` +
      `    HRMS shows: ${loc.type} at "${loc.label}" (${loc.status || '-'}) | Screening_Status: ${cand.str(r, 'Screening_Status') || '-'} | ` +
      `Final status: ${cand.str(r, 'Final Status of candidate') || '-'} by ${cand.str(r, 'Final_Status_By') || '-'}\n` +
      `    Screening_Remarks: ${cand.str(r, 'Screening_Remarks') || '-'}`);
  });
  const mja = Db.tryTable('MJA');
  if (mja) mja.rows.forEach((r, ri) => {
    if (mja.str(r, 'Candidate_Name').toLowerCase().indexOf(q) < 0) return;
    out.push(`HRMS Master Job Application row ${mja.rowNumber(ri)}: ${mja.str(r, 'Candidate_Name')} | job ${mja.str(r, 'Link Job ID') || '-'} | ` +
      `Status: ${mja.str(r, 'Status') || '-'} | source ${mja.str(r, 'Source') || '-'} | Screening_Remarks: ${mja.str(r, 'Screening_Remarks') || '-'}`);
  });

  const sh = TrackerSync.open_();
  const C = TRACKER_SYNC;
  const headers = sh.getRange(C.HEADER_ROW, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
  const col = h => headers.indexOf(h);
  const last = sh.getLastRow();
  if (last >= C.FIRST_ROW) {
    const vals = sh.getRange(C.FIRST_ROW, 1, last - C.FIRST_ROW + 1, headers.length).getValues();
    const notes = sh.getRange(C.FIRST_ROW, col('Name') + 1, vals.length, 1).getNotes();
    vals.forEach((r, i) => {
      if (String(r[col('Name')]).toLowerCase().indexOf(q) < 0) return;
      out.push(`TRACKER row ${C.FIRST_ROW + i}: ${r[col('Name')]} | ${r[col('Request Number')]} | mobile ${r[col('Mobile')] || '-'} | email ${r[col('Email')] || '-'}\n` +
        `    Status in the tracker: "${r[col('Status')] || '(empty)'}" | Name cell note: ${notes[i][0] || '(none)'}`);
    });
  }
  if (out.length === 1) out.push('Not found in the HRMS or in the tracker.');
  Logger.log(out.join('\n'));
}

// ============================================================================
// ONE-TIME REVERT: applicants that a tracker sync imported by mistake
// ============================================================================
/**
 * 1. Run listTrackerBatches() and note the batch ids (TRK-yymmdd-hhmm) of the mistaken syncs.
 * 2. Put them in REVERT_BATCHES below.
 * 3. Run previewRevert() (changes nothing) and check the names.
 * 4. Run runRevert(): the applicants are removed from Master Job Application (a hidden backup sheet is made first)
 *    and the Status of the same rows in the tracker is cleared, so they wait for details again.
 * Applicants that someone already worked on in the HRMS (screened, form sent, documents asked) are never removed.
 */
const REVERT_BATCHES = ['TRK-261117-1031'];

function listTrackerBatches() {
  requireOwner_();
  Db.reset('MJA');
  const t = Db.table('MJA');
  const by = {};
  t.rows.forEach(r => {
    const m = t.str(r, 'Added_By').match(/^Candidate Tracker \((TRK-[\d-]+)\)$/);
    if (!m) return;
    const b = by[m[1]] || (by[m[1]] = { n: 0, pending: 0 });
    b.n++;
    if (Screening.bucket_(t.str(r, 'Status')) === 'pending') b.pending++;
  });
  Logger.log(Object.keys(by).sort().map(k => `${k}: ${by[k].n} applicant(s), ${by[k].pending} still pending`).join('\n') || 'No tracker batches found.');
}

function previewRevert() { Logger.log(revertTrackerBatches_(true).join('\n')); }
function runRevert() { Logger.log(revertTrackerBatches_(false).join('\n')); }

function revertTrackerBatches_(dry) {
  requireOwner_();
  if (!REVERT_BATCHES.length) throw new Error('Fill REVERT_BATCHES first. Run listTrackerBatches() to see the batch ids.');
  const log = [];
  withLock_(() => {
    Db.reset('MJA');
    const t = Db.table('MJA');
    const pick = [], skipped = [];
    t.rows.forEach((r, ri) => {
      const m = t.str(r, 'Added_By').match(/^Candidate Tracker \((TRK-[\d-]+)\)$/);
      if (!m || !REVERT_BATCHES.includes(m[1])) return;
      const name = t.str(r, 'Candidate_Name');
      const worked = Screening.bucket_(t.str(r, 'Status')) !== 'pending' || t.str(r, 'Screened_By') ||
        /^(yes|true|sent)$/i.test(t.str(r, 'Form_Sent')) || t.str(r, 'Docs_Requested');
      if (worked) { skipped.push(`${name} (row ${t.rowNumber(ri)}) was already worked on in the HRMS, so it is kept`); return; }
      pick.push({
        rowNum: t.rowNumber(ri), name,
        key: TrackerSync.key_(t.str(r, 'Link Job ID'), t.str(r, 'Candidate_Contact'), t.str(r, 'Candidate_email'))
      });
    });

    // Tracker rows of the same people: Status goes back to empty
    const sh = TrackerSync.open_();
    const C = TRACKER_SYNC;
    const headers = sh.getRange(C.HEADER_ROW, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
    const col = h => headers.indexOf(h);
    const last = sh.getLastRow();
    const vals = last >= C.FIRST_ROW ? sh.getRange(C.FIRST_ROW, 1, last - C.FIRST_ROW + 1, headers.length).getValues() : [];
    const byKey = {};
    vals.forEach((r, i) => {
      const k = TrackerSync.key_(r[col('Request Number')], r[col('Mobile')], r[col('Email')]);
      if (k) byKey[k] = i;
    });
    const clear = [];
    pick.forEach(p => {
      const i = byKey[p.key];
      if (i !== undefined && String(vals[i][col('Status')]).trim() === 'CV Screen From Source') clear.push(C.FIRST_ROW + i);
    });

    log.push(`${dry ? 'PREVIEW: would remove' : 'Removed'} ${pick.length} applicant(s) from Master Job Application and clear Status in ${clear.length} tracker row(s).`);
    pick.forEach(p => log.push(`  ${p.name} (HRMS row ${p.rowNum})`));
    skipped.forEach(s => log.push('  KEPT: ' + s));
    if (dry) return;

    if (pick.length) {
      const backup = t.sheet.copyTo(t.sheet.getParent()).setName('Master Job Application_BACKUP_' + fmtDate_(new Date(), 'yyyyMMdd_HHmm'));
      backup.hideSheet();
      pick.map(p => p.rowNum).sort((a, b) => b - a).forEach(n => t.sheet.deleteRow(n));   // bottom first, so row numbers stay valid
      log.push('Backup of the sheet before removal: ' + backup.getName() + ' (hidden).');
    }
    clear.forEach(n => sh.getRange(n, col('Status') + 1).clearContent());
    Db.reset('MJA');
    Cache_.bump('dash');
    Audit.log(null, 'tracker.revert', 'MJA', { batches: REVERT_BATCHES, removed: pick.length, trackerCleared: clear.length });
  }, 60000);
  return log;
}
// ============================================================================
// TEMPORARY: fill the Sync Log with what was synced before the log existed
// ============================================================================
/**
 * Run backfillSyncLog() once. It rebuilds log entries from the HRMS records:
 *  - candidates the tracker sent to the HRMS (time taken from the batch id TRK-yymmdd-hhmm in the HRMS record)
 *  - candidates that came from the HRMS into the tracker (time = the HRMS record's Timestamp)
 * Safe to run twice (batches already in the log are skipped). removeRebuiltLog() deletes only these rebuilt entries.
 * Delete both functions when you no longer need them.
 */
function backfillSyncLog() {
  requireOwner_();
  const C = TRACKER_SYNC;
  Db.reset('CANDIDATES'); Db.reset('MJA');
  const cand = Db.tryTable('CANDIDATES'), mja = Db.tryTable('MJA');
  const ss = SpreadsheetApp.openById(C.SHEET_ID);
  const hidden = name => { let x = ss.getSheetByName(name); if (!x) { x = ss.insertSheet(name); x.hideSheet(); } return x; };
  const safe = v => { v = String(v == null ? '' : v); return /^[=+\-@]/.test(v) ? "'" + v : v; };

  // Rows that are in the tracker now (used for people who came from the HRMS)
  const sh = TrackerSync.open_();
  const headers = sh.getRange(C.HEADER_ROW, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
  const col = h => headers.indexOf(h);
  const inTracker = new Set();
  const last = sh.getLastRow();
  if (last >= C.FIRST_ROW) {
    sh.getRange(C.FIRST_ROW, 1, last - C.FIRST_ROW + 1, headers.length).getValues().forEach(r => {
      const k = TrackerSync.key_(r[col('Request Number')], r[col('Mobile')], r[col('Email')]);
      if (k) inTracker.add(k);
    });
  }

  // Runs already in the log are not written again
  const ls = hidden('_synclog'), rs = hidden('_syncruns');
  const have = new Set();
  if (ls.getLastRow() > 1) ls.getRange(2, 2, ls.getLastRow() - 1, 1).getValues().forEach(r => have.add(String(r[0])));

  const batchTime = b => {
    const m = /^TRK-(\d{2})(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(b);
    return m ? new Date(2000 + Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])) : null;
  };
  const entries = [];   // [time, run, action, name, request, contact, detail]
  const runs = {};      // run id -> { time, sent, added }
  const add = (run, time, action, name, req, contact, detail) => {
    if (have.has(run)) return;
    entries.push([time, run, action, safe(name), safe(req), safe(TrackerSync.mobile_(contact) || contact), safe(detail).slice(0, 500)]);
    const r = runs[run] || (runs[run] = { time, sent: 0, added: 0 });
    if (time < r.time) r.time = time;
    if (action === 'Sent to HRMS') r.sent++; else r.added++;
  };
  const wasStatus = remark => (/\):\s*(.+)$/.exec(String(remark || '')) || [])[1] || '';

  if (cand) cand.rows.forEach(r => {
    if (!cand.str(r, 'Candidate ID') || !isRealName_(cand.str(r, 'Candidate_Name'))) return;
    const req = cand.str(r, 'Request_No'), contact = cand.str(r, 'Candidate_Contact') || cand.str(r, 'Candidate_email');
    const key = TrackerSync.key_(req, cand.str(r, 'Candidate_Contact'), cand.str(r, 'Candidate_email'));
    const remark = cand.str(r, 'Screening_Remarks');
    const batch = (/\((TRK-\d{6}-\d{4})\)/.exec(remark) || [])[1];
    const fromTracker = !!batch || /candidate tracker/i.test(cand.str(r, 'Source'));
    const stamp = toDate_(cand.get(r, 'Timestamp')) || new Date();
    let now = '';
    try { now = TrackerSync.candStatus_(cand, r); } catch (e) { /* keep empty */ }
    if (fromTracker) {
      const was = wasStatus(remark);
      add(batch || 'EARLIER', (batch && batchTime(batch)) || stamp, 'Sent to HRMS', cand.str(r, 'Candidate_Name'), req, contact,
        cand.str(r, 'Candidate ID') + (was ? ' · imported as "' + was + '"' : '') + (now && now !== was ? ' · now "' + now + '"' : ''));
    } else if (inTracker.has(key)) {
      add('EARLIER', stamp, 'Added from HRMS', cand.str(r, 'Candidate_Name'), req, contact,
        'Status: ' + (now || '-') + (cand.str(r, 'Source') ? ' · Source: ' + cand.str(r, 'Source') : ''));
    }
  });

  if (mja) mja.rows.forEach(r => {
    if (!isRealName_(mja.str(r, 'Candidate_Name'))) return;
    if (Screening.bucket_(mja.str(r, 'Status')) === 'shortlisted') return;   // already listed through Candidate_Data
    const req = mja.str(r, 'Link Job ID'), contact = mja.str(r, 'Candidate_Contact') || mja.str(r, 'Candidate_email');
    const key = TrackerSync.key_(req, mja.str(r, 'Candidate_Contact'), mja.str(r, 'Candidate_email'));
    const batch = (/\((TRK-[\d-]+)\)/.exec(mja.str(r, 'Added_By')) || [])[1];
    const stamp = toDate_(mja.get(r, 'Timestamp')) || new Date();
    if (batch) {
      add(batch, batchTime(batch) || stamp, 'Sent to HRMS', mja.str(r, 'Candidate_Name'), req, contact,
        'Pre-Screening applicant (' + (mja.str(r, 'Status') || '-') + ')');
    } else if (inTracker.has(key)) {
      add('EARLIER', stamp, 'Added from HRMS', mja.str(r, 'Candidate_Name'), req, contact,
        'Status: ' + TrackerSync.mjaStatus_(mja, r) + (mja.str(r, 'Source') ? ' · Source: ' + mja.str(r, 'Source') : ''));
    }
  });

  if (!entries.length) { Logger.log('Nothing to add: the log already holds these syncs, or no tracker candidates were found in the HRMS.'); return; }

  if (ls.getLastRow() === 0) ls.getRange(1, 1, 1, 7).setValues([['Time', 'Run', 'Action', 'Name', 'Request', 'Contact', 'Detail']]);
  const start = ls.getLastRow() + 1;
  if (ls.getMaxRows() < start + entries.length) ls.insertRowsAfter(ls.getMaxRows(), start + entries.length - ls.getMaxRows());
  ls.getRange(start, 1, entries.length, 7).setValues(entries);
  ls.getRange(2, 1, ls.getLastRow() - 1, 7).sort({ column: 1, ascending: true });   // oldest first, so the tab shows newest on top

  const runIds = Object.keys(runs);
  if (rs.getLastRow() === 0) {
    rs.getRange(1, 1, 1, 13).setValues([['Time', 'Run', 'Started by', 'Result', 'Sent to HRMS', 'Added from HRMS', 'Updated from HRMS',
      'Notes saved in HRMS', 'Waiting for details', 'Needs fixing', 'Values left out', 'Seconds', 'Message']]);
  }
  rs.getRange(rs.getLastRow() + 1, 1, runIds.length, 13).setValues(runIds.map(id => [runs[id].time, id,
    id === 'EARLIER' ? 'Earlier syncs (rebuilt)' : 'Earlier sync (rebuilt)', 'OK', runs[id].sent, runs[id].added, 0, 0, 0, 0, 0, '',
    'Rebuilt from the HRMS records']));
  rs.getRange(2, 1, rs.getLastRow() - 1, 13).sort({ column: 1, ascending: true });

  Logger.log('Sync Log filled: ' + entries.length + ' entries in ' + runIds.length + ' earlier run(s) (' + runIds.sort().join(', ') + ').');
}

/** Removes only the entries and runs written by backfillSyncLog() */
function removeRebuiltLog() {
  requireOwner_();
  const ss = SpreadsheetApp.openById(TRACKER_SYNC.SHEET_ID);
  let n = 0;
  const wipe = (name, pick) => {
    const x = ss.getSheetByName(name);
    if (!x || x.getLastRow() < 2) return;
    const v = x.getRange(2, 1, x.getLastRow() - 1, x.getLastColumn()).getValues();
    for (let i = v.length - 1; i >= 0; i--) if (pick(v[i])) { x.deleteRow(i + 2); n++; }
  };
  wipe('_synclog', r => /^TRK-/.test(String(r[1])) || String(r[1]) === 'EARLIER');
  wipe('_syncruns', r => /rebuilt/i.test(String(r[2])));
  Logger.log('Removed ' + n + ' rebuilt row(s).');
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// SECTION: Permissions  -  authorizeHRMS(): permission check
////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * ============================================================================
 *  Three Brothers HRMS v2  —  Setup.gs [Permissions]
 * ============================================================================
 *  Run authorizeHRMS() from the Apps Script editor (select it, press ▶ Run) whenever:
 *    • emails, Drive uploads, JD templates or calendar invites fail with a "permission" error
 *    • new code was added that uses another Google service
 *
 *  It asks Google for every permission the HRMS needs (one "Allow" screen), checks each service,
 *  sends a test email through the same path the HRMS uses, and prints a report in the Execution log.
 *  Running it again is safe.
 * ============================================================================
 */

/** Where the test email goes. '' = your own email (the account running this function). */
const PERM_TEST_EMAIL_TO = '';

function authorizeHRMS() {
  const me = Session.getEffectiveUser().getEmail();
  const lines = [];
  let failed = 0;
  const check = (label, fn) => {
    try {
      const r = fn();
      lines.push('✅  ' + label + (r ? '  →  ' + r : ''));
    } catch (e) {
      failed++;
      lines.push('❌  ' + label + '  →  ' + (e && e.message ? e.message : e));
    }
  };

  check('Signed in as', () => me || 'unknown');
  check('Google Sheets', () => SpreadsheetApp.getActiveSpreadsheet().getName());
  check('Google Drive', () => 'root folder "' + DriveApp.getRootFolder().getName() + '"');
  check('Google Docs (JD templates)', () => {
    const d = DocumentApp.create('HRMS permission check (safe to delete)');
    const id = d.getId();
    d.saveAndClose();
    DriveApp.getFileById(id).setTrashed(true);
    return 'can create and fill documents';
  });
  check('Google Calendar (interviews)', () => 'calendar "' + CalendarApp.getDefaultCalendar().getName() + '"');
  check('Email sending', () => {
    const left = MailApp.getRemainingDailyQuota();
    if (left < 1) throw new Error('daily email limit reached for today. Emails start again tomorrow.');
    return left + ' email(s) left today';
  });
  check('Triggers (daily clean-up)', () => ScriptApp.getProjectTriggers().length + ' trigger(s) installed');
  check('Script storage, cache, lock', () => {
    PropertiesService.getScriptProperties().getKeys();
    CacheService.getScriptCache().get('perm-check');
    LockService.getScriptLock();
    return 'OK';
  });
  check('Drive API service (needed to upload Word JD templates)', () => {
    if (typeof Drive === 'undefined') throw new Error('not added. Editor → Services (+) → Drive API → Add');
    return 'added';
  });
  check('Calendar API service (optional, automatic Google Meet links)', () => {
    if (typeof Calendar === 'undefined') throw new Error('not added (optional). Editor → Services (+) → Google Calendar API → Add');
    return 'added';
  });
  check('Web app link', () => ScriptApp.getService().getUrl() || 'not deployed yet (Deploy → New deployment → Web app)');

  // Test email through the HRMS mailer, so the branded layout and sender name are tested too
  const to = String(PERM_TEST_EMAIL_TO || me || '').trim();
  check('Test email', () => {
    if (!/@/.test(to)) throw new Error('no address to send to. Set PERM_TEST_EMAIL_TO at the top of Setup.gs [Permissions]');
    Mailer.send({
      to,
      subject: Mailer.brand() + ' HRMS – test email',
      html: Mailer.layout('Email is working',
        '<p>This is a test email from the HRMS.</p>' +
        '<p>If you can read this, interview invites, offer letters, document requests and other HRMS emails can be sent.</p>' +
        '<p style="font-size:12px;color:#64748b">Sent ' + fmtDate_(new Date(), 'dd MMM yyyy, hh:mm a') + ' by ' + esc_(me) + '</p>')
    });
    return 'sent to ' + to + ' (check the inbox and the spam folder)';
  });

  Logger.log('\n==================  HRMS PERMISSION CHECK  ==================\n' + lines.join('\n') +
    '\n==============================================================\n' +
    (failed
      ? failed + ' item(s) need attention (see ❌ above).'
      : 'Everything is allowed. Now publish the change: Deploy → Manage deployments → ✏️ Edit → Version: New version → Deploy.'));
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// SECTION: GoLive  -  Company name, clear the dummy data, remove the old USERS sheet
////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * Run each one once from the Apps Script editor (select the function, press Run), in this order:
 *   1. checkHubSetup()      (Code.gs) the connection to the Central Dashboard works
 *   2. setBranding()        company name Three Brothers in the SETTINGS sheet
 *   3. clearDummyData()     empties the data sheets, after making a backup copy of the spreadsheet
 *   4. removeUsersSheet()   deletes the old USERS sheet
 * The logos are in Assets.html [Logo] (for coloured bars) and [LogoDark] (for white backgrounds).
 */

/** The SETTINGS sheet wins over the defaults in the code, so the old company name is replaced there too. */
function setBranding() {
  requireOwner_();
  Settings.save('COMPANY_NAME', 'Three Brothers', 'setup');
  Settings.save('COMPANY_LEGAL_NAME', 'Three Brothers', 'setup');
  Settings.save('COMPANY_LOGO_URL', '', 'setup');
  Settings.save('LETTER_REF_PREFIX', 'HRD/3BF/', 'setup');
  Cache_.bump('dash');
  Logger.log('Company name is now: ' + Settings.str('COMPANY_NAME') + '. Check the address, legal name, court and signatory of the letters in HRMS > More > Settings.');
}

/** Sheets with records. NOT cleared: SETTINGS, Dropdowns, Holidays, Calling_Questions (they are set-up, not data). */
const CLEAR_SHEETS = ['FMS', 'CANDIDATES', 'MJA', 'LEADS', 'CALLS', 'DOCS', 'EMPLOYEES', 'EXIT', 'AUDIT'];

/**
 * Empties every record in the HRMS: requisitions, applicants, candidates, calls, documents, employees, exits
 * and the audit log. Headers, formulas, dropdowns and formatting stay. A backup copy of the whole spreadsheet
 * is saved in Drive first; if that fails, nothing is cleared. Files in Drive and the Candidate Tracker are not touched.
 */
function clearDummyData() {
  requireOwner_();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const name = 'BACKUP before clearing - ' + ss.getName() + ' - ' + fmtDate_(new Date(), 'yyyy-MM-dd HH.mm');
  withLock_(() => {
    SpreadsheetApp.flush();
    const copy = DriveApp.getFileById(ss.getId()).makeCopy(name);
    Logger.log('Backup saved in Drive: ' + name + '\n' + copy.getUrl());

    Db.reset();
    CLEAR_SHEETS.forEach(key => {
      const t = Db.tryTable(key);
      if (!t) { Logger.log(SHEETS[key].name + ': no such sheet, skipped'); return; }
      Logger.log(SHEETS[key].name + ': ' + clearRows_(t) + ' row(s) cleared');
    });
    // Its columns are the questions of the exit form, so it is made again with the first new form
    const ex = ss.getSheetByName(EXIT_INTERVIEW_SHEET);
    if (ex) { ss.deleteSheet(ex); Logger.log(EXIT_INTERVIEW_SHEET + ': deleted (made again with the first exit form)'); }

    // Links and letter numbers that belong to the cleared records
    const p = PropertiesService.getScriptProperties();
    p.getKeys().filter(k => /^(TK_|LREF_)/.test(k) || k === TEST_CFG.PROP).forEach(k => p.deleteProperty(k));
    SpreadsheetApp.flush();
    testFlushCaches_();
  }, 120000);
  Audit.log(null, 'clearDummyData', 'system', 'backup: ' + name);
  Logger.log('Done. Refresh the HRMS page.');
}

/** Empties the rows under the header, except cells with a formula. Returns the number of rows that had data. */
function clearRows_(t) {
  const sh = t.sheet, first = t.firstDataRow, n = sh.getLastRow() - first + 1, cols = sh.getLastColumn();
  if (n < 1 || !cols) return 0;
  const range = sh.getRange(first, 1, n, cols), formulas = range.getFormulas();
  const filled = range.getValues().filter((r, i) => r.some((v, c) => v !== '' && v != null && !formulas[i][c])).length;
  let start = 0;   // neighbouring columns without a formula are cleared in one call
  for (let c = 0; c <= cols; c++) {
    if (c < cols && !formulas.some(r => r[c])) continue;
    if (c > start) sh.getRange(first, start + 1, n, c - start).clearContent();
    if (c < cols) {
      for (let i = 0; i < n; i++) {
        const from = i;
        while (i < n && !formulas[i][c]) i++;
        if (i > from) sh.getRange(first + from, c + 1, i - from, 1).clearContent();
      }
    }
    start = c + 1;
  }
  return filled;
}

/**
 * Deletes the old USERS sheet: sign-in and roles now come from the Central Dashboard. Nothing is deleted unless
 * Central answers and has an active HRMS Admin. The recruiter / requester marks and call targets of people who are
 * in Central are kept in SETTINGS. Active people who are not in Central yet are listed in the log.
 */
function removeUsersSheet() {
  requireOwner_();
  const people = Central.fetch_().filter(u => u.active);
  if (!people.some(u => u.role.split(',').some(r => r.trim() === 'Admin'))) {
    throw new Error('Nothing was deleted. First give at least one person the HRMS role Admin in the Central Dashboard (User Management > Access).');
  }
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName('USERS');
  if (!sh) { Logger.log('There is no USERS sheet any more.'); return; }

  const v = sh.getDataRange().getValues(), head = v[0].map(norm_);
  const cell = (r, h) => { const i = head.indexOf(norm_(h)); return i < 0 ? '' : String(r[i] == null ? '' : r[i]).trim(); };
  const inCentral = new Set(people.map(u => u.email));
  const rows = v.slice(1).map(r => ({ email: cell(r, 'Email').toLowerCase(), name: cell(r, 'Name'), role: cell(r, 'Role'),
    active: cell(r, 'Status') === 'Active', tags: cell(r, 'REQ_RES_BY').toUpperCase(), target: Number(cell(r, 'Daily_Call_Target')) || 0 })).filter(u => u.email && u.active);
  const known = rows.filter(u => inCentral.has(u.email));
  const keep = (key, list) => { if (list.length && !Settings.str(key)) Settings.save(key, Array.from(new Set(list)).join(','), 'setup'); };
  keep('RECRUITERS', known.filter(u => u.tags.includes('RES')).map(u => u.email));
  keep('REQUESTERS', known.filter(u => u.tags.includes('REQ')).map(u => u.email));
  keep('CALL_TARGETS', known.filter(u => u.target > 0).map(u => u.email + '=' + u.target));

  ss.deleteSheet(sh);
  Users.reset();
  Audit.log(null, 'removeUsersSheet', 'system', '');
  Logger.log('USERS sheet deleted. HRMS now uses the Central Dashboard for sign-in.');
  const missing = rows.filter(u => !inCentral.has(u.email));
  if (missing.length) Logger.log('These people cannot open HRMS until you give them access in Central:\n' + missing.map(u => '  ' + u.name + ' | ' + u.email + ' | was ' + u.role).join('\n'));
}

function checkExitPeople() {
  const ct = Db.table('CANDIDATES');
  ct.rows.forEach(r => {
    const id = ct.str(r, 'Candidate ID');
    if (!id) return;
    const name = ct.str(r, 'Candidate_Name');
    const fs = ct.str(r, 'Final_Status');
    Logger.log([id, name,
      'Final_Status=' + fs, 'hired=' + STATUS.HIRED.includes(fs),
      'Joined_On=' + (ct.has('Joined_On') ? ct.str(r, 'Joined_On') : '(no column)'),
      'JoinConfirm=' + ct.str(r, 'Joining_Confirmation'),
      'realName=' + isRealName_(name),
      'req=' + ct.str(r, 'Request_No')].join(' | '));
  });
  const t = Exit.table_();
  t.rows.forEach(r => Logger.log('EXIT ' + t.str(r, 'Exit_ID') + ' | cand=' + t.str(r, 'Candidate_ID') + ' | name=' + t.str(r, 'Employee_Name') + ' | status=' + t.str(r, 'Status')));
}


////////////////////////////////////////////////////////////////////////////////////////////////////
// SECTION: Testdata  -  Test data tools
////////////////////////////////////////////////////////////////////////////////////////////////////

/**
 * ============================================================================
 *  Three Brothers HRMS v2  —  Setup.gs [Testdata]   (DEMO DATA: delete this file after the demo / testing)
 * ============================================================================
 *  Fills every tab with realistic demo data, from job requisition to onboarding:
 *    Job Posting     requisitions in every approval state (waiting for HR, waiting for Management,
 *                    approved, rejected by HR / Management, on hold, filled), with who approved
 *    Pre-Screening   applicants from every source: pending, documents asked, form sent,
 *                    pipeline, rejected
 *    Recruitment     several candidates on every step (Calling → Final Decision), with overdue,
 *                    callbacks, bypassed steps, interviews today / tomorrow / done, on hold,
 *                    no-show, negotiation rounds, offers sent
 *    Rejected        at every step, with who rejected and why;  Pipeline;  Hired
 *    Onboarding      new hires: joining soon / overdue / postponed, joined, on trial, confirmed, dropped
 *
 *  Run from the Apps Script editor (select the function, press ▶ Run):
 *    seedTestData()       adds the demo data
 *    clearTestData()      removes ONLY the demo data (real data is never touched)
 *    resetTestData()      clear + seed: start a fresh demo
 *    listTestScenarios()  prints every demo record and what it shows (Execution log)
 *
 *  How demo data is recognised: IDs REQ-9xxx / APP-9xxxx / CAN-9xxx (also saved in Script
 *  Properties) and the "+demo" tag in every demo email address.
 *
 *  Emails: every demo person gets YOUR address with a +demo tag (you+demo-c07@company.com), so any
 *  email the HRMS sends during the demo (IQ link, invite, offer...) lands in your own inbox.
 *
 *  Note: while demo data exists, new real Candidate IDs continue after the demo numbers (CAN-90xx).
 *  Run clearTestData() before going live.
 * ============================================================================
 */

const TEST_CFG = {
  EMAIL: '',                 // '' = the email of whoever runs seedTestData()
  REQ_START: 9001,           // REQ-9001 …
  APP_START: 90001,          // APP-90001 …
  CAND_START: 9001,          // CAN-9001 …
  CALL_PREFIX: 'CH-9',       // CH-90001 …
  MARK: 'Demo data',         // written to FMS Remarks2, a second way to find demo requisitions
  PROP: 'DEMO_DATA_IDS'
};

/** Order in which a candidate moves through the pipeline */
const TEST_FLOW = ['prescreen', 'calling', 'iqtest', 'assessment', 'mid_interview', 'final_interview', 'negotiation', 'decision'];

const TEST_FIRST = ['Aman', 'Priya', 'Rohit', 'Neha', 'Vikas', 'Sneha', 'Arjun', 'Kavita', 'Sanjay', 'Pooja', 'Deepak', 'Anjali',
  'Rahul', 'Shruti', 'Manish', 'Divya', 'Karan', 'Ritu', 'Abhishek', 'Swati', 'Nitin', 'Megha', 'Gaurav', 'Payal', 'Sachin',
  'Komal', 'Ankit', 'Nisha', 'Vivek', 'Tanya', 'Harsh', 'Ishita', 'Mohit', 'Simran', 'Yash', 'Aditi', 'Kunal', 'Radhika'];
const TEST_LAST = ['Verma', 'Sharma', 'Patel', 'Gupta', 'Yadav', 'Joshi', 'Singh', 'Mishra', 'Tiwari', 'Rathore', 'Chauhan',
  'Dubey', 'Jain', 'Agrawal', 'Pandey', 'Saxena', 'Thakur', 'Shukla', 'Malviya', 'Rajput', 'Soni', 'Chouhan', 'Raghuwanshi'];
const TEST_CITIES = [['Bhopal', 'Bhopal'], ['Indore', 'Ujjain'], ['Jabalpur', 'Katni'], ['Gwalior', 'Gwalior'], ['Bhopal', 'Sagar'],
  ['Indore', 'Indore'], ['Bhopal', 'Vidisha'], ['Pune', 'Indore'], ['Bhopal', 'Raisen'], ['Dewas', 'Dewas']];
const TEST_SOURCES = ['LinkedIn', 'Naukri', 'Indeed', 'Referral', 'Website', 'Walk-in', 'Campus'];

/** The demo requisitions. hr / mg: '' waiting, 'A' approved, 'R' rejected, 'H' on hold */
const TEST_REQS = [
  { key: 'QE',  title: 'Quality Engineer',       dept: 'Production',  vac: 4, ctc: 6,   exp: '2–4 years', qual: 'B.Tech / B.E. (Mechanical)',   skills: 'SPC, PPAP, Root cause analysis, Six Sigma', loc: 'Bhopal', urg: 'High',   hr: 'A', mg: 'A', age: 20, rep: 'Sunil Mehra', repCtc: 5.2 },
  { key: 'SE',  title: 'Sales Executive',        dept: 'Sales',       vac: 5, ctc: 4.5, exp: '1–3 years', qual: 'Graduate (MBA preferred)',     skills: 'B2B sales, Negotiation, CRM, Field visits', loc: 'Indore', urg: 'High',   hr: 'A', mg: 'A', age: 18 },
  { key: 'HRE', title: 'HR Executive',           dept: 'HR',          vac: 1, ctc: 5,   exp: '2–5 years', qual: 'MBA (HR)',                     skills: 'Recruitment, Onboarding, Payroll, Excel',   loc: 'Bhopal', urg: 'Medium', hr: 'A', mg: 'A', age: 15 },
  { key: 'MT',  title: 'Maintenance Technician', dept: 'Maintenance', vac: 1, ctc: 3.2, exp: '1–3 years', qual: 'ITI / Diploma (Electrical)',   skills: 'Preventive maintenance, PLC basics',        loc: 'Bhopal', urg: 'Medium', hr: 'A', mg: 'A', age: 30, filled: true, rep: 'Ramesh Kushwaha', repCtc: 3.0 },
  { key: 'AA',  title: 'Accounts Assistant',     dept: 'Finance',     vac: 1, ctc: 3.5, exp: '0–2 years', qual: 'B.Com / M.Com',                skills: 'Tally Prime, GST, Bank reconciliation',     loc: 'Bhopal', urg: 'Low',    hr: '',  mg: '',  age: 0 },
  { key: 'DE',  title: 'Design Engineer',        dept: 'Engineering', vac: 2, ctc: 7,   exp: '3–6 years', qual: 'B.Tech / B.E. (Mechanical)',   skills: 'SolidWorks, GD&T, Sheet metal design',      loc: 'Bhopal', urg: 'High',   hr: 'A', mg: '',  age: 2 },
  { key: 'SK',  title: 'Store Keeper',           dept: 'Stores',      vac: 1, ctc: 2.8, exp: '1–3 years', qual: 'Graduate',                     skills: 'Inventory, ERP entries, FIFO',              loc: 'Bhopal', urg: 'Low',    hr: 'A', mg: 'R', age: 6, mgNote: 'Budget not approved this quarter' },
  { key: 'MKT', title: 'Marketing Executive',    dept: 'Marketing',   vac: 1, ctc: 4,   exp: '1–3 years', qual: 'MBA (Marketing)',              skills: 'Digital campaigns, Content, Events',        loc: 'Indore', urg: 'Medium', hr: 'H', mg: '',  age: 4, hrNote: 'On hold until the new product launch date is fixed' },
  { key: 'SO',  title: 'Safety Officer',         dept: 'EHS',         vac: 1, ctc: 5.5, exp: '3–5 years', qual: 'Diploma in Industrial Safety', skills: 'Audits, Permit to work, Training',          loc: 'Bhopal', urg: 'Medium', hr: 'R', mg: '',  age: 5, hrNote: 'Will be covered by the existing EHS team' }
];


// ============================================================================
// PUBLIC FUNCTIONS (run these)
// ============================================================================
function seedTestData() {
  requireOwner_();
  const ctx = testCtx_();
  const out = withLock_(() => {
    const reqs = testSeedReqs_(ctx);
    const plan = testScenarios_(ctx, reqs);
    const nApps = testWriteRows_('MJA', plan.applicants, 'Candidate ID', 'Candidate_Name');
    const nCands = testWriteRows_('CANDIDATES', plan.candidates, 'Candidate ID', 'Candidate_Name');
    const nCalls = testWriteRows_('CALLS', plan.calls, 'History_ID', 'Candidate_ID');
    PropertiesService.getScriptProperties().setProperty(TEST_CFG.PROP, JSON.stringify({
      reqs: reqs.map(r => r.no),
      apps: plan.applicants.map(a => a['Candidate ID']),
      cands: plan.candidates.map(c => c['Candidate ID'])
    }));
    return { reqs: reqs.length, nApps, nCands, nCalls };
  }, 120000);
  testFlushCaches_();
  Logger.log(`Demo data added: ${out.reqs} requisitions, ${out.nApps} applicants, ${out.nCands} candidates, ${out.nCalls} call records.`);
  Logger.log('Refresh the HRMS page. Run listTestScenarios() to see what each record shows.');
}

function clearTestData() {
  requireOwner_();
  const saved = JSON.parse(PropertiesService.getScriptProperties().getProperty(TEST_CFG.PROP) || '{}');
  const reqs = new Set(saved.reqs || []), apps = new Set(saved.apps || []), cands = new Set(saved.cands || []);
  const demoMail = v => /\+demo/i.test(String(v || ''));
  const demoCand = v => cands.has(String(v || '').trim());
  const out = withLock_(() => ({
    candidates: testDeleteRows_('CANDIDATES', (t, r) => demoCand(t.str(r, 'Candidate ID')) || demoMail(t.str(r, 'Candidate_email'))),
    applicants: testDeleteRows_('MJA', (t, r) => apps.has(t.str(r, 'Candidate ID')) || demoMail(t.str(r, 'Candidate_email'))),
    calls: testDeleteRows_('CALLS', (t, r) => demoCand(t.str(r, 'Candidate_ID'))),
    leads: testDeleteRows_('LEADS', (t, r) => demoCand(t.str(r, 'Lead_ID'))),
    docs: testDeleteRows_('DOCS', (t, r) => demoCand(t.str(r, 'Candidate ID')) || apps.has(t.str(r, 'Candidate ID'))),
    requisitions: testDeleteRows_('FMS', (t, r) => reqs.has(t.str(r, 'Request_No')) || (t.has('Remarks2') && t.str(r, 'Remarks2') === TEST_CFG.MARK))
  }), 120000);
  PropertiesService.getScriptProperties().deleteProperty(TEST_CFG.PROP);
  testFlushCaches_();
  Logger.log('Demo data removed: ' + Object.keys(out).map(k => `${out[k]} ${k}`).join(', ') + '.');
  Logger.log('Files uploaded or calendar events created during the demo stay in Drive / Calendar; delete them by hand if needed.');
}

function resetTestData() {
  clearTestData();
  seedTestData();
}

function listTestScenarios() {
  const ctx = testCtx_();
  const reqs = TEST_REQS.map((r, i) => Object.assign({ no: 'REQ-' + (TEST_CFG.REQ_START + i), resp: i % 2 ? ctx.people.hr2 : ctx.people.hr1 }, r));
  const plan = testScenarios_(ctx, reqs);
  Logger.log('REQUISITIONS (Job Posting):');
  reqs.forEach(r => Logger.log(`  ${r.no}  ${r.title.padEnd(24)} ${testReqNote_(r)}`));
  Logger.log('APPLICANTS (Recruitment › Pre Screening):');
  plan.applicants.forEach(a => Logger.log(`  ${a['Candidate ID']}  ${a.Candidate_Name.padEnd(20)} ${a._note}`));
  Logger.log('CANDIDATES (page → scenario):');
  plan.candidates.forEach(c => Logger.log(`  ${c['Candidate ID']}  ${c.Candidate_Name.padEnd(20)} ${c._note}`));
}


// ============================================================================
// SCENARIOS
// ============================================================================
function testReqNote_(r) {
  if (r.filled) return 'approved, position filled';
  if (r.hr === 'R') return 'rejected by HR';
  if (r.hr === 'H') return 'on hold with HR';
  if (!r.hr) return 'waiting for HR approval';
  if (r.mg === 'R') return 'HR approved, rejected by Management';
  if (!r.mg) return 'HR approved, waiting for Management';
  return 'approved and open for hiring';
}

/** Builds every demo row. Pure data: nothing is written here. */
function testScenarios_(ctx, reqs) {
  const R = {};
  reqs.forEach(r => { R[r.key] = r; });
  const people = ctx.people;
  const H = 3600000;
  const now = new Date();
  const day = (d, h, m) => { const x = new Date(now); x.setDate(x.getDate() + d); if (h != null) x.setHours(h, m || 0, 0, 0); return x; };
  const dateOnly = d => { const x = day(d); x.setHours(0, 0, 0, 0); return x; };
  let ni = 0, ci = 0, ai = 0, hi = 0;
  const person = () => {
    const i = ni++;
    const first = TEST_FIRST[i % TEST_FIRST.length], last = TEST_LAST[(i * 7 + 3) % TEST_LAST.length];
    const city = TEST_CITIES[i % TEST_CITIES.length];
    const years = [3, 4, 2, 1, 5, 3, 6, 0, 4, 2, 5, 1][i % 12];
    return {
      name: first + ' ' + last, cur: city[0], perm: city[1], years,
      company: years ? ['Bharat Forge', 'Asian Paints', 'Crompton', 'Havells', 'L&T', 'Infosys BPM', 'Reliance Retail', 'Siemens', 'Mahindra', 'HDFC Bank'][i % 10] : '',
      prev: years > 2 ? ['Tata Motors (2018–2021)', 'Berger Paints (2019–2021)', 'Polycab (2017–2020)', 'Thermax (2016–2019)'][i % 4] : '',
      ctc: years ? Math.round((2.4 + years * 0.7) * 10) / 10 : '',
      exp: years ? Math.round((3.2 + years * 0.9) * 10) / 10 : 3
    };
  };
  const email = tag => testEmail_(ctx.email, tag);
  const nextCall = () => TEST_CFG.CALL_PREFIX + String(++hi).padStart(4, '0');

  // -------------------------------------------------------------- applicants (Master Job Application)
  const applicants = [];
  const app = (req, note, extra) => {
    const p = person();
    const id = 'APP-' + (TEST_CFG.APP_START + ai);
    ai++;
    applicants.push(Object.assign({
      _note: note,
      Timestamp: day(-(ai % 6), 9 + (ai % 8), (ai * 7) % 60),
      'Candidate ID': id,
      Candidate_Name: p.name,
      Candidate_email: email('a' + ai),
      Candidate_Contact: '98' + String(26000000 + ai * 1373).slice(0, 8),
      Source: TEST_SOURCES[ai % TEST_SOURCES.length],
      'Link Job ID': req ? req.no : '',
      Department: req ? req.dept : 'Production',
      Designation: req ? req.title : 'Any suitable role',
      Current_Location: p.cur, Permanent_Location: p.perm,
      Qualification: req ? req.qual.split(' (')[0] : 'B.Com',
      Other_Qualification: ai % 3 === 0 ? 'Advanced Excel certificate' : '',
      Total_experience: p.years, Current_Company: p.company, Previous_Companies: p.prev,
      'Current CTC': p.ctc, Expected_CTC: p.exp,
      Resume_Link: 'https://example.com/resume/' + id + '.pdf',
      Candidate_Remarks: ai % 4 === 0 ? 'Available to join within 30 days.' : '',
      Status: 'Pending'
    }, extra || {}));
  };
  app(R.QE, 'Pending: strong profile → Shortlist with the candidate journey and a score');
  app(R.QE, 'Pending: experience matches → Shortlist with IQ + Assessment bypassed');
  app(R.QE, 'Pending: documents asked, waiting for upload', {
    Docs_Requested: 'Aadhaar Card*, PAN Card*, Educational Certificates*', Docs_Status: 'Awaiting upload',
    Docs_Requested_At: day(-1, 11), Docs_Requested_By: people.hr1 });
  app(R.SE, 'Pending: from Naukri → Edit details / Shortlist');
  app(R.SE, 'Pending: application form sent, waiting for the candidate', { Form_Sent: 'Yes', Form_Sent_By: people.hr2, Form_Sent_Time: day(-2, 15) });
  app(R.SE, 'Pending: high screening score already noted', { Screening_Score: 9, Verify_Documents: 'Verified' });
  app(R.HRE, 'Pending: fresher (0 years) → check the profile');
  app(R.HRE, 'Pending: referral → Shortlist');
  app(null, 'Pending: general application, no requisition linked → choose one while shortlisting');
  app(null, 'Pending: walk-in, no requisition linked');
  app(R.QE, 'Pipeline: good profile, no opening now → Back to Active Leads',
    { Status: 'Pipeline', Screening_Remarks: 'Good profile, keep for the next opening', Screened_By: people.hr1, Screened_At: day(-3, 12), Screening_Score: 6 });
  app(R.SE, 'Pipeline: relocating next quarter',
    { Status: 'Pipeline', Screening_Remarks: 'Can join only after March, keep in pipeline', Screened_By: people.hr2, Screened_At: day(-5, 16), Screening_Score: 7 });
  app(R.HRE, 'Rejected at Pre-Screening: experience does not match',
    { Status: 'Rejected', Screening_Remarks: 'Only 6 months of HR experience', Screened_By: people.hr1, Screened_At: day(-2, 16), Screening_Score: 3 });
  app(R.QE, 'Rejected at Pre-Screening: expected CTC far above budget',
    { Status: 'Rejected', Screening_Remarks: 'Expects 12 LPA against a 6 LPA budget', Screened_By: people.hr1, Screened_At: day(-4, 11), Screening_Score: 4 });

  // -------------------------------------------------------------- candidates (Candidate_Data)
  const candidates = [];
  const calls = [];
  const call = (cand, outcome, at, extra) => calls.push(Object.assign({
    History_ID: nextCall(), Candidate_ID: cand['Candidate ID'], Name: cand.Candidate_Name, Outcome: outcome,
    Callback_Time: '', Total_Score: '', Remarks: '', Caller: people.hr1, Timestamp: at
  }, extra || {}));

  /**
   * One candidate who has cleared every step before `at`.
   *   at       step on show ('prescreen' … 'decision', or 'hired')
   *   o.plan   Planned date of the current step (default: as the HRMS would plan it)
   *   o.set    extra columns (status of the current step, onboarding fields …)
   *   o.skip   journey plan, e.g. ['iqtest', 'assessment'] (written to Skip_Steps)
   *   o.ago    how many days ago the candidate applied (default: depends on the step)
   */
  const cand = (req, at, note, o) => {
    o = o || {};
    const p = person();
    const id = 'CAN-' + (TEST_CFG.CAND_START + ci);
    ci++;
    const upto = at === 'hired' ? TEST_FLOW.length : TEST_FLOW.indexOf(at);
    const applied = day(-(o.ago || (upto * 2 + 3)), 10);
    const hr = req.resp || people.hr1;
    const row = {
      _note: note,
      'Candidate ID': id, Request_No: req.no, Timestamp: applied,
      Candidate_Name: p.name,
      Candidate_email: email('c' + ci),
      Candidate_Contact: '97' + String(31000000 + ci * 2417).slice(0, 8),
      Source: TEST_SOURCES[ci % TEST_SOURCES.length],
      Resume_Link: 'https://example.com/resume/' + id + '.pdf',
      Department: req.dept, Designation: req.title,
      Current_Location: p.cur, Permanent_Location: p.perm, Qualification: req.qual.split(' (')[0],
      Other_Qualification: ci % 4 === 0 ? 'Six Sigma Green Belt' : '',
      Total_experience: p.years || 1, Current_Company: p.company || 'Not working', Previous_Companies: p.prev,
      'Current CTC': p.ctc || '', Expected_CTC: p.exp,
      Created_Date: applied, App_ID: 'APP-' + (TEST_CFG.APP_START + 500 + ci),
      Planned4: new Date(applied.getTime() + 24 * H),
      Skip_Steps: (o.skip || []).join(',')
    };
    // Every step before the one on show is cleared, spread evenly up to yesterday
    const gap = Math.max(1, Math.floor(((now - applied) / (24 * H) - 1) / Math.max(1, upto)));
    for (let i = 0; i < upto; i++) {
      const done = new Date(applied.getTime() + (i + 1) * gap * 24 * H);
      const skipped = (o.skip || []).includes(TEST_FLOW[i]);
      Object.assign(row, testCleared_(TEST_FLOW[i], done, hr, people, skipped));
      const next = TEST_FLOW[i + 1] && STAGE_BY_KEY[TEST_FLOW[i + 1]];
      if (next) row[next.plannedCol] = new Date(done.getTime() + 2 * 24 * H);
      if (TEST_FLOW[i] === 'calling' && !skipped) {
        calls.push({ History_ID: nextCall(), Candidate_ID: id, Name: p.name, Outcome: 'Shortlist', Callback_Time: '', Total_Score: 38,
          Remarks: 'Clear communication, interested in the role', Caller: hr, Timestamp: done });
      }
    }
    if (at !== 'hired' && at !== 'prescreen' && o.plan) row[STAGE_BY_KEY[at].plannedCol] = o.plan;
    if (at === 'prescreen') row.Planned4 = o.plan || day(0, 18);
    Object.assign(row, o.set || {});
    candidates.push(row);
    return row;
  };
  const outcome = (text, by, when) => ({ 'Final Status of candidate': text, Final_Status_By: by, Final_Status_At: when });
  const rej = (stageKey, when) => {
    const st = STAGE_BY_KEY[stageKey];
    return { [st.statusCol]: 'Rejected', Screening_Status: 'Rejected', [st.actualCol]: when };
  };

  // ---------------- Pre-Screening (rows already in Candidate_Data that were never screened)
  cand(R.QE, 'prescreen', 'Pre Screening: older record never screened → Shortlist / Reject', { set: { Screening_Status: '' }, ago: 2 });
  cand(R.SE, 'prescreen', 'Candidate Status › Pipeline: parked at Pre-Screening',
    { ago: 6, set: Object.assign({ Screening_Status: 'Pipeline', Screening_Remarks: 'Keep for the next Sales opening', Screened_By: people.hr2 },
      outcome('Pipeline at Pre-Screening', people.hr2 + ' (HR)', day(-4, 12))) });

  // ---------------- Active Calling
  cand(R.QE, 'calling', 'Active Calling: new, due today → log a call with scores', { plan: day(0, 18) });
  cand(R.SE, 'calling', 'Active Calling: new, due tomorrow', { plan: day(1, 18) });
  cand(R.SE, 'calling', 'Active Calling: OVERDUE (planned 3 days ago)', { plan: day(-3, 10) });
  const cb = cand(R.SE, 'calling', 'Active Calling: callback due today 6 PM (2 attempts)',
    { set: { Calling_Attempt: 2, Followup: day(0, 18), Calling_Remark: 'Call Later: asked to call in the evening', Caller_Name: people.hr2 } });
  call(cb, 'Did Not Pick', day(-1, 11), { Caller: people.hr2 });
  call(cb, 'Call Later', day(0, 10), { Callback_Time: day(0, 18), Caller: people.hr2, Remarks: 'In a meeting, call after 6' });
  const dnp = cand(R.HRE, 'calling', 'Active Calling: did not pick twice',
    { set: { Calling_Attempt: 2, Calling_Remark: 'Did Not Pick', Caller_Name: people.hr1 } });
  call(dnp, 'Did Not Pick', day(-1, 15));
  call(dnp, 'Did Not Pick', day(0, 9, 30));
  cand(R.QE, 'calling', 'Active Calling: journey skips IQ + Assessment → after Shortlist goes straight to Mid Interview',
    { skip: ['iqtest', 'assessment'] });

  // ---------------- IQ Testing
  cand(R.QE, 'iqtest', 'IQ Testing: link not sent yet → Send test');
  cand(R.SE, 'iqtest', 'IQ Testing: link sent yesterday → Enter result',
    { set: { IQ_Test_Sent: 'Yes', IQ_Test_Sent_Actual_time: day(-1, 11), IQ_Test_Link: 'https://example.com/aptitude-test',
             IQ_Test_Status: 'Sent', IQ_Remarks: 'Test link sent by ' + people.hr2 } });
  cand(R.HRE, 'iqtest', 'IQ Testing: OVERDUE, link never sent', { plan: day(-4, 10) });

  // ---------------- Assessment
  cand(R.QE, 'assessment', 'Assessment: task to send → Send task with a due date');
  cand(R.SE, 'assessment', 'Assessment: case study sent, due in 2 days → Review',
    { set: { Assignment_Sent: 'Yes', Assignment_Sent_Actual_Time: day(-1, 12), Assignment_Due: day(2), Assignment_Link: 'https://example.com/case-study',
             Assignment_Type: 'Case Study', Assignment_Status: 'Sent', Assignment_Remark: 'Case Study sent, due in 3 days' } });
  cand(R.QE, 'assessment', 'Assessment: PAST DUE DATE → Past due tab, send a reminder',
    { set: { Assignment_Sent: 'Yes', Assignment_Sent_Actual_Time: day(-5, 12), Assignment_Due: day(-2), Assignment_Link: 'https://example.com/technical-task',
             Assignment_Type: 'Technical Task', Assignment_Status: 'Sent', Assignment_Remark: 'Technical Task sent' } });
  cand(R.HRE, 'assessment', 'Assessment: IQ was bypassed in the journey (amber step)', { skip: ['iqtest'] });

  // ---------------- Mid Interview
  cand(R.QE, 'mid_interview', 'Mid Interview: to schedule → Schedule (online, Google Meet)');
  cand(R.SE, 'mid_interview', 'Mid Interview: TOMORROW 11 AM online → Upcoming / Reschedule / Cancel',
    { set: { Mid_Schedule_Status: 'Scheduled', Mid_Interview_Date: day(1, 11), Mid_Interview_Panel: people.mgmt1,
             Mid_Interview_Link: 'https://meet.google.com/demo-abcd-efg', Mid_Schedule_Remarks: 'Online, scheduled by ' + people.hr2 } });
  cand(R.QE, 'mid_interview', 'Mid Interview: TODAY 4 PM in person',
    { set: { Mid_Schedule_Status: 'Scheduled', Mid_Interview_Date: day(0, 16), Mid_Interview_Panel: people.mgmt1 + ', ' + people.hr1,
             Mid_Interview_Addresh: 'Three Brothers Head Office, Bhopal', Mid_Schedule_Remarks: 'In person, scheduled by ' + people.hr1 } });
  cand(R.QE, 'mid_interview', 'Mid Interview: held YESTERDAY → Decision due',
    { set: { Mid_Schedule_Status: 'Scheduled', Mid_Interview_Date: day(-1, 15), Mid_Interview_Panel: people.mgmt1,
             Mid_Interview_Addresh: 'Three Brothers Head Office, Bhopal', Mid_Schedule_Remarks: 'In person' } });
  cand(R.HRE, 'mid_interview', 'Mid Interview: ON HOLD → record the final outcome',
    { set: { Mid_Schedule_Status: 'Done', Mid_Interview_Date: day(-2, 12), Mid_Interview_Panel: people.mgmt1, Mid_Decision_Status: 'On Hold',
             Mid_Interview_Remarks: 'On Hold (rating 3/5): compare with the other shortlisted candidate' } });
  cand(R.SE, 'mid_interview', 'Mid Interview: NO SHOW → reschedule', { plan: day(-2, 10),
    set: { Mid_Schedule_Status: 'No Show', Mid_Interview_Date: day(-1, 11), Mid_Interview_Panel: people.mgmt1,
           Mid_Interview_Remarks: 'No Show: did not join the call' } });

  // ---------------- Final Interview
  cand(R.QE, 'final_interview', 'Final Interview: to schedule → on Selected, the agreed CTC is asked');
  cand(R.SE, 'final_interview', 'Final Interview: TODAY 5 PM in person',
    { set: { Final_Schedule_Status: 'Scheduled', Final_Interview_Date: day(0, 17), Panel_Name: people.mgmt1,
             Final_Interview_Addresh: 'Three Brothers Head Office, Bhopal', Final_Schedule_Remarks: 'In person, with the Director' } });
  cand(R.HRE, 'final_interview', 'Final Interview: in 3 days, online',
    { set: { Final_Schedule_Status: 'Scheduled', Final_Interview_Date: day(3, 12), Panel_Name: people.mgmt1,
             Final_Interview_Link: 'https://meet.google.com/demo-final-hre', Final_Schedule_Remarks: 'Online' } });

  // ---------------- Negotiation
  cand(R.QE, 'negotiation', 'Negotiation: not started (company offer 5.5 from the Final Interview) → Negotiate');
  cand(R.SE, 'negotiation', 'Negotiation: in progress, two rounds in the history',
    { set: { Company_Amount: 4.2, Candidates_Amount: 5,
             Negotiation_Remarks: `[${fmtDate_(day(-2), 'dd-MMM HH:mm')}] ${people.hr2}: company offer 4, candidate asks 5.2\n` +
                                  `[${fmtDate_(day(-1), 'dd-MMM HH:mm')}] ${people.hr2}: company offer 4.2, candidate asks 5` } });
  cand(R.QE, 'negotiation', 'Negotiation: offer ABOVE BUDGET (7 vs 6 LPA) → warning when agreeing',
    { set: { Company_Amount: 7, Candidates_Amount: 7.5 } });

  // ---------------- Final Decision
  cand(R.QE, 'decision', 'Final Decision: offer to send (agreed 5.8 LPA) → Send offer + letter');
  cand(R.SE, 'decision', 'Final Decision: offer sent yesterday → record Hired / Declined',
    { set: { Final_Status: 'Offer Sent', Offer_CTC: 4.6, Offer_Date: day(-1, 12), Joining_Date: day(20), Reference_Check_Status: 'Clear',
             HR_Remarks: `[${fmtDate_(day(-1), 'dd-MMM')}] Offer sent by ${people.hr2}: 4.6 LPA, joining in 3 weeks` } });
  cand(R.HRE, 'decision', 'Final Decision: offer sent 6 days ago, NO REPLY (overdue); hiring fills the HR Executive opening',
    { set: { Final_Status: 'Offer Sent', Offer_CTC: 5.2, Offer_Date: day(-6, 12), Joining_Date: day(10),
             HR_Remarks: `[${fmtDate_(day(-6), 'dd-MMM')}] Offer sent by ${people.hr1}: 5.2 LPA` } });

  // ---------------- Rejected at every step (Candidate Status › Rejected)
  const rjCall = cand(R.SE, 'calling', 'Rejected at Active Calling: not interested',
    { set: Object.assign(rej('calling', day(-1, 12)), { Calling_Remark: 'Not Interested: joined another company', Caller_Name: people.hr2, Calling_Attempt: 1 },
      outcome('Rejected at Active Calling', people.hr2 + ' (HR)', day(-1, 12))) });
  call(rjCall, 'Not Interested', day(-1, 12), { Caller: people.hr2, Remarks: 'Joined another company last week' });
  cand(R.HRE, 'iqtest', 'Rejected at IQ Testing: scored 6 of 20',
    { set: Object.assign(rej('iqtest', day(-2, 11)), { IQ_Test_Sent: 'Yes', IQ_Test_Sent_Actual_time: day(-3, 10), IQ_Score: 6,
      IQ_Remarks: 'Score 6/20 (pass mark 10)' }, outcome('Rejected at IQ Testing', people.hr1 + ' (HR)', day(-2, 11))) });
  cand(R.QE, 'assessment', 'Rejected at Assessment: task quality below the bar',
    { set: Object.assign(rej('assessment', day(-2, 15)), { Assignment_Sent: 'Yes', Assignment_Type: 'Technical Task', Assignment_Score: 3,
      Assignment_Remark: 'Rejected with 3/10: wrong tolerance stack-up' }, outcome('Rejected at Assessment', people.hr1 + ' (HR)', day(-2, 15))) });
  cand(R.QE, 'mid_interview', 'Rejected at Mid Interview: weak fundamentals',
    { set: Object.assign(rej('mid_interview', day(-2, 13)), { Mid_Schedule_Status: 'Done', Mid_Interview_Date: day(-2, 11), Mid_Interview_Panel: people.mgmt1,
      Mid_Interview_Remarks: 'Rejected (rating 2/5): weak on quality tools' }, outcome('Rejected at Mid Interview', people.mgmt1 + ' (Management)', day(-2, 13))) });
  cand(R.SE, 'final_interview', 'Rejected at Final Interview: not comfortable with field travel',
    { set: Object.assign(rej('final_interview', day(-1, 18)), { Final_Schedule_Status: 'Done', Final_Interview_Date: day(-1, 16), Panel_Name: people.mgmt1,
      Final_Interview_Remarks: 'Rejected: not comfortable with field travel' }, outcome('Rejected at Final Interview', people.mgmt1 + ' (Management)', day(-1, 18))) });
  cand(R.SE, 'negotiation', 'Rejected at Negotiation: did not agree on salary',
    { set: Object.assign({ Final_Status: 'Rejected', Screening_Status: 'Rejected', Actual10: day(-1, 17), Company_Amount: 4.5, Candidates_Amount: 6.5,
      HR_Remarks: 'Did not agree at negotiation: wants 6.5 LPA',
      Negotiation_Remarks: `[${fmtDate_(day(-1), 'dd-MMM HH:mm')}] ${people.hr2}: Candidate did not agree: wants 6.5 LPA` },
      outcome('Rejected at Negotiation', people.hr2 + ' (HR)', day(-1, 17))) });
  cand(R.QE, 'decision', 'Rejected at Final Decision: offer declined (better offer elsewhere)',
    { set: Object.assign({ Final_Status: 'Rejected', Screening_Status: 'Rejected', Offer_CTC: 5.8, Offer_Date: day(-4, 12), Actual10: day(-1, 10),
      HR_Remarks: 'Offer declined by the candidate: better offer elsewhere' }, outcome('Rejected at Final Decision', people.hr1 + ' (HR)', day(-1, 10))) });

  // ---------------- Hired → Onboarding
  const hired = (req, note, joining, extra, ago) => {
    ago = ago || 25;
    const hiredOn = day(-(ago - 17), 16);
    return cand(req, 'hired', note, {
      ago,
      set: Object.assign({ Final_Status: 'Hired', Offer_CTC: req.ctc, Offer_Date: day(-(ago - 15), 12), Joining_Date: joining,
        Actual10: hiredOn, Offer_Letter_Issued: 'Yes', Reference_Check_Status: 'Clear',
        HR_Remarks: `Hired by ${req.resp || people.hr1}: ${req.ctc} LPA` }, outcome('Hired', (req.resp || people.hr1) + ' (HR)', hiredOn), extra || {})
    });
  };
  const docs = n => ['Aadhar Card', 'PAN Card', 'Educational Certificates', 'Bank Details', 'Passport-size Photos', 'Address Proof', 'Experience Letters']
    .slice(0, n).reduce((o, c) => { o[c] = 'Yes'; return o; }, {});
  const allDone = { 'BGV Exp Letter 1': 'Yes', 'BGV Salary Slip 1': 'Yes', 'Appointment Letter Over Mail': 'Yes', HR_Induction_Status: 'Yes' };
  hired(R.QE, 'Onboarding › Pre-joining: joins in 3 days, 3 of 6 documents received', dateOnly(3),
    Object.assign(docs(3), { Joining_Confirmation: 'Confirmed by candidate', Docs_Status: 'Partly uploaded' }), 20);
  hired(R.SE, 'Onboarding › Pre-joining: joins in 12 days, nothing collected yet', dateOnly(12), {}, 18);
  hired(R.SE, 'Onboarding › Pre-joining: joining date passed 2 days ago, POSTPONED', dateOnly(-2),
    Object.assign(docs(2), { Joining_Confirmation: 'Postponed', Onboarding_Remarks: 'Notice period extended by one week' }), 30);
  hired(R.QE, 'Onboarding › Joined TODAY: documents complete, induction pending', dateOnly(0),
    Object.assign(docs(7), { Joining_Confirmation: 'Joined', Joined_On: dateOnly(0), 'BGV Exp Letter 1': 'Yes', 'Appointment Letter Over Mail': 'Yes' }), 35);
  hired(R.MT, 'Onboarding › Joined 3 weeks ago, on trial (fills the Maintenance Technician opening)', dateOnly(-21),
    Object.assign(docs(7), allDone, { Joining_Confirmation: 'Joined', Joined_On: dateOnly(-21), UAN_Number: '100987654321', Trial_Period_Status: 'In progress' }), 50);
  hired(R.SE, 'Onboarding › Joined 2 months ago: trial passed, on probation', dateOnly(-60),
    Object.assign(docs(7), allDone, { Joining_Confirmation: 'Joined', Joined_On: dateOnly(-60), UAN_Number: '100912345678', Trial_Period_Status: 'Passed',
      Trial_Period_Feedback: 'Good field performance in the first month', Probation_Status: 'On probation' }), 90);
  hired(R.QE, 'Onboarding › Confirmed after probation (everything done)', dateOnly(-190),
    Object.assign(docs(7), allDone, { Joining_Confirmation: 'Joined', Joined_On: dateOnly(-190), UAN_Number: '100955566677', Trial_Period_Status: 'Passed',
      Probation_Status: 'Confirmed', Probation_Review_Remarks: 'Consistently meets quality targets',
      Confirmation_Letter_Link: 'https://example.com/confirmation-letter.pdf' }), 220);
  hired(R.SE, 'Onboarding › Dropped: did not join', dateOnly(-5),
    Object.assign(docs(1), { Joining_Confirmation: 'Not joined', Onboarding_Remarks: 'Accepted a counter-offer from the current employer' }), 35);

  // ---------------- Today's calls (Active Calling counters)
  candidates.filter(c => /^Active Calling: new/.test(c._note)).forEach((c, i) =>
    call(c, i ? 'Wrong Number' : 'Did Not Pick', day(0, 11 + i), { Remarks: i ? 'Number not in service' : 'Rang, no answer' }));

  return { applicants, candidates, calls };
}

/** Columns of a step that was completed on `at` (or bypassed when it is in the journey plan) */
function testCleared_(key, at, hr, people, bypassed) {
  const H = 3600000;
  const st = STAGE_BY_KEY[key];
  if (bypassed && st.statusCol) return { [st.statusCol]: BYPASS, [st.actualCol]: at };
  if (bypassed && key === 'negotiation') return { Negotiation_Amount: BYPASS, 'Actual8.5': at };
  switch (key) {
    case 'prescreen': return { Screening_Status: 'Shortlisted', Screening_Score: 8, Screening_Remarks: 'Relevant experience, good communication',
                               Screened_By: hr, Verify_Documents: 'Verified', Actual4: at };
    case 'calling': return { Calling_Status: 'Approved', Calling_Attempt: 1, Calling_Score: 38, Caller_Name: hr,
                             Calling_Remark: 'Shortlist: clear communication, interested', Actual5: at };
    case 'iqtest': return { IQ_Test_Sent: 'Yes', IQ_Test_Sent_Actual_time: new Date(at.getTime() - 20 * H), IQ_Test_Link: 'https://example.com/aptitude-test',
                            IQ_Test_Status: 'Passed', IQ_Score: 14, IQ_Remarks: 'Score 14/20 (pass mark 10)', Actual6: at };
    case 'assessment': return { Assignment_Sent: 'Yes', Assignment_Sent_Actual_Time: new Date(at.getTime() - 30 * H), Assignment_Due: at,
                                Assignment_Link: 'https://example.com/technical-task', Assignment_Type: 'Technical Task', Assignment_Status: 'Passed',
                                Assignment_Score: 7, Assignment_Remark: 'Passed with 7/10: clean, well-documented work', Actual7: at };
    case 'mid_interview': return { Mid_Schedule_Status: 'Done', Mid_Interview_Date: new Date(at.getTime() - 3 * H), Mid_Interview_Panel: people.mgmt1,
                                   Mid_Interview_Link: 'https://meet.google.com/demo-mid-round', Mid_Decision_Status: 'Selected',
                                   Mid_Interview_Remarks: 'Selected (rating 4/5): strong basics', Actual8: at };
    case 'final_interview': return { Final_Schedule_Status: 'Done', Final_Interview_Date: new Date(at.getTime() - 3 * H), Panel_Name: people.mgmt1,
                                     Final_Interview_Addresh: 'Three Brothers Head Office, Bhopal', Final_Interview_Status: 'Selected',
                                     Final_Interview_Remarks: 'Selected (rating 4/5), agreed CTC 5.5 LPA', Company_Amount: 5.5, Actual9: at };
    case 'negotiation': return { Company_Amount: 5.5, Candidates_Amount: 6, Negotiation_Amount: 5.8, Final_Offered_CTC: 5.8,
                                 Negotiation_Remarks: 'company offer 5.5, candidate asks 6, AGREED at 5.8 LPA', 'Actual8.5': at };
    default: return {};
  }
}


// ============================================================================
// HELPERS
// ============================================================================
/** Who runs the demo, and real HRMS users to use as HR / Management / requester names */
function testCtx_() {
  const email = String(TEST_CFG.EMAIL || Session.getActiveUser().getEmail() || Session.getEffectiveUser().getEmail() || '').trim();
  if (!/@/.test(email)) throw new Error('Could not read your email. Set TEST_CFG.EMAIL at the top of Setup.gs [Testdata].');
  const all = Users.all().filter(u => u.status === 'Active' && u.name);
  const named = role => all.filter(u => u.role.toLowerCase() === role).map(u => u.name);
  const me = (Users.byEmail(email) || {}).name || 'HR Team';
  const hrs = named('hr'), mg = named('management'), doers = named('doer');
  const hr1 = hrs[0] || me, mgmt1 = mg[0] || me;
  return {
    email, me,
    people: {
      hr1, hr2: hrs[1] || hr1, mgmt1,
      doer: doers[0] || hr1,
      hrEmail: (all.find(u => u.name === hr1) || {}).email || email,
      mgmtEmail: (all.find(u => u.name === mgmt1) || {}).email || email
    }
  };
}

/** you@co.com → you+demo-c07@co.com (every demo person gets a different address that still reaches you) */
function testEmail_(base, tag) {
  const at = base.indexOf('@');
  return base.slice(0, at).replace(/\+.*$/, '') + '+demo-' + tag + base.slice(at);
}

/** Creates the demo requisitions in FMS → [{ key, no, title, dept, resp, ctc, qual … }] */
function testSeedReqs_(ctx) {
  Db.reset('FMS');
  const t = Db.table('FMS');
  const P = ctx.people;
  const now = new Date();
  const out = [];
  TEST_REQS.forEach((r, i) => {
    const no = 'REQ-' + (TEST_CFG.REQ_START + i);
    const resp = i % 2 ? P.hr2 : P.hr1;
    const created = new Date(now.getTime() - r.age * 86400000);
    const st = v => v === 'A' ? 'Approved' : v === 'R' ? 'Rejected' : v === 'H' ? 'On Hold' : '';
    const hrAt = new Date(created.getTime() + 0.5 * 86400000), mgAt = new Date(created.getTime() + 1.2 * 86400000);
    const overall = r.hr === 'R' || r.mg === 'R' ? 'Rejected' : r.hr === 'H' ? 'On Hold' : (r.hr === 'A' && r.mg === 'A') ? 'Approved' : 'Pending';
    const live = overall === 'Approved';
    const row = {
      Timestamp: created, Request_No: no, Requested_By: P.doer, Responsible_Person: resp,
      Department: r.dept, Designation: r.title, Experience_Required: r.exp, 'OFFERING CTC (in LPA)': r.ctc,
      'Profile Type': 'Full Time', JOB_Type: r.rep ? 'Existing' : 'Fresh', Employees_Name: r.rep || '', Replacement_Last_CTC: r.repCtc || '',
      Gender_Preffered: 'Any', Qualification: r.qual, Essential_Skills: r.skills,
      JD: `We are hiring a ${r.title} for our ${r.dept} team in ${r.loc}. Required skills: ${r.skills}.`,
      Vacancy: r.vac, Work_Location: r.loc, Urgency_Level: r.urg, Remarks: r.filled ? 'Replacement for a resignation' : '',
      Approval_Status: overall,
      Planned_Approved: new Date(created.getTime() + 86400000),
      HR_Approved: st(r.hr), HR_Mail: P.hrEmail,
      HR_Approval_Remarks: r.hrNote || (r.hr === 'A' ? 'Budget and headcount verified' : ''),
      HR_Approved_By: r.hr ? P.hr1 + ' (HR)' : '', HR_Approved_At: r.hr ? hrAt : '',
      Management_Approved: r.hr === 'A' ? st(r.mg) : '', Management_Mail: P.mgmtEmail,
      Management_Approval_Remarks: r.mgNote || (r.mg === 'A' ? 'Approved, proceed with hiring' : ''),
      Management_Approved_By: r.hr === 'A' && r.mg ? P.mgmt1 + ' (Management)' : '',
      Management_Approved_At: r.hr === 'A' && r.mg ? mgAt : '',
      Actual_Approved: live ? mgAt : '',
      JD_Title: live ? r.title + ' – JD' : '',
      Website: live ? 'Yes' : '', Naukri: live ? 'Yes' : '', LinkedIn: live ? 'Yes' : '', Indeed: r.key === 'SE' ? 'Yes' : '',
      Closing_Status: r.filled ? 'Filled' : overall === 'Rejected' ? 'Closed' : 'Open',
      Remarks2: TEST_CFG.MARK
    };
    const res = t.append(row, { presenceName: 'Designation', ignoreMissing: true });
    // If Request_No is a formula column, use the number the sheet generated
    SpreadsheetApp.flush();
    const cell = t.sheet.getRange(res.rowNum, t.idx('Request_No') + 1);
    if (!String(cell.getValue()).trim() && !cell.getFormula()) cell.setValue(no);
    const real = String(cell.getValue()).trim() || no;
    t.rows[res.ri][t.idx('Request_No')] = real;
    out.push(Object.assign({}, r, { no: real, resp }));
  });
  return out;
}

/** Writes rows one by one (formula cells are left alone). The ID column is written directly, as shortlisting does. */
function testWriteRows_(key, rows, idCol, presence) {
  Db.reset(key);
  const t = Db.tryTable(key);
  if (!t) { Logger.log(`Sheet for ${key} not found, skipped.`); return 0; }
  let n = 0;
  rows.forEach(src => {
    const row = Object.assign({}, src);
    delete row._note;
    const res = t.append(row, { presenceName: presence, ignoreMissing: true });
    const ci = t.idx(idCol);
    if (ci >= 0 && row[idCol]) {
      const cell = t.sheet.getRange(res.rowNum, ci + 1);
      if (!cell.getFormula()) cell.setValue(row[idCol]);
      t.rows[res.ri][ci] = row[idCol];
    }
    n++;
  });
  return n;
}

/** Deletes every row that `match` says is demo data (bottom-up so row numbers stay valid) */
function testDeleteRows_(key, match) {
  Db.reset(key);
  const t = Db.tryTable(key);
  if (!t) return 0;
  const nums = [];
  t.rows.forEach((r, ri) => { if (match(t, r)) nums.push(t.rowNumber(ri)); });
  nums.sort((a, b) => b - a).forEach(n => t.sheet.deleteRow(n));
  Db.reset(key);
  return nums.length;
}

function testFlushCaches_() {
  Db.reset();
  try { Cache_.bump('dash'); } catch (e) { /* cache helper missing: nothing to clear */ }
  try { Users.reset(); } catch (e) { /* no user cache */ }
}
